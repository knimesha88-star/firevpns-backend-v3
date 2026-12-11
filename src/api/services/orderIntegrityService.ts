import crypto from 'crypto';

const DEFAULT_PUBLIC_ANON_KEY = 'sb_publishable_yUbm1pnfUsJy0GeUHXtYGA_iu9XRdSb';

export const ORDER_INTEGRITY_SIG_VERSION = 2;

export const RESERVED_SERVER_ORDER_METADATA_KEYS = [
  'quota_verified_by_server',
  'trial_verified_by_server',
  'is_trial',
  'isTrial',
  'trial',
  'verified_plan_id',
  'selected_plan_id',
  'tier_key',
  'quota_mode',
  'is_unlimited',
  'total_quota_gb',
  'total_quota_bytes',
  'server_verification_sig',
  'server_sig_v',
  'server_sig_scope',
  'order_doc_id',
  'renewal_request_id',
  'tier_upgrade_verified',
  'manual_billing_only',
] as const;

export const RESERVED_SERVER_PRICING_METADATA_KEYS = [
  'original_price',
  'discount_amount',
  'discount_percentage',
  'final_price',
  'price',
] as const;

export const MODERN_CHECKOUT_ORDER_METADATA_KEYS = [
  'monthly_quota_gb',
  'client_fallback_submitted',
  'original_price',
  'discount_amount',
  'discount_percentage',
  'final_price',
] as const;

function isTruthyTrialFlag(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'yes';
  }
  return false;
}

function isExplicitTrialFlagPresent(val: unknown): boolean {
  if (val === undefined || val === null || val === '' || val === false) return false;
  if (typeof val === 'string' && val.trim().toLowerCase() === 'false') return false;
  return true;
}

function isTrialDurationLabel(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase().replace(/\s+/g, ' ');
  return (
    norm === '1 day' ||
    norm === '1-day' ||
    norm === '24 hours' ||
    norm === '24h' ||
    norm === '1d' ||
    norm.includes('free trial')
  );
}

function isTrialPaymentMethodLabel(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  const norm = val.trim().toLowerCase().replace(/\s+/g, ' ');
  return norm === 'free trial' || norm.includes('free trial');
}

export function hasUntrustedOrExplicitTrialIndicators(input: {
  order?: Record<string, any> | null;
  extra?: Record<string, any> | null;
  body?: Record<string, any> | null;
}): boolean {
  const ord = input.order && typeof input.order === 'object' ? input.order : {};
  const extra = input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra) ? input.extra : {};
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body) ? input.body : {};
  const bodyMeta =
    body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata) ? body.metadata : {};

  if (isTruthyTrialFlag(ord.is_trial) || isTruthyTrialFlag(ord.isTrial) || isTruthyTrialFlag(ord.trial)) {
    return true;
  }

  const candidateOrderIds = [
    ord.order_id,
    extra.order_id,
    extra.orderId,
    body.orderId,
    body.order_id,
    body.clientOrderId,
  ];
  for (const cand of candidateOrderIds) {
    if (typeof cand === 'string' && cand.trim().toUpperCase().startsWith('TRIAL-')) {
      return true;
    }
  }

  const payStatusLower = String(ord.payment_status || '').trim().toLowerCase();
  if (payStatusLower === 'free trial' || payStatusLower === 'pending trial approval') {
    return true;
  }

  for (const bag of [extra, body, bodyMeta]) {
    if (
      isExplicitTrialFlagPresent(bag.is_trial) ||
      isExplicitTrialFlagPresent(bag.isTrial) ||
      isExplicitTrialFlagPresent(bag.trial) ||
      isExplicitTrialFlagPresent(bag.trial_verified_by_server)
    ) {
      return true;
    }
    if (isTrialPaymentMethodLabel(bag.paymentMethod) || isTrialPaymentMethodLabel(bag.payment_method)) {
      return true;
    }
    if (isTrialDurationLabel(bag.duration)) {
      return true;
    }
  }

  return false;
}

function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      return null;
    }
    const payloadB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (payloadB64.length % 4)) % 4;
    const decoded = Buffer.from(payloadB64 + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isValidServiceRoleKeyForSigning(
  candidate?: string | null,
  knownPublicKeys: Array<string | undefined | null> = [],
  nowMs: number = Date.now()
): boolean {
  const key = String(candidate || '').trim();
  if (!key || key.length < 20) return false;

  if (key.startsWith('sb_publishable_')) return false;

  const normalizedPublicKeys = new Set(
    [DEFAULT_PUBLIC_ANON_KEY, ...knownPublicKeys]
      .map((k) => String(k || '').trim())
      .filter(Boolean)
  );
  if (normalizedPublicKeys.has(key)) return false;

  if (key.startsWith('sb_secret_')) {
    return key.length >= 24;
  }

  if (key.includes('.')) {
    const payload = decodeJwtPayload(key);
    if (!payload) return false;
    if (String(payload.role || '').toLowerCase().trim() !== 'service_role') {
      return false;
    }
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      if (payload.exp * 1000 <= nowMs) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function makeIntegrityError(
  code: string,
  message: string,
  statusCode: number = 400
): Error & { code: string; status: number; statusCode: number; beforeExternalWrite: boolean; xuiUncertain: boolean } {
  const err: any = new Error(message);
  err.code = code;
  err.status = statusCode;
  err.statusCode = statusCode;
  err.beforeExternalWrite = true;
  err.xuiUncertain = false;
  return err;
}

export function resolveServerSigningKey(explicitSecret?: string): Buffer {
  const knownPublicKeys = [
    process.env.SUPABASE_ANON_KEY,
    process.env.VITE_SUPABASE_ANON_KEY,
    process.env.SUPABASE_KEY,
  ];

  let selectedRawKey: string | null = null;

  if (explicitSecret !== undefined) {
    const cleanExplicit = String(explicitSecret || '').trim();
    if (!isValidServiceRoleKeyForSigning(cleanExplicit, knownPublicKeys)) {
      throw makeIntegrityError(
        'SIGNING_KEY_UNAVAILABLE',
        'Order integrity signing key is unavailable or invalid (explicit secret is not a valid Supabase service-role key).',
        500
      );
    }
    selectedRawKey = cleanExplicit;
  } else {
    const primaryEnv = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const aliasEnv = String(process.env.SUPABASE_SERVICE_KEY || '').trim();

    if (primaryEnv.length > 0) {
      // Do NOT silently fall back to SUPABASE_SERVICE_KEY when SUPABASE_SERVICE_ROLE_KEY is configured
      if (!isValidServiceRoleKeyForSigning(primaryEnv, knownPublicKeys)) {
        throw makeIntegrityError(
          'SIGNING_KEY_UNAVAILABLE',
          'Order integrity signing key is unavailable: SUPABASE_SERVICE_ROLE_KEY is invalid, expired, or non-service-role.',
          500
        );
      }
      selectedRawKey = primaryEnv;
    } else if (aliasEnv.length > 0) {
      if (!isValidServiceRoleKeyForSigning(aliasEnv, knownPublicKeys)) {
        throw makeIntegrityError(
          'SIGNING_KEY_UNAVAILABLE',
          'Order integrity signing key is unavailable: SUPABASE_SERVICE_KEY is invalid, expired, or non-service-role.',
          500
        );
      }
      selectedRawKey = aliasEnv;
    } else {
      throw makeIntegrityError(
        'SIGNING_KEY_UNAVAILABLE',
        'Order integrity signing key is unavailable: verified Supabase service-role key is not configured.',
        500
      );
    }
  }

  return crypto
    .createHmac('sha256', 'firevpns:order_integrity_v2_key_derivation')
    .update(selectedRawKey)
    .digest();
}

export function stripUntrustedServerOrderFields(
  meta: Record<string, any> | null | undefined,
  options?: { preservePricingDisplayHints?: boolean }
): Record<string, any> {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return {};
  }
  const clean: Record<string, any> = { ...meta };
  for (const key of RESERVED_SERVER_ORDER_METADATA_KEYS) {
    delete clean[key];
  }
  if (!options?.preservePricingDisplayHints) {
    for (const key of RESERVED_SERVER_PRICING_METADATA_KEYS) {
      delete clean[key];
    }
  }
  return clean;
}

export function hasServerReservedOrderKeys(
  meta: Record<string, any> | null | undefined
): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return false;
  }
  for (const key of RESERVED_SERVER_ORDER_METADATA_KEYS) {
    if (meta[key] !== undefined) {
      return true;
    }
  }
  return false;
}

export function hasModernOrServerReservedOrderFields(
  meta: Record<string, any> | null | undefined
): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return false;
  }
  if (hasServerReservedOrderKeys(meta)) {
    return true;
  }
  for (const key of MODERN_CHECKOUT_ORDER_METADATA_KEYS) {
    if (meta[key] !== undefined && meta[key] !== null && meta[key] !== '') {
      return true;
    }
  }
  const src = String(meta.source || '').trim().toLowerCase();
  if (src === 'store_checkout' || src === 'billing_page') {
    return true;
  }
  return false;
}

export function hasServerReservedRenewalKeys(
  meta: Record<string, any> | null | undefined
): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    return false;
  }
  for (const key of RESERVED_SERVER_ORDER_METADATA_KEYS) {
    if (meta[key] !== undefined) {
      return true;
    }
  }
  for (const key of RESERVED_SERVER_PRICING_METADATA_KEYS) {
    if (meta[key] !== undefined) {
      return true;
    }
  }
  if (meta.monthly_quota_gb !== undefined && meta.monthly_quota_gb !== null && meta.monthly_quota_gb !== '') {
    return true;
  }
  return false;
}

export function parseExactMoneyMinorUnits(
  raw: unknown,
  fieldName: string = 'amount',
  options?: { minMinor?: number; maxMinor?: number; allowNull?: boolean }
): number | null {
  const minMinor = options?.minMinor ?? 0;
  const maxMinor = options?.maxMinor ?? 50_000_000; // LKR 500,000.00 default cap

  if (raw === null || raw === undefined || raw === '') {
    if (options?.allowNull) return null;
    throw makeIntegrityError(
      'INVALID_MONETARY_AMOUNT',
      `Invalid ${fieldName}: monetary value is required.`
    );
  }

  if (typeof raw === 'boolean' || typeof raw === 'object' || typeof raw === 'function' || typeof raw === 'bigint') {
    throw makeIntegrityError(
      'INVALID_MONETARY_AMOUNT',
      `Invalid ${fieldName}: monetary value must be an exact number or decimal string.`
    );
  }

  let strVal: string;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0) || raw < 0) {
      throw makeIntegrityError(
        'INVALID_MONETARY_AMOUNT',
        `Invalid ${fieldName}: monetary value must be a non-negative finite number.`
      );
    }
    strVal = String(raw);
    if (/[eE]/.test(strVal)) {
      throw makeIntegrityError(
        'INVALID_MONETARY_AMOUNT',
        `Invalid ${fieldName}: scientific notation is not allowed for monetary values.`
      );
    }
  } else if (typeof raw === 'string') {
    strVal = raw.trim();
  } else {
    throw makeIntegrityError(
      'INVALID_MONETARY_AMOUNT',
      `Invalid ${fieldName}: unsupported monetary type.`
    );
  }

  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(strVal)) {
    throw makeIntegrityError(
      'INVALID_MONETARY_AMOUNT',
      `Invalid ${fieldName} ("${String(raw)}"): must be a non-negative LKR amount with at most 2 decimal places.`
    );
  }

  const [wholePart, fracPart = ''] = strVal.split('.');
  const paddedFrac = (fracPart + '00').slice(0, 2);
  const minor = Number(wholePart) * 100 + Number(paddedFrac);

  if (!Number.isFinite(minor) || !Number.isSafeInteger(minor) || minor < minMinor || minor > maxMinor) {
    throw makeIntegrityError(
      'INVALID_MONETARY_AMOUNT',
      `Invalid ${fieldName} ("${String(raw)}"): amount is out of allowed bounds.`
    );
  }

  return minor;
}

export function minorUnitsToLkr(minorUnits: number): number {
  return minorUnits / 100;
}

export function parseStrictSafeInt(
  raw: unknown,
  fieldName: string = 'value',
  options?: { min?: number; max?: number; allowNull?: boolean; errorCode?: string }
): number | null {
  const errCode = options?.errorCode || 'INVALID_INTEGER_METADATA';
  const min = options?.min ?? 0;
  const max = options?.max ?? Number.MAX_SAFE_INTEGER;

  if (raw === null || raw === undefined || raw === '') {
    if (options?.allowNull) return null;
    throw makeIntegrityError(errCode, `Invalid ${fieldName}: integer value is required.`);
  }

  if (typeof raw === 'boolean' || typeof raw === 'object' || typeof raw === 'function' || typeof raw === 'bigint') {
    throw makeIntegrityError(errCode, `Invalid ${fieldName}: must be a strict safe integer.`);
  }

  let parsed: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || !Number.isSafeInteger(raw) || Object.is(raw, -0)) {
      throw makeIntegrityError(
        errCode,
        `Invalid ${fieldName} ("${String(raw)}"): fractional or non-safe integer values are not permitted.`
      );
    }
    parsed = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) {
      throw makeIntegrityError(
        errCode,
        `Invalid ${fieldName} ("${raw}"): must be an exact integer without decimals.`
      );
    }
    parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isSafeInteger(parsed) || String(parsed) !== trimmed) {
      throw makeIntegrityError(errCode, `Invalid ${fieldName} ("${raw}"): exceeds safe integer range.`);
    }
  } else {
    throw makeIntegrityError(errCode, `Invalid ${fieldName}: unsupported integer type.`);
  }

  if (parsed < min || parsed > max) {
    throw makeIntegrityError(
      errCode,
      `Invalid ${fieldName} (${parsed}): must be an integer between ${min} and ${max}.`
    );
  }

  return parsed;
}

export interface OrderIntegrityInput {
  entityType?: 'order' | 'renewal';
  order?: {
    id?: string | null;
    order_id?: string | null;
    order_doc_id?: string | null;
    renewal_request_id?: string | null;
    customer_id?: string | null;
    user_id?: string | null;
    email?: string | null;
    user_email?: string | null;
    package_name?: string | null;
    plan_name?: string | null;
    amount?: number | string | null;
    uuid?: string | null;
    vpn_account_id?: string | null;
    extend_uuid?: string | null;
  } | null;
  extra: Record<string, any>;
  explicitSecret?: string;
}

function resolveCanonicalScope(
  input: OrderIntegrityInput,
  ord: Record<string, any>,
  extra: Record<string, any>
): 'order' | 'renewal' {
  const explicitEntity = input.entityType;
  const rawExtraScope =
    extra.server_sig_scope !== undefined && extra.server_sig_scope !== null && String(extra.server_sig_scope).trim() !== ''
      ? String(extra.server_sig_scope).trim().toLowerCase()
      : null;

  if (rawExtraScope !== null && rawExtraScope !== 'order' && rawExtraScope !== 'renewal') {
    throw makeIntegrityError(
      'INVALID_SIGNATURE_SCOPE',
      `Invalid server_sig_scope "${String(extra.server_sig_scope)}".`,
      403
    );
  }

  if (explicitEntity && rawExtraScope && explicitEntity !== rawExtraScope) {
    throw makeIntegrityError(
      'SIGNATURE_SCOPE_MISMATCH',
      `Signature scope mismatch: expected "${explicitEntity}", found "${rawExtraScope}".`,
      403
    );
  }

  if (explicitEntity === 'order') {
    if (extra.renewal_request_id !== undefined && extra.renewal_request_id !== null && String(extra.renewal_request_id).trim() !== '') {
      throw makeIntegrityError(
        'SIGNATURE_SCOPE_MISMATCH',
        'Order metadata cannot carry a renewal_request_id.',
        403
      );
    }
    return 'order';
  }

  if (explicitEntity === 'renewal') {
    if (extra.order_doc_id !== undefined && extra.order_doc_id !== null && String(extra.order_doc_id).trim() !== '') {
      throw makeIntegrityError(
        'SIGNATURE_SCOPE_MISMATCH',
        'Renewal metadata cannot carry an order_doc_id.',
        403
      );
    }
    return 'renewal';
  }

  if (rawExtraScope === 'order' || rawExtraScope === 'renewal') {
    return rawExtraScope;
  }

  const hasRenewalSignal = Boolean(
    ord.renewal_request_id ||
      extra.renewal_request_id ||
      ord.user_id ||
      ord.user_email ||
      extra.vpn_account_id ||
      extra.uuid
  );
  return hasRenewalSignal ? 'renewal' : 'order';
}

export function buildCanonicalOrderIntegrityPayload(input: OrderIntegrityInput): string {
  const ord: Record<string, any> = input.order && typeof input.order === 'object' ? input.order : {};
  const extra: Record<string, any> =
    input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra) ? input.extra : {};

  const scope = resolveCanonicalScope(input, ord, extra);

  const rowId = ord.id !== undefined && ord.id !== null ? String(ord.id).trim() : '';
  let orderDocId: string | null = null;
  let renewalRequestId: string | null = null;

  if (scope === 'renewal') {
    if (extra.order_doc_id !== undefined && extra.order_doc_id !== null && String(extra.order_doc_id).trim() !== '') {
      throw makeIntegrityError(
        'SIGNATURE_SCOPE_MISMATCH',
        'Renewal signature payload cannot contain order_doc_id.',
        403
      );
    }
    const ordRenewId =
      ord.renewal_request_id !== undefined && ord.renewal_request_id !== null
        ? String(ord.renewal_request_id).trim()
        : rowId;
    const extraRenewId =
      extra.renewal_request_id !== undefined && extra.renewal_request_id !== null
        ? String(extra.renewal_request_id).trim()
        : '';

    if (ordRenewId && extraRenewId && ordRenewId !== extraRenewId) {
      throw makeIntegrityError(
        'CONFLICTING_RENEWAL_ID',
        `Renewal ID mismatch between row ("${ordRenewId}") and signed metadata ("${extraRenewId}").`,
        403
      );
    }
    renewalRequestId = ordRenewId || extraRenewId || null;
    if (!renewalRequestId) {
      throw makeIntegrityError(
        'MISSING_RENEWAL_ID_BINDING',
        'Renewal integrity signature requires an immutable renewal_request_id.',
        403
      );
    }
  } else {
    if (
      extra.renewal_request_id !== undefined &&
      extra.renewal_request_id !== null &&
      String(extra.renewal_request_id).trim() !== ''
    ) {
      throw makeIntegrityError(
        'SIGNATURE_SCOPE_MISMATCH',
        'Order signature payload cannot contain renewal_request_id.',
        403
      );
    }
    const ordDocId =
      ord.order_doc_id !== undefined && ord.order_doc_id !== null
        ? String(ord.order_doc_id).trim()
        : rowId;
    const extraDocId =
      extra.order_doc_id !== undefined && extra.order_doc_id !== null
        ? String(extra.order_doc_id).trim()
        : '';

    if (ordDocId && extraDocId && ordDocId !== extraDocId) {
      throw makeIntegrityError(
        'CONFLICTING_ORDER_DOC_ID',
        `Order document ID mismatch between row ("${ordDocId}") and signed metadata ("${extraDocId}").`,
        403
      );
    }
    orderDocId = ordDocId || extraDocId || null;
  }

  const ordOrderId = ord.order_id !== undefined && ord.order_id !== null ? String(ord.order_id).trim() : '';
  const extraOrderId = extra.order_id !== undefined && extra.order_id !== null ? String(extra.order_id).trim() : '';
  if (ordOrderId && extraOrderId && ordOrderId !== extraOrderId) {
    throw makeIntegrityError(
      'CONFLICTING_ORDER_ID',
      `Order ID mismatch between row ("${ordOrderId}") and metadata ("${extraOrderId}").`,
      403
    );
  }
  const orderId = ordOrderId || extraOrderId;

  const ordCustomer = String(ord.customer_id || ord.user_id || '').trim().toLowerCase();
  const extraCustomer = String(extra.customer_id || extra.user_id || '').trim().toLowerCase();
  if (ordCustomer && extraCustomer && ordCustomer !== extraCustomer) {
    throw makeIntegrityError(
      'CONFLICTING_CUSTOMER_ID',
      'Customer ID mismatch between row and signed metadata.',
      403
    );
  }
  const customerId = ordCustomer || extraCustomer;

  const ordEmail = String(ord.email || ord.user_email || '').trim().toLowerCase();
  const extraEmail = String(extra.email || extra.user_email || '').trim().toLowerCase();
  if (ordEmail && extraEmail && ordEmail !== extraEmail) {
    throw makeIntegrityError(
      'CONFLICTING_CUSTOMER_EMAIL',
      'Customer email mismatch between row and signed metadata.',
      403
    );
  }
  const email = ordEmail || extraEmail;

  const ordUuid = ord.uuid !== undefined && ord.uuid !== null ? String(ord.uuid).trim().toLowerCase() : '';
  const extraUuid = extra.uuid !== undefined && extra.uuid !== null ? String(extra.uuid).trim().toLowerCase() : '';
  if (ordUuid && extraUuid && ordUuid !== extraUuid) {
    throw makeIntegrityError(
      'CONFLICTING_TARGET_UUID',
      'Target VPN UUID mismatch between row and signed metadata.',
      403
    );
  }
  const targetUuid = ordUuid || extraUuid || null;

  const ordVpnAccId =
    ord.vpn_account_id !== undefined && ord.vpn_account_id !== null ? String(ord.vpn_account_id).trim() : '';
  const extraVpnAccId =
    extra.vpn_account_id !== undefined && extra.vpn_account_id !== null ? String(extra.vpn_account_id).trim() : '';
  if (ordVpnAccId && extraVpnAccId && ordVpnAccId !== extraVpnAccId) {
    throw makeIntegrityError(
      'CONFLICTING_VPN_ACCOUNT_ID',
      'Target VPN account ID mismatch between row and signed metadata.',
      403
    );
  }
  const vpnAccountId = ordVpnAccId || extraVpnAccId || null;

  const ordExtendUuid =
    ord.extend_uuid !== undefined && ord.extend_uuid !== null ? String(ord.extend_uuid).trim().toLowerCase() : '';
  const extraExtendUuid =
    (extra.extend_uuid ?? extra.existing_uuid ?? extra.extendUuid) !== undefined &&
    (extra.extend_uuid ?? extra.existing_uuid ?? extra.extendUuid) !== null
      ? String(extra.extend_uuid ?? extra.existing_uuid ?? extra.extendUuid).trim().toLowerCase()
      : '';
  if (ordExtendUuid && extraExtendUuid && ordExtendUuid !== extraExtendUuid) {
    throw makeIntegrityError(
      'CONFLICTING_EXTEND_UUID',
      'Extend UUID mismatch between row and signed metadata.',
      403
    );
  }
  const extendUuid = ordExtendUuid || extraExtendUuid || null;

  const packageName = String(
    ord.package_name || ord.plan_name || extra.package_name || extra.packageName || extra.plan || ''
  ).trim();

  const packageIdRaw = extra.package_id ?? extra.packageId ?? null;
  const packageId =
    packageIdRaw !== null && packageIdRaw !== undefined && String(packageIdRaw).trim() !== ''
      ? String(packageIdRaw).trim().toLowerCase()
      : null;

  const categoryRaw = extra.category ?? null;
  const category =
    categoryRaw !== null && categoryRaw !== undefined && String(categoryRaw).trim() !== ''
      ? String(categoryRaw).trim().toUpperCase()
      : null;

  const packageTypeRaw = extra.package_type ?? extra.packageType ?? null;
  const packageType =
    packageTypeRaw !== null && packageTypeRaw !== undefined && String(packageTypeRaw).trim() !== ''
      ? String(packageTypeRaw).trim()
      : null;

  if (
    extra.package_type !== undefined &&
    extra.package_type !== null &&
    String(extra.package_type).trim() !== '' &&
    extra.packageType !== undefined &&
    extra.packageType !== null &&
    String(extra.packageType).trim() !== '' &&
    String(extra.package_type).trim() !== String(extra.packageType).trim()
  ) {
    throw makeIntegrityError(
      'CONFLICTING_QUOTA_METADATA',
      `Conflicting package_type ("${String(extra.package_type)}") vs packageType ("${String(extra.packageType)}").`
    );
  }

  // Exact minor-unit monetary validation (never Math.round)
  const hasOrdAmount = ord.amount !== undefined && ord.amount !== null && ord.amount !== '';
  const hasFinalPrice = extra.final_price !== undefined && extra.final_price !== null && extra.final_price !== '';
  const hasPrice = extra.price !== undefined && extra.price !== null && extra.price !== '';

  const ordAmountMinor = hasOrdAmount
    ? parseExactMoneyMinorUnits(ord.amount, 'amount', { minMinor: 0, maxMinor: 50_000_000 })!
    : null;
  const finalPriceMinor = hasFinalPrice
    ? parseExactMoneyMinorUnits(extra.final_price, 'final_price', { minMinor: 0, maxMinor: 50_000_000 })!
    : null;
  const extraPriceMinor = hasPrice
    ? parseExactMoneyMinorUnits(extra.price, 'price', { minMinor: 0, maxMinor: 50_000_000 })!
    : null;

  if (ordAmountMinor !== null && finalPriceMinor !== null && ordAmountMinor !== finalPriceMinor) {
    throw makeIntegrityError(
      'CONFLICTING_MONETARY_AMOUNT',
      `Order amount (${ordAmountMinor} minor units) conflicts with metadata final_price (${finalPriceMinor} minor units).`
    );
  }
  if (ordAmountMinor !== null && extraPriceMinor !== null && ordAmountMinor !== extraPriceMinor) {
    throw makeIntegrityError(
      'CONFLICTING_MONETARY_AMOUNT',
      `Order amount (${ordAmountMinor} minor units) conflicts with metadata price (${extraPriceMinor} minor units).`
    );
  }
  if (finalPriceMinor !== null && extraPriceMinor !== null && finalPriceMinor !== extraPriceMinor) {
    throw makeIntegrityError(
      'CONFLICTING_MONETARY_AMOUNT',
      `Metadata final_price (${finalPriceMinor} minor units) conflicts with price (${extraPriceMinor} minor units).`
    );
  }

  const effectiveAmountMinor = ordAmountMinor ?? finalPriceMinor ?? extraPriceMinor ?? 0;
  const effectiveFinalMinor = finalPriceMinor ?? effectiveAmountMinor;

  const originalPriceMinor =
    extra.original_price !== undefined && extra.original_price !== null && extra.original_price !== ''
      ? parseExactMoneyMinorUnits(extra.original_price, 'original_price', { minMinor: 0, maxMinor: 50_000_000 })!
      : effectiveAmountMinor;

  const discountAmountMinor =
    extra.discount_amount !== undefined && extra.discount_amount !== null && extra.discount_amount !== ''
      ? parseExactMoneyMinorUnits(extra.discount_amount, 'discount_amount', { minMinor: 0, maxMinor: 50_000_000 })!
      : 0;

  if (originalPriceMinor < effectiveFinalMinor) {
    throw makeIntegrityError(
      'CONFLICTING_MONETARY_AMOUNT',
      `original_price (${originalPriceMinor} minor units) cannot be less than final_price (${effectiveFinalMinor} minor units).`
    );
  }

  // Strict safe-integer validation for all quota and duration fields (never Math.trunc / Math.round)
  const monthlyQuotaGb = parseStrictSafeInt(extra.monthly_quota_gb, 'monthly_quota_gb', {
    min: 0,
    max: 100_000,
    allowNull: true,
    errorCode: 'INVALID_QUOTA_METADATA',
  });

  if (
    extra.monthlyQuotaGb !== undefined &&
    extra.monthlyQuotaGb !== null &&
    extra.monthlyQuotaGb !== ''
  ) {
    const camelMonthly = parseStrictSafeInt(extra.monthlyQuotaGb, 'monthlyQuotaGb', {
      min: 0,
      max: 100_000,
      allowNull: true,
      errorCode: 'INVALID_QUOTA_METADATA',
    });
    if (monthlyQuotaGb !== null && camelMonthly !== null && monthlyQuotaGb !== camelMonthly) {
      throw makeIntegrityError(
        'CONFLICTING_QUOTA_METADATA',
        `Conflicting monthly_quota_gb (${monthlyQuotaGb}) vs monthlyQuotaGb (${camelMonthly}).`
      );
    }
  }

  const durSnake = parseStrictSafeInt(extra.duration_months, 'duration_months', {
    min: 1,
    max: 120,
    allowNull: true,
    errorCode: 'INVALID_ORDER_DURATION',
  });
  const durCamel = parseStrictSafeInt(extra.durationMonths, 'durationMonths', {
    min: 1,
    max: 120,
    allowNull: true,
    errorCode: 'INVALID_ORDER_DURATION',
  });
  if (durSnake !== null && durCamel !== null && durSnake !== durCamel) {
    throw makeIntegrityError(
      'CONFLICTING_DURATION_METADATA',
      `Conflicting duration_months (${durSnake}) vs durationMonths (${durCamel}).`
    );
  }
  const durationMonths = durSnake ?? durCamel;

  const totalQuotaGb = parseStrictSafeInt(extra.total_quota_gb, 'total_quota_gb', {
    min: 0,
    max: 1_200_000,
    allowNull: true,
    errorCode: 'INVALID_QUOTA_METADATA',
  });
  const totalQuotaBytes = parseStrictSafeInt(extra.total_quota_bytes, 'total_quota_bytes', {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    allowNull: true,
    errorCode: 'INVALID_QUOTA_METADATA',
  });

  const verifiedPlanId = extra.verified_plan_id
    ? String(extra.verified_plan_id).trim().toLowerCase()
    : null;
  const selectedPlanId = extra.selected_plan_id
    ? String(extra.selected_plan_id).trim().toLowerCase()
    : null;
  const planIdAlias = (extra.planId ?? extra.plan_id)
    ? String(extra.planId ?? extra.plan_id).trim().toLowerCase()
    : null;

  if (verifiedPlanId && selectedPlanId && verifiedPlanId !== selectedPlanId) {
    throw makeIntegrityError(
      'CONFLICTING_QUOTA_METADATA',
      `Conflicting verified_plan_id ("${verifiedPlanId}") vs selected_plan_id ("${selectedPlanId}").`
    );
  }
  if (verifiedPlanId && planIdAlias && verifiedPlanId !== planIdAlias) {
    throw makeIntegrityError(
      'CONFLICTING_QUOTA_METADATA',
      `Conflicting verified_plan_id ("${verifiedPlanId}") vs planId ("${planIdAlias}").`
    );
  }

  const quotaMode = extra.quota_mode ? String(extra.quota_mode).trim().toLowerCase() : null;
  const isUnlimited =
    extra.is_unlimited === true
      ? true
      : extra.is_unlimited === false
      ? false
      : quotaMode === 'unlimited'
      ? true
      : quotaMode === 'finite'
      ? false
      : null;

  if (
    (quotaMode === 'unlimited' && extra.is_unlimited === false) ||
    (quotaMode === 'finite' && extra.is_unlimited === true)
  ) {
    throw makeIntegrityError(
      'CONFLICTING_QUOTA_METADATA',
      `Conflicting quota_mode ("${quotaMode}") vs is_unlimited (${String(extra.is_unlimited)}).`
    );
  }

  const isSpecialOffer = Boolean(extra.is_special_offer === true || extra.offer_id);
  const hasTrialClaim = hasUntrustedOrExplicitTrialIndicators({ order: ord, extra });

  if (hasTrialClaim) {
    if (scope !== 'order') {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        'Renewal signature payload cannot carry trial metadata.',
        403
      );
    }
    if (extra.manual_billing_only === true) {
      throw makeIntegrityError(
        'MANUAL_BILLING_ORDER_NOT_PROVISIONABLE',
        'Manual billing payments cannot be provisioned as VPN packages or free trials.',
        400
      );
    }
    const srcLower = String(extra.source || '').trim().toLowerCase();
    if (srcLower === 'store_checkout' || srcLower === 'billing_page') {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        'Paid checkout orders cannot carry free-trial metadata.',
        403
      );
    }
    if (
      extra.quota_verified_by_server === true ||
      Boolean(verifiedPlanId) ||
      isUnlimited === true ||
      quotaMode === 'unlimited' ||
      isSpecialOffer ||
      Boolean(extra.discount_id)
    ) {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        'Trial order cannot carry paid package verification, discounts, special offers, or unlimited quota metadata.',
        403
      );
    }
    if (
      effectiveAmountMinor !== 0 ||
      originalPriceMinor !== 0 ||
      discountAmountMinor !== 0 ||
      effectiveFinalMinor !== 0
    ) {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        'Trial order cannot carry a non-zero monetary amount.',
        403
      );
    }
    if (extra.trial_verified_by_server !== true || !isTruthyTrialFlag(extra.is_trial)) {
      throw makeIntegrityError(
        'UNVERIFIED_TRIAL_ORDER_SIGNATURE',
        'Trial order lacks server-verified trial eligibility authorization.',
        403
      );
    }
    if (!orderDocId) {
      throw makeIntegrityError(
        'MISSING_TRIAL_DOC_ID_BINDING',
        'Trial integrity signature requires an immutable order_doc_id.',
        403
      );
    }
    if (!orderId || !/^TRIAL-[A-Za-z0-9-]+$/i.test(orderId)) {
      throw makeIntegrityError(
        'INVALID_TRIAL_ORDER_ID',
        'Trial integrity signature requires a canonical TRIAL- order_id.',
        403
      );
    }
    if (!customerId) {
      throw makeIntegrityError(
        'MISSING_TRIAL_CUSTOMER_BINDING',
        'Trial integrity signature requires a bound customer_id.',
        403
      );
    }
    if (
      extra.paymentMethod !== undefined &&
      extra.paymentMethod !== null &&
      String(extra.paymentMethod).trim() !== 'Free Trial'
    ) {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        `Trial order paymentMethod ("${String(extra.paymentMethod)}") must be "Free Trial".`,
        403
      );
    }
    if (
      extra.duration !== undefined &&
      extra.duration !== null &&
      String(extra.duration).trim() !== '1 Day'
    ) {
      throw makeIntegrityError(
        'CONFLICTING_TRIAL_ORDER_METADATA',
        `Trial order duration ("${String(extra.duration)}") must be "1 Day".`,
        403
      );
    }
  }

  const canonicalObj = {
    v: ORDER_INTEGRITY_SIG_VERSION,
    scope,
    order_doc_id: orderDocId,
    renewal_request_id: renewalRequestId,
    order_id: orderId,
    customer_id: customerId,
    email,
    uuid: targetUuid,
    vpn_account_id: vpnAccountId,
    extend_uuid: extendUuid,
    package_id: packageId,
    package_name: packageName,
    category,
    package_type: packageType,
    amount_minor: effectiveAmountMinor,
    original_price_minor: originalPriceMinor,
    discount_amount_minor: discountAmountMinor,
    final_price_minor: effectiveFinalMinor,
    quota_verified_by_server: extra.quota_verified_by_server === true,
    trial_verified_by_server: extra.trial_verified_by_server === true,
    is_trial: isTruthyTrialFlag(extra.is_trial),
    verified_plan_id: verifiedPlanId,
    tier_key: extra.tier_key ? String(extra.tier_key).trim() : null,
    quota_mode: quotaMode,
    is_unlimited: isUnlimited,
    monthly_quota_gb: monthlyQuotaGb,
    duration_months: durationMonths,
    total_quota_gb: totalQuotaGb,
    total_quota_bytes: totalQuotaBytes,
    is_special_offer: isSpecialOffer,
    offer_id: extra.offer_id ? String(extra.offer_id).trim() : null,
    discount_id: extra.discount_id ? String(extra.discount_id).trim() : null,
    tier_upgrade_verified: extra.tier_upgrade_verified === true,
    manual_billing_only: extra.manual_billing_only === true,
  };

  return JSON.stringify(canonicalObj);
}

export function verifyAuthoritativeTrialOrder(input: OrderIntegrityInput): {
  valid: true;
  orderDocId: string;
  orderId: string;
  customerId: string;
} {
  const ord: Record<string, any> = input.order && typeof input.order === 'object' ? input.order : {};
  const extra: Record<string, any> =
    input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra) ? input.extra : {};

  if (extra.manual_billing_only === true) {
    throw makeIntegrityError(
      'MANUAL_BILLING_ORDER_NOT_PROVISIONABLE',
      'Manual billing payments cannot be provisioned as VPN packages.',
      400
    );
  }

  const srcLower = String(extra.source || '').trim().toLowerCase();
  if (
    srcLower === 'store_checkout' ||
    srcLower === 'billing_page' ||
    extra.quota_verified_by_server === true ||
    Boolean(extra.verified_plan_id) ||
    extra.is_unlimited === true ||
    String(extra.quota_mode || '').trim().toLowerCase() === 'unlimited'
  ) {
    throw makeIntegrityError(
      'CONFLICTING_TRIAL_ORDER_METADATA',
      'Paid order or unlimited package metadata cannot be provisioned as a free trial.',
      403
    );
  }

  const rawOrdAmount = ord.amount ?? extra.final_price ?? extra.price ?? 0;
  const amountMinor = parseExactMoneyMinorUnits(rawOrdAmount, 'amount', {
    minMinor: 0,
    maxMinor: 50_000_000,
  })!;
  if (amountMinor !== 0) {
    throw makeIntegrityError(
      'CONFLICTING_TRIAL_ORDER_METADATA',
      'Free trial order cannot carry a non-zero monetary amount.',
      403
    );
  }

  const rawSig = extra.server_verification_sig;
  if (rawSig === undefined || rawSig === null || String(rawSig).trim() === '') {
    throw makeIntegrityError(
      'UNVERIFIED_TRIAL_ORDER_SIGNATURE',
      'Free trial provisioning requires a valid server-generated trial authorization signature.',
      403
    );
  }

  if (extra.trial_verified_by_server !== true || !isTruthyTrialFlag(extra.is_trial)) {
    throw makeIntegrityError(
      'UNVERIFIED_TRIAL_ORDER_SIGNATURE',
      'Order claims free-trial status without server-verified trial eligibility authorization.',
      403
    );
  }

  const rowId = ord.id !== undefined && ord.id !== null ? String(ord.id).trim() : '';
  const extraDocId = extra.order_doc_id !== undefined && extra.order_doc_id !== null ? String(extra.order_doc_id).trim() : '';
  if (!rowId || !extraDocId) {
    throw makeIntegrityError(
      'MISSING_TRIAL_DOC_ID_BINDING',
      'Free trial authorization requires both order row id and signed order_doc_id binding.',
      403
    );
  }
  if (rowId !== extraDocId) {
    throw makeIntegrityError(
      'CONFLICTING_ORDER_DOC_ID',
      `Trial order document ID mismatch between row ("${rowId}") and signed metadata ("${extraDocId}").`,
      403
    );
  }

  const rowOrderId = ord.order_id !== undefined && ord.order_id !== null ? String(ord.order_id).trim() : '';
  if (!rowOrderId || !/^TRIAL-[A-Za-z0-9-]+$/i.test(rowOrderId)) {
    throw makeIntegrityError(
      'INVALID_TRIAL_ORDER_ID',
      'Free trial authorization requires a canonical TRIAL- order_id on the order row.',
      403
    );
  }

  const rowCustId = String(ord.customer_id || ord.user_id || '').trim().toLowerCase();
  if (!rowCustId) {
    throw makeIntegrityError(
      'MISSING_TRIAL_CUSTOMER_BINDING',
      'Free trial authorization requires a customer_id bound on the order row.',
      403
    );
  }

  // Validate canonical payload construction (throws specific CONFLICTING_* codes if any field mismatches)
  buildCanonicalOrderIntegrityPayload({
    entityType: 'order',
    order: input.order,
    extra,
    explicitSecret: input.explicitSecret,
  });

  const sigCheck = verifyOrderVerificationSignature({
    entityType: 'order',
    order: input.order,
    extra,
    explicitSecret: input.explicitSecret,
  });

  if (!sigCheck.valid) {
    throw makeIntegrityError(
      'TAMPERED_TRIAL_ORDER_SIGNATURE',
      `Free trial verification signature is invalid (${sigCheck.reason || 'SIGNATURE_MISMATCH'}). Refusing to provision.`,
      403
    );
  }

  return {
    valid: true,
    orderDocId: rowId,
    orderId: rowOrderId,
    customerId: rowCustId,
  };
}

export function computeOrderVerificationSignature(input: OrderIntegrityInput): string {
  const key = resolveServerSigningKey(input.explicitSecret);
  const payload = buildCanonicalOrderIntegrityPayload(input);
  return crypto.createHmac('sha256', key).update(payload).digest('hex');
}

export function signOrderVerificationMetadata(input: OrderIntegrityInput): Record<string, any> {
  const ord: Record<string, any> = input.order && typeof input.order === 'object' ? input.order : {};
  const cleanExtra: Record<string, any> = {
    ...(input.extra && typeof input.extra === 'object' ? input.extra : {}),
  };
  delete cleanExtra.server_verification_sig;

  const scope = resolveCanonicalScope(input, ord, cleanExtra);
  cleanExtra.server_sig_v = ORDER_INTEGRITY_SIG_VERSION;
  cleanExtra.server_sig_scope = scope;

  if (scope === 'renewal') {
    const renewId = String(ord.renewal_request_id || ord.id || cleanExtra.renewal_request_id || '').trim();
    if (renewId) {
      cleanExtra.renewal_request_id = renewId;
    }
  } else {
    const docId = String(ord.order_doc_id || ord.id || cleanExtra.order_doc_id || '').trim();
    if (docId) {
      cleanExtra.order_doc_id = docId;
    }
  }

  const sig = computeOrderVerificationSignature({
    entityType: scope,
    order: input.order,
    extra: cleanExtra,
    explicitSecret: input.explicitSecret,
  });
  return {
    ...cleanExtra,
    server_sig_v: ORDER_INTEGRITY_SIG_VERSION,
    server_sig_scope: scope,
    server_verification_sig: sig,
  };
}

export function verifyOrderVerificationSignature(input: OrderIntegrityInput): {
  hasSignature: boolean;
  valid: boolean;
  reason?: string;
} {
  const extra = input.extra && typeof input.extra === 'object' ? input.extra : {};
  const rawSig = extra.server_verification_sig;
  const hasAnySigField =
    (rawSig !== undefined && rawSig !== null && String(rawSig).trim() !== '') ||
    extra.server_sig_v !== undefined ||
    extra.server_sig_scope !== undefined;

  if (rawSig === undefined || rawSig === null || String(rawSig).trim() === '') {
    if (hasAnySigField) {
      return { hasSignature: true, valid: false, reason: 'MISSING_SIGNATURE' };
    }
    return { hasSignature: false, valid: false, reason: 'MISSING_SIGNATURE' };
  }
  if (typeof rawSig !== 'string') {
    return { hasSignature: true, valid: false, reason: 'INVALID_SIGNATURE_TYPE' };
  }

  const trimmedSig = rawSig.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmedSig)) {
    return { hasSignature: true, valid: false, reason: 'MALFORMED_SIGNATURE' };
  }

  const sigVersion = Number(extra.server_sig_v);
  if (sigVersion !== ORDER_INTEGRITY_SIG_VERSION) {
    return { hasSignature: true, valid: false, reason: 'UNSUPPORTED_SIGNATURE_VERSION' };
  }

  if (
    input.entityType &&
    extra.server_sig_scope !== undefined &&
    extra.server_sig_scope !== null &&
    String(extra.server_sig_scope).trim().toLowerCase() !== input.entityType
  ) {
    return { hasSignature: true, valid: false, reason: 'SIGNATURE_SCOPE_MISMATCH' };
  }

  let expectedSig: string;
  try {
    expectedSig = computeOrderVerificationSignature(input);
  } catch (err: any) {
    return {
      hasSignature: true,
      valid: false,
      reason: err?.code || 'SIGNATURE_PAYLOAD_INVALID',
    };
  }

  const actualBuf = Buffer.from(trimmedSig, 'hex');
  const expectedBuf = Buffer.from(expectedSig, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { hasSignature: true, valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { hasSignature: true, valid: true };
}
