import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { supabase, supabaseAdmin, getAuthenticatedSupabase } from '../../lib/supabase.js';

export type DiscountStatus = 'Active' | 'Scheduled' | 'Expired' | 'Disabled';
export type DiscountType = 'fixed' | 'percentage';

export interface DiscountRecord {
  id: string;
  name: string;
  description: string;
  discount_type?: DiscountType;
  discount_amount: number; // Fixed LKR amount when discount_type === 'fixed', or percentage (1-100) when discount_type === 'percentage'
  discount_percentage?: number | null;
  package_ids: string[]; // Specific package IDs, or ['*'] / ['all'] for all packages
  start_date: string | null;
  end_date: string | null;
  is_active: boolean;
  banner_text?: string | null;
  badge_text?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PackageVariantOption {
  id: string;
  label: string;
  packageName: string;
}

export const DEFAULT_AIRTEL_VARIANTS: PackageVariantOption[] = [
  { id: 'airtel_148', label: 'AIRTEL 148', packageName: 'AIRTEL 148' },
  { id: 'airtel_498', label: 'AIRTEL 498', packageName: 'AIRTEL 498' },
  { id: 'airtel_909', label: 'AIRTEL 909', packageName: 'AIRTEL 909' },
];

export const AIRTEL_VARIANT_SLUGS = new Set(['airtel_148', 'airtel_498', 'airtel_909']);

export type CanonicalTierId = 'sim_50' | 'sim_100' | 'sim_200' | 'sim_unlimited' | 'router_unlimited';
export type CanonicalTierKey = 'sim50' | 'sim100' | 'sim200' | 'simUnlimited' | 'routerUnlimited';
export type FiniteSimTierKey = 'sim50' | 'sim100' | 'sim200';
export type StorePackageTypeLabel =
  | 'SIM 50GB'
  | 'SIM 100GB'
  | 'SIM 200GB'
  | 'SIM Unlimited'
  | 'Router Unlimited'
  | string;

export interface EffectivePackageTierQuotas {
  sim50Gb: number;
  sim100Gb: number;
  sim200Gb: number;
  hasOverrides: boolean;
  overrides: Partial<Record<FiniteSimTierKey, number>>;
}

export const MIN_PACKAGE_PRICE_LKR = 1;
export const MAX_PACKAGE_PRICE_LKR = 500000;
export const MIN_FINITE_QUOTA_GB = 1;
export const MAX_FINITE_QUOTA_GB = 10000;
export const BYTES_PER_GB = 1024 * 1024 * 1024;
export const SUPPORTED_ORDER_DURATIONS = [1, 2, 3, 4, 6, 12] as const;
export type SupportedOrderDurationMonths = (typeof SUPPORTED_ORDER_DURATIONS)[number];
const ALLOWED_ORDER_DURATION_SET = new Set<number>(SUPPORTED_ORDER_DURATIONS);

export function isSupportedOrderDurationMonths(val: unknown): val is SupportedOrderDurationMonths {
  return typeof val === 'number' && Number.isSafeInteger(val) && ALLOWED_ORDER_DURATION_SET.has(val);
}

export interface StorePackageDefinition {
  id: string;
  name: string;
  category: 'SIM' | 'ROUTER';
  packageType: StorePackageTypeLabel;
  tierKey: CanonicalTierKey;
  basePrice: number;
  templateId?: string;
  aliases?: string[];
  enabled?: boolean;
  variants?: PackageVariantOption[];
  packageQuotas?: EffectivePackageTierQuotas;
}

export interface PlanPricingConfig {
  sim50?: number;
  sim100: number;
  sim200?: number;
  simUnlimited: number;
  routerUnlimited: number;
  sim50Gb?: number;
  sim100Gb?: number;
  sim200Gb?: number;
  simStartingPrice?: number;
  packagePrices?: Record<string, number>;
  packageQuotas?: Record<string, number>;
}

export const DEFAULT_PLAN_PRICING: PlanPricingConfig = {
  sim50: 150,
  sim100: 250,
  sim200: 300,
  simUnlimited: 400,
  routerUnlimited: 600,
  sim50Gb: 50,
  sim100Gb: 100,
  sim200Gb: 200,
  simStartingPrice: 150,
  packagePrices: {},
  packageQuotas: {},
};

function makePricingValidationError(message: string, code: string = 'INVALID_PRICING_CONFIG', statusCode = 400): Error {
  const err: any = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

export function validateSafePackagePriceLkr(raw: unknown, label: string): number {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '' || Array.isArray(raw) || typeof raw === 'object') {
    throw makePricingValidationError(
      `${label} price must be a valid number between LKR ${MIN_PACKAGE_PRICE_LKR} and LKR ${MAX_PACKAGE_PRICE_LKR}.`,
      'INVALID_PACKAGE_PRICE'
    );
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_PACKAGE_PRICE_LKR || num > MAX_PACKAGE_PRICE_LKR) {
    throw makePricingValidationError(
      `${label} price must be between LKR ${MIN_PACKAGE_PRICE_LKR} and LKR ${MAX_PACKAGE_PRICE_LKR}.`,
      'INVALID_PACKAGE_PRICE'
    );
  }
  const rounded = Math.round(num);
  if (!Number.isSafeInteger(rounded) || rounded < MIN_PACKAGE_PRICE_LKR) {
    throw makePricingValidationError(`${label} price must be a positive integer.`, 'INVALID_PACKAGE_PRICE');
  }
  return rounded;
}

export function validateSafeFiniteQuotaGb(raw: unknown, label: string): number {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || raw === '' || Array.isArray(raw) || typeof raw === 'object') {
    throw makePricingValidationError(
      `${label} GB allowance must be a positive integer between ${MIN_FINITE_QUOTA_GB} GB and ${MAX_FINITE_QUOTA_GB} GB.`,
      'INVALID_QUOTA_METADATA'
    );
  }
  const num = typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim()) : Number(raw);
  if (
    !Number.isFinite(num) ||
    !Number.isInteger(num) ||
    !Number.isSafeInteger(num) ||
    num < MIN_FINITE_QUOTA_GB ||
    num > MAX_FINITE_QUOTA_GB
  ) {
    throw makePricingValidationError(
      `${label} GB allowance must be a whole positive integer between ${MIN_FINITE_QUOTA_GB} GB and ${MAX_FINITE_QUOTA_GB} GB (finite packages cannot be 0 or Unlimited).`,
      'INVALID_QUOTA_METADATA'
    );
  }
  return num;
}

export function convertMonthlyGbToSafeBytes(
  monthlyGbRaw: unknown,
  durationMonthsRaw: unknown = 1
): {
  monthlyGb: number;
  durationMonths: number;
  totalGb: number;
  totalBytes: number;
} {
  const monthlyGb = validateSafeFiniteQuotaGb(monthlyGbRaw, 'Monthly finite data quota');
  const durationMonths = Number(durationMonthsRaw);
  if (
    !Number.isFinite(durationMonths) ||
    !Number.isInteger(durationMonths) ||
    durationMonths < 1 ||
    durationMonths > 12
  ) {
    throw makePricingValidationError(
      `Invalid subscription duration (${String(durationMonthsRaw)} months). Duration must be an integer between 1 and 12 months.`,
      'INVALID_ORDER_DURATION'
    );
  }
  const totalGb = monthlyGb * durationMonths;
  const totalBytes = totalGb * BYTES_PER_GB;
  if (!Number.isFinite(totalBytes) || !Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
    throw makePricingValidationError('Computed quota byte entitlement exceeds safe integer bounds.', 'QUOTA_OVERFLOW');
  }
  return {
    monthlyGb,
    durationMonths,
    totalGb,
    totalBytes,
  };
}

export type NormalizedPlanPricingConfig = Required<
  Omit<PlanPricingConfig, 'packagePrices' | 'packageQuotas' | 'simStartingPrice'>
> & {
  simStartingPrice: number;
  packagePrices: Record<string, number>;
  packageQuotas: Record<string, number>;
};

export function normalizePlanPricingConfig(
  raw?: Partial<PlanPricingConfig> | null
): NormalizedPlanPricingConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const parsePrice = (val: unknown, fallback: number): number => {
    const n = Number(val);
    return Number.isFinite(n) && n >= MIN_PACKAGE_PRICE_LKR && n <= MAX_PACKAGE_PRICE_LKR
      ? Math.round(n)
      : fallback;
  };
  const parseGb = (val: unknown, fallback: number): number => {
    const n = Number(val);
    return Number.isFinite(n) && Number.isInteger(n) && n >= MIN_FINITE_QUOTA_GB && n <= MAX_FINITE_QUOTA_GB
      ? n
      : fallback;
  };

  const sim50 = parsePrice(src.sim50, DEFAULT_PLAN_PRICING.sim50!);
  const sim100 = parsePrice(src.sim100, DEFAULT_PLAN_PRICING.sim100);
  const sim200 = parsePrice(src.sim200, DEFAULT_PLAN_PRICING.sim200!);
  const simUnlimited = parsePrice(src.simUnlimited, DEFAULT_PLAN_PRICING.simUnlimited);
  const routerUnlimited = parsePrice(src.routerUnlimited, DEFAULT_PLAN_PRICING.routerUnlimited);
  const sim50Gb = parseGb(src.sim50Gb, DEFAULT_PLAN_PRICING.sim50Gb!);
  const sim100Gb = parseGb(src.sim100Gb, DEFAULT_PLAN_PRICING.sim100Gb!);
  const sim200Gb = parseGb(src.sim200Gb, DEFAULT_PLAN_PRICING.sim200Gb!);
  const minSimPrice = Math.min(sim50, sim100, sim200, simUnlimited);
  const rawStarting = Number(src.simStartingPrice);
  const simStartingPrice =
    Number.isFinite(rawStarting) && rawStarting >= MIN_PACKAGE_PRICE_LKR && rawStarting <= MAX_PACKAGE_PRICE_LKR
      ? Math.round(rawStarting)
      : minSimPrice;

  const packageQuotas: Record<string, number> = {};
  if (src.packageQuotas && typeof src.packageQuotas === 'object') {
    for (const [k, v] of Object.entries(src.packageQuotas)) {
      if (typeof v === 'boolean' || v === null || v === undefined || (v as unknown) === '') continue;
      const n = Number(v);
      if (Number.isFinite(n) && Number.isInteger(n) && n >= MIN_FINITE_QUOTA_GB && n <= MAX_FINITE_QUOTA_GB) {
        const cleanK = String(k || '').trim();
        const colonIdx = cleanK.indexOf(':');
        if (colonIdx > 0) {
          const pkgPart = cleanK.slice(0, colonIdx).trim();
          const tierPart = cleanK.slice(colonIdx + 1).trim().toLowerCase().replace(/[\s-]+/g, '_');
          const normTier: FiniteSimTierKey | null =
            tierPart === 'sim50' || tierPart === 'sim_50'
              ? 'sim50'
              : tierPart === 'sim100' || tierPart === 'sim_100'
              ? 'sim100'
              : tierPart === 'sim200' || tierPart === 'sim_200'
              ? 'sim200'
              : null;
          if (normTier) {
            const slug = pkgPart.toLowerCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
            if (slug) {
              packageQuotas[`${slug}:${normTier}`] = n;
            }
            packageQuotas[`${pkgPart}:${normTier}`] = n;
          }
        }
      }
    }
  }

  return {
    sim50,
    sim100,
    sim200,
    simUnlimited,
    routerUnlimited,
    sim50Gb,
    sim100Gb,
    sim200Gb,
    simStartingPrice,
    packagePrices: src.packagePrices && typeof src.packagePrices === 'object' ? { ...src.packagePrices } : {},
    packageQuotas,
  };
}

export const DEFAULT_STORE_PACKAGES: StorePackageDefinition[] = [
  // SIM 100GB Packages
  {
    id: 'hutch_zoom',
    name: 'HUTCH ZOOM',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: '4ad3ae7e-5568-475b-8423-5275319bc76e',
    aliases: [
      'hutch_zoom',
      'hutch zoom',
      'hutch zoom package',
      'hutch_zoom_package',
      '4ad3ae7e-5568-475b-8423-5275319bc76e',
    ],
  },
  {
    id: 'dialog_tiktok',
    name: 'DIALOG TIKTOK',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: '056e852b-a813-4655-95de-eac6899c606a',
    aliases: [
      'dialog_tiktok',
      'dialog tiktok',
      'dialog tiktok package',
      'dialog_tiktok_package',
      '056e852b-a813-4655-95de-eac6899c606a',
    ],
  },
  {
    id: 'dialog_zoom_224',
    name: 'DIALOG ZOOM 224',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: '3085ff4c-3c00-4cf0-946c-d04245a29f21',
    aliases: [
      'dialog_zoom_224',
      'dialog zoom 224',
      'dialog zoom 224 package',
      'dialog_zoom_224_package',
      '3085ff4c-3c00-4cf0-946c-d04245a29f21',
    ],
  },
  {
    id: 'dialog_social',
    name: 'DIALOG SOCIAL',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: 'a5f6bd79-7e70-4bf9-bc61-2ae4d8dc90bb',
    aliases: [
      'dialog_social',
      'dialog social',
      'dialog social media',
      'dialog_social_media',
      'dialog social package',
      'a5f6bd79-7e70-4bf9-bc61-2ae4d8dc90bb',
    ],
  },
  // SIM Unlimited Packages
  {
    id: 'mobitel_zoom',
    name: 'MOBITEL ZOOM',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    templateId: 'b642373f-a4a1-4cb6-8a9b-b64eda3bba6d',
    aliases: [
      'mobitel_zoom',
      'mobitel zoom',
      'mobitel zoom 224',
      'mobitel_zoom_224',
      'mobitel zoom package',
      'b642373f-a4a1-4cb6-8a9b-b64eda3bba6d',
    ],
  },
  {
    id: 'airtel_social',
    name: 'AIRTEL SOCIAL 148/498/909',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: 'fe0dc35d-d565-48a3-9b80-a51487e71602',
    aliases: [
      'airtel_social',
      'airtel social 148/498/909',
      'airtel_social_148/498/909',
      'airtel_social_148_498_909',
      'airtel social',
      'airtel social package',
      'airtel_social_package',
      'airtel',
      'airtel package',
      'airtel_package',
      'airtel_148',
      'airtel 148',
      'airtel 148 package',
      'airtel_148_package',
      'airtel_498',
      'airtel 498',
      'airtel 498 package',
      'airtel_498_package',
      'airtel_909',
      'airtel 909',
      'airtel 909 package',
      'airtel_909_package',
      'fe0dc35d-d565-48a3-9b80-a51487e71602',
      'a1480000-d565-48a3-9b80-a51487e70148',
      'a4980000-d565-48a3-9b80-a51487e70498',
      'a9090000-d565-48a3-9b80-a51487e70909',
    ],
  },
  {
    id: 'airtel_tiktok',
    name: 'AIRTEL TIKTOK',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    templateId: 'a71ef0dc-35d0-48a3-9b80-a51487e71601',
    aliases: [
      'airtel_tiktok',
      'airtel tiktok',
      'airtel tiktok package',
      'airtel_tiktok_package',
      'a71ef0dc-35d0-48a3-9b80-a51487e71601',
    ],
  },
  {
    id: 'airtel_youtube',
    name: 'AIRTEL YOUTUBE',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    templateId: 'c99a78da-38c1-4170-8dd8-1a08e2a07603',
    aliases: [
      'airtel_youtube',
      'airtel youtube',
      'airtel youtube package',
      'airtel_youtube_package',
      'c99a78da-38c1-4170-8dd8-1a08e2a07603',
    ],
  },
  {
    id: 'airtel_zoom',
    name: 'AIRTEL ZOOM',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    templateId: 'dc98d60e-6d25-452c-8115-611acd0621ce',
    aliases: [
      'airtel_zoom',
      'airtel zoom',
      'airtel zoom package',
      'airtel_zoom_package',
      'dc98d60e-6d25-452c-8115-611acd0621ce',
    ],
  },
  {
    id: 'hutch_tu_299',
    name: 'HUTCH TU 299',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    aliases: ['hutch_tu_299', 'hutch tu 299', 'hutch tu 299 package'],
  },
  {
    id: 'hutch_gaming',
    name: 'HUTCH GAMING PACKAGE',
    category: 'SIM',
    packageType: 'SIM Unlimited',
    tierKey: 'simUnlimited',
    basePrice: 400,
    aliases: ['hutch_gaming', 'hutch gaming', 'hutch gaming package', 'hutch_gaming_package'],
  },
  {
    id: 'hutch_social',
    name: 'HUTCH SOCIAL',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: 'c481f92a-7b3d-4e91-8a62-9f40d1e2b315',
    aliases: [
      'hutch_social',
      'hutch social',
      'hutch social package',
      'hutch_social_package',
      'hutch social media',
      'hutch_social_media',
      'c481f92a-7b3d-4e91-8a62-9f40d1e2b315',
    ],
  },
  {
    id: 'dialog_youtube',
    name: 'DIALOG YOUTUBE',
    category: 'SIM',
    packageType: 'SIM 100GB',
    tierKey: 'sim100',
    basePrice: 250,
    templateId: 'd917e204-5c8b-4a36-9f12-7e30b8c4d921',
    aliases: [
      'dialog_youtube',
      'dialog youtube',
      'dialog youtube package',
      'dialog_youtube_package',
      'd917e204-5c8b-4a36-9f12-7e30b8c4d921',
    ],
  },
  // Router Unlimited Packages
  {
    id: 'dialog_zoom',
    name: 'DIALOG ZOOM',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    tierKey: 'routerUnlimited',
    basePrice: 600,
    templateId: '6545fdc3-f703-4173-b1d0-3dc3672ee12f',
    aliases: [
      'dialog_zoom',
      'dialog zoom',
      'dialog_router',
      'dialog router',
      'dialog router package',
      'dialog_router_package',
      'dialog zoom router',
      '6545fdc3-f703-4173-b1d0-3dc3672ee12f',
    ],
  },
  {
    id: 'slt_fiber_zoom',
    name: 'SLT FIBER ZOOM',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    tierKey: 'routerUnlimited',
    basePrice: 600,
    templateId: 'd27e7c88-0c74-4c99-b15a-07bd57a17bc1',
    aliases: [
      'slt_fiber_zoom',
      'slt fiber zoom',
      'slt fiber zoom package',
      'slt_fiber_zoom_package',
      'd27e7c88-0c74-4c99-b15a-07bd57a17bc1',
    ],
  },
  {
    id: 'slt_fiber_netflix',
    name: 'SLT FIBER NETFLIX',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    tierKey: 'routerUnlimited',
    basePrice: 600,
    templateId: '88775c59-c659-4c1b-8e3a-f5959f5afd16',
    aliases: [
      'slt_fiber_netflix',
      'slt_netflix',
      'slt fiber netflix',
      'slt netflix',
      'slt fiber netflix package',
      '88775c59-c659-4c1b-8e3a-f5959f5afd16',
    ],
  },
  {
    id: 'slt_zoom',
    name: 'SLT ZOOM',
    category: 'ROUTER',
    packageType: 'Router Unlimited',
    tierKey: 'routerUnlimited',
    basePrice: 600,
    templateId: 'ffb81e1f-9d7c-430e-a63f-ba8f2b43f53a',
    aliases: [
      'slt_zoom',
      'slt zoom',
      'slt zoom package',
      'slt_zoom_package',
      'ffb81e1f-9d7c-430e-a63f-ba8f2b43f53a',
    ],
  },
];

// Dynamic runtime registry for newly created provision_templates
const dynamicPackageRegistry = new Map<string, StorePackageDefinition>();

export function normalizePackageSlug(input?: string | null): string {
  if (!input) return '';
  return String(input)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

export function stripPackageSuffix(slug: string): string {
  return slug.replace(/_(package|media)$/i, '');
}

export function findCanonicalPackage(
  idOrName?: string | null,
  customPackages?: StorePackageDefinition[]
): StorePackageDefinition | undefined {
  if (!idOrName) return undefined;
  const raw = String(idOrName).trim().toLowerCase();
  if (!raw || raw === '*' || raw === 'all' || raw === 'all_packages') return undefined;

  const slug = normalizePackageSlug(raw);
  const strippedSlug = stripPackageSuffix(slug);

  const searchList: StorePackageDefinition[] = [
    ...DEFAULT_STORE_PACKAGES,
    ...Array.from(dynamicPackageRegistry.values()),
    ...(customPackages || []),
  ];

  // 1. Direct match on id, templateId, name, or explicit aliases
  for (const pkg of searchList) {
    if (pkg.id.toLowerCase() === raw || pkg.id.toLowerCase() === slug) return pkg;
    if (pkg.templateId && pkg.templateId.toLowerCase() === raw) return pkg;
    if (pkg.name.toLowerCase() === raw || normalizePackageSlug(pkg.name) === slug) return pkg;
    if (
      pkg.aliases?.some(
        (a) => a.toLowerCase() === raw || normalizePackageSlug(a) === slug
      )
    ) {
      return pkg;
    }
  }

  // 2. Stripped suffix match (e.g. "hutch_zoom_package" -> "hutch_zoom")
  if (strippedSlug) {
    for (const pkg of searchList) {
      if (
        pkg.id.toLowerCase() === strippedSlug ||
        stripPackageSuffix(normalizePackageSlug(pkg.name)) === strippedSlug
      ) {
        return pkg;
      }
    }
  }

  return undefined;
}

export function resolveCanonicalPackageId(idOrName?: string | null): string {
  if (!idOrName) return '';
  const raw = String(idOrName).trim();
  const lower = raw.toLowerCase();
  if (lower === '*' || lower === 'all' || lower === 'all_packages') return '*';

  const matched = findCanonicalPackage(raw);
  if (matched) return matched.id;
  return raw;
}

export function getAllIdentifiersForPackage(
  packageId?: string | null,
  packageName?: string | null,
  extraIds?: (string | null | undefined)[]
): Set<string> {
  const identifiers = new Set<string>();

  const addCandidate = (val?: string | null) => {
    if (!val) return;
    const raw = String(val).trim().toLowerCase();
    if (!raw) return;
    identifiers.add(raw);
    const slug = normalizePackageSlug(raw);
    if (slug) {
      identifiers.add(slug);
      identifiers.add(slug.replace(/_/g, ' '));
      const stripped = stripPackageSuffix(slug);
      if (stripped) {
        identifiers.add(stripped);
        identifiers.add(stripped.replace(/_/g, ' '));
      }
    }
    const matched = findCanonicalPackage(raw);
    if (matched) {
      identifiers.add(matched.id.toLowerCase());
      identifiers.add(matched.name.toLowerCase());
      identifiers.add(normalizePackageSlug(matched.name));
      if (matched.templateId) {
        identifiers.add(matched.templateId.toLowerCase());
      }
      if (matched.aliases) {
        for (const alias of matched.aliases) {
          identifiers.add(alias.toLowerCase());
          identifiers.add(normalizePackageSlug(alias));
        }
      }
    }
  };

  addCandidate(packageId);
  addCandidate(packageName);
  if (Array.isArray(extraIds)) {
    for (const extra of extraIds) {
      addCandidate(extra);
    }
  }

  return identifiers;
}

export function registerDynamicPackage(pkg: StorePackageDefinition): void {
  dynamicPackageRegistry.set(pkg.id, pkg);
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DISCOUNTS_FILE = path.join(DATA_DIR, 'discounts.json');
const SETTINGS_FALLBACK_ID = 'discounts_management';
const APP_SETTINGS_ID = 'app';

let cachedPlanPricing: { config: PlanPricingConfig; fetchedAt: number } | null = null;
const PRICING_CACHE_TTL_MS = 1500;

export function invalidatePricingCache(): void {
  cachedPlanPricing = null;
}

function getDbClient(authToken?: string) {
  if (supabaseAdmin) return supabaseAdmin;
  if (authToken) return getAuthenticatedSupabase(authToken);
  return supabase;
}

const TIER_KEY_LOOKUP: Record<string, { tierKey: CanonicalTierKey; tierId: CanonicalTierId }> = {
  sim50: { tierKey: 'sim50', tierId: 'sim_50' },
  sim_50: { tierKey: 'sim50', tierId: 'sim_50' },
  sim100: { tierKey: 'sim100', tierId: 'sim_100' },
  sim_100: { tierKey: 'sim100', tierId: 'sim_100' },
  sim200: { tierKey: 'sim200', tierId: 'sim_200' },
  sim_200: { tierKey: 'sim200', tierId: 'sim_200' },
  simunlimited: { tierKey: 'simUnlimited', tierId: 'sim_unlimited' },
  sim_unlimited: { tierKey: 'simUnlimited', tierId: 'sim_unlimited' },
  routerunlimited: { tierKey: 'routerUnlimited', tierId: 'router_unlimited' },
  router_unlimited: { tierKey: 'routerUnlimited', tierId: 'router_unlimited' },
};

const TIER_KEY_TO_ID: Record<CanonicalTierKey, CanonicalTierId> = {
  sim50: 'sim_50',
  sim100: 'sim_100',
  sim200: 'sim_200',
  simUnlimited: 'sim_unlimited',
  routerUnlimited: 'router_unlimited',
};

function parsePackagePriceKey(rawKey: string): {
  cleanKey: string;
  pkgRaw: string;
  pkgSlug: string;
  pkgCanonical: string;
  tierKey: CanonicalTierKey | null;
  tierId: CanonicalTierId | null;
} {
  const cleanKey = String(rawKey || '').trim();
  const colonIdx = cleanKey.indexOf(':');
  const pkgRaw = colonIdx >= 0 ? cleanKey.slice(0, colonIdx).trim() : cleanKey;
  const tierRaw =
    colonIdx >= 0 ? cleanKey.slice(colonIdx + 1).trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const pkgSlug = normalizePackageSlug(pkgRaw);
  const isAirtelVariant = AIRTEL_VARIANT_SLUGS.has(pkgSlug);
  const canonicalResolved = isAirtelVariant ? pkgSlug : resolveCanonicalPackageId(pkgRaw);
  const pkgCanonical = canonicalResolved && canonicalResolved !== '*' ? canonicalResolved : pkgSlug;
  const tierMeta = tierRaw
    ? TIER_KEY_LOOKUP[tierRaw] || TIER_KEY_LOOKUP[tierRaw.replace(/_/g, '')]
    : undefined;
  return {
    cleanKey,
    pkgRaw,
    pkgSlug,
    pkgCanonical,
    tierKey: tierMeta?.tierKey || null,
    tierId: tierMeta?.tierId || null,
  };
}

const FINITE_SIM_TIER_LOOKUP: Record<string, { tierKey: FiniteSimTierKey; tierId: 'sim_50' | 'sim_100' | 'sim_200' }> = {
  sim50: { tierKey: 'sim50', tierId: 'sim_50' },
  sim_50: { tierKey: 'sim50', tierId: 'sim_50' },
  sim100: { tierKey: 'sim100', tierId: 'sim_100' },
  sim_100: { tierKey: 'sim100', tierId: 'sim_100' },
  sim200: { tierKey: 'sim200', tierId: 'sim_200' },
  sim_200: { tierKey: 'sim200', tierId: 'sim_200' },
};

export function parsePackageQuotaKey(rawKey: string): {
  cleanKey: string;
  pkgRaw: string;
  pkgSlug: string;
  pkgCanonical: string;
  tierKey: FiniteSimTierKey;
  tierId: 'sim_50' | 'sim_100' | 'sim_200';
} {
  const cleanKey = String(rawKey || '').trim();
  const colonIdx = cleanKey.indexOf(':');
  if (colonIdx <= 0) {
    throw makePricingValidationError(
      `Invalid packageQuotas key "${cleanKey}". Quota overrides must use "<package>:<tier>" syntax with a finite SIM tier (sim50, sim100, or sim200).`,
      'INVALID_PACKAGE_QUOTA_KEY'
    );
  }
  const pkgRaw = cleanKey.slice(0, colonIdx).trim();
  const tierRaw = cleanKey.slice(colonIdx + 1).trim().toLowerCase().replace(/[\s-]+/g, '_');
  const pkgSlug = normalizePackageSlug(pkgRaw);
  if (!pkgRaw || !pkgSlug || pkgRaw === '*' || pkgSlug === 'all' || pkgSlug === 'all_packages') {
    throw makePricingValidationError(
      `Invalid package identifier in packageQuotas key "${cleanKey}".`,
      'INVALID_PACKAGE_QUOTA_KEY'
    );
  }
  const finiteTierMeta =
    FINITE_SIM_TIER_LOOKUP[tierRaw] || FINITE_SIM_TIER_LOOKUP[tierRaw.replace(/_/g, '')];
  if (!finiteTierMeta) {
    throw makePricingValidationError(
      `Unsupported tier "${cleanKey.slice(colonIdx + 1).trim()}" in packageQuotas key "${cleanKey}". Only finite SIM tiers (sim50, sim100, sim200) support GB quota overrides.`,
      'INVALID_PACKAGE_QUOTA_KEY'
    );
  }

  const isAirtelVariant = AIRTEL_VARIANT_SLUGS.has(pkgSlug);
  const matchedPkg = isAirtelVariant ? findCanonicalPackage('airtel_social') : findCanonicalPackage(pkgRaw);
  const canonicalResolved = isAirtelVariant ? pkgSlug : matchedPkg?.id || resolveCanonicalPackageId(pkgRaw);
  const pkgCanonical = canonicalResolved && canonicalResolved !== '*' ? normalizePackageSlug(canonicalResolved) : pkgSlug;

  if (matchedPkg) {
    if (matchedPkg.category === 'ROUTER' || !getEligibleTiersForPackage(matchedPkg).includes('sim50')) {
      throw makePricingValidationError(
        `Package "${matchedPkg.name}" (${matchedPkg.category}) is Unlimited-only and does not support finite SIM GB quota overrides.`,
        'INVALID_PACKAGE_QUOTA_KEY'
      );
    }
  } else {
    if (
      pkgSlug.includes('router') ||
      pkgSlug.includes('slt') ||
      pkgSlug.includes('fiber') ||
      pkgSlug.includes('unlimited')
    ) {
      throw makePricingValidationError(
        `Package "${pkgRaw}" does not support finite SIM GB quota overrides.`,
        'INVALID_PACKAGE_QUOTA_KEY'
      );
    }
  }

  return {
    cleanKey,
    pkgRaw,
    pkgSlug,
    pkgCanonical,
    tierKey: finiteTierMeta.tierKey,
    tierId: finiteTierMeta.tierId,
  };
}

function writeNormalizedPackagePriceEntry(
  target: Record<string, number>,
  rawKey: string,
  price: number
): void {
  const parsed = parsePackagePriceKey(rawKey);
  if (!parsed.cleanKey) return;
  if (parsed.tierKey && parsed.tierId) {
    target[parsed.cleanKey] = price;
    if (parsed.pkgSlug) {
      target[`${parsed.pkgSlug}:${parsed.tierKey}`] = price;
      target[`${parsed.pkgSlug}:${parsed.tierId}`] = price;
      target[`${parsed.pkgSlug}:${parsed.tierKey.toLowerCase()}`] = price;
    }
    if (parsed.pkgCanonical) {
      target[`${parsed.pkgCanonical}:${parsed.tierKey}`] = price;
      target[`${parsed.pkgCanonical}:${parsed.tierId}`] = price;
      target[`${parsed.pkgCanonical}:${parsed.tierKey.toLowerCase()}`] = price;
    }
    return;
  }
  target[parsed.cleanKey] = price;
  if (parsed.pkgSlug) {
    target[parsed.pkgSlug] = price;
  }
  if (parsed.pkgCanonical && !AIRTEL_VARIANT_SLUGS.has(parsed.pkgSlug)) {
    target[parsed.pkgCanonical] = price;
  }
}

function writeNormalizedPackageQuotaEntry(
  target: Record<string, number>,
  rawKey: string,
  gb: number
): void {
  try {
    const parsed = parsePackageQuotaKey(rawKey);
    target[`${parsed.pkgCanonical}:${parsed.tierKey}`] = gb;
    target[`${parsed.pkgCanonical}:${parsed.tierId}`] = gb;
    target[`${parsed.pkgCanonical}:${parsed.tierKey.toLowerCase()}`] = gb;
    if (parsed.pkgSlug && parsed.pkgSlug !== parsed.pkgCanonical) {
      target[`${parsed.pkgSlug}:${parsed.tierKey}`] = gb;
      target[`${parsed.pkgSlug}:${parsed.tierId}`] = gb;
    }
  } catch {
    // Ignore corrupt non-canonical legacy quota entries on passive reads
  }
}

function deletePackagePriceVariants(target: Record<string, number>, rawKey: string): void {
  const parsed = parsePackagePriceKey(rawKey);
  if (!parsed.cleanKey) return;
  delete target[parsed.cleanKey];
  if (parsed.tierKey && parsed.tierId) {
    const pkgPrefixes = Array.from(new Set([parsed.pkgRaw, parsed.pkgSlug, parsed.pkgCanonical].filter(Boolean)));
    const tierSuffixes = Array.from(
      new Set([parsed.tierKey, parsed.tierId, parsed.tierKey.toLowerCase()])
    );
    for (const p of pkgPrefixes) {
      for (const t of tierSuffixes) {
        delete target[`${p}:${t}`];
      }
    }
    for (const existingKey of Object.keys(target)) {
      const existingParsed = parsePackagePriceKey(existingKey);
      if (
        existingParsed.tierKey === parsed.tierKey &&
        ((parsed.pkgCanonical && existingParsed.pkgCanonical === parsed.pkgCanonical) ||
          (parsed.pkgSlug && existingParsed.pkgSlug === parsed.pkgSlug))
      ) {
        delete target[existingKey];
      }
    }
    return;
  }
  if (parsed.pkgSlug) delete target[parsed.pkgSlug];
  if (parsed.pkgCanonical && !AIRTEL_VARIANT_SLUGS.has(parsed.pkgSlug)) {
    delete target[parsed.pkgCanonical];
  }
}

function deletePackageQuotaVariants(target: Record<string, number>, pkgCanonical: string, tierKey: FiniteSimTierKey): void {
  const matchedPkg = findCanonicalPackage(pkgCanonical);
  const targetCanonical = normalizePackageSlug(matchedPkg?.id || pkgCanonical);
  for (const existingKey of Object.keys(target)) {
    try {
      const parsed = parsePackageQuotaKey(existingKey);
      if (parsed.pkgCanonical === targetCanonical && parsed.tierKey === tierKey) {
        delete target[existingKey];
      }
    } catch {
      delete target[existingKey];
    }
  }
}

function canonicalizePackagePricesForStorage(rawPackagePrices: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawPackagePrices || {})) {
    const num = Number(v);
    if (!Number.isFinite(num) || num < MIN_PACKAGE_PRICE_LKR || num > MAX_PACKAGE_PRICE_LKR) continue;
    const rounded = Math.round(num);
    const parsed = parsePackagePriceKey(k);
    if (!parsed.cleanKey) continue;
    if (parsed.tierKey) {
      const keyPrefix = parsed.pkgCanonical || parsed.pkgSlug || parsed.pkgRaw;
      result[`${keyPrefix}:${parsed.tierKey}`] = rounded;
      if (parsed.pkgSlug && parsed.pkgSlug !== keyPrefix) {
        result[`${parsed.pkgSlug}:${parsed.tierKey}`] = rounded;
      }
    } else {
      const keyName = parsed.pkgCanonical || parsed.pkgSlug || parsed.cleanKey;
      result[keyName] = rounded;
      if (parsed.pkgSlug && parsed.pkgSlug !== keyName) {
        result[parsed.pkgSlug] = rounded;
      }
    }
  }
  return result;
}

function canonicalizePackageQuotasForStorage(rawPackageQuotas: Record<string, unknown>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawPackageQuotas || {})) {
    if (typeof v === 'boolean' || v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_FINITE_QUOTA_GB || n > MAX_FINITE_QUOTA_GB) continue;
    try {
      const parsed = parsePackageQuotaKey(k);
      result[`${parsed.pkgCanonical}:${parsed.tierKey}`] = n;
    } catch {
      // Ignore corrupt historical entries silently when reading
    }
  }
  return result;
}

export function getEffectivePackageTierQuotas(
  pricing: PlanPricingConfig | null | undefined,
  pkgOrId?: { packageId?: string | null; packageName?: string | null } | string | null
): EffectivePackageTierQuotas {
  const norm = normalizePlanPricingConfig(pricing);
  const defaults: EffectivePackageTierQuotas = {
    sim50Gb: norm.sim50Gb,
    sim100Gb: norm.sim100Gb,
    sim200Gb: norm.sim200Gb,
    hasOverrides: false,
    overrides: {},
  };

  if (!norm.packageQuotas || Object.keys(norm.packageQuotas).length === 0) {
    return defaults;
  }

  let pkgIdRaw: string | null = null;
  let pkgNameRaw: string | null = null;
  if (typeof pkgOrId === 'string') {
    pkgIdRaw = pkgOrId;
    pkgNameRaw = pkgOrId;
  } else if (pkgOrId && typeof pkgOrId === 'object') {
    pkgIdRaw = pkgOrId.packageId ?? null;
    pkgNameRaw = pkgOrId.packageName ?? null;
  }

  const matchedPkg =
    (pkgIdRaw ? findCanonicalPackage(pkgIdRaw) : undefined) ||
    (pkgNameRaw ? findCanonicalPackage(pkgNameRaw) : undefined);

  const candidateIds = Array.from(
    new Set(
      [
        matchedPkg?.id,
        pkgIdRaw ? normalizePackageSlug(pkgIdRaw) : undefined,
        pkgNameRaw ? normalizePackageSlug(pkgNameRaw) : undefined,
        pkgIdRaw ? String(pkgIdRaw).trim() : undefined,
      ]
        .filter(Boolean)
        .map((s) => String(s))
    )
  );

  if (candidateIds.length === 0) {
    return defaults;
  }

  const expandedQuotas: Record<string, number> = {};
  for (const [k, v] of Object.entries(norm.packageQuotas)) {
    const n = Number(v);
    if (Number.isFinite(n) && Number.isInteger(n) && n >= MIN_FINITE_QUOTA_GB && n <= MAX_FINITE_QUOTA_GB) {
      writeNormalizedPackageQuotaEntry(expandedQuotas, k, n);
    }
  }

  const lookupTierOverride = (tk: FiniteSimTierKey): number | undefined => {
    const tid = TIER_KEY_TO_ID[tk];
    for (const cid of candidateIds) {
      for (const suffix of [tk, tid, tk.toLowerCase()]) {
        const val = expandedQuotas[`${cid}:${suffix}`] ?? expandedQuotas[`${cid.toLowerCase()}:${suffix}`];
        if (typeof val === 'number' && Number.isInteger(val) && val >= MIN_FINITE_QUOTA_GB && val <= MAX_FINITE_QUOTA_GB) {
          return val;
        }
      }
    }
    return undefined;
  };

  const ov50 = lookupTierOverride('sim50');
  const ov100 = lookupTierOverride('sim100');
  const ov200 = lookupTierOverride('sim200');
  const overrides: Partial<Record<FiniteSimTierKey, number>> = {};
  if (ov50 !== undefined) overrides.sim50 = ov50;
  if (ov100 !== undefined) overrides.sim100 = ov100;
  if (ov200 !== undefined) overrides.sim200 = ov200;

  return {
    sim50Gb: ov50 ?? norm.sim50Gb,
    sim100Gb: ov100 ?? norm.sim100Gb,
    sim200Gb: ov200 ?? norm.sim200Gb,
    hasOverrides: ov50 !== undefined || ov100 !== undefined || ov200 !== undefined,
    overrides,
  };
}

/**
 * Fetches the authoritative package pricing configuration from Supabase `settings` (id = 'app').
 * Always falls back safely to DEFAULT_PLAN_PRICING if a field is unset.
 */
export async function getLivePlanPricing(
  forceRefresh = false,
  authToken?: string
): Promise<NormalizedPlanPricingConfig> {
  if (!forceRefresh && cachedPlanPricing && Date.now() - cachedPlanPricing.fetchedAt < PRICING_CACHE_TTL_MS) {
    return normalizePlanPricingConfig(cachedPlanPricing.config);
  }

  const client = getDbClient(authToken);
  try {
    const { data, error } = await client
      .from('settings')
      .select('data')
      .eq('id', APP_SETTINGS_ID)
      .maybeSingle();

    if (!error && data?.data) {
      const rawPlans = data.data.plans || {};
      const rawPackagePrices = data.data.packagePrices || rawPlans.packagePrices || {};
      const rawPackageQuotas = data.data.packageQuotas || rawPlans.packageQuotas || {};

      const packagePrices: Record<string, number> = {};
      if (rawPackagePrices && typeof rawPackagePrices === 'object') {
        for (const [k, v] of Object.entries(rawPackagePrices)) {
          const num = Number(v);
          if (Number.isFinite(num) && num >= MIN_PACKAGE_PRICE_LKR && num <= MAX_PACKAGE_PRICE_LKR) {
            writeNormalizedPackagePriceEntry(packagePrices, k, Math.round(num));
          }
        }
      }

      const packageQuotas: Record<string, number> = {};
      if (rawPackageQuotas && typeof rawPackageQuotas === 'object') {
        for (const [k, v] of Object.entries(rawPackageQuotas)) {
          const num = Number(v);
          if (
            Number.isFinite(num) &&
            Number.isInteger(num) &&
            num >= MIN_FINITE_QUOTA_GB &&
            num <= MAX_FINITE_QUOTA_GB
          ) {
            writeNormalizedPackageQuotaEntry(packageQuotas, k, num);
          }
        }
      }

      const config = normalizePlanPricingConfig({
        ...rawPlans,
        packagePrices,
        packageQuotas,
      });

      cachedPlanPricing = { config, fetchedAt: Date.now() };
      return config;
    }
  } catch (err: any) {
    console.warn('[DiscountService] Failed to read settings(app) from Supabase, using defaults:', err?.message || err);
  }

  return cachedPlanPricing?.config
    ? normalizePlanPricingConfig(cachedPlanPricing.config)
    : normalizePlanPricingConfig(DEFAULT_PLAN_PRICING);
}

export async function getLiveAppSettingsWithVersion(authToken?: string): Promise<{
  appData: Record<string, any>;
  plans: NormalizedPlanPricingConfig;
  updatedAt: string | null;
}> {
  const client = getDbClient(authToken);
  const { data: row, error } = await client
    .from('settings')
    .select('id, data, updated_at')
    .eq('id', APP_SETTINGS_ID)
    .maybeSingle();

  if (error) {
    throw makePricingValidationError(`Failed to load application settings: ${error.message}`, 'SETTINGS_READ_FAILED', 500);
  }

  const rawData = row?.data && typeof row.data === 'object' ? { ...row.data } : {};
  const plans = await getLivePlanPricing(true, authToken);
  return {
    appData: rawData,
    plans,
    updatedAt: row?.updated_at ? String(row.updated_at) : null,
  };
}

/**
 * Persists updated package pricing and finite GB allowances into Supabase `settings` (id = 'app') and invalidates cache.
 */
export async function saveLivePlanPricing(
  updates: Partial<PlanPricingConfig> & {
    clearPackagePriceKeys?: string[];
    clearPackageQuotaKeys?: string[];
    appDataPatch?: Record<string, any>;
    expectedUpdatedAt?: string | null;
  },
  authToken?: string,
  options?: {
    customDiscounts?: DiscountRecord[];
    customPackages?: StorePackageDefinition[];
    expectedUpdatedAt?: string | null;
  }
): Promise<PlanPricingConfig & { settingsUpdatedAt?: string | null }> {
  const client = getDbClient(authToken);
  const { data: existingRow, error: existingFetchError } = await client
    .from('settings')
    .select('id, data, updated_at')
    .eq('id', APP_SETTINGS_ID)
    .maybeSingle();

  if (existingFetchError) {
    throw makePricingValidationError(
      `Failed to read existing settings before save: ${existingFetchError.message}`,
      'SETTINGS_READ_FAILED',
      500
    );
  }

  const expectedUpdatedAt =
    options?.expectedUpdatedAt !== undefined
      ? options.expectedUpdatedAt
      : updates.expectedUpdatedAt;

  if (
    expectedUpdatedAt !== undefined &&
    expectedUpdatedAt !== null &&
    String(expectedUpdatedAt).trim() !== '' &&
    existingRow?.updated_at &&
    String(existingRow.updated_at) !== String(expectedUpdatedAt)
  ) {
    throw makePricingValidationError(
      'App pricing and quota settings were modified by another admin session. Reload the latest settings and try again.',
      'SETTINGS_CONFLICT',
      409
    );
  }

  const existingData = existingRow?.data && typeof existingRow.data === 'object' ? existingRow.data : {};
  const existingPlans = existingData.plans && typeof existingData.plans === 'object' ? existingData.plans : {};
  const existingPackagePrices =
    existingData.packagePrices && typeof existingData.packagePrices === 'object'
      ? existingData.packagePrices
      : existingPlans.packagePrices && typeof existingPlans.packagePrices === 'object'
      ? existingPlans.packagePrices
      : {};
  const existingPackageQuotas =
    existingData.packageQuotas && typeof existingData.packageQuotas === 'object'
      ? existingData.packageQuotas
      : existingPlans.packageQuotas && typeof existingPlans.packageQuotas === 'object'
      ? existingPlans.packageQuotas
      : {};

  const rawSim50 = updates.sim50 !== undefined ? updates.sim50 : (existingPlans.sim50 ?? DEFAULT_PLAN_PRICING.sim50);
  const rawSim100 = updates.sim100 !== undefined ? updates.sim100 : (existingPlans.sim100 ?? DEFAULT_PLAN_PRICING.sim100);
  const rawSim200 = updates.sim200 !== undefined ? updates.sim200 : (existingPlans.sim200 ?? DEFAULT_PLAN_PRICING.sim200);
  const rawSimUnlimited =
    updates.simUnlimited !== undefined
      ? updates.simUnlimited
      : (existingPlans.simUnlimited ?? DEFAULT_PLAN_PRICING.simUnlimited);
  const rawRouterUnlimited =
    updates.routerUnlimited !== undefined
      ? updates.routerUnlimited
      : (existingPlans.routerUnlimited ?? DEFAULT_PLAN_PRICING.routerUnlimited);

  const rawSim50Gb =
    updates.sim50Gb !== undefined ? updates.sim50Gb : (existingPlans.sim50Gb ?? DEFAULT_PLAN_PRICING.sim50Gb);
  const rawSim100Gb =
    updates.sim100Gb !== undefined ? updates.sim100Gb : (existingPlans.sim100Gb ?? DEFAULT_PLAN_PRICING.sim100Gb);
  const rawSim200Gb =
    updates.sim200Gb !== undefined ? updates.sim200Gb : (existingPlans.sim200Gb ?? DEFAULT_PLAN_PRICING.sim200Gb);

  const sim50 = validateSafePackagePriceLkr(rawSim50, 'SIM Tier 1 (sim_50)');
  const sim100 = validateSafePackagePriceLkr(rawSim100, 'SIM Tier 2 (sim_100)');
  const sim200 = validateSafePackagePriceLkr(rawSim200, 'SIM Tier 3 (sim_200)');
  const simUnlimited = validateSafePackagePriceLkr(rawSimUnlimited, 'SIM Unlimited');
  const routerUnlimited = validateSafePackagePriceLkr(rawRouterUnlimited, 'Router Unlimited');

  const sim50Gb = validateSafeFiniteQuotaGb(rawSim50Gb, 'SIM Tier 1 (sim_50)');
  const sim100Gb = validateSafeFiniteQuotaGb(rawSim100Gb, 'SIM Tier 2 (sim_100)');
  const sim200Gb = validateSafeFiniteQuotaGb(rawSim200Gb, 'SIM Tier 3 (sim_200)');

  if (new Set([sim50Gb, sim100Gb, sim200Gb]).size !== 3) {
    throw makePricingValidationError(
      `Finite SIM tiers must have distinct GB allowances (received ${sim50Gb}GB, ${sim100Gb}GB, and ${sim200Gb}GB).`,
      'DUPLICATE_TIER_QUOTA'
    );
  }

  // Verify integer byte conversion across max 12-month duration for all configured finite GB tiers
  convertMonthlyGbToSafeBytes(sim50Gb, 12);
  convertMonthlyGbToSafeBytes(sim100Gb, 12);
  convertMonthlyGbToSafeBytes(sim200Gb, 12);

  // Merge packagePrices with strict conflicting-alias validation
  const mergedPackagePrices: Record<string, number> = canonicalizePackagePricesForStorage(existingPackagePrices);

  if (Array.isArray(updates.clearPackagePriceKeys)) {
    for (const clearKey of updates.clearPackagePriceKeys) {
      const cleanClear = String(clearKey || '').trim();
      if (cleanClear) {
        deletePackagePriceVariants(mergedPackagePrices, cleanClear);
      }
    }
  }

  if (updates.packagePrices !== undefined) {
    if (updates.packagePrices === null || typeof updates.packagePrices !== 'object' || Array.isArray(updates.packagePrices)) {
      throw makePricingValidationError('packagePrices must be an object map.', 'INVALID_PACKAGE_PRICE');
    }
    const seenPriceAliases = new Map<string, { rawKey: string; value: number | null }>();
    for (const [k, v] of Object.entries(updates.packagePrices)) {
      const cleanKey = String(k).trim();
      if (!cleanKey) continue;
      const parsed = parsePackagePriceKey(cleanKey);
      const canonicalPairKey = `${parsed.pkgCanonical || parsed.pkgSlug}:${parsed.tierKey || ''}`;
      const isClear =
        v === null ||
        v === undefined ||
        (typeof (v as unknown) === 'string' && String(v).trim() === '');

      const resolvedVal: number | null = isClear
        ? null
        : validateSafePackagePriceLkr(v, `Package override (${cleanKey})`);

      const prevSeen = seenPriceAliases.get(canonicalPairKey);
      if (prevSeen && prevSeen.value !== resolvedVal) {
        throw makePricingValidationError(
          `Conflicting packagePrices alias keys "${prevSeen.rawKey}" and "${cleanKey}" resolve to the same canonical target (${canonicalPairKey}) with different values.`,
          'CONFLICTING_PACKAGE_ALIAS_OVERRIDE'
        );
      }
      seenPriceAliases.set(canonicalPairKey, { rawKey: cleanKey, value: resolvedVal });

      deletePackagePriceVariants(mergedPackagePrices, cleanKey);
      if (resolvedVal !== null) {
        if (parsed.tierKey) {
          const keyPrefix = parsed.pkgCanonical || parsed.pkgSlug || parsed.pkgRaw;
          mergedPackagePrices[`${keyPrefix}:${parsed.tierKey}`] = resolvedVal;
          if (parsed.pkgSlug && parsed.pkgSlug !== keyPrefix) {
            mergedPackagePrices[`${parsed.pkgSlug}:${parsed.tierKey}`] = resolvedVal;
          }
        } else {
          const keyName = parsed.pkgCanonical || parsed.pkgSlug || cleanKey;
          mergedPackagePrices[keyName] = resolvedVal;
          if (parsed.pkgSlug && parsed.pkgSlug !== keyName) {
            mergedPackagePrices[parsed.pkgSlug] = resolvedVal;
          }
        }
      }
    }
  }

  // Merge packageQuotas with strict key/alias/range/overflow validation
  const mergedPackageQuotas: Record<string, number> = canonicalizePackageQuotasForStorage(existingPackageQuotas);

  if (Array.isArray(updates.clearPackageQuotaKeys)) {
    for (const clearKey of updates.clearPackageQuotaKeys) {
      const cleanClear = String(clearKey || '').trim();
      if (!cleanClear) continue;
      const parsedClear = parsePackageQuotaKey(cleanClear);
      deletePackageQuotaVariants(mergedPackageQuotas, parsedClear.pkgCanonical, parsedClear.tierKey);
    }
  }

  if (updates.packageQuotas !== undefined) {
    if (updates.packageQuotas === null || typeof updates.packageQuotas !== 'object' || Array.isArray(updates.packageQuotas)) {
      throw makePricingValidationError('packageQuotas must be an object map.', 'INVALID_PACKAGE_QUOTA_KEY');
    }
    const seenQuotaAliases = new Map<string, { rawKey: string; value: number | null }>();
    for (const [k, v] of Object.entries(updates.packageQuotas)) {
      const cleanKey = String(k).trim();
      if (!cleanKey) continue;
      const parsed = parsePackageQuotaKey(cleanKey);
      const canonicalQuotaKey = `${parsed.pkgCanonical}:${parsed.tierKey}`;
      const isClear =
        v === null ||
        v === undefined ||
        (typeof (v as unknown) === 'string' && String(v).trim() === '');

      let resolvedGb: number | null = null;
      if (!isClear) {
        resolvedGb = validateSafeFiniteQuotaGb(v, `Package quota override (${cleanKey})`);
        convertMonthlyGbToSafeBytes(resolvedGb, 12);
      }

      const prevSeen = seenQuotaAliases.get(canonicalQuotaKey);
      if (prevSeen && prevSeen.value !== resolvedGb) {
        throw makePricingValidationError(
          `Conflicting packageQuotas alias keys "${prevSeen.rawKey}" and "${cleanKey}" resolve to the same canonical target (${canonicalQuotaKey}) with different values.`,
          'CONFLICTING_PACKAGE_ALIAS_OVERRIDE'
        );
      }
      seenQuotaAliases.set(canonicalQuotaKey, { rawKey: cleanKey, value: resolvedGb });

      deletePackageQuotaVariants(mergedPackageQuotas, parsed.pkgCanonical, parsed.tierKey);
      if (resolvedGb !== null) {
        mergedPackageQuotas[canonicalQuotaKey] = resolvedGb;
      }
    }
  }

  // Enforce per-package 3-tier distinctness and 12-month byte overflow protection for EVERY overridden package
  // (catches both direct packageQuotas edits and global sim50Gb/100Gb/200Gb changes colliding with an overridden package)
  const overriddenPackagesSet = new Set<string>();
  for (const key of Object.keys(mergedPackageQuotas)) {
    const colonIdx = key.indexOf(':');
    if (colonIdx > 0) {
      overriddenPackagesSet.add(key.slice(0, colonIdx));
    }
  }
  const prospectiveBaseConfig: PlanPricingConfig = {
    sim50,
    sim100,
    sim200,
    simUnlimited,
    routerUnlimited,
    sim50Gb,
    sim100Gb,
    sim200Gb,
    packageQuotas: mergedPackageQuotas,
  };
  for (const pkgId of overriddenPackagesSet) {
    const effQuotas = getEffectivePackageTierQuotas(prospectiveBaseConfig, { packageId: pkgId });
    if (new Set([effQuotas.sim50Gb, effQuotas.sim100Gb, effQuotas.sim200Gb]).size !== 3) {
      const pkgLabel = findCanonicalPackage(pkgId)?.name || pkgId;
      throw makePricingValidationError(
        `Finite SIM tiers for package "${pkgLabel}" must have 3 distinct GB allowances (effective tiers: ${effQuotas.sim50Gb}GB, ${effQuotas.sim100Gb}GB, ${effQuotas.sim200Gb}GB).`,
        'DUPLICATE_PACKAGE_TIER_QUOTA'
      );
    }
    convertMonthlyGbToSafeBytes(effQuotas.sim50Gb, 12);
    convertMonthlyGbToSafeBytes(effQuotas.sim100Gb, 12);
    convertMonthlyGbToSafeBytes(effQuotas.sim200Gb, 12);
  }

  const expandedRuntimePackagePrices: Record<string, number> = {};
  for (const [k, v] of Object.entries(mergedPackagePrices)) {
    writeNormalizedPackagePriceEntry(expandedRuntimePackagePrices, k, v);
  }

  const minSimPrice = Math.min(sim50, sim100, sim200, simUnlimited);
  const simStartingPrice =
    updates.simStartingPrice !== undefined && updates.simStartingPrice !== null
      ? validateSafePackagePriceLkr(updates.simStartingPrice, 'SIM Starting Price')
      : minSimPrice;

  const prospectivePricing = normalizePlanPricingConfig({
    sim50,
    sim100,
    sim200,
    simUnlimited,
    routerUnlimited,
    sim50Gb,
    sim100Gb,
    sim200Gb,
    simStartingPrice,
    packagePrices: expandedRuntimePackagePrices,
    packageQuotas: mergedPackageQuotas,
  });

  // Prevent lowering any tier or package price into a zero or negative total under existing active/scheduled discounts.
  // Never silently modify or disable any existing discount record.
  const allDiscounts = options?.customDiscounts ?? (await getAllDiscounts(authToken));
  const nonExpiredActiveDiscounts = allDiscounts.filter(
    (d) => d.is_active && computeDiscountStatus(d) !== 'Expired'
  );
  if (nonExpiredActiveDiscounts.length > 0) {
    const basePackages = options?.customPackages ?? (await getAllAvailablePackages(authToken, false));
    const prospectivePackages = basePackages.map((pkg) => ({
      ...pkg,
      basePrice: getTierBasePrice(pkg.tierKey, prospectivePricing, pkg.id),
      packageQuotas: getEffectivePackageTierQuotas(prospectivePricing, { packageId: pkg.id, packageName: pkg.name }),
    }));
    for (const activeDisc of nonExpiredActiveDiscounts) {
      const check = validateDiscountAgainstPackagesAndPricing(
        activeDisc,
        prospectivePackages,
        prospectivePricing
      );
      if (!check.valid) {
        throw makePricingValidationError(
          `Cannot save package pricing because an existing active/scheduled discount would result in LKR 0 or negative pricing: ${check.error} Please update or remove that discount first.`,
          'DISCOUNT_ZERO_OR_NEGATIVE_PRICE'
        );
      }
    }
  }

  const sanitizedAppPatch =
    updates.appDataPatch && typeof updates.appDataPatch === 'object' ? updates.appDataPatch : {};
  const {
    plans: _ignoredPatchPlans,
    packagePrices: _ignoredPatchPrices,
    packageQuotas: _ignoredPatchQuotas,
    ...safeExtraFieldsPatch
  } = sanitizedAppPatch;

  const nextPlans = {
    ...existingPlans,
    sim50,
    sim100,
    sim200,
    simUnlimited,
    routerUnlimited,
    sim50Gb,
    sim100Gb,
    sim200Gb,
    simStartingPrice,
    packagePrices: mergedPackagePrices,
    packageQuotas: mergedPackageQuotas,
  };

  const nextData = {
    ...existingData,
    ...safeExtraFieldsPatch,
    plans: nextPlans,
    packagePrices: mergedPackagePrices,
    packageQuotas: mergedPackageQuotas,
  };

  const nextUpdatedAt = new Date().toISOString();

  if (existingRow?.updated_at) {
    const { data: updatedRows, error: updateErr } = await client
      .from('settings')
      .update({
        data: nextData,
        updated_at: nextUpdatedAt,
      })
      .eq('id', APP_SETTINGS_ID)
      .eq('updated_at', existingRow.updated_at)
      .select('id, data, updated_at');

    if (updateErr) {
      throw makePricingValidationError(
        `Failed to save package settings in Supabase: ${updateErr.message}`,
        'SETTINGS_WRITE_FAILED',
        500
      );
    }
    if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      throw makePricingValidationError(
        'App pricing and quota settings were modified concurrently by another admin session. Reload and try again.',
        'SETTINGS_CONFLICT',
        409
      );
    }
  } else {
    const { error: upsertErr } = await client.from('settings').upsert(
      {
        id: APP_SETTINGS_ID,
        data: nextData,
        updated_at: nextUpdatedAt,
      },
      { onConflict: 'id' }
    );

    if (upsertErr) {
      throw makePricingValidationError(
        `Failed to save package prices in Supabase: ${upsertErr.message}`,
        'SETTINGS_WRITE_FAILED',
        500
      );
    }
  }

  invalidatePricingCache();
  const refreshed = await getLivePlanPricing(true, authToken);
  return {
    ...refreshed,
    settingsUpdatedAt: nextUpdatedAt,
  };
}

function getTierBasePrice(tierKey: CanonicalTierKey, pricing: PlanPricingConfig, pkgId?: string): number {
  const norm = normalizePlanPricingConfig(pricing);
  if (pkgId && norm.packagePrices) {
    const normalizedPkgPrices: Record<string, number> = {};
    for (const [k, v] of Object.entries(norm.packagePrices)) {
      const num = Number(v);
      if (Number.isFinite(num) && num >= MIN_PACKAGE_PRICE_LKR && num <= MAX_PACKAGE_PRICE_LKR) {
        writeNormalizedPackagePriceEntry(normalizedPkgPrices, k, Math.round(num));
      }
    }

    const matchedPkg = findCanonicalPackage(pkgId);
    const candidateIds = Array.from(
      new Set(
        [
          String(pkgId).trim(),
          normalizePackageSlug(pkgId),
          matchedPkg?.id,
        ].filter(Boolean) as string[]
      )
    );
    const tierId = TIER_KEY_TO_ID[tierKey];
    const tierSuffixes = Array.from(new Set([tierKey, tierId, tierKey.toLowerCase()]));

    for (const cid of candidateIds) {
      for (const suffix of tierSuffixes) {
        const tierSpecificVal = Number(normalizedPkgPrices[`${cid}:${suffix}`]);
        if (Number.isFinite(tierSpecificVal) && tierSpecificVal > 0) {
          return Math.round(tierSpecificVal);
        }
      }
    }

    if (!matchedPkg || tierKey === matchedPkg.tierKey) {
      for (const cid of candidateIds) {
        const direct = Number(normalizedPkgPrices[cid]);
        if (Number.isFinite(direct) && direct > 0) {
          return Math.round(direct);
        }
      }
    }
  }
  if (tierKey === 'routerUnlimited') return norm.routerUnlimited;
  if (tierKey === 'simUnlimited') return norm.simUnlimited;
  if (tierKey === 'sim200') return norm.sim200;
  if (tierKey === 'sim50') return norm.sim50;
  return norm.sim100;
}

function readLocalDiscounts(): DiscountRecord[] {
  try {
    if (!fs.existsSync(DISCOUNTS_FILE)) return [];
    const raw = fs.readFileSync(DISCOUNTS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(normalizeDiscountRow);
    return [];
  } catch (err) {
    console.warn('[DiscountService] Failed to read local discounts.json:', err);
    return [];
  }
}

function writeLocalDiscounts(records: DiscountRecord[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(DISCOUNTS_FILE, JSON.stringify(records, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[DiscountService] Failed to write local discounts.json:', err);
  }
}

async function readSettingsFallbackDiscounts(authToken?: string): Promise<DiscountRecord[] | null> {
  try {
    const client = getDbClient(authToken);
    const { data, error } = await client
      .from('settings')
      .select('data')
      .eq('id', SETTINGS_FALLBACK_ID)
      .maybeSingle();

    if (!error && data?.data && Array.isArray(data.data.discounts)) {
      return data.data.discounts.map(normalizeDiscountRow);
    }
    return null;
  } catch (_err) {
    return null;
  }
}

async function writeSettingsFallbackDiscounts(records: DiscountRecord[], authToken?: string): Promise<boolean> {
  try {
    const client = getDbClient(authToken);
    const { error } = await client
      .from('settings')
      .upsert(
        {
          id: SETTINGS_FALLBACK_ID,
          data: { discounts: records },
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );
    if (error) {
      console.warn('[DiscountService] Supabase settings upsert error:', error.message);
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[DiscountService] Supabase settings upsert exception:', err?.message || err);
    return false;
  }
}

export function normalizeDiscountPackageIds(rawInput: any, fallbackSingleId?: any): string[] {
  let rawIds: string[] = [];
  if (Array.isArray(rawInput)) {
    rawIds = rawInput.map((id: any) => String(id).trim()).filter(Boolean);
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          rawIds = parsed.map((id: any) => String(id).trim()).filter(Boolean);
        }
      } catch {
        rawIds = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
      }
    } else if (trimmed) {
      rawIds = trimmed.split(',').map((s) => s.trim()).filter(Boolean);
    }
  } else if (fallbackSingleId) {
    rawIds = [String(fallbackSingleId).trim()].filter(Boolean);
  }

  if (rawIds.some((id) => ['*', 'all', 'all_packages'].includes(id.trim().toLowerCase()))) {
    return ['*'];
  }

  const lowerSet = new Set(rawIds.map((id) => id.toLowerCase()));
  // Handle historical ambiguity where 'slt_zoom' was the ID for 'SLT FIBER ZOOM' and 'ffb81e1f-...' was 'SLT ZOOM'
  const hasLegacySltZoomAndTemplateUuid =
    lowerSet.has('slt_zoom') && lowerSet.has('ffb81e1f-9d7c-430e-a63f-ba8f2b43f53a');

  const normalizedSet = new Set<string>();
  for (const id of rawIds) {
    if (hasLegacySltZoomAndTemplateUuid && id.toLowerCase() === 'slt_zoom') {
      normalizedSet.add('slt_fiber_zoom');
      normalizedSet.add('slt_zoom');
      continue;
    }
    const canonical = resolveCanonicalPackageId(id);
    if (canonical) {
      normalizedSet.add(canonical);
    }
  }

  return Array.from(normalizedSet);
}

export function normalizeDiscountRow(row: any): DiscountRecord {
  const pkgIds = normalizeDiscountPackageIds(row.package_ids, row.package_id);

  const rawType = String(row.discount_type || 'fixed').toLowerCase().trim();
  const discountType: DiscountType = rawType === 'percentage' || rawType === 'percent' ? 'percentage' : 'fixed';
  const rawAmount = Number(row.discount_amount ?? row.discount_value ?? row.discount_percentage) || 0;
  const discountPercentage =
    discountType === 'percentage'
      ? Math.min(100, Math.max(0, rawAmount))
      : row.discount_percentage != null
      ? Number(row.discount_percentage)
      : null;

  return {
    id: String(row.id || crypto.randomUUID()),
    name: String(row.name || 'Special Offer').trim(),
    description: String(row.description || '').trim(),
    discount_type: discountType,
    discount_amount: rawAmount,
    discount_percentage: discountPercentage,
    package_ids: pkgIds,
    start_date: row.start_date ? String(row.start_date) : null,
    end_date: row.end_date ? String(row.end_date) : null,
    is_active: Boolean(row.is_active ?? true),
    banner_text: row.banner_text ? String(row.banner_text).trim() : null,
    badge_text: row.badge_text ? String(row.badge_text).trim() : null,
    created_at: row.created_at ? String(row.created_at) : new Date().toISOString(),
    updated_at: row.updated_at ? String(row.updated_at) : new Date().toISOString(),
  };
}

export function computeDiscountStatus(discount: DiscountRecord, nowMs: number = Date.now()): DiscountStatus {
  if (!discount.is_active) {
    return 'Disabled';
  }
  if (discount.start_date) {
    const startMs = new Date(discount.start_date).getTime();
    if (!isNaN(startMs) && nowMs < startMs) {
      return 'Scheduled';
    }
  }
  if (discount.end_date) {
    const endMs = new Date(discount.end_date).getTime();
    if (!isNaN(endMs) && nowMs > endMs) {
      return 'Expired';
    }
  }
  return 'Active';
}

export function isDiscountCurrentlyActive(discount: DiscountRecord, nowMs: number = Date.now()): boolean {
  return computeDiscountStatus(discount, nowMs) === 'Active';
}

export function isAllPackagesDiscount(discount: DiscountRecord): boolean {
  return discount.package_ids.some((id) => {
    const clean = id.trim().toLowerCase();
    return clean === '*' || clean === 'all' || clean === 'all_packages';
  });
}

export function discountAppliesToPackage(
  discount: DiscountRecord,
  packageId?: string | null,
  packageName?: string | null,
  extraIds?: (string | null | undefined)[]
): boolean {
  if (!discount || !Array.isArray(discount.package_ids) || discount.package_ids.length === 0) {
    return false;
  }
  if (isAllPackagesDiscount(discount)) {
    return true;
  }

  const targetIdentifiers = getAllIdentifiersForPackage(packageId, packageName, extraIds);
  if (targetIdentifiers.size === 0) return false;

  const normalizedDiscountIds = normalizeDiscountPackageIds(discount.package_ids);

  for (const rawDiscountPkgId of [...discount.package_ids, ...normalizedDiscountIds]) {
    const discountIdentifiers = getAllIdentifiersForPackage(rawDiscountPkgId, rawDiscountPkgId);
    for (const dId of discountIdentifiers) {
      if (targetIdentifiers.has(dId)) {
        return true;
      }
    }
  }

  return false;
}

export async function getAllAvailablePackages(authToken?: string, forceRefreshPricing = false): Promise<StorePackageDefinition[]> {
  const pricing = await getLivePlanPricing(forceRefreshPricing, authToken);
  const packagesMap = new Map<string, StorePackageDefinition>();

  for (const pkg of DEFAULT_STORE_PACKAGES) {
    const pkgQuotas =
      pkg.category === 'SIM'
        ? getEffectivePackageTierQuotas(pricing, { packageId: pkg.id, packageName: pkg.name })
        : undefined;
    const effectivePkgType: StorePackageTypeLabel =
      pkg.category === 'ROUTER'
        ? 'Router Unlimited'
        : pkg.tierKey === 'simUnlimited'
        ? 'SIM Unlimited'
        : pkg.tierKey === 'sim50'
        ? `SIM ${pkgQuotas?.sim50Gb ?? pricing.sim50Gb}GB`
        : pkg.tierKey === 'sim200'
        ? `SIM ${pkgQuotas?.sim200Gb ?? pricing.sim200Gb}GB`
        : `SIM ${pkgQuotas?.sim100Gb ?? pricing.sim100Gb}GB`;
    packagesMap.set(pkg.id, {
      ...pkg,
      packageType: effectivePkgType,
      basePrice: getTierBasePrice(pkg.tierKey, pricing, pkg.id),
      enabled: true,
      ...(pkgQuotas ? { packageQuotas: pkgQuotas } : {}),
    });
  }

  try {
    const client = getDbClient(authToken);
    const { data, error } = await client.from('provision_templates').select('*');
    if (!error && Array.isArray(data)) {
      for (const row of data) {
        const rawName = String(row.package_name || row.name || '').trim();
        if (!rawName) continue;
        const rowId = String(row.id || '').trim();
        const isEnabled = row.enabled !== false && row.is_active !== false;

        const matchedCanonical =
          findCanonicalPackage(rowId) || findCanonicalPackage(rawName);

        if (matchedCanonical && packagesMap.has(matchedCanonical.id)) {
          const existing = packagesMap.get(matchedCanonical.id)!;
          const mergedAliases = Array.from(
            new Set([
              ...(existing.aliases || []),
              rowId.toLowerCase(),
              rawName.toLowerCase(),
              normalizePackageSlug(rawName),
            ])
          );
          if (!isEnabled) {
            // Exclude disabled packages from active customer packages list
            packagesMap.delete(matchedCanonical.id);
          } else {
            const updatedPkg: StorePackageDefinition = {
              ...existing,
              templateId: rowId || existing.templateId,
              aliases: mergedAliases,
              enabled: true,
            };
            packagesMap.set(matchedCanonical.id, updatedPkg);
            registerDynamicPackage(updatedPkg);
          }
        } else if (isEnabled) {
          const catRaw = String(row.category || '').toUpperCase().trim();
          const isRouter =
            catRaw === 'ROUTER' ||
            rawName.toLowerCase().includes('slt') ||
            rawName.toLowerCase().includes('fiber') ||
            rawName.toLowerCase().includes('router');
          const lowerRawName = rawName.toLowerCase();
          const pkgId = rowId || normalizePackageSlug(rawName);
          const customQuotas = !isRouter
            ? getEffectivePackageTierQuotas(pricing, { packageId: pkgId, packageName: rawName })
            : undefined;
          const effSim50 = customQuotas?.sim50Gb ?? pricing.sim50Gb;
          const effSim100 = customQuotas?.sim100Gb ?? pricing.sim100Gb;
          const effSim200 = customQuotas?.sim200Gb ?? pricing.sim200Gb;
          const has50Gb = /\b50\s*gb\b/i.test(lowerRawName) || /\bsim[\s_-]*50\b/i.test(lowerRawName) || lowerRawName.includes(`${effSim50}gb`);
          const has100Gb = /\b100\s*gb\b/i.test(lowerRawName) || /\bsim[\s_-]*100\b/i.test(lowerRawName) || lowerRawName.includes(`${effSim100}gb`);
          const has200Gb = /\b200\s*gb\b/i.test(lowerRawName) || /\bsim[\s_-]*200\b/i.test(lowerRawName) || lowerRawName.includes(`${effSim200}gb`);
          const explicitUnlimitedOnly =
            row.unlimited_only === true ||
            row.supports_100gb === false ||
            (lowerRawName.includes('unlimited') && !has50Gb && !has100Gb && !has200Gb);
          const cat: 'SIM' | 'ROUTER' = isRouter ? 'ROUTER' : 'SIM';
          const tierKey: CanonicalTierKey = isRouter
            ? 'routerUnlimited'
            : explicitUnlimitedOnly
            ? 'simUnlimited'
            : has50Gb
            ? 'sim50'
            : has200Gb
            ? 'sim200'
            : has100Gb
            ? 'sim100'
            : 'simUnlimited';
          const packageType: StorePackageTypeLabel = isRouter
            ? 'Router Unlimited'
            : tierKey === 'sim50'
            ? `SIM ${effSim50}GB`
            : tierKey === 'sim200'
            ? `SIM ${effSim200}GB`
            : tierKey === 'sim100'
            ? `SIM ${effSim100}GB`
            : 'SIM Unlimited';
          const customPrice = Number(row.price);
          const basePrice =
            Number.isFinite(customPrice) && customPrice > 0
              ? Math.round(customPrice)
              : getTierBasePrice(tierKey, pricing, pkgId);

          const newPkg: StorePackageDefinition = {
            id: pkgId,
            name: rawName.toUpperCase(),
            category: cat,
            packageType,
            tierKey,
            basePrice,
            templateId: rowId || undefined,
            aliases: [
              pkgId.toLowerCase(),
              rawName.toLowerCase(),
              normalizePackageSlug(rawName),
            ],
            enabled: true,
            ...(customQuotas && !explicitUnlimitedOnly ? { packageQuotas: customQuotas } : {}),
          };
          packagesMap.set(pkgId, newPkg);
          registerDynamicPackage(newPkg);
        }
      }
    }
  } catch (_err) {
    // Ignore provision_templates query errors safely
  }

  return Array.from(packagesMap.values());
}

export async function getAllDiscounts(authToken?: string): Promise<DiscountRecord[]> {
  const client = getDbClient(authToken);
  let records: DiscountRecord[] | null = null;

  // 1. Read from settings('discounts_management') first as primary cross-environment store
  const settingsRecords = await readSettingsFallbackDiscounts(authToken);

  // 2. Also check dedicated 'discounts' table if it exists in Supabase
  try {
    const { data, error } = await client
      .from('discounts')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && Array.isArray(data) && data.length > 0) {
      records = data.map(normalizeDiscountRow);
    }
  } catch (_err) {
    // Fallback to settings table
  }

  // Prefer settings('discounts_management') whenever present (or when discounts table doesn't exist / is empty)
  if (!records || (settingsRecords && settingsRecords.length > 0)) {
    records = settingsRecords;
  }

  // 3. Fallback to local file storage
  if (!records) {
    records = readLocalDiscounts();
  } else {
    writeLocalDiscounts(records);
  }

  return records.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
}

export async function getActiveDiscounts(): Promise<DiscountRecord[]> {
  const all = await getAllDiscounts();
  const nowMs = Date.now();
  return all.filter((d) => isDiscountCurrentlyActive(d, nowMs));
}

async function persistAllDiscounts(records: DiscountRecord[], authToken?: string): Promise<void> {
  writeLocalDiscounts(records);
  await writeSettingsFallbackDiscounts(records, authToken);
  invalidatePricingCache();
}

export interface DiscountInputPayload {
  name: string;
  description?: string;
  discount_type?: DiscountType;
  discount_amount: number;
  discount_percentage?: number | null;
  package_ids: string[];
  start_date?: string | null;
  end_date?: string | null;
  is_active?: boolean;
  banner_text?: string | null;
  badge_text?: string | null;
}

export function getEligibleTiersForPackage(pkg: StorePackageDefinition): CanonicalTierKey[] {
  if (pkg.category === 'ROUTER') {
    return ['routerUnlimited'];
  }
  const pkgAny = pkg as StorePackageDefinition & {
    unlimitedOnly?: boolean;
    unlimited_only?: boolean;
    supports100GB?: boolean;
  };
  const lowerCombined = `${pkg.id || ''} ${pkg.name || ''}`.toLowerCase();
  const isUnlimitedOnly =
    pkgAny.unlimitedOnly === true ||
    pkgAny.unlimited_only === true ||
    pkgAny.supports100GB === false ||
    (lowerCombined.includes('unlimited') && !/\b\d+\s*gb\b/i.test(lowerCombined));
  if (isUnlimitedOnly) {
    return ['simUnlimited'];
  }
  return ['sim50', 'sim100', 'sim200', 'simUnlimited'];
}

export function validateDiscountAgainstPackagesAndPricing(
  discount: {
    name?: string;
    discount_type?: DiscountType;
    discount_amount: number;
    package_ids: string[];
  },
  availablePackages: StorePackageDefinition[],
  pricing: PlanPricingConfig
): { valid: boolean; error?: string } {
  const pkgIds = normalizeDiscountPackageIds(discount.package_ids);
  if (pkgIds.length === 0) {
    return {
      valid: false,
      error: 'Please select at least one target package (or All Packages) for this discount.',
    };
  }

  const isAllTarget = pkgIds.includes('*');
  const activePkgs = availablePackages.filter((p) => p.enabled !== false);
  const packagesToValidate = isAllTarget
    ? activePkgs
    : activePkgs.filter((p) =>
        pkgIds.some((pid) => {
          const ids = getAllIdentifiersForPackage(p.id, p.name, [p.templateId, ...(p.aliases || [])]);
          return ids.has(pid.toLowerCase());
        })
      );

  const syntheticDiscount: DiscountRecord = {
    id: 'validation',
    name: String(discount.name || 'Discount').trim() || 'Discount',
    description: '',
    discount_type: discount.discount_type === 'percentage' ? 'percentage' : 'fixed',
    discount_amount: Number(discount.discount_amount) || 0,
    discount_percentage: discount.discount_type === 'percentage' ? Number(discount.discount_amount) || 0 : null,
    package_ids: pkgIds,
    start_date: null,
    end_date: null,
    is_active: true,
    created_at: '',
    updated_at: '',
  };

  for (const pkg of packagesToValidate) {
    const eligibleTiers = getEligibleTiersForPackage(pkg);
    for (const tierKey of eligibleTiers) {
      const { baseMonthly, tierInfo } = getBaseOriginalPriceWithConfig(pricing, {
        packageId: pkg.id,
        packageName: pkg.name,
        category: pkg.category,
        tierId: tierKey,
        planId: tierKey,
        duration: '1 Month',
        strictValidation: false,
      });
      const calc = applySingleDiscount(baseMonthly, syntheticDiscount, 1);
      if (!Number.isFinite(calc.finalPrice) || calc.finalPrice < 1) {
        return {
          valid: false,
          error:
            syntheticDiscount.discount_type === 'percentage'
              ? `Discount "${syntheticDiscount.name}" (${syntheticDiscount.discount_amount}%) reduces "${pkg.name}" (${tierInfo.packageTypeLabel} at LKR ${baseMonthly}/mo) to LKR ${calc.finalPrice}. Final payable price must be at least LKR 1 across every eligible tier.`
              : `Discount "${syntheticDiscount.name}" (LKR ${syntheticDiscount.discount_amount}) cannot be equal to or greater than the monthly price of "${pkg.name}" (${tierInfo.packageTypeLabel} at LKR ${baseMonthly}/mo). Final payable price must be at least LKR 1 across every eligible tier.`,
        };
      }
    }
  }

  return { valid: true };
}

export async function validateDiscountPayload(
  payload: DiscountInputPayload,
  existingDiscounts: DiscountRecord[],
  excludeDiscountId?: string,
  authToken?: string,
  customPlans?: PlanPricingConfig,
  customPackages?: StorePackageDefinition[]
): Promise<{ valid: boolean; error?: string; sanitized?: Omit<DiscountRecord, 'id' | 'created_at' | 'updated_at'> }> {
  const name = String(payload.name || '').trim();
  if (!name) {
    return { valid: false, error: 'Discount name / title is required.' };
  }

  const rawType = String(payload.discount_type || 'fixed').toLowerCase().trim();
  const discountType: DiscountType = rawType === 'percentage' || rawType === 'percent' ? 'percentage' : 'fixed';

  const amount = Number(payload.discount_amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      valid: false,
      error:
        discountType === 'percentage'
          ? 'Discount percentage must be greater than 0%.'
          : 'Discount amount (LKR) must be greater than 0.',
    };
  }

  if (discountType === 'percentage' && amount >= 100) {
    return {
      valid: false,
      error: 'Discount percentage must be less than 100% so the final package price remains greater than LKR 0.',
    };
  }

  const [availablePackages, livePricing] = await Promise.all([
    customPackages ? Promise.resolve(customPackages) : getAllAvailablePackages(authToken, true),
    customPlans ? Promise.resolve(normalizePlanPricingConfig(customPlans)) : getLivePlanPricing(true, authToken),
  ]);
  const rawPackageIds = normalizeDiscountPackageIds(payload.package_ids);

  if (rawPackageIds.length === 0) {
    return { valid: false, error: 'Please select at least one target package (or All Packages) for this discount.' };
  }

  const isAllTarget = rawPackageIds.includes('*');
  const packageIds = isAllTarget ? ['*'] : rawPackageIds;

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

  const isActive = Boolean(payload.is_active ?? true);

  // Enforce zero/negative payable protection across ALL eligible tiers for creates, active edits, or re-enables.
  // Disabling an existing discount record remains permitted so admins can clean up legacy discounts without deadlocking.
  if (!excludeDiscountId || isActive) {
    const tierPriceCheck = validateDiscountAgainstPackagesAndPricing(
      {
        name,
        discount_type: discountType,
        discount_amount: discountType === 'percentage' ? Number(amount) : Math.round(amount),
        package_ids: packageIds,
      },
      availablePackages,
      livePricing
    );
    if (!tierPriceCheck.valid) {
      return {
        valid: false,
        error: tierPriceCheck.error,
      };
    }
  }

  // Prevent multiple overlapping active discounts on the same package
  if (isActive) {
    const nowMs = Date.now();
    const candidateRecord: DiscountRecord = {
      id: excludeDiscountId || 'candidate',
      name,
      description: String(payload.description || '').trim(),
      discount_type: discountType,
      discount_amount: discountType === 'percentage' ? Number(amount) : Math.round(amount),
      discount_percentage: discountType === 'percentage' ? Number(amount) : null,
      package_ids: packageIds,
      start_date: payload.start_date ? new Date(payload.start_date).toISOString() : null,
      end_date: payload.end_date ? new Date(payload.end_date).toISOString() : null,
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const candidateIsCurrentlyOrFutureActive = computeDiscountStatus(candidateRecord, nowMs) !== 'Expired';

    if (candidateIsCurrentlyOrFutureActive) {
      for (const existing of existingDiscounts) {
        if (excludeDiscountId && existing.id === excludeDiscountId) continue;
        if (!existing.is_active) continue;
        const existingStatus = computeDiscountStatus(existing, nowMs);
        if (existingStatus === 'Expired' || existingStatus === 'Disabled') continue;

        const existingIsAll = isAllPackagesDiscount(existing);
        const overlappingPkgId = isAllTarget
          ? existing.package_ids[0]
          : existingIsAll
          ? packageIds[0]
          : packageIds.find((pkgId) => discountAppliesToPackage(existing, pkgId, pkgId));

        if (!overlappingPkgId) continue;

        const candStart = startMs ?? -Infinity;
        const candEnd = endMs ?? Infinity;
        const existStart = existing.start_date ? new Date(existing.start_date).getTime() : -Infinity;
        const existEnd = existing.end_date ? new Date(existing.end_date).getTime() : Infinity;

        if (candStart <= existEnd && existStart <= candEnd) {
          const pkgName =
            overlappingPkgId === '*'
              ? 'All Packages'
              : availablePackages.find((p) => p.id === overlappingPkgId)?.name ||
                findCanonicalPackage(overlappingPkgId)?.name ||
                overlappingPkgId;
          return {
            valid: false,
            error: `Package "${pkgName}" already has an active or scheduled discount ("${existing.name}"). Only one active discount is allowed per package at a time.`,
          };
        }
      }
    }
  }

  return {
    valid: true,
    sanitized: {
      name,
      description: String(payload.description || '').trim(),
      discount_type: discountType,
      discount_amount: discountType === 'percentage' ? Number(amount) : Math.round(amount),
      discount_percentage: discountType === 'percentage' ? Number(amount) : null,
      package_ids: packageIds,
      start_date: payload.start_date ? new Date(payload.start_date).toISOString() : null,
      end_date: payload.end_date ? new Date(payload.end_date).toISOString() : null,
      is_active: isActive,
      banner_text: payload.banner_text ? String(payload.banner_text).trim() : null,
      badge_text: payload.badge_text ? String(payload.badge_text).trim() : null,
    },
  };
}

export async function createDiscount(payload: DiscountInputPayload, authToken?: string): Promise<DiscountRecord> {
  const existing = await getAllDiscounts(authToken);
  const validation = await validateDiscountPayload(payload, existing, undefined, authToken);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(validation.error || 'Invalid discount payload');
  }

  const nowIso = new Date().toISOString();
  const newRecord: DiscountRecord = {
    id: crypto.randomUUID(),
    ...validation.sanitized,
    created_at: nowIso,
    updated_at: nowIso,
  };

  const client = getDbClient(authToken);
  try {
    await client.from('discounts').insert([newRecord]);
  } catch (_err) {
    // Fallback handled by persistAllDiscounts
  }

  const updatedList = [newRecord, ...existing];
  await persistAllDiscounts(updatedList, authToken);
  return newRecord;
}

export async function updateDiscount(
  id: string,
  payload: DiscountInputPayload,
  authToken?: string
): Promise<DiscountRecord> {
  const existing = await getAllDiscounts(authToken);
  const targetIdx = existing.findIndex((d) => d.id === id);
  if (targetIdx === -1) {
    throw new Error('Discount not found.');
  }

  const validation = await validateDiscountPayload(payload, existing, id, authToken);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(validation.error || 'Invalid discount payload');
  }

  const updatedRecord: DiscountRecord = {
    ...existing[targetIdx],
    ...validation.sanitized,
    id,
    updated_at: new Date().toISOString(),
  };

  const client = getDbClient(authToken);
  try {
    await client.from('discounts').update(updatedRecord).eq('id', id);
  } catch (_err) {
    // Fallback handled by persistAllDiscounts
  }

  const updatedList = [...existing];
  updatedList[targetIdx] = updatedRecord;
  await persistAllDiscounts(updatedList, authToken);
  return updatedRecord;
}

export async function toggleDiscountStatus(
  id: string,
  isActive: boolean,
  authToken?: string
): Promise<DiscountRecord> {
  const existing = await getAllDiscounts(authToken);
  const target = existing.find((d) => d.id === id);
  if (!target) {
    throw new Error('Discount not found.');
  }

  return updateDiscount(
    id,
    {
      name: target.name,
      description: target.description,
      discount_type: target.discount_type || 'fixed',
      discount_amount: target.discount_amount,
      discount_percentage: target.discount_percentage,
      package_ids: target.package_ids,
      start_date: target.start_date,
      end_date: target.end_date,
      is_active: isActive,
      banner_text: target.banner_text,
      badge_text: target.badge_text,
    },
    authToken
  );
}

export async function deleteDiscount(id: string, authToken?: string): Promise<void> {
  const existing = await getAllDiscounts(authToken);
  const filtered = existing.filter((d) => d.id !== id);

  const client = getDbClient(authToken);
  try {
    await client.from('discounts').delete().eq('id', id);
  } catch (_err) {
    // Ignore if table doesn't exist
  }

  await persistAllDiscounts(filtered, authToken);
}

function parseSingleDurationInput(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
    return -1;
  }
  if (typeof raw === 'number') {
    return isSupportedOrderDurationMonths(raw) ? raw : -1;
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed) return null;
  const exactMatch = /^(1|2|3|4|6|12)(?:\s*months?)?$/i.exec(trimmed);
  if (!exactMatch) {
    return -1;
  }
  const n = Number(exactMatch[1]);
  return isSupportedOrderDurationMonths(n) ? n : -1;
}

export function parseSupportedOrderDurationMonths(
  duration?: unknown,
  durationMonths?: unknown
): SupportedOrderDurationMonths {
  const makeDurationErr = (msg: string, code: string): Error => {
    const err: any = new Error(msg);
    err.code = code;
    err.statusCode = 400;
    return err;
  };

  const parsedStr = parseSingleDurationInput(duration);
  if (parsedStr === -1) {
    throw makeDurationErr(
      `Invalid subscription duration "${String(duration)}". Supported durations are 1, 2, 3, 4, 6, and 12 months.`,
      'INVALID_ORDER_DURATION'
    );
  }

  const parsedNum = parseSingleDurationInput(durationMonths);
  if (parsedNum === -1) {
    throw makeDurationErr(
      `Invalid subscription durationMonths "${String(durationMonths)}". Supported durations are 1, 2, 3, 4, 6, and 12 months.`,
      'INVALID_ORDER_DURATION'
    );
  }

  if (parsedStr !== null && parsedNum !== null && parsedStr !== parsedNum) {
    throw makeDurationErr(
      `Conflicting duration metadata: duration "${String(duration)}" (${parsedStr} months) does not match durationMonths=${parsedNum}.`,
      'CONFLICTING_DURATION_METADATA'
    );
  }

  const finalMonths = parsedNum ?? parsedStr ?? 1;
  if (!isSupportedOrderDurationMonths(finalMonths)) {
    throw makeDurationErr(
      `Unsupported subscription duration (${finalMonths} months). Supported durations are 1, 2, 3, 4, 6, and 12 months.`,
      'INVALID_ORDER_DURATION'
    );
  }
  return finalMonths;
}

export function parseDurationMonths(duration?: string | number | null): number {
  const parsed = parseSingleDurationInput(duration);
  if (parsed !== null && parsed > 0) return parsed;
  if (parsed === -1) {
    const norm = String(duration || '').trim();
    const m = /^(\d+)/.exec(norm);
    if (m) {
      const n = Number(m[1]);
      if (isSupportedOrderDurationMonths(n)) return n;
    }
  }
  return 1;
}

export interface ResolvedAuthoritativeTierInfo {
  tierId: CanonicalTierId;
  tierKey: CanonicalTierKey;
  category: 'SIM' | 'ROUTER';
  quotaMode: 'finite' | 'unlimited';
  monthlyQuotaGb: number | null;
  packageTypeLabel: string;
  dataLimitLabel: string;
}

export function resolveAuthoritativeTierFromParams(
  pricing: PlanPricingConfig,
  params: {
    tierId?: string | null;
    planId?: string | null;
    category?: string | null;
    packageType?: string | null;
    type?: string | null;
    dataLimit?: string | null;
    monthlyQuotaGb?: unknown;
    matchedPackage?: StorePackageDefinition | null;
    packageId?: string | null;
    packageName?: string | null;
    strictValidation?: boolean;
  }
): ResolvedAuthoritativeTierInfo {
  const norm = normalizePlanPricingConfig(pricing);
  const strict = Boolean(params.strictValidation);
  const matchedPkg =
    params.matchedPackage ||
    findCanonicalPackage(params.packageId) ||
    findCanonicalPackage(params.packageName) ||
    null;
  const pkgQuotas = getEffectivePackageTierQuotas(
    norm,
    matchedPkg
      ? { packageId: matchedPkg.id, packageName: matchedPkg.name }
      : params.packageId || params.packageName
      ? { packageId: params.packageId, packageName: params.packageName }
      : undefined
  );

  const makeQuotaError = (message: string, code: string = 'INVALID_QUOTA_METADATA'): Error => {
    const err: any = new Error(message);
    err.code = code;
    err.statusCode = 400;
    return err;
  };

  const mapFiniteGbToSimTier = (gb: number): { tierId: 'sim_50' | 'sim_100' | 'sim_200'; tierKey: 'sim50' | 'sim100' | 'sim200'; monthlyGb: number } | null => {
    if (gb === pkgQuotas.sim50Gb) {
      return { tierId: 'sim_50', tierKey: 'sim50', monthlyGb: pkgQuotas.sim50Gb };
    }
    if (gb === pkgQuotas.sim100Gb) {
      return { tierId: 'sim_100', tierKey: 'sim100', monthlyGb: pkgQuotas.sim100Gb };
    }
    if (gb === pkgQuotas.sim200Gb) {
      return { tierId: 'sim_200', tierKey: 'sim200', monthlyGb: pkgQuotas.sim200Gb };
    }
    if (!strict) {
      if (gb === 50) return { tierId: 'sim_50', tierKey: 'sim50', monthlyGb: pkgQuotas.sim50Gb };
      if (gb === 100) return { tierId: 'sim_100', tierKey: 'sim100', monthlyGb: pkgQuotas.sim100Gb };
      if (gb === 200) return { tierId: 'sim_200', tierKey: 'sim200', monthlyGb: pkgQuotas.sim200Gb };
    }
    return null;
  };

  const mapExplicitTierToken = (
    raw: unknown
  ): {
    tierId: CanonicalTierId;
    tierKey: CanonicalTierKey;
    category: 'SIM' | 'ROUTER';
    quotaMode: 'finite' | 'unlimited';
    monthlyGb: number | null;
  } | null => {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim().toLowerCase();
    if (!s) return null;
    if (s === 'sim_50' || s === 'sim50') {
      return { tierId: 'sim_50', tierKey: 'sim50', category: 'SIM', quotaMode: 'finite', monthlyGb: pkgQuotas.sim50Gb };
    }
    if (s === 'sim_100' || s === 'sim100') {
      return { tierId: 'sim_100', tierKey: 'sim100', category: 'SIM', quotaMode: 'finite', monthlyGb: pkgQuotas.sim100Gb };
    }
    if (s === 'sim_200' || s === 'sim200') {
      return { tierId: 'sim_200', tierKey: 'sim200', category: 'SIM', quotaMode: 'finite', monthlyGb: pkgQuotas.sim200Gb };
    }
    if (s === 'sim_unlimited' || s === 'simunlimited') {
      return { tierId: 'sim_unlimited', tierKey: 'simUnlimited', category: 'SIM', quotaMode: 'unlimited', monthlyGb: null };
    }
    if (s === 'router_unlimited' || s === 'routerunlimited') {
      return { tierId: 'router_unlimited', tierKey: 'routerUnlimited', category: 'ROUTER', quotaMode: 'unlimited', monthlyGb: null };
    }
    return null;
  };

  interface FieldQuotaSignal {
    field: string;
    tierId?: CanonicalTierId;
    category?: 'SIM' | 'ROUTER';
    quotaMode?: 'finite' | 'unlimited';
    monthlyGb?: number;
  }

  const parseFieldSignal = (field: string, raw: unknown): FieldQuotaSignal | null => {
    if (raw === undefined || raw === null) return null;
    if (typeof raw === 'boolean' || Array.isArray(raw) || typeof raw === 'object') {
      if (strict) {
        throw makeQuotaError(`Invalid quota metadata type in ${field}.`, 'INVALID_QUOTA_METADATA');
      }
      return null;
    }
    const str = String(raw).trim();
    if (!str) return null;
    const lower = str.toLowerCase();

    const directTier = mapExplicitTierToken(lower);
    if (directTier) {
      return {
        field,
        tierId: directTier.tierId,
        category: directTier.category,
        quotaMode: directTier.quotaMode,
        ...(directTier.monthlyGb !== null ? { monthlyGb: directTier.monthlyGb } : {}),
      };
    }

    // Check for negative or zero GB tokens (e.g. "0GB", "-50GB", "-100")
    if (/(?:^|[\s:(])-\d+\s*(?:gb|g|tb|mb|kb|bytes?)?\b/i.test(lower) || /\b0+(?:\.0+)?\s*(?:gb|g|tb|mb|kb)\b/i.test(lower)) {
      if (strict) {
        throw makeQuotaError(`Invalid non-positive data quota (${str}) in ${field}. Finite packages cannot have zero or negative quota.`, 'INVALID_QUOTA_METADATA');
      }
      return null;
    }

    const hasUnlimited = /\b(?:unlimited|unlimit|sim_unlimited|router_unlimited)\b/i.test(lower);
    const hasRouterWord = /\b(?:router|router_unlimited)\b/i.test(lower);
    const hasSimWord = /\bsim\b/i.test(lower);

    if (hasRouterWord && hasSimWord && strict) {
      throw makeQuotaError(`Conflicting SIM and Router category in ${field} ("${str}").`, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
    }

    const rawGbMatches = Array.from(lower.matchAll(/(?:^|\b)(-?\d+(?:\.\d+)?)\s*gb\b/gi)).map((m) => Number(m[1]));
    const explicitTierMatches: CanonicalTierId[] = [];
    if (/\bsim[\s_-]*50\b/i.test(lower) && rawGbMatches.length === 0) explicitTierMatches.push('sim_50');
    if (/\bsim[\s_-]*100\b/i.test(lower) && rawGbMatches.length === 0) explicitTierMatches.push('sim_100');
    if (/\bsim[\s_-]*200\b/i.test(lower) && rawGbMatches.length === 0) explicitTierMatches.push('sim_200');

    if (rawGbMatches.length > 0) {
      for (const n of rawGbMatches) {
        if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0 || n > MAX_FINITE_QUOTA_GB) {
          if (strict) {
            throw makeQuotaError(`Invalid finite data quota (${str}) in ${field}.`, 'INVALID_QUOTA_METADATA');
          }
          return null;
        }
      }
    }

    const distinctGb = Array.from(new Set(rawGbMatches));
    if (distinctGb.length > 1 || explicitTierMatches.length > 1) {
      if (strict) {
        throw makeQuotaError(`Ambiguous multiple quota values in ${field} ("${str}").`, 'AMBIGUOUS_QUOTA_METADATA');
      }
      return null;
    }

    const hasFinite = distinctGb.length === 1 || explicitTierMatches.length === 1;
    if (hasUnlimited && hasFinite) {
      if (strict) {
        throw makeQuotaError(`Conflicting finite and Unlimited quota metadata in ${field} ("${str}").`, 'CONFLICTING_QUOTA_METADATA');
      }
      return null;
    }

    if (distinctGb.length === 1) {
      const gbVal = distinctGb[0];
      const matchedSimTier = mapFiniteGbToSimTier(gbVal);
      if (!matchedSimTier) {
        if (strict) {
          throw makeQuotaError(
            `Unsupported finite data quota (${gbVal}GB) in ${field}. Available SIM finite tiers for ${matchedPkg?.name || 'this package'} are ${pkgQuotas.sim50Gb}GB, ${pkgQuotas.sim100Gb}GB, and ${pkgQuotas.sim200Gb}GB.`,
            'INVALID_QUOTA_METADATA'
          );
        }
        return null;
      }
      if (hasRouterWord && strict) {
        throw makeQuotaError(`Router packages do not support finite SIM quota (${gbVal}GB).`, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
      }
      return {
        field,
        tierId: matchedSimTier.tierId,
        category: 'SIM',
        quotaMode: 'finite',
        monthlyGb: matchedSimTier.monthlyGb,
      };
    }

    if (explicitTierMatches.length === 1) {
      const t = mapExplicitTierToken(explicitTierMatches[0])!;
      if (hasRouterWord && strict) {
        throw makeQuotaError(`Router packages do not support SIM tier (${t.tierId}).`, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
      }
      return {
        field,
        tierId: t.tierId,
        category: 'SIM',
        quotaMode: 'finite',
        monthlyGb: t.monthlyGb ?? undefined,
      };
    }

    if (hasUnlimited) {
      const cat: 'SIM' | 'ROUTER' | undefined = hasRouterWord ? 'ROUTER' : hasSimWord ? 'SIM' : undefined;
      return {
        field,
        tierId: cat === 'ROUTER' ? 'router_unlimited' : cat === 'SIM' ? 'sim_unlimited' : undefined,
        category: cat,
        quotaMode: 'unlimited',
      };
    }

    // Check if field is tierId/planId with an unknown token
    if ((field === 'tierId' || field === 'planId') && strict) {
      throw makeQuotaError(`Unsupported or invalid plan tier "${str}".`, 'INVALID_QUOTA_METADATA');
    }

    return null;
  };

  // Validate explicit monthlyQuotaGb if provided
  let explicitMonthlyGbSignal: FieldQuotaSignal | null = null;
  if (params.monthlyQuotaGb !== undefined && params.monthlyQuotaGb !== null && params.monthlyQuotaGb !== '') {
    const gbVal = validateSafeFiniteQuotaGb(params.monthlyQuotaGb, 'monthlyQuotaGb');
    const matchedSim = mapFiniteGbToSimTier(gbVal);
    if (!matchedSim) {
      throw makeQuotaError(
        `Unsupported monthly_quota_gb (${gbVal}GB). Available SIM finite tiers for ${matchedPkg?.name || 'this package'} are ${pkgQuotas.sim50Gb}GB, ${pkgQuotas.sim100Gb}GB, and ${pkgQuotas.sim200Gb}GB.`,
        'INVALID_QUOTA_METADATA'
      );
    }
    explicitMonthlyGbSignal = {
      field: 'monthlyQuotaGb',
      tierId: matchedSim.tierId,
      category: 'SIM',
      quotaMode: 'finite',
      monthlyGb: matchedSim.monthlyGb,
    };
  }

  const rawCat = String(params.category || '').trim().toUpperCase();
  if (strict && rawCat && rawCat !== 'SIM' && rawCat !== 'ROUTER') {
    throw makeQuotaError(`Invalid package category "${params.category}".`, 'CONFLICTING_PACKAGE_CATEGORY_METADATA');
  }

  const submittedCategory: 'SIM' | 'ROUTER' | null =
    rawCat === 'ROUTER' ? 'ROUTER' : rawCat === 'SIM' ? 'SIM' : null;

  if (strict && matchedPkg && submittedCategory && matchedPkg.category !== submittedCategory) {
    throw makeQuotaError(
      `Submitted category "${submittedCategory}" conflicts with package "${matchedPkg.name}" category "${matchedPkg.category}".`,
      'CONFLICTING_PACKAGE_CATEGORY_METADATA'
    );
  }

  const signals: FieldQuotaSignal[] = [
    parseFieldSignal('tierId', params.tierId),
    parseFieldSignal('planId', params.planId),
    parseFieldSignal('packageType', params.packageType),
    parseFieldSignal('type', params.type),
    parseFieldSignal('dataLimit', params.dataLimit),
    explicitMonthlyGbSignal,
  ].filter(Boolean) as FieldQuotaSignal[];

  const effectiveCategory: 'SIM' | 'ROUTER' =
    matchedPkg?.category ||
    submittedCategory ||
    signals.find((s) => s.category)?.category ||
    'SIM';

  if (strict) {
    for (const sig of signals) {
      if (sig.category && sig.category !== effectiveCategory) {
        throw makeQuotaError(
          `Conflicting package category in ${sig.field}: ${sig.category} cannot be used with a ${effectiveCategory} package.`,
          'CONFLICTING_PACKAGE_CATEGORY_METADATA'
        );
      }
      if (effectiveCategory === 'ROUTER' && sig.quotaMode === 'finite') {
        throw makeQuotaError(
          'Router packages only support Router Unlimited and cannot use finite SIM data tiers.',
          'CONFLICTING_PACKAGE_CATEGORY_METADATA'
        );
      }
    }

    const distinctModes = new Set(signals.map((s) => s.quotaMode).filter(Boolean));
    if (distinctModes.size > 1) {
      throw makeQuotaError(
        'Conflicting quota metadata: both finite GB and Unlimited specified.',
        'CONFLICTING_QUOTA_METADATA'
      );
    }

    const distinctTierIds = new Set(signals.map((s) => s.tierId).filter(Boolean));
    if (distinctTierIds.size > 1) {
      throw makeQuotaError(
        `Conflicting SIM tier metadata (${Array.from(distinctTierIds).join(' vs ')}).`,
        'CONFLICTING_QUOTA_METADATA'
      );
    }

    const distinctMonthlyGb = new Set(
      signals.map((s) => s.monthlyGb).filter((g): g is number => typeof g === 'number')
    );
    if (distinctMonthlyGb.size > 1) {
      throw makeQuotaError(
        `Conflicting monthly GB allowances (${Array.from(distinctMonthlyGb).join('GB vs ')}GB).`,
        'CONFLICTING_QUOTA_METADATA'
      );
    }
  }

  if (effectiveCategory === 'ROUTER') {
    return {
      tierId: 'router_unlimited',
      tierKey: 'routerUnlimited',
      category: 'ROUTER',
      quotaMode: 'unlimited',
      monthlyQuotaGb: null,
      packageTypeLabel: 'Router Unlimited',
      dataLimitLabel: 'Unlimited',
    };
  }

  // Category is SIM
  const resolvedSignalTierId = signals.find((s) => s.tierId && s.tierId !== 'router_unlimited')?.tierId;
  const resolvedQuotaMode = signals.find((s) => s.quotaMode)?.quotaMode;

  let finalSimTierId: 'sim_50' | 'sim_100' | 'sim_200' | 'sim_unlimited' = 'sim_100';
  if (resolvedSignalTierId && resolvedSignalTierId !== 'router_unlimited') {
    finalSimTierId = resolvedSignalTierId;
  } else if (resolvedQuotaMode === 'unlimited') {
    finalSimTierId = 'sim_unlimited';
  } else if (matchedPkg) {
    if (matchedPkg.tierKey === 'simUnlimited') finalSimTierId = 'sim_unlimited';
    else if (matchedPkg.tierKey === 'sim200') finalSimTierId = 'sim_200';
    else if (matchedPkg.tierKey === 'sim50') finalSimTierId = 'sim_50';
    else finalSimTierId = 'sim_100';
  }

  if (finalSimTierId === 'sim_unlimited') {
    return {
      tierId: 'sim_unlimited',
      tierKey: 'simUnlimited',
      category: 'SIM',
      quotaMode: 'unlimited',
      monthlyQuotaGb: null,
      packageTypeLabel: 'SIM Unlimited',
      dataLimitLabel: 'Unlimited',
    };
  }

  if (finalSimTierId === 'sim_50') {
    return {
      tierId: 'sim_50',
      tierKey: 'sim50',
      category: 'SIM',
      quotaMode: 'finite',
      monthlyQuotaGb: pkgQuotas.sim50Gb,
      packageTypeLabel: `SIM ${pkgQuotas.sim50Gb}GB`,
      dataLimitLabel: `${pkgQuotas.sim50Gb}GB`,
    };
  }

  if (finalSimTierId === 'sim_200') {
    return {
      tierId: 'sim_200',
      tierKey: 'sim200',
      category: 'SIM',
      quotaMode: 'finite',
      monthlyQuotaGb: pkgQuotas.sim200Gb,
      packageTypeLabel: `SIM ${pkgQuotas.sim200Gb}GB`,
      dataLimitLabel: `${pkgQuotas.sim200Gb}GB`,
    };
  }

  return {
    tierId: 'sim_100',
    tierKey: 'sim100',
    category: 'SIM',
    quotaMode: 'finite',
    monthlyQuotaGb: pkgQuotas.sim100Gb,
    packageTypeLabel: `SIM ${pkgQuotas.sim100Gb}GB`,
    dataLimitLabel: `${pkgQuotas.sim100Gb}GB`,
  };
}

/**
 * Authoritative base price calculation using live Supabase settings('app') pricing.
 */
export function getBaseOriginalPriceWithConfig(
  pricing: PlanPricingConfig,
  params: {
    packageId?: string;
    packageName?: string;
    category?: string;
    packageType?: string;
    type?: string;
    dataLimit?: string;
    tierId?: string;
    planId?: string;
    monthlyQuotaGb?: unknown;
    duration?: string;
    durationMonths?: unknown;
    strictValidation?: boolean;
  }
): {
  originalPrice: number;
  baseMonthly: number;
  months: number;
  matchedPackage?: StorePackageDefinition;
  resolvedTier: CanonicalTierKey;
  tierInfo: ResolvedAuthoritativeTierInfo;
} {
  const norm = normalizePlanPricingConfig(pricing);
  const matchedPkg =
    findCanonicalPackage(params.packageId) || findCanonicalPackage(params.packageName);

  const tierInfo = resolveAuthoritativeTierFromParams(norm, {
    tierId: params.tierId,
    planId: params.planId,
    category: params.category,
    packageType: params.packageType,
    type: params.type,
    dataLimit: params.dataLimit,
    monthlyQuotaGb: params.monthlyQuotaGb,
    matchedPackage: matchedPkg || null,
    packageId: params.packageId || null,
    packageName: params.packageName || null,
    strictValidation: params.strictValidation,
  });

  const resolvedTier = tierInfo.tierKey;

  const candidatePkgIds = [
    params.packageId ? String(params.packageId).trim() : undefined,
    params.packageId ? normalizePackageSlug(params.packageId) : undefined,
    params.packageName ? normalizePackageSlug(params.packageName) : undefined,
    matchedPkg?.id,
  ].filter(Boolean) as string[];

  const getStandardTierPrice = (tk: CanonicalTierKey): number => {
    if (tk === 'routerUnlimited') return norm.routerUnlimited;
    if (tk === 'simUnlimited') return norm.simUnlimited;
    if (tk === 'sim200') return norm.sim200;
    if (tk === 'sim50') return norm.sim50;
    return norm.sim100;
  };

  let customOverridePrice: number | null = null;
  if (norm.packagePrices) {
    const normalizedPkgPrices: Record<string, number> = {};
    for (const [k, v] of Object.entries(norm.packagePrices)) {
      const num = Number(v);
      if (Number.isFinite(num) && num >= MIN_PACKAGE_PRICE_LKR && num <= MAX_PACKAGE_PRICE_LKR) {
        writeNormalizedPackagePriceEntry(normalizedPkgPrices, k, Math.round(num));
      }
    }
    const tierSuffixes = Array.from(
      new Set([resolvedTier, tierInfo.tierId, resolvedTier.toLowerCase()])
    );
    // 1. Check tier-specific override key first (e.g. "dialog_tiktok:sim50", "dialog_tiktok:sim_50", or "hutch_zoom:simUnlimited")
    for (const cid of candidatePkgIds) {
      for (const suffix of tierSuffixes) {
        const tierSpecificVal = Number(normalizedPkgPrices[`${cid}:${suffix}`]);
        if (Number.isFinite(tierSpecificVal) && tierSpecificVal > 0) {
          customOverridePrice = Math.round(tierSpecificVal);
          break;
        }
      }
      if (customOverridePrice !== null) break;
    }

    // 2. Otherwise check package base override (applies directly when resolvedTier matches matchedPkg.tierKey)
    if (customOverridePrice === null) {
      for (const cid of candidatePkgIds) {
        const val = Number(normalizedPkgPrices[cid]);
        if (Number.isFinite(val) && val > 0) {
          if (!matchedPkg || resolvedTier === matchedPkg.tierKey) {
            customOverridePrice = Math.round(val);
            break;
          }
        }
      }
    }
  }

  let baseMonthly: number;
  if (customOverridePrice !== null) {
    baseMonthly = customOverridePrice;
  } else if (
    matchedPkg &&
    !DEFAULT_STORE_PACKAGES.some((d) => d.id === matchedPkg.id) &&
    matchedPkg.basePrice > 0 &&
    resolvedTier === matchedPkg.tierKey
  ) {
    baseMonthly = matchedPkg.basePrice;
  } else {
    baseMonthly = getStandardTierPrice(resolvedTier);
  }

  const months = params.strictValidation
    ? parseSupportedOrderDurationMonths(params.duration, params.durationMonths)
    : parseDurationMonths(params.duration ?? (params.durationMonths as any));
  return {
    originalPrice: Math.round(baseMonthly * months),
    baseMonthly,
    months,
    matchedPackage: matchedPkg,
    resolvedTier,
    tierInfo,
  };
}

/**
 * Synchronous helper for callers that already have PlanPricingConfig (defaults to DEFAULT_PLAN_PRICING).
 */
export function getBaseOriginalPrice(
  category?: string,
  packageType?: string,
  duration?: string,
  packageId?: string,
  pricing: PlanPricingConfig = DEFAULT_PLAN_PRICING
): number {
  return getBaseOriginalPriceWithConfig(pricing, {
    packageId,
    category,
    packageType,
    duration,
  }).originalPrice;
}

export interface PriceVerificationResult {
  packageId: string;
  packageName: string;
  tierId: CanonicalTierId;
  tierKey: CanonicalTierKey;
  category: 'SIM' | 'ROUTER';
  packageType: string;
  dataLimit: string;
  quotaMode: 'finite' | 'unlimited';
  monthlyQuotaGb: number | null;
  durationMonths: number;
  totalQuotaGb: number | null;
  totalQuotaBytes: number;
  originalPrice: number;
  discountAmount: number;
  discountPercentage: number;
  finalPrice: number;
  appliedDiscount: DiscountRecord | null;
  plans: PlanPricingConfig;
}

/**
 * Pure helper to calculate discounted price given an original price, active discount record,
 * and duration in months.
 * Guarantees Total = (Effective Monthly Package Price) * Number of Months.
 */
export function applySingleDiscount(
  originalPrice: number,
  matchedDiscount: DiscountRecord | null,
  durationMonths: number = 1
): {
  originalPrice: number;
  discountAmount: number;
  discountPercentage: number;
  finalPrice: number;
} {
  const safeMonths = Number.isFinite(durationMonths) && durationMonths > 0 ? Math.round(durationMonths) : 1;
  const safeOriginal = Math.max(0, Math.round(Number(originalPrice) || 0));
  if (!matchedDiscount) {
    return {
      originalPrice: safeOriginal,
      discountAmount: 0,
      discountPercentage: 0,
      finalPrice: safeOriginal,
    };
  }

  const discountType: DiscountType =
    matchedDiscount.discount_type === 'percentage' ? 'percentage' : 'fixed';

  const monthlyOriginal = safeMonths > 1 ? Math.round(safeOriginal / safeMonths) : safeOriginal;
  let monthlyDiscount = 0;
  if (discountType === 'percentage') {
    const pct = Math.min(100, Math.max(0, Number(matchedDiscount.discount_amount) || 0));
    monthlyDiscount = Math.round((monthlyOriginal * pct) / 100);
  } else {
    monthlyDiscount = Math.max(0, Math.round(Number(matchedDiscount.discount_amount) || 0));
  }

  const clampedMonthlyDiscount = Math.min(monthlyOriginal, monthlyDiscount);
  const effectiveMonthlyPrice = Math.max(0, monthlyOriginal - clampedMonthlyDiscount);
  const finalPrice = Math.max(0, Math.round(effectiveMonthlyPrice * safeMonths));
  const discountAmount = Math.max(0, safeOriginal - finalPrice);

  const discountPercentage =
    discountType === 'percentage'
      ? Math.min(100, Math.max(0, Math.round(Number(matchedDiscount.discount_amount) || 0)))
      : safeOriginal > 0
      ? Math.round((discountAmount / safeOriginal) * 100)
      : 0;

  return {
    originalPrice: safeOriginal,
    discountAmount,
    discountPercentage,
    finalPrice,
  };
}

/**
 * Server-side authoritative order price and data quota calculation.
 * Always reads fresh package pricing from Supabase `settings` (id = 'app') and active discounts.
 */
export async function calculateVerifiedOrderPrice(params: {
  packageId?: string;
  packageName?: string;
  category?: string;
  packageType?: string;
  type?: string;
  dataLimit?: string;
  tierId?: string;
  planId?: string;
  monthlyQuotaGb?: unknown;
  duration?: string;
  durationMonths?: unknown;
  strictValidation?: boolean;
  customPlans?: PlanPricingConfig;
  customPricing?: PlanPricingConfig;
  customDiscounts?: DiscountRecord[];
  customPackages?: StorePackageDefinition[];
}): Promise<PriceVerificationResult> {
  const effectiveCustomPlans = params.customPlans || params.customPricing;
  const rawPlans = effectiveCustomPlans || (await getLivePlanPricing(true));
  const livePlans = normalizePlanPricingConfig(rawPlans);

  if (params.customPackages) {
    for (const cp of params.customPackages) {
      if (cp.enabled === false) {
        const targetIds = getAllIdentifiersForPackage(params.packageId, params.packageName);
        if (targetIds.has(cp.id.toLowerCase()) || targetIds.has(cp.name.toLowerCase())) {
          throw new Error(`Package "${cp.name}" is currently inactive or unavailable for purchase.`);
        }
      } else {
        registerDynamicPackage(cp);
      }
    }
  } else if (!effectiveCustomPlans && !params.customDiscounts) {
    // Refresh dynamic packages and check if requested package is disabled in provision_templates
    try {
      const client = getDbClient();
      const { data: tplRows } = await client.from('provision_templates').select('*');
      if (Array.isArray(tplRows)) {
        const reqIdentifiers = getAllIdentifiersForPackage(params.packageId, params.packageName);
        for (const row of tplRows) {
          const rId = String(row.id || '').trim().toLowerCase();
          const rName = String(row.package_name || row.name || '').trim().toLowerCase();
          const isEnabled = row.enabled !== false && row.is_active !== false;
          if (!isEnabled && ((rId && reqIdentifiers.has(rId)) || (rName && reqIdentifiers.has(rName)))) {
            throw new Error(`Package "${row.package_name || row.name}" is currently inactive or unavailable for purchase.`);
          }
        }
      }
      await getAllAvailablePackages(undefined, false);
    } catch (err: any) {
      if (err?.message?.includes('inactive or unavailable')) {
        throw err;
      }
    }
  }

  const { originalPrice, months, matchedPackage, tierInfo } = getBaseOriginalPriceWithConfig(livePlans, {
    ...params,
    strictValidation: params.strictValidation ?? true,
  });

  let totalQuotaGb: number | null = null;
  let totalQuotaBytes = 0;
  if (tierInfo.quotaMode === 'finite') {
    const converted = convertMonthlyGbToSafeBytes(tierInfo.monthlyQuotaGb, months);
    totalQuotaGb = converted.totalGb;
    totalQuotaBytes = converted.totalBytes;
  }

  const resolvedPkgId = matchedPackage?.id || String(params.packageId || '').trim();
  const resolvedPkgName = matchedPackage?.name || String(params.packageName || '').trim();

  const activeDiscounts = params.customDiscounts
    ? params.customDiscounts.filter((d) => isDiscountCurrentlyActive(d))
    : await getActiveDiscounts();

  const extraIds = [
    params.packageId,
    params.packageName,
    matchedPackage?.id,
    matchedPackage?.name,
    matchedPackage?.templateId,
    ...(matchedPackage?.aliases || []),
  ];

  // Prefer a package-specific active discount first, otherwise an all-packages ('*') active discount
  const specificDiscount =
    activeDiscounts.find(
      (d) => !isAllPackagesDiscount(d) && discountAppliesToPackage(d, resolvedPkgId, resolvedPkgName, extraIds)
    ) || null;
  const globalDiscount =
    activeDiscounts.find(
      (d) => isAllPackagesDiscount(d) && discountAppliesToPackage(d, resolvedPkgId, resolvedPkgName, extraIds)
    ) || null;

  const matchedDiscount = specificDiscount || globalDiscount;
  const calc = applySingleDiscount(originalPrice, matchedDiscount, months);

  if (!Number.isFinite(calc.finalPrice) || calc.finalPrice < 1) {
    const err: any = new Error(
      `Computed checkout price (LKR ${calc.finalPrice}) is invalid. Final payable amount must be at least LKR 1.`
    );
    err.statusCode = 400;
    err.code = 'INVALID_DISCOUNTED_PRICE';
    throw err;
  }

  return {
    packageId: resolvedPkgId,
    packageName: resolvedPkgName,
    tierId: tierInfo.tierId,
    tierKey: tierInfo.tierKey,
    category: tierInfo.category,
    packageType: tierInfo.packageTypeLabel,
    dataLimit: tierInfo.dataLimitLabel,
    quotaMode: tierInfo.quotaMode,
    monthlyQuotaGb: tierInfo.monthlyQuotaGb,
    durationMonths: months,
    totalQuotaGb,
    totalQuotaBytes,
    originalPrice: calc.originalPrice,
    discountAmount: calc.discountAmount,
    discountPercentage: calc.discountPercentage,
    finalPrice: calc.finalPrice,
    appliedDiscount: matchedDiscount,
    plans: livePlans,
  };
}

