import crypto from 'crypto';
import { Response } from 'express';
import { AuthRequest } from '../../types/interfaces.js';
import * as xuiService from '../services/xuiService.js';
import { supabase, supabaseAdmin } from '../../lib/supabase.js';
import {
  sendRenewNotification,
  sendRenewApprovedNotification,
  sendNewOrderNotification,
  sendOrderApprovedNotification,
  sendOrderRejectedNotification,
  syncRenewTelegramInlineMessage,
} from '../services/telegramService.js';
import { createCustomerNotification } from '../services/notificationService.js';
import {
  sendOrderReceivedEmail,
  sendPaymentApprovedEmail,
  sendPaymentRejectedEmail,
  sendRenewalRequestReceivedEmail,
  sendRenewalApprovedEmail,
  sendRenewalRejectedEmail
} from '../services/emailService.js';

import { verifyRenewalCheckoutPrice, verifySpecialOfferCheckoutPrice } from '../services/specialOfferService.js';
import {
  getLivePlanPricing,
  getEffectivePackageTierQuotas,
  calculateVerifiedOrderPrice,
  findCanonicalPackage,
  parseSupportedOrderDurationMonths,
} from '../services/discountService.js';
import {
  signOrderVerificationMetadata,
  verifyOrderVerificationSignature,
  stripUntrustedServerOrderFields,
  hasServerReservedOrderKeys,
  hasUntrustedOrExplicitTrialIndicators,
  parseExactMoneyMinorUnits,
  minorUnitsToLkr,
  parseStrictSafeInt,
} from '../services/orderIntegrityService.js';
import { getBackendApiTimeoutMs } from '../../utils/apiTimeoutRoutes.js';
import {
  computePaymentSlipSha256AndVerifyStorage,
  claimPaymentReceiptForAutoActivation,
  claimPaymentReceiptForRenewal,
  isRenewalPaymentSlipStoragePathOwnedByUser,
  parsePaymentSlipReference,
} from '../services/paymentSlipService.js';

const CANONICAL_QUOTA_METADATA_KEYS = [
  'planId',
  'verified_plan_id',
  'selected_plan_id',
  'tier_key',
  'package_type',
  'data_limit',
  'category',
  'quota_mode',
  'is_unlimited',
  'monthly_quota_gb',
  'total_quota_gb',
  'total_quota_bytes',
  'quota_verified_by_server',
  'tier_upgrade_verified',
  'plan_name',
  'package_id',
  'package_name',
  'duration_months',
  'durationMonths',
  'duration_label',
  'duration',
  'original_price',
  'discount_amount',
  'discount_percentage',
  'final_price',
  'price',
  'is_special_offer',
  'offer_id',
  'discount_id',
  'vpn_account_id',
  'uuid',
  'order_id',
  'extend_uuid',
  'order_doc_id',
  'renewal_request_id',
  'server_sig_scope',
  'server_verification_sig',
  'server_sig_v',
] as const;

export interface PersistAutoRenewalBlockedReasonCasParams {
  dbClient: any;
  renewRequestId: string;
  blockedReason: string;
  canonicalExtraMetadata?: Record<string, any> | null;
  maxAttempts?: number;
  nowIso?: string;
}

export interface PersistAutoRenewalBlockedReasonCasResult {
  persisted: boolean;
  reason:
    | 'PERSISTED'
    | 'ROW_NOT_FOUND'
    | 'CONCURRENT_ADMIN_STATE_CHANGE'
    | 'CAS_CONFLICT_SKIPPED'
    | 'SUPABASE_READ_ERROR'
    | 'SUPABASE_UPDATE_ERROR';
  attempts: number;
  sanitizedBlockedReason: string;
  mergedNotes?: Record<string, any>;
  errorMessage?: string;
}

/**
 * Concurrency-safely persists `auto_renewal_blocked_reason` and `auto_renewal_held_at`
 * into `renew_requests.notes` using conditional Compare-And-Set (CAS) against the
 * exact `notes` value observed during read (using `.is('notes', null)` when NULL,
 * or `.eq('notes', originalNotes)` when non-null) and requiring `.eq('status', 'pending')`.
 *
 * Safety guarantees:
 * - Never overwrites concurrent admin approvals/rejections (`status !== 'pending'` or terminal `provisioning_status`).
 * - Preserves all canonical server-verified quota metadata keys.
 * - Preserves concurrent JSON fields added between initial creation and blocked-reason persistence.
 * - Preserves full plain-text or malformed-JSON `legacy_notes` without truncation.
 * - Explicitly checks Supabase returned errors on both read and update.
 * - Performs a bounded fresh read and merge (default max 2 attempts) on CAS conflict,
 *   and safely skips persistence if contention persists or Supabase returns an error.
 */
export async function persistAutoRenewalBlockedReasonCas(
  params: PersistAutoRenewalBlockedReasonCasParams
): Promise<PersistAutoRenewalBlockedReasonCasResult> {
  const { dbClient, renewRequestId } = params;
  const canonicalBase =
    params.canonicalExtraMetadata && typeof params.canonicalExtraMetadata === 'object'
      ? { ...params.canonicalExtraMetadata }
      : {};
  const maxAttempts = Math.max(1, Math.min(3, Math.trunc(Number(params.maxAttempts) || 2)));
  const sanitizedReason =
    xuiService.sanitizeAutoRenewalBlockedReason(params.blockedReason) ||
    'PROVISIONING_HELD_FOR_MANUAL_REVIEW';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const effectiveNowIso = params.nowIso || new Date().toISOString();

    const { data: latestReqRow, error: readErr } = await dbClient
      .from('renew_requests')
      .select('id, status, provisioning_status, notes')
      .eq('id', renewRequestId)
      .maybeSingle();

    if (readErr) {
      console.warn(
        `[RenewController] Supabase read error while preparing auto_renewal_blocked_reason for request ${renewRequestId} (attempt ${attempt}/${maxAttempts}):`,
        readErr?.message || readErr
      );
      return {
        persisted: false,
        reason: 'SUPABASE_READ_ERROR',
        attempts: attempt,
        sanitizedBlockedReason: sanitizedReason,
        errorMessage: String(readErr?.message || readErr),
      };
    }

    if (!latestReqRow) {
      return {
        persisted: false,
        reason: 'ROW_NOT_FOUND',
        attempts: attempt,
        sanitizedBlockedReason: sanitizedReason,
      };
    }

    const currentStatus = String(latestReqRow.status ?? 'pending').trim().toLowerCase();
    const currentProvStatus = String(latestReqRow.provisioning_status ?? '').trim().toLowerCase();
    if (
      currentStatus !== 'pending' ||
      currentProvStatus === 'completed' ||
      currentProvStatus === 'approved' ||
      currentProvStatus === 'revoked'
    ) {
      return {
        persisted: false,
        reason: 'CONCURRENT_ADMIN_STATE_CHANGE',
        attempts: attempt,
        sanitizedBlockedReason: sanitizedReason,
      };
    }

    const originalNotes: string | null =
      latestReqRow.notes === null || latestReqRow.notes === undefined
        ? null
        : String(latestReqRow.notes);

    let mergedNotesObj: Record<string, any> = { ...canonicalBase };

    if (originalNotes !== null && originalNotes.length > 0) {
      const trimmed = originalNotes.trim();
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(originalNotes);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            mergedNotesObj = { ...canonicalBase, ...parsed };
            for (const key of CANONICAL_QUOTA_METADATA_KEYS) {
              if (canonicalBase[key] !== undefined) {
                mergedNotesObj[key] = canonicalBase[key];
              }
            }
          } else {
            mergedNotesObj = { ...canonicalBase, legacy_notes: originalNotes };
          }
        } catch {
          mergedNotesObj = { ...canonicalBase, legacy_notes: originalNotes };
        }
      } else {
        mergedNotesObj = { ...canonicalBase, legacy_notes: originalNotes };
      }
    }

    mergedNotesObj.auto_renewal_blocked_reason = sanitizedReason;
    mergedNotesObj.auto_renewal_held_at = effectiveNowIso;

    let updateBuilder = dbClient
      .from('renew_requests')
      .update({
        notes: JSON.stringify(mergedNotesObj),
        updated_at: effectiveNowIso,
      })
      .eq('id', renewRequestId)
      .eq('status', 'pending');

    if (originalNotes === null) {
      updateBuilder = updateBuilder.is('notes', null);
    } else {
      updateBuilder = updateBuilder.eq('notes', originalNotes);
    }

    const { data: updatedRows, error: updateErr } = await updateBuilder.select('id, notes');

    if (updateErr) {
      console.warn(
        `[RenewController] Supabase update error while persisting auto_renewal_blocked_reason for request ${renewRequestId} (attempt ${attempt}/${maxAttempts}):`,
        updateErr?.message || updateErr
      );
      return {
        persisted: false,
        reason: 'SUPABASE_UPDATE_ERROR',
        attempts: attempt,
        sanitizedBlockedReason: sanitizedReason,
        errorMessage: String(updateErr?.message || updateErr),
      };
    }

    const matchedRowCount = Array.isArray(updatedRows)
      ? updatedRows.length
      : updatedRows && typeof updatedRows === 'object' && (updatedRows as any).id
      ? 1
      : 0;

    if (matchedRowCount > 0) {
      return {
        persisted: true,
        reason: 'PERSISTED',
        attempts: attempt,
        sanitizedBlockedReason: sanitizedReason,
        mergedNotes: mergedNotesObj,
      };
    }
  }

  console.warn(
    `[RenewController] Skipped persisting auto_renewal_blocked_reason for request ${renewRequestId} after ${maxAttempts} CAS attempts due to concurrent notes/status modification.`
  );
  return {
    persisted: false,
    reason: 'CAS_CONFLICT_SKIPPED',
    attempts: maxAttempts,
    sanitizedBlockedReason: sanitizedReason,
  };
}

const isStrictEnvTrue = (raw: string | undefined): boolean =>
  String(raw || 'false').trim().toLowerCase() === 'true';

/**
 * Feature flag helpers:
 * All flags default to false.
 * Automatic new orders are controlled via AUTO_ACTIVATE_NEW_ORDERS_ENABLED,
 * with optional global rollout via AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS=true
 * or allowlist scoping via AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST.
 * Automatic renewals are controlled independently via AUTO_ACTIVATE_RENEWALS_ENABLED,
 * requiring either explicit AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS=true or a separate,
 * explicit, non-empty AUTO_ACTIVATE_RENEWALS_ALLOWLIST (fail-closed when empty).
 */
export const isAutoActivateNewOrdersEnabled = (): boolean =>
  isStrictEnvTrue(process.env.AUTO_ACTIVATE_NEW_ORDERS_ENABLED);

export const isAutoActivateNewOrdersAllCustomersEnabled = (): boolean =>
  isStrictEnvTrue(process.env.AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS);

/**
 * Optional controlled rollout allowlist (comma-separated lowercase emails or user UIDs).
 * When AUTO_ACTIVATE_NEW_ORDERS_ENABLED=true AND AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS is not 'true'
 * AND AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST is non-empty, ONLY matching authorized test accounts
 * receive automatic provisional activation; all other customers remain on the normal manual verification queue.
 */
export const getAutoActivateNewOrdersAllowlist = (): string[] =>
  String(process.env.AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

export const isUserAuthorizedForAutoActivateNewOrders = (uid?: string | null, email?: string | null): boolean => {
  if (!isAutoActivateNewOrdersEnabled()) return false;
  const normUid = String(uid || '').trim().toLowerCase();
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normUid && !normEmail) return false;
  if (isAutoActivateNewOrdersAllCustomersEnabled()) return true;
  const allowlist = getAutoActivateNewOrdersAllowlist();
  if (allowlist.length === 0) return true;
  return Boolean(
    (normUid && normUid !== '*' && allowlist.includes(normUid)) ||
    (normEmail && normEmail !== '*' && allowlist.includes(normEmail))
  );
};

export const isAutoActivateRenewalsEnabled = (): boolean =>
  isStrictEnvTrue(process.env.AUTO_ACTIVATE_RENEWALS_ENABLED);

export const isAutoActivateRenewalsAllCustomersEnabled = (): boolean =>
  isStrictEnvTrue(process.env.AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS);

/**
 * Mandatory safety requirement:
 * Unless AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS=true is explicitly set alongside
 * AUTO_ACTIVATE_RENEWALS_ENABLED=true, automatic renewals require a separate, explicit,
 * non-empty AUTO_ACTIVATE_RENEWALS_ALLOWLIST (fail-closed when empty) and must NEVER
 * inherit AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST or AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS.
 */
export const getAutoActivateRenewalsAllowlist = (): string[] =>
  String(process.env.AUTO_ACTIVATE_RENEWALS_ALLOWLIST || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

export const isUserAuthorizedForAutoActivateRenewals = (uid?: string | null, email?: string | null): boolean => {
  if (!isAutoActivateRenewalsEnabled()) return false;
  const normUid = String(uid || '').trim().toLowerCase();
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normUid && !normEmail) return false;
  if (isAutoActivateRenewalsAllCustomersEnabled()) return true;
  const allowlist = getAutoActivateRenewalsAllowlist();
  if (allowlist.length === 0) return false;
  return Boolean(
    (normUid && normUid !== '*' && allowlist.includes(normUid)) ||
    (normEmail && normEmail !== '*' && allowlist.includes(normEmail))
  );
};

const getSafeOrderSourceLabel = (
  rawSource: unknown
): 'store_checkout' | 'billing_page' | 'other' | 'missing' => {
  const normalized = String(rawSource || '').trim().toLowerCase();
  if (!normalized) return 'missing';
  if (normalized === 'store_checkout') return 'store_checkout';
  if (normalized === 'billing_page') return 'billing_page';
  return 'other';
};

const evaluateAutoActivationDebugContext = (
  uid?: string | null,
  email?: string | null,
  rawSource?: unknown
) => {
  const flagEnvPresent = process.env.AUTO_ACTIVATE_NEW_ORDERS_ENABLED !== undefined;
  const allCustomersFlagEnvPresent = process.env.AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS !== undefined;
  const allowlistEnvPresent = process.env.AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST !== undefined;
  const flagEnabled = isAutoActivateNewOrdersEnabled();
  const allCustomersEnabled = isAutoActivateNewOrdersAllCustomersEnabled();
  const allowlist = getAutoActivateNewOrdersAllowlist();
  const allowlistConfigured = allowlist.length > 0;
  const normUid = String(uid || '').trim().toLowerCase();
  const normEmail = String(email || '').trim().toLowerCase();
  const hasAuthenticatedIdentity = Boolean(normUid || normEmail);
  const customerMatchesAllowlist = !hasAuthenticatedIdentity
    ? false
    : allCustomersEnabled
      ? true
      : allowlistConfigured
        ? Boolean(
            (normUid && normUid !== '*' && allowlist.includes(normUid)) ||
            (normEmail && normEmail !== '*' && allowlist.includes(normEmail))
          )
        : true;
  const authorizedForAutoActivation = isUserAuthorizedForAutoActivateNewOrders(uid, email);
  const orderSource = getSafeOrderSourceLabel(rawSource);
  const isManualBilling = rawSource === 'billing_page';

  return {
    flagEnvPresent,
    flagEnabled,
    allCustomersFlagEnvPresent,
    allCustomersEnabled,
    allowlistEnvPresent,
    allowlistConfigured,
    allowlistEntryCount: allowlist.length,
    customerMatchesAllowlist,
    authorizedForAutoActivation,
    orderSource,
    isManualBilling,
  };
};

const resolveAutoActivationSkipReason = (ctx: {
  flagEnabled: boolean;
  allCustomersEnabled?: boolean;
  isManualBilling: boolean;
  allowlistConfigured: boolean;
  customerMatchesAllowlist: boolean;
}): string => {
  if (!ctx.flagEnabled) return 'FLAG_DISABLED';
  if (ctx.isManualBilling) return 'MANUAL_BILLING_ORDER';
  if (!ctx.allCustomersEnabled && ctx.allowlistConfigured && !ctx.customerMatchesAllowlist) {
    return 'ALLOWLIST_MISMATCH';
  }
  return 'NOT_AUTHORIZED';
};

const logAutoActivationDebug = (
  stage: string,
  payload: Record<string, string | number | boolean | null>
): void => {
  console.log('[AutoActivationDebug]', JSON.stringify({ stage, ...payload }));
};

const ALLOWED_SLIP_STORAGE_BUCKETS = new Set(['payment-slips', 'payment_slips']);
const ALLOWED_NEW_ORDER_SLIP_FOLDERS = new Set(['orders', 'billing']);

/**
 * Validates authenticated customer ownership of a storage-backed payment slip path
 * for automatic new-order activation.
 * Compatible with:
 * - Current frontend upload format (`uploadPaymentSlipFile`): `[^a-zA-Z0-9@._-]` (preserves `@` and `.`)
 * - Raw authenticated email / UID path segments
 * - Legacy sanitized email / UID path segments (`[^a-zA-Z0-9_-]`)
 * Strictly rejects other customers' receipts, malformed paths, unauthorized folders/buckets, and path traversal.
 */
export function isPaymentSlipStoragePathOwnedByUser(params: {
  slipUrl: string;
  uid: string;
  email: string;
}): {
  valid: boolean;
  reason?:
    | 'PATH_TRAVERSAL_OR_INVALID'
    | 'UNAUTHORIZED_BUCKET'
    | 'MALFORMED_STORAGE_PATH'
    | 'INVALID_FOLDER'
    | 'OWNERSHIP_MISMATCH';
} {
  const raw = String(params.slipUrl || '').trim();
  let decodedOnce = raw;
  let decodedTwice = raw;
  try {
    decodedOnce = decodeURIComponent(raw);
    decodedTwice = decodeURIComponent(decodedOnce);
  } catch {
    // Keep last successfully decoded string
  }

  if (
    !raw ||
    raw.includes('..') ||
    raw.includes('\0') ||
    raw.includes('\\') ||
    decodedOnce.includes('..') ||
    decodedOnce.includes('\0') ||
    decodedOnce.includes('\\') ||
    decodedTwice.includes('..') ||
    decodedTwice.includes('\0') ||
    decodedTwice.includes('\\')
  ) {
    return { valid: false, reason: 'PATH_TRAVERSAL_OR_INVALID' };
  }

  const parsedSlip = parsePaymentSlipReference(raw);
  if (parsedSlip.kind === 'data') {
    return { valid: true };
  }
  if (parsedSlip.kind === 'empty') {
    return { valid: false, reason: 'PATH_TRAVERSAL_OR_INVALID' };
  }
  if (parsedSlip.kind !== 'storage') {
    return { valid: false, reason: 'MALFORMED_STORAGE_PATH' };
  }

  if (!ALLOWED_SLIP_STORAGE_BUCKETS.has(String(parsedSlip.bucket || '').trim().toLowerCase())) {
    return { valid: false, reason: 'UNAUTHORIZED_BUCKET' };
  }

  const objectPath = String(parsedSlip.objectPath || '').trim();
  let doubleDecodedPath = objectPath;
  try {
    doubleDecodedPath = decodeURIComponent(objectPath);
  } catch {
    // Keep objectPath as-is if already fully decoded or contains literal %
  }

  if (
    !objectPath ||
    objectPath.includes('..') ||
    objectPath.includes('\0') ||
    objectPath.includes('\\') ||
    doubleDecodedPath.includes('..') ||
    doubleDecodedPath.includes('\0') ||
    doubleDecodedPath.includes('\\')
  ) {
    return { valid: false, reason: 'PATH_TRAVERSAL_OR_INVALID' };
  }

  const segments = objectPath.split('/').filter(Boolean);
  if (segments.length < 3) {
    return { valid: false, reason: 'MALFORMED_STORAGE_PATH' };
  }
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return { valid: false, reason: 'PATH_TRAVERSAL_OR_INVALID' };
  }

  const folderSeg = String(segments[0] || '').trim().toLowerCase();
  if (!ALLOWED_NEW_ORDER_SLIP_FOLDERS.has(folderSeg)) {
    return { valid: false, reason: 'INVALID_FOLDER' };
  }

  const ownerSeg = String(segments[1] || '').trim().toLowerCase();
  const fileSeg = segments.slice(2).join('/').trim();
  if (!ownerSeg || !fileSeg) {
    return { valid: false, reason: 'MALFORMED_STORAGE_PATH' };
  }

  const cleanUid = String(params.uid || '').trim().toLowerCase();
  const cleanEmail = String(params.email || '').trim().toLowerCase();
  const allowedOwners = new Set<string>();
  if (cleanUid) {
    allowedOwners.add(cleanUid);
    allowedOwners.add(cleanUid.replace(/[^a-zA-Z0-9@._-]/g, '_'));
    allowedOwners.add(cleanUid.replace(/[^a-zA-Z0-9_-]/g, '_'));
  }
  if (cleanEmail) {
    allowedOwners.add(cleanEmail);
    allowedOwners.add(cleanEmail.replace(/[^a-zA-Z0-9@._-]/g, '_'));
    allowedOwners.add(cleanEmail.replace(/[^a-zA-Z0-9_-]/g, '_'));
  }

  if (allowedOwners.size === 0 || !allowedOwners.has(ownerSeg)) {
    return { valid: false, reason: 'OWNERSHIP_MISMATCH' };
  }

  return { valid: true };
}

async function verifyRenewTargetAccountOwnership(params: {
  dbClient: any;
  uid: string;
  authEmail: string;
  requestedUuid: string;
  requestedAccountId: string;
}): Promise<{
  allowed: boolean;
  verifiedTargetVpnAccount: any;
}> {
  const { dbClient, uid, authEmail, requestedUuid, requestedAccountId } = params;
  let verifiedTargetVpnAccount: any = null;
  let accById: any = null;
  let accByUuid: any = null;

  if (requestedAccountId) {
    const { data: vAcc } = await dbClient
      .from('vpn_accounts')
      .select('*')
      .eq('id', requestedAccountId)
      .maybeSingle();
    if (vAcc) accById = vAcc;
  }

  let accByUuidList: any[] = [];
  if (requestedUuid) {
    const { data: vAccRows, error: vAccUuidErr } = await dbClient
      .from('vpn_accounts')
      .select('*')
      .eq('uuid', requestedUuid);
    if (vAccUuidErr) {
      return { allowed: false, verifiedTargetVpnAccount: null };
    }
    accByUuidList = Array.isArray(vAccRows) ? vAccRows : vAccRows ? [vAccRows] : [];
    if (!requestedAccountId && accByUuidList.length > 1) {
      return { allowed: false, verifiedTargetVpnAccount: null };
    }
    if (accByUuidList.length === 1) {
      accByUuid = accByUuidList[0];
    } else if (accById && accByUuidList.length > 1) {
      const matched = accByUuidList.find((r: any) => String(r.id || '') === String(accById.id || ''));
      if (!matched) {
        return { allowed: false, verifiedTargetVpnAccount: null };
      }
      accByUuid = matched;
    }
  }

  if (accById && requestedUuid && accById.uuid && String(accById.uuid).trim().toLowerCase() !== requestedUuid.toLowerCase()) {
    return { allowed: false, verifiedTargetVpnAccount: null };
  }

  // Check ownership on ALL fetched vpn_accounts rows first
  for (const candidateAcc of [accById, ...accByUuidList].filter(Boolean)) {
    const accOwnerUid = String(candidateAcc.user_id || '').trim();
    const accOwnerEmail = String(candidateAcc.email || '').trim().toLowerCase();
    const uidMatches = Boolean(accOwnerUid && accOwnerUid === uid);
    const emailMatches = Boolean(!accOwnerUid && accOwnerEmail && accOwnerEmail === authEmail);
    if (!uidMatches && !emailMatches && !(accOwnerEmail && accOwnerEmail === authEmail)) {
      return { allowed: false, verifiedTargetVpnAccount: null };
    }
  }

  verifiedTargetVpnAccount = accById || accByUuid || null;

  const effectiveUuid = requestedUuid || String(verifiedTargetVpnAccount?.uuid || '').trim();
  if (effectiveUuid) {
    const [{ data: cfgRow }, { data: ordRow }] = await Promise.all([
      dbClient
        .from('vpn_configs')
        .select('id, customer_uid, order_id, uuid')
        .eq('uuid', effectiveUuid)
        .maybeSingle(),
      dbClient
        .from('orders')
        .select('id, customer_id, email, client_uuid')
        .eq('client_uuid', effectiveUuid)
        .maybeSingle(),
    ]);

    if (cfgRow) {
      const cfgOwnerUid = String(cfgRow.customer_uid || '').trim();
      if (cfgOwnerUid && cfgOwnerUid !== uid) {
        const ordOwnerEmail = String(ordRow?.email || '').trim().toLowerCase();
        if (!(ordOwnerEmail && ordOwnerEmail === authEmail)) {
          return { allowed: false, verifiedTargetVpnAccount: null };
        }
      }
    }

    if (ordRow) {
      const ordOwnerUid = String(ordRow.customer_id || '').trim();
      const ordOwnerEmail = String(ordRow.email || '').trim().toLowerCase();
      const ordUidMatch = Boolean(ordOwnerUid && ordOwnerUid === uid);
      const ordEmailMatch = Boolean(ordOwnerEmail && ordOwnerEmail === authEmail);
      if (!ordUidMatch && !ordEmailMatch) {
        return { allowed: false, verifiedTargetVpnAccount: null };
      }
    }
  }

  return { allowed: true, verifiedTargetVpnAccount };
}

export const validateRenewPrice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = String(req.user?.uid || '').trim();
    const authEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!uid || !authEmail) {
      res.status(401).json({ success: false, valid: false, error: 'Unauthorized: Authentication required.' });
      return;
    }

    const body = req.body || {};
    const durationMonths = parseSupportedOrderDurationMonths(body.duration, body.durationMonths);
    const dbClient = (req as any).dbClient || supabaseAdmin || supabase;

    const requestedUuid = String(body.vpnAccountUuid || body.uuid || '').trim();
    const requestedAccountId = String(body.vpnAccountId || body.vpn_account_id || '').trim();

    if (requestedUuid || requestedAccountId) {
      const ownership = await verifyRenewTargetAccountOwnership({
        dbClient,
        uid,
        authEmail,
        requestedUuid,
        requestedAccountId,
      });
      if (!ownership.allowed) {
        res.status(403).json({
          success: false,
          valid: false,
          error: 'Forbidden: You do not own the selected VPN account.',
        });
        return;
      }
    }

    const verified = await verifyRenewalCheckoutPrice({
      durationMonths,
      duration: body.duration,
      offerId: body.offerId || body.offer_id || null,
      packageId: body.packageId || body.package_id || null,
      packageName: body.packageName || body.package_name || body.configName || body.config_name || null,
      configName: body.configName || body.config_name || null,
      remark: body.remark || null,
      dataLimit: body.dataLimit || body.data_limit || null,
      planId: body.planId || body.plan_id || body.tierId || body.tier_id || null,
      planName: body.planName || body.plan_name || body.plan || null,
      category: body.category || null,
      packageType: body.packageType || body.package_type || null,
      monthlyQuotaGb: body.monthlyQuotaGb ?? body.monthly_quota_gb,
      vpnAccountUuid: requestedUuid || null,
      vpnAccountId: requestedAccountId || null,
      dbClient,
    });

    if (body.expectedAmount !== undefined && body.expectedAmount !== null && body.expectedAmount !== '') {
      let submittedMinor: number;
      try {
        submittedMinor = parseExactMoneyMinorUnits(body.expectedAmount, 'expectedAmount', {
          minMinor: 1,
          maxMinor: 50_000_000,
        })!;
      } catch (moneyErr: any) {
        res.status(400).json({
          valid: false,
          code: moneyErr?.code || 'INVALID_MONETARY_AMOUNT',
          error: moneyErr?.message || 'Invalid expected renewal amount.',
        });
        return;
      }
      const verifiedMinor = parseExactMoneyMinorUnits(verified.finalPrice, 'finalPrice')!;
      if (submittedMinor !== verifiedMinor) {
        res.status(400).json({
          valid: false,
          priceChanged: true,
          error: `Renewal price has changed (Submitted: LKR ${minorUnitsToLkr(submittedMinor)}, Current Verified Price: LKR ${verified.finalPrice}). Please review the updated total.`,
          ...verified,
        });
        return;
      }
    }

    res.json({
      success: true,
      valid: true,
      priceChanged: false,
      ...verified,
    });
  } catch (error: any) {
    console.warn('[RenewController] validateRenewPrice error:', error?.message || error);
    res.status(400).json({
      valid: false,
      ...(error?.code ? { code: error.code } : {}),
      error: error?.message || 'Failed to validate renewal price.',
    });
  }
};

export const createRenewRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const authEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!uid || !authEmail) {
      res.status(401).json({ success: false, error: 'Unauthorized: Authentication required.' });
      return;
    }

    const data = req.body || {};
    const requestDeadlineMs =
      typeof (req as any).timeoutDeadlineMs === 'number' && Number.isFinite((req as any).timeoutDeadlineMs)
        ? (req as any).timeoutDeadlineMs
        : Date.now() + getBackendApiTimeoutMs('POST', '/renew/request');
    const customerEmail = authEmail;
    const requestedDuration = parseSupportedOrderDurationMonths(data.duration, data.durationMonths);
    const rawSlipUrl = String(data.slipUrl || data.slip_url || '').trim();

    if (rawSlipUrl && (rawSlipUrl.includes('..') || rawSlipUrl.includes('\0'))) {
      res.status(400).json({
        success: false,
        error: 'Invalid payment slip path.',
      });
      return;
    }

    const dbClient = (req as any).dbClient || supabaseAdmin || supabase;
    const autoActivateRenewalsAuthorized = isUserAuthorizedForAutoActivateRenewals(uid, customerEmail);

    // Upfront receipt storage path ownership verification when automatic renewal is authorized
    if (autoActivateRenewalsAuthorized && rawSlipUrl) {
      const ownershipCheck = isRenewalPaymentSlipStoragePathOwnedByUser({
        slipUrl: rawSlipUrl,
        uid,
        email: customerEmail,
      });
      if (!ownershipCheck.valid) {
        logAutoActivationDebug('renewal_upfront_ownership_rejected', {
          endpoint: 'createRenewRequest',
          authorizedForAutoRenewal: autoActivateRenewalsAuthorized,
          reason: `UPFRONT_OWNERSHIP_REJECTED:${ownershipCheck.reason || 'INVALID_SLIP_PATH'}`,
        });
        res.status(ownershipCheck.reason === 'OWNERSHIP_MISMATCH' ? 403 : 400).json({
          success: false,
          error:
            ownershipCheck.reason === 'OWNERSHIP_MISMATCH'
              ? 'Payment slip ownership mismatch. Please upload your own payment receipt.'
              : 'Invalid payment slip path. Please upload your payment receipt again.',
        });
        return;
      }
    }

    // Verify customer ownership of the target VPN account BEFORE resolving its package category
    const requestedUuid = String(data.uuid || data.vpnAccountUuid || '').trim();
    const requestedAccountId = String(data.vpn_account_id || data.vpnAccountId || '').trim();
    let verifiedTargetVpnAccount: any = null;

    if (requestedUuid || requestedAccountId) {
      const ownership = await verifyRenewTargetAccountOwnership({
        dbClient,
        uid,
        authEmail: customerEmail,
        requestedUuid,
        requestedAccountId,
      });
      if (!ownership.allowed) {
        res.status(403).json({
          success: false,
          error: 'Forbidden: You do not own the selected VPN account.',
        });
        return;
      }
      verifiedTargetVpnAccount = ownership.verifiedTargetVpnAccount;
    }

    // Duplicate-submission protection: if an identical renewal request for this customer & slip was created within the last 2 minutes, return it
    if (rawSlipUrl && !data.renewalId && !data.id) {
      const twoMinutesAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
      const { data: existingRecentRenew } = await dbClient
        .from('renew_requests')
        .select('*')
        .eq('user_id', uid)
        .eq('slip_url', rawSlipUrl)
        .eq('status', 'pending')
        .gte('created_at', twoMinutesAgoIso)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingRecentRenew) {
        let existingNotes: any = {};
        if (typeof existingRecentRenew.notes === 'string' && existingRecentRenew.notes.startsWith('{')) {
          try {
            existingNotes = JSON.parse(existingRecentRenew.notes);
          } catch {
            existingNotes = {};
          }
        }
        const wasProvisional =
          existingRecentRenew.provisioning_status === 'provisional' ||
          Boolean(existingNotes?.provisional_renewal);
        res.status(200).json({
          success: true,
          deduplicated: true,
          renewalId: existingRecentRenew.id,
          autoRenewed: wasProvisional,
          provisional: wasProvisional,
          provisioningStatus: existingRecentRenew.provisioning_status || (wasProvisional ? 'provisional' : 'pending'),
          newExpiry: existingNotes?.new_expiry || null,
          oldExpiry: existingNotes?.old_expiry || null,
          dataAllowance: existingNotes?.data_allowance || null,
          packageName: existingNotes?.package_name || existingRecentRenew.plan_name || null,
          uuid: existingNotes?.uuid || requestedUuid || null,
          message: wasProvisional
            ? 'Renewal already processed and provisionally active.'
            : 'Renewal request already submitted and pending payment verification.',
        });
        return;
      }
    }

    // Read target vpn_configs & linked order non-blockingly BEFORE quota hint validation so
    // per-package customized GB tiers resolve strictly from the verified target account identity.
    let verifiedTargetVpnConfig: any = null;
    let verifiedTargetParentOrder: any = null;
    const lookupUuid = String(verifiedTargetVpnAccount?.uuid || requestedUuid || '').trim();
    const lookupOrderId = String(verifiedTargetVpnAccount?.order_id || '').trim();
    if (lookupUuid || lookupOrderId) {
      try {
        if (lookupUuid) {
          const [cfgRes, ordRes] = await Promise.all([
            dbClient
              .from('vpn_configs')
              .select('id, uuid, package_name, data_limit, order_id')
              .eq('uuid', lookupUuid)
              .maybeSingle(),
            dbClient
              .from('orders')
              .select('id, order_id, package_name, template_id, client_uuid')
              .eq('client_uuid', lookupUuid)
              .maybeSingle(),
          ]);
          if (cfgRes?.data) verifiedTargetVpnConfig = cfgRes.data;
          if (ordRes?.data) verifiedTargetParentOrder = ordRes.data;
        }
        const linkedOrdId = String(verifiedTargetVpnConfig?.order_id || lookupOrderId || '').trim();
        if (!verifiedTargetParentOrder && linkedOrdId) {
          const isUuidOrd = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(linkedOrdId);
          const { data: ordByLink } = await dbClient
            .from('orders')
            .select('id, order_id, package_name, template_id, client_uuid')
            .eq(isUuidOrd ? 'id' : 'order_id', linkedOrdId)
            .maybeSingle();
          if (ordByLink) verifiedTargetParentOrder = ordByLink;
        }
      } catch (_cfgErr) {
        // Non-blocking lookup
      }
    }

    const dbAccountPkgCandidates = [
      verifiedTargetVpnConfig?.package_name,
      verifiedTargetParentOrder?.template_id,
      verifiedTargetParentOrder?.package_name,
      verifiedTargetVpnAccount?.remark,
    ]
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    const hasVerifiedTargetAccountContext = Boolean(
      verifiedTargetVpnAccount || verifiedTargetVpnConfig || verifiedTargetParentOrder || requestedUuid || requestedAccountId
    );
    const fallbackRequestPkgCandidates = !hasVerifiedTargetAccountContext
      ? [data.packageId, data.package_id, data.packageName, data.package_name]
          .map((s) => String(s || '').trim())
          .filter(Boolean)
      : [];

    let resolvedAccountPkgForQuotas: ReturnType<typeof findCanonicalPackage> | undefined;
    for (const cand of [...dbAccountPkgCandidates, ...fallbackRequestPkgCandidates]) {
      const matched = findCanonicalPackage(cand);
      if (matched) {
        resolvedAccountPkgForQuotas = matched;
        break;
      }
    }

    const livePlans = await getLivePlanPricing(true);
    const effectivePkgQuotas = getEffectivePackageTierQuotas(
      livePlans,
      resolvedAccountPkgForQuotas
        ? { packageId: resolvedAccountPkgForQuotas.id, packageName: resolvedAccountPkgForQuotas.name }
        : undefined
    );
    const tierQuotas = {
      sim50Gb: effectivePkgQuotas.sim50Gb,
      sim100Gb: effectivePkgQuotas.sim100Gb,
      sim200Gb: effectivePkgQuotas.sim200Gb,
    };
    const allowedFiniteSet = new Set<number>([
      effectivePkgQuotas.sim50Gb,
      effectivePkgQuotas.sim100Gb,
      effectivePkgQuotas.sim200Gb,
    ]);

    // Reject internally conflicting, ambiguous, or non-standard forged customer-submitted quota hints
    // (never trust client-supplied quota_verified_by_server, verified_plan_id, addedQuotaBytes, or conflicting tier fields)
    const submittedQuotaHints: Array<{ name: string; val: unknown }> = [
      { name: 'planId', val: data.planId ?? data.plan_id ?? data.tierId ?? data.tier_id },
      { name: 'packageType', val: data.packageType ?? data.package_type },
      { name: 'dataLimit', val: data.dataLimit ?? data.data_limit },
    ];
    let submittedFiniteGb: number | null = null;
    let submittedUnlimited = false;
    for (const hint of submittedQuotaHints) {
      if (hint.val === undefined || hint.val === null || String(hint.val).trim() === '') continue;
      const parsedHint = xuiService.parseExplicitRenewalQuotaSignal(hint.val, tierQuotas);
      if (parsedHint.kind === 'ambiguous') {
        res.status(400).json({
          success: false,
          code: 'AMBIGUOUS_QUOTA_METADATA',
          error: `Invalid or ambiguous renewal quota metadata in ${hint.name}.`,
        });
        return;
      }
      if (parsedHint.kind === 'finite' && parsedHint.monthlyGb) {
        if (!allowedFiniteSet.has(parsedHint.monthlyGb)) {
          res.status(400).json({
            success: false,
            code: 'INVALID_QUOTA_METADATA',
            error: `Unsupported renewal data quota (${parsedHint.monthlyGb}GB). Only configured SIM data tiers (${Array.from(allowedFiniteSet).join('GB, ')}GB) or Unlimited packages are supported.`,
          });
          return;
        }
        if (submittedFiniteGb !== null && submittedFiniteGb !== parsedHint.monthlyGb) {
          res.status(400).json({
            success: false,
            code: 'CONFLICTING_QUOTA_METADATA',
            error: `Conflicting renewal quota metadata submitted (${submittedFiniteGb}GB vs ${parsedHint.monthlyGb}GB).`,
          });
          return;
        }
        submittedFiniteGb = parsedHint.monthlyGb;
      } else if (parsedHint.kind === 'unlimited') {
        submittedUnlimited = true;
      }
    }

    const rawSubmittedMonthlyGb = data.monthlyQuotaGb ?? data.monthly_quota_gb;
    if (
      rawSubmittedMonthlyGb !== undefined &&
      rawSubmittedMonthlyGb !== null &&
      String(rawSubmittedMonthlyGb).trim() !== ''
    ) {
      const parsedSubM =
        typeof rawSubmittedMonthlyGb === 'number'
          ? rawSubmittedMonthlyGb
          : typeof rawSubmittedMonthlyGb === 'string'
          ? Number(rawSubmittedMonthlyGb.trim())
          : NaN;
      if (
        !Number.isFinite(parsedSubM) ||
        !Number.isSafeInteger(parsedSubM) ||
        parsedSubM < 1 ||
        !allowedFiniteSet.has(parsedSubM)
      ) {
        res.status(400).json({
          success: false,
          code: 'INVALID_QUOTA_METADATA',
          error: `Invalid or unsupported renewal monthlyQuotaGb (${String(rawSubmittedMonthlyGb)}).`,
        });
        return;
      }
      if (submittedFiniteGb !== null && submittedFiniteGb !== parsedSubM) {
        res.status(400).json({
          success: false,
          code: 'CONFLICTING_QUOTA_METADATA',
          error: `Conflicting renewal quota metadata submitted (${submittedFiniteGb}GB vs ${parsedSubM}GB).`,
        });
        return;
      }
      submittedFiniteGb = parsedSubM;
    }

    if (submittedFiniteGb !== null && submittedUnlimited) {
      res.status(400).json({
        success: false,
        code: 'CONFLICTING_QUOTA_METADATA',
        error: `Conflicting renewal quota metadata submitted (both ${submittedFiniteGb}GB and Unlimited specified).`,
      });
      return;
    }

    const existingAccLimitSig = xuiService.parseExplicitRenewalQuotaSignal(verifiedTargetVpnAccount?.data_limit, tierQuotas);
    const existingCfgLimitSig = xuiService.parseExplicitRenewalQuotaSignal(verifiedTargetVpnConfig?.data_limit, tierQuotas);
    const existingAccountIsFinite =
      Number(verifiedTargetVpnAccount?.total_bytes || 0) > 0 ||
      existingAccLimitSig.kind === 'finite' ||
      existingCfgLimitSig.kind === 'finite';

    // Authoritatively validate renewal duration, package eligibility, and latest active offer price from Supabase
    const verified = await verifyRenewalCheckoutPrice({
      durationMonths: requestedDuration,
      offerId: data.offerId || data.offer_id || null,
      packageId: data.packageId || data.package_id || null,
      packageName: data.packageName || data.package_name || data.configName || data.config_name || null,
      configName: data.configName || data.config_name || null,
      remark: data.remark || null,
      dataLimit: data.dataLimit || data.data_limit || null,
      planId: data.planId || data.plan_id || data.tierId || data.tier_id || null,
      planName: data.planName || data.plan || null,
      category: data.category || null,
      packageType: data.packageType || data.package_type || null,
      monthlyQuotaGb: rawSubmittedMonthlyGb,
      vpnAccountUuid: requestedUuid || null,
      vpnAccountId: requestedAccountId || null,
      dbClient,
    });

    if (verified.category === 'ROUTER' && submittedFiniteGb !== null) {
      res.status(400).json({
        success: false,
        code: 'CONFLICTING_PACKAGE_CATEGORY_METADATA',
        error: 'Router packages do not support finite SIM data tiers.',
      });
      return;
    }

    if (
      verified.category === 'SIM' &&
      String(data.planId || data.plan_id || data.tierId || data.tier_id || '').trim().toLowerCase() === 'router_unlimited'
    ) {
      res.status(400).json({
        success: false,
        code: 'CONFLICTING_PACKAGE_CATEGORY_METADATA',
        error: 'SIM VPN accounts cannot be renewed with the Router Unlimited tier.',
      });
      return;
    }

    // Block Special Offer tier spoofing: a conclusively finite SIM account cannot claim Unlimited
    // on a fixed-price Special Offer renewal by submitting forged planId/dataLimit/packageType fields.
    if (
      verified.isSpecialOffer &&
      verified.category !== 'ROUTER' &&
      verified.quotaMode === 'unlimited' &&
      existingAccountIsFinite
    ) {
      res.status(400).json({
        success: false,
        code: 'CONFLICTING_SPECIAL_OFFER_QUOTA_METADATA',
        error: 'Invalid renewal quota metadata: an existing finite SIM VPN account cannot claim Unlimited quota via a finite Special Offer renewal.',
      });
      return;
    }

    const rawSubmittedAmount =
      data.expectedAmount !== undefined && data.expectedAmount !== null && data.expectedAmount !== ''
        ? data.expectedAmount
        : data.amount !== undefined && data.amount !== null && data.amount !== ''
        ? data.amount
        : undefined;

    if (rawSubmittedAmount !== undefined) {
      let submittedMinor: number;
      try {
        submittedMinor = parseExactMoneyMinorUnits(rawSubmittedAmount, 'amount', {
          minMinor: 1,
          maxMinor: 50_000_000,
        })!;
      } catch (moneyErr: any) {
        res.status(400).json({
          valid: false,
          code: moneyErr?.code || 'INVALID_MONETARY_AMOUNT',
          error: moneyErr?.message || 'Invalid renewal amount.',
        });
        return;
      }
      const verifiedMinor = parseExactMoneyMinorUnits(verified.finalPrice, 'finalPrice')!;
      if (submittedMinor !== verifiedMinor) {
        res.status(400).json({
          valid: false,
          priceChanged: true,
          error: `Invalid renewal total (LKR ${minorUnitsToLkr(submittedMinor)}). Server verified final price for this ${verified.durationLabel} renewal is LKR ${verified.finalPrice}.`,
          ...verified,
        });
        return;
      }
    }

    let renewalRecordId = data.renewalId || data.id || null;
    const preGeneratedRenewalId = renewalRecordId ? String(renewalRecordId).trim() : crypto.randomUUID();

    // Derive canonical server-verified quota metadata exclusively from verified checkout pricing output
    const verifiedPlanId: xuiService.CanonicalRenewalPlanId = verified.planId;
    const verifiedPackageType: xuiService.CanonicalRenewalPackageType = verified.packageType;
    const verifiedQuotaMode: 'finite' | 'unlimited' = verified.quotaMode;
    const verifiedDataLimit = verified.dataLimit;
    const verifiedMonthlyQuotaGb = verified.monthlyQuotaGb;

    const effectivePlanDisplay = verified.isSpecialOffer && verified.appliedOffer
      ? `${verified.packageName} - ${verifiedPackageType} (${verified.appliedOffer.name} - ${verified.durationLabel})`
      : `${verified.packageName} (${verifiedPackageType})`;

    const extraMetadata: Record<string, any> = {
      renewal_request_id: preGeneratedRenewalId,
      planId: verifiedPlanId,
      verified_plan_id: verifiedPlanId,
      tier_key: verified.tierKey,
      package_type: verifiedPackageType,
      data_limit: verifiedDataLimit,
      category: verified.category,
      quota_mode: verifiedQuotaMode,
      is_unlimited: verifiedQuotaMode === 'unlimited',
      monthly_quota_gb: verifiedMonthlyQuotaGb,
      total_quota_gb: verified.totalQuotaGb,
      total_quota_bytes: verified.totalQuotaBytes,
      quota_verified_by_server: true,
      plan_name: effectivePlanDisplay,
      package_id: verified.packageId,
      package_name: verified.packageName,
      durationMonths: verified.durationMonths,
      duration_months: verified.durationMonths,
      duration: verified.durationLabel,
      original_price: verified.originalPrice,
      discount_amount: verified.discountAmount,
      discount_percentage: verified.discountPercentage,
      final_price: verified.finalPrice,
      is_special_offer: verified.isSpecialOffer,
      offer_id: verified.appliedOffer?.id || null,
      offer_name: verified.appliedOffer?.name || null,
      discount_id: verified.appliedDiscount?.id || null,
      discount_name: verified.appliedDiscount?.name || null,
      paymentDate: String(data.paymentDate || '').trim(),
      receiptNumber: String(data.receiptNumber || '').trim(),
      message: String(data.message || '').trim().slice(0, 1000),
      vpn_account_id: requestedAccountId || (verifiedTargetVpnAccount?.id ? String(verifiedTargetVpnAccount.id) : ''),
      uuid: requestedUuid || (verifiedTargetVpnAccount?.uuid ? String(verifiedTargetVpnAccount.uuid) : ''),
      order_id: verifiedTargetVpnAccount?.order_id ? String(verifiedTargetVpnAccount.order_id) : undefined,
      config_name: String(data.configName || data.config_name || effectivePlanDisplay).trim(),
      server_node: String(data.serverNode || data.server_node || 'Singapore Server').trim(),
      old_expiry: String(data.oldExpiry || data.old_expiry || '').trim(),
      slip_url: rawSlipUrl,
      user_name: String(data.customerName || data.userName || authEmail.split('@')[0] || 'Customer').trim().slice(0, 120),
    };

    const signedRenewalMetadata = signOrderVerificationMetadata({
      entityType: 'renewal',
      order: {
        id: preGeneratedRenewalId,
        renewal_request_id: preGeneratedRenewalId,
        user_id: uid,
        user_email: customerEmail,
        plan_name: effectivePlanDisplay,
        amount: verified.finalPrice,
      },
      extra: extraMetadata,
    });

    let effectiveCanonicalRenewalMeta: Record<string, any> = signedRenewalMetadata;

    if (renewalRecordId) {
      // Legacy client-inserted row: verify ownership AND pending status before syncing authoritative price & quota
      const { data: existingRow } = await dbClient
        .from('renew_requests')
        .select('id, user_id, user_email, notes, status')
        .eq('id', renewalRecordId)
        .maybeSingle();

      if (!existingRow) {
        res.status(404).json({ success: false, error: 'Renewal request not found.' });
        return;
      }

      const rowOwnerUid = String(existingRow.user_id || '').trim();
      const rowOwnerEmail = String(existingRow.user_email || '').trim().toLowerCase();
      if (rowOwnerUid !== uid && rowOwnerEmail !== authEmail) {
        res.status(403).json({ success: false, error: 'Forbidden: You do not own this renewal request.' });
        return;
      }

      if (String(existingRow.status || 'pending').toLowerCase() === 'pending') {
        const boundExtraMetadata = {
          ...extraMetadata,
          renewal_request_id: String(existingRow.id),
        };
        let mergedExtra: any = { ...boundExtraMetadata };
        if (typeof existingRow.notes === 'string' && existingRow.notes.length > 0) {
          if (existingRow.notes.trim().startsWith('{')) {
            try {
              const parsedExisting = JSON.parse(existingRow.notes);
              const sanitizedExisting = stripUntrustedServerOrderFields(parsedExisting);
              delete sanitizedExisting.plan_id;
              delete sanitizedExisting.packageType;
              delete sanitizedExisting.dataLimit;
              mergedExtra = { ...sanitizedExisting, ...boundExtraMetadata };
            } catch {
              mergedExtra = { legacy_notes: existingRow.notes, ...boundExtraMetadata };
            }
          } else {
            mergedExtra = { legacy_notes: existingRow.notes, ...boundExtraMetadata };
          }
        }
        const signedMergedRenewalMeta = signOrderVerificationMetadata({
          entityType: 'renewal',
          order: {
            id: String(existingRow.id),
            renewal_request_id: String(existingRow.id),
            user_id: existingRow.user_id || uid,
            user_email: existingRow.user_email || customerEmail,
            plan_name: effectivePlanDisplay,
            amount: verified.finalPrice,
          },
          extra: mergedExtra,
        });
        effectiveCanonicalRenewalMeta = signedMergedRenewalMeta;
        await dbClient
          .from('renew_requests')
          .update({
            plan_name: effectivePlanDisplay,
            amount: verified.finalPrice,
            notes: JSON.stringify(signedMergedRenewalMeta),
          })
          .eq('id', existingRow.id)
          .eq('status', 'pending');
      }
    } else {
      // Authoritative server-side renewal insertion (always forced pending & verified price, bound to preGeneratedRenewalId)
      const insertPayload: Record<string, any> = {
        id: preGeneratedRenewalId,
        user_id: uid,
        user_email: customerEmail,
        plan_name: effectivePlanDisplay,
        amount: verified.finalPrice,
        payment_method: String(data.receiptNumber || '').trim() || 'Bank Transfer',
        slip_url: rawSlipUrl,
        notes: JSON.stringify(signedRenewalMetadata),
        status: 'pending',
        provisioning_status: 'pending',
        created_at: new Date().toISOString(),
      };

      let { data: insertedRenew, error: insertRenewErr } = await dbClient
        .from('renew_requests')
        .insert(insertPayload)
        .select('id')
        .maybeSingle();

      if (insertRenewErr && String(insertRenewErr.message || '').includes('provisioning_status')) {
        const { provisioning_status: _omitted, ...fallbackPayload } = insertPayload;
        const retryInsert = await dbClient
          .from('renew_requests')
          .insert(fallbackPayload)
          .select('id')
          .maybeSingle();
        insertedRenew = retryInsert.data;
        insertRenewErr = retryInsert.error;
      }

      if (insertRenewErr) {
        console.error('[RenewController] Failed to create renew_requests row:', insertRenewErr.message);
        res.status(500).json({ success: false, error: 'Failed to save renewal request. Please try again.' });
        return;
      }
      renewalRecordId = insertedRenew?.id || preGeneratedRenewalId;
    }

    // Automatic Provisional Renewal Workflow (when AUTO_ACTIVATE_RENEWALS_ENABLED=true and user is in AUTO_ACTIVATE_RENEWALS_ALLOWLIST)
    let autoRenewed = false;
    let provisioningStatus: 'pending' | 'provisional' | 'uncertain' = 'pending';
    let autoRenewalBlockedReason: string | null = null;
    let provisionalResult: xuiService.ProvisionalRenewalProvisionResult | null = null;

    if (autoActivateRenewalsAuthorized && renewalRecordId) {
      if (!rawSlipUrl) {
        autoRenewalBlockedReason = 'MISSING_PAYMENT_SLIP';
      } else {
        try {
          const slipCheck = await computePaymentSlipSha256AndVerifyStorage({
            slipUrl: rawSlipUrl,
            userUid: uid,
            userEmail: customerEmail,
            allowedFolders: ['renewals', 'orders', 'billing'],
            storageClient: dbClient.storage,
          });

          if (!slipCheck.valid) {
            autoRenewalBlockedReason = slipCheck.code || 'SLIP_VERIFICATION_FAILED';
            console.warn(
              `[RenewController] Auto-renewal held for request ${renewalRecordId} (${autoRenewalBlockedReason}): ${slipCheck.error || 'Slip verification failed'}`
            );
          } else {
            const claimRes = await claimPaymentReceiptForRenewal({
              sha256: slipCheck.sha256,
              canonicalSlipUrl: slipCheck.canonicalSlipUrl,
              renewRequestId: String(renewalRecordId),
              userId: uid,
              userEmail: customerEmail,
              byteSize: slipCheck.byteSize,
              contentType: slipCheck.contentType,
              dbClient,
            });

            if (!claimRes.claimed) {
              autoRenewalBlockedReason = claimRes.conflictReason || claimRes.code || 'DUPLICATE_SLIP';
              console.warn(
                `[RenewController] Auto-renewal held for request ${renewalRecordId} (${autoRenewalBlockedReason}): ${claimRes.error || 'Receipt claim blocked'}`
              );
            } else {
              console.log(
                `[RenewController] AUTO_ACTIVATE_RENEWALS_ENABLED=true: Receipt claimed (${slipCheck.sha256.slice(0, 12)}...). Provisioning provisional renewal for request ${renewalRecordId}...`
              );
              provisionalResult = await xuiService.provisionProvisionalRenewal(String(renewalRecordId), {
                dbClient,
                signal: (req as any).timeoutSignal,
                deadlineMs: requestDeadlineMs,
              });

              if (
                provisionalResult?.success &&
                provisionalResult?.autoRenewed === true &&
                provisionalResult?.provisioningStatus === 'provisional'
              ) {
                autoRenewed = true;
                provisioningStatus = 'provisional';
              } else {
                autoRenewed = false;
                provisioningStatus =
                  provisionalResult?.provisioningStatus === 'uncertain' ? 'uncertain' : 'pending';
                autoRenewalBlockedReason =
                  provisionalResult?.blockedReason || 'PROVISIONING_HELD_FOR_MANUAL_REVIEW';
              }
            }
          }
        } catch (autoErr: any) {
          autoRenewed = false;
          autoRenewalBlockedReason =
            autoRenewalBlockedReason || autoErr?.blockedReason || autoErr?.code || 'PROVISIONING_ERROR';
          console.error(
            `[RenewController] Provisional automatic renewal failed for request ${renewalRecordId} (preserved in pending queue for manual admin review):`,
            autoErr?.message || autoErr
          );
        }
      }

      if (!autoRenewed && autoRenewalBlockedReason) {
        const sanitizedReason =
          xuiService.sanitizeAutoRenewalBlockedReason(autoRenewalBlockedReason) ||
          'PROVISIONING_HELD_FOR_MANUAL_REVIEW';
        autoRenewalBlockedReason = sanitizedReason;

        try {
          await persistAutoRenewalBlockedReasonCas({
            dbClient,
            renewRequestId: String(renewalRecordId),
            blockedReason: sanitizedReason,
            canonicalExtraMetadata: effectiveCanonicalRenewalMeta,
          });
        } catch (persistReasonErr: any) {
          console.warn(
            `[RenewController] Failed to persist sanitized auto_renewal_blocked_reason for request ${renewalRecordId}:`,
            persistReasonErr?.message || persistReasonErr
          );
        }
      }
    }

    const notificationData = {
      requestId: renewalRecordId ? String(renewalRecordId) : undefined,
      email: customerEmail,
      userEmail: customerEmail,
      planName: effectivePlanDisplay,
      durationMonths: verified.durationMonths,
      amount: verified.finalPrice,
      receiptNumber: String(data.receiptNumber || '').trim(),
      message: String(data.message || '').trim(),
      paymentDate: String(data.paymentDate || '').trim(),
      slipUrl: rawSlipUrl,
      status: 'Pending',
      provisional: autoRenewed,
      provisioningStatus,
      newExpiry: provisionalResult?.newExpiryIso,
      oldExpiry: provisionalResult?.oldExpiryIso,
      autoRenewalBlockedReason: autoRenewalBlockedReason || undefined,
      dbClient,
    };

    // Create customer notification
    try {
      await createCustomerNotification({
        userId: uid,
        userEmail: customerEmail,
        title: autoRenewed ? 'VPN Renewed (Pending Payment Verification)' : 'Payment Submitted',
        message: autoRenewed
          ? `Your VPN package "${provisionalResult?.packageName || verified.packageName}" has been renewed immediately (${verified.durationLabel}). Your payment of LKR ${notificationData.amount} is pending admin verification.`
          : `Your payment of LKR ${notificationData.amount} for "${notificationData.planName || 'VPN Package'}" (${verified.durationLabel}) has been submitted for verification.`,
        type: 'payment_submitted'
      });
    } catch (notifErr: any) {
      console.error('[RenewController] CRITICAL: Error creating Payment Submitted notification in createRenewRequest:', notifErr.message || notifErr);
    }

    // Send Renewal Request Submitted Email non-blockingly
    if (customerEmail && customerEmail.includes('@')) {
      sendRenewalRequestReceivedEmail({
        userEmail: customerEmail,
        renewalId: renewalRecordId || undefined,
        receiptNumber: notificationData.receiptNumber || undefined,
        vpnAccountId: data.vpn_account_id || data.uuid || undefined,
        packageName: notificationData.planName || 'FIREVPN Package',
        durationMonths: Number(verified.durationMonths) || 1,
        amount: Number(verified.finalPrice) || 0,
        userId: uid
      }).catch((emailErr) => {
        console.warn('[RenewController] Renewal request received email warning:', emailErr?.message || emailErr);
      });
    }

    // Send Telegram Notification safely without crashing or rejecting request
    sendRenewNotification(notificationData).catch((err) => {
      console.error('[RenewController] Telegram notification error:', err?.message || err);
    });

    res.json({
      success: true,
      renewalId: renewalRecordId,
      autoRenewed,
      provisional: autoRenewed,
      provisioningStatus,
      autoRenewalBlockedReason,
      newExpiry: autoRenewed ? provisionalResult?.newExpiryIso || null : null,
      oldExpiry: autoRenewed ? provisionalResult?.oldExpiryIso || null : null,
      dataAllowance: autoRenewed ? provisionalResult?.dataAllowanceLabel || null : null,
      packageName: autoRenewed
        ? provisionalResult?.packageName || verified.packageName || effectivePlanDisplay
        : verified.packageName || effectivePlanDisplay,
      uuid: provisionalResult?.uuid || extraMetadata.uuid || null,
      paymentStatus: 'Pending Verification',
      vpnStatus: autoRenewed ? 'Active' : undefined,
      message: autoRenewed
        ? 'VPN renewed and active immediately! Payment verification is pending admin review.'
        : 'Renewal request verified and submitted successfully.',
      verifiedPrice: verified,
    });
  } catch (error: any) {
    console.error('[RenewController] Error processing renewal request:', error?.message || error);
    res.status(400).json({
      success: false,
      ...(error?.code ? { code: error.code } : {}),
      error: error?.message || 'Failed to process renewal request',
    });
  }
};

function parseOptionalRenewalExpiryMs(rawVal: unknown, fieldName: string): number | null {
  if (rawVal === undefined || rawVal === null) return null;
  if (typeof rawVal === 'string' && rawVal.trim() === '') return null;
  return xuiService.normalizeAuthoritativeExpiryMs(rawVal, {
    allowZero: true,
    context: fieldName,
  });
}

function makeBeforeWriteRenewalError(
  code: string,
  message: string,
  statusCode = 409
): Error {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  err.beforeExternalWrite = true;
  err.xuiUncertain = false;
  return err;
}

export interface ExecuteRenewalActionOptions {
  adminId?: string | null;
  adminLabel?: string;
  dbClient?: any;
  requestApiFn?: any;
  getInboundsFn?: any;
  getClientExpiryFn?: typeof xuiService.getClientExpiry;
  updateClientExpiryFn?: typeof xuiService.updateClientExpiry;
  nowMs?: number;
  skipSideEffects?: boolean;
  signal?: AbortSignal;
  reconcileUncertain?: boolean;
}

/**
 * Authoritative renewal approval handler shared by Admin HTTP API and Telegram inline button callbacks.
 * Works regardless of whether AUTO_ACTIVATE_RENEWALS_ENABLED is true or false.
 * - If the renewal request has already been provisionally applied in 3X-UI, confirms payment and marks
 *   the grant verified WITHOUT extending expiry or adding quota a second time.
 * - If the renewal request is a standard manual pending renewal, acquires client & inbound locks and
 *   extends expiry/quota in 3X-UI with read-back verification.
 */
export const executeRenewalApproval = async (
  requestId: string,
  options?: ExecuteRenewalActionOptions
): Promise<{
  success: boolean;
  provisionalConfirmed: boolean;
  reconciled?: boolean;
  uuid?: string;
  newExpiryIso?: string;
  data?: any;
}> => {
  const cleanRequestId = String(requestId || '').trim();
  if (!cleanRequestId) {
    throw new Error('Request ID is required');
  }

  const isReconcileMode = Boolean(options?.reconcileUncertain);
  const referenceNowMs = options?.nowMs ?? Date.now();
  const dbClient = options?.dbClient || supabaseAdmin || supabase;
  const lockKey = `renew:${cleanRequestId}`;

  let priorLockRow: any = null;
  if (isReconcileMode) {
    try {
      const { data: existingOpRow } = await dbClient
        .from('provisioning_operations')
        .select('*')
        .eq('operation_key', lockKey)
        .maybeSingle();
      if (existingOpRow) {
        priorLockRow = existingOpRow;
      }
    } catch {
      priorLockRow = null;
    }
  }

  const lockClaim = await xuiService.acquireDurableProvisioningOperationLock({
    dbClient,
    operationKey: lockKey,
    operationType: 'approve_renew',
    targetId: cleanRequestId,
    leaseSeconds: 120,
    requireDurableLock: true,
    allowUncertainRecovery: isReconcileMode,
    metadata: isReconcileMode
      ? {
          ...(priorLockRow?.metadata && typeof priorLockRow.metadata === 'object'
            ? priorLockRow.metadata
            : {}),
          action: 'reconcile_renew',
          adminLabel: options?.adminLabel || 'Admin',
        }
      : { action: 'approve_renew', adminLabel: options?.adminLabel || 'Admin' },
  });

  if (!lockClaim.acquired) {
    throw xuiService.buildDurableLockFailureError(
      lockClaim,
      `Renewal request '${cleanRequestId}'`
    );
  }

  let finalLockStatus: 'completed' | 'failed' | 'uncertain' = 'failed';
  let finalLockError: string | null = null;
  let finalLockClientUuid: string | null = priorLockRow?.client_uuid || null;
  let finalLockMetadata: Record<string, any> | null =
    priorLockRow?.metadata && typeof priorLockRow.metadata === 'object'
      ? { ...priorLockRow.metadata }
      : null;

  try {
    const { data, error: fetchErr } = await dbClient
      .from('renew_requests')
      .select('*')
      .eq('id', cleanRequestId)
      .maybeSingle();

    if (fetchErr || !data) {
      const notFoundErr: any = new Error('Renewal request not found');
      notFoundErr.statusCode = 404;
      throw notFoundErr;
    }

    const currentStatus = String(data.status || '').toLowerCase();
    if (currentStatus !== 'pending') {
      if (
        String(lockClaim.previousStatus || '').toLowerCase() === 'uncertain' ||
        String(priorLockRow?.status || '').toLowerCase() === 'uncertain'
      ) {
        // Leave existing uncertain marker untouched if status already transitioned concurrently; fail cleanly.
      }
      const statusErr: any = new Error(
        `Cannot approve request with status '${data.status}'. Status must be 'pending'.`
      );
      statusErr.statusCode = 400;
      throw statusErr;
    }

    const email = data.user_email || data.userEmail || data.email;
    if (!email) {
      const emailErr: any = new Error('Client email is missing in the renewal request.');
      emailErr.statusCode = 400;
      throw emailErr;
    }

    let durationMonths = 1;
    const parsedNotes = data.notes
      ? typeof data.notes === 'string' && data.notes.startsWith('{')
        ? JSON.parse(data.notes)
        : data.notes
      : null;
    const rawDurationMonthsField =
      (parsedNotes && typeof parsedNotes === 'object' ? parsedNotes.durationMonths ?? parsedNotes.duration_months : undefined) ??
      data.durationMonths ??
      data.duration_months;
    if (rawDurationMonthsField !== undefined && rawDurationMonthsField !== null && rawDurationMonthsField !== '') {
      durationMonths = parseStrictSafeInt(rawDurationMonthsField, 'durationMonths', {
        min: 1,
        max: 120,
        errorCode: 'INVALID_ORDER_DURATION',
      })!;
    } else if (parsedNotes && typeof parsedNotes === 'object' && parsedNotes.duration) {
      const numMatch = String(parsedNotes.duration).match(/^\s*(\d+)\s*(?:months?|m)?\s*$/i);
      if (!numMatch) {
        const durErr: any = new Error(`Invalid renewal duration "${String(parsedNotes.duration)}".`);
        durErr.code = 'INVALID_ORDER_DURATION';
        durErr.statusCode = 400;
        durErr.beforeExternalWrite = true;
        throw durErr;
      }
      durationMonths = Number(numMatch[1]);
    } else if (data.duration !== undefined && data.duration !== null && String(data.duration).trim() !== '') {
      const rawDataDur = typeof data.duration === 'string'
        ? (data.duration.match(/^\s*(\d+)\s*(?:months?|m)?\s*$/i)?.[1] ?? data.duration)
        : data.duration;
      durationMonths = parseStrictSafeInt(rawDataDur, 'duration', {
        min: 1,
        max: 120,
        errorCode: 'INVALID_ORDER_DURATION',
      })!;
    }

    const parsedNotesObj =
      parsedNotes && typeof parsedNotes === 'object' ? (parsedNotes as Record<string, any>) : null;
    const priorLockMeta =
      priorLockRow?.metadata && typeof priorLockRow.metadata === 'object'
        ? (priorLockRow.metadata as Record<string, any>)
        : null;
    const reqProvStatus = String(data.provisioning_status || '').trim().toLowerCase();
    const hasUncertainState = Boolean(
      reqProvStatus === 'uncertain' ||
      parsedNotesObj?.reconciliation_required === true ||
      parsedNotesObj?.xui_mutation_applied === true ||
      lockClaim.staleRecovery === true ||
      String(lockClaim.previousStatus || '').toLowerCase() === 'uncertain' ||
      String(priorLockRow?.status || '').toLowerCase() === 'uncertain'
    );

    if (!isReconcileMode && hasUncertainState) {
      const reconErr: any = new Error(
        `Renewal request '${cleanRequestId}' is in uncertain state (provisioning_status=${reqProvStatus || 'unknown'}) and requires safe reconciliation via reconcileUncertainManualRenewal before retry.`
      );
      reconErr.statusCode = 409;
      reconErr.code = 'RECONCILIATION_REQUIRED';
      reconErr.beforeExternalWrite = !(
        parsedNotesObj?.xui_mutation_applied === true ||
        reqProvStatus === 'uncertain' ||
        String(lockClaim.previousStatus || '').toLowerCase() === 'uncertain'
      );
      reconErr.xuiUncertain = true;
      reconErr.markLockUncertain = Boolean(
        parsedNotesObj?.xui_mutation_applied === true ||
        reqProvStatus === 'uncertain' ||
        String(lockClaim.previousStatus || '').toLowerCase() === 'uncertain'
      );
      throw reconErr;
    }

    // 1. Check if this renewal request was already provisionally provisioned
    const provisionalConfirm = await xuiService.confirmProvisionalRenewal(cleanRequestId, {
      dbClient,
      adminLabel: options?.adminLabel || (options?.adminId ? `Admin (${options.adminId})` : 'Admin Panel'),
      getInboundsFn: options?.getInboundsFn,
      heldRenewLockOwnerId: lockClaim.lockOwnerId,
      heldRenewLockTableAvailable: lockClaim.tableAvailable,
      signal: options?.signal,
    });

    if (provisionalConfirm.handledAsProvisional) {
      const nowIso = new Date().toISOString();
      const confirmedExpiryIso =
        provisionalConfirm.newExpiryIso ||
        parsedNotes?.new_expiry ||
        new Date().toISOString();
      const confirmedUuid = provisionalConfirm.uuid || parsedNotes?.uuid || data.uuid;
      const { data: refreshedApprovedRow } = await dbClient
        .from('renew_requests')
        .select('*')
        .eq('id', cleanRequestId)
        .maybeSingle();

      if (!options?.skipSideEffects) {
        try {
          await createCustomerNotification({
            userId: data.user_id || data.userId || null,
            userEmail: email,
            title: 'Renewal Payment Approved',
            message: `Your payment for VPN renewal "${data.plan_name || data.planName || 'Plan'}" has been verified and approved. Your renewed VPN remains active until ${new Date(confirmedExpiryIso).toLocaleDateString()}.`,
            type: 'vpn_renewed',
          });
        } catch (nErr: any) {
          console.error('[RenewController] Customer notification creation error:', nErr?.message || nErr);
        }

        sendRenewApprovedNotification({
          email,
          userEmail: email,
          planName: data.planName || data.plan_name || data.plan || 'FIREVPN Package',
          durationMonths,
          new_expiry: confirmedExpiryIso,
          approved_at: new Date(nowIso),
        }).catch((telegramErr) => {
          console.error('[RenewController] Telegram approved notification error:', telegramErr?.message || telegramErr);
        });

        syncRenewTelegramInlineMessage(cleanRequestId, 'APPROVED', {
          adminLabel: options?.adminLabel || 'Admin Panel',
          uuid: confirmedUuid,
          newExpiry: confirmedExpiryIso,
        }).catch(() => {});

        if (email) {
          sendRenewalApprovedEmail({
            userEmail: email,
            customerName: data.user_name || parsedNotes?.user_name || undefined,
            renewalId: cleanRequestId,
            packageName: data.planName || data.plan_name || data.plan || 'FIREVPN Package',
            expiryDate: confirmedExpiryIso,
            vlessUrl: '',
            userId: data.user_id || data.userId,
          }).catch((e) => console.warn('[RenewController] Renewal approved email warning:', e));
        }
      }

      finalLockClientUuid = confirmedUuid || null;
      finalLockStatus = 'completed';
      return {
        success: true,
        provisionalConfirmed: true,
        uuid: confirmedUuid,
        newExpiryIso: confirmedExpiryIso,
        data: refreshedApprovedRow || data,
      };
    }

    // 2. Standard Manual Renewal Approval Flow (not provisionally applied yet)
    const normIdStr = (v: unknown): string => String(v ?? '').trim();
    const normLower = (v: unknown): string => String(v ?? '').trim().toLowerCase();
    const orderId = normIdStr(data.order_id || data.orderId || parsedNotes?.order_id || parsedNotes?.orderId);
    const specAccountId = normIdStr(data.vpn_account_id || parsedNotes?.vpn_account_id);
    const specUuid = normIdStr(data.uuid || parsedNotes?.uuid);
    const reqOwnerUid = normIdStr(data.user_id || data.userId);
    const reqOwnerEmail = normLower(email);

    const assertVpnAccountBindingAndOwnership = (acc: any): void => {
      if (specUuid && acc?.uuid && normLower(acc.uuid) !== normLower(specUuid)) {
        throw makeBeforeWriteRenewalError(
          'CONFLICTING_TARGET_ACCOUNT_BINDING',
          `VPN account '${acc.id}' UUID '${acc.uuid}' conflicts with request UUID '${specUuid}'.`
        );
      }
      if (
        orderId &&
        acc?.order_id &&
        normIdStr(acc.order_id) !== orderId
      ) {
        throw makeBeforeWriteRenewalError(
          'CONFLICTING_TARGET_ACCOUNT_BINDING',
          `VPN account '${acc.id}' order_id '${acc.order_id}' conflicts with request order_id '${orderId}'.`
        );
      }
      const accUid = normIdStr(acc?.user_id);
      const accEmail = normLower(acc?.email);
      if (reqOwnerUid && accUid && reqOwnerUid !== accUid) {
        throw makeBeforeWriteRenewalError(
          'CONFLICTING_TARGET_ACCOUNT_BINDING',
          `VPN account '${acc.id}' owner user_id conflicts with renewal request user_id.`
        );
      }
      if (reqOwnerEmail && accEmail && reqOwnerEmail !== accEmail && !(reqOwnerUid && accUid && reqOwnerUid === accUid)) {
        throw makeBeforeWriteRenewalError(
          'CONFLICTING_TARGET_ACCOUNT_BINDING',
          `VPN account '${acc.id}' owner email conflicts with renewal request email.`
        );
      }
    };

    let targetVpnAcc: any = null;
    let verifiedByExplicitAccountId = false;

    if (specAccountId) {
      const { data: vAcc, error: accByIdErr } = await dbClient
        .from('vpn_accounts')
        .select('*')
        .eq('id', specAccountId)
        .maybeSingle();
      if (accByIdErr) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_LOOKUP_FAILED',
          `Failed to lookup vpn_accounts by id '${specAccountId}': ${accByIdErr.message || JSON.stringify(accByIdErr)}`,
          500
        );
      }
      if (!vAcc) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_NOT_FOUND',
          `Target VPN account '${specAccountId}' was not found.`,
          404
        );
      }
      assertVpnAccountBindingAndOwnership(vAcc);
      targetVpnAcc = vAcc;
      verifiedByExplicitAccountId = true;
    }

    if (!targetVpnAcc && orderId) {
      const { data: orderAccRows, error: accByOrdErr } = await dbClient
        .from('vpn_accounts')
        .select('*')
        .eq('order_id', orderId);
      if (accByOrdErr) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_LOOKUP_FAILED',
          `Failed to lookup vpn_accounts by order_id '${orderId}': ${accByOrdErr.message || JSON.stringify(accByOrdErr)}`,
          500
        );
      }
      const ordList = Array.isArray(orderAccRows) ? orderAccRows : orderAccRows ? [orderAccRows] : [];
      if (ordList.length > 1) {
        throw makeBeforeWriteRenewalError(
          'AMBIGUOUS_VPN_ACCOUNT',
          `Multiple vpn_accounts rows matched order_id '${orderId}'; specify vpn_account_id to disambiguate before renewal.`
        );
      }
      if (ordList.length === 1) {
        assertVpnAccountBindingAndOwnership(ordList[0]);
        targetVpnAcc = ordList[0];
      }
    }

    if (!targetVpnAcc && specUuid) {
      const { data: uuidAccRows, error: accByUuidErr } = await dbClient
        .from('vpn_accounts')
        .select('*')
        .eq('uuid', specUuid);
      if (accByUuidErr) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_LOOKUP_FAILED',
          `Failed to lookup vpn_accounts by uuid '${specUuid}': ${accByUuidErr.message || JSON.stringify(accByUuidErr)}`,
          500
        );
      }
      const uuidList = Array.isArray(uuidAccRows) ? uuidAccRows : uuidAccRows ? [uuidAccRows] : [];
      if (uuidList.length > 1) {
        throw makeBeforeWriteRenewalError(
          'AMBIGUOUS_VPN_ACCOUNT',
          `Multiple vpn_accounts rows (${uuidList.length}) share UUID '${specUuid}'; refusing ambiguous multi-account renewal.`
        );
      }
      if (uuidList.length === 1) {
        assertVpnAccountBindingAndOwnership(uuidList[0]);
        targetVpnAcc = uuidList[0];
      }
    }

    if (!targetVpnAcc && reqOwnerUid) {
      const { data: uidAccRows, error: accByUidErr } = await dbClient
        .from('vpn_accounts')
        .select('*')
        .eq('user_id', reqOwnerUid);
      if (accByUidErr) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_LOOKUP_FAILED',
          `Failed to lookup vpn_accounts by user_id: ${accByUidErr.message || JSON.stringify(accByUidErr)}`,
          500
        );
      }
      const uidList = Array.isArray(uidAccRows) ? uidAccRows : uidAccRows ? [uidAccRows] : [];
      if (uidList.length > 1) {
        throw makeBeforeWriteRenewalError(
          'AMBIGUOUS_VPN_ACCOUNT',
          `Customer has ${uidList.length} VPN accounts; specify vpn_account_id or uuid before renewal.`
        );
      }
      if (uidList.length === 1) {
        assertVpnAccountBindingAndOwnership(uidList[0]);
        targetVpnAcc = uidList[0];
      }
    }

    if (!targetVpnAcc && reqOwnerEmail) {
      const { data: emailAccRows, error: accByEmailErr } = await dbClient
        .from('vpn_accounts')
        .select('*')
        .ilike('email', reqOwnerEmail);
      if (accByEmailErr) {
        throw makeBeforeWriteRenewalError(
          'VPN_ACCOUNT_LOOKUP_FAILED',
          `Failed to lookup vpn_accounts by email: ${accByEmailErr.message || JSON.stringify(accByEmailErr)}`,
          500
        );
      }
      const emailList = Array.isArray(emailAccRows) ? emailAccRows : emailAccRows ? [emailAccRows] : [];
      if (emailList.length > 1) {
        throw makeBeforeWriteRenewalError(
          'AMBIGUOUS_VPN_ACCOUNT',
          `Email '${reqOwnerEmail}' matches ${emailList.length} VPN accounts; specify vpn_account_id or uuid before renewal.`
        );
      }
      if (emailList.length === 1) {
        assertVpnAccountBindingAndOwnership(emailList[0]);
        targetVpnAcc = emailList[0];
      }
    }

    // Even when targetVpnAcc was resolved by orderId or specAccountId, check whether multiple vpn_accounts
    // share the same UUID (only allow if explicit specAccountId disambiguated the intended account).
    const verifiedAccountId = normIdStr(targetVpnAcc?.id);
    const targetUuid = normIdStr(targetVpnAcc?.uuid || specUuid);
    if (targetUuid) finalLockClientUuid = targetUuid;

    if (!targetUuid) {
      const uuidErr: any = new Error('Could not resolve target VPN account UUID for renewal request.');
      uuidErr.statusCode = 400;
      throw uuidErr;
    }

    if (!targetVpnAcc || !verifiedAccountId) {
      throw makeBeforeWriteRenewalError(
        'VPN_ACCOUNT_NOT_FOUND',
        `Could not resolve a unique owned vpn_accounts row for renewal request '${cleanRequestId}' (UUID ${targetUuid}). Refusing external mutation.`,
        404
      );
    }

    if (!verifiedByExplicitAccountId) {
      const { data: dupUuidRows, error: dupUuidErr } = await dbClient
        .from('vpn_accounts')
        .select('id')
        .eq('uuid', targetUuid);
      if (!dupUuidErr && Array.isArray(dupUuidRows) && dupUuidRows.length > 1) {
        throw makeBeforeWriteRenewalError(
          'AMBIGUOUS_VPN_ACCOUNT',
          `Multiple vpn_accounts rows (${dupUuidRows.length}) share UUID '${targetUuid}' without unique vpn_account_id disambiguation.`
        );
      }
    }

    const assertRenewLockStillHeld = async (
      stage: 'before_external_write' | 'before_db_finalization'
    ): Promise<void> => {
      if (!lockClaim.tableAvailable) {
        const missingErr: any = new Error(
          `Missing verified durable renewal lock '${lockKey}' (${stage}); refusing to proceed without required lock.`
        );
        missingErr.statusCode = 409;
        missingErr.code = stage === 'before_db_finalization' ? 'RECONCILIATION_REQUIRED' : 'RENEW_LOCK_MISSING';
        missingErr.beforeExternalWrite = stage === 'before_external_write';
        missingErr.xuiUncertain = stage === 'before_db_finalization';
        missingErr.markLockUncertain = stage === 'before_db_finalization';
        throw missingErr;
      }
      const renewed = await xuiService.renewDurableProvisioningOperationLock({
        dbClient,
        operationKey: lockKey,
        lockOwnerId: lockClaim.lockOwnerId,
      });
      if (!renewed) {
        const fenceErr: any = new Error(
          stage === 'before_db_finalization'
            ? `Lost durable renewal lock '${lockKey}' after 3X-UI renewal mutation; refusing stale DB finalization. Manual reconciliation required.`
            : `Lost durable renewal lock '${lockKey}' before 3X-UI renewal mutation; aborting before external mutation.`
        );
        fenceErr.statusCode = 409;
        fenceErr.code = stage === 'before_db_finalization' ? 'RECONCILIATION_REQUIRED' : 'RENEW_LOCK_LOST';
        fenceErr.beforeExternalWrite = stage === 'before_external_write';
        fenceErr.xuiUncertain = stage === 'before_db_finalization';
        fenceErr.markLockUncertain = stage === 'before_db_finalization';
        throw fenceErr;
      }
    };

    const manualUpdateResult = await xuiService.withClientMutationLock(
      {
        dbClient,
        clientUuid: targetUuid,
        operationType: 'client_lock',
        targetId: `approve_renew:${cleanRequestId}`,
        requireDurableLock: true,
        allowUncertainRecovery: isReconcileMode,
        metadata: {
          renewRequestId: cleanRequestId,
          action: isReconcileMode ? 'reconcile_manual_renew' : 'manual_approve_renew',
        },
      },
      async (assertClientLockStillHeld) => {
        await xuiService.assertNoUnresolvedClientRenewalGrant({
          dbClient,
          clientUuid: targetUuid,
          excludeRenewRequestId: cleanRequestId,
          operationDescription: isReconcileMode ? 'manual renewal reconciliation' : 'manual renewal approval',
        });

        let oldExpiryMs: number | null = null;
        if (data.old_expiry !== undefined && data.old_expiry !== null && String(data.old_expiry).trim() !== '') {
          oldExpiryMs = parseOptionalRenewalExpiryMs(data.old_expiry, 'renew_requests.old_expiry');
        } else if (
          parsedNotes?.old_expiry !== undefined &&
          parsedNotes?.old_expiry !== null &&
          String(parsedNotes.old_expiry).trim() !== ''
        ) {
          oldExpiryMs = parseOptionalRenewalExpiryMs(parsedNotes.old_expiry, 'renew_requests.notes.old_expiry');
        }

        const getClientExpiryCall = options?.getClientExpiryFn || xuiService.getClientExpiry;
        const updateClientExpiryCall = options?.updateClientExpiryFn || xuiService.updateClientExpiry;

        if (oldExpiryMs === null && !isReconcileMode) {
          let liveExpCandidate: unknown = null;
          try {
            liveExpCandidate = await getClientExpiryCall(targetUuid);
          } catch (e) {
            console.warn('[RenewController] Could not fetch live expiry from 3X-UI:', e);
          }
          if (liveExpCandidate !== undefined && liveExpCandidate !== null && String(liveExpCandidate).trim() !== '') {
            oldExpiryMs = parseOptionalRenewalExpiryMs(liveExpCandidate, 'live panel expiryTime');
          }
        }

        if (oldExpiryMs === null) {
          if (
            targetVpnAcc?.expiry_time !== undefined &&
            targetVpnAcc?.expiry_time !== null &&
            String(targetVpnAcc.expiry_time).trim() !== ''
          ) {
            oldExpiryMs = parseOptionalRenewalExpiryMs(targetVpnAcc.expiry_time, 'vpn_accounts.expiry_time');
          } else if (
            targetVpnAcc?.expiry_date !== undefined &&
            targetVpnAcc?.expiry_date !== null &&
            String(targetVpnAcc.expiry_date).trim() !== ''
          ) {
            oldExpiryMs = parseOptionalRenewalExpiryMs(targetVpnAcc.expiry_date, 'vpn_accounts.expiry_date');
          }
        }

        const oldExpiryIso =
          oldExpiryMs !== null ? new Date(oldExpiryMs).toISOString() : undefined;

        const planName =
          data.plan_name ||
          data.planName ||
          data.plan ||
          parsedNotes?.plan_name ||
          parsedNotes?.planName ||
          '';

        // Resolve authoritative renewal quota BEFORE touching 3X-UI so Special Offers, legacy pending
        // requests, and missing/ambiguous/forged metadata never default to Unlimited.
        let targetVpnConfig: any = null;
        let targetParentOrder: any = null;
        let verifiedParentOrder: any = null;
        const explicitRequestOrderId =
          data.order_id || data.orderId || parsedNotes?.order_id || parsedNotes?.orderId || null;

        const { data: cfgRows, error: cfgLookupErr } = await dbClient
          .from('vpn_configs')
          .select('*')
          .eq('uuid', targetUuid);
        if (cfgLookupErr) {
          throw makeBeforeWriteRenewalError(
            'VPN_CONFIG_LOOKUP_FAILED',
            `vpn_configs lookup failed: ${cfgLookupErr.message || cfgLookupErr}`,
            500
          );
        }
        const cfgList = Array.isArray(cfgRows) ? cfgRows : cfgRows ? [cfgRows] : [];
        if (cfgList.length === 1) {
          targetVpnConfig = cfgList[0];
        } else if (cfgList.length > 1) {
          const preferredOrderId = targetVpnAcc?.order_id || explicitRequestOrderId;
          const exactCfgMatches = preferredOrderId
            ? cfgList.filter((c: any) => String(c.order_id || '') === String(preferredOrderId))
            : [];
          if (exactCfgMatches.length === 1) {
            targetVpnConfig = exactCfgMatches[0];
          } else {
            throw makeBeforeWriteRenewalError(
              'AMBIGUOUS_VPN_CONFIG',
              `Multiple vpn_configs rows (${cfgList.length}) matched UUID '${targetUuid}' without unique order linkage.`
            );
          }
        }

        const normStr = (v: unknown): string => String(v ?? '').trim();
        const normEmail = (v: unknown): string => String(v ?? '').trim().toLowerCase();
        const normTargetUuid = normStr(targetUuid).toLowerCase();
        const reqUid = normStr(data.user_id || data.userId);
        const accUid = normStr(targetVpnAcc?.user_id);
        const reqEmail = normEmail(email);
        const accEmail = normEmail(targetVpnAcc?.email);

        const evaluateParentOrderCandidate = (
          ord: any,
          linkSource: 'vpn_account_order_id' | 'request_order_id' | 'client_uuid'
        ): { verified: boolean; hardConflict: boolean; reason: string } => {
          if (!ord || !ord.id) {
            return { verified: false, hardConflict: false, reason: 'missing_order_id' };
          }
          const ordIdStr = normStr(ord.id);
          const ordDisplayIdStr = normStr(ord.order_id);
          const accOrderIdStr = normStr(targetVpnAcc?.order_id);
          const reqOrderIdStr = normStr(explicitRequestOrderId);

          if (accOrderIdStr && ordIdStr !== accOrderIdStr && ordDisplayIdStr !== accOrderIdStr) {
            return { verified: false, hardConflict: true, reason: 'vpn_account_order_linkage_mismatch' };
          }
          if (!accOrderIdStr && reqOrderIdStr && ordIdStr !== reqOrderIdStr && ordDisplayIdStr !== reqOrderIdStr) {
            return { verified: false, hardConflict: true, reason: 'request_order_linkage_mismatch' };
          }

          const ordUuid = normStr(ord.client_uuid).toLowerCase();
          if (ordUuid && ordUuid !== normTargetUuid) {
            return { verified: false, hardConflict: true, reason: 'client_uuid_mismatch' };
          }
          if (!ordUuid && linkSource === 'client_uuid') {
            return { verified: false, hardConflict: false, reason: 'unlinked_missing_client_uuid' };
          }
          if (!ordUuid && linkSource === 'request_order_id' && !accOrderIdStr && !targetVpnAcc) {
            return { verified: false, hardConflict: false, reason: 'unlinked_missing_account_and_uuid' };
          }

          const ordUid = normStr(ord.customer_id || ord.user_id || ord.userId);
          const ordEmail = normEmail(ord.email || ord.user_email || ord.customer_email);

          if (reqUid && ordUid && reqUid !== ordUid) {
            return { verified: false, hardConflict: true, reason: 'request_user_id_mismatch' };
          }
          if (accUid && ordUid && accUid !== ordUid) {
            return { verified: false, hardConflict: true, reason: 'account_user_id_mismatch' };
          }

          const uidMatched = Boolean(ordUid && ((reqUid && ordUid === reqUid) || (accUid && ordUid === accUid)));
          if (!uidMatched) {
            if (reqEmail && ordEmail && reqEmail !== ordEmail) {
              return { verified: false, hardConflict: true, reason: 'request_email_mismatch' };
            }
            if (accEmail && ordEmail && accEmail !== ordEmail) {
              return { verified: false, hardConflict: true, reason: 'account_email_mismatch' };
            }
          }
          const emailMatched = Boolean(
            ordEmail && ((reqEmail && ordEmail === reqEmail) || (accEmail && ordEmail === accEmail))
          );
          if (!(ordUid || ordEmail) || (!uidMatched && !emailMatched)) {
            return { verified: false, hardConflict: false, reason: 'unverified_owner' };
          }

          const isTrialOrd = Boolean(ord.is_trial || ordDisplayIdStr.toUpperCase().startsWith('TRIAL-'));
          if (isTrialOrd) {
            return { verified: false, hardConflict: false, reason: 'trial_order_not_eligible' };
          }
          if (ord.reject_reason) {
            return { verified: false, hardConflict: false, reason: 'rejected_order_not_eligible' };
          }

          const ordStatus = normStr(ord.status).toLowerCase();
          const ordPayStatus = normStr(ord.payment_status).toLowerCase();
          const ordProvStatus = normStr(ord.provisioning_status).toLowerCase();
          const isEligible =
            (ordStatus === 'completed' || ordStatus === 'active' || ordStatus === 'approved') &&
            (ordPayStatus === 'paid' || ordPayStatus === 'approved' || ordPayStatus === 'verified') &&
            ordProvStatus !== 'provisional' &&
            ordProvStatus !== 'revoked' &&
            ordProvStatus !== 'revoke_failed' &&
            ordProvStatus !== 'rejected' &&
            ordProvStatus !== 'failed' &&
            ordProvStatus !== 'cancelled' &&
            ordProvStatus !== 'canceled' &&
            ordProvStatus !== 'deleted';

          if (!isEligible) {
            return {
              verified: false,
              hardConflict: false,
              reason: `ineligible_order_state:${ordStatus}/${ordPayStatus}/${ordProvStatus}`,
            };
          }

          return { verified: true, hardConflict: false, reason: 'verified' };
        };

        const fetchOrderByLinkedId = async (linkedOrderId: string): Promise<any | null> => {
          const cleanLinkedId = normStr(linkedOrderId);
          if (!cleanLinkedId) return null;
          const { data: byId, error: byIdErr } = await dbClient
            .from('orders')
            .select('*')
            .eq('id', cleanLinkedId)
            .maybeSingle();
          if (byIdErr) {
            const lookupErr: any = new Error(`Parent order lookup failed: ${byIdErr.message || byIdErr}`);
            lookupErr.statusCode = 500;
            lookupErr.beforeExternalWrite = true;
            lookupErr.xuiUncertain = false;
            throw lookupErr;
          }
          if (byId) return byId;

          const { data: byOrderId, error: byOrderIdErr } = await dbClient
            .from('orders')
            .select('*')
            .eq('order_id', cleanLinkedId)
            .maybeSingle();
          if (byOrderIdErr) {
            const lookupErr: any = new Error(`Parent order lookup failed: ${byOrderIdErr.message || byOrderIdErr}`);
            lookupErr.statusCode = 500;
            lookupErr.beforeExternalWrite = true;
            lookupErr.xuiUncertain = false;
            throw lookupErr;
          }
          return byOrderId || null;
        };

        if (targetVpnAcc?.order_id) {
          const linkedOrd = await fetchOrderByLinkedId(String(targetVpnAcc.order_id));
          if (linkedOrd) {
            const check = evaluateParentOrderCandidate(linkedOrd, 'vpn_account_order_id');
            if (check.hardConflict) {
              const conflictErr: any = new Error(
                `Linked parent order verification failed (${check.reason}). Held without modifying 3X-UI.`
              );
              conflictErr.statusCode = 409;
              conflictErr.code = 'PARENT_ORDER_VERIFICATION_FAILED';
              conflictErr.beforeExternalWrite = true;
              conflictErr.xuiUncertain = false;
              throw conflictErr;
            }
            targetParentOrder = linkedOrd;
            if (check.verified) {
              verifiedParentOrder = linkedOrd;
            }
          }
        } else if (explicitRequestOrderId) {
          const linkedOrd = await fetchOrderByLinkedId(String(explicitRequestOrderId));
          if (linkedOrd) {
            const check = evaluateParentOrderCandidate(linkedOrd, 'request_order_id');
            if (check.hardConflict) {
              const conflictErr: any = new Error(
                `Linked parent order verification failed (${check.reason}). Held without modifying 3X-UI.`
              );
              conflictErr.statusCode = 409;
              conflictErr.code = 'PARENT_ORDER_VERIFICATION_FAILED';
              conflictErr.beforeExternalWrite = true;
              conflictErr.xuiUncertain = false;
              throw conflictErr;
            }
            targetParentOrder = linkedOrd;
            if (check.verified) {
              verifiedParentOrder = linkedOrd;
            }
          }
        } else {
          const { data: uuidOrders, error: uuidOrdersErr } = await dbClient
            .from('orders')
            .select('*')
            .eq('client_uuid', targetUuid)
            .order('created_at', { ascending: false });
          if (uuidOrdersErr) {
            const lookupErr: any = new Error(`Parent order lookup failed: ${uuidOrdersErr.message || uuidOrdersErr}`);
            lookupErr.statusCode = 500;
            lookupErr.beforeExternalWrite = true;
            lookupErr.xuiUncertain = false;
            throw lookupErr;
          }
          const rows = Array.isArray(uuidOrders) ? uuidOrders : uuidOrders ? [uuidOrders] : [];
          const verifiedMatches = rows.filter((o: any) => evaluateParentOrderCandidate(o, 'client_uuid').verified);
          if (verifiedMatches.length === 1) {
            verifiedParentOrder = verifiedMatches[0];
            targetParentOrder = verifiedMatches[0];
          } else if (verifiedMatches.length > 1) {
            // Multiple eligible orders share client_uuid without authoritative order_id linkage;
            // use the latest eligible order for quota resolution if needed, but do NOT blindly update all orders.
            targetParentOrder = verifiedMatches[0];
          }
        }

        let livePlanQuotas: { sim50Gb: number; sim100Gb: number; sim200Gb: number } = {
          sim50Gb: 50,
          sim100Gb: 100,
          sim200Gb: 200,
        };
        try {
          const livePricing = await getLivePlanPricing(false);
          livePlanQuotas = {
            sim50Gb: livePricing.sim50Gb,
            sim100Gb: livePricing.sim100Gb,
            sim200Gb: livePricing.sim200Gb,
          };
        } catch {
          // Non-blocking fallback to default quotas
        }

        const resolvedManualQuota = xuiService.resolveAuthoritativeRenewalQuota({
          renewRequest: data,
          extraNotes: parsedNotes,
          durationMonths,
          vpnAccount: targetVpnAcc,
          vpnConfig: targetVpnConfig,
          parentOrder: targetParentOrder,
          tierQuotas: livePlanQuotas,
          allowedFiniteMonthlyGbs: [50, 100, 200, livePlanQuotas.sim50Gb, livePlanQuotas.sim100Gb, livePlanQuotas.sim200Gb],
        });

        if (!resolvedManualQuota.resolved || !resolvedManualQuota.quotaMode) {
          const quotaErr: any = new Error(
            resolvedManualQuota.reason ||
              'Renewal quota tier (100GB vs Unlimited) could not be conclusively verified. Held for manual reconciliation without modifying 3X-UI.'
          );
          quotaErr.statusCode = 409;
          quotaErr.code = resolvedManualQuota.blockedReason || 'UNVERIFIED_RENEWAL_QUOTA_METADATA';
          quotaErr.beforeExternalWrite = true;
          quotaErr.xuiUncertain = false;
          throw quotaErr;
        }

        // Narrowly scoped fencing callbacks verifying BOTH renew:<id> AND client:<uuid> locks
        // immediately before every external 3X-UI mutation attempt (and after post-write read-back).
        const verifyRenewalAndClientLocksBeforeExternalMutation = async (): Promise<void> => {
          await assertClientLockStillHeld();
          await assertRenewLockStillHeld('before_external_write');
        };
        const verifyRenewalAndClientLocksAfterExternalMutation = async (): Promise<void> => {
          try {
            await assertClientLockStillHeld();
          } catch {
            const reconErr: any = new Error(
              `Lost durable client lock 'client:${targetUuid}' after 3X-UI renewal update; manual reconciliation required.`
            );
            reconErr.statusCode = 409;
            reconErr.code = 'RECONCILIATION_REQUIRED';
            reconErr.beforeExternalWrite = false;
            reconErr.xuiUncertain = true;
            reconErr.markLockUncertain = true;
            throw reconErr;
          }
          await assertRenewLockStillHeld('before_db_finalization');
        };

        if (isReconcileMode) {
          // Read-only reconciliation: verify BOTH locks, NEVER call 3X-UI POST endpoints,
          // and verify live 3X-UI client state matches the expected renewal outcome.
          await verifyRenewalAndClientLocksBeforeExternalMutation();
          const getInboundsCall = options?.getInboundsFn || xuiService.getInbounds;
          const liveInbounds: any[] = await getInboundsCall(true);
          const matchedEntries: Array<{ inbound: any; client: any }> = [];
          for (const ib of Array.isArray(liveInbounds) ? liveInbounds : []) {
            let sObj: any = {};
            try {
              const rawS = ib?.settings;
              sObj = typeof rawS === 'string' ? JSON.parse(rawS) : rawS || {};
            } catch {
              continue;
            }
            for (const c of Array.isArray(sObj?.clients) ? sObj.clients : []) {
              if (c?.id && normLower(c.id) === normTargetUuid) {
                matchedEntries.push({ inbound: ib, client: c });
              }
            }
          }

          if (matchedEntries.length === 0) {
            const missErr: any = new Error(
              `Live 3X-UI client '${targetUuid}' was not found during manual renewal reconciliation.`
            );
            missErr.statusCode = 409;
            missErr.code = 'RECONCILIATION_REQUIRED';
            missErr.xuiUncertain = true;
            missErr.markLockUncertain = true;
            throw missErr;
          }
          if (matchedEntries.length > 1) {
            const dupErr: any = new Error(
              `Multiple live 3X-UI inbounds (${matchedEntries.length}) contain client '${targetUuid}'.`
            );
            dupErr.statusCode = 409;
            dupErr.code = 'RECONCILIATION_REQUIRED';
            dupErr.xuiUncertain = true;
            dupErr.markLockUncertain = true;
            throw dupErr;
          }

          const { inbound: liveInbound, client: liveClient } = matchedEntries[0];
          if (liveInbound?.enable !== true || liveClient?.enable !== true) {
            const disErr: any = new Error(
              `Live 3X-UI client '${targetUuid}' is not enabled (inboundEnable=${String(liveInbound?.enable)}, clientEnable=${String(liveClient?.enable)}); refusing reconciliation.`
            );
            disErr.statusCode = 409;
            disErr.code = 'RECONCILIATION_REQUIRED';
            disErr.xuiUncertain = true;
            disErr.markLockUncertain = true;
            throw disErr;
          }

          const liveExpiryMs = xuiService.normalizeAuthoritativeExpiryMs(liveClient.expiryTime, {
            allowZero: false,
            context: 'reconcileUncertainManualRenewal live panel expiryTime',
          });
          const liveTotalParsed = xuiService.parseVerifiedLiveTotalBytes(liveClient.totalGB);
          if (!liveTotalParsed.valid) {
            const qErr: any = new Error(
              `Live 3X-UI client '${targetUuid}' has invalid totalGB (${String(liveClient.totalGB)}); refusing reconciliation.`
            );
            qErr.statusCode = 409;
            qErr.code = 'RECONCILIATION_REQUIRED';
            qErr.xuiUncertain = true;
            qErr.markLockUncertain = true;
            throw qErr;
          }

          const recordedExpiryCandidate =
            parsedNotesObj?.applied_new_expiry_ms ??
            parsedNotesObj?.applied_new_expiry ??
            priorLockMeta?.newExpiryMs ??
            priorLockMeta?.newExpiryIso ??
            null;
          const recordedNewExpiryMs =
            recordedExpiryCandidate !== null && String(recordedExpiryCandidate).trim() !== ''
              ? parseOptionalRenewalExpiryMs(recordedExpiryCandidate, 'recorded uncertain newExpiry')
              : null;
          const recordedTotalBytesRaw =
            parsedNotesObj?.applied_total_bytes ?? priorLockMeta?.newTotalBytes ?? null;
          const recordedNewTotalBytes =
            recordedTotalBytesRaw !== null && recordedTotalBytesRaw !== undefined && recordedTotalBytesRaw !== ''
              ? Number(recordedTotalBytesRaw)
              : null;

          let matchesExpectedState = false;
          if (recordedNewExpiryMs !== null) {
            const expiryMatches = Math.abs(liveExpiryMs - recordedNewExpiryMs) <= 1000;
            const totalMatches =
              recordedNewTotalBytes === null || !Number.isFinite(recordedNewTotalBytes)
                ? true
                : liveTotalParsed.totalBytes === recordedNewTotalBytes;
            matchesExpectedState = expiryMatches && totalMatches && liveExpiryMs > referenceNowMs;
          } else {
            // Crash / failed uncertain-persistence recovery (without recorded applied_new_expiry_ms):
            // Verify live expiry matches the expected calendar-month extension from pre-renewal anchor or
            // request/lock creation window, and live quota matches resolved quota tier.
            const anchorCandidates: number[] = [];
            if (oldExpiryMs !== null) anchorCandidates.push(oldExpiryMs);
            if (targetVpnAcc?.expiry_time !== undefined && targetVpnAcc?.expiry_time !== null && String(targetVpnAcc.expiry_time).trim() !== '') {
              try {
                anchorCandidates.push(
                  xuiService.normalizeAuthoritativeExpiryMs(targetVpnAcc.expiry_time, {
                    allowZero: true,
                    context: 'reconcile anchor vpn_accounts.expiry_time',
                  })
                );
              } catch { /* ignore */ }
            }
            const preAnchorMs = anchorCandidates.length > 0 ? Math.max(...anchorCandidates) : 0;
            let expiryMatches = false;
            if (preAnchorMs > referenceNowMs) {
              const expectedFromPreAnchor = xuiService.addCalendarMonths(preAnchorMs, durationMonths);
              expiryMatches = Math.abs(liveExpiryMs - expectedFromPreAnchor) <= 1000;
            } else {
              const reqCreatedMs = data.created_at ? Date.parse(String(data.created_at)) : NaN;
              const minBase = Number.isFinite(reqCreatedMs) && reqCreatedMs > 0
                ? Math.min(reqCreatedMs, referenceNowMs)
                : referenceNowMs - 24 * 60 * 60 * 1000;
              const minExpected = xuiService.addCalendarMonths(minBase, durationMonths);
              const maxExpected = xuiService.addCalendarMonths(referenceNowMs + 60_000, durationMonths);
              expiryMatches =
                liveExpiryMs > preAnchorMs &&
                liveExpiryMs > referenceNowMs &&
                liveExpiryMs >= minExpected - 1000 &&
                liveExpiryMs <= maxExpected + 1000;
            }

            let quotaMatches = false;
            if (resolvedManualQuota.quotaMode === 'unlimited') {
              quotaMatches = liveTotalParsed.totalBytes === 0;
            } else {
              const addedBytes = Math.max(0, Math.trunc(Number(resolvedManualQuota.addedQuotaBytes) || 0));
              const prevDbTotalBytes = Number(targetVpnAcc?.total_bytes ?? 0);
              const minExpectedTotal =
                Number.isFinite(prevDbTotalBytes) && prevDbTotalBytes > 0 && preAnchorMs > referenceNowMs
                  ? prevDbTotalBytes + addedBytes
                  : addedBytes;
              quotaMatches = addedBytes > 0 && liveTotalParsed.totalBytes >= minExpectedTotal;
            }
            matchesExpectedState = expiryMatches && quotaMatches;
          }

          if (!matchesExpectedState) {
            const mismatchErr: any = new Error(
              `Live 3X-UI client '${targetUuid}' (expiryTime=${liveExpiryMs}, totalGB=${liveTotalParsed.totalBytes}) does not reflect completed renewal for request '${cleanRequestId}'; refusing blind DB reconciliation.`
            );
            mismatchErr.statusCode = 409;
            mismatchErr.code = 'RECONCILIATION_REQUIRED';
            mismatchErr.xuiUncertain = true;
            mismatchErr.markLockUncertain = true;
            throw mismatchErr;
          }

          await verifyRenewalAndClientLocksAfterExternalMutation();
          const reconciledOldIso =
            parsedNotesObj?.applied_old_expiry ||
            oldExpiryIso ||
            new Date(liveExpiryMs).toISOString();

          return {
            oldExpiryIso: reconciledOldIso,
            new_expiryMs: liveExpiryMs,
            new_expiryIso: new Date(liveExpiryMs).toISOString(),
            newTotalBytes: liveTotalParsed.totalBytes,
            inboundId: Number(liveInbound.id),
            verifiedEnable: true,
            targetVpnConfigId: targetVpnConfig?.id || null,
            verifiedParentOrderId: verifiedParentOrder?.id || null,
            alreadyUpdatedAccountSynced:
              Number(targetVpnAcc?.expiry_time) === liveExpiryMs &&
              Number(targetVpnAcc?.total_bytes) === liveTotalParsed.totalBytes &&
              String(targetVpnAcc?.status || '').toLowerCase() === 'active',
          };
        }

        const { new_expiryMs, newTotalBytes, verifiedEnable, inboundId } =
          await updateClientExpiryCall(targetUuid, durationMonths, planName, oldExpiryMs, {
            dbClient,
            getInboundsFn: options?.getInboundsFn,
            requestApiFn: options?.requestApiFn,
            nowMs: options?.nowMs,
            requireDurableLock: true,
            allowUncertainRecovery: false,
            beforeExternalMutation: verifyRenewalAndClientLocksBeforeExternalMutation,
            afterExternalMutationCheck: verifyRenewalAndClientLocksAfterExternalMutation,
            signal: options?.signal,
            verifiedQuota: {
              quotaMode: resolvedManualQuota.quotaMode,
              addedQuotaBytes: resolvedManualQuota.addedQuotaBytes ?? 0,
              canonicalPlanId: resolvedManualQuota.canonicalPlanId,
            },
          });

        const normalizedNewExpiryMs = xuiService.normalizeAuthoritativeExpiryMs(new_expiryMs, {
          allowZero: false,
          context: 'executeRenewalApproval new_expiryMs',
        });
        if (!verifiedEnable || normalizedNewExpiryMs <= referenceNowMs) {
          throw new Error(
            `3X-UI client reactivation verification failed for UUID ${targetUuid}: client remains disabled or expiry was not extended in the future.`
          );
        }

        return {
          oldExpiryIso: oldExpiryIso || new Date(normalizedNewExpiryMs).toISOString(),
          new_expiryMs: normalizedNewExpiryMs,
          new_expiryIso: new Date(normalizedNewExpiryMs).toISOString(),
          newTotalBytes,
          inboundId,
          verifiedEnable,
          targetVpnConfigId: targetVpnConfig?.id || null,
          verifiedParentOrderId: verifiedParentOrder?.id || null,
          alreadyUpdatedAccountSynced: false,
        };
      }
    );

    // Post-write lock fencing: ensure this worker STILL owns renew:<id> before finalizing DB rows
    await assertRenewLockStillHeld('before_db_finalization');

    const {
      oldExpiryIso,
      new_expiryMs,
      new_expiryIso,
      newTotalBytes,
      verifiedEnable,
      targetVpnConfigId,
      verifiedParentOrderId,
    } = manualUpdateResult;
    const nowIso = new Date().toISOString();
    finalLockClientUuid = targetUuid;

    const updatedNotesObj =
      parsedNotes && typeof parsedNotes === 'object'
        ? {
            ...parsedNotes,
            old_expiry: oldExpiryIso,
            new_expiry: new_expiryIso,
            approved_at: nowIso,
          }
        : undefined;

    const dataLimitStr =
      newTotalBytes > 0 ? `${newTotalBytes / (1024 * 1024 * 1024)}GB` : 'Unlimited';

    const finalNotesObj =
      updatedNotesObj
        ? {
            ...updatedNotesObj,
            ...(isReconcileMode ? { reconciled_from_uncertain: true, reconciled_at: nowIso } : {}),
          }
        : isReconcileMode
          ? {
              old_expiry: oldExpiryIso,
              new_expiry: new_expiryIso,
              approved_at: nowIso,
              reconciled_from_uncertain: true,
              reconciled_at: nowIso,
            }
          : undefined;

    let updatedRow: any = null;
    let dbStage = 'vpn_accounts';
    const dbSyncedStages: string[] = [];

    try {
      const accUpdatePayload: Record<string, any> = {
        expiry_date: new_expiryIso,
        expiry_time: new_expiryMs,
        total_bytes: newTotalBytes,
        data_limit: dataLimitStr,
        status: 'active',
        ...(verifiedEnable === true ? { enable: true } : {}),
        updated_at: nowIso,
      };

      const { data: accRows, error: vErr } = await dbClient
        .from('vpn_accounts')
        .update(accUpdatePayload)
        .eq('id', verifiedAccountId)
        .select('id');
      if (vErr) {
        throw new Error(`vpn_accounts update failed for id=${verifiedAccountId}: ${vErr.message || JSON.stringify(vErr)}`);
      }
      const affectedAcc = xuiService.countAffectedDbRows(accRows);
      if (affectedAcc !== 1) {
        throw new Error(`vpn_accounts update affected ${affectedAcc} row(s) for id=${verifiedAccountId}; expected 1.`);
      }
      dbSyncedStages.push('vpn_accounts');

      if (targetVpnConfigId) {
        dbStage = 'vpn_configs';
        const { data: cfgRows, error: cfgErr } = await dbClient
          .from('vpn_configs')
          .update({
            expiry_date: new_expiryIso,
            data_limit: dataLimitStr,
            enabled: verifiedEnable === true,
            status: 'active',
          })
          .eq('id', targetVpnConfigId)
          .select('id');
        if (cfgErr) {
          throw new Error(`vpn_configs update failed for id=${targetVpnConfigId}: ${cfgErr.message || JSON.stringify(cfgErr)}`);
        }
        const affectedCfg = xuiService.countAffectedDbRows(cfgRows);
        if (affectedCfg !== 1) {
          throw new Error(`vpn_configs update affected ${affectedCfg} row(s) for id=${targetVpnConfigId}; expected 1.`);
        }
        dbSyncedStages.push('vpn_configs');
      }

      if (verifiedParentOrderId) {
        dbStage = 'orders';
        const { data: ordRows, error: ordErr } = await dbClient
          .from('orders')
          .update({
            expiry_date: new_expiryIso,
            updated_at: nowIso,
          })
          .eq('id', verifiedParentOrderId)
          .select('id');
        if (ordErr) {
          throw new Error(`orders update failed for id=${verifiedParentOrderId}: ${ordErr.message || JSON.stringify(ordErr)}`);
        }
        const affectedOrd = xuiService.countAffectedDbRows(ordRows);
        if (affectedOrd !== 1) {
          throw new Error(`orders update affected ${affectedOrd} row(s) for id=${verifiedParentOrderId}; expected 1.`);
        }
        dbSyncedStages.push('orders');
      }

      dbStage = 'renew_requests';
      const updatePayload: Record<string, any> = {
        status: 'approved',
        provisioning_status: 'completed',
        updated_at: nowIso,
        ...(finalNotesObj ? { notes: JSON.stringify(finalNotesObj) } : {}),
      };

      let { data: reqUpdatedRow, error: updateErr } = await dbClient
        .from('renew_requests')
        .update(updatePayload)
        .eq('id', cleanRequestId)
        .eq('status', 'pending')
        .select()
        .maybeSingle();

      if (updateErr && String(updateErr.message || '').includes('provisioning_status')) {
        const { provisioning_status: _omitted, ...fallbackPayload } = updatePayload;
        const retry = await dbClient
          .from('renew_requests')
          .update(fallbackPayload)
          .eq('id', cleanRequestId)
          .eq('status', 'pending')
          .select()
          .maybeSingle();
        reqUpdatedRow = retry.data;
        updateErr = retry.error;
      }

      if (updateErr) {
        throw new Error(`renew_requests update failed: ${updateErr.message || JSON.stringify(updateErr)}`);
      }
      if (!reqUpdatedRow) {
        throw new Error(`renew_requests update affected 0 rows for id=${cleanRequestId} (status=pending); expected 1.`);
      }
      dbSyncedStages.push('renew_requests');
      updatedRow = reqUpdatedRow;
    } catch (postXuiDbErr: any) {
      const errDetail = postXuiDbErr?.message || String(postXuiDbErr);
      const failNowIso = new Date().toISOString();
      console.error(
        `[RenewController] CRITICAL: DB finalization failed at stage '${dbStage}' AFTER 3X-UI renewal succeeded for request ${cleanRequestId} (UUID ${targetUuid}):`,
        errDetail
      );

      const baseNotes = parsedNotes && typeof parsedNotes === 'object' ? { ...parsedNotes } : {};
      const reconciliationNotes = {
        ...baseNotes,
        reconciliation_required: true,
        xui_mutation_applied: true,
        reconciliation_stage: dbStage,
        db_synced_stages: dbSyncedStages,
        reconciled_client_uuid: targetUuid,
        verified_vpn_account_id: verifiedAccountId,
        verified_parent_order_id: verifiedParentOrderId || null,
        applied_old_expiry: oldExpiryIso,
        applied_new_expiry: new_expiryIso,
        applied_new_expiry_ms: new_expiryMs,
        applied_total_bytes: newTotalBytes,
        reconciliation_error: errDetail,
        reconciliation_failed_at: failNowIso,
      };

      let uncertainReqPersisted = false;
      let uncertainReqPersistError: string | null = null;
      let observedCurrentReqStatus: string | null = null;

      try {
        const uncertainReqPayload: Record<string, any> = {
          status: 'pending',
          provisioning_status: 'uncertain',
          notes: JSON.stringify(reconciliationNotes),
          updated_at: failNowIso,
        };
        let { data: uncRows, error: markErr } = await dbClient
          .from('renew_requests')
          .update(uncertainReqPayload)
          .eq('id', cleanRequestId)
          .eq('status', 'pending')
          .select('id, status');
        if (markErr && String(markErr.message || '').includes('provisioning_status')) {
          const { provisioning_status: _omitted, ...fallbackUncertain } = uncertainReqPayload;
          const fallbackRes = await dbClient
            .from('renew_requests')
            .update(fallbackUncertain)
            .eq('id', cleanRequestId)
            .eq('status', 'pending')
            .select('id, status');
          uncRows = fallbackRes.data;
          markErr = fallbackRes.error;
        }
        if (markErr) {
          uncertainReqPersistError = markErr.message || JSON.stringify(markErr);
          console.error(
            `[RenewController] Failed to persist uncertain state on renew_requests ${cleanRequestId}:`,
            uncertainReqPersistError
          );
        } else if (xuiService.countAffectedDbRows(uncRows) !== 1) {
          uncertainReqPersistError = `renew_requests uncertain update affected ${xuiService.countAffectedDbRows(uncRows)} row(s) for id=${cleanRequestId} (status=pending)`;
          try {
            const { data: latestReq } = await dbClient
              .from('renew_requests')
              .select('id, status')
              .eq('id', cleanRequestId)
              .maybeSingle();
            if (latestReq?.status) {
              observedCurrentReqStatus = String(latestReq.status);
            }
          } catch { /* ignore diagnostic read failure */ }
          console.error(
            `[RenewController] ${uncertainReqPersistError}${observedCurrentReqStatus ? ` (current status=${observedCurrentReqStatus})` : ''}`
          );
        } else {
          uncertainReqPersisted = true;
        }
      } catch (markUncertainErr: any) {
        uncertainReqPersistError = markUncertainErr?.message || String(markUncertainErr);
        console.warn('[RenewController] Exception persisting uncertain reconciliation notes on renew_requests:', uncertainReqPersistError);
      }

      finalLockClientUuid = targetUuid;
      finalLockMetadata = {
        reconciliation_required: true,
        xui_mutation_applied: true,
        stage: dbStage,
        dbSyncedStages,
        clientUuid: targetUuid,
        verifiedAccountId,
        verifiedParentOrderId: verifiedParentOrderId || null,
        newExpiryMs: new_expiryMs,
        newExpiryIso: new_expiryIso,
        newTotalBytes,
        uncertainReqPersisted,
        ...(uncertainReqPersistError ? { uncertainReqPersistError } : {}),
        ...(observedCurrentReqStatus ? { observedCurrentReqStatus } : {}),
      };

      const dbErr: any = new Error(
        `3X-UI renewal succeeded but finalizing ${dbStage} failed (${errDetail}); manual reconciliation required.`
      );
      dbErr.statusCode = 409;
      dbErr.code = 'RECONCILIATION_REQUIRED';
      dbErr.beforeExternalWrite = false;
      dbErr.xuiUncertain = true;
      dbErr.markLockUncertain = true;
      dbErr.uncertainReqPersisted = uncertainReqPersisted;
      dbErr.uncertainReqPersistError = uncertainReqPersistError;
      dbErr.reconciliationEvidence = finalLockMetadata;
      throw dbErr;
    }

    if (!options?.skipSideEffects) {
      try {
        await createCustomerNotification({
          userId: data.user_id || data.userId || null,
          userEmail: email,
          title: 'VPN Renewed & Reactivated',
          message: `Your VPN renewal request for "${data.plan_name || data.planName || 'Plan'}" was approved and your VPN connection has been reactivated. Expiry extended to ${new Date(new_expiryMs).toLocaleDateString()}.`,
          type: 'vpn_renewed',
        });
      } catch (nErr: any) {
        console.error('[RenewController] CRITICAL: Customer notification creation error:', nErr.message || nErr);
      }

      sendRenewApprovedNotification({
        email,
        userEmail: email,
        planName: data.planName || data.plan_name || data.plan || 'FIREVPN Package',
        durationMonths,
        new_expiry: new_expiryIso,
        approved_at: new Date(nowIso),
      }).catch((telegramErr) => {
        console.error('[RenewController] Telegram approved notification error:', telegramErr?.message || telegramErr);
      });

      syncRenewTelegramInlineMessage(cleanRequestId, 'APPROVED', {
        adminLabel: options?.adminLabel || 'Admin Panel',
        uuid: targetUuid,
        newExpiry: new_expiryIso,
      }).catch(() => {});

      if (email) {
        sendRenewalApprovedEmail({
          userEmail: email,
          customerName: data.user_name || parsedNotes?.user_name || undefined,
          renewalId: cleanRequestId,
          packageName: data.planName || data.plan_name || data.plan || 'FIREVPN Package',
          expiryDate: new_expiryIso,
          vlessUrl: targetVpnAcc?.vless_url || '',
          userId: data.user_id || data.userId,
        }).catch((e) => console.warn('[RenewController] Renewal approved email warning:', e));
      }

      xuiService.triggerBackgroundSyncIfNeeded('VPN Renewed', true);
    }

    finalLockClientUuid = targetUuid;
    finalLockStatus = 'completed';
    if (isReconcileMode) {
      finalLockMetadata = {
        ...(finalLockMetadata || {}),
        reconciled_from_uncertain: true,
        reconciliation_required: false,
        clientUuid: targetUuid,
        verifiedAccountId,
        verifiedParentOrderId: verifiedParentOrderId || null,
        newExpiryMs: new_expiryMs,
        newExpiryIso: new_expiryIso,
        newTotalBytes,
      };
    }
    return {
      success: true,
      provisionalConfirmed: false,
      ...(isReconcileMode ? { reconciled: true } : {}),
      uuid: targetUuid,
      newExpiryIso: new_expiryIso,
      data: updatedRow,
    };
  } catch (err: any) {
    finalLockStatus = err?.markLockUncertain ? 'uncertain' : 'failed';
    finalLockError = err?.message || String(err);
    throw err;
  } finally {
    if (lockClaim.tableAvailable) {
      const lockFinalized = await xuiService.finalizeDurableProvisioningOperationLock({
        dbClient,
        operationKey: lockKey,
        lockOwnerId: lockClaim.lockOwnerId,
        status: finalLockStatus,
        clientUuid: finalLockClientUuid,
        errorMessage: finalLockError,
        metadata: finalLockMetadata ?? undefined,
      });
      if (!lockFinalized) {
        console.error(
          `[RenewController] CRITICAL: finalizeDurableProvisioningOperationLock returned false for '${lockKey}' (targetStatus=${finalLockStatus}).`
        );
      }
    }
  }
};

/**
 * Safely reconciles a manual renewal that succeeded on 3X-UI but failed during database finalization
 * (e.g., process restart, partial DB update, or failed uncertain-state persistence) WITHOUT applying
 * a duplicate 3X-UI extension or quota grant.
 */
export const reconcileUncertainManualRenewal = async (
  requestId: string,
  options?: Omit<ExecuteRenewalActionOptions, 'reconcileUncertain'>
) => {
  return executeRenewalApproval(requestId, {
    ...options,
    reconcileUncertain: true,
  });
};

export const approveRenewRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const { requestId } = req.params;

  try {
    if (!requestId) {
      res.status(400).json({ error: 'Request ID is required' });
      return;
    }

    const reconcileFlag = Boolean(
      req.body?.reconcile === true ||
      req.body?.reconcile === 'true' ||
      req.query?.reconcile === 'true'
    );

    const result = await executeRenewalApproval(requestId, {
      adminId: req.user?.uid || null,
      adminLabel: req.user?.email ? `Admin (${req.user.email})` : 'Admin Panel',
      dbClient: (req as any).dbClient || supabaseAdmin || supabase,
      signal: (req as any).timeoutSignal,
      reconcileUncertain: reconcileFlag,
    });

    if (res.headersSent) return;
    res.json({
      success: true,
      provisionalConfirmed: result.provisionalConfirmed,
      ...(result.reconciled ? { reconciled: true } : {}),
      message: result.provisionalConfirmed
        ? 'Provisional renewal payment confirmed and verified without duplicate extension.'
        : result.reconciled
          ? 'Uncertain manual renewal safely reconciled with live 3X-UI state and database finalized without duplicate extension.'
          : 'Renewal request approved, client subscription extended and VPN reactivated successfully.',
      data: result.data,
    });
  } catch (error: any) {
    const statusCode = Number(error?.statusCode) || 500;
    console.error(`[RenewController] Error approving renewal request ${requestId}:`, error?.message || error);
    if (res.headersSent) return;
    res.status(statusCode).json({
      success: false,
      error:
        error?.message ||
        'Failed to approve renewal and reactivate 3X-UI client. The request remains pending and can be retried safely.',
      ...(error?.code ? { code: error.code } : {}),
    });
  }
};

/**
 * Authoritative renewal rejection handler shared by Admin HTTP API and Telegram inline button callbacks.
 * Works regardless of whether AUTO_ACTIVATE_RENEWALS_ENABLED is true or false.
 * - If the renewal request was provisionally applied, rolls back 3X-UI expiry, quota, and enable state
 *   (preserving live traffic counters) and restores Supabase records from pre_renewal_db_snapshot
 *   while preserving valid paid VPN access.
 * - If the renewal request was a manual pending request, marks it rejected.
 */
export const executeRenewalRejection = async (
  requestId: string,
  reason = 'Rejected by Admin',
  options?: ExecuteRenewalActionOptions
): Promise<{
  success: boolean;
  provisionalRevoked: boolean;
  uuid?: string;
  data?: any;
}> => {
  const cleanRequestId = String(requestId || '').trim();
  if (!cleanRequestId) {
    throw new Error('Request ID is required');
  }

  const dbClient = options?.dbClient || supabaseAdmin || supabase;
  const lockKey = `renew:${cleanRequestId}`;
  const lockClaim = await xuiService.acquireDurableProvisioningOperationLock({
    dbClient,
    operationKey: lockKey,
    operationType: 'reject_renew',
    targetId: cleanRequestId,
    leaseSeconds: 120,
    requireDurableLock: true,
    allowUncertainRecovery: false,
    metadata: { action: 'reject_renew', reason, adminLabel: options?.adminLabel || 'Admin' },
  });

  if (!lockClaim.acquired) {
    throw xuiService.buildDurableLockFailureError(
      lockClaim,
      `Renewal request '${cleanRequestId}'`
    );
  }

  let finalLockStatus: 'completed' | 'failed' | 'uncertain' = 'failed';
  let finalLockError: string | null = null;

  try {
    const { data, error: fetchErr } = await dbClient
      .from('renew_requests')
      .select('*')
      .eq('id', cleanRequestId)
      .maybeSingle();

    if (fetchErr || !data) {
      const notFoundErr: any = new Error('Renewal request not found');
      notFoundErr.statusCode = 404;
      throw notFoundErr;
    }

    const currentStatus = String(data.status || '').toLowerCase();
    if (currentStatus !== 'pending') {
      const statusErr: any = new Error(
        `Cannot reject request with status '${data.status}'. Status must be 'pending'.`
      );
      statusErr.statusCode = 400;
      throw statusErr;
    }

    const email = data.user_email || data.userEmail || data.email;
    const nowIso = new Date().toISOString();

    const revokeRes = await xuiService.revokeProvisionalRenewal(cleanRequestId, reason, {
      dbClient,
      adminLabel: options?.adminLabel || (options?.adminId ? `Admin (${options.adminId})` : 'Admin Panel'),
      requestApiFn: options?.requestApiFn,
      getInboundsFn: options?.getInboundsFn,
      nowMs: options?.nowMs,
      heldRenewLockOwnerId: lockClaim.lockOwnerId,
      heldRenewLockTableAvailable: lockClaim.tableAvailable,
      signal: options?.signal,
    });

    let updatedRow: any = data;

    if (!revokeRes.handledAsProvisional) {
      xuiService.assertRequestNotTimedOutBeforeExternalMutation(
        options?.signal,
        `manual renewal rejection for request ${cleanRequestId}`
      );
      if (lockClaim.tableAvailable) {
        const renewLockStillOwned = await xuiService.renewDurableProvisioningOperationLock({
          dbClient,
          operationKey: lockKey,
          lockOwnerId: lockClaim.lockOwnerId,
        });
        if (!renewLockStillOwned) {
          const fenceErr: any = new Error(
            `Lost durable renewal lock '${lockKey}' before updating manual rejection in DB; aborting stale write.`
          );
          fenceErr.statusCode = 409;
          fenceErr.code = 'RENEW_LOCK_LOST';
          fenceErr.beforeExternalWrite = true;
          fenceErr.xuiUncertain = false;
          throw fenceErr;
        }
      }

      const { data: manualRejectedRow, error: updateErr } = await dbClient
        .from('renew_requests')
        .update({
          status: 'rejected',
          updated_at: nowIso,
        })
        .eq('id', cleanRequestId)
        .select()
        .maybeSingle();

      if (updateErr) {
        console.error('[RenewController] Error updating renew_requests on rejection:', updateErr);
        throw updateErr;
      }
      updatedRow = manualRejectedRow;
    } else {
      const { data: refreshedRow } = await dbClient
        .from('renew_requests')
        .select('*')
        .eq('id', cleanRequestId)
        .maybeSingle();
      if (refreshedRow) updatedRow = refreshedRow;
    }

    if (!options?.skipSideEffects) {
      try {
        await createCustomerNotification({
          userId: data.user_id || data.userId || null,
          userEmail: email,
          title: 'Payment Rejected',
          message: revokeRes.handledAsProvisional
            ? `Your VPN renewal payment for "${data.plan_name || data.planName || 'Plan'}" was rejected (${reason}) and the provisional renewal extension has been rolled back.`
            : `Your VPN renewal payment/request for "${data.plan_name || data.planName || 'Plan'}" was rejected: ${reason}`,
          type: 'payment_rejected',
        });
      } catch (nErr: any) {
        console.error('[RenewController] CRITICAL: Customer notification creation error on reject:', nErr.message || nErr);
      }

      syncRenewTelegramInlineMessage(cleanRequestId, 'REJECTED', {
        adminLabel: options?.adminLabel || 'Admin Panel',
        uuid: revokeRes.uuid,
        reason,
      }).catch(() => {});

      if (email) {
        sendRenewalRejectedEmail({
          userEmail: email,
          customerName: data.user_name || undefined,
          renewalId: cleanRequestId,
          packageName: data.plan_name || data.planName || 'VPN Plan',
          reason,
          userId: data.user_id || data.userId,
        }).catch((e) => console.warn('[RenewController] Renewal rejected email warning:', e));
      }
    }

    finalLockStatus = 'completed';
    return {
      success: true,
      provisionalRevoked: revokeRes.handledAsProvisional,
      uuid: revokeRes.uuid,
      data: updatedRow,
    };
  } catch (err: any) {
    finalLockStatus = err?.markLockUncertain ? 'uncertain' : 'failed';
    finalLockError = err?.message || String(err);
    throw err;
  } finally {
    if (lockClaim.tableAvailable) {
      await xuiService.finalizeDurableProvisioningOperationLock({
        dbClient,
        operationKey: lockKey,
        lockOwnerId: lockClaim.lockOwnerId,
        status: finalLockStatus,
        errorMessage: finalLockError,
      });
    }
  }
};

export const rejectRenewRequest = async (req: AuthRequest, res: Response): Promise<void> => {
  const { requestId } = req.params;
  const reason =
    req.body?.reason || req.body?.reject_reason || req.body?.rejection_reason || 'Rejected by Admin';

  try {
    if (!requestId) {
      res.status(400).json({ error: 'Request ID is required' });
      return;
    }

    const result = await executeRenewalRejection(requestId, reason, {
      adminId: req.user?.uid || null,
      adminLabel: req.user?.email ? `Admin (${req.user.email})` : 'Admin Panel',
      dbClient: (req as any).dbClient || supabaseAdmin || supabase,
      signal: (req as any).timeoutSignal,
    });

    if (res.headersSent) return;
    res.json({
      success: true,
      provisionalRevoked: result.provisionalRevoked,
      message: result.provisionalRevoked
        ? 'Renewal request rejected and provisional VPN extension rolled back safely.'
        : 'Renewal request rejected successfully.',
      data: result.data,
    });
  } catch (error: any) {
    const statusCode = Number(error?.statusCode) || 500;
    console.error(`[RenewController] Error rejecting renewal request ${requestId}:`, error?.message || error);
    if (res.headersSent) return;
    res.status(statusCode).json({
      success: false,
      error: error?.message || 'Failed to reject renewal request',
      ...(error?.code ? { code: error.code } : {}),
    });
  }
};

/**
 * Authoritative server-side order creation endpoint.
 * Computes verified pricing/discounts/special offers on the server, forces `status='pending'`
 * and `payment_status='Pending Verification'`, persists the order via supabaseAdmin,
 * and dispatches customer & Telegram admin notifications.
 */
export const createOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const authEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!uid || !authEmail) {
      res.status(401).json({ success: false, error: 'Unauthorized: Authentication required.' });
      return;
    }

    const data = req.body || {};
    const serverName = String(data.server || 'Singapore').trim();
    if (serverName.toLowerCase().includes('united states') || serverName.toLowerCase() === 'us') {
      res.status(400).json({
        success: false,
        error: 'Currently Unavailable – This server is temporarily unavailable. Please select another server.'
      });
      return;
    }

    const isManualBilling = data.source === 'billing_page';
    if (
      hasUntrustedOrExplicitTrialIndicators({
        body: data,
        extra: typeof data.metadata === 'object' && data.metadata ? data.metadata : null,
      }) ||
      String(data.plan || data.packageName || '').trim().toLowerCase() === 'free trial'
    ) {
      res.status(400).json({
        success: false,
        code: 'INVALID_PAID_ORDER_TRIAL_METADATA',
        error: 'Free trial flags, payment methods, durations, or identifiers are not permitted on paid order creation.',
      });
      return;
    }

    const slipUrl = String(data.slipUrl || data.slip_url || '').trim();
    if (!slipUrl) {
      res.status(400).json({ success: false, error: 'Payment slip receipt is required.' });
      return;
    }

    const dbClient = supabaseAdmin || supabase;

    // Idempotency / duplicate-retry protection: if an identical pending order for this customer & slip was just created, return it instead of creating a duplicate
    const twoMinutesAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const { data: existingPendingOrder } = await dbClient
      .from('orders')
      .select('*')
      .eq('customer_id', uid)
      .eq('slip_url', slipUrl)
      .eq('status', 'pending')
      .gte('created_at', twoMinutesAgoIso)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (existingPendingOrder) {
      const dedupDebugCtx = evaluateAutoActivationDebugContext(uid, authEmail, data.source);
      logAutoActivationDebug('deduplication_early_return', {
        endpoint: 'createOrder',
        orderId: existingPendingOrder.order_id || null,
        ...dedupDebugCtx,
        deduplicationTriggered: true,
        enteredAutoActivationBlock: false,
        provisionalProvisioningInvoked: false,
        reason: 'DEDUPLICATION_EARLY_RETURN',
      });
      res.status(200).json({
        success: true,
        deduplicated: true,
        order: existingPendingOrder,
        orderDocId: existingPendingOrder.id,
        orderId: existingPendingOrder.order_id,
        message: 'Order already submitted and pending payment verification.'
      });
      return;
    }

    // Basic path traversal protection always applies without breaking legacy manual slip URL formats.
    if (slipUrl.includes('..') || slipUrl.includes('\0')) {
      res.status(400).json({
        success: false,
        error: 'Invalid payment slip path.',
      });
      return;
    }

    const autoActivateOrdersEnabled = isUserAuthorizedForAutoActivateNewOrders(uid, authEmail);
    const autoActivationDebugCtx = evaluateAutoActivationDebugContext(uid, authEmail, data.source);

    // When automatic activation is enabled, strictly validate storage slip ownership up front;
    // when AUTO_ACTIVATE_NEW_ORDERS_ENABLED=false, preserve 100% backward-compatible manual order submission.
    if (autoActivateOrdersEnabled && !isManualBilling) {
      const ownershipCheck = isPaymentSlipStoragePathOwnedByUser({
        slipUrl,
        uid,
        email: authEmail,
      });
      if (!ownershipCheck.valid) {
        logAutoActivationDebug('upfront_ownership_rejected', {
          endpoint: 'createOrder',
          ...autoActivationDebugCtx,
          deduplicationTriggered: false,
          enteredAutoActivationBlock: false,
          provisionalProvisioningInvoked: false,
          reason: `UPFRONT_OWNERSHIP_REJECTED:${ownershipCheck.reason || 'INVALID_SLIP_PATH'}`,
        });
        res.status(400).json({
          success: false,
          error:
            ownershipCheck.reason === 'OWNERSHIP_MISMATCH'
              ? 'Payment slip ownership mismatch. Please upload your own payment receipt.'
              : 'Invalid payment slip path. Please upload your payment receipt again.',
        });
        return;
      }
    }

    let verifiedPrice: {
      originalPrice: number;
      discountAmount: number;
      discountPercentage: number;
      finalPrice: number;
      appliedDiscount?: any | null;
      appliedOffer?: any | null;
      tierId?: string;
      tierKey?: string;
      packageType?: string;
      dataLimit?: string;
      quotaMode?: 'finite' | 'unlimited';
      monthlyQuotaGb?: number | null;
      durationMonths?: number;
      totalQuotaGb?: number | null;
      totalQuotaBytes?: number;
    };

    const rawOrderTierId = data.tierId || data.tier_id || data.planId || data.plan_id || undefined;
    const rawOrderMonthlyGb = data.monthlyQuotaGb ?? data.monthly_quota_gb;

    if (isManualBilling) {
      let manualMinor: number;
      try {
        manualMinor = parseExactMoneyMinorUnits(data.amount, 'amount', {
          minMinor: 100, // >= LKR 1.00
          maxMinor: 50_000_000, // <= LKR 500,000.00
        })!;
      } catch {
        res.status(400).json({ success: false, error: 'Please enter a valid payment amount.' });
        return;
      }
      const exactManualLkr = minorUnitsToLkr(manualMinor);
      verifiedPrice = {
        originalPrice: exactManualLkr,
        discountAmount: 0,
        discountPercentage: 0,
        finalPrice: exactManualLkr,
        appliedDiscount: null,
        appliedOffer: null,
      };
    } else if (data.offerId || data.offer_id) {
      const offerVerified = await verifySpecialOfferCheckoutPrice({
        offerId: String(data.offerId || data.offer_id),
        packageId: data.packageId,
        packageName: data.plan || data.packageName,
        category: data.category,
        packageType: data.packageType,
        type: data.type,
        dataLimit: data.dataLimit || data.data_limit,
        tierId: rawOrderTierId,
        planId: rawOrderTierId,
        monthlyQuotaGb: rawOrderMonthlyGb,
        duration: data.duration,
        durationMonths: data.durationMonths,
      });
      verifiedPrice = {
        originalPrice: offerVerified.originalPrice,
        discountAmount: offerVerified.discountAmount,
        discountPercentage: offerVerified.discountPercentage,
        finalPrice: offerVerified.finalPrice,
        appliedDiscount: null,
        appliedOffer: offerVerified.offer,
        tierId: offerVerified.tierId,
        tierKey: offerVerified.tierKey,
        packageType: offerVerified.packageType,
        dataLimit: offerVerified.dataLimit,
        quotaMode: offerVerified.quotaMode,
        monthlyQuotaGb: offerVerified.monthlyQuotaGb,
        durationMonths: offerVerified.durationMonths,
        totalQuotaGb: offerVerified.totalQuotaGb,
        totalQuotaBytes: offerVerified.totalQuotaBytes,
      };
    } else {
      verifiedPrice = await calculateVerifiedOrderPrice({
        packageId: data.packageId,
        packageName: data.plan || data.packageName,
        category: data.category,
        packageType: data.packageType,
        type: data.type,
        dataLimit: data.dataLimit || data.data_limit,
        tierId: rawOrderTierId,
        planId: rawOrderTierId,
        monthlyQuotaGb: rawOrderMonthlyGb,
        duration: data.duration,
        durationMonths: data.durationMonths,
      });
    }

    const verifiedAmount = verifiedPrice.finalPrice;
    const preGeneratedOrderDocId = crypto.randomUUID();
    const rawClientOrderId = String(data.clientOrderId || data.orderId || '').trim();
    let generatedOrderId = `ORD-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
    if (/^ORD-\d{6}-\d{3,4}$/.test(rawClientOrderId)) {
      const { data: existingOrderById } = await dbClient
        .from('orders')
        .select('id')
        .eq('order_id', rawClientOrderId)
        .maybeSingle();
      if (!existingOrderById) {
        generatedOrderId = rawClientOrderId;
      }
    }
    const packageName = String(data.plan || data.packageName || 'VPN Package').trim().slice(0, 180);

    const frozenQuotaFields: Record<string, any> =
      !isManualBilling && verifiedPrice.tierId
        ? {
            selected_plan_id: verifiedPrice.tierId,
            verified_plan_id: verifiedPrice.tierId,
            planId: verifiedPrice.tierId,
            tier_key: verifiedPrice.tierKey,
            packageType: verifiedPrice.packageType,
            type: verifiedPrice.dataLimit,
            data_limit: verifiedPrice.dataLimit,
            quota_mode: verifiedPrice.quotaMode,
            is_unlimited: verifiedPrice.quotaMode === 'unlimited',
            monthly_quota_gb: verifiedPrice.monthlyQuotaGb,
            duration_months: verifiedPrice.durationMonths,
            total_quota_gb: verifiedPrice.totalQuotaGb,
            total_quota_bytes: verifiedPrice.totalQuotaBytes,
            quota_verified_by_server: true,
          }
        : {
            manual_billing_only: true,
          };

    const sanitizedClientMetadata = stripUntrustedServerOrderFields(
      typeof data.metadata === 'object' && data.metadata ? data.metadata : {}
    );

    const canonicalDurationLabel =
      !isManualBilling && verifiedPrice.durationMonths
        ? verifiedPrice.durationMonths === 1
          ? '1 Month'
          : `${verifiedPrice.durationMonths} Months`
        : String(data.duration || '1 Month').slice(0, 60);

    const paymentMetadata: Record<string, any> = {
      ...sanitizedClientMetadata,
      order_doc_id: preGeneratedOrderDocId,
      paymentMethod: String(data.paymentMethod || 'Bank Transfer').slice(0, 120),
      configurationName: String(data.configurationName || data.customerName || '').trim().slice(0, 120),
      plan: packageName,
      packageId: data.packageId || null,
      packageName,
      package_name: packageName,
      templateId: data.templateId || null,
      template_id: data.templateId || null,
      packageType: String(
        verifiedPrice.packageType || data.packageType || (isManualBilling ? 'Manual Bank Transfer' : 'SIM Unlimited')
      ).slice(0, 80),
      server: serverName,
      duration: canonicalDurationLabel,
      duration_months:
        verifiedPrice.durationMonths || data.durationMonths || (verifiedPrice.appliedOffer?.duration_months ?? undefined),
      category: String(data.category || 'SIM').slice(0, 40),
      package: packageName,
      type: String(verifiedPrice.dataLimit || data.type || 'Unlimited').slice(0, 40),
      ...frozenQuotaFields,
      original_price: verifiedPrice.originalPrice,
      discount_amount: verifiedPrice.discountAmount,
      discount_percentage: verifiedPrice.discountPercentage,
      final_price: verifiedAmount,
      discount_id: verifiedPrice.appliedDiscount?.id || null,
      discount_name: verifiedPrice.appliedDiscount?.name || null,
      is_special_offer: Boolean(verifiedPrice.appliedOffer),
      offer_id: verifiedPrice.appliedOffer?.id || null,
      offer_name: verifiedPrice.appliedOffer?.name || null,
      extend_uuid: data.extendUuid || undefined,
      price: verifiedAmount,
      bankName: data.bankName ? String(data.bankName).slice(0, 120) : undefined,
      transactionRef: String(data.transactionRef || '').trim().slice(0, 120),
      paymentDate: String(data.paymentDate || '').trim().slice(0, 40),
      paymentTime: String(data.paymentTime || '').trim().slice(0, 40),
      notes: String(data.notes || '').trim().slice(0, 1000),
      slipName: data.slipName ? String(data.slipName).slice(0, 180) : undefined,
      slipType: data.slipType ? String(data.slipType).slice(0, 80) : undefined,
      source: isManualBilling ? 'billing_page' : 'store_checkout',
    };

    const signedPaymentMetadata = signOrderVerificationMetadata({
      entityType: 'order',
      order: {
        id: preGeneratedOrderDocId,
        order_doc_id: preGeneratedOrderDocId,
        order_id: generatedOrderId,
        customer_id: uid,
        email: authEmail,
        package_name: packageName,
        amount: verifiedAmount,
      },
      extra: paymentMetadata,
    });

    const orderPayload: Record<string, any> = {
      id: preGeneratedOrderDocId,
      order_id: generatedOrderId,
      customer_id: uid,
      email: authEmail,
      package_name: packageName,
      amount: verifiedAmount,
      payment_method: JSON.stringify(signedPaymentMetadata),
      payment_status: 'Pending Verification',
      status: 'pending',
      provisioning_status: 'pending',
      slip_url: slipUrl,
      vless_url: null,
      client_uuid: null,
      created_at: new Date().toISOString(),
    };

    let { data: insertedOrder, error: insertErr } = await dbClient
      .from('orders')
      .insert(orderPayload)
      .select('*')
      .maybeSingle();

    if (insertErr && String(insertErr.message || '').includes('provisioning_status')) {
      const { provisioning_status: _omitted, ...fallbackOrderPayload } = orderPayload;
      const retryNoProvCol = await dbClient
        .from('orders')
        .insert(fallbackOrderPayload)
        .select('*')
        .maybeSingle();
      insertedOrder = retryNoProvCol.data;
      insertErr = retryNoProvCol.error;
    }

    if (insertErr && (insertErr.message?.includes('payment_status') || insertErr.code === '23514')) {
      const { provisioning_status: _omitted, ...fallbackOrderPayload } = orderPayload;
      const retry = await dbClient
        .from('orders')
        .insert({ ...fallbackOrderPayload, payment_status: 'Pending' })
        .select('*')
        .maybeSingle();
      insertedOrder = retry.data;
      insertErr = retry.error;
    }

    if (insertErr || !insertedOrder) {
      console.error('[RenewController] Authoritative order insert failed:', insertErr?.message || insertErr);
      res.status(500).json({ success: false, error: 'Failed to create order. Please try again.' });
      return;
    }

    // Requirement 1: Automatic New Order Activation (when AUTO_ACTIVATE_NEW_ORDERS_ENABLED === 'true')
    // Before auto-activating, verify actual uploaded slip bytes + compute SHA-256 and atomically claim the receipt
    // in PostgreSQL (public.claim_payment_receipt). If receipt verification or atomic claim fails (e.g. duplicate file
    // or renamed duplicate image), hold automatic activation and preserve the order in the manual pending admin queue.
    let autoActivationResult: any = null;
    let autoActivationBlockedReason: string | null = null;
    let autoActivationUncertain = false;
    if (autoActivateOrdersEnabled && !isManualBilling) {
      logAutoActivationDebug('auto_activation_entered', {
        endpoint: 'createOrder',
        orderId: insertedOrder.order_id || null,
        ...autoActivationDebugCtx,
        deduplicationTriggered: false,
        enteredAutoActivationBlock: true,
        reason: 'NONE',
      });
      try {
        const slipCheck = await computePaymentSlipSha256AndVerifyStorage({
          slipUrl,
          userUid: uid,
          userEmail: authEmail,
          allowedFolders: ['orders', 'billing'],
          storageClient: dbClient.storage,
        });

        logAutoActivationDebug('receipt_verification', {
          endpoint: 'createOrder',
          orderId: insertedOrder.order_id || null,
          enteredAutoActivationBlock: true,
          receiptVerificationSucceeded: Boolean(slipCheck.valid),
          receiptVerificationCode: slipCheck.code || (slipCheck.valid ? 'OK' : 'SLIP_VERIFICATION_FAILED'),
          provisionalProvisioningInvoked: false,
          reason: slipCheck.valid ? 'NONE' : `SLIP_VERIFICATION_FAILED:${slipCheck.code || 'UNKNOWN'}`,
        });

        if (!slipCheck.valid) {
          autoActivationBlockedReason = slipCheck.code || 'SLIP_VERIFICATION_FAILED';
          console.warn(
            `[RenewController] Auto-activation held for order ${insertedOrder.order_id || insertedOrder.id} (${autoActivationBlockedReason}): ${slipCheck.error || 'Slip verification failed'}`
          );
        } else {
          const claimRes = await claimPaymentReceiptForAutoActivation({
            sha256: slipCheck.sha256,
            canonicalSlipUrl: slipCheck.canonicalSlipUrl,
            orderId: insertedOrder.id,
            userId: uid,
            userEmail: authEmail,
            byteSize: slipCheck.byteSize,
            contentType: slipCheck.contentType,
            dbClient,
          });

          logAutoActivationDebug('receipt_claim', {
            endpoint: 'createOrder',
            orderId: insertedOrder.order_id || null,
            enteredAutoActivationBlock: true,
            receiptVerificationSucceeded: true,
            receiptClaimSucceeded: Boolean(claimRes.claimed),
            receiptClaimCode: claimRes.code || null,
            receiptConflictReason: claimRes.conflictReason || null,
            provisionalProvisioningInvoked: false,
            reason: claimRes.claimed
              ? 'NONE'
              : `RECEIPT_CLAIM_FAILED:${claimRes.conflictReason || claimRes.code || 'DUPLICATE_SLIP'}`,
          });

          if (!claimRes.claimed) {
            autoActivationBlockedReason = claimRes.conflictReason || claimRes.code || 'DUPLICATE_SLIP';
            console.warn(
              `[RenewController] Auto-activation held for order ${insertedOrder.order_id || insertedOrder.id} (${autoActivationBlockedReason}): ${claimRes.error || 'Receipt claim blocked'}`
            );
          } else {
            console.log(
              `[RenewController] AUTO_ACTIVATE_NEW_ORDERS_ENABLED=true: Receipt claimed (${slipCheck.sha256.slice(0, 12)}...). Provisioning full purchased VPN package for order ${insertedOrder.order_id || insertedOrder.id} (payment remains Pending Verification)...`
            );
            logAutoActivationDebug('provisional_provisioning_invoked', {
              endpoint: 'createOrder',
              orderId: insertedOrder.order_id || null,
              enteredAutoActivationBlock: true,
              receiptVerificationSucceeded: true,
              receiptClaimSucceeded: true,
              provisionalProvisioningInvoked: true,
              reason: 'NONE',
            });
            autoActivationResult = await xuiService.provisionOrderClient(insertedOrder.id, undefined, {
              provisional: true,
              customerUid: uid,
              dbClient,
            });
            const provisioningSucceeded = Boolean(autoActivationResult?.success && autoActivationResult?.vlessUrl);
            logAutoActivationDebug('provisional_provisioning_result', {
              endpoint: 'createOrder',
              orderId: insertedOrder.order_id || null,
              enteredAutoActivationBlock: true,
              provisionalProvisioningInvoked: true,
              provisionalProvisioningSucceeded: provisioningSucceeded,
              reason: provisioningSucceeded ? 'ACTIVATED' : 'PROVISIONING_RETURNED_NO_CONFIG',
            });
            if (autoActivationResult?.success && autoActivationResult?.vlessUrl) {
              const { data: refreshedOrder } = await dbClient
                .from('orders')
                .select('*')
                .eq('id', insertedOrder.id)
                .maybeSingle();
              if (refreshedOrder) {
                insertedOrder = refreshedOrder;
              } else {
                insertedOrder = {
                  ...insertedOrder,
                  client_uuid: autoActivationResult.uuid,
                  vless_url: autoActivationResult.vlessUrl,
                  subscription_url: autoActivationResult.subscriptionUrl || autoActivationResult.vlessUrl,
                  expiry_date: autoActivationResult.expiryDate || insertedOrder.expiry_date,
                  provisioning_status: 'provisional',
                  payment_status: 'Pending Verification',
                  status: 'pending',
                };
              }
            }
          }
        }
      } catch (autoErr: any) {
        const errCode = String(autoErr?.code || '').trim();
        const isProvisionalLimitBlocked =
          errCode === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER' ||
          errCode === 'CUSTOMER_PROVISIONAL_ORDER_IN_PROGRESS';
        const isKnownFailClosedCode =
          errCode === 'PROVISIONAL_LIMIT_LOCK_UNAVAILABLE' ||
          errCode === 'PROVISIONAL_LIMIT_CHECK_FAILED' ||
          errCode === 'CUSTOMER_PROVISIONAL_LOCK_LOST' ||
          errCode === 'CUSTOMER_OWNERSHIP_MISMATCH' ||
          errCode === 'CUSTOMER_UID_MISSING_OR_INVALID';
        autoActivationUncertain = Boolean(
          autoErr?.xuiUncertain === true || autoErr?.markLockUncertain === true
        );
        autoActivationBlockedReason =
          autoActivationBlockedReason ||
          (isProvisionalLimitBlocked
            ? 'UNRESOLVED_PROVISIONAL_ORDER_LIMIT'
            : isKnownFailClosedCode
              ? errCode
              : 'PROVISIONING_ERROR');
        // Refresh persisted order row (read-only) so manual fallback never masks an uncertain or already-provisioned state.
        try {
          const { data: postErrOrder } = await dbClient
            .from('orders')
            .select('*')
            .eq('id', insertedOrder.id)
            .maybeSingle();
          if (postErrOrder) {
            insertedOrder = postErrOrder;
          }
        } catch (_refreshErr) {
          // Non-fatal: preserve existing in-memory order snapshot without mutating DB
        }
        logAutoActivationDebug('auto_activation_exception', {
          endpoint: 'createOrder',
          orderId: insertedOrder.order_id || null,
          enteredAutoActivationBlock: true,
          errorName: String(autoErr?.name || 'Error').slice(0, 64),
          reason: autoActivationBlockedReason,
        });
        console.error(
          `[RenewController] Provisional automatic VPN activation held/failed for order ${insertedOrder.id} (${autoActivationBlockedReason}; order preserved in pending queue for manual admin review):`,
          autoErr?.message || autoErr
        );
      }
    } else {
      logAutoActivationDebug('auto_activation_skipped', {
        endpoint: 'createOrder',
        orderId: insertedOrder.order_id || null,
        ...autoActivationDebugCtx,
        deduplicationTriggered: false,
        enteredAutoActivationBlock: false,
        receiptVerificationSucceeded: false,
        receiptClaimSucceeded: false,
        provisionalProvisioningInvoked: false,
        reason: resolveAutoActivationSkipReason(autoActivationDebugCtx),
      });
    }

    let resolvedCustomerName = String(
      data.customerName || paymentMetadata.configurationName || ''
    ).trim();

    if (!resolvedCustomerName) {
      try {
        const { data: profileRow } = await dbClient
          .from('profiles')
          .select('full_name')
          .eq('id', uid)
          .maybeSingle();
        if (profileRow?.full_name) {
          resolvedCustomerName = String(profileRow.full_name).trim();
        }
      } catch {
        // ignore profile lookup failure
      }
    }
    if (!resolvedCustomerName) {
      resolvedCustomerName = authEmail.split('@')[0] || 'Customer';
    }

    const isProvisionallyActive = Boolean(insertedOrder.vless_url && insertedOrder.client_uuid);
    const persistedProvStatusLower = String(insertedOrder.provisioning_status || '').trim().toLowerCase();
    const resolvedProvisioningStatus = isProvisionallyActive
      ? (persistedProvStatusLower === 'completed' ? 'completed' : 'provisional')
      : persistedProvStatusLower === 'uncertain' || autoActivationUncertain
        ? 'uncertain'
        : 'pending';

    const notificationData = {
      orderId: insertedOrder.order_id || generatedOrderId,
      orderDocId: insertedOrder.id,
      customerName: resolvedCustomerName,
      email: authEmail,
      plan: packageName,
      server: serverName,
      duration: paymentMetadata.duration,
      packageType: paymentMetadata.packageType,
      amount: verifiedAmount,
      originalPrice: verifiedPrice.originalPrice,
      discountAmount: verifiedPrice.discountAmount,
      finalPrice: verifiedPrice.finalPrice,
      paymentMethod: paymentMetadata.bankName
        ? `Bank Transfer (${paymentMetadata.bankName})`
        : paymentMetadata.paymentMethod,
      transactionRef: paymentMetadata.transactionRef || 'N/A',
      paymentDate: paymentMetadata.paymentDate || 'N/A',
      paymentTime: paymentMetadata.paymentTime || '',
      slipUrl,
      slipName: paymentMetadata.slipName || '',
      notes: paymentMetadata.notes || '',
      status: insertedOrder.payment_status || 'Pending Verification',
      provisional: isProvisionallyActive,
      provisioningStatus: resolvedProvisioningStatus,
      autoActivationBlockedReason: autoActivationBlockedReason || undefined,
      clientUuid: insertedOrder.client_uuid || undefined,
      vlessUrl: insertedOrder.vless_url || undefined,
      expiryDate: insertedOrder.expiry_date || undefined,
    };

    try {
      await createCustomerNotification({
        userId: uid,
        userEmail: authEmail,
        title: 'Order Placed',
        message: `Your order #${notificationData.orderId} for "${notificationData.plan}" has been placed successfully.`,
        type: 'order_placed',
        orderId: notificationData.orderId
      });
      await createCustomerNotification({
        userId: uid,
        userEmail: authEmail,
        title: 'Payment Submitted',
        message: `Your payment of LKR ${notificationData.amount} for "${notificationData.plan}" has been submitted for verification.`,
        type: 'payment_submitted',
        orderId: notificationData.orderId
      });
    } catch (notifErr: any) {
      console.error('[RenewController] Customer notification creation warning:', notifErr?.message || notifErr);
    }

    sendOrderReceivedEmail({
      userEmail: authEmail,
      customerName: resolvedCustomerName,
      orderId: notificationData.orderId,
      packageName: notificationData.plan,
      amount: Number(notificationData.amount) || 0,
      vlessUrl: insertedOrder.vless_url || undefined,
      expiryDate: insertedOrder.expiry_date || undefined,
      provisional: isProvisionallyActive,
      userId: uid
    }).catch(e => console.warn('[RenewController] Order received email warning:', e));

    sendNewOrderNotification(notificationData).catch((err) => {
      console.error('[RenewController] Telegram new order notification error:', err?.message || err);
    });

    res.status(201).json({
      success: true,
      order: insertedOrder,
      orderDocId: insertedOrder.id,
      orderId: insertedOrder.order_id || generatedOrderId,
      provisional: isProvisionallyActive,
      autoActivated: isProvisionallyActive,
      autoActivationBlockedReason: autoActivationBlockedReason || null,
      vlessUrl: insertedOrder.vless_url || null,
      subscriptionUrl: insertedOrder.subscription_url || insertedOrder.vless_url || null,
      clientUuid: insertedOrder.client_uuid || null,
      expiryDate: insertedOrder.expiry_date || null,
      verifiedPrice,
      message: isProvisionallyActive
        ? 'Order submitted and VPN package automatically activated! Payment verification is pending admin review.'
        : 'Order created and submitted for payment verification.'
    });
  } catch (error: any) {
    console.error('[RenewController] createOrder error:', error?.message || error);
    res.status(400).json({
      success: false,
      ...(error?.code ? { code: error.code } : {}),
      error: error?.message || 'Failed to create order.',
    });
  }
};

export const createOrderNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const authEmail = String(req.user?.email || '').trim().toLowerCase();
    if (!uid || !authEmail) {
      res.status(401).json({ success: false, error: 'Unauthorized: Authentication required.' });
      return;
    }

    const data = req.body || {};

    const serverName = String(data.server || '').toLowerCase();
    if (serverName.includes('united states') || serverName === 'us') {
      res.status(400).json({
        success: false,
        error: 'Currently Unavailable – This server is temporarily unavailable. Please select another server.'
      });
      return;
    }

    if (!data.orderDocId && !data.orderId) {
      res.status(400).json({
        success: false,
        code: 'ORDER_ID_REQUIRED',
        error: 'Order reference (orderDocId or orderId) is required.',
      });
      return;
    }

    const dbClient = supabaseAdmin || supabase;
    const orderLookupCol = data.orderDocId ? 'id' : 'order_id';
    const orderLookupVal = data.orderDocId || data.orderId;
    const { data: existingOrder, error: lookupErr } = await dbClient
      .from('orders')
      .select('id, order_id, customer_id, email, package_name, amount, payment_method, payment_status, status, provisioning_status, slip_url, client_uuid, vless_url, subscription_url, expiry_date')
      .eq(orderLookupCol, orderLookupVal)
      .maybeSingle();

    if (lookupErr) {
      console.error('[RenewController] Order lookup error in createOrderNotification:', lookupErr.message || lookupErr);
      res.status(500).json({ success: false, error: 'Failed to look up order.' });
      return;
    }

    if (!existingOrder) {
      res.status(404).json({
        success: false,
        code: 'ORDER_NOT_FOUND',
        error: 'Order not found.',
      });
      return;
    }

    const orderOwnerUid = String(existingOrder.customer_id || '').trim();
    const orderOwnerEmail = String(existingOrder.email || '').trim().toLowerCase();
    if (orderOwnerUid !== uid && orderOwnerEmail !== authEmail) {
      res.status(403).json({ success: false, error: 'Forbidden: You do not own this order.' });
      return;
    }

    let extra: Record<string, any> = {};
    if (typeof existingOrder.payment_method === 'string' && existingOrder.payment_method.startsWith('{')) {
      try {
        const parsed = JSON.parse(existingOrder.payment_method);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          extra = parsed;
        }
      } catch (_e) {
        extra = {};
      }
    }

    if (
      hasUntrustedOrExplicitTrialIndicators({
        order: existingOrder,
        extra,
        body: data,
      }) ||
      String(existingOrder.package_name || data.plan || data.packageName || '').trim().toLowerCase() === 'free trial'
    ) {
      res.status(400).json({
        success: false,
        code: 'INVALID_PAID_ORDER_TRIAL_METADATA',
        error: 'Free trial orders or trial metadata cannot be processed through the paid order notification endpoint.',
      });
      return;
    }

    if (
      hasUntrustedOrExplicitTrialIndicators({
        order: existingOrder,
        extra,
        body: data,
      }) ||
      String(existingOrder.package_name || data.plan || data.packageName || '').trim().toLowerCase() === 'free trial'
    ) {
      res.status(400).json({
        success: false,
        code: 'INVALID_PAID_ORDER_TRIAL_METADATA',
        error: 'Free trial orders or trial metadata cannot be processed through the paid order notification endpoint.',
      });
      return;
    }

    // Check cryptographic signature BEFORE any live pricing recalculation so tampered orders fail closed
    // and genuinely server-verified frozen orders never get overwritten by later admin settings edits.
    const hasSigMetadata =
      extra.server_verification_sig !== undefined ||
      extra.server_sig_v !== undefined ||
      extra.server_sig_scope !== undefined;
    let sigValid = false;
    if (hasSigMetadata) {
      const sigCheck = verifyOrderVerificationSignature({
        entityType: 'order',
        order: existingOrder,
        extra,
      });
      if (!sigCheck.valid) {
        res.status(403).json({
          success: false,
          code: 'TAMPERED_ORDER_SIGNATURE',
          error: `Order verification signature is invalid (${sigCheck.reason || 'SIGNATURE_MISMATCH'}).`,
        });
        return;
      }
      sigValid = true;
    } else if (hasServerReservedOrderKeys(extra)) {
      // Never trust unsigned server-reserved verification/quota keys or stripped signatures
      res.status(403).json({
        success: false,
        code: 'UNVERIFIED_ORDER_QUOTA_SIGNATURE',
        error: 'Order claims server verification or server-reserved quota metadata without a valid cryptographic signature.',
      });
      return;
    }

    let verifiedPrice: {
      originalPrice: number;
      discountAmount: number;
      discountPercentage: number;
      finalPrice: number;
      appliedDiscount?: any | null;
      appliedOffer?: any | null;
      tierId?: string;
      tierKey?: string;
      packageType?: string;
      dataLimit?: string;
      quotaMode?: 'finite' | 'unlimited';
      monthlyQuotaGb?: number | null;
      durationMonths?: number;
      totalQuotaGb?: number | null;
      totalQuotaBytes?: number;
    };
    let verifiedAmount: number;
    let resolvedOrderRow: any = existingOrder;
    let resolvedExtra: Record<string, any> = extra;

    let existingAmountMinor: number | null = null;
    if (existingOrder.amount !== undefined && existingOrder.amount !== null && existingOrder.amount !== '') {
      try {
        existingAmountMinor = parseExactMoneyMinorUnits(existingOrder.amount, 'amount', {
          minMinor: 1,
          maxMinor: 50_000_000,
        });
      } catch (amtErr: any) {
        if (sigValid) {
          res.status(400).json({
            success: false,
            code: amtErr?.code || 'INVALID_MONETARY_AMOUNT',
            error: amtErr?.message || 'Invalid stored order amount.',
          });
          return;
        }
        existingAmountMinor = null;
      }
    }
    const hasValidExistingAmount = existingAmountMinor !== null && existingAmountMinor > 0;
    const isSignedManualBilling =
      sigValid &&
      extra.manual_billing_only === true &&
      String(extra.source || '').trim() === 'billing_page';
    const isSignedFrozenVerifiedOrder =
      sigValid &&
      extra.quota_verified_by_server === true &&
      hasValidExistingAmount;

    if (isSignedManualBilling && hasValidExistingAmount) {
      const frozenAmt = minorUnitsToLkr(existingAmountMinor!);
      verifiedAmount = frozenAmt;
      verifiedPrice = {
        originalPrice: frozenAmt,
        discountAmount: 0,
        discountPercentage: 0,
        finalPrice: frozenAmt,
        appliedDiscount: null,
        appliedOffer: null,
      };
    } else if (isSignedFrozenVerifiedOrder) {
      // Genuine server-verified order with valid HMAC signature: restore frozen price, quota, and duration
      // directly from the signed snapshot without touching live package prices/GBs or mutating the DB row.
      const frozenMonths = parseSupportedOrderDurationMonths(
        extra.duration,
        extra.duration_months ?? extra.durationMonths
      );
      const frozenQuota = xuiService.resolveAuthoritativeOrderProvisioningQuota({
        packageName: existingOrder.package_name || extra.package_name || extra.plan || data.plan || 'VPN Package',
        durationMonths: frozenMonths,
        extra,
        order: existingOrder,
        requireSignatureForVerified: true,
      });

      const frozenAmt = minorUnitsToLkr(existingAmountMinor!);
      const origPriceMinor = parseExactMoneyMinorUnits(
        extra.original_price ?? frozenAmt,
        'original_price',
        { minMinor: existingAmountMinor!, maxMinor: 50_000_000 }
      )!;
      const discAmtMinor = parseExactMoneyMinorUnits(
        extra.discount_amount ?? 0,
        'discount_amount',
        { minMinor: 0, maxMinor: 50_000_000 }
      )!;
      const discPct =
        extra.discount_percentage !== undefined && extra.discount_percentage !== null && extra.discount_percentage !== ''
          ? parseStrictSafeInt(extra.discount_percentage, 'discount_percentage', { min: 0, max: 100 })!
          : 0;
      verifiedAmount = frozenAmt;
      verifiedPrice = {
        originalPrice: minorUnitsToLkr(origPriceMinor),
        discountAmount: minorUnitsToLkr(discAmtMinor),
        discountPercentage: discPct,
        finalPrice: frozenAmt,
        appliedDiscount: extra.discount_id
          ? { id: extra.discount_id, name: extra.discount_name || null }
          : null,
        appliedOffer: extra.offer_id
          ? { id: extra.offer_id, name: extra.offer_name || null }
          : null,
        tierId: frozenQuota.planId || undefined,
        tierKey: extra.tier_key || undefined,
        packageType: extra.packageType || extra.package_type || undefined,
        dataLimit: extra.data_limit || extra.type || undefined,
        quotaMode: frozenQuota.quotaMode,
        monthlyQuotaGb: frozenQuota.monthlyQuotaGb,
        durationMonths: frozenMonths,
        totalQuotaGb:
          frozenQuota.quotaMode === 'unlimited'
            ? null
            : Number(frozenQuota.monthlyQuotaGb || 0) * frozenMonths,
        totalQuotaBytes: frozenQuota.totalBytes,
      };
    } else {
      // Unsigned legacy / direct Supabase 404-fallback row:
      // Strip any untrusted server-reserved keys that a malicious client may have injected into payment_method.
      const sanitizedExtra = stripUntrustedServerOrderFields(extra);
      const existingStatusLower = String(existingOrder.status || '').trim().toLowerCase();

      const isFallbackManualBilling =
        String(sanitizedExtra.source || '').trim() === 'billing_page' &&
        String(sanitizedExtra.packageType || '').trim() === 'Manual Bank Transfer';

      if (isFallbackManualBilling) {
        let manualMinor: number;
        try {
          manualMinor = hasValidExistingAmount
            ? existingAmountMinor!
            : parseExactMoneyMinorUnits(data.amount, 'amount', {
                minMinor: 100,
                maxMinor: 50_000_000,
              })!;
        } catch {
          res.status(400).json({ success: false, error: 'Please enter a valid payment amount.' });
          return;
        }
        const manualAmt = minorUnitsToLkr(manualMinor);
        verifiedAmount = manualAmt;
        verifiedPrice = {
          originalPrice: manualAmt,
          discountAmount: 0,
          discountPercentage: 0,
          finalPrice: manualAmt,
          appliedDiscount: null,
          appliedOffer: null,
        };
        const signedManualExtra = signOrderVerificationMetadata({
          entityType: 'order',
          order: {
            ...existingOrder,
            amount: manualAmt,
          },
          extra: {
            ...sanitizedExtra,
            order_doc_id: existingOrder.id ? String(existingOrder.id) : undefined,
            packageType: 'Manual Bank Transfer',
            source: 'billing_page',
            manual_billing_only: true,
            original_price: manualAmt,
            discount_amount: 0,
            discount_percentage: 0,
            final_price: manualAmt,
            price: manualAmt,
          },
        });
        resolvedExtra = signedManualExtra;
        if (existingStatusLower === 'pending') {
          await dbClient
            .from('orders')
            .update({
              amount: manualAmt,
              payment_method: JSON.stringify(signedManualExtra),
            })
            .eq('id', existingOrder.id);
          resolvedOrderRow = {
            ...existingOrder,
            amount: manualAmt,
            payment_method: JSON.stringify(signedManualExtra),
          };
        }
      } else {
        // Cross-check DB package_name vs request package so a fallback insert cannot swap packages on notify
        const existingPkgName = String(existingOrder.package_name || sanitizedExtra.package_name || sanitizedExtra.plan || '').trim();
        const reqPkgName = String(data.plan || data.packageName || '').trim();
        const existingPkgId = sanitizedExtra.packageId || sanitizedExtra.package_id || undefined;
        const reqPkgId = data.packageId || data.package_id || undefined;

        const existingCanonPkg =
          findCanonicalPackage(existingPkgId) || findCanonicalPackage(existingPkgName);
        const reqCanonPkg =
          findCanonicalPackage(reqPkgId) || findCanonicalPackage(reqPkgName);
        if (existingCanonPkg && reqCanonPkg && existingCanonPkg.id !== reqCanonPkg.id) {
          res.status(400).json({
            success: false,
            code: 'CONFLICTING_ORDER_PACKAGE',
            error: `Order package mismatch (${existingCanonPkg.name} vs ${reqCanonPkg.name}).`,
          });
          return;
        }

        const effectivePkgId = existingPkgId || reqPkgId || existingCanonPkg?.id || reqCanonPkg?.id;
        const effectivePkgName = existingPkgName || reqPkgName || existingCanonPkg?.name || reqCanonPkg?.name;
        const rawNotifyTierId =
          sanitizedExtra.tierId ||
          sanitizedExtra.tier_id ||
          sanitizedExtra.planId ||
          sanitizedExtra.plan_id ||
          data.tierId ||
          data.tier_id ||
          data.planId ||
          data.plan_id ||
          undefined;
        const rawNotifyMonthlyGb =
          sanitizedExtra.monthlyQuotaGb ??
          sanitizedExtra.monthly_quota_gb ??
          data.monthlyQuotaGb ??
          data.monthly_quota_gb;
        const effectiveDuration = sanitizedExtra.duration ?? data.duration;
        const effectiveDurationMonths =
          sanitizedExtra.durationMonths ??
          sanitizedExtra.duration_months ??
          data.durationMonths;
        const effectiveOfferId =
          sanitizedExtra.offer_id || sanitizedExtra.offerId || data.offerId || data.offer_id;

        // Enforce strict consistency if both DB row extra and request body supply durations or offer IDs
        if (
          sanitizedExtra.duration !== undefined &&
          data.duration !== undefined &&
          String(sanitizedExtra.duration).trim() !== '' &&
          String(data.duration).trim() !== ''
        ) {
          const mRow = parseSupportedOrderDurationMonths(sanitizedExtra.duration, sanitizedExtra.duration_months ?? sanitizedExtra.durationMonths);
          const mReq = parseSupportedOrderDurationMonths(data.duration, data.durationMonths);
          if (mRow !== mReq) {
            res.status(400).json({
              success: false,
              code: 'CONFLICTING_DURATION_METADATA',
              error: `Conflicting duration metadata (${mRow} months vs ${mReq} months).`,
            });
            return;
          }
        }

        if (effectiveOfferId) {
          const offerVerified = await verifySpecialOfferCheckoutPrice({
            offerId: String(effectiveOfferId),
            packageId: effectivePkgId,
            packageName: effectivePkgName,
            category: sanitizedExtra.category || data.category,
            packageType: sanitizedExtra.packageType || data.packageType,
            type: sanitizedExtra.type || data.type,
            dataLimit: sanitizedExtra.data_limit || sanitizedExtra.dataLimit || data.dataLimit || data.data_limit,
            tierId: rawNotifyTierId,
            planId: rawNotifyTierId,
            monthlyQuotaGb: rawNotifyMonthlyGb,
            duration: effectiveDuration,
            durationMonths: effectiveDurationMonths,
          });
          verifiedPrice = {
            originalPrice: offerVerified.originalPrice,
            discountAmount: offerVerified.discountAmount,
            discountPercentage: offerVerified.discountPercentage,
            finalPrice: offerVerified.finalPrice,
            appliedDiscount: null,
            appliedOffer: offerVerified.offer,
            tierId: offerVerified.tierId,
            tierKey: offerVerified.tierKey,
            packageType: offerVerified.packageType,
            dataLimit: offerVerified.dataLimit,
            quotaMode: offerVerified.quotaMode,
            monthlyQuotaGb: offerVerified.monthlyQuotaGb,
            durationMonths: offerVerified.durationMonths,
            totalQuotaGb: offerVerified.totalQuotaGb,
            totalQuotaBytes: offerVerified.totalQuotaBytes,
          };
        } else {
          verifiedPrice = await calculateVerifiedOrderPrice({
            packageId: effectivePkgId,
            packageName: effectivePkgName,
            category: sanitizedExtra.category || data.category,
            packageType: sanitizedExtra.packageType || data.packageType,
            type: sanitizedExtra.type || data.type,
            dataLimit: sanitizedExtra.data_limit || sanitizedExtra.dataLimit || data.dataLimit || data.data_limit,
            tierId: rawNotifyTierId,
            planId: rawNotifyTierId,
            monthlyQuotaGb: rawNotifyMonthlyGb,
            duration: effectiveDuration,
            durationMonths: effectiveDurationMonths,
          });
        }

        verifiedAmount = verifiedPrice.finalPrice;
        const authoritativePkgName = String(
          existingOrder.package_name || verifiedPrice.packageType || effectivePkgName || 'VPN Package'
        ).trim().slice(0, 180);

        const canonicalDurLabel = verifiedPrice.durationMonths
          ? verifiedPrice.durationMonths === 1
            ? '1 Month'
            : `${verifiedPrice.durationMonths} Months`
          : String(effectiveDuration || '1 Month').slice(0, 60);

        const updatedExtra: Record<string, any> = {
          ...sanitizedExtra,
          order_doc_id: existingOrder.id ? String(existingOrder.id) : undefined,
          plan: authoritativePkgName,
          packageId: effectivePkgId || null,
          packageName: authoritativePkgName,
          package_name: authoritativePkgName,
          duration: canonicalDurLabel,
          duration_months: verifiedPrice.durationMonths,
          original_price: verifiedPrice.originalPrice,
          discount_amount: verifiedPrice.discountAmount,
          discount_percentage: verifiedPrice.discountPercentage,
          final_price: verifiedPrice.finalPrice,
          price: verifiedAmount,
        };

        if (verifiedPrice.tierId) {
          updatedExtra.selected_plan_id = verifiedPrice.tierId;
          updatedExtra.verified_plan_id = verifiedPrice.tierId;
          updatedExtra.planId = verifiedPrice.tierId;
          updatedExtra.tier_key = verifiedPrice.tierKey;
          updatedExtra.packageType = verifiedPrice.packageType;
          updatedExtra.type = verifiedPrice.dataLimit;
          updatedExtra.data_limit = verifiedPrice.dataLimit;
          updatedExtra.quota_mode = verifiedPrice.quotaMode;
          updatedExtra.is_unlimited = verifiedPrice.quotaMode === 'unlimited';
          updatedExtra.monthly_quota_gb = verifiedPrice.monthlyQuotaGb;
          updatedExtra.duration_months = verifiedPrice.durationMonths;
          updatedExtra.total_quota_gb = verifiedPrice.totalQuotaGb;
          updatedExtra.total_quota_bytes = verifiedPrice.totalQuotaBytes;
          updatedExtra.quota_verified_by_server = true;
        }
        if (verifiedPrice.appliedOffer) {
          updatedExtra.is_special_offer = true;
          updatedExtra.offer_id = verifiedPrice.appliedOffer.id;
          updatedExtra.offer_name = verifiedPrice.appliedOffer.name;
          updatedExtra.discount_id = null;
          updatedExtra.discount_name = null;
        } else {
          updatedExtra.is_special_offer = false;
          updatedExtra.offer_id = null;
          updatedExtra.offer_name = null;
          updatedExtra.discount_id = verifiedPrice.appliedDiscount?.id || null;
          updatedExtra.discount_name = verifiedPrice.appliedDiscount?.name || null;
        }

        const signedUpdatedExtra = signOrderVerificationMetadata({
          entityType: 'order',
          order: {
            ...existingOrder,
            package_name: authoritativePkgName,
            amount: verifiedAmount,
          },
          extra: updatedExtra,
        });

        resolvedExtra = signedUpdatedExtra;

        if (existingStatusLower === 'pending') {
          await dbClient
            .from('orders')
            .update({
              amount: verifiedAmount,
              package_name: authoritativePkgName,
              payment_method: JSON.stringify(signedUpdatedExtra),
            })
            .eq('id', existingOrder.id);
          resolvedOrderRow = {
            ...existingOrder,
            amount: verifiedAmount,
            package_name: authoritativePkgName,
            payment_method: JSON.stringify(signedUpdatedExtra),
          };
        }
      }
    }

    let resolvedCustomerName = String(data.customerName || '').trim();
    let notifyAutoActivationBlockedReason: string | null = null;
    let notifyAutoActivationUncertain = false;

    if (String(resolvedOrderRow.status || '').toLowerCase() === 'pending') {
      const notifyDebugCtx = evaluateAutoActivationDebugContext(uid, authEmail, resolvedExtra.source);
      if (isUserAuthorizedForAutoActivateNewOrders(uid, authEmail) && resolvedExtra.source !== 'billing_page') {
        if (resolvedExtra.manual_billing_only === true) {
          logAutoActivationDebug('auto_activation_skipped', {
            endpoint: 'createOrderNotification',
            orderId: resolvedOrderRow.order_id || null,
            ...notifyDebugCtx,
            deduplicationTriggered: false,
            enteredAutoActivationBlock: false,
            receiptVerificationSucceeded: false,
            receiptClaimSucceeded: false,
            provisionalProvisioningInvoked: false,
            reason: 'MANUAL_BILLING_ONLY',
          });
        } else {
        logAutoActivationDebug('auto_activation_entered', {
          endpoint: 'createOrderNotification',
          orderId: resolvedOrderRow.order_id || null,
          ...notifyDebugCtx,
          deduplicationTriggered: false,
          enteredAutoActivationBlock: true,
          reason: 'NONE',
        });
        const candidateSlip = String(
          resolvedOrderRow.slip_url || resolvedExtra.slipUrl || resolvedExtra.slip_url || data.slipUrl || ''
        ).trim();
        try {
          const slipCheck = await computePaymentSlipSha256AndVerifyStorage({
            slipUrl: candidateSlip,
            userUid: uid,
            userEmail: authEmail,
            allowedFolders: ['orders', 'billing'],
            storageClient: dbClient.storage,
          });

          logAutoActivationDebug('receipt_verification', {
            endpoint: 'createOrderNotification',
            orderId: resolvedOrderRow.order_id || null,
            enteredAutoActivationBlock: true,
            receiptVerificationSucceeded: Boolean(slipCheck.valid),
            receiptVerificationCode: slipCheck.code || (slipCheck.valid ? 'OK' : 'SLIP_VERIFICATION_FAILED'),
            provisionalProvisioningInvoked: false,
            reason: slipCheck.valid ? 'NONE' : `SLIP_VERIFICATION_FAILED:${slipCheck.code || 'UNKNOWN'}`,
          });

          if (!slipCheck.valid) {
            notifyAutoActivationBlockedReason = slipCheck.code || 'SLIP_VERIFICATION_FAILED';
            console.warn(
              `[RenewController] createOrderNotification auto-activation held for ${resolvedOrderRow.id} (${slipCheck.code}): ${slipCheck.error}`
            );
          } else {
            const claimRes = await claimPaymentReceiptForAutoActivation({
              sha256: slipCheck.sha256,
              canonicalSlipUrl: slipCheck.canonicalSlipUrl,
              orderId: resolvedOrderRow.id,
              userId: uid,
              userEmail: authEmail,
              byteSize: slipCheck.byteSize,
              contentType: slipCheck.contentType,
              dbClient,
            });

            logAutoActivationDebug('receipt_claim', {
              endpoint: 'createOrderNotification',
              orderId: resolvedOrderRow.order_id || null,
              enteredAutoActivationBlock: true,
              receiptVerificationSucceeded: true,
              receiptClaimSucceeded: Boolean(claimRes.claimed),
              receiptClaimCode: claimRes.code || null,
              receiptConflictReason: claimRes.conflictReason || null,
              provisionalProvisioningInvoked: false,
              reason: claimRes.claimed
                ? 'NONE'
                : `RECEIPT_CLAIM_FAILED:${claimRes.conflictReason || claimRes.code || 'DUPLICATE_SLIP'}`,
            });

            if (!claimRes.claimed) {
              notifyAutoActivationBlockedReason = claimRes.conflictReason || claimRes.code || 'DUPLICATE_SLIP';
              console.warn(
                `[RenewController] createOrderNotification auto-activation held for ${resolvedOrderRow.id} (${claimRes.conflictReason || claimRes.code}): ${claimRes.error}`
              );
            } else {
              logAutoActivationDebug('provisional_provisioning_invoked', {
                endpoint: 'createOrderNotification',
                orderId: resolvedOrderRow.order_id || null,
                enteredAutoActivationBlock: true,
                receiptVerificationSucceeded: true,
                receiptClaimSucceeded: true,
                provisionalProvisioningInvoked: true,
                reason: 'NONE',
              });
              const autoProvRes = await xuiService.provisionOrderClient(resolvedOrderRow.id, undefined, {
                provisional: true,
                customerUid: uid,
                dbClient,
              });
              const provisioningSucceeded = Boolean(autoProvRes?.success && autoProvRes?.vlessUrl);
              logAutoActivationDebug('provisional_provisioning_result', {
                endpoint: 'createOrderNotification',
                orderId: resolvedOrderRow.order_id || null,
                enteredAutoActivationBlock: true,
                provisionalProvisioningInvoked: true,
                provisionalProvisioningSucceeded: provisioningSucceeded,
                reason: provisioningSucceeded ? 'ACTIVATED' : 'PROVISIONING_RETURNED_NO_CONFIG',
              });
              if (autoProvRes?.success && autoProvRes?.vlessUrl) {
                resolvedOrderRow = {
                  ...resolvedOrderRow,
                  vless_url: autoProvRes.vlessUrl,
                  subscription_url: autoProvRes.subscriptionUrl || autoProvRes.vlessUrl,
                  client_uuid: autoProvRes.uuid,
                  expiry_date: autoProvRes.expiryDate,
                  provisioning_status: 'provisional',
                };
              }
            }
          }
        } catch (autoErr: any) {
          const errCode = String(autoErr?.code || '').trim();
          const isProvisionalLimitBlocked =
            errCode === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER' ||
            errCode === 'CUSTOMER_PROVISIONAL_ORDER_IN_PROGRESS';
          const isKnownFailClosedCode =
            errCode === 'PROVISIONAL_LIMIT_LOCK_UNAVAILABLE' ||
            errCode === 'PROVISIONAL_LIMIT_CHECK_FAILED' ||
            errCode === 'CUSTOMER_PROVISIONAL_LOCK_LOST' ||
            errCode === 'CUSTOMER_OWNERSHIP_MISMATCH' ||
            errCode === 'CUSTOMER_UID_MISSING_OR_INVALID';
          notifyAutoActivationUncertain = Boolean(
            autoErr?.xuiUncertain === true || autoErr?.markLockUncertain === true
          );
          notifyAutoActivationBlockedReason =
            notifyAutoActivationBlockedReason ||
            (isProvisionalLimitBlocked
              ? 'UNRESOLVED_PROVISIONAL_ORDER_LIMIT'
              : isKnownFailClosedCode
                ? errCode
                : 'PROVISIONING_ERROR');
          // Refresh persisted order row (read-only) so fallback never masks uncertain or already-provisioned states.
          try {
            const { data: postErrOrder } = await dbClient
              .from('orders')
              .select('id, order_id, customer_id, email, package_name, amount, payment_method, payment_status, status, provisioning_status, slip_url, client_uuid, vless_url, subscription_url, expiry_date')
              .eq('id', resolvedOrderRow.id)
              .maybeSingle();
            if (postErrOrder) {
              resolvedOrderRow = postErrOrder;
            }
          } catch (_refreshErr) {}
          logAutoActivationDebug('auto_activation_exception', {
            endpoint: 'createOrderNotification',
            orderId: resolvedOrderRow.order_id || null,
            enteredAutoActivationBlock: true,
            errorName: String(autoErr?.name || 'Error').slice(0, 64),
            reason: notifyAutoActivationBlockedReason,
          });
          console.error(
            `[RenewController] createOrderNotification provisional activation held/failed for ${resolvedOrderRow.id} (${notifyAutoActivationBlockedReason}):`,
            autoErr?.message || autoErr
          );
        }
        }
      } else {
        logAutoActivationDebug('auto_activation_skipped', {
          endpoint: 'createOrderNotification',
          orderId: resolvedOrderRow.order_id || null,
          ...notifyDebugCtx,
          deduplicationTriggered: false,
          enteredAutoActivationBlock: false,
          receiptVerificationSucceeded: false,
          receiptClaimSucceeded: false,
          provisionalProvisioningInvoked: false,
          reason: resolveAutoActivationSkipReason(notifyDebugCtx),
        });
      }
    }

    if (!resolvedCustomerName) {
      resolvedCustomerName = String(
        resolvedExtra.customerName ||
          resolvedExtra.configurationName ||
          resolvedExtra.full_name ||
          resolvedExtra.name ||
          ''
      ).trim();
    }

    if (!resolvedCustomerName) {
      try {
        const { data: profileRow } = await dbClient
          .from('profiles')
          .select('full_name, email')
          .eq('id', uid)
          .maybeSingle();
        if (profileRow?.full_name) {
          resolvedCustomerName = String(profileRow.full_name).trim();
        }
      } catch {
        // Ignore profile lookup warning
      }
    }

    const resolvedEmail = authEmail;
    if (!resolvedCustomerName) {
      resolvedCustomerName = resolvedEmail.split('@')[0] || 'Customer';
    }

    const resolvedPaymentMethod =
      resolvedExtra.paymentMethod ||
      (resolvedExtra.bankName
        ? `Bank Transfer (${resolvedExtra.bankName})`
        : data.paymentMethod || 'Bank Transfer (Commercial Bank - G.K Nimesha, Ganemulla)');

    const isProvisionallyActive = Boolean(resolvedOrderRow?.vless_url && resolvedOrderRow?.client_uuid);
    const notifyPersistedProvStatusLower = String(resolvedOrderRow?.provisioning_status || '').trim().toLowerCase();
    const notifyResolvedProvisioningStatus = isProvisionallyActive
      ? (notifyPersistedProvStatusLower === 'completed' ? 'completed' : 'provisional')
      : notifyPersistedProvStatusLower === 'uncertain' || notifyAutoActivationUncertain
        ? 'uncertain'
        : 'pending';

    const notificationData = {
      orderId: resolvedOrderRow?.order_id || resolvedOrderRow?.id || data.orderId || 'N/A',
      orderDocId: resolvedOrderRow?.id || data.orderDocId || undefined,
      customerName: resolvedCustomerName,
      email: resolvedEmail,
      plan: resolvedOrderRow?.package_name || data.plan || 'N/A',
      server: resolvedExtra.server || data.server || 'Singapore',
      duration: resolvedExtra.duration || data.duration || '1 Month',
      packageType: resolvedExtra.packageType || verifiedPrice.packageType || data.packageType || 'SIM Unlimited',
      amount: verifiedAmount,
      originalPrice: verifiedPrice.originalPrice,
      discountAmount: verifiedPrice.discountAmount,
      finalPrice: verifiedPrice.finalPrice,
      paymentMethod: resolvedPaymentMethod,
      transactionRef: resolvedExtra.transactionRef || data.transactionRef || 'N/A',
      paymentDate: resolvedExtra.paymentDate || data.paymentDate || 'N/A',
      paymentTime: resolvedExtra.paymentTime || data.paymentTime || '',
      slipUrl: resolvedOrderRow?.slip_url || resolvedExtra.slipUrl || resolvedExtra.slip_url || data.slipUrl || '',
      slipName: resolvedExtra.slipName || data.slipName || '',
      notes: resolvedExtra.notes || data.notes || '',
      status: resolvedOrderRow?.payment_status || 'Pending Verification',
      provisional: isProvisionallyActive,
      provisioningStatus: notifyResolvedProvisioningStatus,
      autoActivationBlockedReason: notifyAutoActivationBlockedReason || undefined,
      clientUuid: resolvedOrderRow?.client_uuid || undefined,
      vlessUrl: resolvedOrderRow?.vless_url || undefined,
      expiryDate: resolvedOrderRow?.expiry_date || undefined,
    };

    try {
      await createCustomerNotification({
        userId: uid,
        userEmail: notificationData.email,
        title: 'Order Placed',
        message: `Your order #${notificationData.orderId} for "${notificationData.plan}" has been placed successfully.`,
        type: 'order_placed',
        orderId: notificationData.orderId
      });
      await createCustomerNotification({
        userId: uid,
        userEmail: notificationData.email,
        title: 'Payment Submitted',
        message: `Your payment of LKR ${notificationData.amount} for "${notificationData.plan}" has been submitted for verification.`,
        type: 'payment_submitted',
        orderId: notificationData.orderId
      });
    } catch (notifErr: any) {
      console.error('[RenewController] CRITICAL: Error creating Order Placed/Payment Submitted notifications in createOrderNotification:', notifErr.message || notifErr);
    }

    sendOrderReceivedEmail({
      userEmail: notificationData.email,
      customerName: resolvedCustomerName,
      orderId: notificationData.orderId,
      packageName: notificationData.plan,
      amount: Number(notificationData.amount) || 0,
      vlessUrl: resolvedOrderRow?.vless_url || undefined,
      expiryDate: resolvedOrderRow?.expiry_date || undefined,
      provisional: isProvisionallyActive,
      userId: uid
    }).catch(e => console.warn('[RenewController] Order received email warning:', e));

    sendNewOrderNotification(notificationData).catch((err) => {
      console.error('[RenewController] Telegram new order notification error:', err?.message || err);
    });

    res.json({
      success: true,
      order: resolvedOrderRow,
      orderDocId: resolvedOrderRow?.id || null,
      orderId: resolvedOrderRow?.order_id || resolvedOrderRow?.id || null,
      verifiedAmount,
      verifiedPrice,
      provisional: isProvisionallyActive,
      autoActivated: isProvisionallyActive,
      autoActivationBlockedReason: notifyAutoActivationBlockedReason || null,
      vlessUrl: resolvedOrderRow?.vless_url || null,
      subscriptionUrl: resolvedOrderRow?.subscription_url || resolvedOrderRow?.vless_url || null,
      clientUuid: resolvedOrderRow?.client_uuid || null,
      expiryDate: resolvedOrderRow?.expiry_date || null,
      message: 'New order Telegram notification triggered successfully.'
    });
  } catch (error: any) {
    console.error('[RenewController] Error processing order notification:', error?.message || error);
    const errCode = String(error?.code || '').trim();
    const explicitStatus = Number(error?.statusCode || error?.status);
    const isClientValidationError =
      (Number.isFinite(explicitStatus) && explicitStatus >= 400 && explicitStatus < 500) ||
      errCode === 'INVALID_ORDER_DURATION' ||
      errCode === 'CONFLICTING_DURATION_METADATA' ||
      errCode === 'INVALID_QUOTA_METADATA' ||
      errCode === 'CONFLICTING_QUOTA_METADATA' ||
      errCode === 'AMBIGUOUS_QUOTA_METADATA' ||
      errCode === 'CONFLICTING_PACKAGE_CATEGORY_METADATA' ||
      errCode === 'UNVERIFIED_ORDER_QUOTA_METADATA' ||
      errCode === 'UNVERIFIED_ORDER_QUOTA_SIGNATURE' ||
      errCode === 'TAMPERED_ORDER_SIGNATURE' ||
      errCode === 'INVALID_PAID_ORDER_TRIAL_METADATA' ||
      errCode === 'UNVERIFIED_TRIAL_ORDER_SIGNATURE' ||
      errCode === 'TAMPERED_TRIAL_ORDER_SIGNATURE' ||
      errCode === 'CONFLICTING_TRIAL_ORDER_METADATA' ||
      errCode === 'MANUAL_BILLING_ORDER_NOT_PROVISIONABLE' ||
      errCode === 'CONFLICTING_ORDER_PACKAGE';
    const httpStatus = isClientValidationError
      ? Number.isFinite(explicitStatus) && explicitStatus >= 400 && explicitStatus < 500
        ? explicitStatus
        : 400
      : 500;
    res.status(httpStatus).json({
      success: false,
      ...(errCode ? { code: errCode } : {}),
      error: isClientValidationError ? error?.message || 'Invalid order data.' : 'Failed to process order notification.',
    });
  }
};

export const notifyOrderApprove = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const data = req.body || {};
    
    const notificationData = {
      customerEmail: data.customerEmail || data.email || 'N/A',
      packageName: data.packageName || data.package || data.plan || 'N/A',
      packageType: data.packageType || 'SIM Unlimited',
      server: data.server || 'N/A',
      duration: data.duration || 'N/A',
      price: data.price !== undefined ? data.price : (data.amount !== undefined ? data.amount : 0),
      uuid: data.uuid || 'N/A',
      orderId: data.orderId || 'N/A',
      status: '🟢 COMPLETED'
    };

    if (notificationData.customerEmail && notificationData.customerEmail !== 'N/A' && notificationData.orderId !== 'N/A') {
      sendPaymentApprovedEmail({
        userEmail: notificationData.customerEmail,
        orderId: notificationData.orderId,
        packageName: notificationData.packageName,
        vlessUrl: data.vlessUrl || undefined,
        expiryDate: data.expiryDate || undefined,
        userId: data.userId || undefined
      }).catch((err) => {
        console.warn('[RenewController] Order approve email warning:', err?.message || err);
      });
    }

    sendOrderApprovedNotification(notificationData).catch((err) => {
      console.error('[RenewController] Telegram order approve notification error:', err?.message || err);
    });

    res.json({
      success: true,
      message: 'Order approved Telegram notification triggered successfully.'
    });
  } catch (error: any) {
    console.error('[RenewController] Error processing order approve notification:', error.message);
    res.status(500).json({ error: error.message });
  }
};

export const notifyOrderReject = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const data = req.body || {};

    const notificationData = {
      customerEmail: data.customerEmail || data.email || 'N/A',
      reason: data.reason || 'Payment not received'
    };

    if (notificationData.customerEmail && notificationData.customerEmail !== 'N/A') {
      sendPaymentRejectedEmail({
        userEmail: notificationData.customerEmail,
        orderId: data.orderId || `order_${notificationData.customerEmail}`,
        packageName: data.packageName || data.package || data.plan || 'VPN Plan',
        reason: notificationData.reason,
        userId: data.userId || undefined
      }).catch((err) => {
        console.warn('[RenewController] Order reject email warning:', err?.message || err);
      });
    }

    sendOrderRejectedNotification(notificationData).catch((err) => {
      console.error('[RenewController] Telegram order reject notification error:', err?.message || err);
    });

    res.json({
      success: true,
      message: 'Order rejected Telegram notification triggered successfully.'
    });
  } catch (error: any) {
    console.error('[RenewController] Error processing order reject notification:', error.message);
    res.status(500).json({ error: error.message });
  }
};

