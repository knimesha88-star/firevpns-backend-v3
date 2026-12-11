import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { supabase, supabaseAdmin, getAuthenticatedSupabase } from '../../lib/supabase.js';
import {
  PlanPricingConfig,
  StorePackageDefinition,
  StorePackageTypeLabel,
  CanonicalTierId,
  CanonicalTierKey,
  DEFAULT_STORE_PACKAGES,
  getLivePlanPricing,
  getAllAvailablePackages,
  getBaseOriginalPriceWithConfig,
  getEffectivePackageTierQuotas,
  findCanonicalPackage,
  resolveCanonicalPackageId,
  getAllIdentifiersForPackage,
  normalizeDiscountPackageIds,
  normalizePlanPricingConfig,
  resolveAuthoritativeTierFromParams,
  convertMonthlyGbToSafeBytes,
  parseSupportedOrderDurationMonths,
  SupportedOrderDurationMonths,
} from './discountService.js';

export type SpecialOfferDurationMonths = 3 | 6;
export type SpecialOfferStatus = 'Active' | 'Hidden' | 'Scheduled' | 'Expired' | 'Disabled';

export interface SpecialOfferPackageBreakdown {
  package_id: string;
  package_name: string;
  category: 'SIM' | 'ROUTER';
  package_type: StorePackageTypeLabel;
  monthly_price: number;
  original_total_price: number;
  promotional_price: number;
  amount_saved: number;
  discount_percentage: number;
  provider_logo?: string;
  template_id?: string;
}

export interface SpecialOfferRecord {
  id: string;
  name: string;
  description: string;
  duration_months: SpecialOfferDurationMonths;
  duration_days: 90 | 180;
  duration_label: '3 Months' | '6 Months';
  package_ids: string[];
  promotional_price: number;
  is_enabled: boolean;
  is_visible: boolean;
  start_date: string | null;
  end_date: string | null;
  banner_text: string | null;
  badge_text: string | null;
  created_at: string;
  updated_at: string;
  status?: SpecialOfferStatus;
  package_breakdowns?: SpecialOfferPackageBreakdown[];
  eligible_packages?: SpecialOfferPackageBreakdown[];
}

export interface SpecialOfferInputPayload {
  name: string;
  description?: string;
  duration_months: number;
  package_ids: string[];
  promotional_price: number;
  is_enabled?: boolean;
  is_visible?: boolean;
  start_date?: string | null;
  end_date?: string | null;
  banner_text?: string | null;
  badge_text?: string | null;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const SPECIAL_OFFERS_FILE = path.join(DATA_DIR, 'special_offers.json');
const SETTINGS_SPECIAL_OFFERS_ID = 'special_offers_management';

function getDbClient(authToken?: string) {
  if (authToken) return getAuthenticatedSupabase(authToken);
  if (supabaseAdmin) return supabaseAdmin;
  return supabase;
}

export function normalizeSpecialOfferDuration(raw: any): SpecialOfferDurationMonths {
  const num = Number(raw);
  if (num === 6 || String(raw || '').toLowerCase().includes('6')) {
    return 6;
  }
  return 3;
}

export function normalizeSpecialOfferRow(row: any): SpecialOfferRecord {
  const durationMonths = normalizeSpecialOfferDuration(row.duration_months ?? row.duration);
  const pkgIds = normalizeDiscountPackageIds(row.package_ids, row.package_id).filter((id) => id !== '*');
  const promoPrice = Math.max(0, Math.round(Number(row.promotional_price ?? row.promo_price ?? 0)));

  return {
    id: String(row.id || crypto.randomUUID()),
    name: String(row.name || 'Special Offer').trim(),
    description: String(row.description || '').trim(),
    duration_months: durationMonths,
    duration_days: durationMonths === 6 ? 180 : 90,
    duration_label: durationMonths === 6 ? '6 Months' : '3 Months',
    package_ids: pkgIds,
    promotional_price: promoPrice,
    is_enabled: Boolean(row.is_enabled ?? row.is_active ?? true),
    is_visible: Boolean(row.is_visible ?? true),
    start_date: row.start_date ? String(row.start_date) : null,
    end_date: row.end_date ? String(row.end_date) : null,
    banner_text: row.banner_text ? String(row.banner_text).trim() : null,
    badge_text: row.badge_text ? String(row.badge_text).trim() : null,
    created_at: row.created_at ? String(row.created_at) : new Date().toISOString(),
    updated_at: row.updated_at ? String(row.updated_at) : new Date().toISOString(),
  };
}

export function computeSpecialOfferStatus(
  offer: SpecialOfferRecord,
  nowMs: number = Date.now()
): SpecialOfferStatus {
  if (!offer.is_enabled) {
    return 'Disabled';
  }
  if (offer.start_date) {
    const startMs = new Date(offer.start_date).getTime();
    if (!isNaN(startMs) && nowMs < startMs) {
      return 'Scheduled';
    }
  }
  if (offer.end_date) {
    const endMs = new Date(offer.end_date).getTime();
    if (!isNaN(endMs) && nowMs > endMs) {
      return 'Expired';
    }
  }
  if (!offer.is_visible) {
    return 'Hidden';
  }
  return 'Active';
}

export function isSpecialOfferActiveAndVisible(
  offer: SpecialOfferRecord,
  nowMs: number = Date.now()
): boolean {
  return computeSpecialOfferStatus(offer, nowMs) === 'Active';
}

export class RenewalPackageCategoryConflictError extends Error {
  readonly code = 'CONFLICTING_PACKAGE_CATEGORY_METADATA';
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'RenewalPackageCategoryConflictError';
  }
}

function normalizeExplicitVpnCategory(raw?: string | null): 'SIM' | 'ROUTER' | null {
  const norm = String(raw || '').trim().toUpperCase();
  if (norm === 'ROUTER') return 'ROUTER';
  if (norm === 'SIM') return 'SIM';
  return null;
}

function hasRouterAccountHint(text: string): boolean {
  const tokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some(
    (t) => t === 'router' || t === 'fiber' || t === 'fibre' || t === 'slt' || t.startsWith('slt')
  );
}

function hasFinite100GbHint(text: string): boolean {
  return /\b\d+\s*gb\b|sim_(?:50|100|200)|\bsim(?:50|100|200)\b/i.test(String(text || ''));
}

function isGenericTierCandidate(lowerCand: string): boolean {
  if (
    lowerCand === 'sim 50gb' ||
    lowerCand === 'sim_50' ||
    lowerCand === 'sim50' ||
    lowerCand === 'sim 100gb' ||
    lowerCand === 'sim_100' ||
    lowerCand === 'sim100' ||
    lowerCand === 'sim 200gb' ||
    lowerCand === 'sim_200' ||
    lowerCand === 'sim200' ||
    lowerCand === 'sim unlimited' ||
    lowerCand === 'sim_unlimited' ||
    lowerCand === 'simunlimited' ||
    lowerCand === 'router unlimited' ||
    lowerCand === 'router_unlimited' ||
    lowerCand === 'routerunlimited'
  ) {
    return true;
  }
  return /^sim\s+\d+\s*gb$/i.test(lowerCand);
}

function resolveSimTierFromText(
  text: string,
  normPlans: PlanPricingConfig,
  matchedPkg?: StorePackageDefinition | null
): 'sim_50' | 'sim_100' | 'sim_200' | 'sim_unlimited' | null {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean) return null;
  if (/\bsim[_\s-]?50(?:\b|gb)/i.test(clean)) return 'sim_50';
  if (/\bsim[_\s-]?200(?:\b|gb)/i.test(clean)) return 'sim_200';
  if (/\bsim[_\s-]?100(?:\b|gb)/i.test(clean)) return 'sim_100';

  const pkgQuotas = getEffectivePackageTierQuotas(
    normPlans,
    matchedPkg ? { packageId: matchedPkg.id, packageName: matchedPkg.name } : undefined
  );

  const gbMatch = /\b(\d{1,5})\s*gb\b/i.exec(clean);
  if (gbMatch) {
    const gb = Number(gbMatch[1]);
    if (gb === pkgQuotas.sim50Gb) return 'sim_50';
    if (gb === pkgQuotas.sim200Gb) return 'sim_200';
    if (gb === pkgQuotas.sim100Gb) return 'sim_100';
    if (!pkgQuotas.hasOverrides) {
      if (gb === 50) return 'sim_50';
      if (gb === 200) return 'sim_200';
      if (gb === 100) return 'sim_100';
    }
    return null;
  }

  if (clean.includes('unlimited') || clean.includes('sim_unlimited')) {
    return 'sim_unlimited';
  }

  return null;
}

function resolveAuthoritativePackageCandidate(
  cand: string | null | undefined,
  pkgList: StorePackageDefinition[]
): StorePackageDefinition | null {
  const trimmed = String(cand || '').trim();
  if (!trimmed) return null;
  const lowerCand = trimmed.toLowerCase();
  if (isGenericTierCandidate(lowerCand)) {
    return null;
  }

  const fromList = pkgList.find((p) => {
    const ids = getAllIdentifiersForPackage(p.id, p.name, [p.templateId, ...(p.aliases || [])]);
    return ids.has(lowerCand);
  });
  if (fromList) return fromList;

  const canonical = findCanonicalPackage(trimmed, pkgList);
  if (canonical) return canonical;

  // Fallback substring scan sorted longest package name first so "DIALOG ZOOM 224" (SIM) beats "DIALOG ZOOM" (ROUTER)
  const normalizedCand = lowerCand.replace(/[_-]+/g, ' ');
  const sortedPool = [...pkgList].sort((a, b) => b.name.length - a.name.length);
  for (const pkg of sortedPool) {
    const pkgNameLower = pkg.name.toLowerCase();
    const pkgIdSpaced = pkg.id.toLowerCase().replace(/[_-]+/g, ' ');
    if (
      (pkgNameLower.length >= 4 && normalizedCand.includes(pkgNameLower)) ||
      (pkgIdSpaced.length >= 4 && normalizedCand.includes(pkgIdSpaced))
    ) {
      return pkg;
    }
  }
  return null;
}

export function resolveVpnAccountPackage(
  input: {
    packageId?: string | null;
    packageName?: string | null;
    configName?: string | null;
    remark?: string | null;
    dataLimit?: string | null;
    planId?: string | null;
    planName?: string | null;
    category?: string | null;
    packageType?: string | null;
  },
  availablePackages?: StorePackageDefinition[],
  pricing?: PlanPricingConfig
): {
  matchedPackage: StorePackageDefinition | null;
  canonicalPackageId: string;
  canonicalPackageName: string;
  category: 'SIM' | 'ROUTER';
  packageType: StorePackageTypeLabel;
  planId: CanonicalTierId;
  tierKey: CanonicalTierKey;
  dataLimit: string;
  quotaMode: 'finite' | 'unlimited';
  monthlyQuotaGb: number | null;
  hasSpecificPackage: boolean;
} {
  const normPlans = normalizePlanPricingConfig(pricing);
  const pkgList =
    availablePackages && availablePackages.length > 0 ? availablePackages : DEFAULT_STORE_PACKAGES;
  const candidateStrings = [
    input.packageId,
    input.packageName,
    input.configName,
    input.remark,
    input.planName,
  ]
    .map((s) => String(s || '').trim())
    .filter(Boolean);

  let matchedPackage: StorePackageDefinition | null = null;

  for (const cand of candidateStrings) {
    const lowerCand = cand.toLowerCase();
    // Skip generic tier labels when searching for a specific ISP package first
    if (isGenericTierCandidate(lowerCand)) {
      continue;
    }

    const fromList = pkgList.find((p) => {
      const ids = getAllIdentifiersForPackage(p.id, p.name, [p.templateId, ...(p.aliases || [])]);
      return ids.has(lowerCand);
    });
    if (fromList) {
      matchedPackage = fromList;
      break;
    }

    const canonical = findCanonicalPackage(cand, pkgList);
    if (canonical) {
      matchedPackage = canonical;
      break;
    }
  }

  // Fallback substring scan for remarks like "user_DIALOG_TIKTOK_100GB" or "HUTCH ZOOM - Unlimited"
  // Sort longest package names first so "DIALOG ZOOM 224" (SIM) beats "DIALOG ZOOM" (ROUTER).
  if (!matchedPackage) {
    const sortedSearchPool = [...pkgList].sort((a, b) => b.name.length - a.name.length);
    for (const cand of candidateStrings) {
      const normalizedCand = cand.toLowerCase().replace(/[_-]+/g, ' ');
      for (const pkg of sortedSearchPool) {
        const pkgNameLower = pkg.name.toLowerCase();
        const pkgIdSpaced = pkg.id.toLowerCase().replace(/[_-]+/g, ' ');
        if (
          (pkgNameLower.length >= 4 && normalizedCand.includes(pkgNameLower)) ||
          (pkgIdSpaced.length >= 4 && normalizedCand.includes(pkgIdSpaced))
        ) {
          matchedPackage = pkg;
          break;
        }
      }
      if (matchedPackage) break;
    }
  }

  // 1. Authoritative category resolution: matchedPackage.category MUST take precedence.
  // Submitted renewal planId, category, and packageType never override the original account category.
  const accountLevelHint = [
    input.packageName,
    input.configName,
    input.remark,
    input.dataLimit,
  ]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(' ');

  const explicitCategory = normalizeExplicitVpnCategory(input.category);
  const submittedPlanIdNorm = String(input.planId || '').trim().toLowerCase();

  let category: 'SIM' | 'ROUTER';
  if (matchedPackage) {
    category = matchedPackage.category === 'ROUTER' ? 'ROUTER' : 'SIM';
  } else if (hasRouterAccountHint(accountLevelHint)) {
    category = 'ROUTER';
  } else if (hasFinite100GbHint(accountLevelHint)) {
    category = 'SIM';
  } else if (explicitCategory) {
    category = explicitCategory;
  } else if (
    submittedPlanIdNorm === 'router_unlimited' ||
    submittedPlanIdNorm === 'routerunlimited' ||
    hasRouterAccountHint([input.packageType, input.planName].map((s) => String(s || '')).join(' '))
  ) {
    category = 'ROUTER';
  } else {
    category = 'SIM';
  }

  const pkgQuotas = getEffectivePackageTierQuotas(
    normPlans,
    matchedPackage
      ? { packageId: matchedPackage.id, packageName: matchedPackage.name }
      : input.packageId || input.packageName
      ? { packageId: input.packageId, packageName: input.packageName }
      : undefined
  );

  // 2. Enforce category-compatible tier (planId & packageType) strictly within resolved category
  let planId: CanonicalTierId;
  if (category === 'ROUTER') {
    planId = 'router_unlimited';
  } else if (submittedPlanIdNorm === 'sim_50' || submittedPlanIdNorm === 'sim50') {
    planId = 'sim_50';
  } else if (submittedPlanIdNorm === 'sim_100' || submittedPlanIdNorm === 'sim100') {
    planId = 'sim_100';
  } else if (submittedPlanIdNorm === 'sim_200' || submittedPlanIdNorm === 'sim200') {
    planId = 'sim_200';
  } else if (submittedPlanIdNorm === 'sim_unlimited' || submittedPlanIdNorm === 'simunlimited') {
    planId = 'sim_unlimited';
  } else {
    const nonRouterTierText = [input.packageType, input.planName, input.dataLimit]
      .map((s) => String(s || '').trim())
      .filter((s) => s.length > 0 && !hasRouterAccountHint(s))
      .join(' ')
      .toLowerCase();

    const resolvedFromTierText = resolveSimTierFromText(nonRouterTierText, normPlans, matchedPackage);
    if (resolvedFromTierText) {
      planId = resolvedFromTierText;
    } else if (matchedPackage) {
      if (matchedPackage.tierKey === 'simUnlimited') planId = 'sim_unlimited';
      else if (matchedPackage.tierKey === 'sim200') planId = 'sim_200';
      else if (matchedPackage.tierKey === 'sim50') planId = 'sim_50';
      else planId = 'sim_100';
    } else {
      const resolvedFromAccountHint = resolveSimTierFromText(accountLevelHint, normPlans, null);
      planId = resolvedFromAccountHint || 'sim_100';
    }
  }

  let tierKey: CanonicalTierKey;
  let packageType: StorePackageTypeLabel;
  let dataLimit: string;
  let quotaMode: 'finite' | 'unlimited';
  let monthlyQuotaGb: number | null;

  if (planId === 'router_unlimited') {
    tierKey = 'routerUnlimited';
    packageType = 'Router Unlimited';
    dataLimit = 'Unlimited';
    quotaMode = 'unlimited';
    monthlyQuotaGb = null;
  } else if (planId === 'sim_unlimited') {
    tierKey = 'simUnlimited';
    packageType = 'SIM Unlimited';
    dataLimit = 'Unlimited';
    quotaMode = 'unlimited';
    monthlyQuotaGb = null;
  } else if (planId === 'sim_50') {
    tierKey = 'sim50';
    monthlyQuotaGb = pkgQuotas.sim50Gb;
    packageType = `SIM ${pkgQuotas.sim50Gb}GB`;
    dataLimit = `${pkgQuotas.sim50Gb}GB`;
    quotaMode = 'finite';
  } else if (planId === 'sim_200') {
    tierKey = 'sim200';
    monthlyQuotaGb = pkgQuotas.sim200Gb;
    packageType = `SIM ${pkgQuotas.sim200Gb}GB`;
    dataLimit = `${pkgQuotas.sim200Gb}GB`;
    quotaMode = 'finite';
  } else {
    tierKey = 'sim100';
    monthlyQuotaGb = pkgQuotas.sim100Gb;
    packageType = `SIM ${pkgQuotas.sim100Gb}GB`;
    dataLimit = `${pkgQuotas.sim100Gb}GB`;
    quotaMode = 'finite';
  }

  return {
    matchedPackage,
    canonicalPackageId: matchedPackage?.id || planId,
    canonicalPackageName: matchedPackage?.name || packageType,
    category,
    packageType,
    planId,
    tierKey,
    dataLimit,
    quotaMode,
    monthlyQuotaGb,
    hasSpecificPackage: Boolean(matchedPackage),
  };
}

export function specialOfferAppliesToPackage(
  offer: SpecialOfferRecord,
  packageId?: string | null,
  packageName?: string | null,
  extraIds?: (string | null | undefined)[],
  availablePackages?: StorePackageDefinition[]
): boolean {
  if (!offer || !Array.isArray(offer.package_ids) || offer.package_ids.length === 0) {
    return false;
  }
  const normalizedOfferPkgIds = normalizeDiscountPackageIds(offer.package_ids);
  if (offer.package_ids.includes('*') || normalizedOfferPkgIds.includes('*')) {
    return true;
  }

  const targetIdentifiers = getAllIdentifiersForPackage(packageId, packageName, extraIds);
  if (targetIdentifiers.size === 0) return false;

  const offerIdSet = new Set<string>();
  for (const rawOfferPkgId of [...offer.package_ids, ...normalizedOfferPkgIds]) {
    const offerIdentifiers = getAllIdentifiersForPackage(rawOfferPkgId, rawOfferPkgId);
    for (const oId of offerIdentifiers) {
      offerIdSet.add(oId);
      if (targetIdentifiers.has(oId)) {
        return true;
      }
    }
  }

  // If the target is only identified by a generic tier (e.g. 'sim_50', 'sim_100', 'sim_200', 'sim_unlimited', 'router_unlimited')
  // and has no specific ISP package, check if the offer covers ALL enabled packages in that category.
  const resolved = resolveVpnAccountPackage(
    {
      packageId,
      packageName,
      configName: extraIds?.[0] || undefined,
      remark: extraIds?.[1] || undefined,
    },
    availablePackages
  );

  if (resolved.hasSpecificPackage && resolved.matchedPackage) {
    const specificIds = getAllIdentifiersForPackage(
      resolved.matchedPackage.id,
      resolved.matchedPackage.name,
      [resolved.matchedPackage.templateId, ...(resolved.matchedPackage.aliases || [])]
    );
    for (const sId of specificIds) {
      if (offerIdSet.has(sId)) {
        return true;
      }
    }
    return false;
  }

  // Generic tier-only account: eligible only if offer includes all enabled packages of that category
  if (availablePackages && availablePackages.length > 0) {
    const categoryPackages = availablePackages.filter(
      (p) => p.enabled !== false && p.category === resolved.category
    );
    if (
      categoryPackages.length > 0 &&
      categoryPackages.every((p) => offerIdSet.has(p.id.toLowerCase()))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Calculates the normal total price (`monthlyPrice * duration_months`), promotional price,
 * amount saved, and discount percentage for a given package under a Special Offer.
 * NEVER applies existing 1-month discounts twice; always uses the raw live monthly package price.
 * Does NOT silently alter the admin-defined `offer.promotional_price`.
 */
export function calculateSpecialOfferPackageBreakdown(
  offer: SpecialOfferRecord,
  pkg: StorePackageDefinition | { packageId: string; packageName: string; monthlyPrice: number; category?: 'SIM' | 'ROUTER'; packageType?: StorePackageTypeLabel; templateId?: string },
  pricing?: PlanPricingConfig
): SpecialOfferPackageBreakdown {
  const normPlans = normalizePlanPricingConfig(pricing);
  const pkgId = 'id' in pkg ? pkg.id : pkg.packageId;
  const pkgName = 'name' in pkg ? pkg.name : pkg.packageName;
  const category: 'SIM' | 'ROUTER' = pkg.category || 'SIM';
  const pkgQuotas = getEffectivePackageTierQuotas(normPlans, { packageId: pkgId, packageName: pkgName });
  const canonicalPkg = findCanonicalPackage(pkgId) || findCanonicalPackage(pkgName);
  const defaultPkgTierKey: CanonicalTierKey =
    ('tierKey' in pkg && pkg.tierKey) || canonicalPkg?.tierKey || (category === 'ROUTER' ? 'routerUnlimited' : 'sim100');

  let effectiveTierKey: CanonicalTierKey;
  if (category === 'ROUTER') {
    effectiveTierKey = 'routerUnlimited';
  } else if (pkg.packageType && pkg.packageType !== canonicalPkg?.packageType) {
    const resolvedTierId = resolveSimTierFromText(pkg.packageType, normPlans, canonicalPkg);
    effectiveTierKey =
      resolvedTierId === 'sim_50'
        ? 'sim50'
        : resolvedTierId === 'sim_200'
        ? 'sim200'
        : resolvedTierId === 'sim_unlimited'
        ? 'simUnlimited'
        : resolvedTierId === 'sim_100'
        ? 'sim100'
        : defaultPkgTierKey;
  } else {
    effectiveTierKey = defaultPkgTierKey;
  }

  const packageType: StorePackageTypeLabel =
    category === 'ROUTER' || effectiveTierKey === 'routerUnlimited'
      ? 'Router Unlimited'
      : effectiveTierKey === 'simUnlimited'
      ? 'SIM Unlimited'
      : effectiveTierKey === 'sim50'
      ? `SIM ${pkgQuotas.sim50Gb}GB`
      : effectiveTierKey === 'sim200'
      ? `SIM ${pkgQuotas.sim200Gb}GB`
      : `SIM ${pkgQuotas.sim100Gb}GB`;

  let monthlyPrice = 0;
  if ('monthlyPrice' in pkg && typeof pkg.monthlyPrice === 'number' && pkg.monthlyPrice > 0) {
    monthlyPrice = Math.round(pkg.monthlyPrice);
  } else if (pricing) {
    const res = getBaseOriginalPriceWithConfig(pricing, {
      packageId: pkgId,
      packageName: pkgName,
      category,
      packageType,
      tierId: effectiveTierKey,
      duration: '1 Month',
    });
    monthlyPrice = res.originalPrice;
  } else if ('basePrice' in pkg && typeof pkg.basePrice === 'number') {
    monthlyPrice = Math.round(pkg.basePrice);
  }

  const originalTotalPrice = Math.round(monthlyPrice * offer.duration_months);
  const promotionalPrice = Math.max(0, Math.round(offer.promotional_price));
  const amountSaved = Math.max(0, originalTotalPrice - promotionalPrice);
  const discountPercentage =
    originalTotalPrice > 0 ? Math.min(99, Math.max(0, Math.round((amountSaved / originalTotalPrice) * 100))) : 0;

  return {
    package_id: pkgId,
    package_name: pkgName,
    category,
    package_type: packageType,
    monthly_price: monthlyPrice,
    original_total_price: originalTotalPrice,
    promotional_price: promotionalPrice,
    amount_saved: amountSaved,
    discount_percentage: discountPercentage,
    template_id: pkg.templateId || pkgId,
  };
}

export function enrichSpecialOfferWithBreakdowns(
  offer: SpecialOfferRecord,
  availablePackages: StorePackageDefinition[],
  pricing: PlanPricingConfig,
  nowMs: number = Date.now()
): SpecialOfferRecord {
  const matchedPackages: StorePackageDefinition[] = [];
  for (const pkg of availablePackages) {
    if (pkg.enabled === false) continue;
    if (specialOfferAppliesToPackage(offer, pkg.id, pkg.name, [pkg.templateId, ...(pkg.aliases || [])])) {
      matchedPackages.push(pkg);
    }
  }

  const breakdowns = matchedPackages.map((pkg) =>
    calculateSpecialOfferPackageBreakdown(offer, pkg, pricing)
  );

  return {
    ...offer,
    duration_days: offer.duration_months === 6 ? 180 : 90,
    status: computeSpecialOfferStatus(offer, nowMs),
    package_breakdowns: breakdowns,
    eligible_packages: breakdowns,
  };
}

function readLocalSpecialOffers(): SpecialOfferRecord[] {
  try {
    if (!fs.existsSync(SPECIAL_OFFERS_FILE)) return [];
    const raw = fs.readFileSync(SPECIAL_OFFERS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(normalizeSpecialOfferRow);
    return [];
  } catch (err) {
    console.warn('[SpecialOfferService] Failed to read local special_offers.json:', err);
    return [];
  }
}

function writeLocalSpecialOffers(records: SpecialOfferRecord[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(SPECIAL_OFFERS_FILE, JSON.stringify(records, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[SpecialOfferService] Failed to write local special_offers.json:', err);
  }
}

function toSpecialOffersTableRow(record: SpecialOfferRecord) {
  return {
    id: record.id,
    name: record.name,
    description: record.description || '',
    duration_months: Number(record.duration_months) === 6 ? 6 : 3,
    package_ids: Array.isArray(record.package_ids) ? record.package_ids : [],
    promotional_price: Math.round(Number(record.promotional_price)),
    is_enabled: Boolean(record.is_enabled),
    is_visible: Boolean(record.is_visible),
    start_date: record.start_date || null,
    end_date: record.end_date || null,
    banner_text: record.banner_text || null,
    badge_text: record.badge_text || null,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

function toCleanPersistedRecord(record: SpecialOfferRecord): Omit<SpecialOfferRecord, 'status' | 'package_breakdowns' | 'eligible_packages'> {
  const { status, package_breakdowns, eligible_packages, ...clean } = record;
  return clean;
}

/**
 * Ensures each package maintains its own independent 3-month and 6-month promotional offers.
 * Saving an offer for Package A (e.g., HUTCH ZOOM 3-month) never overwrites Package A's 6-month offer
 * or Package B's 3-month / 6-month offers. If an existing offer for the same duration already
 * included Package A, Package A is cleanly detached from that same-duration offer (or replaced if it was single-package).
 */
export function reconcilePackageDurationOffers(
  existingOffers: SpecialOfferRecord[],
  savedOffer: SpecialOfferRecord
): { reconciledList: SpecialOfferRecord[]; removedIds: string[]; updatedOffers: SpecialOfferRecord[] } {
  const targetDuration = normalizeSpecialOfferDuration(savedOffer.duration_months);
  const targetPkgSet = new Set(
    (savedOffer.package_ids || []).map((pid) => resolveCanonicalPackageId(pid).toLowerCase()).filter(Boolean)
  );

  const reconciledList: SpecialOfferRecord[] = [savedOffer];
  const removedIds: string[] = [];
  const updatedOffers: SpecialOfferRecord[] = [];

  for (const existing of existingOffers) {
    if (existing.id === savedOffer.id) {
      continue;
    }

    const existingDuration = normalizeSpecialOfferDuration(existing.duration_months);
    if (existingDuration !== targetDuration) {
      // Different duration (e.g., 6-month vs 3-month) -> preserve completely untouched
      reconciledList.push(existing);
      continue;
    }

    const existingPkgIds = Array.isArray(existing.package_ids) ? existing.package_ids : [];
    const remainingPkgIds = existingPkgIds.filter((pid) => {
      const canonical = resolveCanonicalPackageId(pid).toLowerCase();
      return !targetPkgSet.has(canonical);
    });

    if (remainingPkgIds.length === existingPkgIds.length) {
      // No overlapping packages -> preserve completely untouched
      reconciledList.push(existing);
    } else if (remainingPkgIds.length > 0) {
      // Detach only the overlapping package(s) so other packages keep their own promotional price
      const detachedOffer: SpecialOfferRecord = {
        ...existing,
        package_ids: remainingPkgIds,
        updated_at: new Date().toISOString(),
      };
      reconciledList.push(detachedOffer);
      updatedOffers.push(detachedOffer);
    } else {
      // Existing offer was exclusively for the same package(s) and same duration -> replaced by savedOffer
      removedIds.push(existing.id);
    }
  }

  return { reconciledList, removedIds, updatedOffers };
}

async function readSettingsSpecialOffers(authToken?: string): Promise<SpecialOfferRecord[] | null> {
  const clientsToTry = [
    ...(authToken ? [getAuthenticatedSupabase(authToken)] : []),
    ...(supabaseAdmin ? [supabaseAdmin] : []),
    supabase,
  ];

  for (const client of clientsToTry) {
    try {
      const { data, error } = await client
        .from('settings')
        .select('data')
        .eq('id', SETTINGS_SPECIAL_OFFERS_ID)
        .maybeSingle();

      if (!error && data?.data && Array.isArray(data.data.offers)) {
        return data.data.offers.map(normalizeSpecialOfferRow);
      }
    } catch (_err) {
      // Try next client
    }
  }
  return null;
}

async function writeSettingsSpecialOffers(
  records: SpecialOfferRecord[],
  authToken?: string
): Promise<{ ok: boolean; error?: string }> {
  const cleanRecords = records.map(toCleanPersistedRecord);
  const payload = {
    id: SETTINGS_SPECIAL_OFFERS_ID,
    data: { offers: cleanRecords },
    updated_at: new Date().toISOString(),
  };

  const clientsToTry: Array<{ label: string; client: any }> = [];
  if (authToken) {
    clientsToTry.push({ label: 'authenticated-user', client: getAuthenticatedSupabase(authToken) });
  }
  if (supabaseAdmin) {
    clientsToTry.push({ label: 'service-role-admin', client: supabaseAdmin });
  }
  if (clientsToTry.length === 0) {
    clientsToTry.push({ label: 'anon-client', client: supabase });
  }

  let lastErrorMsg = '';
  for (const { label, client } of clientsToTry) {
    try {
      const { error } = await client.from('settings').upsert(payload, { onConflict: 'id' });
      if (!error) {
        return { ok: true };
      }
      lastErrorMsg = `[${label}] ${error.code || 'DB_ERR'}: ${error.message}`;
      console.warn(`[SpecialOfferService] Settings upsert warning (${label}):`, {
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
      });
    } catch (err: any) {
      lastErrorMsg = `[${label}] ${err?.message || String(err)}`;
      console.warn(`[SpecialOfferService] Settings upsert exception (${label}):`, err?.message || err);
    }
  }

  return { ok: false, error: lastErrorMsg || 'Failed to persist special offers in Supabase settings.' };
}

/**
 * Deduplicates a list of SpecialOfferRecord items ordered from newest (updated_at DESC) to oldest
 * so that each (package_id, duration_months) pair has at most one authoritative offer, while
 * preserving every distinct package's 3-month and 6-month offers independently.
 */
export function deduplicateSpecialOffersByPackageAndDuration(
  offers: SpecialOfferRecord[]
): SpecialOfferRecord[] {
  const sortedNewestFirst = [...offers].sort(
    (a, b) =>
      new Date(b.updated_at || b.created_at || 0).getTime() -
      new Date(a.updated_at || a.created_at || 0).getTime()
  );

  const claimedByDuration: Record<3 | 6, Set<string>> = {
    3: new Set<string>(),
    6: new Set<string>(),
  };

  const result: SpecialOfferRecord[] = [];
  for (const offer of sortedNewestFirst) {
    const duration = normalizeSpecialOfferDuration(offer.duration_months);
    const claimedSet = claimedByDuration[duration];
    const pkgIds = Array.isArray(offer.package_ids) ? offer.package_ids : [];

    const unclaimedPkgIds = pkgIds.filter((pid) => {
      const canonical = resolveCanonicalPackageId(pid).toLowerCase();
      return Boolean(canonical) && !claimedSet.has(canonical);
    });

    if (unclaimedPkgIds.length === 0) {
      continue;
    }

    for (const pid of unclaimedPkgIds) {
      const canonical = resolveCanonicalPackageId(pid).toLowerCase();
      if (canonical) claimedSet.add(canonical);
    }

    result.push({
      ...offer,
      duration_months: duration,
      duration_days: duration === 6 ? 180 : 90,
      duration_label: duration === 6 ? '6 Months' : '3 Months',
      package_ids: unclaimedPkgIds.map((pid) => resolveCanonicalPackageId(pid)),
    });
  }

  return result.sort(
    (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
  );
}

export async function getAllSpecialOffers(authToken?: string): Promise<SpecialOfferRecord[]> {
  const client = getDbClient(authToken);
  let tableRecords: SpecialOfferRecord[] | null = null;

  const settingsRecords = await readSettingsSpecialOffers(authToken);
  const localRecords = readLocalSpecialOffers();

  try {
    const { data, error } = await client
      .from('special_offers')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && Array.isArray(data) && data.length > 0) {
      tableRecords = data.map(normalizeSpecialOfferRow);
    }
  } catch (_err) {
    // Fallback to settings & local cache
  }

  const mergedMap = new Map<string, SpecialOfferRecord>();
  for (const item of localRecords) {
    mergedMap.set(item.id, item);
  }
  if (settingsRecords) {
    for (const item of settingsRecords) {
      mergedMap.set(item.id, item);
    }
  }
  if (tableRecords) {
    for (const item of tableRecords) {
      const existing = mergedMap.get(item.id);
      if (
        !existing ||
        new Date(item.updated_at || 0).getTime() >= new Date(existing.updated_at || 0).getTime()
      ) {
        mergedMap.set(item.id, item);
      }
    }
  }

  const records = deduplicateSpecialOffersByPackageAndDuration(Array.from(mergedMap.values()));
  writeLocalSpecialOffers(records);

  return records;
}

export async function getActiveStoreSpecialOffers(): Promise<SpecialOfferRecord[]> {
  const [allOffers, availablePackages, pricing] = await Promise.all([
    getAllSpecialOffers(),
    getAllAvailablePackages(undefined, true),
    getLivePlanPricing(true),
  ]);

  const nowMs = Date.now();
  return allOffers
    .filter((offer) => isSpecialOfferActiveAndVisible(offer, nowMs))
    .map((offer) => enrichSpecialOfferWithBreakdowns(offer, availablePackages, pricing, nowMs))
    .filter((offer) => (offer.package_breakdowns?.length || 0) > 0);
}

async function persistAllSpecialOffers(records: SpecialOfferRecord[], authToken?: string): Promise<void> {
  const cleanRecords = records.map(toCleanPersistedRecord);
  writeLocalSpecialOffers(cleanRecords);
  const res = await writeSettingsSpecialOffers(cleanRecords, authToken);
  if (!res.ok) {
    console.warn('[SpecialOfferService] Supabase settings persistence fell back to local storage:', res.error);
  }
}

export async function validateSpecialOfferPayload(
  payload: SpecialOfferInputPayload,
  authToken?: string,
  customPlans?: PlanPricingConfig,
  customPackages?: StorePackageDefinition[]
): Promise<{
  valid: boolean;
  error?: string;
  sanitized?: Omit<SpecialOfferRecord, 'id' | 'created_at' | 'updated_at' | 'status' | 'package_breakdowns' | 'eligible_packages'>;
}> {
  const name = String(payload.name || '').trim();
  if (!name) {
    return { valid: false, error: 'Offer name is required.' };
  }

  const rawDuration = Number(payload.duration_months);
  if (rawDuration !== 3 && rawDuration !== 6) {
    return { valid: false, error: 'Offer duration must be either 3 months or 6 months.' };
  }
  const durationMonths: SpecialOfferDurationMonths = rawDuration === 6 ? 6 : 3;

  const promoPrice = Math.round(Number(payload.promotional_price));
  if (!Number.isFinite(promoPrice) || promoPrice <= 0) {
    return { valid: false, error: 'Promotional price (LKR) must be greater than 0.' };
  }

  const [availablePackages, pricing] = await Promise.all([
    customPackages ? Promise.resolve(customPackages) : getAllAvailablePackages(authToken, true),
    customPlans ? Promise.resolve(customPlans) : getLivePlanPricing(true, authToken),
  ]);

  const rawPackageIds = normalizeDiscountPackageIds(payload.package_ids);
  const expandedPackageIds = rawPackageIds.includes('*')
    ? availablePackages.filter((p) => p.enabled !== false).map((p) => p.id)
    : rawPackageIds.map((pid) => resolveCanonicalPackageId(pid)).filter(Boolean);

  if (expandedPackageIds.length === 0) {
    return { valid: false, error: 'Please select at least one VPN package for this special offer.' };
  }

  let startMs: number | null = null;
  let endMs: number | null = null;

  if (payload.start_date) {
    startMs = new Date(payload.start_date).getTime();
    if (isNaN(startMs)) {
      return { valid: false, error: 'Invalid start date format.' };
    }
  }

  if (payload.end_date) {
    endMs = new Date(payload.end_date).getTime();
    if (isNaN(endMs)) {
      return { valid: false, error: 'Invalid end date format.' };
    }
  }

  if (startMs !== null && endMs !== null && endMs <= startMs) {
    return { valid: false, error: 'End date must be after start date.' };
  }

  // Validate package eligibility & ensure promotional price is strictly below normal total price
  const matchedPackages = availablePackages.filter((p) =>
    expandedPackageIds.some((pid) => {
      const pkgIds = getAllIdentifiersForPackage(p.id, p.name, [p.templateId, ...(p.aliases || [])]);
      return pkgIds.has(pid.toLowerCase());
    })
  );

  if (matchedPackages.length === 0) {
    return { valid: false, error: 'None of the selected packages match active VPN packages.' };
  }

  for (const pkg of matchedPackages) {
    const { originalPrice: monthlyPrice } = getBaseOriginalPriceWithConfig(pricing, {
      packageId: pkg.id,
      packageName: pkg.name,
      category: pkg.category,
      packageType: pkg.packageType,
      duration: '1 Month',
    });
    const normalTotal = Math.round(monthlyPrice * durationMonths);
    if (promoPrice >= normalTotal) {
      return {
        valid: false,
        error: `Promotional price (LKR ${promoPrice}) must be less than the ${durationMonths}-month normal total of "${pkg.name}" (LKR ${normalTotal} = LKR ${monthlyPrice}/mo × ${durationMonths} months).`,
      };
    }
  }

  const canonicalIds = Array.from(new Set(matchedPackages.map((p) => p.id)));

  return {
    valid: true,
    sanitized: {
      name,
      description: String(payload.description || '').trim(),
      duration_months: durationMonths,
      duration_days: durationMonths === 6 ? 180 : 90,
      duration_label: durationMonths === 6 ? '6 Months' : '3 Months',
      package_ids: canonicalIds,
      promotional_price: promoPrice,
      is_enabled: Boolean(payload.is_enabled ?? true),
      is_visible: Boolean(payload.is_visible ?? true),
      start_date: payload.start_date ? new Date(payload.start_date).toISOString() : null,
      end_date: payload.end_date ? new Date(payload.end_date).toISOString() : null,
      banner_text: payload.banner_text ? String(payload.banner_text).trim() : null,
      badge_text: payload.badge_text ? String(payload.badge_text).trim() : null,
    },
  };
}

export async function createSpecialOffer(
  payload: SpecialOfferInputPayload,
  authToken?: string,
  customPlans?: PlanPricingConfig,
  customPackages?: StorePackageDefinition[]
): Promise<SpecialOfferRecord> {
  const existing = await getAllSpecialOffers(authToken);
  const validation = await validateSpecialOfferPayload(payload, authToken, customPlans, customPackages);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(validation.error || 'Invalid special offer payload');
  }

  const nowIso = new Date().toISOString();

  // Check if an offer for the exact same package set and duration already exists so we can update its ID cleanly
  const targetDuration = validation.sanitized.duration_months;
  const targetKey = [...validation.sanitized.package_ids].sort().join(',');
  const exactExisting = existing.find((o) => {
    const oDuration = normalizeSpecialOfferDuration(o.duration_months);
    const oKey = [...(o.package_ids || []).map((pid) => resolveCanonicalPackageId(pid))].sort().join(',');
    return oDuration === targetDuration && oKey === targetKey;
  });

  const newRecord: SpecialOfferRecord = {
    id: exactExisting ? exactExisting.id : crypto.randomUUID(),
    ...validation.sanitized,
    created_at: exactExisting ? exactExisting.created_at : nowIso,
    updated_at: nowIso,
  };

  const { reconciledList, removedIds, updatedOffers } = reconcilePackageDurationOffers(existing, newRecord);

  const client = getDbClient(authToken);
  try {
    const dbRow = toSpecialOffersTableRow(newRecord);
    const { error: upsertErr } = await client.from('special_offers').upsert([dbRow], { onConflict: 'id' });
    if (upsertErr && upsertErr.code !== 'PGRST205' && upsertErr.code !== '42P01') {
      console.warn('[SpecialOfferService] special_offers table upsert notice:', {
        code: upsertErr.code,
        message: upsertErr.message,
      });
    }
    for (const detached of updatedOffers) {
      await client
        .from('special_offers')
        .update(toSpecialOffersTableRow(detached))
        .eq('id', detached.id);
    }
    if (removedIds.length > 0) {
      await client.from('special_offers').delete().in('id', removedIds);
    }
  } catch (err: any) {
    console.warn('[SpecialOfferService] Optional special_offers table sync skipped:', err?.message || err);
  }

  await persistAllSpecialOffers(reconciledList, authToken);
  return newRecord;
}

export async function updateSpecialOffer(
  id: string,
  payload: Partial<SpecialOfferInputPayload>,
  authToken?: string,
  customPlans?: PlanPricingConfig,
  customPackages?: StorePackageDefinition[]
): Promise<SpecialOfferRecord> {
  const existing = await getAllSpecialOffers(authToken);
  const targetIdx = existing.findIndex((o) => o.id === id);
  if (targetIdx === -1) {
    throw new Error('Special offer not found.');
  }

  const current = existing[targetIdx];
  const mergedPayload: SpecialOfferInputPayload = {
    name: payload.name !== undefined ? payload.name : current.name,
    description: payload.description !== undefined ? payload.description : current.description,
    duration_months: payload.duration_months !== undefined ? payload.duration_months : current.duration_months,
    package_ids: payload.package_ids !== undefined ? payload.package_ids : current.package_ids,
    promotional_price: payload.promotional_price !== undefined ? payload.promotional_price : current.promotional_price,
    is_enabled: payload.is_enabled !== undefined ? payload.is_enabled : current.is_enabled,
    is_visible: payload.is_visible !== undefined ? payload.is_visible : current.is_visible,
    start_date: payload.start_date !== undefined ? payload.start_date : current.start_date,
    end_date: payload.end_date !== undefined ? payload.end_date : current.end_date,
    banner_text: payload.banner_text !== undefined ? payload.banner_text : current.banner_text,
    badge_text: payload.badge_text !== undefined ? payload.badge_text : current.badge_text,
  };

  const validation = await validateSpecialOfferPayload(mergedPayload, authToken, customPlans, customPackages);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(validation.error || 'Invalid special offer payload');
  }

  const updatedRecord: SpecialOfferRecord = {
    ...current,
    ...validation.sanitized,
    id,
    updated_at: new Date().toISOString(),
  };

  const { reconciledList, removedIds, updatedOffers } = reconcilePackageDurationOffers(existing, updatedRecord);

  const client = getDbClient(authToken);
  try {
    const dbRow = toSpecialOffersTableRow(updatedRecord);
    const { error: updateErr } = await client.from('special_offers').upsert([dbRow], { onConflict: 'id' });
    if (updateErr && updateErr.code !== 'PGRST205' && updateErr.code !== '42P01') {
      console.warn('[SpecialOfferService] special_offers table update notice:', {
        code: updateErr.code,
        message: updateErr.message,
      });
    }
    for (const detached of updatedOffers) {
      await client
        .from('special_offers')
        .update(toSpecialOffersTableRow(detached))
        .eq('id', detached.id);
    }
    if (removedIds.length > 0) {
      await client.from('special_offers').delete().in('id', removedIds);
    }
  } catch (err: any) {
    console.warn('[SpecialOfferService] Optional special_offers table update skipped:', err?.message || err);
  }

  await persistAllSpecialOffers(reconciledList, authToken);
  return updatedRecord;
}

export async function toggleSpecialOfferState(
  id: string,
  updates: { is_enabled?: boolean; is_visible?: boolean },
  authToken?: string
): Promise<SpecialOfferRecord> {
  const existing = await getAllSpecialOffers(authToken);
  const targetIdx = existing.findIndex((o) => o.id === id);
  if (targetIdx === -1) {
    throw new Error('Special offer not found.');
  }

  const current = existing[targetIdx];
  const updatedRecord: SpecialOfferRecord = {
    ...current,
    is_enabled: updates.is_enabled !== undefined ? Boolean(updates.is_enabled) : current.is_enabled,
    is_visible: updates.is_visible !== undefined ? Boolean(updates.is_visible) : current.is_visible,
    updated_at: new Date().toISOString(),
  };

  const client = getDbClient(authToken);
  try {
    await client
      .from('special_offers')
      .update({
        is_enabled: updatedRecord.is_enabled,
        is_visible: updatedRecord.is_visible,
        updated_at: updatedRecord.updated_at,
      })
      .eq('id', id);
  } catch (_err) {
    // Fallback handled by persistAllSpecialOffers
  }

  const updatedList = [...existing];
  updatedList[targetIdx] = updatedRecord;
  await persistAllSpecialOffers(updatedList, authToken);
  return updatedRecord;
}

export async function deleteSpecialOffer(id: string, authToken?: string): Promise<void> {
  const existing = await getAllSpecialOffers(authToken);
  const filtered = existing.filter((o) => o.id !== id);

  const client = getDbClient(authToken);
  try {
    await client.from('special_offers').delete().eq('id', id);
  } catch (_err) {
    // Ignore if table doesn't exist
  }

  await persistAllSpecialOffers(filtered, authToken);
}

/**
 * Independently validates a Special Offer during customer checkout.
 * Checks offer existence, enabled status, visibility, start/end dates, package eligibility,
 * duration match (3 Months or 6 Months), and calculates the authoritative normal total and promotional price.
 * Never trusts client-submitted promotional prices and never applies an existing discount twice.
 */
export async function verifySpecialOfferCheckoutPrice(params: {
  offerId: string;
  packageId?: string;
  packageName?: string;
  category?: string;
  packageType?: string;
  type?: string;
  dataLimit?: string;
  tierId?: string;
  planId?: string;
  monthlyQuotaGb?: number | string | null;
  duration?: string;
  durationMonths?: unknown;
  customPlans?: PlanPricingConfig;
  customOffers?: SpecialOfferRecord[];
  customPackages?: StorePackageDefinition[];
}): Promise<{
  offer: SpecialOfferRecord;
  packageId: string;
  packageName: string;
  tierId: CanonicalTierId;
  tierKey: CanonicalTierKey;
  packageType: StorePackageTypeLabel;
  dataLimit: string;
  quotaMode: 'finite' | 'unlimited';
  monthlyQuotaGb: number | null;
  totalQuotaGb: number | null;
  totalQuotaBytes: number;
  durationMonths: SpecialOfferDurationMonths;
  durationLabel: '3 Months' | '6 Months';
  monthlyPrice: number;
  originalPrice: number;
  discountAmount: number;
  discountPercentage: number;
  finalPrice: number;
  plans: PlanPricingConfig;
}> {
  const livePlans = normalizePlanPricingConfig(params.customPlans || (await getLivePlanPricing(true)));
  const allOffers = params.customOffers || (await getAllSpecialOffers());
  const availablePackages = params.customPackages || (await getAllAvailablePackages(undefined, false));

  const offer = allOffers.find((o) => o.id === params.offerId);
  if (!offer) {
    throw new Error('The selected special offer does not exist or is no longer available.');
  }

  const nowMs = Date.now();
  const status = computeSpecialOfferStatus(offer, nowMs);
  if (status === 'Disabled') {
    throw new Error(`Special offer "${offer.name}" is currently disabled.`);
  }
  if (status === 'Hidden') {
    throw new Error(`Special offer "${offer.name}" is no longer available in the Store.`);
  }
  if (status === 'Scheduled') {
    throw new Error(`Special offer "${offer.name}" has not started yet.`);
  }
  if (status === 'Expired') {
    throw new Error(`Special offer "${offer.name}" has expired.`);
  }

  // Validate duration / durationMonths strictly matches offer duration (3 Months or 6 Months)
  if (
    (params.duration !== undefined && params.duration !== null && String(params.duration).trim() !== '') ||
    (params.durationMonths !== undefined && params.durationMonths !== null && params.durationMonths !== '')
  ) {
    const requestedMonths = parseSupportedOrderDurationMonths(params.duration, params.durationMonths);
    if (requestedMonths !== offer.duration_months) {
      throw new Error(
        `Invalid duration "${String(params.duration ?? params.durationMonths)}" for special offer "${offer.name}". This offer requires a ${offer.duration_months}-month duration.`
      );
    }
  }

  // Check package eligibility and active status
  const matchedPkg =
    availablePackages.find((p) => {
      const ids = getAllIdentifiersForPackage(p.id, p.name, [p.templateId, ...(p.aliases || [])]);
      return (
        (params.packageId && ids.has(String(params.packageId).trim().toLowerCase())) ||
        (params.packageName && ids.has(String(params.packageName).trim().toLowerCase()))
      );
    }) ||
    findCanonicalPackage(params.packageId) ||
    findCanonicalPackage(params.packageName);

  if (!matchedPkg || matchedPkg.enabled === false) {
    throw new Error('The selected VPN package is inactive or unavailable for this special offer.');
  }

  if (
    !specialOfferAppliesToPackage(offer, matchedPkg.id, matchedPkg.name, [
      params.packageId,
      params.packageName,
      matchedPkg.templateId,
      ...(matchedPkg.aliases || []),
    ])
  ) {
    throw new Error(
      `Package "${matchedPkg.name}" is not eligible for special offer "${offer.name}".`
    );
  }

  // Calculate normal total using the package's current monthly price multiplied by offer duration (3 or 6).
  // Never apply an existing 1-month discount twice.
  const baseRes = getBaseOriginalPriceWithConfig(livePlans, {
    packageId: matchedPkg.id,
    packageName: matchedPkg.name,
    category: params.category || matchedPkg.category,
    packageType: params.packageType,
    type: params.type,
    dataLimit: params.dataLimit,
    tierId: params.tierId,
    planId: params.planId,
    monthlyQuotaGb: params.monthlyQuotaGb,
    duration: '1 Month',
    strictValidation: true,
  });
  const monthlyPrice = baseRes.originalPrice;

  const originalTotalPrice = Math.round(monthlyPrice * offer.duration_months);
  const promotionalPrice = Math.round(Number(offer.promotional_price));
  if (!Number.isFinite(promotionalPrice) || promotionalPrice < 1) {
    throw new Error(`Special offer "${offer.name}" has an invalid promotional price. Minimum price is LKR 1.`);
  }
  const discountAmount = Math.max(0, originalTotalPrice - promotionalPrice);
  const discountPercentage =
    originalTotalPrice > 0
      ? Math.min(99, Math.max(0, Math.round((discountAmount / originalTotalPrice) * 100)))
      : 0;

  const totalQuotaGb =
    baseRes.tierInfo.monthlyQuotaGb !== null ? baseRes.tierInfo.monthlyQuotaGb * offer.duration_months : null;
  const totalQuotaBytes =
    baseRes.tierInfo.monthlyQuotaGb !== null
      ? convertMonthlyGbToSafeBytes(baseRes.tierInfo.monthlyQuotaGb, offer.duration_months).totalBytes
      : 0;

  return {
    offer,
    packageId: matchedPkg.id,
    packageName: matchedPkg.name,
    tierId: baseRes.tierInfo.tierId,
    tierKey: baseRes.tierInfo.tierKey,
    packageType: baseRes.tierInfo.packageTypeLabel,
    dataLimit: baseRes.tierInfo.dataLimitLabel,
    quotaMode: baseRes.tierInfo.quotaMode,
    monthlyQuotaGb: baseRes.tierInfo.monthlyQuotaGb,
    totalQuotaGb,
    totalQuotaBytes,
    durationMonths: offer.duration_months,
    durationLabel: offer.duration_months === 6 ? '6 Months' : '3 Months',
    monthlyPrice,
    originalPrice: originalTotalPrice,
    discountAmount,
    discountPercentage,
    finalPrice: promotionalPrice,
    plans: livePlans,
  };
}

/**
 * Authoritatively validates VPN renewal pricing and duration (1 Month, 3-Month Offer, or 6-Month Offer).
 * - Retrieves the latest active offer price and package prices from Supabase.
 * - Validates selected duration (1, 3, or 6 months) and VPN package/account eligibility.
 * - Prevents frontend price manipulation and duplicate discounts (never applies 1-month discounts to 3/6 month offers).
 */
function parseOrderPaymentExtraJson(rawPaymentMethod: unknown): Record<string, any> {
  if (!rawPaymentMethod) return {};
  if (typeof rawPaymentMethod === 'object') return rawPaymentMethod as Record<string, any>;
  const trimmed = String(rawPaymentMethod).trim();
  if (!trimmed.startsWith('{')) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolvePackageTypeCategorySignal(raw?: string | null): 'SIM' | 'ROUTER' | null {
  const val = String(raw || '').trim().toLowerCase();
  if (!val) return null;
  const hasRouter = hasRouterAccountHint(val) || val === 'router_unlimited' || val === 'routerunlimited';
  const hasSim =
    val.includes('sim') ||
    val === 'sim_50' ||
    val === 'sim_100' ||
    val === 'sim_200' ||
    val === 'sim_unlimited' ||
    hasFinite100GbHint(val);
  if (hasRouter && hasSim) {
    throw new RenewalPackageCategoryConflictError(
      `Conflicting package type category metadata "${raw}".`
    );
  }
  if (hasRouter) return 'ROUTER';
  if (hasSim) return 'SIM';
  return null;
}

export async function verifyRenewalCheckoutPrice(params: {
  durationMonths?: unknown;
  duration?: unknown;
  offerId?: string | null;
  packageId?: string | null;
  packageName?: string | null;
  configName?: string | null;
  remark?: string | null;
  dataLimit?: string | null;
  planId?: string | null;
  tierId?: string | null;
  planName?: string | null;
  category?: string | null;
  packageType?: string | null;
  monthlyQuotaGb?: number | string | null;
  vpnAccountUuid?: string | null;
  vpnAccountId?: string | null;
  dbClient?: any;
  customPlans?: PlanPricingConfig;
  customPricing?: PlanPricingConfig;
  customOffers?: SpecialOfferRecord[];
  customPackages?: StorePackageDefinition[];
  customDiscounts?: any[];
}): Promise<{
  durationMonths: SupportedOrderDurationMonths;
  durationLabel: '1 Month' | '2 Months' | '3 Months' | '4 Months' | '6 Months' | '12 Months';
  packageId: string;
  packageName: string;
  planId: CanonicalTierId;
  tierKey: CanonicalTierKey;
  planName: string;
  category: 'SIM' | 'ROUTER';
  packageType: StorePackageTypeLabel;
  dataLimit: string;
  quotaMode: 'finite' | 'unlimited';
  monthlyQuotaGb: number | null;
  totalQuotaGb: number | null;
  totalQuotaBytes: number;
  monthlyPrice: number;
  originalPrice: number;
  discountAmount: number;
  discountPercentage: number;
  finalPrice: number;
  isSpecialOffer: boolean;
  appliedOffer: SpecialOfferRecord | null;
  appliedDiscount: any | null;
  plans: PlanPricingConfig;
}> {
  const durationMonths = parseSupportedOrderDurationMonths(params.duration, params.durationMonths);
  const durationLabel = (
    durationMonths === 1 ? '1 Month' : `${durationMonths} Months`
  ) as '1 Month' | '2 Months' | '3 Months' | '4 Months' | '6 Months' | '12 Months';

  const effectiveCustomPlans = params.customPlans || params.customPricing;
  const effectivePlanId = String(params.planId || params.tierId || '').trim() || null;

  const [rawLivePlans, availablePackages] = await Promise.all([
    effectiveCustomPlans ? Promise.resolve(effectiveCustomPlans) : getLivePlanPricing(true),
    params.customPackages ? Promise.resolve(params.customPackages) : getAllAvailablePackages(undefined, false),
  ]);
  const livePlans = normalizePlanPricingConfig(rawLivePlans);

  // 1. Validate submitted renewal tier & category fields for internal consistency BEFORE combining with account records
  const submittedPlanIdRaw = String(effectivePlanId || '').trim().toLowerCase();
  let submittedPlanIdCategory: 'SIM' | 'ROUTER' | null = null;
  if (submittedPlanIdRaw) {
    if (submittedPlanIdRaw === 'router_unlimited' || submittedPlanIdRaw === 'routerunlimited') {
      submittedPlanIdCategory = 'ROUTER';
    } else if (
      submittedPlanIdRaw === 'sim_50' ||
      submittedPlanIdRaw === 'sim50' ||
      submittedPlanIdRaw === 'sim_100' ||
      submittedPlanIdRaw === 'sim100' ||
      submittedPlanIdRaw === 'sim_200' ||
      submittedPlanIdRaw === 'sim200' ||
      submittedPlanIdRaw === 'sim_unlimited' ||
      submittedPlanIdRaw === 'simunlimited'
    ) {
      submittedPlanIdCategory = 'SIM';
    } else {
      throw new RenewalPackageCategoryConflictError(
        `Unsupported or invalid renewal plan tier "${effectivePlanId}".`
      );
    }
  }

  let submittedExplicitCategory: 'SIM' | 'ROUTER' | null = null;
  if (params.category !== undefined && params.category !== null && String(params.category).trim() !== '') {
    submittedExplicitCategory = normalizeExplicitVpnCategory(params.category);
    if (!submittedExplicitCategory) {
      throw new RenewalPackageCategoryConflictError(
        `Invalid renewal package category "${params.category}".`
      );
    }
  }

  const submittedPackageTypeCategory = resolvePackageTypeCategorySignal(params.packageType);

  let submittedPlanNameTierCategory: 'SIM' | 'ROUTER' | null = null;
  if (params.planName) {
    const planNameStr = String(params.planName).trim();
    const planNamePkg = resolveAuthoritativePackageCandidate(planNameStr, availablePackages);
    const planNameTypeSig = resolvePackageTypeCategorySignal(planNameStr);
    if (planNamePkg && planNameTypeSig && planNamePkg.category !== planNameTypeSig) {
      throw new RenewalPackageCategoryConflictError(
        `Conflicting package and tier metadata in renewal plan "${params.planName}".`
      );
    }
    submittedPlanNameTierCategory = planNameTypeSig || planNamePkg?.category || null;
  }

  const submittedCanonicalPkg =
    resolveAuthoritativePackageCandidate(params.packageId, availablePackages) ||
    resolveAuthoritativePackageCandidate(params.packageName, availablePackages) ||
    null;

  // Detect contradictions among customer-submitted renewal fields themselves
  const submittedCategories = new Set<'SIM' | 'ROUTER'>();
  if (submittedPlanIdCategory) submittedCategories.add(submittedPlanIdCategory);
  if (submittedExplicitCategory) submittedCategories.add(submittedExplicitCategory);
  if (submittedPackageTypeCategory) submittedCategories.add(submittedPackageTypeCategory);
  if (submittedPlanNameTierCategory) submittedCategories.add(submittedPlanNameTierCategory);
  if (submittedCanonicalPkg) submittedCategories.add(submittedCanonicalPkg.category);

  if (submittedCategories.size > 1) {
    throw new RenewalPackageCategoryConflictError(
      'Conflicting SIM and Router renewal package metadata submitted. Please refresh and select a compatible renewal tier.'
    );
  }

  // 2. Independently determine original account category from DB records (never influenced by submitted tier fields)
  let dbPackageId: string | null = null;
  let dbPackageName: string | null = null;
  let dbConfigName: string | null = null;
  let dbPackageType: string | null = null;
  let dbRemark: string | null = null;
  let dbDataLimit: string | null = null;
  let dbMatchedPkg: StorePackageDefinition | null = null;
  let dbAuthoritativeCategory: 'SIM' | 'ROUTER' | null = null;

  const requestedUuid = String(params.vpnAccountUuid || '').trim();
  const requestedAccountId = String(params.vpnAccountId || '').trim();

  if (requestedUuid || requestedAccountId) {
    const db = params.dbClient || getDbClient();

    let accById: any = null;
    if (requestedAccountId) {
      const { data, error } = await db
        .from('vpn_accounts')
        .select('id, user_id, order_id, email, remark, uuid, data_limit, total_bytes')
        .eq('id', requestedAccountId)
        .maybeSingle();
      if (error) {
        throw new Error('Unable to verify the selected VPN account record.');
      }
      accById = data || null;
    }

    const effectiveUuid = requestedUuid || String(accById?.uuid || '').trim();

    let cfgRow: any = null;
    let accByUuid: any = null;
    let ordRow: any = null;

    if (effectiveUuid) {
      const [cfgRes, accUuidRes, ordRes] = await Promise.all([
        db
          .from('vpn_configs')
          .select('id, customer_uid, order_id, package_name, package_type, config_name, data_limit, uuid')
          .eq('uuid', effectiveUuid)
          .maybeSingle(),
        db
          .from('vpn_accounts')
          .select('id, user_id, order_id, email, remark, uuid, data_limit, total_bytes')
          .eq('uuid', effectiveUuid)
          .maybeSingle(),
        db
          .from('orders')
          .select('id, order_id, customer_id, email, package_name, template_id, client_uuid, payment_method')
          .eq('client_uuid', effectiveUuid)
          .maybeSingle(),
      ]);

      if (cfgRes.error || accUuidRes.error || ordRes.error) {
        throw new Error('Unable to verify the original VPN account package category.');
      }

      cfgRow = cfgRes.data || null;
      accByUuid = accUuidRes.data || null;
      ordRow = ordRes.data || null;
    }

    if (accById && accByUuid && String(accById.id) !== String(accByUuid.id)) {
      throw new RenewalPackageCategoryConflictError(
        'Selected VPN account ID and UUID do not refer to the same VPN account.'
      );
    }
    if (
      accById?.uuid &&
      requestedUuid &&
      String(accById.uuid).trim().toLowerCase() !== requestedUuid.toLowerCase()
    ) {
      throw new RenewalPackageCategoryConflictError(
        'Selected VPN account UUID does not match the account record.'
      );
    }

    const accRow = accByUuid || accById;

    let linkedOrder: any = null;
    const orderLookupId = String(cfgRow?.order_id || accRow?.order_id || '').trim();
    if (!ordRow && orderLookupId) {
      const isUuidOrderId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderLookupId
      );
      if (isUuidOrderId) {
        const { data, error } = await db
          .from('orders')
          .select('id, order_id, customer_id, email, package_name, template_id, client_uuid, payment_method')
          .eq('id', orderLookupId)
          .maybeSingle();
        if (error) {
          throw new Error('Unable to verify the linked order package category.');
        }
        linkedOrder = data || null;
      }
      if (!linkedOrder) {
        const { data, error } = await db
          .from('orders')
          .select('id, order_id, customer_id, email, package_name, template_id, client_uuid, payment_method')
          .eq('order_id', orderLookupId)
          .maybeSingle();
        if (error) {
          throw new Error('Unable to verify the linked order package category.');
        }
        linkedOrder = data || null;
      }
    }

    const effectiveOrder = ordRow || linkedOrder;
    const orderExtra = parseOrderPaymentExtraJson(effectiveOrder?.payment_method);

    const dbEvidenceCategories = new Set<'SIM' | 'ROUTER'>();
    const dbPackageCandidates = [
      effectiveOrder?.template_id,
      orderExtra?.packageId,
      orderExtra?.package_id,
      orderExtra?.templateId,
      orderExtra?.template_id,
      cfgRow?.package_name,
      cfgRow?.config_name,
      effectiveOrder?.package_name,
      orderExtra?.packageName,
      orderExtra?.package_name,
      orderExtra?.plan,
      accRow?.remark,
    ]
      .map((s) => String(s || '').trim())
      .filter(Boolean);

    for (const dbCand of dbPackageCandidates) {
      const matched = resolveAuthoritativePackageCandidate(dbCand, availablePackages);
      if (matched) {
        dbEvidenceCategories.add(matched.category);
        if (!dbMatchedPkg) {
          dbMatchedPkg = matched;
        }
      }
    }

    const dbConfigTypeCat = resolvePackageTypeCategorySignal(cfgRow?.package_type);
    if (dbConfigTypeCat) dbEvidenceCategories.add(dbConfigTypeCat);

    const dbOrderExtraCat = normalizeExplicitVpnCategory(orderExtra?.category);
    if (dbOrderExtraCat) dbEvidenceCategories.add(dbOrderExtraCat);

    const dbOrderExtraTypeCat = resolvePackageTypeCategorySignal(orderExtra?.packageType);
    if (dbOrderExtraTypeCat) dbEvidenceCategories.add(dbOrderExtraTypeCat);

    dbDataLimit = cfgRow?.data_limit || accRow?.data_limit || null;
    const dbTotalBytes = Number(accRow?.total_bytes || 0);
    if (dbTotalBytes > 0 || hasFinite100GbHint(String(dbDataLimit || ''))) {
      dbEvidenceCategories.add('SIM');
    }

    if (accRow?.remark && !resolveAuthoritativePackageCandidate(accRow.remark, availablePackages)) {
      if (hasRouterAccountHint(accRow.remark)) {
        dbEvidenceCategories.add('ROUTER');
      } else if (hasFinite100GbHint(accRow.remark)) {
        dbEvidenceCategories.add('SIM');
      }
    }

    if (dbEvidenceCategories.size > 1) {
      throw new RenewalPackageCategoryConflictError(
        'Ambiguous or conflicting SIM/Router metadata on the existing VPN account. Cross-category renewal is blocked.'
      );
    }

    if (dbEvidenceCategories.size === 0) {
      throw new RenewalPackageCategoryConflictError(
        'Missing authoritative SIM/Router package category on the selected VPN account. Please contact support before renewing.'
      );
    }

    dbAuthoritativeCategory = Array.from(dbEvidenceCategories)[0];
    dbPackageId =
      dbMatchedPkg?.id ||
      effectiveOrder?.template_id ||
      orderExtra?.packageId ||
      orderExtra?.package_id ||
      null;
    dbPackageName =
      dbMatchedPkg?.name ||
      cfgRow?.package_name ||
      effectiveOrder?.package_name ||
      orderExtra?.packageName ||
      orderExtra?.package_name ||
      orderExtra?.plan ||
      null;
    dbConfigName = cfgRow?.config_name || cfgRow?.package_name || null;
    dbPackageType = cfgRow?.package_type || orderExtra?.packageType || null;
    dbRemark = accRow?.remark || null;

    // 3. Reject any submitted renewal tier / category / package that conflicts with original account category
    for (const subCat of submittedCategories) {
      if (subCat !== dbAuthoritativeCategory) {
        const effDbQuotas = getEffectivePackageTierQuotas(
          livePlans,
          dbMatchedPkg ? { packageId: dbMatchedPkg.id, packageName: dbMatchedPkg.name } : undefined
        );
        throw new RenewalPackageCategoryConflictError(
          dbAuthoritativeCategory === 'SIM'
            ? `Incompatible renewal tier: SIM VPN accounts can only be renewed with SIM finite (${effDbQuotas.sim50Gb}GB / ${effDbQuotas.sim100Gb}GB / ${effDbQuotas.sim200Gb}GB) or SIM Unlimited tiers, not Router Unlimited.`
            : 'Incompatible renewal tier: Router VPN accounts can only be renewed with the Router Unlimited tier, not SIM tiers.'
        );
      }
    }

    // 4. Reject same-category cross-package spoofing (e.g. submitting hutch_zoom overrides for a dialog_tiktok account)
    if (dbMatchedPkg && submittedCanonicalPkg && dbMatchedPkg.id !== submittedCanonicalPkg.id) {
      const pkgMismatchErr: any = new Error(
        `Submitted renewal package "${submittedCanonicalPkg.name}" does not match the selected VPN account's package "${dbMatchedPkg.name}".`
      );
      pkgMismatchErr.statusCode = 400;
      pkgMismatchErr.code = 'CONFLICTING_RENEWAL_PACKAGE_METADATA';
      throw pkgMismatchErr;
    }
  } else if (submittedCategories.size === 0) {
    throw new RenewalPackageCategoryConflictError(
      'Missing authoritative SIM/Router package category for renewal validation.'
    );
  }

  const effectiveAuthoritativeCategory =
    dbAuthoritativeCategory ||
    submittedCanonicalPkg?.category ||
    (submittedCategories.size === 1 ? Array.from(submittedCategories)[0] : null);

  if (!effectiveAuthoritativeCategory) {
    throw new RenewalPackageCategoryConflictError(
      'Unable to determine a compatible SIM or Router renewal category.'
    );
  }

  const resolvedPkgForValidation = dbMatchedPkg || submittedCanonicalPkg || null;

  // Validate any explicit customer-submitted tier/quota fields against live server pricing & per-package GB configuration
  if (
    effectivePlanId ||
    params.packageType ||
    params.dataLimit ||
    (params.monthlyQuotaGb !== undefined && params.monthlyQuotaGb !== null && String(params.monthlyQuotaGb).trim() !== '')
  ) {
    resolveAuthoritativeTierFromParams(livePlans, {
      category: effectiveAuthoritativeCategory,
      packageType: params.packageType || undefined,
      type: params.dataLimit || undefined,
      dataLimit: params.dataLimit || undefined,
      tierId: effectivePlanId || undefined,
      planId: effectivePlanId || undefined,
      monthlyQuotaGb: params.monthlyQuotaGb,
      matchedPackage: resolvedPkgForValidation,
      packageId: resolvedPkgForValidation?.id || dbPackageId || params.packageId || undefined,
      packageName: resolvedPkgForValidation?.name || dbPackageName || params.packageName || undefined,
      strictValidation: true,
    });
  }

  const hasExplicitOfferId = Boolean(params.offerId && String(params.offerId).trim());
  const preferSubmittedTierFields =
    Boolean(effectivePlanId) ||
    !hasExplicitOfferId ||
    hasFinite100GbHint(String(params.packageType || params.dataLimit || ''));

  const resolved = resolveVpnAccountPackage(
    {
      packageId: dbMatchedPkg?.id || dbPackageId || params.packageId,
      packageName: dbMatchedPkg?.name || dbPackageName || params.packageName,
      configName: dbConfigName || params.configName || dbPackageName,
      remark: dbRemark || params.remark,
      dataLimit: preferSubmittedTierFields ? (params.dataLimit || dbDataLimit) : (dbDataLimit || params.dataLimit),
      planId: effectivePlanId,
      planName: params.planName,
      category: effectiveAuthoritativeCategory,
      packageType: preferSubmittedTierFields ? (params.packageType || dbPackageType) : (dbPackageType || params.packageType),
    },
    availablePackages,
    livePlans
  );

  if (resolved.category !== effectiveAuthoritativeCategory) {
    throw new RenewalPackageCategoryConflictError(
      'Resolved renewal package category conflicts with the authoritative VPN account category.'
    );
  }

  const totalQuotaGb =
    resolved.monthlyQuotaGb !== null ? resolved.monthlyQuotaGb * durationMonths : null;
  const totalQuotaBytes =
    resolved.monthlyQuotaGb !== null
      ? convertMonthlyGbToSafeBytes(resolved.monthlyQuotaGb, durationMonths).totalBytes
      : 0;

  // Standard Multi-Month Renewal (1, 2, 3, 4, 6, or 12 months when offerId is not selected):
  // Uses authoritative monthly price * months + at most one active single discount (never Special Offers).
  if (!hasExplicitOfferId) {
    const { calculateVerifiedOrderPrice } = await import('./discountService.js');
    const verifiedStandard = await calculateVerifiedOrderPrice({
      packageId: resolved.canonicalPackageId,
      packageName: resolved.canonicalPackageName,
      category: resolved.category,
      packageType: resolved.packageType,
      dataLimit: resolved.dataLimit,
      tierId: resolved.planId,
      planId: resolved.planId,
      monthlyQuotaGb: resolved.monthlyQuotaGb,
      duration: durationLabel,
      durationMonths,
      customPlans: livePlans,
      customDiscounts: params.customDiscounts,
      customPackages: params.customPackages,
    });

    const monthlyPrice = Math.max(1, Math.round(verifiedStandard.originalPrice / durationMonths));

    return {
      durationMonths,
      durationLabel,
      packageId: resolved.canonicalPackageId,
      packageName: resolved.canonicalPackageName,
      planId: resolved.planId,
      tierKey: resolved.tierKey,
      planName: resolved.packageType,
      category: resolved.category,
      packageType: resolved.packageType,
      dataLimit: resolved.dataLimit,
      quotaMode: resolved.quotaMode,
      monthlyQuotaGb: resolved.monthlyQuotaGb,
      totalQuotaGb,
      totalQuotaBytes,
      monthlyPrice,
      originalPrice: verifiedStandard.originalPrice,
      discountAmount: verifiedStandard.discountAmount,
      discountPercentage: verifiedStandard.discountPercentage,
      finalPrice: verifiedStandard.finalPrice,
      isSpecialOffer: false,
      appliedOffer: null,
      appliedDiscount: verifiedStandard.appliedDiscount,
      plans: livePlans,
    };
  }

  // Explicit 3-Month or 6-Month Special Offer Renewal
  if (durationMonths !== 3 && durationMonths !== 6) {
    throw new Error(
      `Invalid special offer renewal duration (${durationMonths} months). Special offers only apply to 3-Month or 6-Month renewals.`
    );
  }
  const allOffers = params.customOffers || (await getAllSpecialOffers());
  const nowMs = Date.now();

  let targetOffer: SpecialOfferRecord | undefined;

  const offerMatchExtraIds = [
    dbPackageId,
    dbPackageName,
    ...(dbMatchedPkg ? [] : [params.packageId, params.packageName]),
    resolved.matchedPackage?.templateId,
    ...(resolved.matchedPackage?.aliases || []),
  ];

  if (params.offerId) {
    targetOffer = allOffers.find((o) => o.id === params.offerId);
    if (!targetOffer) {
      throw new Error('The selected special offer does not exist or has been removed.');
    }
    const status = computeSpecialOfferStatus(targetOffer, nowMs);
    if (status === 'Disabled') {
      throw new Error(`Special offer "${targetOffer.name}" is currently disabled and cannot be used for renewal.`);
    }
    if (status === 'Hidden') {
      throw new Error(`Special offer "${targetOffer.name}" is hidden and no longer available for renewal.`);
    }
    if (status === 'Scheduled') {
      throw new Error(`Special offer "${targetOffer.name}" has not started yet.`);
    }
    if (status === 'Expired') {
      throw new Error(`Special offer "${targetOffer.name}" has expired and cannot be used for renewal.`);
    }
    if (targetOffer.duration_months !== durationMonths) {
      throw new Error(
        `Duration mismatch: Special offer "${targetOffer.name}" is for ${targetOffer.duration_months} months, not ${durationMonths} months.`
      );
    }
  } else {
    // Find best matching active & visible offer for this duration and package
    const matchingOffers = allOffers.filter(
      (o) =>
        isSpecialOfferActiveAndVisible(o, nowMs) &&
        o.duration_months === durationMonths &&
        specialOfferAppliesToPackage(
          o,
          resolved.canonicalPackageId,
          resolved.canonicalPackageName,
          offerMatchExtraIds,
          availablePackages
        )
    );
    if (matchingOffers.length === 0) {
      throw new Error(
        `No active ${durationMonths}-month special offer is available for "${resolved.canonicalPackageName}".`
      );
    }
    matchingOffers.sort((a, b) => a.promotional_price - b.promotional_price);
    targetOffer = matchingOffers[0];
  }

  // Verify package & account eligibility against targetOffer
  if (
    !specialOfferAppliesToPackage(
      targetOffer,
      resolved.canonicalPackageId,
      resolved.canonicalPackageName,
      offerMatchExtraIds,
      availablePackages
    )
  ) {
    throw new Error(
      `VPN package "${resolved.canonicalPackageName}" is not eligible for special offer "${targetOffer.name}".`
    );
  }

  if (resolved.matchedPackage && resolved.matchedPackage.enabled === false) {
    throw new Error(`VPN package "${resolved.matchedPackage.name}" is currently disabled.`);
  }

  // Calculate normal total using authoritative 1-month base price * durationMonths.
  // Never apply an existing 1-month discount twice on top of a Special Offer.
  const { originalPrice: monthlyPrice } = getBaseOriginalPriceWithConfig(livePlans, {
    packageId: resolved.canonicalPackageId,
    packageName: resolved.canonicalPackageName,
    category: resolved.category,
    packageType: resolved.packageType,
    dataLimit: resolved.dataLimit,
    tierId: resolved.planId,
    planId: resolved.planId,
    monthlyQuotaGb: resolved.monthlyQuotaGb,
    duration: '1 Month',
  });

  const originalTotalPrice = Math.round(monthlyPrice * durationMonths);
  const promotionalPrice = Math.round(Number(targetOffer.promotional_price));
  if (!Number.isFinite(promotionalPrice) || promotionalPrice < 1) {
    throw new Error(`Special offer "${targetOffer.name}" has an invalid promotional price. Minimum price is LKR 1.`);
  }
  const discountAmount = Math.max(0, originalTotalPrice - promotionalPrice);
  const discountPercentage =
    originalTotalPrice > 0
      ? Math.min(99, Math.max(0, Math.round((discountAmount / originalTotalPrice) * 100)))
      : 0;

  return {
    durationMonths,
    durationLabel,
    packageId: resolved.canonicalPackageId,
    packageName: resolved.canonicalPackageName,
    planId: resolved.planId,
    tierKey: resolved.tierKey,
    planName: resolved.packageType,
    category: resolved.category,
    packageType: resolved.packageType,
    dataLimit: resolved.dataLimit,
    quotaMode: resolved.quotaMode,
    monthlyQuotaGb: resolved.monthlyQuotaGb,
    totalQuotaGb,
    totalQuotaBytes,
    monthlyPrice,
    originalPrice: originalTotalPrice,
    discountAmount,
    discountPercentage,
    finalPrice: promotionalPrice,
    isSpecialOffer: true,
    appliedOffer: targetOffer,
    appliedDiscount: null,
    plans: livePlans,
  };
}

