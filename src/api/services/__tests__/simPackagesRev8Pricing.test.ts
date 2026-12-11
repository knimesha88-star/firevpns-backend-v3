import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PLAN_PRICING,
  DEFAULT_STORE_PACKAGES,
  SUPPORTED_ORDER_DURATIONS,
  normalizePlanPricingConfig,
  parseSupportedOrderDurationMonths,
  getBaseOriginalPriceWithConfig,
  calculateVerifiedOrderPrice,
  getEligibleTiersForPackage,
  validateDiscountAgainstPackagesAndPricing,
  validateDiscountPayload,
  getAllAvailablePackages,
  saveLivePlanPricing,
  invalidatePricingCache,
  convertMonthlyGbToSafeBytes,
  DiscountRecord,
  PlanPricingConfig,
} from '../discountService.js';
import {
  verifyRenewalCheckoutPrice,
  verifySpecialOfferCheckoutPrice,
  SpecialOfferRecord,
  RenewalPackageCategoryConflictError,
} from '../specialOfferService.js';
import {
  calculateOrderDurationAndExpiry,
} from '../xuiService.js';
import {
  validateRenewPrice,
  createRenewRequest,
} from '../../controllers/renewController.js';
import { verifyOrderVerificationSignature } from '../orderIntegrityService.js';
import { supabase, supabaseAdmin } from '../../../lib/supabase.js';

if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_order_integrity_key_for_unit_tests_01';
}

function createInMemorySupabaseDb(seed: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    settings: [],
    discounts: [],
    special_offers: [],
    provision_templates: [],
    vpn_accounts: [],
    vpn_configs: [],
    orders: [],
    renew_requests: [],
    notifications: [],
    ...seed,
  };

  const makeQuery = (table: string) => {
    const filters: Array<[string, string, any]> = [];
    let mode: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: any = null;
    let conflictCol = 'id';

    const matchesFilters = (row: any) =>
      filters.every(([op, col, val]) => {
        const rv = row?.[col];
        if (op === 'eq') return rv !== null && rv !== undefined && String(rv) === String(val);
        if (op === 'neq') return String(rv) !== String(val);
        if (op === 'gte') return String(rv || '') >= String(val || '');
        return true;
      });

    const exec = async (singleMode: 'many' | 'maybeSingle') => {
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
      if (mode === 'upsert') {
        const idx = list.findIndex((r) => String(r?.[conflictCol]) === String(payload?.[conflictCol]));
        if (idx >= 0) {
          list[idx] = { ...list[idx], ...payload };
          return { data: singleMode === 'maybeSingle' ? { ...list[idx] } : [{ ...list[idx] }], error: null };
        }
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

test('REV8-1: All 17 canonical packages use approved default prices without stale 200 fallbacks', () => {
  assert.equal(DEFAULT_STORE_PACKAGES.length, 17);

  const sim100Ids = [
    'hutch_zoom',
    'dialog_tiktok',
    'dialog_zoom_224',
    'dialog_social',
    'airtel_social',
    'hutch_social',
    'dialog_youtube',
  ];
  const simUnlimitedIds = [
    'mobitel_zoom',
    'airtel_tiktok',
    'airtel_youtube',
    'airtel_zoom',
    'hutch_tu_299',
    'hutch_gaming',
  ];
  const routerIds = ['dialog_zoom', 'slt_fiber_zoom', 'slt_fiber_netflix', 'slt_zoom'];

  for (const id of sim100Ids) {
    const pkg = DEFAULT_STORE_PACKAGES.find((p) => p.id === id);
    assert.ok(pkg, `Missing canonical package ${id}`);
    assert.equal(pkg.category, 'SIM');
    assert.equal(pkg.tierKey, 'sim100');
    assert.equal(pkg.packageType, 'SIM 100GB');
    assert.equal(pkg.basePrice, 250);
  }

  for (const id of simUnlimitedIds) {
    const pkg = DEFAULT_STORE_PACKAGES.find((p) => p.id === id);
    assert.ok(pkg, `Missing canonical package ${id}`);
    assert.equal(pkg.category, 'SIM');
    assert.equal(pkg.tierKey, 'simUnlimited');
    assert.equal(pkg.packageType, 'SIM Unlimited');
    assert.equal(pkg.basePrice, 400);
  }

  for (const id of routerIds) {
    const pkg = DEFAULT_STORE_PACKAGES.find((p) => p.id === id);
    assert.ok(pkg, `Missing canonical package ${id}`);
    assert.equal(pkg.category, 'ROUTER');
    assert.equal(pkg.tierKey, 'routerUnlimited');
    assert.equal(pkg.packageType, 'Router Unlimited');
    assert.equal(pkg.basePrice, 600);
  }

  // Verify zero package in DEFAULT_STORE_PACKAGES has stale 200 basePrice
  for (const pkg of DEFAULT_STORE_PACKAGES) {
    assert.notEqual(pkg.basePrice, 200, `${pkg.id} unexpectedly has stale LKR 200 basePrice`);
  }
});

test('REV8-2: Mobitel Zoom, Airtel TikTok/YouTube/Zoom, Hutch TU 299 & Hutch Gaming support all 4 SIM tiers and respect provision_templates visibility', async (t) => {
  const simCheckIds = [
    'mobitel_zoom',
    'airtel_tiktok',
    'airtel_youtube',
    'airtel_zoom',
    'hutch_tu_299',
    'hutch_gaming',
  ];

  const expectedByTier = [
    { tierId: 'sim_50', monthly: 150, dataLimit: '50GB' },
    { tierId: 'sim_100', monthly: 250, dataLimit: '100GB' },
    { tierId: 'sim_200', monthly: 300, dataLimit: '200GB' },
    { tierId: 'sim_unlimited', monthly: 400, dataLimit: 'Unlimited' },
  ];

  for (const pkgId of simCheckIds) {
    const pkg = DEFAULT_STORE_PACKAGES.find((p) => p.id === pkgId)!;
    assert.deepEqual(getEligibleTiersForPackage(pkg), ['sim50', 'sim100', 'sim200', 'simUnlimited']);

    for (const tierSpec of expectedByTier) {
      const calc = await calculateVerifiedOrderPrice({
        packageId: pkgId,
        category: 'SIM',
        tierId: tierSpec.tierId,
        duration: '1 Month',
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [],
      });
      assert.equal(calc.originalPrice, tierSpec.monthly, `${pkgId} ${tierSpec.tierId} monthly price`);
      assert.equal(calc.finalPrice, tierSpec.monthly);
      assert.equal(calc.dataLimit, tierSpec.dataLimit);
    }
  }

  // Disabled provision_templates hide packages cleanly
  const mockDb = createInMemorySupabaseDb({
    settings: [{ id: 'app', data: { plans: DEFAULT_PLAN_PRICING } }],
    provision_templates: [
      { id: 'tpl-tu299', package_name: 'HUTCH TU 299', category: 'SIM', enabled: false },
      { id: 'tpl-gaming', package_name: 'HUTCH GAMING PACKAGE', category: 'SIM', enabled: true },
      { id: 'tpl-custom-50', package_name: 'CUSTOM SIM 50GB PRO', category: 'SIM', enabled: true },
    ],
  });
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

  const visiblePackages = await getAllAvailablePackages(undefined, true);
  assert.equal(visiblePackages.some((p) => p.id === 'hutch_tu_299'), false);
  assert.equal(visiblePackages.some((p) => p.id === 'hutch_gaming'), true);
  const custom50 = visiblePackages.find((p) => p.name === 'CUSTOM SIM 50GB PRO');
  assert.ok(custom50);
  assert.equal(custom50.tierKey, 'sim50');
  assert.equal(custom50.basePrice, 150);

  // Re-enabling the template restores hutch_tu_299 immediately on refresh
  mockDb.tables.provision_templates[0].enabled = true;
  const refreshedVisible = await getAllAvailablePackages(undefined, true);
  assert.equal(refreshedVisible.some((p) => p.id === 'hutch_tu_299'), true);
});

test('REV8-3: Standard new purchases and standard renewals support 1, 2, 3, 4, 6, 12 months with consistent pricing, quota, and expiry', async () => {
  assert.deepEqual([...SUPPORTED_ORDER_DURATIONS], [1, 2, 3, 4, 6, 12]);
  for (const m of [1, 2, 3, 4, 6, 12]) {
    const label = m === 1 ? '1 Month' : `${m} Months`;
    assert.equal(parseSupportedOrderDurationMonths(label, undefined), m);
    assert.equal(parseSupportedOrderDurationMonths(undefined, m), m);
  }
  assert.throws(() => parseSupportedOrderDurationMonths('5 Months', undefined), /Invalid subscription duration/i);
  assert.throws(() => parseSupportedOrderDurationMonths(undefined, 9), /Invalid subscription duration/i);

  const routerDiscount100: DiscountRecord = {
    id: 'disc-router-100',
    name: 'Router LKR 100 Off',
    description: 'LKR 100 monthly discount on Router Unlimited',
    discount_type: 'fixed',
    discount_amount: 100,
    discount_percentage: null,
    package_ids: ['dialog_zoom', 'slt_fiber_zoom', 'slt_fiber_netflix', 'slt_zoom'],
    start_date: new Date(Date.now() - 86400_000).toISOString(),
    end_date: new Date(Date.now() + 86400_000 * 30).toISOString(),
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  for (const months of [1, 2, 3, 4, 6, 12] as const) {
    const durLabel = months === 1 ? '1 Month' : `${months} Months`;

    // 1. New Order + Standard Renewal parity on SIM 50GB / 100GB / 200GB / Unlimited
    for (const [tierId, monthly] of [
      ['sim_50', 150],
      ['sim_100', 250],
      ['sim_200', 300],
      ['sim_unlimited', 400],
    ] as const) {
      const orderCalc = await calculateVerifiedOrderPrice({
        packageId: 'mobitel_zoom',
        category: 'SIM',
        tierId,
        duration: durLabel,
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [],
      });
      const renewCalc = await verifyRenewalCheckoutPrice({
        duration: durLabel,
        durationMonths: months,
        offerId: null,
        packageId: 'mobitel_zoom',
        category: 'SIM',
        tierId,
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [],
        customOffers: [],
      });
      assert.equal(orderCalc.originalPrice, monthly * months);
      assert.equal(orderCalc.finalPrice, monthly * months);
      assert.equal(renewCalc.originalPrice, monthly * months);
      assert.equal(renewCalc.finalPrice, monthly * months);
      assert.equal(renewCalc.durationMonths, months);
      assert.equal(renewCalc.durationLabel, durLabel);
      assert.equal(renewCalc.isSpecialOffer, false);
      assert.equal(renewCalc.appliedOffer, null);
    }

    // 2. Router Unlimited with LKR 100 monthly discount: 600*m -> 500*m
    const routerOrderCalc = await calculateVerifiedOrderPrice({
      packageId: 'dialog_zoom',
      category: 'ROUTER',
      tierId: 'router_unlimited',
      duration: durLabel,
      customPricing: DEFAULT_PLAN_PRICING,
      customDiscounts: [routerDiscount100],
    });
    const routerRenewCalc = await verifyRenewalCheckoutPrice({
      durationMonths: months,
      offerId: null,
      packageId: 'dialog_zoom',
      category: 'ROUTER',
      tierId: 'router_unlimited',
      customPricing: DEFAULT_PLAN_PRICING,
      customDiscounts: [routerDiscount100],
      customOffers: [],
    });
    assert.equal(routerOrderCalc.originalPrice, 600 * months);
    assert.equal(routerOrderCalc.discountAmount, 100 * months);
    assert.equal(routerOrderCalc.finalPrice, 500 * months);
    assert.equal(routerRenewCalc.originalPrice, 600 * months);
    assert.equal(routerRenewCalc.discountAmount, 100 * months);
    assert.equal(routerRenewCalc.finalPrice, 500 * months);

    // 3. Quota scaling & calendar month expiry rules
    const finiteBytes = convertMonthlyGbToSafeBytes(100, months);
    assert.equal(finiteBytes.totalGb, 100 * months);
    assert.equal(finiteBytes.totalBytes, 100 * months * 1024 * 1024 * 1024);

    const anchorMs = Date.UTC(2026, 0, 15, 10, 0, 0);
    const expiryInfo = calculateOrderDurationAndExpiry({
      duration: durLabel,
      durationMonths: months,
      nowMs: anchorMs,
    });
    assert.equal(expiryInfo.durationMonths, months);
    assert.equal(new Date(expiryInfo.expiryMs).getUTCFullYear(), months === 12 ? 2027 : 2026);
    const extendedInfo = calculateOrderDurationAndExpiry({
      duration: durLabel,
      durationMonths: months,
      isExtendingExistingAccount: true,
      existingExpiryMs: anchorMs,
      nowMs: anchorMs,
    });
    assert.equal(extendedInfo.durationMonths, months);
    assert.equal(new Date(extendedInfo.expiryMs).getUTCFullYear(), months === 12 ? 2027 : 2026);
  }
});

test('REV8-4: Special Offers stay restricted to 3 & 6 months without double-discounting active regular discounts', async () => {
  const regularDiscount: DiscountRecord = {
    id: 'disc-sim-50',
    name: 'SIM LKR 50 Off',
    description: 'Regular discount',
    discount_type: 'fixed',
    discount_amount: 50,
    discount_percentage: null,
    package_ids: ['*'],
    start_date: new Date(Date.now() - 86400_000).toISOString(),
    end_date: new Date(Date.now() + 86400_000 * 10).toISOString(),
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const offer3m: SpecialOfferRecord = {
    id: 'offer-3m-hutch',
    name: '3-Month Hutch Zoom Deal',
    description: 'Promo price 650',
    duration_months: 3,
    duration_days: 90,
    duration_label: '3 Months',
    promotional_price: 650,
    banner_text: null,
    badge_text: 'SAVE 13%',
    start_date: null,
    end_date: null,
    package_ids: ['hutch_zoom'],
    is_enabled: true,
    is_visible: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const verifiedOffer = await verifyRenewalCheckoutPrice({
    durationMonths: 3,
    offerId: 'offer-3m-hutch',
    packageId: 'hutch_zoom',
    category: 'SIM',
    tierId: 'sim_100',
    customPricing: DEFAULT_PLAN_PRICING,
    customDiscounts: [regularDiscount],
    customOffers: [offer3m],
  });
  assert.equal(verifiedOffer.isSpecialOffer, true);
  assert.equal(verifiedOffer.originalPrice, 750);
  assert.equal(verifiedOffer.finalPrice, 650);
  assert.equal(verifiedOffer.discountAmount, 100);
  assert.equal(verifiedOffer.appliedDiscount, null);

  // Special Offer must fail if requested with mismatched duration (e.g. 2 Months)
  await assert.rejects(
    () =>
      verifyRenewalCheckoutPrice({
        durationMonths: 2,
        offerId: 'offer-3m-hutch',
        packageId: 'hutch_zoom',
        category: 'SIM',
        tierId: 'sim_100',
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [],
        customOffers: [offer3m],
      }),
    /Special offer|3 Months/i
  );

  // Special Offer checkout helper also rejects tampered offer price or duration
  await assert.rejects(
    () =>
      verifySpecialOfferCheckoutPrice({
        offerId: 'offer-3m-hutch',
        packageId: 'hutch_zoom',
        category: 'SIM',
        tierId: 'sim_100',
        duration: '6 Months',
        customPlans: DEFAULT_PLAN_PRICING,
        customOffers: [offer3m],
      }),
    /3-month duration/i
  );
});

test('REV8-5: Per-package per-tier overrides (<pkg>:<tier>) normalize camelCase/lowercase cleanly and do not leak to sibling tiers', () => {
  const customConfig: PlanPricingConfig = normalizePlanPricingConfig({
    ...DEFAULT_PLAN_PRICING,
    sim50Gb: 60,
    sim100Gb: 120,
    sim200Gb: 250,
    packagePrices: {
      'hutch_zoom:sim50': 175,
      'HUTCH_ZOOM:simunlimited': 450,
      mobitel_zoom: 420,
    },
  });

  // Override applies strictly to target package + tier
  const hz50 = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    tierId: 'sim_50',
    duration: '1 Month',
  });
  assert.equal(hz50.baseMonthly, 175);
  assert.equal(hz50.tierInfo.monthlyQuotaGb, 60);

  const hzUnlim = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    tierId: 'sim_unlimited',
    duration: '1 Month',
  });
  assert.equal(hzUnlim.baseMonthly, 450);

  // Sibling tier without override retains global tier price (250)
  const hz120 = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    tierId: 'sim_100',
    duration: '1 Month',
  });
  assert.equal(hz120.baseMonthly, 250);

  // Other SIM package without override retains global tier price (150 / 400)
  const dt50 = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'dialog_tiktok',
    category: 'SIM',
    tierId: 'sim_50',
    duration: '1 Month',
  });
  assert.equal(dt50.baseMonthly, 150);

  // Unsuffixed legacy override (mobitel_zoom: 420) applies only to mobitel_zoom default tier (simUnlimited), not sim50
  const mzUnlim = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'mobitel_zoom',
    category: 'SIM',
    tierId: 'sim_unlimited',
    duration: '1 Month',
  });
  const mz50 = getBaseOriginalPriceWithConfig(customConfig, {
    packageId: 'mobitel_zoom',
    category: 'SIM',
    tierId: 'sim_50',
    duration: '1 Month',
  });
  assert.equal(mzUnlim.baseMonthly, 420);
  assert.equal(mz50.baseMonthly, 150);
});

test('REV8-6: Zero/negative discount protection rejects invalid discounts, rejects conflicting admin pricing edits without touching discount records, and blocks LKR <= 0 checkout', async (t) => {
  // 1. Discount creation validation checks ALL eligible tiers (fixed LKR 150 fails on SIM packages because sim50 = 150 -> 0)
  const resTooBigFixed = await validateDiscountPayload(
    {
      name: 'Too Big Fixed Discount',
      discount_type: 'fixed',
      discount_amount: 150,
      package_ids: ['*'],
      start_date: new Date().toISOString(),
      end_date: new Date(Date.now() + 86400_000).toISOString(),
      is_active: true,
    },
    [],
    undefined,
    undefined,
    DEFAULT_PLAN_PRICING,
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(resTooBigFixed.valid, false);
  assert.match(resTooBigFixed.error || '', /equal to or greater than|LKR 150/i);

  // Fixed LKR 150 IS allowed on Router-only packages (basePrice = 600 -> 450 >= 1)
  const routerValid = await validateDiscountPayload(
    {
      name: 'Router 150 Off',
      discount_type: 'fixed',
      discount_amount: 150,
      package_ids: ['dialog_zoom'],
      start_date: new Date().toISOString(),
      end_date: new Date(Date.now() + 86400_000).toISOString(),
      is_active: true,
    },
    [],
    undefined,
    undefined,
    DEFAULT_PLAN_PRICING,
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(routerValid.valid, true);
  assert.equal(routerValid.sanitized?.discount_amount, 150);

  // Percentage >= 100 or rounding <= 0 rejected across all eligible tiers
  const res100Pct = await validateDiscountPayload(
    {
      name: '100% Off',
      discount_type: 'percentage',
      discount_amount: 100,
      package_ids: ['*'],
      start_date: new Date().toISOString(),
      end_date: new Date(Date.now() + 86400_000).toISOString(),
      is_active: true,
    },
    [],
    undefined,
    undefined,
    DEFAULT_PLAN_PRICING,
    DEFAULT_STORE_PACKAGES
  );
  assert.equal(res100Pct.valid, false);
  assert.match(res100Pct.error || '', /100%|less than/i);

  const check99_7 = validateDiscountAgainstPackagesAndPricing(
    {
      discount_type: 'percentage',
      discount_amount: 99.7,
      package_ids: ['hutch_zoom'],
    },
    DEFAULT_STORE_PACKAGES,
    DEFAULT_PLAN_PRICING
  );
  assert.equal(check99_7.valid, false);

  // 2. saveLivePlanPricing rejects tier or override reductions that would make an active discount produce <= 0, without altering the discount record!
  const activeFixed100: DiscountRecord = {
    id: 'disc-active-100',
    name: 'Active 100 Off Hutch Zoom',
    description: '',
    discount_type: 'fixed',
    discount_amount: 100,
    discount_percentage: null,
    package_ids: ['hutch_zoom'],
    start_date: new Date(Date.now() - 86400_000).toISOString(),
    end_date: new Date(Date.now() + 86400_000 * 14).toISOString(),
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const mockDb = createInMemorySupabaseDb({
    settings: [
      { id: 'app', data: { plans: { ...DEFAULT_PLAN_PRICING }, packagePrices: {} } },
      { id: 'discounts_management', data: { discounts: [activeFixed100] } },
    ],
    discounts: [{ ...activeFixed100 }],
  });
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

  await assert.rejects(
    () =>
      saveLivePlanPricing(
        { sim50: 100 },
        undefined,
        { customDiscounts: [activeFixed100], customPackages: DEFAULT_STORE_PACKAGES }
      ),
    /Cannot save package pricing|LKR 0 or negative/i
  );

  // Verify settings(app) stayed at default sim50=150 and discount stayed active & untouched!
  const settingsAfterRejectedGlobal = mockDb.tables.settings.find((r) => r.id === 'app')!.data;
  assert.equal(settingsAfterRejectedGlobal.plans.sim50, 150);
  assert.equal(mockDb.tables.discounts[0].is_active, true);
  assert.equal(mockDb.tables.discounts[0].discount_amount, 100);

  await assert.rejects(
    () =>
      saveLivePlanPricing(
        { packagePrices: { 'hutch_zoom:sim50': 90 } },
        undefined,
        { customDiscounts: [activeFixed100], customPackages: DEFAULT_STORE_PACKAGES }
      ),
    /Cannot save package pricing|LKR 0 or negative/i
  );
  assert.equal(mockDb.tables.settings.find((r) => r.id === 'app')!.data.packagePrices['hutch_zoom:sim50'], undefined);
  assert.equal(mockDb.tables.discounts[0].is_active, true);

  // Safe pricing update succeeds cleanly and canonicalizes <pkg>:<tier>
  const saved = await saveLivePlanPricing(
    { sim50: 160, sim100: 270, routerUnlimited: 650, packagePrices: { 'HUTCH_ZOOM:simunlimited': 440 } },
    undefined,
    { customDiscounts: [activeFixed100], customPackages: DEFAULT_STORE_PACKAGES }
  );
  assert.equal(saved.sim50, 160);
  assert.equal(saved.sim100, 270);
  assert.equal(saved.routerUnlimited, 650);
  assert.equal(saved.packagePrices!['hutch_zoom:simUnlimited'], 440);

  // 3. Checkout runtime fails closed if a corrupt discount produces <= 0
  const corruptZeroDiscount: DiscountRecord = {
    ...activeFixed100,
    discount_amount: 150,
  };
  await assert.rejects(
    () =>
      calculateVerifiedOrderPrice({
        packageId: 'hutch_zoom',
        category: 'SIM',
        tierId: 'sim_50',
        duration: '1 Month',
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [corruptZeroDiscount],
      }),
    (err: any) => err?.code === 'INVALID_DISCOUNTED_PRICE' && /at least LKR 1/i.test(String(err?.message || ''))
  );
});

test('REV8-7: Renewal category/quota locks, tampered amount rejection, and HTTP validateRenewPrice + createRenewRequest snapshot integrity for 2/4/12 months', async (t) => {
  await assert.rejects(
    () =>
      verifyRenewalCheckoutPrice({
        durationMonths: 2,
        packageId: 'dialog_zoom',
        category: 'SIM',
        tierId: 'sim_100',
        customPricing: DEFAULT_PLAN_PRICING,
        customDiscounts: [],
        customOffers: [],
      }),
    (err: any) => err instanceof RenewalPackageCategoryConflictError
  );

  const mockDb = createInMemorySupabaseDb({
    settings: [{ id: 'app', data: { plans: { ...DEFAULT_PLAN_PRICING } } }],
    discounts: [
      {
        id: 'disc-router-100',
        name: 'Router 100 Off',
        discount_type: 'fixed',
        discount_amount: 100,
        package_ids: ['dialog_zoom'],
        start_date: new Date(Date.now() - 86400_000).toISOString(),
        end_date: new Date(Date.now() + 86400_000 * 30).toISOString(),
        is_active: true,
      },
    ],
    special_offers: [],
    vpn_accounts: [
      {
        id: 'acc-1',
        user_id: 'cust-1',
        uuid: 'uuid-router-1',
        email: 'router@example.com',
        remark: 'DIALOG ZOOM - Router',
        order_id: 'ORD-R1',
        status: 'active',
        enable: true,
        data_limit: 'Unlimited',
      },
    ],
    vpn_configs: [
      {
        id: 'cfg-1',
        customer_uid: 'cust-1',
        order_id: 'ORD-R1',
        package_name: 'DIALOG ZOOM',
        package_type: 'Router Unlimited',
        config_name: 'DIALOG ZOOM',
        uuid: 'uuid-router-1',
        traffic_limit: -1,
        data_limit: 'Unlimited',
      },
    ],
    orders: [
      {
        id: 'ord-row-1',
        order_id: 'ORD-R1',
        customer_id: 'cust-1',
        package_name: 'DIALOG ZOOM',
        client_uuid: 'uuid-router-1',
        payment_method: '{}',
      },
    ],
  });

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

  // validateRenewPrice with duration string '4 Months' on Router Unlimited (600*4 - 100*4 = 2000)
  const valReq: any = {
    user: { uid: 'cust-1', email: 'router@example.com' },
    dbClient: mockDb,
    body: {
      duration: '4 Months',
      packageId: 'dialog_zoom',
      packageName: 'DIALOG ZOOM',
      category: 'ROUTER',
      tierId: 'router_unlimited',
      vpnAccountUuid: 'uuid-router-1',
      expectedAmount: 2000,
    },
  };
  const valRes = createMockRes();
  await validateRenewPrice(valReq, valRes);
  assert.equal(valRes.statusCode, 200);
  assert.equal(valRes.body.valid, true);
  assert.equal(valRes.body.originalPrice, 2400);
  assert.equal(valRes.body.discountAmount, 400);
  assert.equal(valRes.body.finalPrice, 2000);
  assert.equal(valRes.body.durationMonths, 4);

  // Tampered expectedAmount flags priceChanged=true cleanly
  const tamperValReq: any = {
    user: { uid: 'cust-1', email: 'router@example.com' },
    dbClient: mockDb,
    body: {
      duration: '2 Months',
      packageId: 'dialog_zoom',
      category: 'ROUTER',
      tierId: 'router_unlimited',
      vpnAccountUuid: 'uuid-router-1',
      expectedAmount: 500,
    },
  };
  const tamperValRes = createMockRes();
  await validateRenewPrice(tamperValReq, tamperValRes);
  assert.equal(tamperValRes.statusCode, 400);
  assert.equal(tamperValRes.body.priceChanged, true);
  assert.equal(tamperValRes.body.finalPrice, 1000);

  // createRenewRequest for '12 Months' stores frozen pricing & HMAC-signed quota metadata snapshot
  const createReq: any = {
    user: { uid: 'cust-1', email: 'router@example.com' },
    dbClient: mockDb,
    headers: { authorization: 'Bearer mock-token' },
    body: {
      planId: 'router_unlimited',
      tierId: 'router_unlimited',
      planName: 'DIALOG ZOOM (Router Unlimited)',
      packageId: 'dialog_zoom',
      packageName: 'DIALOG ZOOM',
      category: 'ROUTER',
      packageType: 'Router Unlimited',
      dataLimit: 'Unlimited',
      durationMonths: 12,
      amount: 6000,
      expectedAmount: 6000,
      receiptNumber: 'RCPT-REV8-12M',
      paymentDate: '2026-12-08',
      slipUrl: 'https://example.com/slip.png',
      uuid: 'uuid-router-1',
      vpn_account_id: 'acc-1',
    },
  };
  const createRes = createMockRes();
  await createRenewRequest(createReq, createRes);
  assert.equal(createRes.statusCode, 200);
  assert.equal(createRes.body.success, true);

  assert.equal(mockDb.tables.renew_requests.length, 1);
  const storedRenew = mockDb.tables.renew_requests[0];
  assert.equal(storedRenew.amount, 6000);
  const parsedNotes = JSON.parse(storedRenew.notes);
  assert.equal(parsedNotes.durationMonths, 12);
  assert.equal(parsedNotes.duration, '12 Months');
  assert.equal(parsedNotes.original_price, 7200);
  assert.equal(parsedNotes.discount_amount, 1200);
  assert.equal(parsedNotes.final_price, 6000);

  const sigCheck = verifyOrderVerificationSignature({
    entityType: 'renewal',
    order: {
      id: storedRenew.id,
      renewal_request_id: storedRenew.id,
      user_id: storedRenew.user_id,
      user_email: storedRenew.user_email,
      plan_name: storedRenew.plan_name,
      amount: storedRenew.amount,
    },
    extra: parsedNotes,
  });
  assert.equal(sigCheck.hasSignature, true);
  assert.equal(sigCheck.valid, true, sigCheck.reason);
});
