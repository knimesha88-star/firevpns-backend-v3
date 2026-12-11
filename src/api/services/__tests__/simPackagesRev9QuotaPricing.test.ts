import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PLAN_PRICING,
  DEFAULT_STORE_PACKAGES,
  calculateVerifiedOrderPrice,
  convertMonthlyGbToSafeBytes,
  getAllAvailablePackages,
  getBaseOriginalPriceWithConfig,
  getEffectivePackageTierQuotas,
  invalidatePricingCache,
  normalizePlanPricingConfig,
  parsePackageQuotaKey,
  saveLivePlanPricing,
  validateDiscountPayload,
  DiscountRecord,
  PlanPricingConfig,
} from '../discountService.js';
import {
  getAdminDiscountsHandler,
  getAdminAppSettingsHandler,
  saveAdminAppSettingsHandler,
  saveAdminPricingHandler,
  validateOrderPriceHandler,
} from '../../controllers/discountController.js';
import {
  calculateSpecialOfferPackageBreakdown,
  resolveVpnAccountPackage,
  SpecialOfferRecord,
  verifyRenewalCheckoutPrice,
  verifySpecialOfferCheckoutPrice,
} from '../specialOfferService.js';
import {
  createRenewRequest,
  executeRenewalApproval,
  validateRenewPrice,
} from '../../controllers/renewController.js';
import {
  provisionOrderClient,
  resolveAuthoritativeRenewalQuota,
  XuiInbound,
} from '../xuiService.js';
import { signOrderVerificationMetadata, verifyOrderVerificationSignature } from '../orderIntegrityService.js';
import { supabase, supabaseAdmin } from '../../../lib/supabase.js';

if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_order_integrity_key_for_unit_tests_01';
}

const GB = 1024 * 1024 * 1024;

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: null,
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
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

function createInMemorySupabaseDb(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    settings: [],
    discounts: [],
    special_offers: [],
    provision_templates: [],
    vpn_accounts: [],
    vpn_configs: [],
    vpn_entitlement_grants: [],
    orders: [],
    renew_requests: [],
    payment_receipt_claims: [],
    notifications: [],
    ...seed,
  };

  const locks = new Map<string, any>();

  const makeQuery = (table: string) => {
    const filters: Array<[string, string, any]> = [];
    let mode: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: any = null;
    let conflictCol = 'id';
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitCount: number | null = null;

    const matchesFilters = (row: any) =>
      filters.every(([op, col, val]) => {
        const rv = row?.[col];
        if (op === 'eq') return rv !== null && rv !== undefined && String(rv) === String(val);
        if (op === 'neq') return String(rv) !== String(val);
        if (op === 'is') return (rv ?? null) === val;
        if (op === 'ilike') return String(rv || '').toLowerCase() === String(val || '').toLowerCase();
        if (op === 'in') return Array.isArray(val) && val.includes(rv);
        if (op === 'gte') return String(rv || '') >= String(val || '');
        return true;
      });

    const exec = async (singleMode: 'many' | 'maybeSingle') => {
      const list = tables[table] || [];
      if (mode === 'select') {
        let rows = list.filter(matchesFilters).map((r) => ({ ...r }));
        if (orderCol) {
          rows.sort((a, b) => {
            const av = a?.[orderCol!] ?? '';
            const bv = b?.[orderCol!] ?? '';
            return orderAsc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
          });
        }
        if (limitCount !== null) rows = rows.slice(0, limitCount);
        return { data: singleMode === 'maybeSingle' ? rows[0] || null : rows, error: null };
      }
      if (mode === 'insert') {
        const items = Array.isArray(payload) ? payload : [payload];
        const inserted: any[] = [];
        for (const p of items) {
          const rec = { id: p.id || `${table}-${list.length + 1}`, ...p };
          list.push(rec);
          inserted.push({ ...rec });
        }
        tables[table] = list;
        return { data: singleMode === 'maybeSingle' ? inserted[0] || null : inserted, error: null };
      }
      if (mode === 'upsert') {
        const items = Array.isArray(payload) ? payload : [payload];
        const saved: any[] = [];
        for (const p of items) {
          const idx = list.findIndex((r) => String(r?.[conflictCol]) === String(p?.[conflictCol]));
          if (idx >= 0) {
            list[idx] = { ...list[idx], ...p };
            saved.push({ ...list[idx] });
          } else {
            const rec = { id: p.id || `${table}-${list.length + 1}`, ...p };
            list.push(rec);
            saved.push({ ...rec });
          }
        }
        tables[table] = list;
        return { data: singleMode === 'maybeSingle' ? saved[0] || null : saved, error: null };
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
      if (mode === 'delete') {
        const kept: any[] = [];
        const removed: any[] = [];
        for (const r of list) {
          if (matchesFilters(r)) removed.push({ ...r });
          else kept.push(r);
        }
        tables[table] = kept;
        return { data: singleMode === 'maybeSingle' ? removed[0] || null : removed, error: null };
      }
      return { data: null, error: null };
    };

    const q: any = {
      select: () => q,
      insert: (p: any) => {
        mode = 'insert';
        payload = p;
        return q;
      },
      upsert: (p: any, opts?: { onConflict?: string }) => {
        mode = 'upsert';
        payload = p;
        if (opts?.onConflict) conflictCol = opts.onConflict;
        return q;
      },
      update: (p: any) => {
        mode = 'update';
        payload = p;
        return q;
      },
      delete: () => {
        mode = 'delete';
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
      ilike: (col: string, val: any) => {
        filters.push(['ilike', col, val]);
        return q;
      },
      in: (col: string, val: any) => {
        filters.push(['in', col, val]);
        return q;
      },
      is: (col: string, val: any) => {
        filters.push(['is', col, val]);
        return q;
      },
      gte: (col: string, val: any) => {
        filters.push(['gte', col, val]);
        return q;
      },
      order: (col: string, o?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = o?.ascending !== false;
        return q;
      },
      limit: (n: number) => {
        limitCount = n;
        return q;
      },
      maybeSingle: () => exec('maybeSingle'),
      single: () => exec('maybeSingle'),
      then: (res: any, rej: any) => exec('many').then(res, rej),
    };
    return q;
  };

  return {
    tables,
    locks,
    from: (table: string) => makeQuery(table),
    rpc: async (fn: string, args: any) => {
      if (fn === 'acquire_provisioning_lock') {
        const key = String(args.p_operation_key);
        locks.set(key, {
          operation_key: key,
          operation_type: args.p_operation_type,
          target_id: args.p_target_id,
          lock_owner_id: args.p_lock_owner_id,
          status: 'in_progress',
        });
        return {
          data: [{ acquired: true, stale_recovery: false, previous_status: null, holder_owner_id: args.p_lock_owner_id }],
          error: null,
        };
      }
      if (fn === 'renew_provisioning_lock') return { data: true, error: null };
      if (fn === 'release_provisioning_lock') return { data: true, error: null };
      if (fn === 'verify_receipt_hash_and_lock_claim' || fn === 'register_payment_receipt_claim') {
        return { data: [{ claimed: true, conflict: false }], error: null };
      }
      return { data: null, error: null };
    },
  };
}

function patchSupabase(t: test.TestContext, mockDb: ReturnType<typeof createInMemorySupabaseDb>) {
  const origAdminFrom = supabaseAdmin ? (supabaseAdmin as any).from : null;
  const origSupaFrom = (supabase as any).from;
  if (supabaseAdmin) (supabaseAdmin as any).from = mockDb.from;
  (supabase as any).from = mockDb.from;
  t.after(() => {
    if (supabaseAdmin && origAdminFrom) (supabaseAdmin as any).from = origAdminFrom;
    (supabase as any).from = origSupaFrom;
    invalidatePricingCache();
  });
  invalidatePricingCache();
}

function buildLiveInbound(clients: any[], id = 2): XuiInbound {
  return {
    id,
    up: 0,
    down: 0,
    total: 0,
    remark: 'SIM / ROUTER INBOUND',
    enable: true,
    expiryTime: 0,
    port: 443,
    tag: `inbound-${id}`,
    protocol: 'vless',
    settings: JSON.stringify({ clients }),
    streamSettings: JSON.stringify({ network: 'tcp', security: 'none' }),
    sniffing: JSON.stringify({ enabled: true, destOverride: ['http', 'tls'] }),
    clientStats: [],
  };
}

function signOrderExtra(orderRow: any, extra: Record<string, any>): string {
  return JSON.stringify(
    signOrderVerificationMetadata({
      entityType: 'order',
      order: orderRow,
      extra,
    })
  );
}

function signRenewalNotes(reqRow: any, extra: Record<string, any>): string {
  return JSON.stringify(
    signOrderVerificationMetadata({
      entityType: 'renewal',
      order: reqRow,
      extra,
    })
  );
}

test('REV9-1: All 17 canonical IDs & approved global defaults preserved while independent per-SIM finite GB + price overrides apply cleanly', async () => {
  assert.equal(DEFAULT_STORE_PACKAGES.length, 17);
  const canonicalSimIds = [
    'hutch_zoom',
    'dialog_tiktok',
    'dialog_zoom_224',
    'dialog_social',
    'mobitel_zoom',
    'airtel_social',
    'airtel_tiktok',
    'airtel_youtube',
    'airtel_zoom',
    'hutch_tu_299',
    'hutch_gaming',
    'hutch_social',
    'dialog_youtube',
  ];
  const canonicalRouterIds = ['dialog_zoom', 'slt_fiber_zoom', 'slt_fiber_netflix', 'slt_zoom'];

  for (const id of canonicalSimIds) {
    assert.ok(DEFAULT_STORE_PACKAGES.some((p) => p.id === id && p.category === 'SIM'), `Missing SIM ${id}`);
  }
  for (const id of canonicalRouterIds) {
    assert.ok(DEFAULT_STORE_PACKAGES.some((p) => p.id === id && p.category === 'ROUTER'), `Missing ROUTER ${id}`);
  }

  assert.equal(DEFAULT_PLAN_PRICING.sim50, 150);
  assert.equal(DEFAULT_PLAN_PRICING.sim100, 250);
  assert.equal(DEFAULT_PLAN_PRICING.sim200, 300);
  assert.equal(DEFAULT_PLAN_PRICING.simUnlimited, 400);
  assert.equal(DEFAULT_PLAN_PRICING.routerUnlimited, 600);
  assert.equal(DEFAULT_PLAN_PRICING.sim50Gb, 50);
  assert.equal(DEFAULT_PLAN_PRICING.sim100Gb, 100);
  assert.equal(DEFAULT_PLAN_PRICING.sim200Gb, 200);

  // Admin customizes HUTCH ZOOM Tier 1 = 60GB / LKR 150 and Tier 2 = 120GB / LKR 260
  // DIALOG TIKTOK inherits Tier 1 = 50GB / LKR 150
  const rev9Config: PlanPricingConfig = normalizePlanPricingConfig({
    ...DEFAULT_PLAN_PRICING,
    packageQuotas: {
      'HUTCH_ZOOM:sim50': 60,
      'hutch_zoom:sim_100': 120,
    },
    packagePrices: {
      'hutch_zoom:sim50': 150,
      'hutch_zoom:sim100': 260,
    },
  });

  const hzQuotas = getEffectivePackageTierQuotas(rev9Config, { packageId: 'hutch_zoom' });
  assert.equal(hzQuotas.hasOverrides, true);
  assert.equal(hzQuotas.sim50Gb, 60);
  assert.equal(hzQuotas.sim100Gb, 120);
  assert.equal(hzQuotas.sim200Gb, 200);

  const dtQuotas = getEffectivePackageTierQuotas(rev9Config, { packageId: 'dialog_tiktok' });
  assert.equal(dtQuotas.hasOverrides, false);
  assert.equal(dtQuotas.sim50Gb, 50);
  assert.equal(dtQuotas.sim100Gb, 100);
  assert.equal(dtQuotas.sim200Gb, 200);

  // Verify checkout for all 1,2,3,4,6,12 months resolves HUTCH ZOOM 60GB cleanly
  for (const months of [1, 2, 3, 4, 6, 12] as const) {
    const hz60Calc = await calculateVerifiedOrderPrice({
      packageId: 'hutch_zoom',
      category: 'SIM',
      tierId: 'sim_50',
      monthlyQuotaGb: 60,
      durationMonths: months,
      customPricing: rev9Config,
      customDiscounts: [],
    });
    assert.equal(hz60Calc.tierId, 'sim_50');
    assert.equal(hz60Calc.monthlyQuotaGb, 60);
    assert.equal(hz60Calc.totalQuotaGb, 60 * months);
    assert.equal(hz60Calc.totalQuotaBytes, 60 * months * GB);
    assert.equal(hz60Calc.dataLimit, '60GB');
    assert.equal(hz60Calc.packageType, 'SIM 60GB');
    assert.equal(hz60Calc.finalPrice, 150 * months);

    // Sibling DIALOG TIKTOK still uses 50GB and rejects 60GB!
    const dt50Calc = await calculateVerifiedOrderPrice({
      packageId: 'dialog_tiktok',
      category: 'SIM',
      tierId: 'sim_50',
      monthlyQuotaGb: 50,
      durationMonths: months,
      customPricing: rev9Config,
      customDiscounts: [],
    });
    assert.equal(dt50Calc.monthlyQuotaGb, 50);
    assert.equal(dt50Calc.totalQuotaGb, 50 * months);
    assert.equal(dt50Calc.finalPrice, 150 * months);
  }

  // Router discount LKR 100/mo -> LKR 500
  const routerDiscount: DiscountRecord = {
    id: 'disc-r-100',
    name: 'Router 100 Off',
    description: '',
    discount_type: 'fixed',
    discount_amount: 100,
    discount_percentage: null,
    package_ids: ['dialog_zoom'],
    start_date: null,
    end_date: null,
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const routerCalc = await calculateVerifiedOrderPrice({
    packageId: 'dialog_zoom',
    category: 'ROUTER',
    tierId: 'router_unlimited',
    durationMonths: 1,
    customPricing: rev9Config,
    customDiscounts: [routerDiscount],
  });
  assert.equal(routerCalc.originalPrice, 600);
  assert.equal(routerCalc.finalPrice, 500);
});

test('REV9-2: Strict backend quota key/bounds/overflow/uniqueness/alias conflict validation and clear behavior', async (t) => {
  const initialUpdatedAt = '2026-12-10T00:00:00.000Z';
  const mockDb = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: initialUpdatedAt,
        data: {
          bank: { bankName: 'Commercial Bank', accountNumber: '8030687949' },
          contact: { phone: '0769225099' },
          social: { facebook: 'https://fb.com/firevpns' },
          currency: 'LKR',
          plans: { ...DEFAULT_PLAN_PRICING },
          packagePrices: { 'dialog_tiktok:sim50': 160 },
          packageQuotas: { 'dialog_tiktok:sim50': 55 },
        },
      },
    ],
  });
  patchSupabase(t, mockDb);

  // Reject Router, Unlimited, unsuffixed, and wildcard keys in packageQuotas
  assert.throws(() => parsePackageQuotaKey('hutch_zoom'), /INVALID_PACKAGE_QUOTA_KEY|syntax/i);
  assert.throws(() => parsePackageQuotaKey('dialog_zoom:sim50'), /Unlimited-only|does not support/i);
  assert.throws(() => parsePackageQuotaKey('hutch_zoom:simUnlimited'), /Only finite SIM tiers/i);
  assert.throws(() => parsePackageQuotaKey('hutch_zoom:routerUnlimited'), /Only finite SIM tiers/i);
  assert.throws(() => parsePackageQuotaKey('*:sim50'), /INVALID_PACKAGE_QUOTA_KEY|Invalid package identifier/i);

  // Reject HTTP 400 on saveAdminPricingHandler for 0, negative, float, string, > 10000
  for (const badVal of [0, -10, 55.5, '60.2', 'abc', 10001, true]) {
    const res = createMockRes();
    await saveAdminPricingHandler(
      {
        headers: {},
        body: { packageQuotas: { 'hutch_zoom:sim50': badVal } },
      } as any,
      res
    );
    assert.equal(res.statusCode, 400, `Expected 400 for packageQuotas=${String(badVal)}, got ${res.statusCode}`);
    assert.match(String(res.body?.code || ''), /INVALID_QUOTA_METADATA|INVALID_PACKAGE_QUOTA|QUOTA_OVERFLOW|INVALID_FINITE_QUOTA/i);
  }

  // Zero NEVER silently clears existing dialog_tiktok:sim50 quota!
  assert.equal(mockDb.tables.settings[0].data.packageQuotas['dialog_tiktok:sim50'], 55);

  // Reject overflow on 12-month byte math directly
  assert.throws(() => convertMonthlyGbToSafeBytes(10001, 12), /QUOTA_OVERFLOW|10000/);

  // Reject per-package 3-tier duplicate quota (hutch_zoom:sim50 = 100 collides with sim100=100)
  await assert.rejects(
    () => saveLivePlanPricing({ packageQuotas: { 'hutch_zoom:sim50': 100 } }),
    (err: any) => err.code === 'DUPLICATE_PACKAGE_TIER_QUOTA' && err.statusCode === 400
  );

  // Reject global sim100Gb change colliding with existing dialog_tiktok:sim50 (=55)
  await assert.rejects(
    () => saveLivePlanPricing({ sim100Gb: 55 }),
    (err: any) => err.code === 'DUPLICATE_PACKAGE_TIER_QUOTA' && err.statusCode === 400
  );

  // Reject conflicting alias overrides in packagePrices AND packageQuotas
  await assert.rejects(
    () =>
      saveLivePlanPricing({
        packageQuotas: {
          'hutch_zoom:sim50': 60,
          'HUTCH ZOOM:sim_50': 70,
        },
      }),
    (err: any) => err.code === 'CONFLICTING_PACKAGE_ALIAS_OVERRIDE' && err.statusCode === 400
  );
  await assert.rejects(
    () =>
      saveLivePlanPricing({
        packagePrices: {
          'hutch_zoom:sim50': 150,
          'HUTCH ZOOM:sim_50': 180,
        },
      }),
    (err: any) => err.code === 'CONFLICTING_PACKAGE_ALIAS_OVERRIDE' && err.statusCode === 400
  );

  // Explicit clear via clearPackageQuotaKeys / clearPackagePriceKeys resets ONLY targeted package while preserving others
  const clearedRes = createMockRes();
  await saveAdminPricingHandler(
    {
      headers: {},
      body: {
        packageQuotas: { 'hutch_zoom:sim50': 60 },
        packagePrices: { 'hutch_zoom:sim50': 155 },
        clearPackageQuotaKeys: ['dialog_tiktok:sim50'],
        clearPackagePriceKeys: ['dialog_tiktok:sim50'],
        expectedUpdatedAt: initialUpdatedAt,
      },
    } as any,
    clearedRes
  );
  assert.equal(clearedRes.statusCode, 200);
  const storedAfterClear = mockDb.tables.settings[0].data;
  assert.equal(storedAfterClear.packageQuotas['dialog_tiktok:sim50'], undefined);
  assert.equal(storedAfterClear.packagePrices['dialog_tiktok:sim50'], undefined);
  assert.equal(storedAfterClear.packageQuotas['hutch_zoom:sim50'], 60);
  assert.equal(storedAfterClear.packagePrices['hutch_zoom:sim50'], 155);
  assert.equal(storedAfterClear.bank.bankName, 'Commercial Bank');
  assert.equal(storedAfterClear.currency, 'LKR');
});

test('REV9-3: Atomic settings CAS returns HTTP 409 on stale token and SettingsManagement PATCH preserves per-package overrides & bank/contact/social', async (t) => {
  const t1 = '2026-12-10T01:00:00.000Z';
  const mockDb = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: t1,
        data: {
          bank: { bankName: 'Commercial Bank', accountNumber: '8030687949' },
          contact: { phone: '0769225099' },
          social: { facebook: 'https://fb.com/firevpns' },
          currency: 'LKR',
          plans: {
            ...DEFAULT_PLAN_PRICING,
            packagePrices: { 'hutch_zoom:sim50': 175 },
            packageQuotas: { 'hutch_zoom:sim50': 60 },
          },
          packagePrices: { 'hutch_zoom:sim50': 175 },
          packageQuotas: { 'hutch_zoom:sim50': 60 },
        },
      },
    ],
  });
  patchSupabase(t, mockDb);

  // Admin 1 reads updatedAt
  const getRes = createMockRes();
  await getAdminAppSettingsHandler({ headers: {} } as any, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.equal(getRes.body.settingsUpdatedAt, t1);

  // Admin 1 saves SettingsManagement global update (does NOT include packagePrices/packageQuotas in body)
  const saveOkRes = createMockRes();
  await saveAdminAppSettingsHandler(
    {
      headers: {},
      body: {
        bank: { bankName: 'Sampath Bank', accountNumber: '123456' },
        contact: { phone: '0770000000' },
        social: { instagram: 'https://ig.com/firevpns' },
        plans: {
          sim50: 160,
          sim100: 250,
          sim200: 300,
          simUnlimited: 400,
          routerUnlimited: 600,
          sim50Gb: 50,
          sim100Gb: 100,
          sim200Gb: 200,
        },
        expectedUpdatedAt: t1,
      },
    } as any,
    saveOkRes
  );
  assert.equal(saveOkRes.statusCode, 200);
  const t2 = saveOkRes.body.settingsUpdatedAt;
  assert.ok(t2 && t2 !== t1);

  // Per-package overrides + currency preserved!
  const stored = mockDb.tables.settings[0].data;
  assert.equal(stored.bank.bankName, 'Sampath Bank');
  assert.equal(stored.currency, 'LKR');
  assert.equal(stored.packagePrices['hutch_zoom:sim50'], 175);
  assert.equal(stored.packageQuotas['hutch_zoom:sim50'], 60);

  // Admin 2 with stale t1 token gets HTTP 409 SETTINGS_CONFLICT without overwriting Admin 1's changes!
  const staleRes = createMockRes();
  await saveAdminPricingHandler(
    {
      headers: {},
      body: {
        packageQuotas: { 'hutch_zoom:sim50': 75 },
        expectedUpdatedAt: t1,
      },
    } as any,
    staleRes
  );
  assert.equal(staleRes.statusCode, 409);
  assert.equal(staleRes.body.code, 'SETTINGS_CONFLICT');
  assert.equal(mockDb.tables.settings[0].data.packageQuotas['hutch_zoom:sim50'], 60);

  // Admin discounts endpoint also exposes settingsUpdatedAt & packages with packageQuotas
  const adminDiscRes = createMockRes();
  await getAdminDiscountsHandler({ headers: {} } as any, adminDiscRes);
  assert.equal(adminDiscRes.statusCode, 200);
  assert.equal(adminDiscRes.body.settingsUpdatedAt, t2);
  const hzPkg = adminDiscRes.body.packages.find((p: any) => p.id === 'hutch_zoom');
  assert.equal(hzPkg.packageQuotas.sim50Gb, 60);
});

test('REV9-4: Discount protection checks overridden quotas & prices; Special Offers resolve custom GB & single-discount rule cleanly', async (t) => {
  const pricing: PlanPricingConfig = normalizePlanPricingConfig({
    ...DEFAULT_PLAN_PRICING,
    packageQuotas: { 'hutch_zoom:sim50': 60 },
    packagePrices: { 'hutch_zoom:sim50': 140 },
  });

  // Fixed LKR 140 discount fails because hutch_zoom Tier 1 (60GB) is LKR 140 -> LKR 0
  const badDisc = await validateDiscountPayload(
    {
      name: 'Invalid 140 Off',
      discount_type: 'fixed',
      discount_amount: 140,
      package_ids: ['hutch_zoom'],
      is_active: true,
    },
    [],
    undefined,
    undefined,
    pricing,
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(badDisc.valid, false);
  assert.match(badDisc.error || '', /60GB/);

  // Special Offer for 3 Months on HUTCH ZOOM with custom Tier 1 quota/price
  const offer3m: SpecialOfferRecord = {
    id: 'offer-hz-3m',
    name: 'Hutch Zoom 3M Special',
    description: '',
    duration_months: 3,
    duration_days: 90,
    duration_label: '3 Months',
    promotional_price: 550,
    banner_text: null,
    badge_text: 'SAVE',
    start_date: null,
    end_date: null,
    package_ids: ['hutch_zoom'],
    is_enabled: true,
    is_visible: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  // Setup DB for validateOrderPriceHandler with regular discount + special offer
  const mockDb = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: '2026-12-10T02:00:00.000Z',
        data: {
          plans: {
            ...DEFAULT_PLAN_PRICING,
            packageQuotas: { 'hutch_zoom:sim50': 60, 'hutch_zoom:sim100': 125 },
            packagePrices: { 'hutch_zoom:sim50': 140, 'hutch_zoom:sim100': 260 },
          },
        },
      },
    ],
    discounts: [
      {
        id: 'disc-reg-20',
        name: 'Reg 20',
        discount_type: 'fixed',
        discount_amount: 20,
        package_ids: ['hutch_zoom'],
        is_active: true,
      },
    ],
    special_offers: [offer3m],
  });
  patchSupabase(t, mockDb);

  // Special offer checkout on 125GB (sim_100) uses 260*3=780 normal vs 550 promo without double-discounting Reg 20
  const offerRes = createMockRes();
  await validateOrderPriceHandler(
    {
      body: {
        offerId: 'offer-hz-3m',
        packageId: 'hutch_zoom',
        category: 'SIM',
        tierId: 'sim_100',
        durationMonths: 3,
        submittedFinalPrice: 550,
      },
    } as any,
    offerRes
  );
  assert.equal(offerRes.statusCode, 200);
  assert.equal(offerRes.body.verified.originalPrice, 780);
  assert.equal(offerRes.body.verified.finalPrice, 550);
  assert.equal(offerRes.body.verified.monthlyQuotaGb, 125);
  assert.equal(offerRes.body.verified.totalQuotaGb, 375);

  const bd = calculateSpecialOfferPackageBreakdown(offer3m, DEFAULT_STORE_PACKAGES[0], {
    ...DEFAULT_PLAN_PRICING,
    packageQuotas: { 'hutch_zoom:sim100': 125 },
    packagePrices: { 'hutch_zoom:sim100': 260 },
  });
  assert.equal(bd.package_type, 'SIM 125GB');
  assert.equal(bd.original_total_price, 780);
  assert.equal(bd.amount_saved, 230);
});

test('REV9-5: Renewal identity resolves from owned DB account, blocks cross-package/tier spoofing & unknown GB guessing', async (t) => {
  const hzUuid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const mockDb = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: '2026-12-10T03:00:00.000Z',
        data: {
          plans: {
            ...DEFAULT_PLAN_PRICING,
            packageQuotas: { 'hutch_zoom:sim50': 60 },
            packagePrices: { 'hutch_zoom:sim50': 155 },
          },
          packageQuotas: { 'hutch_zoom:sim50': 60 },
          packagePrices: { 'hutch_zoom:sim50': 155 },
        },
      },
    ],
    vpn_accounts: [
      {
        id: 'acc-hz-1',
        user_id: 'cust-hz',
        uuid: hzUuid,
        email: 'hz@example.com',
        remark: 'HUTCH ZOOM',
        order_id: 'ord-hz-1',
        status: 'active',
        enable: true,
        data_limit: '60GB',
        total_bytes: 60 * GB,
      },
    ],
    vpn_configs: [
      {
        id: 'cfg-hz-1',
        customer_uid: 'cust-hz',
        order_id: 'ord-hz-1',
        package_name: 'HUTCH ZOOM',
        package_type: 'SIM 60GB',
        data_limit: '60GB',
        uuid: hzUuid,
      },
    ],
    orders: [
      {
        id: 'ord-hz-1',
        customer_id: 'cust-hz',
        email: 'hz@example.com',
        package_name: 'HUTCH ZOOM',
        template_id: 'hutch_zoom',
        client_uuid: hzUuid,
        status: 'completed',
        payment_status: 'Paid',
      },
    ],
  });
  patchSupabase(t, mockDb);

  // 1. Cross-package spoofing: owned account is HUTCH ZOOM (60GB), request tries packageId='dialog_tiktok' or Router
  const spoofReq: any = {
    user: { uid: 'cust-hz', email: 'hz@example.com' },
    dbClient: mockDb,
    body: {
      durationMonths: 2,
      packageId: 'dialog_tiktok',
      packageName: 'DIALOG TIKTOK',
      category: 'SIM',
      tierId: 'sim_50',
      vpnAccountUuid: hzUuid,
    },
  };
  const spoofRes = createMockRes();
  await validateRenewPrice(spoofReq, spoofRes);
  assert.equal(spoofRes.statusCode, 400);
  assert.equal(spoofRes.body.code, 'CONFLICTING_RENEWAL_PACKAGE_METADATA');

  // 2. Valid HUTCH ZOOM 60GB renewal works and createRenewRequest stores signed 60GB * 2m snapshot
  const okValRes = createMockRes();
  await validateRenewPrice(
    {
      user: { uid: 'cust-hz', email: 'hz@example.com' },
      dbClient: mockDb,
      body: {
        duration: '2 Months',
        packageId: 'hutch_zoom',
        category: 'SIM',
        tierId: 'sim_50',
        monthlyQuotaGb: 60,
        vpnAccountUuid: hzUuid,
        expectedAmount: 310,
      },
    } as any,
    okValRes
  );
  assert.equal(okValRes.statusCode, 200);
  assert.equal(okValRes.body.monthlyQuotaGb, 60);
  assert.equal(okValRes.body.totalQuotaGb, 120);
  assert.equal(okValRes.body.finalPrice, 310);

  // 3. Unknown GB value in createRenewRequest is rejected (never guessed into an assumed tier)
  const badGbCreateRes = createMockRes();
  await createRenewRequest(
    {
      user: { uid: 'cust-hz', email: 'hz@example.com' },
      dbClient: mockDb,
      headers: { authorization: 'Bearer tok' },
      body: {
        durationMonths: 1,
        packageId: 'hutch_zoom',
        category: 'SIM',
        dataLimit: '77GB',
        uuid: hzUuid,
        vpn_account_id: 'acc-hz-1',
        slipUrl: 'https://example.com/slip.png',
      },
    } as any,
    badGbCreateRes
  );
  assert.equal(badGbCreateRes.statusCode, 400);
  assert.equal(badGbCreateRes.body.code, 'INVALID_QUOTA_METADATA');

  // 4. Valid createRenewRequest signs exact snapshot (amount 310, 60GB monthly / 120GB total)
  const okCreateRes = createMockRes();
  await createRenewRequest(
    {
      user: { uid: 'cust-hz', email: 'hz@example.com' },
      dbClient: mockDb,
      headers: { authorization: 'Bearer tok' },
      body: {
        planId: 'sim_50',
        tierId: 'sim_50',
        packageId: 'hutch_zoom',
        packageName: 'HUTCH ZOOM',
        category: 'SIM',
        packageType: 'SIM 60GB',
        dataLimit: '60GB',
        monthlyQuotaGb: 60,
        durationMonths: 2,
        expectedAmount: 310,
        slipUrl: 'https://example.com/slip2.png',
        uuid: hzUuid,
        vpn_account_id: 'acc-hz-1',
      },
    } as any,
    okCreateRes
  );
  assert.equal(okCreateRes.statusCode, 200);
  const savedRenew = mockDb.tables.renew_requests[0];
  const savedNotes = JSON.parse(savedRenew.notes);
  assert.equal(savedNotes.monthly_quota_gb, 60);
  assert.equal(savedNotes.total_quota_gb, 120);
  assert.equal(savedNotes.total_quota_bytes, 120 * GB);
  assert.equal(verifyOrderVerificationSignature({ entityType: 'renewal', order: savedRenew, extra: savedNotes }).valid, true);

  // 5. Unknown live GB signal on resolveAuthoritativeRenewalQuota fails closed (never guessed!)
  const unknownResolve = resolveVpnAccountPackage(
    { packageId: 'dialog_tiktok', category: 'SIM', dataLimit: '77GB' },
    DEFAULT_STORE_PACKAGES,
    DEFAULT_PLAN_PRICING
  );
  assert.equal(unknownResolve.planId, 'sim_100'); // falls back to package default only for display, NOT tier guessing
  const unknownAuth = resolveAuthoritativeRenewalQuota({
    durationMonths: 1,
    renewRequest: { id: 'r-unk', plan_name: '77GB Custom' },
    extraNotes: { data_limit: '77GB' },
    vpnAccount: { id: 'acc-u', data_limit: '77GB', total_bytes: 77 * GB },
    tierQuotas: { sim50Gb: 50, sim100Gb: 100, sim200Gb: 200 },
  });
  assert.equal(unknownAuth.resolved, false);
});

test('REV9-6: Frozen signed orders/renewals & active vpn_accounts stay untouched after admin quota edits, and unsigned legacy rows never read live packageQuotas', async () => {
  // 1. Signed order with 50GB stays 50GB even if admin later changes hutch_zoom:sim50 to 75GB
  const signedOrder: any = {
    id: 'ord-frozen-50',
    order_id: 'ORD-FRZ-50',
    customer_id: 'cust-frz',
    email: 'frz@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 150,
    status: 'pending',
    payment_status: 'Pending Verification',
  };
  signedOrder.payment_method = signOrderExtra(signedOrder, {
    planId: 'sim_50',
    verified_plan_id: 'sim_50',
    packageId: 'hutch_zoom',
    packageName: 'HUTCH ZOOM',
    packageType: 'SIM 50GB',
    category: 'SIM',
    quota_mode: 'finite',
    monthly_quota_gb: 50,
    total_quota_gb: 50,
    total_quota_bytes: 50 * GB,
    quota_verified_by_server: true,
    duration: '1 Month',
    durationMonths: 1,
    email: 'frz@example.com',
  });

  // Later admin updates settings to 75GB on hutch_zoom:sim50
  const db = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: '2026-12-10T04:00:00.000Z',
        data: {
          plans: {
            ...DEFAULT_PLAN_PRICING,
            packageQuotas: { 'hutch_zoom:sim50': 75 },
          },
          packageQuotas: { 'hutch_zoom:sim50': 75 },
        },
      },
    ],
    orders: [signedOrder],
    vpn_accounts: [
      {
        id: 'acc-existing-active',
        user_id: 'cust-existing',
        uuid: 'bbbbbbbb-2222-4222-8222-222222222222',
        email: 'exist@example.com',
        order_id: 'ord-exist-1',
        total_bytes: 50 * GB,
        data_limit: '50GB',
        status: 'active',
        enable: true,
      },
    ],
  });

  let xuiClients: any[] = [];
  const prov = await provisionOrderClient(signedOrder.id, 'admin@firevpns.com', {
    dbClient: db,
    skipSideEffects: true,
    findProvisioningTemplateFn: async () =>
      ({ id: 'tpl-hz', name: 'HUTCH ZOOM', inbound_id: 2, address: 'vpn.example.com', sni: 'zoom.us', enabled: true } as any),
    getInboundsFn: async () => [buildLiveInbound(xuiClients, 2)],
    requestApiFn: async <T>(ep: string, method?: 'GET' | 'POST', body?: any): Promise<T> => {
      if (ep === '/panel/api/inbounds/get/2' && (!method || method === 'GET')) {
        return { success: true, obj: buildLiveInbound(xuiClients, 2) } as unknown as T;
      }
      if (ep === '/panel/api/inbounds/update/2' && method === 'POST') {
        xuiClients = JSON.parse(body.settings).clients;
        return { success: true } as unknown as T;
      }
      if (ep.startsWith('/panel/api/inbounds/getClient')) {
        const em = decodeURIComponent(ep.split('/').pop() || '');
        return { success: true, obj: xuiClients.find((c) => c.email === em) || null } as unknown as T;
      }
      throw new Error(`Unexpected XUI call: ${method} ${ep}`);
    },
  });
  assert.equal(prov.success, true);
  // Provisioned client received frozen 50GB entitlement, NOT updated 75GB!
  assert.equal(xuiClients[0].totalGB, 50 * GB);
  // Pre-existing active account remained completely untouched!
  assert.equal(db.tables.vpn_accounts[0].total_bytes, 50 * GB);
  assert.equal(db.tables.vpn_accounts[0].data_limit, '50GB');

  // 2. Signed renewal preserves its frozen 60GB entitlement even after admin changes packageQuotas to 75GB
  const signedRenew: any = {
    id: 'ren-frozen-60',
    user_id: 'cust-frz',
    user_email: 'frz@example.com',
    plan_name: 'HUTCH ZOOM (SIM 60GB)',
    amount: 150,
    durationMonths: 1,
    status: 'pending',
  };
  signedRenew.notes = signRenewalNotes(signedRenew, {
    planId: 'sim_50',
    verified_plan_id: 'sim_50',
    package_id: 'hutch_zoom',
    package_type: 'SIM 60GB',
    data_limit: '60GB',
    category: 'SIM',
    quota_mode: 'finite',
    monthly_quota_gb: 60,
    total_quota_gb: 60,
    total_quota_bytes: 60 * GB,
    quota_verified_by_server: true,
    durationMonths: 1,
  });
  const frozenRenAuth = resolveAuthoritativeRenewalQuota({
    durationMonths: 1,
    renewRequest: signedRenew,
    extraNotes: JSON.parse(signedRenew.notes),
    tierQuotas: { sim50Gb: 75, sim100Gb: 100, sim200Gb: 200 },
  });
  assert.equal(frozenRenAuth.resolved, true);
  assert.equal(frozenRenAuth.monthlyQuotaGb, 60);
  assert.equal(frozenRenAuth.addedQuotaBytes, 60 * GB);

  // 3. Unsigned legacy renewal row NEVER receives live packageQuotas overrides (75GB)!
  // Suppose unsigned legacy row has data_limit: '100GB' and planId: 'sim_100', while admin overrode sim100 -> 140GB.
  // Passing only global tierQuotas { sim50Gb: 50, sim100Gb: 100, sim200Gb: 200 } keeps legacy unsigned rows isolated.
  const unsignedLegacyRow = {
    id: 'ren-unsigned-legacy',
    plan_name: 'HUTCH ZOOM - SIM 100GB',
    durationMonths: 1,
  };
  const unsignedAttemptWithPackageOverride = resolveAuthoritativeRenewalQuota({
    durationMonths: 1,
    renewRequest: unsignedLegacyRow,
    extraNotes: { planId: 'sim_100', data_limit: '140GB' },
    vpnAccount: { id: 'acc-leg', data_limit: '100GB', total_bytes: 100 * GB },
    tierQuotas: { sim50Gb: 50, sim100Gb: 100, sim200Gb: 200 },
  });
  assert.equal(unsignedAttemptWithPackageOverride.resolved, false);
  assert.equal(unsignedAttemptWithPackageOverride.blockedReason, 'CONFLICTING_QUOTA_METADATA');

  // Execute approval on a valid unsigned legacy 100GB row while live settings has hutch_zoom:sim100 = 140GB
  const legUuid = 'cccccccc-3333-4333-8333-333333333333';
  const baseMs = Date.now() + 10 * 86400_000;
  let legClients = [{ id: legUuid, email: 'leg', subId: 's1', totalGB: 100 * GB, expiryTime: baseMs, enable: true, reset: 0 }];
  const legDb = createInMemorySupabaseDb({
    settings: [
      {
        id: 'app',
        updated_at: '2026-12-10T05:00:00.000Z',
        data: {
          plans: {
            ...DEFAULT_PLAN_PRICING,
            packageQuotas: { 'hutch_zoom:sim100': 140 },
          },
          packageQuotas: { 'hutch_zoom:sim100': 140 },
        },
      },
    ],
    orders: [
      {
        id: 'ord-leg-1',
        customer_id: 'cust-leg',
        email: 'leg@example.com',
        package_name: 'HUTCH ZOOM',
        client_uuid: legUuid,
        status: 'completed',
        payment_status: 'Paid',
      },
    ],
    vpn_accounts: [
      {
        id: 'acc-leg-1',
        user_id: 'cust-leg',
        email: 'leg@example.com',
        order_id: 'ord-leg-1',
        uuid: legUuid,
        data_limit: '100GB',
        total_bytes: 100 * GB,
        expiry_time: baseMs,
        expiry_date: new Date(baseMs).toISOString(),
        status: 'active',
        enable: true,
      },
    ],
    vpn_configs: [
      { id: 'cfg-leg-1', order_id: 'ord-leg-1', package_name: 'HUTCH ZOOM', data_limit: '100GB', uuid: legUuid },
    ],
    renew_requests: [
      {
        id: 'ren-leg-approval',
        user_id: 'cust-leg',
        user_email: 'leg@example.com',
        plan_name: 'HUTCH ZOOM (SIM 100GB)',
        amount: 250,
        durationMonths: 1,
        status: 'pending',
        provisioning_status: 'pending',
        notes: JSON.stringify({ planId: 'sim_100', data_limit: '100GB', vpn_account_id: 'acc-leg-1', uuid: legUuid }),
      },
    ],
  });

  const legApprove = await executeRenewalApproval('ren-leg-approval', {
    dbClient: legDb,
    skipSideEffects: true,
    getInboundsFn: async () => [buildLiveInbound(legClients, 2)],
    requestApiFn: async <T>(ep: string, method?: 'GET' | 'POST', body?: any): Promise<T> => {
      if (ep === `/panel/api/inbounds/updateClient/${legUuid}` && method === 'POST') {
        const upd = JSON.parse(body.settings).clients[0];
        legClients = legClients.map((c) => (c.id === legUuid ? { ...c, ...upd } : c));
        return { success: true } as unknown as T;
      }
      if (ep.includes('/panel/api/inbounds/get/')) {
        return { success: true, obj: buildLiveInbound(legClients, 2) } as unknown as T;
      }
      throw new Error(`Unexpected XUI: ${method} ${ep}`);
    },
  });
  assert.equal(legApprove.success, true);
  // Unsigned legacy renewal received 100GB (global) added, NOT 140GB (hutch_zoom override)!
  assert.equal(legClients[0].totalGB, 200 * GB);

  // 4. Free-trial provisioning stays fixed at 1GB / 1 Day (24h) even with custom packageQuotas
  const trialOrder: any = {
    id: 'ord-trial-rev9',
    order_id: 'TRIAL-REV9-1',
    customer_id: 'cust-tr',
    email: 'trial@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 0,
    is_trial: true,
    status: 'pending',
    payment_status: 'Free Trial',
  };
  trialOrder.payment_method = signOrderExtra(trialOrder, {
    order_doc_id: trialOrder.id,
    order_id: trialOrder.order_id,
    customer_id: trialOrder.customer_id,
    email: 'trial@example.com',
    package_name: 'HUTCH ZOOM',
    packageId: 'hutch_zoom',
    paymentMethod: 'Free Trial',
    duration: '1 Day',
    is_trial: true,
    isTrial: true,
    trial: true,
    trial_verified_by_server: true,
    price: 0,
    original_price: 0,
    discount_amount: 0,
    final_price: 0,
  });
  let trialClients: any[] = [];
  const trialDb = createInMemorySupabaseDb({
    settings: db.tables.settings,
    orders: [trialOrder],
  });
  const trialProv = await provisionOrderClient(trialOrder.id, undefined, {
    dbClient: trialDb,
    skipSideEffects: true,
    findProvisioningTemplateFn: async () =>
      ({ id: 'tpl-hz', name: 'HUTCH ZOOM', inbound_id: 2, address: 'vpn.example.com', sni: 'zoom.us', enabled: true } as any),
    getInboundsFn: async () => [buildLiveInbound(trialClients, 2)],
    requestApiFn: async <T>(ep: string, method?: 'GET' | 'POST', body?: any): Promise<T> => {
      if (ep === '/panel/api/inbounds/get/2' && (!method || method === 'GET')) {
        return { success: true, obj: buildLiveInbound(trialClients, 2) } as unknown as T;
      }
      if (ep === '/panel/api/inbounds/update/2' && method === 'POST') {
        trialClients = JSON.parse(body.settings).clients;
        return { success: true } as unknown as T;
      }
      if (ep.startsWith('/panel/api/inbounds/getClient')) {
        const em = decodeURIComponent(ep.split('/').pop() || '');
        return { success: true, obj: trialClients.find((c) => c.email === em) || null } as unknown as T;
      }
      throw new Error(`Unexpected trial XUI: ${method} ${ep}`);
    },
  });
  assert.equal(trialProv.success, true);
  assert.equal(trialClients[0].totalGB, 1 * GB);
  assert.equal(trialDb.tables.vpn_accounts[0].data_limit, '1GB');
});
