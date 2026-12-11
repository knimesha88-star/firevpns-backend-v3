import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  DEFAULT_PLAN_PRICING,
  DEFAULT_STORE_PACKAGES,
  BYTES_PER_GB,
  MAX_FINITE_QUOTA_GB,
  SUPPORTED_ORDER_DURATIONS,
  normalizePlanPricingConfig,
  validateSafePackagePriceLkr,
  validateSafeFiniteQuotaGb,
  convertMonthlyGbToSafeBytes,
  parseSupportedOrderDurationMonths,
  resolveAuthoritativeTierFromParams,
  getBaseOriginalPriceWithConfig,
  calculateVerifiedOrderPrice,
  applySingleDiscount,
  DiscountRecord,
  PlanPricingConfig,
} from '../discountService.js';
import {
  calculateSpecialOfferPackageBreakdown,
  SpecialOfferRecord,
} from '../specialOfferService.js';
import {
  resolveAuthoritativeOrderProvisioningQuota,
  resolveAuthoritativeRenewalQuota,
  parseExplicitRenewalQuotaSignal,
  calculateOrderDurationAndExpiry,
  provisionOrderClient,
  reconcileTrialOrderProvisioning,
} from '../xuiService.js';
import {
  ORDER_INTEGRITY_SIG_VERSION,
  resolveServerSigningKey,
  isValidServiceRoleKeyForSigning,
  parseExactMoneyMinorUnits,
  parseStrictSafeInt,
  signOrderVerificationMetadata,
  verifyOrderVerificationSignature,
  verifyAuthoritativeTrialOrder,
  hasUntrustedOrExplicitTrialIndicators,
  stripUntrustedServerOrderFields,
} from '../orderIntegrityService.js';
import { createOrder, createOrderNotification } from '../../controllers/renewController.js';
import {
  claimTrial,
  getClaimedTrials,
  __setVpnControllerXuiOverridesForTests,
} from '../../controllers/vpnController.js';
import { supabase, supabaseAdmin } from '../../../lib/supabase.js';

if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_test_order_integrity_key_for_unit_tests_01';
}

const basePackages = DEFAULT_STORE_PACKAGES;
const simSamplePkg = basePackages.find((p) => p.id === 'hutch_zoom')!;
const routerSamplePkg = basePackages.find((p) => p.id === 'dialog_zoom')!;

test('DEFAULT_PLAN_PRICING sets approved SIM 50GB=150, SIM 100GB=250, SIM 200GB=300, SIM Unlimited=400, Router Unlimited=600', () => {
  assert.equal(DEFAULT_PLAN_PRICING.sim50, 150);
  assert.equal(DEFAULT_PLAN_PRICING.sim100, 250);
  assert.equal(DEFAULT_PLAN_PRICING.sim200, 300);
  assert.equal(DEFAULT_PLAN_PRICING.simUnlimited, 400);
  assert.equal(DEFAULT_PLAN_PRICING.routerUnlimited, 600);
  assert.equal(DEFAULT_PLAN_PRICING.sim50Gb, 50);
  assert.equal(DEFAULT_PLAN_PRICING.sim100Gb, 100);
  assert.equal(DEFAULT_PLAN_PRICING.sim200Gb, 200);
  assert.equal(DEFAULT_PLAN_PRICING.simStartingPrice, 150);
});

test('normalizePlanPricingConfig upgrades partial legacy settings cleanly without altering Router Unlimited or existing SIM 100GB', () => {
  const normalized = normalizePlanPricingConfig({
    sim100: 250,
    simUnlimited: 400,
    routerUnlimited: 600,
  });
  assert.equal(normalized.sim50, 150);
  assert.equal(normalized.sim100, 250);
  assert.equal(normalized.sim200, 300);
  assert.equal(normalized.simUnlimited, 400);
  assert.equal(normalized.routerUnlimited, 600);
  assert.equal(normalized.sim50Gb, 50);
  assert.equal(normalized.sim100Gb, 100);
  assert.equal(normalized.sim200Gb, 200);
  assert.equal(normalized.simStartingPrice, 150);
});

test('validateSafePackagePriceLkr and validateSafeFiniteQuotaGb enforce positive bounded integers and reject invalid inputs', () => {
  assert.equal(validateSafePackagePriceLkr(150, 'SIM 50GB'), 150);
  assert.equal(validateSafePackagePriceLkr('300', 'SIM 200GB'), 300);
  assert.equal(validateSafeFiniteQuotaGb(50, 'SIM Tier 1'), 50);
  assert.equal(validateSafeFiniteQuotaGb('200', 'SIM Tier 3'), 200);

  for (const badPrice of [0, -100, NaN, Infinity, null, undefined, '', true, [], 500001]) {
    assert.throws(() => validateSafePackagePriceLkr(badPrice, 'Test'), /price/i);
  }
  for (const badGb of [0, -50, 12.5, NaN, Infinity, null, undefined, '', true, [], 10001]) {
    assert.throws(() => validateSafeFiniteQuotaGb(badGb, 'Test'), /GB|allowance|quota/i);
  }

  const max12m = convertMonthlyGbToSafeBytes(10000, 12);
  assert.equal(max12m.totalBytes, 10000 * 12 * BYTES_PER_GB);
  assert.equal(max12m.totalGb, 120000);
});

test('resolveAuthoritativeTierFromParams maps 5 canonical tiers dynamically and fails closed on invalid or mismatched metadata', () => {
  const customPricing: PlanPricingConfig = {
    sim50: 180,
    sim100: 260,
    sim200: 350,
    simUnlimited: 450,
    routerUnlimited: 600,
    sim50Gb: 75,
    sim100Gb: 120,
    sim200Gb: 250,
    packagePrices: {},
  };

  const t1 = resolveAuthoritativeTierFromParams(customPricing, {
    tierId: 'sim_50',
    category: 'SIM',
    matchedPackage: simSamplePkg,
    strictValidation: true,
  });
  assert.equal(t1.tierId, 'sim_50');
  assert.equal(t1.monthlyQuotaGb, 75);
  assert.equal(t1.quotaMode, 'finite');
  const t1Price = getBaseOriginalPriceWithConfig(customPricing, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    tierId: 'sim_50',
    duration: '1 Month',
  });
  assert.equal(t1Price.baseMonthly, 180);

  const t2 = resolveAuthoritativeTierFromParams(customPricing, {
    packageType: 'SIM 120GB',
    category: 'SIM',
    matchedPackage: simSamplePkg,
    strictValidation: true,
  });
  assert.equal(t2.tierId, 'sim_100');
  assert.equal(t2.monthlyQuotaGb, 120);
  const t2Price = getBaseOriginalPriceWithConfig(customPricing, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    packageType: 'SIM 120GB',
    duration: '1 Month',
  });
  assert.equal(t2Price.baseMonthly, 260);

  const t3 = resolveAuthoritativeTierFromParams(customPricing, {
    dataLimit: '250GB',
    category: 'SIM',
    matchedPackage: simSamplePkg,
    strictValidation: true,
  });
  assert.equal(t3.tierId, 'sim_200');
  assert.equal(t3.monthlyQuotaGb, 250);
  const t3Price = getBaseOriginalPriceWithConfig(customPricing, {
    packageId: 'hutch_zoom',
    category: 'SIM',
    dataLimit: '250GB',
    duration: '1 Month',
  });
  assert.equal(t3Price.baseMonthly, 350);

  // Router mismatch must fail closed
  assert.throws(
    () =>
      resolveAuthoritativeTierFromParams(customPricing, {
        tierId: 'sim_50',
        category: 'ROUTER',
        matchedPackage: routerSamplePkg,
        strictValidation: true,
      }),
    /category|Router|SIM/i
  );

  // Tampered or unsupported GB quota must fail closed (never default to Unlimited)
  assert.throws(
    () =>
      resolveAuthoritativeTierFromParams(customPricing, {
        dataLimit: '999GB',
        category: 'SIM',
        matchedPackage: simSamplePkg,
        strictValidation: true,
      }),
    /quota|tier|supported|valid/i
  );

  // Conflicting tier metadata must fail closed
  assert.throws(
    () =>
      resolveAuthoritativeTierFromParams(customPricing, {
        tierId: 'sim_50',
        dataLimit: '250GB',
        category: 'SIM',
        matchedPackage: simSamplePkg,
        strictValidation: true,
      }),
    /conflict|mismatch/i
  );
});

test('Duration pricing, fixed/percentage discounts, and Special Offers compute accurately for SIM 50GB, 100GB, 200GB, and Router Unlimited', () => {
  const pkgOverrides: Record<string, number> = {
    'hutch_zoom:sim50': 140,
  };

  // Tier override price respects 3-month multiplier
  const override3m = getBaseOriginalPriceWithConfig(
    {
      ...DEFAULT_PLAN_PRICING,
      packagePrices: pkgOverrides,
    },
    {
      packageId: 'hutch_zoom',
      packageName: 'HUTCH ZOOM',
      category: 'SIM',
      packageType: 'SIM 50GB',
      tierId: 'sim_50',
      duration: '3 Months',
    }
  );
  assert.equal(override3m.originalPrice, 420);

  // Standard SIM 200GB @ 300/month x 6 Months = 1800
  const sim200Base6m = getBaseOriginalPriceWithConfig(
    DEFAULT_PLAN_PRICING,
    {
      packageId: 'dialog_zoom_224',
      packageName: 'DIALOG ZOOM 224',
      category: 'SIM',
      packageType: 'SIM 200GB',
      tierId: 'sim_200',
      duration: '6 Months',
    }
  );
  assert.equal(sim200Base6m.originalPrice, 1800);

  // Fixed and percentage discount computation
  const fixedDisc: DiscountRecord = {
    id: 'disc-fixed',
    name: 'LKR 50 Off',
    description: 'Promo',
    discount_type: 'fixed',
    discount_amount: 50,
    package_ids: ['*'],
    start_date: null,
    end_date: null,
    is_active: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const afterFixed = applySingleDiscount(150, fixedDisc);
  assert.equal(afterFixed.finalPrice, 100);
  assert.equal(afterFixed.discountAmount, 50);

  const pctDisc: DiscountRecord = {
    ...fixedDisc,
    id: 'disc-pct',
    discount_type: 'percentage',
    discount_amount: 20,
    discount_percentage: 20,
  };
  const afterPct = applySingleDiscount(300, pctDisc);
  assert.equal(afterPct.finalPrice, 240);
  assert.equal(afterPct.discountAmount, 60);

  // Special Offer 3-month breakdown uses updated tier prices
  const offer: SpecialOfferRecord = {
    id: 'offer-1',
    name: '3-Month Saver',
    description: 'Deal',
    duration_months: 3,
    duration_days: 90,
    duration_label: '3 Months',
    promotional_price: 380,
    package_ids: ['hutch_zoom'],
    start_date: null,
    end_date: null,
    banner_text: null,
    badge_text: null,
    is_enabled: true,
    is_visible: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const breakdownSim50 = calculateSpecialOfferPackageBreakdown(
    offer,
    { ...simSamplePkg, packageType: 'SIM 50GB' },
    DEFAULT_PLAN_PRICING
  );
  assert.equal(breakdownSim50.monthly_price, 150);
  assert.equal(breakdownSim50.original_total_price, 450);
  assert.equal(breakdownSim50.promotional_price, 380);
  assert.equal(breakdownSim50.amount_saved, 70);
});

test('resolveAuthoritativeOrderProvisioningQuota provisions exact bytes for frozen SIM tiers and fails closed on tampered metadata', () => {
  const sim50OrderQuota = resolveAuthoritativeOrderProvisioningQuota({
    packageName: 'HUTCH ZOOM',
    durationMonths: 3,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_50',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 50,
      data_limit: '50GB',
    },
  });
  assert.equal(sim50OrderQuota.quotaMode, 'finite');
  assert.equal(sim50OrderQuota.monthlyQuotaGb, 50);
  assert.equal(sim50OrderQuota.totalBytes, 50 * 3 * BYTES_PER_GB);
  assert.equal(sim50OrderQuota.planId, 'sim_50');

  const sim200OrderQuota = resolveAuthoritativeOrderProvisioningQuota({
    packageName: 'DIALOG TIKTOK',
    durationMonths: 1,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_200',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 200,
      data_limit: '200GB',
    },
  });
  assert.equal(sim200OrderQuota.totalBytes, 200 * BYTES_PER_GB);
  assert.equal(sim200OrderQuota.planId, 'sim_200');

  // Missing quota metadata must NEVER fall back to 0 (Unlimited)
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'Unknown Legacy Package',
        durationMonths: 1,
        extra: {},
      }),
    /Missing explicit quota metadata|UNVERIFIED_ORDER_QUOTA_METADATA/i
  );

  // Contradictory quota metadata on server-verified order fails closed
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        extra: {
          quota_verified_by_server: true,
          verified_plan_id: 'sim_unlimited',
          quota_mode: 'unlimited',
          is_unlimited: false,
          monthly_quota_gb: 50,
        },
      }),
    /finite quota/i
  );
});

test('Pending orders/renewals remain isolated from subsequent admin GB/price changes', () => {
  // Pending SIM 50GB renewal submitted before admin changed Tier 1 to 80GB
  const frozenRenewReq = { id: 'req-frozen-50', plan_name: 'HUTCH ZOOM (SIM 50GB)' };
  const frozenRenewalBeforeEdit = resolveAuthoritativeRenewalQuota({
    durationMonths: 1,
    renewRequest: frozenRenewReq,
    extraNotes: signOrderVerificationMetadata({
      entityType: 'renewal',
      order: frozenRenewReq,
      extra: {
        quota_verified_by_server: true,
        verified_plan_id: 'sim_50',
        planId: 'sim_50',
        package_type: 'SIM 50GB',
        data_limit: '50GB',
        quota_mode: 'finite',
        monthly_quota_gb: 50,
      },
    }),
    vpnAccount: {
      package_name: 'HUTCH ZOOM',
      data_limit: '50GB',
      total_bytes: 50 * BYTES_PER_GB,
    },
    // Even if admin later changes tierQuotas.sim50Gb to 80, pending row resolves with frozen 50GB
    tierQuotas: { sim50Gb: 80, sim100Gb: 120, sim200Gb: 250 },
  });

  assert.equal(frozenRenewalBeforeEdit.resolved, true);
  assert.equal(frozenRenewalBeforeEdit.canonicalPlanId, 'sim_50');
  assert.equal(frozenRenewalBeforeEdit.monthlyQuotaGb, 50);
  assert.equal(frozenRenewalBeforeEdit.addedQuotaBytes, 50 * BYTES_PER_GB);

  // Router account renewal continues to resolve router_unlimited and block finite SIM claims
  const routerBlocked = resolveAuthoritativeRenewalQuota({
    durationMonths: 1,
    renewRequest: { plan_name: 'DIALOG ZOOM (SIM 50GB)' },
    extraNotes: {
      package_id: 'dialog_zoom',
      package_type: 'SIM 50GB',
      data_limit: '50GB',
      category: 'SIM',
    },
    vpnAccount: {
      package_name: 'DIALOG ZOOM',
      data_limit: 'Unlimited',
      total_bytes: 0,
    },
  });
  assert.equal(routerBlocked.resolved, false);
  assert.equal(routerBlocked.blockedReason, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');

  // Verify explicit quota signal parsing rejects zero/negative and handles multi-tier tokens
  assert.equal(parseExplicitRenewalQuotaSignal('0GB').kind, 'ambiguous');
  assert.equal(parseExplicitRenewalQuotaSignal('-50GB').kind, 'ambiguous');
  assert.equal(parseExplicitRenewalQuotaSignal('sim_50').monthlyGb, 50);
  assert.equal(parseExplicitRenewalQuotaSignal('sim_200').monthlyGb, 200);
});

test('All 6 durations (1, 2, 3, 4, 6, 12 months) compute exact pricing, total GB/bytes, expiry days, and reject unsupported or conflicting durations', async () => {
  assert.deepEqual([...SUPPORTED_ORDER_DURATIONS], [1, 2, 3, 4, 6, 12]);
  const expectedDays: Record<number, number> = { 1: 30, 2: 60, 3: 90, 4: 120, 6: 180, 12: 365 };

  for (const months of SUPPORTED_ORDER_DURATIONS) {
    const durLabel = months === 1 ? '1 Month' : `${months} Months`;
    assert.equal(parseSupportedOrderDurationMonths(durLabel, months), months);

    const verified = await calculateVerifiedOrderPrice({
      packageId: 'hutch_zoom',
      packageName: 'HUTCH ZOOM',
      category: 'SIM',
      tierId: 'sim_50',
      duration: durLabel,
      durationMonths: months,
      customPlans: DEFAULT_PLAN_PRICING,
      customDiscounts: [],
    });

    assert.equal(verified.durationMonths, months);
    assert.equal(verified.originalPrice, 150 * months);
    assert.equal(verified.finalPrice, 150 * months);
    assert.equal(verified.monthlyQuotaGb, 50);
    assert.equal(verified.totalQuotaGb, 50 * months);
    assert.equal(verified.totalQuotaBytes, 50 * months * BYTES_PER_GB);

    const durCalc = calculateOrderDurationAndExpiry({
      duration: durLabel,
      durationMonths: months,
      isTrialOrder: false,
    });
    assert.equal(durCalc.durationMonths, months);
    assert.equal(durCalc.days, expectedDays[months]);
  }

  for (const badDur of [0, 5, 7, 13, -1, 1.5]) {
    assert.throws(
      () => parseSupportedOrderDurationMonths(undefined, badDur),
      (err: any) => err?.code === 'INVALID_ORDER_DURATION'
    );
  }
  assert.throws(
    () => parseSupportedOrderDurationMonths('3 Months', 6),
    (err: any) => err?.code === 'CONFLICTING_DURATION_METADATA'
  );
});

test('Finite upper bound enforces 10000 GB across order verification and provisioning while preserving legacy template DB compatibility', () => {
  assert.equal(MAX_FINITE_QUOTA_GB, 10000);

  // Order metadata > 10000 GB must fail closed (never treated as valid or Unlimited)
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        extra: {
          quota_verified_by_server: true,
          verified_plan_id: 'sim_200',
          quota_mode: 'finite',
          is_unlimited: false,
          monthly_quota_gb: 10001,
        },
      }),
    (err: any) => err?.code === 'INVALID_QUOTA_METADATA'
  );
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        extra: {
          quota_verified_by_server: false,
          monthly_quota_gb: 50000,
        },
      }),
    (err: any) => err?.code === 'INVALID_QUOTA_METADATA'
  );

  // Genuine legacy template DB fallback (up to historical 100000 GB) remains backward-compatible when order carries no conflicting fields
  const legacyTemplateQuota = resolveAuthoritativeOrderProvisioningQuota({
    packageName: 'Legacy Custom Enterprise Pack',
    durationMonths: 1,
    extra: {},
    templateDefaultDataLimitGb: 50000,
  });
  assert.equal(legacyTemplateQuota.quotaMode, 'finite');
  assert.equal(legacyTemplateQuota.monthlyQuotaGb, 50000);
  assert.equal(legacyTemplateQuota.totalBytes, 50000 * BYTES_PER_GB);
});

test('Verified orders require canonical verified_plan_id and fail closed BEFORE any 3X-UI calls on unsigned/tampered HMAC or inconsistent quota/duration metadata', async () => {
  // Missing verified_plan_id even with is_unlimited: true must fail closed (cannot infer Unlimited from boolean)
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        extra: {
          quota_verified_by_server: true,
          is_unlimited: true,
          quota_mode: 'unlimited',
        },
      }),
    (err: any) => err?.code === 'UNVERIFIED_ORDER_QUOTA_METADATA'
  );

  const buildSignedOrderRow = (
    extraOverrides: Record<string, any> = {},
    rowOverrides: Record<string, any> = {}
  ) => {
    const orderBase = {
      id: 'ord-doc-sec-1',
      order_id: 'ORD-888001',
      customer_id: '11111111-1111-4111-8111-111111111111',
      email: 'alice@example.com',
      package_name: 'HUTCH ZOOM',
      amount: 450,
      status: 'pending',
      payment_status: 'Pending Verification',
      provisioning_status: 'pending',
      ...rowOverrides,
    };
    const baseExtra = {
      selected_plan_id: 'sim_50',
      verified_plan_id: 'sim_50',
      planId: 'sim_50',
      tier_key: 'sim50',
      packageType: 'SIM 50GB',
      type: '50GB',
      data_limit: '50GB',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 50,
      duration: '3 Months',
      duration_months: 3,
      total_quota_gb: 150,
      total_quota_bytes: 150 * BYTES_PER_GB,
      quota_verified_by_server: true,
      original_price: 450,
      discount_amount: 0,
      discount_percentage: 0,
      final_price: 450,
      ...extraOverrides,
    };
    const signed = signOrderVerificationMetadata({ order: orderBase, extra: baseExtra });
    return {
      ...orderBase,
      payment_method: JSON.stringify(signed),
    };
  };

  const makeMockProvisionDb = (orderRow: any) => ({
    from: (table: string) => {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        ilike: () => chain,
        neq: () => chain,
        order: () => chain,
        limit: () => chain,
        update: () => chain,
        maybeSingle: async () => ({ data: table === 'orders' ? orderRow : null, error: null }),
        then: (resolve: (v: any) => any) => Promise.resolve({ data: [], error: null }).then(resolve),
      };
      return chain;
    },
    rpc: async (_fn: string, params: any) => ({
      data: { acquired: true, lock_owner_id: params?.p_lock_owner_id || 'mock-owner', existing_status: 'none' },
      error: null,
    }),
  });

  // 1) Unsigned forged quota_verified_by_server: true rejected before any 3X-UI/template call
  {
    let xuiCalls = 0;
    let templateCalls = 0;
    const forgedUnsignedOrder = {
      id: 'ord-forged-1',
      order_id: 'ORD-999001',
      customer_id: '11111111-1111-4111-8111-111111111111',
      email: 'attacker@example.com',
      package_name: 'HUTCH ZOOM',
      amount: 1,
      status: 'pending',
      payment_method: JSON.stringify({
        quota_verified_by_server: true,
        verified_plan_id: 'sim_unlimited',
        quota_mode: 'unlimited',
        is_unlimited: true,
        duration_months: 12,
        duration: '12 Months',
      }),
    };
    await assert.rejects(
      () =>
        provisionOrderClient(forgedUnsignedOrder.id, undefined, {
          dbClient: makeMockProvisionDb(forgedUnsignedOrder),
          findProvisioningTemplateFn: async () => {
            templateCalls++;
            return null;
          },
          getInboundsFn: async () => {
            xuiCalls++;
            return [];
          },
        }),
      (err: any) => err?.code === 'UNVERIFIED_ORDER_QUOTA_SIGNATURE'
    );
    assert.equal(templateCalls, 0);
    assert.equal(xuiCalls, 0);
  }

  // 2) Tampered amount/signature rejected BEFORE 3X-UI calls
  {
    let xuiCalls = 0;
    let templateCalls = 0;
    const tamperedOrder = { ...buildSignedOrderRow(), amount: 1 };
    await assert.rejects(
      () =>
        provisionOrderClient(tamperedOrder.id, undefined, {
          dbClient: makeMockProvisionDb(tamperedOrder),
          findProvisioningTemplateFn: async () => {
            templateCalls++;
            return null;
          },
          getInboundsFn: async () => {
            xuiCalls++;
            return [];
          },
        }),
      (err: any) => err?.code === 'TAMPERED_ORDER_SIGNATURE'
    );
    assert.equal(templateCalls, 0);
    assert.equal(xuiCalls, 0);
  }

  // 3) Conflicting total_quota_bytes (even if freshly signed in DB) rejected BEFORE 3X-UI calls
  {
    let xuiCalls = 0;
    let templateCalls = 0;
    const badBytesOrder = buildSignedOrderRow({ total_quota_bytes: 999 * BYTES_PER_GB });
    await assert.rejects(
      () =>
        provisionOrderClient(badBytesOrder.id, undefined, {
          dbClient: makeMockProvisionDb(badBytesOrder),
          findProvisioningTemplateFn: async () => {
            templateCalls++;
            return null;
          },
          getInboundsFn: async () => {
            xuiCalls++;
            return [];
          },
        }),
      (err: any) => err?.code === 'CONFLICTING_QUOTA_METADATA'
    );
    assert.equal(templateCalls, 0);
    assert.equal(xuiCalls, 0);
  }

  // 4) Manual billing order blocked from 3X-UI provisioning BEFORE 3X-UI calls
  {
    let xuiCalls = 0;
    let templateCalls = 0;
    const manualOrderBase = {
      id: 'ord-manual-1',
      order_id: 'ORD-777001',
      customer_id: '11111111-1111-4111-8111-111111111111',
      email: 'alice@example.com',
      package_name: 'MOBITEL ZOOM',
      amount: 1000,
      status: 'pending',
    };
    const manualSigned = signOrderVerificationMetadata({
      order: manualOrderBase,
      extra: {
        packageType: 'Manual Bank Transfer',
        source: 'billing_page',
        manual_billing_only: true,
        final_price: 1000,
        original_price: 1000,
        discount_amount: 0,
      },
    });
    const manualRow = { ...manualOrderBase, payment_method: JSON.stringify(manualSigned) };
    await assert.rejects(
      () =>
        provisionOrderClient(manualRow.id, undefined, {
          dbClient: makeMockProvisionDb(manualRow),
          findProvisioningTemplateFn: async () => {
            templateCalls++;
            return null;
          },
          getInboundsFn: async () => {
            xuiCalls++;
            return [];
          },
        }),
      (err: any) => err?.code === 'MANUAL_BILLING_ORDER_NOT_PROVISIONABLE'
    );
    assert.equal(templateCalls, 0);
    assert.equal(xuiCalls, 0);
  }

  // 5) Free trial 1 GB continues to resolve 1 GB ONLY when cryptographically signed by the server
  const signedTrialOrderRow = {
    id: '00000000-0000-4000-8000-000000000722',
    order_doc_id: '00000000-0000-4000-8000-000000000722',
    order_id: 'TRIAL-722001',
    customer_id: '00000000-0000-4000-8000-000000000723',
    email: 'trial722@example.com',
    package_name: 'Free Trial',
    amount: 0,
  };
  const signedTrialExtra = signOrderVerificationMetadata({
    entityType: 'order',
    order: signedTrialOrderRow,
    extra: {
      order_doc_id: signedTrialOrderRow.id,
      order_id: signedTrialOrderRow.order_id,
      customer_id: signedTrialOrderRow.customer_id,
      email: signedTrialOrderRow.email,
      package_name: 'Free Trial',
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
    },
  });
  const trialQuota = resolveAuthoritativeOrderProvisioningQuota({
    order: signedTrialOrderRow,
    packageName: 'Free Trial',
    durationMonths: 1,
    isTrialOrder: true,
    extra: signedTrialExtra,
  });
  assert.equal(trialQuota.quotaMode, 'finite');
  assert.equal(trialQuota.monthlyQuotaGb, 1);
  assert.equal(trialQuota.totalBytes, 1 * BYTES_PER_GB);

  // Unsigned trial claim MUST fail closed with UNVERIFIED_TRIAL_ORDER_SIGNATURE
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: signedTrialOrderRow,
        packageName: 'Free Trial',
        durationMonths: 1,
        isTrialOrder: true,
        extra: { is_trial: true, paymentMethod: 'Free Trial', duration: '1 Day' },
      }),
    (err: any) => err?.code === 'UNVERIFIED_TRIAL_ORDER_SIGNATURE'
  );
});

test('createOrderNotification (/api/renew/order-notify) preserves HMAC-signed pending order snapshot after admin price/GB edits and blocks forged fallback payloads', async () => {
  const origFrom = (supabaseAdmin as any).from;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origResend = process.env.RESEND_API_KEY;
  process.env.TELEGRAM_BOT_TOKEN = '';
  process.env.RESEND_API_KEY = '';

  const makeMockRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) {
        out.statusCode = code;
        return res;
      },
      json(payload: any) {
        out.body = payload;
        return res;
      },
    };
    return { res, out };
  };

  try {
    // Case A: Signed pending 3-Month SIM 50GB order @ LKR 450 (submitted before admin changed SIM 50GB -> 80GB @ LKR 999)
    const pendingOrderBase = {
      id: 'ord-pending-frozen-1',
      order_id: 'ORD-500001',
      customer_id: '11111111-1111-4111-8111-111111111111',
      email: 'alice@example.com',
      package_name: 'HUTCH ZOOM',
      amount: 450,
      payment_status: 'Pending Verification',
      status: 'pending',
      provisioning_status: 'pending',
      slip_url: 'https://proj.supabase.co/storage/v1/object/public/payment-slips/orders/alice@example.com/slip1.png',
      client_uuid: null,
      vless_url: null,
      subscription_url: null,
      expiry_date: null,
    };
    const frozenExtra = signOrderVerificationMetadata({
      order: pendingOrderBase,
      extra: {
        selected_plan_id: 'sim_50',
        verified_plan_id: 'sim_50',
        planId: 'sim_50',
        tier_key: 'sim50',
        packageId: 'hutch_zoom',
        packageName: 'HUTCH ZOOM',
        package_name: 'HUTCH ZOOM',
        packageType: 'SIM 50GB',
        type: '50GB',
        data_limit: '50GB',
        quota_mode: 'finite',
        is_unlimited: false,
        monthly_quota_gb: 50,
        duration: '3 Months',
        duration_months: 3,
        total_quota_gb: 150,
        total_quota_bytes: 150 * BYTES_PER_GB,
        quota_verified_by_server: true,
        original_price: 450,
        discount_amount: 0,
        discount_percentage: 0,
        final_price: 450,
        source: 'store_checkout',
      },
    });
    const signedOrderRow = {
      ...pendingOrderBase,
      payment_method: JSON.stringify(frozenExtra),
    };

    let orderUpdateCalls = 0;
    let currentDbOrderRow = signedOrderRow;

    (supabaseAdmin as any).from = (table: string) => {
      let lastUpdatePayload: any = null;
      const chain: any = {
        select: () => chain,
        insert: () => chain,
        update: (patch: any) => {
          lastUpdatePayload = patch;
          if (table === 'orders') {
            orderUpdateCalls++;
            currentDbOrderRow = { ...currentDbOrderRow, ...patch };
          }
          return chain;
        },
        eq: () => chain,
        ilike: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: async () => {
          if (table === 'orders') {
            return { data: currentDbOrderRow, error: null };
          }
          if (table === 'settings') {
            return {
              data: {
                data: {
                  plans: {
                    sim50: 999,
                    sim50Gb: 80,
                    sim100: 250,
                    sim200: 300,
                    simUnlimited: 400,
                    routerUnlimited: 600,
                  },
                },
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then: (resolve: (v: any) => any) => {
          if (table === 'discounts' || table === 'special_offers') {
            return Promise.resolve({ data: [], error: null }).then(resolve);
          }
          return Promise.resolve({ data: lastUpdatePayload ? [lastUpdatePayload] : [], error: null }).then(resolve);
        },
      };
      return chain;
    };

    const { res: resFrozen, out: outFrozen } = makeMockRes();
    await createOrderNotification(
      {
        user: { uid: pendingOrderBase.customer_id, email: pendingOrderBase.email },
        body: {
          orderDocId: pendingOrderBase.id,
          orderId: pendingOrderBase.order_id,
          plan: 'HUTCH ZOOM',
          duration: '3 Months',
          amount: 1, // tampered client notify amount must be ignored in favor of frozen DB snapshot
        },
      } as any,
      resFrozen
    );

    assert.equal(outFrozen.statusCode, 200);
    assert.equal(outFrozen.body?.success, true);
    assert.equal(outFrozen.body?.verifiedAmount, 450);
    assert.equal(outFrozen.body?.verifiedPrice?.finalPrice, 450);
    assert.equal(outFrozen.body?.verifiedPrice?.monthlyQuotaGb, 50);
    assert.equal(outFrozen.body?.verifiedPrice?.durationMonths, 3);
    assert.equal(outFrozen.body?.verifiedPrice?.totalQuotaBytes, 150 * BYTES_PER_GB);
    assert.equal(orderUpdateCalls, 0, 'Valid HMAC-signed frozen pending order must NOT be overwritten on notify');

    // Case B: Forged unsigned row claiming quota_verified_by_server: true MUST be rejected (403 UNVERIFIED_ORDER_QUOTA_SIGNATURE)
    currentDbOrderRow = {
      ...pendingOrderBase,
      id: 'ord-forged-notify-1',
      order_id: 'ORD-500002',
      amount: 1,
      payment_method: JSON.stringify({
        quota_verified_by_server: true,
        verified_plan_id: 'sim_unlimited',
        is_unlimited: true,
        source: 'store_checkout',
      }),
    };
    const { res: resForged, out: outForged } = makeMockRes();
    await createOrderNotification(
      {
        user: { uid: pendingOrderBase.customer_id, email: pendingOrderBase.email },
        body: { orderDocId: currentDbOrderRow.id, plan: 'HUTCH ZOOM', duration: '1 Month' },
      } as any,
      resForged
    );
    assert.equal(outForged.statusCode, 403);
    assert.equal(outForged.body?.code, 'UNVERIFIED_ORDER_QUOTA_SIGNATURE');

    // Case C: Legitimate unsigned 404-fallback row (matching current tier label) with tampered client amount=1
    // gets authoritative live server price overwritten & cryptographically signed
    orderUpdateCalls = 0;
    currentDbOrderRow = {
      ...pendingOrderBase,
      id: 'ord-fallback-notify-1',
      order_id: 'ORD-500003',
      amount: 1, // client fallback tampered amount
      payment_method: JSON.stringify({
        packageId: 'hutch_zoom',
        packageName: 'HUTCH ZOOM',
        packageType: 'SIM 80GB',
        tierId: 'sim_50',
        duration: '1 Month',
        duration_months: 1,
        client_fallback_submitted: true,
        source: 'store_checkout',
      }),
    };
    const { res: resFallback, out: outFallback } = makeMockRes();
    await createOrderNotification(
      {
        user: { uid: pendingOrderBase.customer_id, email: pendingOrderBase.email },
        body: {
          orderDocId: currentDbOrderRow.id,
          packageId: 'hutch_zoom',
          plan: 'HUTCH ZOOM',
          packageType: 'SIM 80GB',
          tierId: 'sim_50',
          duration: '1 Month',
          durationMonths: 1,
          amount: 1,
        },
      } as any,
      resFallback
    );
    assert.equal(outFallback.statusCode, 200);
    assert.equal(orderUpdateCalls, 1, 'Unsigned fallback order must be overwritten with server-verified amount and signed');
    assert.equal(outFallback.body?.verifiedAmount, 999);
    assert.equal(outFallback.body?.verifiedPrice?.monthlyQuotaGb, 80);
    const persistedExtra = JSON.parse(currentDbOrderRow.payment_method);
    assert.equal(
      verifyOrderVerificationSignature({ order: currentDbOrderRow, extra: persistedExtra }).valid,
      true
    );
    assert.equal(currentDbOrderRow.amount, 999);
    assert.deepEqual(
      Object.keys(stripUntrustedServerOrderFields({ quota_verified_by_server: true, verified_plan_id: 'sim_unlimited', notes: 'ok' })),
      ['notes']
    );

    // Case D: Stale/mismatched finite quota label on unsigned fallback returns HTTP 400 (never 500)
    currentDbOrderRow = {
      ...pendingOrderBase,
      id: 'ord-fallback-stale-1',
      order_id: 'ORD-500004',
      amount: 150,
      payment_method: JSON.stringify({
        packageId: 'hutch_zoom',
        packageName: 'HUTCH ZOOM',
        packageType: 'SIM 50GB',
        tierId: 'sim_50',
        duration: '1 Month',
        duration_months: 1,
        client_fallback_submitted: true,
        source: 'store_checkout',
      }),
    };
    const { res: resStale, out: outStale } = makeMockRes();
    await createOrderNotification(
      {
        user: { uid: pendingOrderBase.customer_id, email: pendingOrderBase.email },
        body: {
          orderDocId: currentDbOrderRow.id,
          packageId: 'hutch_zoom',
          plan: 'HUTCH ZOOM',
          packageType: 'SIM 50GB',
          tierId: 'sim_50',
          duration: '1 Month',
          durationMonths: 1,
        },
      } as any,
      resStale
    );
    assert.equal(outStale.statusCode, 400);
    assert.equal(outStale.body?.success, false);
  } finally {
    (supabaseAdmin as any).from = origFrom;
    if (origTgToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (origResend !== undefined) process.env.RESEND_API_KEY = origResend;
    else delete process.env.RESEND_API_KEY;
  }
});

test('Rev3 Security: Stable key derivation from verified Supabase service-role credential persists across restarts and fails closed without silent fallback', () => {
  const savedRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const savedServiceKey = process.env.SUPABASE_SERVICE_KEY;
  const savedXuiPass = process.env.XUI_PASS;
  const savedTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const savedTgSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const savedTurnstile = process.env.TURNSTILE_SECRET_KEY;

  try {
    // 1. Deterministic across simulated restarts (same SUPABASE_SERVICE_ROLE_KEY produces identical key & signature)
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_prod_simulation_service_role_key_999';
    delete process.env.SUPABASE_SERVICE_KEY;

    const keyInstanceA = resolveServerSigningKey();
    const sampleOrder = {
      id: 'ord-restart-1',
      order_id: 'ORD-RESTART-1',
      customer_id: '11111111-1111-4111-8111-111111111111',
      email: 'restart@example.com',
      package_name: 'HUTCH ZOOM',
      amount: 150,
    };
    const signedBeforeRestart = signOrderVerificationMetadata({
      entityType: 'order',
      order: sampleOrder,
      extra: {
        quota_verified_by_server: true,
        verified_plan_id: 'sim_50',
        selected_plan_id: 'sim_50',
        planId: 'sim_50',
        tier_key: 'sim50',
        package_id: 'hutch_zoom',
        package_name: 'HUTCH ZOOM',
        category: 'SIM',
        package_type: 'SIM 50GB',
        quota_mode: 'finite',
        is_unlimited: false,
        monthly_quota_gb: 50,
        duration_months: 1,
        total_quota_gb: 50,
        total_quota_bytes: 50 * BYTES_PER_GB,
        original_price: 150,
        discount_amount: 0,
        discount_percentage: 0,
        final_price: 150,
      },
    });

    const keyInstanceB = resolveServerSigningKey();
    assert.equal(Buffer.compare(keyInstanceA, keyInstanceB), 0, 'Derived HMAC key must be identical across restarts');
    assert.equal(signedBeforeRestart.server_sig_v, ORDER_INTEGRITY_SIG_VERSION);
    assert.equal(signedBeforeRestart.server_sig_scope, 'order');

    const verifiedAfterRestart = verifyOrderVerificationSignature({
      entityType: 'order',
      order: sampleOrder,
      extra: signedBeforeRestart,
    });
    assert.equal(verifiedAfterRestart.valid, true);

    // 2. Fail closed when service-role credential is missing, anon, publishable, or expired — even if unrelated secrets exist
    process.env.XUI_PASS = 'super_long_xui_password_that_must_never_be_used_for_signing';
    process.env.TELEGRAM_BOT_TOKEN = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZ123456789';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'webhook_secret_that_must_never_be_used_for_signing';
    process.env.TURNSTILE_SECRET_KEY = 'turnstile_secret_that_must_never_be_used_for_signing';

    const anonJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      Buffer.from(JSON.stringify({ role: 'anon', iss: 'supabase' })).toString('base64url') +
      '.signature_part_1234567890';
    const expiredServiceJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      Buffer.from(JSON.stringify({ role: 'service_role', exp: Math.floor(Date.now() / 1000) - 3600 })).toString('base64url') +
      '.signature_part_1234567890';

    for (const invalidCandidate of ['', '   ', 'sb_publishable_12345678901234567890', 'short_key', anonJwt, expiredServiceJwt]) {
      assert.equal(isValidServiceRoleKeyForSigning(invalidCandidate), false);
      process.env.SUPABASE_SERVICE_ROLE_KEY = invalidCandidate;
      delete process.env.SUPABASE_SERVICE_KEY;
      assert.throws(
        () => resolveServerSigningKey(),
        (err: any) => err?.code === 'SIGNING_KEY_UNAVAILABLE'
      );
      const checkRes = verifyOrderVerificationSignature({
        entityType: 'order',
        order: sampleOrder,
        extra: signedBeforeRestart,
      });
      assert.equal(checkRes.valid, false);
      assert.equal(checkRes.reason, 'SIGNING_KEY_UNAVAILABLE');
    }

    // 3. NO silent fallback to SUPABASE_SERVICE_KEY when SUPABASE_SERVICE_ROLE_KEY is set to an invalid value
    process.env.SUPABASE_SERVICE_ROLE_KEY = anonJwt;
    process.env.SUPABASE_SERVICE_KEY = 'sb_secret_backup_service_key_that_must_not_silently_activate';
    assert.throws(
      () => resolveServerSigningKey(),
      (err: any) => err?.code === 'SIGNING_KEY_UNAVAILABLE',
      'Must NOT silently switch to SUPABASE_SERVICE_KEY when SUPABASE_SERVICE_ROLE_KEY is set but invalid'
    );

    // 4. Legacy alias SUPABASE_SERVICE_KEY works ONLY when SUPABASE_SERVICE_ROLE_KEY is unset/empty
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    const aliasKey = resolveServerSigningKey();
    assert.equal(aliasKey.length, 32);
  } finally {
    if (savedRoleKey !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = savedRoleKey;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (savedServiceKey !== undefined) process.env.SUPABASE_SERVICE_KEY = savedServiceKey;
    else delete process.env.SUPABASE_SERVICE_KEY;
    if (savedXuiPass !== undefined) process.env.XUI_PASS = savedXuiPass;
    else delete process.env.XUI_PASS;
    if (savedTgToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = savedTgToken;
    else delete process.env.TELEGRAM_BOT_TOKEN;
    if (savedTgSecret !== undefined) process.env.TELEGRAM_WEBHOOK_SECRET = savedTgSecret;
    else delete process.env.TELEGRAM_WEBHOOK_SECRET;
    if (savedTurnstile !== undefined) process.env.TURNSTILE_SECRET_KEY = savedTurnstile;
    else delete process.env.TURNSTILE_SECRET_KEY;
  }
});

test('Rev3 Security: Renewal & Order signatures bind immutable transaction IDs, scopes, and target accounts; cross-transaction & cross-scope replay fail closed', async () => {
  // 1. Renewal signature bound to immutable renew_requests.id, uuid, vpn_account_id, and scope='renewal'
  const renewReq1 = {
    id: '11111111-aaaa-4111-8111-111111111111',
    user_id: 'user-replay-1',
    user_email: 'user1@example.com',
    plan_name: 'HUTCH ZOOM (SIM 200GB)',
    amount: 300,
    duration_months: 1,
  };
  const signedRenewal1 = signOrderVerificationMetadata({
    entityType: 'renewal',
    order: renewReq1,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_200',
      planId: 'sim_200',
      tier_key: 'sim200',
      package_id: 'hutch_zoom',
      package_name: 'HUTCH ZOOM',
      category: 'SIM',
      package_type: 'SIM 200GB',
      data_limit: '200GB',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 200,
      duration_months: 1,
      durationMonths: 1,
      total_quota_gb: 200,
      total_quota_bytes: 200 * BYTES_PER_GB,
      original_price: 300,
      discount_amount: 0,
      discount_percentage: 0,
      final_price: 300,
      vpn_account_id: 'acc-target-1',
      uuid: 'aaaaaaaa-1111-4111-8111-111111111111',
      order_id: 'ord-parent-1',
    },
  });

  assert.equal(signedRenewal1.server_sig_scope, 'renewal');
  assert.equal(signedRenewal1.renewal_request_id, renewReq1.id);
  assert.equal(
    verifyOrderVerificationSignature({
      entityType: 'renewal',
      order: renewReq1,
      extra: signedRenewal1,
    }).valid,
    true
  );

  // Replay onto another renewal request ID (e.g. second renewal transaction by same user for same package)
  const renewReq2 = {
    ...renewReq1,
    id: '22222222-bbbb-4222-8222-222222222222',
  };
  const replayCheckDifferentId = verifyOrderVerificationSignature({
    entityType: 'renewal',
    order: renewReq2,
    extra: signedRenewal1,
  });
  assert.equal(replayCheckDifferentId.valid, false);
  assert.equal(replayCheckDifferentId.reason, 'CONFLICTING_RENEWAL_ID');

  // Even if attacker overwrites extra.renewal_request_id to match renewReq2.id, HMAC fails with SIGNATURE_MISMATCH
  const replayCheckModifiedExtraId = verifyOrderVerificationSignature({
    entityType: 'renewal',
    order: renewReq2,
    extra: { ...signedRenewal1, renewal_request_id: renewReq2.id },
  });
  assert.equal(replayCheckModifiedExtraId.valid, false);
  assert.equal(replayCheckModifiedExtraId.reason, 'SIGNATURE_MISMATCH');

  const blockedReplayQuota = resolveAuthoritativeRenewalQuota({
    renewRequest: renewReq2,
    extraNotes: signedRenewal1,
    durationMonths: 1,
    vpnAccount: {
      id: 'acc-target-1',
      uuid: 'aaaaaaaa-1111-4111-8111-111111111111',
      package_name: 'HUTCH ZOOM',
      data_limit: '200GB',
      total_bytes: 200 * BYTES_PER_GB,
    },
  });
  assert.equal(blockedReplayQuota.resolved, false);
  assert.equal(blockedReplayQuota.blockedReason, 'TAMPERED_ORDER_SIGNATURE');

  // Replay valid renewal signature against a DIFFERENT target VPN account UUID or ID fails closed
  const blockedTargetAccountMismatch = resolveAuthoritativeRenewalQuota({
    renewRequest: renewReq1,
    extraNotes: signedRenewal1,
    durationMonths: 1,
    vpnAccount: {
      id: 'acc-different-2',
      uuid: 'bbbbbbbb-2222-4222-8222-222222222222',
      package_name: 'HUTCH ZOOM',
      data_limit: '50GB',
      total_bytes: 50 * BYTES_PER_GB,
    },
  });
  assert.equal(blockedTargetAccountMismatch.resolved, false);
  assert.equal(blockedTargetAccountMismatch.blockedReason, 'CONFLICTING_TARGET_ACCOUNT_BINDING');

  // 2. Cross-scope replay: an order signature cannot be used as a renewal signature, and vice versa
  const crossScopeAsOrder = verifyOrderVerificationSignature({
    entityType: 'order',
    order: renewReq1,
    extra: signedRenewal1,
  });
  assert.equal(crossScopeAsOrder.valid, false);
  assert.equal(crossScopeAsOrder.reason, 'SIGNATURE_SCOPE_MISMATCH');

  // 3. Cross-order replay: copying signed payment_method from Order A to Order B fails closed
  const orderA = {
    id: 'ord-uuid-a',
    order_id: 'ORD-100001',
    customer_id: 'user-replay-1',
    email: 'user1@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 300,
  };
  const signedOrderA = signOrderVerificationMetadata({
    entityType: 'order',
    order: orderA,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_200',
      selected_plan_id: 'sim_200',
      planId: 'sim_200',
      tier_key: 'sim200',
      package_id: 'hutch_zoom',
      package_name: 'HUTCH ZOOM',
      category: 'SIM',
      package_type: 'SIM 200GB',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 200,
      duration_months: 1,
      total_quota_gb: 200,
      total_quota_bytes: 200 * BYTES_PER_GB,
      original_price: 300,
      discount_amount: 0,
      discount_percentage: 0,
      final_price: 300,
    },
  });

  const orderB = {
    ...orderA,
    id: 'ord-uuid-b',
    order_id: 'ORD-100002',
  };
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: orderB,
        extra: signedOrderA,
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        requireSignatureForVerified: true,
      }),
    (err: any) => err?.code === 'TAMPERED_ORDER_SIGNATURE'
  );
});

test('Rev3 Security: Signature stripping, version removal, unsigned modern checkout payloads, and unsigned legacy finite tier upgrades fail closed', async () => {
  const orderRow = {
    id: 'ord-strip-1',
    order_id: 'ORD-STRIP-1',
    customer_id: '11111111-1111-4111-8111-111111111111',
    email: 'user@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 150,
    status: 'pending',
  };
  const signedExtra = signOrderVerificationMetadata({
    entityType: 'order',
    order: orderRow,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_50',
      selected_plan_id: 'sim_50',
      planId: 'sim_50',
      tier_key: 'sim50',
      package_id: 'hutch_zoom',
      package_name: 'HUTCH ZOOM',
      category: 'SIM',
      package_type: 'SIM 50GB',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 50,
      duration_months: 1,
      total_quota_gb: 50,
      total_quota_bytes: 50 * BYTES_PER_GB,
      original_price: 150,
      discount_amount: 0,
      discount_percentage: 0,
      final_price: 150,
      source: 'store_checkout',
    },
  });

  // 1. Removing server_verification_sig while leaving server_sig_v or server_sig_scope fails closed
  const { server_verification_sig: _removedSig, ...withoutSig } = signedExtra;
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: orderRow,
        extra: withoutSig,
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        requireSignatureForVerified: true,
      }),
    (err: any) => err?.code === 'TAMPERED_ORDER_SIGNATURE'
  );

  // 2. Removing server_verification_sig, server_sig_v, server_sig_scope AND setting quota_verified_by_server=false
  //    to masquerade a modern checkout order (or direct DB insert with monthly_quota_gb=200) as a legacy order MUST fail closed!
  const strippedToLookLegacy = {
    packageId: 'hutch_zoom',
    packageName: 'HUTCH ZOOM',
    packageType: 'SIM 200GB',
    planId: 'sim_200',
    data_limit: '200GB',
    monthly_quota_gb: 200,
    duration: '1 Month',
    duration_months: 1,
    source: 'store_checkout',
    client_fallback_submitted: true,
  };
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: orderRow,
        extra: strippedToLookLegacy,
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        requireSignatureForVerified: true,
      }),
    (err: any) => err?.code === 'UNVERIFIED_ORDER_QUOTA_SIGNATURE'
  );

  // 3. Unsigned renewal with server-reserved keys (verified_plan_id, monthly_quota_gb, quota_mode, etc.) fails closed
  const unsignedReservedRenewal = resolveAuthoritativeRenewalQuota({
    renewRequest: { id: 'req-unsigned-reserved', plan_name: 'HUTCH ZOOM (SIM 200GB)' },
    extraNotes: {
      quota_verified_by_server: false,
      verified_plan_id: 'sim_200',
      monthly_quota_gb: 200,
      data_limit: '200GB',
    },
    durationMonths: 1,
    vpnAccount: {
      package_name: 'HUTCH ZOOM',
      data_limit: '100GB',
      total_bytes: 100 * BYTES_PER_GB,
    },
  });
  assert.equal(unsignedReservedRenewal.resolved, false);
  assert.equal(unsignedReservedRenewal.blockedReason, 'UNVERIFIED_RENEWAL_QUOTA_SIGNATURE');

  // 4. Unsigned legacy renewal attempting finite tier upgrade (e.g. existing 100GB account -> forged legacy planId='sim_200' / data_limit='200GB') fails closed
  const unsignedFiniteTierUpgrade = resolveAuthoritativeRenewalQuota({
    renewRequest: { id: 'req-legacy-100-to-200', plan_name: 'HUTCH ZOOM (SIM 200GB)' },
    extraNotes: {
      planId: 'sim_200',
      package_type: 'SIM 200GB',
      data_limit: '200GB',
      package_id: 'hutch_zoom',
      package_name: 'HUTCH ZOOM',
      durationMonths: 1,
    },
    durationMonths: 1,
    vpnAccount: {
      package_name: 'HUTCH ZOOM',
      data_limit: '100GB',
      total_bytes: 100 * BYTES_PER_GB,
    },
    liveClientTotalBytes: 100 * BYTES_PER_GB,
  });
  assert.equal(unsignedFiniteTierUpgrade.resolved, false);
  assert.equal(unsignedFiniteTierUpgrade.blockedReason, 'UNVERIFIED_LEGACY_TIER_UPGRADE');

  // 5. Genuinely minimal historical legacy order (before store_checkout / server signatures) still resolves cleanly
  const genuineHistoricalLegacyOrder = resolveAuthoritativeOrderProvisioningQuota({
    order: { id: 'ord-2025-legacy', package_name: 'Dialog Unlimited', amount: 400 },
    extra: { plan: 'Dialog Unlimited', duration: '1 Month', server: 'Singapore' },
    packageName: 'Dialog Unlimited',
    durationMonths: 1,
  });
  assert.equal(genuineHistoricalLegacyOrder.quotaMode, 'unlimited');
  assert.equal(genuineHistoricalLegacyOrder.planId, 'sim_unlimited');
});

test('Rev3 Security: Exact minor-unit monetary validation and strict safe-integer quota/duration parsing reject fractional and malformed inputs without rounding', () => {
  // 1. Exact minor-unit monetary parser accepts up to 2 decimal places and rejects >2 decimals, exponential notation, negatives, NaN
  assert.equal(parseExactMoneyMinorUnits(150, 'amount'), 15000);
  assert.equal(parseExactMoneyMinorUnits('150.00', 'amount'), 15000);
  assert.equal(parseExactMoneyMinorUnits(150.25, 'amount'), 15025);
  assert.equal(parseExactMoneyMinorUnits('299.99', 'amount'), 29999);

  for (const invalidMoney of ['150.999', 150.123, '1e3', '0x96', -150, 'NaN', 'Infinity', true, false, []]) {
    assert.throws(
      () => parseExactMoneyMinorUnits(invalidMoney, 'amount', { minMinor: 0 }),
      (err: any) => err?.code === 'INVALID_MONETARY_AMOUNT'
    );
  }

  // 2. Fractional rupee tampering (e.g. 149.6 or 150.4 that Math.round would previously collapse to 150) fails signature verification
  const exactOrder150 = {
    id: 'ord-money-1',
    order_id: 'ORD-MONEY-1',
    customer_id: 'user-money-1',
    email: 'money@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 150,
  };
  const signed150 = signOrderVerificationMetadata({
    entityType: 'order',
    order: exactOrder150,
    extra: {
      quota_verified_by_server: true,
      verified_plan_id: 'sim_50',
      selected_plan_id: 'sim_50',
      planId: 'sim_50',
      tier_key: 'sim50',
      package_id: 'hutch_zoom',
      package_name: 'HUTCH ZOOM',
      category: 'SIM',
      package_type: 'SIM 50GB',
      quota_mode: 'finite',
      is_unlimited: false,
      monthly_quota_gb: 50,
      duration_months: 1,
      total_quota_gb: 50,
      total_quota_bytes: 50 * BYTES_PER_GB,
      original_price: 150,
      discount_amount: 0,
      discount_percentage: 0,
      final_price: 150,
    },
  });

  for (const tamperedAmount of [149.6, 149.99, 150.01, 150.49]) {
    const checkTampered = verifyOrderVerificationSignature({
      entityType: 'order',
      order: { ...exactOrder150, amount: tamperedAmount },
      extra: signed150,
    });
    assert.equal(
      checkTampered.valid,
      false,
      `Fractional amount ${tamperedAmount} must NEVER round to match 150.00`
    );
  }

  // 3. Fractional quota or duration values are rejected instead of being truncated via Math.trunc / Math.round
  for (const fractionalInt of [50.5, '50.5', 1.5, '1.5', '1e2', -50, NaN]) {
    assert.throws(
      () => parseStrictSafeInt(fractionalInt, 'monthly_quota_gb', { min: 1, max: 10000 }),
      /integer/i
    );
  }

  assert.throws(
    () =>
      signOrderVerificationMetadata({
        entityType: 'order',
        order: exactOrder150,
        extra: {
          ...signed150,
          monthly_quota_gb: 50.5,
        },
      }),
    (err: any) => err?.code === 'INVALID_QUOTA_METADATA'
  );

  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        packageName: 'HUTCH ZOOM',
        durationMonths: 1.5,
        extra: { plan: 'HUTCH ZOOM', data_limit: '50GB' },
      }),
    (err: any) => err?.code === 'INVALID_ORDER_DURATION'
  );

  const fractionalRenewDur = resolveAuthoritativeRenewalQuota({
    renewRequest: { id: 'req-frac-dur', plan_name: 'HUTCH ZOOM (SIM 50GB)' },
    extraNotes: { planId: 'sim_50', data_limit: '50GB', durationMonths: 1.5 },
    durationMonths: 1.5,
    vpnAccount: { package_name: 'HUTCH ZOOM', data_limit: '50GB', total_bytes: 50 * BYTES_PER_GB },
  });
  assert.equal(fractionalRenewDur.resolved, false);
  assert.equal(fractionalRenewDur.blockedReason, 'INVALID_ORDER_DURATION');
});

test('Rev4 Trial Security: blocks forged trial flags, TRIAL- identifiers, zero-amount bypasses, and paid orders disguised as trials across resolvers and endpoints', async () => {
  const baseOrder = {
    id: '11111111-2222-4333-8444-555555555555',
    order_id: 'TRIAL-888999',
    customer_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    email: 'attacker@example.com',
    package_name: 'HUTCH ZOOM',
    amount: 0,
    status: 'pending',
    payment_status: 'Pending',
  };

  // 1. stripUntrustedServerOrderFields strips is_trial, isTrial, trial, and trial_verified_by_server
  const stripped = stripUntrustedServerOrderFields({
    is_trial: true,
    isTrial: true,
    trial: true,
    trial_verified_by_server: true,
    quota_verified_by_server: true,
    configurationName: 'MyConfig',
  });
  assert.equal(stripped.is_trial, undefined);
  assert.equal(stripped.isTrial, undefined);
  assert.equal(stripped.trial, undefined);
  assert.equal(stripped.trial_verified_by_server, undefined);
  assert.equal(stripped.quota_verified_by_server, undefined);
  assert.equal(stripped.configurationName, 'MyConfig');

  // 2. Direct DB write forging TRIAL- prefix, amount=0, is_trial=true, paymentMethod='Free Trial', duration='1 Day' without server signature
  const forgedPayloads = [
    { is_trial: true },
    { isTrial: true },
    { trial: true },
    { paymentMethod: 'Free Trial' },
    { duration: '1 Day' },
    { is_trial: true, paymentMethod: 'Free Trial', duration: '1 Day', price: 0 },
    { trial_verified_by_server: true, is_trial: true, paymentMethod: 'Free Trial', duration: '1 Day' }, // no signature
  ];

  for (const forgedExtra of forgedPayloads) {
    assert.throws(
      () =>
        resolveAuthoritativeOrderProvisioningQuota({
          order: baseOrder,
          packageName: 'HUTCH ZOOM',
          durationMonths: 1,
          extra: forgedExtra,
        }),
      (err: any) => err?.code === 'UNVERIFIED_TRIAL_ORDER_SIGNATURE' && err?.statusCode === 403
    );
  }

  // 3. Even with non-TRIAL order_id, any forged trial flag triggers UNVERIFIED_TRIAL_ORDER_SIGNATURE (never falls back to unsigned legacy)
  for (const forgedExtra of forgedPayloads) {
    assert.throws(
      () =>
        resolveAuthoritativeOrderProvisioningQuota({
          order: { ...baseOrder, order_id: 'ORD-123456-789', amount: 0 },
          packageName: 'HUTCH ZOOM',
          durationMonths: 1,
          extra: forgedExtra,
        }),
      (err: any) => err?.code === 'UNVERIFIED_TRIAL_ORDER_SIGNATURE' && err?.statusCode === 403
    );
  }

  // 4. Paid orders disguised as trials or manual_billing_only combined with trial flags MUST fail closed
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: baseOrder,
        packageName: 'HUTCH ZOOM',
        durationMonths: 1,
        isTrialOrder: true,
        extra: {
          manual_billing_only: true,
          is_trial: true,
          trial_verified_by_server: true,
        },
      }),
    (err: any) => err?.code === 'MANUAL_BILLING_ORDER_NOT_PROVISIONABLE' && err?.statusCode === 400
  );

  for (const conflictingExtra of [
    { source: 'store_checkout', is_trial: true, trial_verified_by_server: true },
    { source: 'billing_page', is_trial: true, trial_verified_by_server: true },
    { quota_verified_by_server: true, is_trial: true, trial_verified_by_server: true },
    { verified_plan_id: 'sim_200', is_trial: true, trial_verified_by_server: true },
    { is_unlimited: true, is_trial: true, trial_verified_by_server: true },
    { quota_mode: 'unlimited', is_trial: true, trial_verified_by_server: true },
  ]) {
    assert.throws(
      () =>
        signOrderVerificationMetadata({
          entityType: 'order',
          order: baseOrder,
          extra: {
            order_doc_id: baseOrder.id,
            order_id: baseOrder.order_id,
            customer_id: baseOrder.customer_id,
            paymentMethod: 'Free Trial',
            duration: '1 Day',
            ...conflictingExtra,
          },
        }),
      (err: any) => err?.code === 'CONFLICTING_TRIAL_ORDER_METADATA'
    );
  }

  // Paid order with non-zero amount disguised as a trial MUST fail closed
  assert.throws(
    () =>
      signOrderVerificationMetadata({
        entityType: 'order',
        order: { ...baseOrder, amount: 150 },
        extra: {
          order_doc_id: baseOrder.id,
          order_id: baseOrder.order_id,
          customer_id: baseOrder.customer_id,
          is_trial: true,
          trial_verified_by_server: true,
          paymentMethod: 'Free Trial',
          duration: '1 Day',
          price: 150,
          original_price: 150,
          final_price: 150,
        },
      }),
    (err: any) => err?.code === 'CONFLICTING_TRIAL_ORDER_METADATA'
  );

  // 5. Genuine signed trial signature CANNOT be copied to another order_doc_id, order_id, or customer_id
  const validTrialExtra = signOrderVerificationMetadata({
    entityType: 'order',
    order: baseOrder,
    extra: {
      order_doc_id: baseOrder.id,
      order_id: baseOrder.order_id,
      customer_id: baseOrder.customer_id,
      email: baseOrder.email,
      package_name: baseOrder.package_name,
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
    },
  });

  // Valid trial resolves 1 GB
  const verifiedTrialRes = resolveAuthoritativeOrderProvisioningQuota({
    order: baseOrder,
    packageName: baseOrder.package_name,
    durationMonths: 1,
    isTrialOrder: true,
    extra: validTrialExtra,
  });
  assert.equal(verifiedTrialRes.monthlyQuotaGb, 1);
  assert.equal(verifiedTrialRes.totalBytes, 1 * BYTES_PER_GB);

  // Copied to another order row UUID -> CONFLICTING_ORDER_DOC_ID
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: { ...baseOrder, id: '99999999-2222-4333-8444-555555555555' },
        packageName: baseOrder.package_name,
        durationMonths: 1,
        isTrialOrder: true,
        extra: validTrialExtra,
      }),
    (err: any) => err?.code === 'CONFLICTING_ORDER_DOC_ID'
  );

  // Copied to another customer_id -> CONFLICTING_CUSTOMER_ID
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: { ...baseOrder, customer_id: 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
        packageName: baseOrder.package_name,
        durationMonths: 1,
        isTrialOrder: true,
        extra: validTrialExtra,
      }),
    (err: any) => err?.code === 'CONFLICTING_CUSTOMER_ID'
  );

  // Copied to another TRIAL- order_id -> CONFLICTING_ORDER_ID
  assert.throws(
    () =>
      resolveAuthoritativeOrderProvisioningQuota({
        order: { ...baseOrder, order_id: 'TRIAL-111222' },
        packageName: baseOrder.package_name,
        durationMonths: 1,
        isTrialOrder: true,
        extra: validTrialExtra,
      }),
    (err: any) => err?.code === 'CONFLICTING_ORDER_ID'
  );

  // 6. provisionOrderClient rejects forged/unsigned trial before any template lookup or 3X-UI call
  let templateLookupCount = 0;
  let xuiCallCount = 0;
  const mockDbForForgedTrial: any = {
    from(table: string) {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        or() {
          return this;
        },
        async maybeSingle() {
          if (table === 'orders') {
            return {
              data: {
                ...baseOrder,
                payment_method: JSON.stringify({
                  is_trial: true,
                  paymentMethod: 'Free Trial',
                  duration: '1 Day',
                }),
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      };
    },
    async rpc() {
      return {
        data: { acquired: true, lock_owner_id: 'lock-forged-1' },
        error: null,
      };
    },
  };

  await assert.rejects(
    () =>
      provisionOrderClient(baseOrder.id, undefined, {
        dbClient: mockDbForForgedTrial,
        findProvisioningTemplateFn: async () => {
          templateLookupCount++;
          return null;
        },
        getInboundsFn: async () => {
          xuiCallCount++;
          return [];
        },
      }),
    (err: any) => err?.code === 'UNVERIFIED_TRIAL_ORDER_SIGNATURE' && err?.statusCode === 403
  );
  assert.equal(templateLookupCount, 0);
  assert.equal(xuiCallCount, 0);

  // 7. createOrder and createOrderNotification reject trial flags, 'Free Trial' paymentMethod, '1 Day' duration, and 'TRIAL-' IDs
  const makeMockRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      headersSent: false,
      status(code: number) {
        out.statusCode = code;
        return res;
      },
      json(payload: any) {
        out.body = payload;
        return res;
      },
    };
    return { res, out };
  };

  for (const badBody of [
    { plan: 'HUTCH ZOOM', slipUrl: 'orders/u1/slip.png', is_trial: true },
    { plan: 'HUTCH ZOOM', slipUrl: 'orders/u1/slip.png', metadata: { isTrial: true } },
    { plan: 'HUTCH ZOOM', slipUrl: 'orders/u1/slip.png', paymentMethod: 'Free Trial' },
    { plan: 'HUTCH ZOOM', slipUrl: 'orders/u1/slip.png', duration: '1 Day' },
    { plan: 'HUTCH ZOOM', slipUrl: 'orders/u1/slip.png', clientOrderId: 'TRIAL-123456' },
    { plan: 'Free Trial', slipUrl: 'orders/u1/slip.png', duration: '1 Month' },
  ]) {
    const { res, out } = makeMockRes();
    await createOrder(
      {
        user: { uid: baseOrder.customer_id, email: baseOrder.email, role: 'customer' },
        body: badBody,
      } as any,
      res
    );
    assert.equal(out.statusCode, 400);
    assert.equal(out.body?.code, 'INVALID_PAID_ORDER_TRIAL_METADATA');
  }

  // createOrderNotification also rejects any existing order or request body with trial indicators
  const origAdminFrom = (supabaseAdmin as any).from;
  try {
    (supabaseAdmin as any).from = () => ({
      select() {
        return this;
      },
      eq() {
        return this;
      },
      async maybeSingle() {
        return {
          data: {
            ...baseOrder,
            payment_method: JSON.stringify({ is_trial: true, paymentMethod: 'Free Trial' }),
          },
          error: null,
        };
      },
    });

    const { res, out } = makeMockRes();
    await createOrderNotification(
      {
        user: { uid: baseOrder.customer_id, email: baseOrder.email, role: 'customer' },
        body: { orderDocId: baseOrder.id, plan: 'HUTCH ZOOM' },
      } as any,
      res
    );
    assert.equal(out.statusCode, 400);
    assert.equal(out.body?.code, 'INVALID_PAID_ORDER_TRIAL_METADATA');
  } finally {
    (supabaseAdmin as any).from = origAdminFrom;
  }
});

test('Rev4 Trial Lifecycle: eligible creation, 2-trial exhaustion, duplicate/concurrent requests, retry safety without consuming extra slots, failure recovery, and historical compatibility', async () => {
  const origFrom = (supabase as any).from;
  const origAdminFrom = (supabaseAdmin as any).from;
  const origRpc = (supabase as any).rpc;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origResend = process.env.RESEND_API_KEY;
  process.env.TELEGRAM_BOT_TOKEN = '';
  process.env.RESEND_API_KEY = '';

  const customerUid = '12345678-1234-4123-8123-1234567890ab';
  const customerEmail = 'trialcustomer@example.com';

  const templates = [
    { id: 'tpl-hutch', package_name: 'HUTCH ZOOM', inbound_id: 1 },
    { id: 'tpl-dialog', package_name: 'DIALOG ROUTERS', inbound_id: 2 },
    { id: 'tpl-slt', package_name: 'SLT FIBER ZOOM', inbound_id: 3 },
  ];

  const ordersStore: any[] = [];
  let claimFreeTrialRpcCalls = 0;
  let provisionOrderClientCalls = 0;
  let shouldFailProvisioning = false;
  let lastProvisionedOrderRow: any = null;

  const makeMockTableHandler = (table: string) => {
    const filters: Array<{ col: string; val: any; op: string }> = [];
    let pendingUpdate: Record<string, any> | null = null;
    let isCountHead = false;

    const matchRow = (r: any) =>
      filters.every((f) => {
        if (f.op === 'eq') return String(r[f.col] ?? '') === String(f.val ?? '');
        if (f.op === 'ilike') return String(r[f.col] ?? '').toLowerCase() === String(f.val ?? '').toLowerCase();
        if (f.op === 'in') return Array.isArray(f.val) && f.val.includes(r[f.col]);
        return true;
      });

    const builder: any = {
      select(_cols?: string, opts?: any) {
        if (opts?.head && opts?.count === 'exact') {
          isCountHead = true;
        }
        return builder;
      },
      update(patch: Record<string, any>) {
        pendingUpdate = patch;
        return builder;
      },
      eq(col: string, val: any) {
        filters.push({ col, val, op: 'eq' });
        return builder;
      },
      ilike(col: string, val: any) {
        filters.push({ col, val, op: 'ilike' });
        return builder;
      },
      in(col: string, val: any[]) {
        filters.push({ col, val, op: 'in' });
        return builder;
      },
      async maybeSingle() {
        if (table === 'orders') {
          const matched = ordersStore.filter(matchRow);
          if (pendingUpdate) {
            if (matched.length === 0) return { data: null, error: null };
            Object.assign(matched[0], pendingUpdate);
            return { data: { ...matched[0] }, error: null };
          }
          return { data: matched[0] ? { ...matched[0] } : null, error: null };
        }
        return { data: null, error: null };
      },
      then(resolve: any) {
        if (table === 'provision_templates') {
          return Promise.resolve({ data: templates, error: null }).then(resolve);
        }
        if (table === 'orders') {
          const matched = ordersStore.filter(matchRow);
          if (pendingUpdate) {
            for (const row of matched) {
              Object.assign(row, pendingUpdate);
            }
            return Promise.resolve({ data: matched, error: null }).then(resolve);
          }
          if (isCountHead) {
            return Promise.resolve({ data: null, count: matched.length, error: null }).then(resolve);
          }
          return Promise.resolve({ data: matched.map((r) => ({ ...r })), error: null }).then(resolve);
        }
        return Promise.resolve({ data: [], error: null }).then(resolve);
      },
    };
    return builder;
  };

  const makeMockRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) {
        out.statusCode = code;
        return res;
      },
      json(payload: any) {
        out.body = payload;
        return res;
      },
    };
    return { res, out };
  };

  try {
    (supabase as any).from = makeMockTableHandler;
    (supabaseAdmin as any).from = makeMockTableHandler;

    // Mock PostgreSQL claim_free_trial RPC matching supabase_migration_trial_rpc.sql logic
    (supabase as any).rpc = async (fnName: string, args: any) => {
      assert.equal(fnName, 'claim_free_trial');
      claimFreeTrialRpcCalls++;
      const activeTrials = ordersStore.filter((o) => {
        if (o.customer_id !== args.p_customer_id) return false;
        if (o.trial_quota_reset === true) return false;
        const st = String(o.status || '').toLowerCase();
        return st === 'completed' || st === 'active' || st === 'provisioning' || st === 'pending';
      });
      if (activeTrials.length >= 2) {
        return {
          data: {
            success: false,
            error: 'You have used all 2 free trials available for your account.',
          },
          error: null,
        };
      }
      const insertedId = `00000000-0000-4000-8000-${String(100000000000 + ordersStore.length + 1)}`;
      ordersStore.push({
        id: insertedId,
        order_id: args.p_order_id,
        customer_id: args.p_customer_id,
        email: args.p_email,
        package_name: args.p_package_name,
        amount: 0,
        payment_method: JSON.stringify(args.p_payment_method),
        payment_status: 'Pending',
        status: 'pending',
        trial_quota_reset: false,
        created_at: new Date().toISOString(),
      });
      return {
        data: {
          success: true,
          order_id: args.p_order_id,
          inserted_id: insertedId,
        },
        error: null,
      };
    };

    // Mock provisionOrderClient that enforces verifyAuthoritativeTrialOrder just like the real service
    __setVpnControllerXuiOverridesForTests({
      provisionOrderClient: (async (orderId: string) => {
        provisionOrderClientCalls++;
        const row = ordersStore.find((o) => o.order_id === orderId || o.id === orderId);
        assert.ok(row, `Trial order ${orderId} must exist in ordersStore`);
        const extra = JSON.parse(row.payment_method);
        // MUST pass cryptographic trial verification!
        verifyAuthoritativeTrialOrder({
          entityType: 'order',
          order: row,
          extra,
        });
        const quota = resolveAuthoritativeOrderProvisioningQuota({
          order: row,
          packageName: row.package_name,
          durationMonths: 1,
          isTrialOrder: true,
          extra,
        });
        assert.equal(quota.monthlyQuotaGb, 1);
        assert.equal(quota.totalBytes, 1 * BYTES_PER_GB);

        if (shouldFailProvisioning) {
          return {
            success: false,
            error: 'Simulated confirmed pre-write failure',
            beforeExternalWrite: true,
            xuiUncertain: false,
            markLockUncertain: false,
          };
        }

        row.status = 'completed';
        row.payment_status = 'Paid';
        row.vless_url = `vless://trial-${row.order_id}@vpn.firevpns.test:443`;
        row.client_uuid = `uuid-${row.order_id}`;
        lastProvisionedOrderRow = { ...row };
        return {
          success: true,
          vlessUrl: row.vless_url,
          uuid: row.client_uuid,
        };
      }) as any,
    });

    // A) Pre-seed a historical quota-reset trial (from before global reset) AND a forged unsigned pending trial row
    ordersStore.push({
      id: '00000000-0000-4000-8000-000000000099',
      order_id: 'TRIAL-900099',
      customer_id: customerUid,
      email: customerEmail,
      package_name: 'HUTCH ZOOM',
      amount: 0,
      status: 'completed',
      payment_status: 'Paid',
      vless_url: 'vless://historical-reset@vpn.firevpns.test:443',
      trial_quota_reset: true,
      payment_method: JSON.stringify({ is_trial: true, paymentMethod: 'Free Trial', duration: '1 Day' }),
      created_at: '2026-06-01T00:00:00.000Z',
    });

    ordersStore.push({
      id: '00000000-0000-4000-8000-000000000098',
      order_id: 'TRIAL-900098',
      customer_id: customerUid,
      email: customerEmail,
      package_name: 'HUTCH ZOOM',
      amount: 0,
      status: 'pending',
      payment_status: 'Pending',
      trial_quota_reset: false,
      // UNSIGNED forged direct DB insert!
      payment_method: JSON.stringify({ is_trial: true, paymentMethod: 'Free Trial', duration: '1 Day' }),
      created_at: new Date().toISOString(),
    });

    // B) First trial attempt fails during 3X-UI provisioning -> must cancel forged row AND cancel failed row so eligibility slot is NOT leaked
    shouldFailProvisioning = true;
    const { res: failRes, out: failOut } = makeMockRes();
    await claimTrial(
      {
        user: { uid: customerUid, email: customerEmail },
        body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' },
      } as any,
      failRes
    );
    assert.equal(failOut.statusCode, 400);
    // Forged unsigned row was automatically cancelled
    assert.equal(ordersStore[1].status, 'cancelled');
    assert.equal(ordersStore[1].reject_reason, 'Unverified trial order');
    // Failed provisioning row was also marked cancelled so it doesn't consume a trial slot
    assert.equal(ordersStore[2].status, 'cancelled');
    assert.equal(claimFreeTrialRpcCalls, 1);

    // C) Customer retries Trial #1 (HUTCH ZOOM) after failure -> succeeds and consumes only 1 of 2 trial slots
    shouldFailProvisioning = false;
    const { res: trial1Res, out: trial1Out } = makeMockRes();
    await claimTrial(
      {
        user: { uid: customerUid, email: customerEmail },
        body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' },
      } as any,
      trial1Res
    );
    assert.equal(trial1Out.statusCode, 200);
    assert.equal(trial1Out.body?.success, true);
    assert.ok(trial1Out.body?.vlessUrl?.startsWith('vless://trial-TRIAL-'));
    assert.ok(lastProvisionedOrderRow);
    const signedMeta1 = JSON.parse(lastProvisionedOrderRow.payment_method);
    assert.equal(signedMeta1.trial_verified_by_server, true);
    assert.equal(signedMeta1.server_sig_v, 2);
    assert.ok(signedMeta1.server_verification_sig);

    // D) Duplicate claim for the SAME completed package (HUTCH ZOOM) is rejected BEFORE calling claim_free_trial (does not burn 2nd slot!)
    const rpcCallsBeforeDup = claimFreeTrialRpcCalls;
    const { res: dupRes, out: dupOut } = makeMockRes();
    await claimTrial(
      {
        user: { uid: customerUid, email: customerEmail },
        body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' },
      } as any,
      dupRes
    );
    assert.equal(dupOut.statusCode, 400);
    assert.match(dupOut.body?.error || '', /already claimed a free trial for this package/i);
    assert.equal(claimFreeTrialRpcCalls, rpcCallsBeforeDup);

    // E) Simulate an in-flight server-signed trial order for Trial #2 (DIALOG ROUTERS) and retry -> reuses existing signed trial order without calling claim_free_trial again!
    const inFlightDocId = '00000000-0000-4000-8000-000000000555';
    const inFlightOrderId = 'TRIAL-555555';
    const inFlightRow = {
      id: inFlightDocId,
      order_id: inFlightOrderId,
      customer_id: customerUid,
      email: customerEmail,
      package_name: 'DIALOG ROUTERS',
      amount: 0,
      status: 'pending',
      payment_status: 'Pending',
      trial_quota_reset: false,
      created_at: new Date().toISOString(),
      payment_method: '',
    };
    inFlightRow.payment_method = JSON.stringify(
      signOrderVerificationMetadata({
        entityType: 'order',
        order: inFlightRow,
        extra: {
          order_doc_id: inFlightDocId,
          order_id: inFlightOrderId,
          customer_id: customerUid,
          email: customerEmail,
          package_name: 'DIALOG ROUTERS',
          templateId: 'tpl-dialog',
          template_id: 'tpl-dialog',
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
        },
      })
    );
    ordersStore.push(inFlightRow);

    const rpcCallsBeforeRetry = claimFreeTrialRpcCalls;
    const { res: trial2Res, out: trial2Out } = makeMockRes();
    await claimTrial(
      {
        user: { uid: customerUid, email: customerEmail },
        body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' },
      } as any,
      trial2Res
    );
    assert.equal(trial2Out.statusCode, 200);
    assert.equal(trial2Out.body?.success, true);
    assert.equal(trial2Out.body?.orderId, inFlightOrderId);
    // Did NOT call claim_free_trial again!
    assert.equal(claimFreeTrialRpcCalls, rpcCallsBeforeRetry);

    // F) Customer has now used both free trials (HUTCH ZOOM and DIALOG ROUTERS). Attempting a 3rd trial (SLT FIBER ZOOM) MUST be rejected!
    const { res: trial3Res, out: trial3Out } = makeMockRes();
    await claimTrial(
      {
        user: { uid: customerUid, email: customerEmail },
        body: { packageName: 'SLT FIBER ZOOM', templateId: 'tpl-slt' },
      } as any,
      trial3Res
    );
    assert.equal(trial3Out.statusCode, 400);
    assert.match(trial3Out.body?.error || '', /used all 2 free trials/i);

    // G) Historical & active trial records are preserved in getClaimedTrials
    const { res: claimedRes, out: claimedOut } = makeMockRes();
    await getClaimedTrials(
      {
        user: { uid: customerUid, email: customerEmail },
      } as any,
      claimedRes
    );
    assert.equal(claimedOut.statusCode, 200);
    assert.equal(claimedOut.body?.success, true);
    assert.ok(claimedOut.body?.approvedPackages.includes('hutch zoom'));
    assert.ok(claimedOut.body?.approvedPackages.includes('dialog routers'));
  } finally {
    (supabase as any).from = origFrom;
    (supabaseAdmin as any).from = origAdminFrom;
    (supabase as any).rpc = origRpc;
    __setVpnControllerXuiOverridesForTests(null);
    process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    process.env.RESEND_API_KEY = origResend;
  }
});

test('Rev4 All 5 Package Tiers & All 4 Durations + Historical Pending Order FV-525418 Compatibility', () => {
  // 1. Verify all 5 package tiers across 1, 3, 6, 12 Months
  const expectedTiers = [
    { planId: 'sim_50', category: 'SIM', dataLimit: '50GB', monthlyPrice: 150, monthlyGb: 50, quotaMode: 'finite' },
    { planId: 'sim_100', category: 'SIM', dataLimit: '100GB', monthlyPrice: 250, monthlyGb: 100, quotaMode: 'finite' },
    { planId: 'sim_200', category: 'SIM', dataLimit: '200GB', monthlyPrice: 300, monthlyGb: 200, quotaMode: 'finite' },
    { planId: 'sim_unlimited', category: 'SIM', dataLimit: 'Unlimited', monthlyPrice: 400, monthlyGb: null, quotaMode: 'unlimited' },
    { planId: 'router_unlimited', category: 'ROUTER', dataLimit: 'Unlimited', monthlyPrice: 600, monthlyGb: null, quotaMode: 'unlimited' },
  ] as const;

  for (const tier of expectedTiers) {
    for (const months of SUPPORTED_ORDER_DURATIONS) {
      const resolved = resolveAuthoritativeTierFromParams(DEFAULT_PLAN_PRICING, {
        tierId: tier.planId,
        category: tier.category,
        dataLimit: tier.dataLimit,
        matchedPackage: tier.category === 'ROUTER' ? routerSamplePkg : simSamplePkg,
        strictValidation: true,
      });
      assert.equal(resolved.tierId, tier.planId);
      assert.equal(resolved.quotaMode, tier.quotaMode);
      assert.equal(resolved.monthlyQuotaGb, tier.monthlyGb);

      const basePrice = getBaseOriginalPriceWithConfig(DEFAULT_PLAN_PRICING, {
        packageId: tier.category === 'ROUTER' ? routerSamplePkg.id : simSamplePkg.id,
        tierId: tier.planId,
        category: tier.category,
        dataLimit: tier.dataLimit,
        durationMonths: months,
      });
      assert.equal(basePrice.baseMonthly, tier.monthlyPrice);
      assert.equal(basePrice.originalPrice, tier.monthlyPrice * months);
    }
  }

  // 2. Verify historical pending order FV-525418 (Rs. 1,800, 3 Months SLT FIBER ZOOM) remains compatible without modification
  const historicalFv525418Row = {
    id: 'd170f642-ea07-4f5b-8704-522e25f37353',
    order_id: 'FV-525418',
    status: 'pending',
    payment_status: 'Verified',
    provisioning_status: null,
    amount: 1800,
    package_name: 'SLT FIBER ZOOM',
  };
  const historicalFv525418Extra = {
    paymentMethod: 'Bank Transfer',
    configurationName: 'SLT FIBER ZOOM',
    plan: 'SLT FIBER ZOOM',
    packageName: 'SLT FIBER ZOOM',
    packageType: 'Router Unlimited',
    server: 'Singapore',
    duration: '3 Months',
    category: 'Router',
    package: 'SLT FIBER ZOOM',
    type: 'Unlimited',
    price: 1800,
  };
  const fvQuota = resolveAuthoritativeOrderProvisioningQuota({
    order: historicalFv525418Row,
    packageName: historicalFv525418Row.package_name,
    durationMonths: 3,
    isTrialOrder: false,
    extra: historicalFv525418Extra,
    requireSignatureForVerified: true,
  });
  assert.equal(fvQuota.quotaMode, 'unlimited');
  assert.equal(fvQuota.monthlyQuotaGb, null);
  assert.equal(fvQuota.totalBytes, 0);
  assert.equal(fvQuota.planId, 'router_unlimited');
});

test('Rev5 Free Trial Uncertain External Writes, Non-Expiry Across 15m/30m/60m, Missing vless_url/getClientByEmail Safety, and Authoritative Reconciliation (New & Extended Clients)', async () => {
  const customerUid = '00000000-0000-4000-8000-000000000501';
  const customerEmail = 'rev5-trial-safety@example.com';

  const templates = [
    { id: 'tpl-hutch', name: 'HUTCH ZOOM', package_name: 'HUTCH ZOOM', inbound_id: 1, server: 'Singapore', address: 'vpn.firevpns.test', sni: 'zoom.us' },
    { id: 'tpl-dialog', name: 'DIALOG ROUTERS', package_name: 'DIALOG ROUTERS', inbound_id: 1, server: 'Singapore', address: 'vpn.firevpns.test', sni: 'zoom.us' },
    { id: 'tpl-slt', name: 'SLT FIBER ZOOM', package_name: 'SLT FIBER ZOOM', inbound_id: 1, server: 'Singapore', address: 'vpn.firevpns.test', sni: 'zoom.us' },
  ];

  interface StateDb {
    orders: any[];
    vpn_entitlement_grants: any[];
    vpn_accounts: any[];
    vpn_configs: any[];
    provisioning_operations: any[];
    profiles: any[];
    liveInboundClients: any[];
  }

  const state: StateDb = {
    orders: [],
    vpn_entitlement_grants: [],
    vpn_accounts: [],
    vpn_configs: [],
    provisioning_operations: [],
    profiles: [{ id: customerUid, email: customerEmail, full_name: 'Rev5 Tester' }],
    liveInboundClients: [],
  };

  let clockOffsetMs = 0;
  const nowIso = () => new Date(Date.now() + clockOffsetMs).toISOString();

  // Stateful PostgreSQL-equivalent lock RPC & Supabase table simulator
  const makeMockDbClient = () => ({
    from(table: string) {
      const filters: Array<{ col: string; val: any; op: 'eq' | 'ilike' | 'in' | 'is' }> = [];
      let pendingInsert: any = null;
      let pendingUpsert: any = null;
      let pendingUpdate: Record<string, any> | null = null;
      let pendingDelete = false;
      let isCountHead = false;

      const getRows = (): any[] => {
        if (table === 'orders') return state.orders;
        if (table === 'vpn_entitlement_grants') return state.vpn_entitlement_grants;
        if (table === 'vpn_accounts') return state.vpn_accounts;
        if (table === 'vpn_configs') return state.vpn_configs;
        if (table === 'provisioning_operations') return state.provisioning_operations;
        if (table === 'profiles') return state.profiles;
        if (table === 'provision_templates') return templates;
        return [];
      };

      const matchRow = (row: any) =>
        filters.every((f) => {
          const actual = row[f.col];
          if (f.op === 'eq') return String(actual ?? '') === String(f.val ?? '');
          if (f.op === 'ilike') return String(actual ?? '').toLowerCase() === String(f.val ?? '').toLowerCase();
          if (f.op === 'in') return (f.val as any[]).map(String).includes(String(actual ?? ''));
          if (f.op === 'is') return actual === f.val || (f.val === null && (actual === null || actual === undefined));
          return true;
        });

      const applyMutation = () => {
        const rows = getRows();
        if (pendingInsert) {
          const rec = { id: pendingInsert.id || crypto.randomUUID(), ...pendingInsert };
          rows.push(rec);
          return { data: [{ ...rec }], error: null };
        }
        if (pendingUpsert) {
          const idx = rows.findIndex((r) => (pendingUpsert.id && r.id === pendingUpsert.id) || (pendingUpsert.order_id && r.order_id === pendingUpsert.order_id));
          if (idx >= 0) {
            Object.assign(rows[idx], pendingUpsert);
            return { data: [{ ...rows[idx] }], error: null };
          }
          const rec = { id: pendingUpsert.id || crypto.randomUUID(), ...pendingUpsert };
          rows.push(rec);
          return { data: [{ ...rec }], error: null };
        }
        const matched = rows.filter(matchRow);
        if (pendingDelete) {
          for (const m of matched) {
            const i = rows.indexOf(m);
            if (i >= 0) rows.splice(i, 1);
          }
          return { data: matched, error: null };
        }
        if (pendingUpdate) {
          for (const m of matched) {
            Object.assign(m, pendingUpdate);
          }
          return { data: matched.map((r) => ({ ...r })), error: null };
        }
        return { data: matched.map((r) => ({ ...r })), error: null };
      };

      const builder: any = {
        select(_cols?: string, opts?: { count?: string; head?: boolean }) {
          if (opts?.head && opts?.count) isCountHead = true;
          return builder;
        },
        insert(row: any) {
          pendingInsert = row;
          return builder;
        },
        upsert(row: any) {
          pendingUpsert = row;
          return builder;
        },
        update(patch: Record<string, any>) {
          pendingUpdate = patch;
          return builder;
        },
        delete() {
          pendingDelete = true;
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ col, val, op: 'eq' });
          return builder;
        },
        ilike(col: string, val: any) {
          filters.push({ col, val, op: 'ilike' });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ col, val, op: 'in' });
          return builder;
        },
        is(col: string, val: any) {
          filters.push({ col, val, op: 'is' });
          return builder;
        },
        order() { return builder; },
        limit() { return builder; },
        async maybeSingle() {
          const res = applyMutation();
          return { data: res.data[0] || null, error: null };
        },
        then(resolve: any) {
          const res = applyMutation();
          if (isCountHead) {
            return Promise.resolve({ data: null, count: res.data.length, error: null }).then(resolve);
          }
          return Promise.resolve(res).then(resolve);
        },
      };
      return builder;
    },
    async rpc(fnName: string, args: any) {
      if (fnName === 'claim_free_trial') {
        const hasUncertain = state.orders.some(
          (o) =>
            o.customer_id === args.p_customer_id &&
            o.trial_quota_reset !== true &&
            !['completed', 'active', 'cancelled', 'canceled', 'rejected'].includes(String(o.status || '').toLowerCase()) &&
            String(o.provisioning_status || '').toLowerCase() === 'uncertain'
        );
        if (hasUncertain) {
          return { data: { success: false, code: 'UNRESOLVED_TRIAL_RESERVATION', error: 'Unresolved trial reservation.' }, error: null };
        }
        const activeCount = state.orders.filter((o) => {
          if (o.customer_id !== args.p_customer_id || o.trial_quota_reset === true) return false;
          const st = String(o.status || '').toLowerCase();
          return st === 'completed' || st === 'active' || st === 'provisioning' || st === 'pending';
        }).length;
        if (activeCount >= 2) {
          return { data: { success: false, code: 'TRIAL_LIMIT_REACHED', error: 'You have used all 2 free trials available for your account.' }, error: null };
        }
        const insertedId = crypto.randomUUID();
        state.orders.push({
          id: insertedId,
          order_id: args.p_order_id,
          customer_id: args.p_customer_id,
          email: args.p_email,
          package_name: args.p_package_name,
          amount: 0,
          payment_method: JSON.stringify(args.p_payment_method),
          payment_status: 'Pending',
          provisioning_status: 'pending',
          status: 'pending',
          trial_quota_reset: false,
          created_at: nowIso(),
        });
        return { data: { success: true, order_id: args.p_order_id, inserted_id: insertedId }, error: null };
      }
      if (fnName === 'acquire_provisioning_lock') {
        const key = args.p_operation_key;
        const existing = state.provisioning_operations.find((op) => op.operation_key === key);
        const now = Date.now() + clockOffsetMs;
        if (!existing) {
          state.provisioning_operations.push({
            operation_key: key,
            operation_type: args.p_operation_type,
            target_id: args.p_target_id,
            client_uuid: args.p_client_uuid,
            lock_owner_id: args.p_lock_owner_id,
            status: 'in_progress',
            lease_expires_at: new Date(now + (args.p_lease_seconds || 120) * 1000).toISOString(),
            uncertain_at: null,
          });
          return { data: [{ acquired: true, stale_recovery: false, previous_status: null, holder_owner_id: args.p_lock_owner_id }], error: null };
        }
        if (existing.status === 'in_progress') {
          return { data: [{ acquired: false, stale_recovery: false, previous_status: 'in_progress', holder_owner_id: existing.lock_owner_id }], error: null };
        }
        if (existing.status === 'uncertain') {
          const uncAt = existing.uncertain_at ? new Date(existing.uncertain_at).getTime() : 0;
          const graceMs = (args.p_stale_grace_seconds || 35) * 1000;
          if (!args.p_allow_uncertain_recovery || uncAt + graceMs > now) {
            return { data: [{ acquired: false, stale_recovery: false, previous_status: 'uncertain', holder_owner_id: existing.lock_owner_id }], error: null };
          }
        }
        const prevStatus = existing.status;
        existing.status = 'in_progress';
        existing.lock_owner_id = args.p_lock_owner_id;
        existing.lease_expires_at = new Date(now + (args.p_lease_seconds || 120) * 1000).toISOString();
        existing.uncertain_at = null;
        return { data: [{ acquired: true, stale_recovery: prevStatus === 'uncertain', previous_status: prevStatus, holder_owner_id: args.p_lock_owner_id }], error: null };
      }
      if (fnName === 'renew_provisioning_lock') {
        const existing = state.provisioning_operations.find((op) => op.operation_key === args.p_operation_key);
        if (!existing || existing.lock_owner_id !== args.p_lock_owner_id || existing.status !== 'in_progress') {
          return { data: false, error: null };
        }
        existing.lease_expires_at = new Date(Date.now() + clockOffsetMs + (args.p_lease_seconds || 120) * 1000).toISOString();
        return { data: true, error: null };
      }
      if (fnName === 'release_provisioning_lock') {
        const existing = state.provisioning_operations.find((op) => op.operation_key === args.p_operation_key);
        if (!existing || existing.lock_owner_id !== args.p_lock_owner_id || existing.status !== 'in_progress') {
          return { data: false, error: null };
        }
        existing.status = args.p_status;
        if (args.p_client_uuid) existing.client_uuid = args.p_client_uuid;
        existing.error_message = args.p_error_message || null;
        existing.uncertain_at = args.p_status === 'uncertain' ? new Date(Date.now() + clockOffsetMs).toISOString() : null;
        return { data: true, error: null };
      }
      return { data: null, error: null };
    },
  });

  const makeInboundObj = () => ({
    id: 1,
    port: 443,
    protocol: 'vless',
    streamSettings: JSON.stringify({ network: 'tcp', security: 'reality', realitySettings: { settings: { publicKey: 'pub123' }, serverNames: ['zoom.us'] } }),
    settings: JSON.stringify({ clients: state.liveInboundClients }),
  });

  let panelMode: 'pre_write_template_missing' | 'post_persist_timeout' | 'incomplete_panel' | 'post_drop_before_panel' | 'healthy' = 'healthy';
  let postWriteCount = 0;

  const mockRequestApi = async (endpoint: string, method: string, data?: any): Promise<any> => {
    if (panelMode === 'incomplete_panel' && method === 'GET') {
      return { success: true, obj: { id: 1, port: 443, protocol: 'vless', settings: 'NOT_VALID_JSON' } };
    }
    if (endpoint.startsWith('/panel/api/inbounds/get/1') && method === 'GET') {
      return { success: true, obj: makeInboundObj() };
    }
    if (endpoint === '/panel/api/inbounds/list' && method === 'GET') {
      return { success: true, obj: [makeInboundObj()] };
    }
    if (endpoint === '/panel/api/inbounds/update/1' && method === 'POST') {
      if (panelMode === 'post_drop_before_panel') {
        const err: any = new Error('Simulated 503 network timeout before panel commit');
        err.statusCode = 503;
        throw err;
      }
      postWriteCount++;
      const parsed = JSON.parse(data.settings);
      state.liveInboundClients = parsed.clients;
      if (panelMode === 'post_persist_timeout') {
        const err: any = new Error('Simulated gateway 504 timeout after panel committed write');
        err.statusCode = 504;
        throw err;
      }
      return { success: true };
    }
    throw new Error(`Unexpected mock endpoint: ${method} ${endpoint}`);
  };

  const mockFindTemplate = async ({ templateId, packageName }: any) => {
    if (panelMode === 'pre_write_template_missing') return null;
    return templates.find((t) => t.id === templateId || t.package_name === packageName) || null;
  };

  const mockGetInbounds = async () => (panelMode === 'incomplete_panel' ? [] : [makeInboundObj()]);
  // Deliberately return null from getClientByEmail to prove Requirement 4 (never treated as absence proof)
  const mockGetClientByEmailAlwaysNull = async () => null;

  const makeMockRes = () => {
    const out: { statusCode: number; body: any } = { statusCode: 200, body: null };
    const res: any = {
      status(code: number) { out.statusCode = code; return res; },
      json(payload: any) { out.body = payload; return res; },
    };
    return { res, out };
  };

  const origFrom = (supabase as any).from;
  const origAdminFrom = (supabaseAdmin as any).from;
  const origRpc = (supabase as any).rpc;
  const origAdminRpc = (supabaseAdmin as any).rpc;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origResend = process.env.RESEND_API_KEY;
  process.env.TELEGRAM_BOT_TOKEN = '';
  process.env.RESEND_API_KEY = '';

  const mockDb = makeMockDbClient();
  (supabase as any).from = mockDb.from;
  (supabaseAdmin as any).from = mockDb.from;
  (supabase as any).rpc = mockDb.rpc;
  (supabaseAdmin as any).rpc = mockDb.rpc;

  const wireRealXuiServices = () => {
    __setVpnControllerXuiOverridesForTests({
      provisionOrderClient: ((orderId: string) =>
        provisionOrderClient(orderId, undefined, {
          dbClient: mockDb,
          requestApiFn: mockRequestApi as any,
          getInboundsFn: mockGetInbounds as any,
          getClientByEmailFn: mockGetClientByEmailAlwaysNull as any,
          findProvisioningTemplateFn: mockFindTemplate as any,
        })) as any,
      reconcileTrialOrderProvisioning: ((orderId: string) =>
        reconcileTrialOrderProvisioning(orderId, {
          dbClient: mockDb,
          requestApiFn: mockRequestApi as any,
          findProvisioningTemplateFn: mockFindTemplate as any,
          staleGraceSeconds: 35,
        })) as any,
      getClientByEmail: mockGetClientByEmailAlwaysNull as any,
    });
  };
  wireRealXuiServices();

  try {
    // 1. Confirmed pre-write failure (template missing) -> deletes pre-grant, clears UUID, cancels order (400), frees slot
    panelMode = 'pre_write_template_missing';
    const r1 = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' } } as any,
      r1.res
    );
    assert.equal(r1.out.statusCode, 400);
    assert.equal(r1.out.body?.beforeExternalWrite, true);
    assert.equal(r1.out.body?.xuiUncertain, false);
    assert.equal(state.orders[0].status, 'cancelled');
    assert.equal(state.vpn_entitlement_grants.length, 0);

    // 2. Post-write 504 timeout AFTER 3X-UI committed client -> must return 503, preserve uncertain reservation + UUID + grant + lock
    panelMode = 'post_persist_timeout';
    const r2 = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' } } as any,
      r2.res
    );
    assert.equal(r2.out.statusCode, 503);
    assert.equal(r2.out.body?.xuiUncertain, true);
    assert.equal(r2.out.body?.markLockUncertain, true);
    assert.equal(r2.out.body?.beforeExternalWrite, false);
    assert.equal(r2.out.body?.code, 'RECONCILIATION_REQUIRED');
    const uncertainOrder = state.orders.find((o) => o.order_id === r2.out.body.orderId);
    assert.ok(uncertainOrder);
    assert.equal(uncertainOrder.status, 'provisioning');
    assert.equal(uncertainOrder.provisioning_status, 'uncertain');
    assert.ok(uncertainOrder.client_uuid);
    assert.ok(uncertainOrder.vless_url === undefined || uncertainOrder.vless_url === null);
    const uncertainGrant = state.vpn_entitlement_grants.find((g) => g.source_id === uncertainOrder.id);
    assert.equal(uncertainGrant?.status, 'uncertain');
    const uncertainLock = state.provisioning_operations.find((op) => op.operation_key === `order:${uncertainOrder.id}`);
    assert.equal(uncertainLock?.status, 'uncertain');

    // 3. Advance time 90 minutes (>15m, >30m, >60m) with incomplete panel response & getClientByEmail returning null:
    //    MUST NOT cancel reservation, MUST return 503/409, and MUST BLOCK another package trial claim!
    clockOffsetMs = 90 * 60 * 1000;
    panelMode = 'incomplete_panel';
    const r3a = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' } } as any,
      r3a.res
    );
    assert.ok([409, 503].includes(r3a.out.statusCode));
    assert.equal(r3a.out.body?.xuiUncertain, true);
    assert.equal(uncertainOrder.status, 'provisioning');
    assert.equal(uncertainOrder.provisioning_status, 'uncertain');

    // Simulated server restart (re-wire fresh controller overrides referencing persisted DB state) & panel recovers after grace window:
    // Retry HUTCH ZOOM -> reconciles exact live client UUID without duplicate 3X-UI POST and completes cleanly!
    clockOffsetMs += 60 * 1000;
    wireRealXuiServices();
    panelMode = 'healthy';
    const writesBeforeReconcile = postWriteCount;
    const r3b = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'HUTCH ZOOM', templateId: 'tpl-hutch' } } as any,
      r3b.res
    );
    assert.equal(r3b.out.statusCode, 200);
    assert.equal(r3b.out.body?.reconciled, true);
    assert.equal(r3b.out.body?.orderId, uncertainOrder.order_id);
    assert.equal(postWriteCount, writesBeforeReconcile);
    assert.equal(state.liveInboundClients.length, 1);
    assert.equal(state.liveInboundClients[0].totalGB, 1 * BYTES_PER_GB);
    assert.equal(uncertainOrder.status, 'completed');
    assert.equal(uncertainOrder.provisioning_status, 'completed');

    // 4. Trial #2 extends existing trial client U1:
    //    4a: POST drops BEFORE panel write (live panel still has Trial #1's unchanged expiry) -> uncertain, then reconciles to confirmed_absent without breaking Trial #1!
    panelMode = 'post_drop_before_panel';
    const r4a = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' } } as any,
      r4a.res
    );
    assert.equal(r4a.out.statusCode, 503);
    const failedExtOrder = state.orders.find((o) => o.order_id === r4a.out.body.orderId);
    assert.equal(failedExtOrder?.status, 'provisioning');
    assert.equal(failedExtOrder?.provisioning_status, 'uncertain');

    // Advance past 35s uncertain grace window and reconcile when panel still holds unchanged Trial #1 state
    clockOffsetMs += 60 * 1000;
    panelMode = 'healthy';
    const reconAbsent = await reconcileTrialOrderProvisioning(failedExtOrder.order_id, {
      dbClient: mockDb,
      requestApiFn: mockRequestApi as any,
      findProvisioningTemplateFn: mockFindTemplate as any,
      staleGraceSeconds: 35,
    });
    assert.equal(reconAbsent.outcome, 'confirmed_absent');
    assert.equal(failedExtOrder.status, 'cancelled');
    assert.equal(uncertainOrder.status, 'completed'); // Trial #1 remained completely intact!

    // 4b: Trial #2 retry now extends Trial #1 client cleanly with updated expiryTime, committing after post timeout reconciliation!
    panelMode = 'post_persist_timeout';
    const r4b = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' } } as any,
      r4b.res
    );
    assert.equal(r4b.out.statusCode, 503);
    const extUncertainOrder = state.orders.find((o) => o.order_id === r4b.out.body.orderId);
    assert.equal(extUncertainOrder?.provisioning_status, 'uncertain');

    // Inside safety grace window (<35s): must stay 409 uncertain, never cancel
    const r4cEarly = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' } } as any,
      r4cEarly.res
    );
    assert.equal(r4cEarly.out.statusCode, 409);
    assert.equal(r4cEarly.out.body?.xuiUncertain, true);

    // Advance past 35s grace window: reconciliation verifies Trial #2's new granted expiryTime != Trial #1's previous_expiry_ms
    clockOffsetMs += 60 * 1000;
    panelMode = 'healthy';
    const r4d = makeMockRes();
    await claimTrial(
      { user: { uid: customerUid, email: customerEmail }, body: { packageName: 'DIALOG ROUTERS', templateId: 'tpl-dialog' } } as any,
      r4d.res
    );
    assert.equal(r4d.out.statusCode, 200);
    assert.equal(r4d.out.body?.reconciled, true);
    assert.equal(r4d.out.body?.remainingTrials, 0);
    assert.equal(state.liveInboundClients.length, 1);

    // 5. Concurrent active lock returns 409 without cancelling active reservation
    const testActiveOrderId = 'TRIAL-LOCKED-1';
    const testActiveDocId = crypto.randomUUID();
    state.orders.push({
      id: testActiveDocId,
      order_id: testActiveOrderId,
      customer_id: customerUid,
      email: customerEmail,
      package_name: 'SLT FIBER ZOOM',
      amount: 0,
      status: 'provisioning',
      provisioning_status: 'pending',
      payment_status: 'Pending',
      trial_quota_reset: false,
      created_at: nowIso(),
    });
    state.provisioning_operations.push({
      operation_key: `order:${testActiveDocId}`,
      operation_type: 'auto_order',
      target_id: testActiveDocId,
      lock_owner_id: 'other-worker-1',
      status: 'in_progress',
      lease_expires_at: new Date(Date.now() + clockOffsetMs + 60_000).toISOString(),
    });
    const concurrentRecon = await reconcileTrialOrderProvisioning(testActiveOrderId, {
      dbClient: mockDb,
      requestApiFn: mockRequestApi as any,
      findProvisioningTemplateFn: mockFindTemplate as any,
    });
    assert.equal(concurrentRecon.outcome, 'uncertain');
    assert.equal(concurrentRecon.statusCode, 409);
    assert.equal(state.orders.find((o) => o.order_id === testActiveOrderId)?.status, 'provisioning');
  } finally {
    (supabase as any).from = origFrom;
    (supabaseAdmin as any).from = origAdminFrom;
    (supabase as any).rpc = origRpc;
    (supabaseAdmin as any).rpc = origAdminRpc;
    __setVpnControllerXuiOverridesForTests(null);
    process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    process.env.RESEND_API_KEY = origResend;
  }
});
