import { supabase } from '../../lib/supabase.js';

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UserServiceDeps {
  db?: any;
  shouldAbort?: () => boolean;
}

const createHttpError = (
  message: string,
  statusCode: number,
  code?: string
): Error & { statusCode: number; code?: string } => {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
};

const MAX_TRACKED_SELECTION_SESSIONS = 2000;
const SELECTION_SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const selectionSessionSeqMap = new Map<string, { maxSeq: number; updatedAt: number }>();
const userProfileWriteQueues = new Map<string, Promise<void>>();

export const clearUserProfileSelectionSequencingForTest = (): void => {
  selectionSessionSeqMap.clear();
  userProfileWriteQueues.clear();
};

const pruneSelectionSessionMap = (nowMs: number): void => {
  for (const [key, entry] of selectionSessionSeqMap.entries()) {
    if (nowMs - entry.updatedAt > SELECTION_SESSION_TTL_MS) {
      selectionSessionSeqMap.delete(key);
    }
  }
  while (selectionSessionSeqMap.size > MAX_TRACKED_SELECTION_SESSIONS) {
    const oldestKey = selectionSessionSeqMap.keys().next().value;
    if (!oldestKey) break;
    selectionSessionSeqMap.delete(oldestKey);
  }
};

const withUserProfileLock = async <T>(uid: string, fn: () => Promise<T>): Promise<T> => {
  const key = String(uid || '').trim().toLowerCase();
  const prev = userProfileWriteQueues.get(key) || Promise.resolve();
  let releaseNext!: () => void;
  const nextGate = new Promise<void>((resolve) => {
    releaseNext = resolve;
  });
  const chained = prev.then(() => nextGate, () => nextGate);
  userProfileWriteQueues.set(key, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseNext();
    if (userProfileWriteQueues.get(key) === chained) {
      userProfileWriteQueues.delete(key);
    }
  }
};

export const isConfirmedMissingColumnError = (error: any, columnName?: string): boolean => {
  if (!error) return false;
  const code = String(error.code || '').trim().toUpperCase();
  const message = String(error.message || '');
  const details = String(error.details || '');
  const combined = `${message} ${details}`.toLowerCase();

  // Never misclassify authorization, RLS, trigger, or constraint errors as missing columns
  if (
    code === '42501' ||
    combined.includes('forbidden') ||
    combined.includes('permission denied') ||
    combined.includes('row-level security')
  ) {
    return false;
  }

  const hasMissingColCode = code === '42703' || code === 'PGRST204';
  const hasMissingColText =
    /column\s+["'`]?[a-z0-9_.]+["'`]?\s+(?:of\s+relation\s+["'`]?[a-z0-9_.]+["'`]?\s+)?does not exist/i.test(
      combined
    ) ||
    /could not find the\s+['"`]?[a-z0-9_]+['"`]?\s+column/i.test(combined);

  if (!hasMissingColCode && !hasMissingColText) {
    return false;
  }

  if (columnName) {
    const escapedCol = columnName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const colBoundaryRegex = new RegExp(`(?:^|[^a-z0-9_])${escapedCol}(?:$|[^a-z0-9_])`, 'i');
    return colBoundaryRegex.test(combined);
  }
  return true;
};

const isOptionalTableMissingError = (error: any): boolean => {
  if (!error) return false;
  const code = String(error.code || '').trim().toUpperCase();
  const combined = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    /relation\s+["'`]?[a-z0-9_.]+["'`]?\s+does not exist/i.test(combined) ||
    /could not find the table/i.test(combined)
  );
};

const isPermissionDeniedError = (error: any): boolean => {
  if (!error) return false;
  const code = String(error.code || '').trim().toUpperCase();
  const combined = `${error.message || ''} ${error.details || ''}`.toLowerCase();
  return (
    code === '42501' ||
    combined.includes('forbidden') ||
    combined.includes('permission denied') ||
    combined.includes('row-level security')
  );
};

export const getUserProfile = async (uid: string, deps?: UserServiceDeps): Promise<any> => {
  const db = deps?.db || supabase;
  const { data: profile } = await db.from('profiles').select('*').eq('id', uid).maybeSingle();
  if (profile) return profile;
  const { data: user } = await db.from('users').select('*').or(`id.eq.${uid},uid.eq.${uid}`).maybeSingle();
  return user || null;
};

const MAX_AVATAR_DATA_URL_LENGTH = 2 * 1024 * 1024; // 2 MB
const SAFE_AVATAR_DATA_URL_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export const validateAvatarUrl = (rawUrl: unknown): string => {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';

  if (trimmed.length > MAX_AVATAR_DATA_URL_LENGTH) {
    throw createHttpError('Avatar URL or image data is too large.', 400);
  }

  if (SAFE_AVATAR_DATA_URL_REGEX.test(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    // Fall through to validation error
  }

  throw createHttpError(
    'Invalid avatar URL. Only HTTP(S) URLs or standard PNG/JPG/WEBP/GIF image data URLs are allowed.',
    400
  );
};

const INELIGIBLE_ACCOUNT_OR_CONFIG_STATUSES = new Set([
  'deleted',
  'purged',
  'removed',
  'rejected',
  'revoked',
  'revoke_failed',
  'cancelled',
  'failed',
  'pending',
]);

const INELIGIBLE_ORDER_STATUSES = new Set([
  'rejected',
  'cancelled',
  'failed',
  'deleted',
]);

const INELIGIBLE_ORDER_PAYMENT_STATUSES = new Set([
  'rejected',
  'failed',
  'cancelled',
  'refunded',
]);

const INELIGIBLE_ORDER_PROVISIONING_STATUSES = new Set([
  'revoked',
  'revoke_failed',
  'rejected',
]);

const SELECTABLE_ORDER_STATUSES = new Set(['approved', 'completed', 'active']);

const isRowDeleted = (row: any): boolean => {
  if (!row || typeof row !== 'object') return false;
  return (
    row.deleted === true ||
    row.is_deleted === true ||
    Boolean(String(row.deleted_at || '').trim()) ||
    Boolean(String(row.deleted_from_panel_at || '').trim())
  );
};

export const validateSelectableVpnUuidForUser = async (
  uid: string,
  rawUuid: unknown,
  db: any = supabase
): Promise<string> => {
  const uidNorm = String(uid || '').trim().toLowerCase();
  if (!uidNorm) {
    throw createHttpError('Authenticated user ID is required.', 400);
  }

  if (typeof rawUuid !== 'string') {
    throw createHttpError('Invalid VPN configuration UUID.', 400);
  }

  const trimmedUuid = rawUuid.trim();
  if (!trimmedUuid || !UUID_REGEX.test(trimmedUuid)) {
    throw createHttpError('Invalid VPN configuration UUID format.', 400);
  }
  const normUuid = trimmedUuid.toLowerCase();

  let matchedOwnedCount = 0;
  let matchedApprovedOrdersForUser = 0;
  let canonicalUuid = trimmedUuid;
  const linkedOrderIds = new Set<string>();

  // 1. Inspect matching rows in vpn_accounts
  const { data: accounts, error: accountsErr } = await db
    .from('vpn_accounts')
    .select('*')
    .ilike('uuid', normUuid);
  if (accountsErr) {
    throw accountsErr;
  }

  if (Array.isArray(accounts)) {
    for (const acc of accounts) {
      const rowUid = String(acc?.user_id || '').trim().toLowerCase();
      if (!rowUid || rowUid !== uidNorm) {
        throw createHttpError('You do not have permission to select this VPN configuration.', 403);
      }
      const st = String(acc?.status || 'active').trim().toLowerCase();
      if (isRowDeleted(acc) || INELIGIBLE_ACCOUNT_OR_CONFIG_STATUSES.has(st)) {
        throw createHttpError('Selected VPN configuration is not eligible for activation.', 403);
      }
      if (acc?.order_id) {
        linkedOrderIds.add(String(acc.order_id).trim());
      }
      if (acc?.uuid && String(acc.uuid).trim().toLowerCase() === normUuid) {
        canonicalUuid = String(acc.uuid).trim();
      }
      matchedOwnedCount += 1;
    }
  }

  // 2. Inspect matching rows in vpn_configs
  const { data: configs, error: configsErr } = await db
    .from('vpn_configs')
    .select('*')
    .ilike('uuid', normUuid);
  if (configsErr && !isOptionalTableMissingError(configsErr)) {
    throw configsErr;
  }

  if (Array.isArray(configs)) {
    for (const cfg of configs) {
      const rowUid = String(cfg?.user_id || '').trim().toLowerCase();
      const rowCustUid = String(cfg?.customer_uid || '').trim().toLowerCase();
      if (rowUid && rowCustUid && rowUid !== rowCustUid) {
        throw createHttpError('You do not have permission to select this VPN configuration.', 403);
      }
      if (!rowUid && !rowCustUid) {
        throw createHttpError('You do not have permission to select this VPN configuration.', 403);
      }
      if ((rowUid && rowUid !== uidNorm) || (rowCustUid && rowCustUid !== uidNorm)) {
        throw createHttpError('You do not have permission to select this VPN configuration.', 403);
      }
      const st = String(cfg?.status || 'active').trim().toLowerCase();
      if (isRowDeleted(cfg) || INELIGIBLE_ACCOUNT_OR_CONFIG_STATUSES.has(st)) {
        throw createHttpError('Selected VPN configuration is not eligible for activation.', 403);
      }
      if (cfg?.order_id) {
        linkedOrderIds.add(String(cfg.order_id).trim());
      }
      if (cfg?.uuid && String(cfg.uuid).trim().toLowerCase() === normUuid) {
        canonicalUuid = String(cfg.uuid).trim();
      }
      matchedOwnedCount += 1;
    }
  }

  // 3. Inspect matching orders directly referencing client_uuid + any order_ids referenced above
  const { data: directOrders, error: ordersErr } = await db
    .from('orders')
    .select('*')
    .ilike('client_uuid', normUuid);
  if (ordersErr) {
    throw ordersErr;
  }

  const allOrdersById = new Map<string, any>();
  if (Array.isArray(directOrders)) {
    for (const ord of directOrders) {
      const key = String(ord?.id ?? ord?.order_id ?? Math.random());
      allOrdersById.set(key, ord);
    }
  }

  for (const linkedOrderId of linkedOrderIds) {
    if (!linkedOrderId) continue;
    const isUuidOrderId = UUID_REGEX.test(linkedOrderId);
    const { data: byOrderIdRows, error: byOrderErr } = await db
      .from('orders')
      .select('*')
      .eq(isUuidOrderId ? 'id' : 'order_id', linkedOrderId);
    if (byOrderErr) {
      throw byOrderErr;
    }
    if (Array.isArray(byOrderIdRows)) {
      for (const ord of byOrderIdRows) {
        const key = String(ord?.id ?? ord?.order_id ?? Math.random());
        allOrdersById.set(key, ord);
      }
    }
  }

  for (const ord of allOrdersById.values()) {
    const ordCustId = String(ord?.customer_id || '').trim().toLowerCase();
    if (ordCustId && ordCustId !== uidNorm) {
      throw createHttpError('You do not have permission to select this VPN configuration.', 403);
    }

    const ordStatus = String(ord?.status || '').trim().toLowerCase();
    const ordPayStatus = String(ord?.payment_status || '').trim().toLowerCase();
    const ordProvStatus = String(ord?.provisioning_status || '').trim().toLowerCase();

    if (
      isRowDeleted(ord) ||
      INELIGIBLE_ORDER_STATUSES.has(ordStatus) ||
      INELIGIBLE_ORDER_PAYMENT_STATUSES.has(ordPayStatus) ||
      INELIGIBLE_ORDER_PROVISIONING_STATUSES.has(ordProvStatus)
    ) {
      throw createHttpError('Selected VPN configuration is not eligible for activation.', 403);
    }

    const ordClientUuid = String(ord?.client_uuid || '').trim().toLowerCase();
    const isProvisionallyActive =
      ordStatus === 'pending' &&
      ordProvStatus === 'provisional' &&
      Boolean(String(ord?.vless_url || '').trim());

    if (
      ordClientUuid === normUuid &&
      ordCustId === uidNorm &&
      (SELECTABLE_ORDER_STATUSES.has(ordStatus) || isProvisionallyActive)
    ) {
      matchedApprovedOrdersForUser += 1;
    }
  }

  if (matchedOwnedCount < 1 && matchedApprovedOrdersForUser < 1) {
    throw createHttpError('Selected VPN configuration was not found for your account.', 403);
  }

  // 4. Inspect vpn_entitlement_grants (reject revoked order grants without active replacement)
  const { data: grants, error: grantsErr } = await db
    .from('vpn_entitlement_grants')
    .select('*')
    .ilike('client_uuid', normUuid);
  if (grantsErr && !isOptionalTableMissingError(grantsErr)) {
    throw grantsErr;
  }

  if (Array.isArray(grants) && grants.length > 0) {
    let hasRevokedOrderGrant = false;
    let hasActiveOrderGrant = false;

    for (const grant of grants) {
      const grantUid = String(grant?.user_id || '').trim().toLowerCase();
      if (grantUid && grantUid !== uidNorm) {
        throw createHttpError('You do not have permission to select this VPN configuration.', 403);
      }
      const grantType = String(grant?.grant_type || '').trim().toLowerCase();
      const grantStatus = String(grant?.status || '').trim().toLowerCase();
      if (grantType === 'new_order') {
        if (grantStatus === 'revoked' || grantStatus === 'revoke_failed') {
          hasRevokedOrderGrant = true;
        } else if (grantStatus === 'verified' || grantStatus === 'provisional') {
          hasActiveOrderGrant = true;
        }
      }
    }

    if (hasRevokedOrderGrant && !hasActiveOrderGrant) {
      throw createHttpError('Selected VPN configuration has been revoked and cannot be activated.', 403);
    }
  }

  // 5. Inspect provisioning_operations (reject uncertain provisioning locks)
  const { data: provOps, error: provOpsErr } = await db
    .from('provisioning_operations')
    .select('*')
    .ilike('client_uuid', normUuid);
  if (provOpsErr && !isOptionalTableMissingError(provOpsErr)) {
    throw provOpsErr;
  }

  if (Array.isArray(provOps)) {
    for (const op of provOps) {
      if (String(op?.status || '').trim().toLowerCase() === 'uncertain') {
        throw createHttpError('Selected VPN configuration is pending verification and cannot be activated yet.', 403);
      }
    }
  }

  return canonicalUuid;
};

export const updateUserProfile = async (
  uid: string,
  data: any,
  deps?: UserServiceDeps
): Promise<any> => {
  const db = deps?.db || supabase;
  const cleanUid = String(uid || '').trim();
  if (!cleanUid) {
    throw createHttpError('Authenticated user ID is required.', 400);
  }

  const payload = data && typeof data === 'object' ? data : {};
  const hasActiveVpnField = payload.active_vpn_uuid !== undefined;
  const hasUuidField = payload.uuid !== undefined;
  const isVpnSelectionUpdate = hasActiveVpnField || hasUuidField;

  const rawSessionId = typeof payload.selection_session_id === 'string'
    ? payload.selection_session_id.trim().slice(0, 120)
    : '';
  const rawSeqNum = Number(payload.selection_seq);
  const selectionSeq =
    Number.isSafeInteger(rawSeqNum) && rawSeqNum > 0 ? rawSeqNum : null;
  const seqKey =
    isVpnSelectionUpdate && rawSessionId && selectionSeq !== null
      ? `${cleanUid.toLowerCase()}::${rawSessionId}`
      : '';

  // Record highest observed sequence synchronously before waiting on per-user lock
  // so any slower earlier request queued or in flight detects supersession immediately.
  if (seqKey && selectionSeq !== null) {
    const nowMs = Date.now();
    pruneSelectionSessionMap(nowMs);
    const existing = selectionSessionSeqMap.get(seqKey);
    if (existing && existing.maxSeq >= selectionSeq) {
      throw createHttpError(
        'Stale VPN selection request superseded by a newer selection.',
        409,
        'STALE_VPN_SELECTION_REQUEST'
      );
    }
    selectionSessionSeqMap.set(seqKey, { maxSeq: selectionSeq, updatedAt: nowMs });
  }

  const assertSelectionStillCurrent = () => {
    if (!isVpnSelectionUpdate) return;
    if (deps?.shouldAbort?.()) {
      throw createHttpError(
        'Request closed or timed out before saving VPN selection.',
        409,
        'SELECTION_REQUEST_ABORTED'
      );
    }
    if (seqKey && selectionSeq !== null) {
      const latest = selectionSessionSeqMap.get(seqKey);
      if (latest && latest.maxSeq > selectionSeq) {
        throw createHttpError(
          'Stale VPN selection request superseded by a newer selection.',
          409,
          'STALE_VPN_SELECTION_REQUEST'
        );
      }
    }
  };

  return withUserProfileLock(cleanUid, async () => {
    assertSelectionStillCurrent();

    const allowedData: any = {
      updated_at: new Date().toISOString(),
    };

    if (payload.full_name !== undefined) allowedData.full_name = String(payload.full_name || '').trim().slice(0, 120);
    if (payload.phone !== undefined) allowedData.phone = String(payload.phone || '').trim().slice(0, 40);
    if (payload.country !== undefined) allowedData.country = String(payload.country || '').trim().slice(0, 80);
    if (payload.address !== undefined) allowedData.address = String(payload.address || '').trim().slice(0, 300);
    if (payload.avatar_url !== undefined) allowedData.avatar_url = validateAvatarUrl(payload.avatar_url);

    if (isVpnSelectionUpdate) {
      const rawActive = payload.active_vpn_uuid;
      const rawUuid = payload.uuid;

      if (hasActiveVpnField && hasUuidField) {
        if (rawActive === null && rawUuid === null) {
          allowedData.active_vpn_uuid = null;
          allowedData.uuid = null;
        } else if (rawActive === null || rawUuid === null) {
          throw createHttpError('Conflicting active_vpn_uuid and uuid values.', 400);
        } else {
          if (typeof rawActive !== 'string' || typeof rawUuid !== 'string') {
            throw createHttpError('Invalid VPN configuration UUID.', 400);
          }
          const trimActive = rawActive.trim();
          const trimUuid = rawUuid.trim();
          if (!trimActive || !trimUuid) {
            throw createHttpError('Invalid VPN configuration UUID format.', 400);
          }
          if (trimActive.toLowerCase() !== trimUuid.toLowerCase()) {
            throw createHttpError('Conflicting active_vpn_uuid and uuid values.', 400);
          }
          const validatedUuid = await validateSelectableVpnUuidForUser(cleanUid, trimActive, db);
          allowedData.active_vpn_uuid = validatedUuid;
          allowedData.uuid = validatedUuid;
        }
      } else {
        const singleRaw = hasActiveVpnField ? rawActive : rawUuid;
        if (singleRaw === null) {
          allowedData.active_vpn_uuid = null;
          allowedData.uuid = null;
        } else {
          const validatedUuid = await validateSelectableVpnUuidForUser(cleanUid, singleRaw, db);
          allowedData.active_vpn_uuid = validatedUuid;
          allowedData.uuid = validatedUuid;
        }
      }
    }

    assertSelectionStillCurrent();

    const buildLegacySchemaFallbackData = (base: Record<string, any>, missingErr: any): Record<string, any> => {
      const fallback: Record<string, any> = { updated_at: base.updated_at };
      if (base.full_name !== undefined) fallback.full_name = base.full_name;
      if (base.phone !== undefined) fallback.phone = base.phone;
      if (base.uuid !== undefined && !isConfirmedMissingColumnError(missingErr, 'uuid')) {
        fallback.uuid = base.uuid;
      }
      if (
        base.active_vpn_uuid !== undefined &&
        !isConfirmedMissingColumnError(missingErr, 'active_vpn_uuid')
      ) {
        fallback.active_vpn_uuid = base.active_vpn_uuid;
      }
      return fallback;
    };

    const { data: updated, error } = await db
      .from('profiles')
      .update(allowedData)
      .eq('id', cleanUid)
      .select()
      .maybeSingle();

    if (error) {
      if (isPermissionDeniedError(error)) {
        throw createHttpError(error.message || 'Permission denied updating profile.', 403);
      }

      if (isConfirmedMissingColumnError(error)) {
        console.warn('[userService] Database schema pending migration for profile columns:', error.message);
        const fallbackData = buildLegacySchemaFallbackData(allowedData, error);
        const retry = await db.from('profiles').update(fallbackData).eq('id', cleanUid).select().maybeSingle();
        if (retry.error) {
          if (isPermissionDeniedError(retry.error)) {
            throw createHttpError(retry.error.message || 'Permission denied updating profile.', 403);
          }
          throw retry.error;
        }
        if (retry.data) {
          return { ...retry.data, ...fallbackData };
        }
        // Fall through only if 0 rows matched
      } else {
        throw error;
      }
    }

    if (updated) {
      return updated;
    }

    assertSelectionStillCurrent();

    // Only reached when 0 existing profile rows matched the UPDATE (missing profile row)
    const { data: upserted, error: upsertErr } = await db
      .from('profiles')
      .upsert({ id: cleanUid, ...allowedData }, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (upsertErr) {
      if (isPermissionDeniedError(upsertErr)) {
        throw createHttpError(upsertErr.message || 'Permission denied updating profile.', 403);
      }
      if (isConfirmedMissingColumnError(upsertErr)) {
        const fallbackData = { id: cleanUid, ...buildLegacySchemaFallbackData(allowedData, upsertErr) };
        const retryUpsert = await db
          .from('profiles')
          .upsert(fallbackData, { onConflict: 'id' })
          .select()
          .maybeSingle();
        if (retryUpsert.error) {
          if (isPermissionDeniedError(retryUpsert.error)) {
            throw createHttpError(retryUpsert.error.message || 'Permission denied updating profile.', 403);
          }
          throw retryUpsert.error;
        }
        return retryUpsert.data ? { ...retryUpsert.data, ...fallbackData } : fallbackData;
      }
      throw upsertErr;
    }

    return upserted;
  });
};
