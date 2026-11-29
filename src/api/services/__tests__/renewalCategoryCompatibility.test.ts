import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PLAN_PRICING,
  DEFAULT_STORE_PACKAGES,
} from '../discountService.js';
import {
  resolveVpnAccountPackage,
  verifyRenewalCheckoutPrice,
  verifySpecialOfferCheckoutPrice,
  normalizeSpecialOfferRow,
  RenewalPackageCategoryConflictError,
} from '../specialOfferService.js';
import {
  validateRenewPrice,
  createRenewRequest,
} from '../../controllers/renewController.js';

const GB = 1024 * 1024 * 1024;

// Strict schema-aware mock DB matching production columns verified in sql_migration.sql / supabase_schema.sql
const ALLOWED_SCHEMA_COLUMNS: Record<string, Set<string>> = {
  vpn_accounts: new Set([
    'id',
    'user_id',
    'order_id',
    'email',
    'remark',
    'uuid',
    'vless_url',
    'subscription_url',
    'server_id',
    'server_name',
    'port',
    'flow',
    'expiry_time',
    'expiry_date',
    'total_bytes',
    'used_bytes',
    'status',
    'enable',
    'is_trial',
    'activated_at',
    'expires_at',
    'data_limit',
    'created_at',
    'updated_at',
  ]),
  vpn_configs: new Set([
    'id',
    'customer_uid',
    'order_id',
    'package_name',
    'package_type',
    'config_name',
    'uuid',
    'subscription_url',
    'vless_url',
    'server_address',
    'server',
    'sni',
    'inbound_id',
    'traffic_limit',
    'expiry_time',
    'expiry_date',
    'enabled',
    'status',
    'is_trial',
    'activated_at',
    'expires_at',
    'data_limit',
    'created_at',
  ]),
  orders: new Set([
    'id',
    'order_id',
    'customer_id',
    'email',
    'package_name',
    'template_id',
    'amount',
    'payment_method',
    'payment_status',
    'status',
    'client_uuid',
    'expiry_date',
    'provisioning_status',
    'is_trial',
    'created_at',
  ]),
  renew_requests: new Set([
    'id',
    'user_id',
    'user_email',
    'plan_name',
    'amount',
    'payment_method',
    'slip_url',
    'notes',
    'status',
    'provisioning_status',
    'created_at',
  ]),
  settings: new Set(['id', 'data', 'updated_at']),
  discounts: new Set(['id', 'name', 'discount_amount', 'package_ids', 'is_active']),
  special_offers: new Set([
    'id',
    'name',
    'duration_months',
    'package_ids',
    'promotional_price',
    'is_enabled',
    'is_visible',
  ]),
  notifications: new Set(['id', 'user_id', 'user_email', 'title', 'message', 'type', 'created_at']),
};

function createStrictSchemaMockDb(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    vpn_accounts: [],
    vpn_configs: [],
    orders: [],
    renew_requests: [],
    settings: [],
    discounts: [],
    special_offers: [],
    notifications: [],
    ...seed,
  };

  const makeQuery = (table: string) => {
    const filters: Array<[string, string, any]> = [];
    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: any = null;
    let selectedCols: string | null = null;

    const assertSelectedColumnsValid = (cols: string) => {
      if (!cols || cols.trim() === '*') return;
      const allowed = ALLOWED_SCHEMA_COLUMNS[table];
      if (!allowed) return;
      for (const rawCol of cols.split(',')) {
        const col = rawCol.trim();
        if (!col) continue;
        assert.ok(
          allowed.has(col),
          `Invalid column "${col}" selected on table "${table}" (does not exist in production schema)`
        );
      }
    };

    const matchesFilters = (row: any) =>
      filters.every(([op, col, val]) => {
        const rv = row?.[col];
        if (op === 'eq') return rv !== null && rv !== undefined && String(rv) === String(val);
        if (op === 'neq') return String(rv) !== String(val);
        if (op === 'gte') return String(rv || '') >= String(val || '');
        return true;
      });

    const exec = async (singleMode: 'many' | 'maybeSingle') => {
      if (selectedCols) assertSelectedColumnsValid(selectedCols);
      const list = tables[table] || [];
      if (mode === 'select') {
        const rows = list.filter(matchesFilters).map((r) => ({ ...r }));
        return { data: singleMode === 'maybeSingle' ? rows[0] || null : rows, error: null };
      }
      if (mode === 'insert') {
        const rec = { id: payload.id || `${table}-${list.length + 1}`, ...payload };
        list.push(rec);
        tables[table] = list;
        return { data: singleMode === 'maybeSingle' ? { ...rec } : [{ ...rec }], error: null };
      }
      if (mode === 'update') {
        const updated: any[] = [];
        for (let i = 0; i < list.length; i++) {
          if (matchesFilters(list[i])) {
            list[i] = { ...list[i], ...payload };
            updated.push({ ...list[i] });
          }
        }
        return { data: singleMode === 'maybeSingle' ? updated[0] || null : updated, error: null };
      }
      return { data: null, error: null };
    };

    const q: any = {
      select: (cols?: string) => {
        if (cols) selectedCols = cols;
        return q;
      },
      insert: (p: any) => {
        mode = 'insert';
        payload = p;
        return q;
      },
      update: (p: any) => {
        mode = 'update';
        payload = p;
        return q;
      },
      eq: (col: string, val: any) => {
        filters.push(['eq', col, val]);
        return q;
      },
      neq: (col: string, val: any) => {
        filters.push(['neq', col, val]);
        return q;
      },
      gte: (col: string, val: any) => {
        filters.push(['gte', col, val]);
        return q;
      },
      order: () => q,
      limit: () => q,
      maybeSingle: () => exec('maybeSingle'),
      single: () => exec('maybeSingle'),
      then: (res: any, rej: any) => exec('many').then(res, rej),
    };
    return q;
  };

  return {
    tables,
    from: (table: string) => makeQuery(table),
  };
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('RCAT-BE-1: Backend resolveVpnAccountPackage gives authoritative matchedPackage category precedence over forged fields', () => {
  const sim = resolveVpnAccountPackage(
    {
      packageId: 'dialog_zoom_224',
      packageName: 'DIALOG ZOOM 224',
      planId: 'router_unlimited',
      category: 'ROUTER',
      packageType: 'Router Unlimited',
    },
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(sim.category, 'SIM');
  assert.equal(sim.planId, 'sim_100');
  assert.equal(sim.canonicalPackageId, 'dialog_zoom_224');

  const router = resolveVpnAccountPackage(
    {
      packageId: 'slt_fiber_zoom',
      packageName: 'SLT FIBER ZOOM',
      planId: 'sim_100',
      category: 'SIM',
      packageType: 'SIM 100GB',
    },
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(router.category, 'ROUTER');
  assert.equal(router.planId, 'router_unlimited');
});

test('RCAT-BE-2: verifyRenewalCheckoutPrice rejects forged SIM-to-Router and Router-to-SIM requests with CONFLICTING_PACKAGE_CATEGORY_METADATA using strict schema columns', async () => {
  const simUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const routerUuid = 'bbbbbbbb-2222-4222-8222-222222222222';
  const db = createStrictSchemaMockDb({
    vpn_accounts: [
      {
        id: 'acc-sim-dialog224',
        user_id: 'uid-1',
        email: 'cust1@example.com',
        order_id: 'ord-sim-1',
        remark: 'DIALOG ZOOM 224',
        uuid: simUuid,
        data_limit: '100GB',
        total_bytes: 100 * GB,
      },
      {
        id: 'acc-router-slt',
        user_id: 'uid-1',
        email: 'cust1@example.com',
        order_id: 'ord-router-1',
        remark: 'SLT FIBER ZOOM',
        uuid: routerUuid,
        data_limit: 'Unlimited',
        total_bytes: 0,
      },
    ],
    vpn_configs: [
      {
        id: 'cfg-sim-1',
        customer_uid: 'uid-1',
        order_id: 'ord-sim-1',
        package_name: 'DIALOG ZOOM 224',
        package_type: 'SIM 100GB',
        config_name: 'DIALOG ZOOM 224',
        data_limit: '100GB',
        uuid: simUuid,
      },
      {
        id: 'cfg-router-1',
        customer_uid: 'uid-1',
        order_id: 'ord-router-1',
        package_name: 'SLT FIBER ZOOM',
        package_type: 'Router Unlimited',
        config_name: 'SLT FIBER ZOOM',
        data_limit: 'Unlimited',
        uuid: routerUuid,
      },
    ],
    orders: [
      {
        id: '10000000-0000-4000-8000-000000000001',
        order_id: 'ord-sim-1',
        customer_id: 'uid-1',
        email: 'cust1@example.com',
        package_name: 'DIALOG ZOOM 224',
        template_id: '3085ff4c-3c00-4cf0-946c-d04245a29f21',
        client_uuid: simUuid,
        payment_method: JSON.stringify({ packageId: 'dialog_zoom_224', category: 'SIM' }),
      },
      {
        id: '10000000-0000-4000-8000-000000000002',
        order_id: 'ord-router-1',
        customer_id: 'uid-1',
        email: 'cust1@example.com',
        package_name: 'SLT FIBER ZOOM',
        template_id: 'd27e7c88-0c74-4c99-b15a-07bd57a17bc1',
        client_uuid: routerUuid,
        payment_method: JSON.stringify({ packageId: 'slt_fiber_zoom', category: 'ROUTER' }),
      },
    ],
  });

  // Valid SIM 100GB renewal
  const okSim = await verifyRenewalCheckoutPrice({
    durationMonths: 1,
    packageId: 'dialog_zoom_224',
    packageName: 'DIALOG ZOOM 224',
    planId: 'sim_100',
    category: 'SIM',
    packageType: 'SIM 100GB',
    vpnAccountUuid: simUuid,
    vpnAccountId: 'acc-sim-dialog224',
    dbClient: db,
    customPlans: DEFAULT_PLAN_PRICING,
    customPackages: DEFAULT_STORE_PACKAGES,
    customDiscounts: [],
  });
  assert.equal(okSim.category, 'SIM');
  assert.equal(okSim.planId, 'sim_100');
  assert.equal(okSim.finalPrice, DEFAULT_PLAN_PRICING.sim100);

  // Valid Router Unlimited renewal
  const okRouter = await verifyRenewalCheckoutPrice({
    durationMonths: 1,
    packageId: 'slt_fiber_zoom',
    packageName: 'SLT FIBER ZOOM',
    planId: 'router_unlimited',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    vpnAccountUuid: routerUuid,
    vpnAccountId: 'acc-router-slt',
    dbClient: db,
    customPlans: DEFAULT_PLAN_PRICING,
    customPackages: DEFAULT_STORE_PACKAGES,
    customDiscounts: [],
  });
  assert.equal(okRouter.category, 'ROUTER');
  assert.equal(okRouter.planId, 'router_unlimited');
  assert.equal(okRouter.finalPrice, DEFAULT_PLAN_PRICING.routerUnlimited);

  // Forged SIM -> Router attempts
  const forgedSimPayloads = [
    { planId: 'router_unlimited' },
    { category: 'ROUTER' },
    { packageType: 'Router Unlimited' },
    { packageId: 'slt_fiber_zoom', packageName: 'SLT FIBER ZOOM', planId: 'router_unlimited' },
  ];
  for (const patch of forgedSimPayloads) {
    await assert.rejects(
      async () =>
        verifyRenewalCheckoutPrice({
          durationMonths: 1,
          vpnAccountUuid: simUuid,
          vpnAccountId: 'acc-sim-dialog224',
          dbClient: db,
          customPlans: DEFAULT_PLAN_PRICING,
          customPackages: DEFAULT_STORE_PACKAGES,
          customDiscounts: [],
          ...patch,
        }),
      (err: any) =>
        err instanceof RenewalPackageCategoryConflictError &&
        err.code === 'CONFLICTING_PACKAGE_CATEGORY_METADATA'
    );
  }

  // Forged Router -> SIM attempts (both sim_100 and sim_unlimited)
  const forgedRouterPayloads = [
    { planId: 'sim_100' },
    { planId: 'sim_unlimited' },
    { category: 'SIM' },
    { packageType: 'SIM 100GB' },
    { packageType: 'SIM Unlimited' },
    { packageId: 'hutch_zoom', packageName: 'HUTCH ZOOM', planId: 'sim_100' },
  ];
  for (const patch of forgedRouterPayloads) {
    await assert.rejects(
      async () =>
        verifyRenewalCheckoutPrice({
          durationMonths: 1,
          vpnAccountUuid: routerUuid,
          vpnAccountId: 'acc-router-slt',
          dbClient: db,
          customPlans: DEFAULT_PLAN_PRICING,
          customPackages: DEFAULT_STORE_PACKAGES,
          customDiscounts: [],
          ...patch,
        }),
      (err: any) =>
        err instanceof RenewalPackageCategoryConflictError &&
        err.code === 'CONFLICTING_PACKAGE_CATEGORY_METADATA'
    );
  }
});

test('RCAT-BE-3: validateRenewPrice and createRenewRequest enforce ownership BEFORE category resolution (403) and return HTTP 400 CONFLICTING_PACKAGE_CATEGORY_METADATA', async () => {
  const simUuid = 'cccccccc-3333-4333-8333-333333333333';
  const routerUuid = 'dddddddd-4444-4444-8444-444444444444';
  const db = createStrictSchemaMockDb({
    vpn_accounts: [
      {
        id: 'acc-owner-sim',
        user_id: 'owner-uid',
        email: 'owner@example.com',
        order_id: 'ord-1',
        remark: 'HUTCH ZOOM',
        uuid: simUuid,
        data_limit: '100GB',
        total_bytes: 100 * GB,
      },
      {
        id: 'acc-owner-router',
        user_id: 'owner-uid',
        email: 'owner@example.com',
        order_id: 'ord-2',
        remark: 'DIALOG ZOOM',
        uuid: routerUuid,
        data_limit: 'Unlimited',
        total_bytes: 0,
      },
    ],
    vpn_configs: [
      {
        id: 'cfg-1',
        customer_uid: 'owner-uid',
        order_id: 'ord-1',
        package_name: 'HUTCH ZOOM',
        package_type: 'SIM 100GB',
        data_limit: '100GB',
        uuid: simUuid,
      },
      {
        id: 'cfg-2',
        customer_uid: 'owner-uid',
        order_id: 'ord-2',
        package_name: 'DIALOG ZOOM',
        package_type: 'Router Unlimited',
        data_limit: 'Unlimited',
        uuid: routerUuid,
      },
    ],
  });

  // 1. Cross-user ownership failure in validateRenewPrice BEFORE category mismatch error (must be 403, NOT 400)
  const reqCrossOwnerValidate: any = {
    user: { uid: 'attacker-uid', email: 'attacker@example.com' },
    dbClient: db,
    body: {
      durationMonths: 1,
      planId: 'router_unlimited',
      category: 'ROUTER',
      vpnAccountUuid: simUuid,
      vpnAccountId: 'acc-owner-sim',
    },
  };
  const resCrossOwnerValidate = createMockRes();
  await validateRenewPrice(reqCrossOwnerValidate, resCrossOwnerValidate);
  assert.equal(resCrossOwnerValidate.statusCode, 403);
  assert.equal(resCrossOwnerValidate.body?.code, undefined);

  // 2. Owner forged SIM -> Router on validateRenewPrice -> 400 CONFLICTING_PACKAGE_CATEGORY_METADATA
  const reqForgedValidate: any = {
    user: { uid: 'owner-uid', email: 'owner@example.com' },
    dbClient: db,
    body: {
      durationMonths: 1,
      planId: 'router_unlimited',
      category: 'ROUTER',
      packageType: 'Router Unlimited',
      packageId: 'hutch_zoom',
      packageName: 'HUTCH ZOOM',
      vpnAccountUuid: simUuid,
      vpnAccountId: 'acc-owner-sim',
    },
  };
  const resForgedValidate = createMockRes();
  await validateRenewPrice(reqForgedValidate, resForgedValidate);
  assert.equal(resForgedValidate.statusCode, 400);
  assert.equal(resForgedValidate.body?.code, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');

  // 3. Owner forged Router -> SIM Unlimited on validateRenewPrice -> 400 CONFLICTING_PACKAGE_CATEGORY_METADATA
  const reqForgedRouterValidate: any = {
    user: { uid: 'owner-uid', email: 'owner@example.com' },
    dbClient: db,
    body: {
      durationMonths: 1,
      planId: 'sim_unlimited',
      category: 'SIM',
      packageType: 'SIM Unlimited',
      vpnAccountUuid: routerUuid,
      vpnAccountId: 'acc-owner-router',
    },
  };
  const resForgedRouterValidate = createMockRes();
  await validateRenewPrice(reqForgedRouterValidate, resForgedRouterValidate);
  assert.equal(resForgedRouterValidate.statusCode, 400);
  assert.equal(resForgedRouterValidate.body?.code, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');

  // 4. Owner forged SIM -> Router on createRenewRequest -> 400 CONFLICTING_PACKAGE_CATEGORY_METADATA & zero rows inserted
  const reqForgedCreate: any = {
    user: { uid: 'owner-uid', email: 'owner@example.com' },
    dbClient: db,
    body: {
      durationMonths: 1,
      planId: 'router_unlimited',
      category: 'ROUTER',
      packageType: 'Router Unlimited',
      vpn_account_id: 'acc-owner-sim',
      uuid: simUuid,
      slipUrl: 'payment-slips/renewals/owner-uid/slip.png',
    },
  };
  const resForgedCreate = createMockRes();
  await createRenewRequest(reqForgedCreate, resForgedCreate);
  assert.equal(resForgedCreate.statusCode, 400);
  assert.equal(resForgedCreate.body?.code, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
  assert.equal(db.tables.renew_requests.length, 0);

  // 5. Owner forged Router -> SIM 100GB on createRenewRequest -> 400 CONFLICTING_PACKAGE_CATEGORY_METADATA & zero rows inserted
  const reqForgedRouterCreate: any = {
    user: { uid: 'owner-uid', email: 'owner@example.com' },
    dbClient: db,
    body: {
      durationMonths: 1,
      planId: 'sim_100',
      category: 'SIM',
      packageType: 'SIM 100GB',
      vpn_account_id: 'acc-owner-router',
      uuid: routerUuid,
      slipUrl: 'payment-slips/renewals/owner-uid/slip.png',
    },
  };
  const resForgedRouterCreate = createMockRes();
  await createRenewRequest(reqForgedRouterCreate, resForgedRouterCreate);
  assert.equal(resForgedRouterCreate.statusCode, 400);
  assert.equal(resForgedRouterCreate.body?.code, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
  assert.equal(db.tables.renew_requests.length, 0);
});

test('RCAT-BE-4: Missing, ambiguous, or conflicting authoritative DB category fails closed without guessing', async () => {
  const missingCatUuid = 'eeeeeeee-5555-4555-8555-555555555555';
  const conflictingCatUuid = 'ffffffff-6666-4666-8666-666666666666';

  const db = createStrictSchemaMockDb({
    vpn_accounts: [
      {
        id: 'acc-missing-cat',
        user_id: 'uid-4',
        email: 'u4@example.com',
        remark: 'plain_legacy_client_77',
        uuid: missingCatUuid,
        data_limit: 'Unlimited',
        total_bytes: 0,
      },
      {
        id: 'acc-conflict-cat',
        user_id: 'uid-4',
        email: 'u4@example.com',
        order_id: 'ord-conflict',
        remark: 'DIALOG ZOOM 224',
        uuid: conflictingCatUuid,
        data_limit: '100GB',
        total_bytes: 100 * GB,
      },
    ],
    vpn_configs: [
      {
        id: 'cfg-conflict',
        customer_uid: 'uid-4',
        order_id: 'ord-conflict',
        package_name: 'SLT FIBER ZOOM',
        package_type: 'Router Unlimited',
        data_limit: 'Unlimited',
        uuid: conflictingCatUuid,
      },
    ],
  });

  // Missing category on Unlimited account must fail closed
  await assert.rejects(
    async () =>
      verifyRenewalCheckoutPrice({
        durationMonths: 1,
        planId: 'router_unlimited',
        category: 'ROUTER',
        vpnAccountUuid: missingCatUuid,
        vpnAccountId: 'acc-missing-cat',
        dbClient: db,
        customPlans: DEFAULT_PLAN_PRICING,
        customPackages: DEFAULT_STORE_PACKAGES,
      }),
    (err: any) => err?.code === 'CONFLICTING_PACKAGE_CATEGORY_METADATA'
  );

  // Conflicting DB category (SIM vpn_accounts + ROUTER vpn_configs) must fail closed
  await assert.rejects(
    async () =>
      verifyRenewalCheckoutPrice({
        durationMonths: 1,
        planId: 'sim_100',
        category: 'SIM',
        vpnAccountUuid: conflictingCatUuid,
        vpnAccountId: 'acc-conflict-cat',
        dbClient: db,
        customPlans: DEFAULT_PLAN_PRICING,
        customPackages: DEFAULT_STORE_PACKAGES,
      }),
    (err: any) => err?.code === 'CONFLICTING_PACKAGE_CATEGORY_METADATA'
  );
});

test('RCAT-BE-5: Legacy identifiable accounts remain compatible and Store Special Offer checkout remains unaffected', async () => {
  const legacySltUuid = '12121212-1212-4121-8121-121212121212';
  const db = createStrictSchemaMockDb({
    vpn_accounts: [
      {
        id: 'acc-legacy-slt',
        user_id: 'uid-5',
        email: 'u5@example.com',
        remark: 'legacy_slt_user_99',
        uuid: legacySltUuid,
        data_limit: 'Unlimited',
        total_bytes: 0,
      },
    ],
  });

  // Compatible legacy Router renewal succeeds
  const legacyRes = await verifyRenewalCheckoutPrice({
    durationMonths: 1,
    planId: 'router_unlimited',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    vpnAccountUuid: legacySltUuid,
    vpnAccountId: 'acc-legacy-slt',
    dbClient: db,
    customPlans: DEFAULT_PLAN_PRICING,
    customPackages: DEFAULT_STORE_PACKAGES,
    customDiscounts: [],
  });
  assert.equal(legacyRes.category, 'ROUTER');
  assert.equal(legacyRes.planId, 'router_unlimited');
  assert.equal(legacyRes.finalPrice, DEFAULT_PLAN_PRICING.routerUnlimited);

  // Incompatible tier on legacy Router account fails with CONFLICTING_PACKAGE_CATEGORY_METADATA
  await assert.rejects(
    async () =>
      verifyRenewalCheckoutPrice({
        durationMonths: 1,
        planId: 'sim_100',
        category: 'SIM',
        packageType: 'SIM 100GB',
        vpnAccountUuid: legacySltUuid,
        vpnAccountId: 'acc-legacy-slt',
        dbClient: db,
        customPlans: DEFAULT_PLAN_PRICING,
        customPackages: DEFAULT_STORE_PACKAGES,
      }),
    (err: any) => err?.code === 'CONFLICTING_PACKAGE_CATEGORY_METADATA'
  );

  // Store new-order Special Offer checkout (verifySpecialOfferCheckoutPrice) continues working cleanly
  const offer = normalizeSpecialOfferRow({
    id: 'store-offer-1',
    name: '3 Months Dialog Zoom 224 Offer',
    duration_months: 3,
    package_ids: ['dialog_zoom_224'],
    promotional_price: 550,
    is_enabled: true,
    is_visible: true,
  });
  const storeVerified = await verifySpecialOfferCheckoutPrice({
    offerId: 'store-offer-1',
    packageId: 'dialog_zoom_224',
    packageName: 'DIALOG ZOOM 224',
    duration: '3 Months',
    customPlans: DEFAULT_PLAN_PRICING,
    customOffers: [offer],
    customPackages: DEFAULT_STORE_PACKAGES,
  });
  assert.equal(storeVerified.packageId, 'dialog_zoom_224');
  assert.equal(storeVerified.finalPrice, 550);
  assert.equal(storeVerified.monthlyPrice, DEFAULT_PLAN_PRICING.sim100);
});
