import { Response, NextFunction } from 'express';
import { supabaseAdmin, supabasePublic, isServiceRoleClientAvailable } from '../../lib/supabase.js';
import { AuthRequest } from '../../types/interfaces.js';

const verifiedTokenCache = new Map<string, { authUser: any; expiresAt: number }>();
const TOKEN_CACHE_TTL_MS = 45 * 1000;

interface LiveAuthVerificationRecord {
  token: string;
  userId: string;
  email: string;
  authClient: any;
  verifiedAtMs: number;
  jwtExpMs: number | null;
}

// Module-private WeakMap: cannot be forged via request properties or JSON payloads.
const liveAuthVerificationByRequest = new WeakMap<AuthRequest, LiveAuthVerificationRecord>();
const LIVE_VERIFICATION_REQUEST_WINDOW_MS = 5000;

export const recordLiveAuthVerification = (
  req: AuthRequest,
  record: LiveAuthVerificationRecord
): void => {
  liveAuthVerificationByRequest.set(req, record);
};

export const getLiveAuthVerification = (
  req: AuthRequest,
  expectedToken: string,
  expectedAuthClient: any,
  nowMs: number = Date.now()
): { userId: string; email: string } | null => {
  const entry = liveAuthVerificationByRequest.get(req);
  if (!entry) return null;
  if (entry.token !== expectedToken) return null;
  if (entry.authClient !== expectedAuthClient) return null;
  if (nowMs - entry.verifiedAtMs > LIVE_VERIFICATION_REQUEST_WINDOW_MS) return null;
  if (entry.jwtExpMs !== null && entry.jwtExpMs <= nowMs) return null;
  if (!entry.userId) return null;
  return { userId: entry.userId, email: entry.email };
};

export const isPrivilegedRole = (role?: string): boolean => {
  const norm = String(role || '').toLowerCase().trim();
  return norm === 'admin' || norm === 'super_admin';
};

export const getJwtExpirationMs = (token: string): number | null => {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadB64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (payloadB64.length % 4)) % 4;
    const decoded = Buffer.from(payloadB64 + '='.repeat(padLen), 'base64').toString('utf8');
    const payload = JSON.parse(decoded);
    if (typeof payload?.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
    return null;
  } catch {
    return null;
  }
};

export const extractBearerToken = (req: AuthRequest): string | null => {
  const authHeader =
    req.headers?.authorization ||
    (req.headers as any)?.Authorization ||
    (typeof req.header === 'function' ? req.header('Authorization') : undefined);
  if (!authHeader || !String(authHeader).startsWith('Bearer ')) {
    return null;
  }
  const token = String(authHeader).slice(7).trim();
  if (!token || token.split('.').length !== 3) {
    return null;
  }
  return token;
};

/**
 * Authoritatively resolves a user's role strictly from protected `public.profiles.role`
 * using `supabaseAdmin` (service_role).
 * - Never trusts `user_metadata.role` or hardcoded emails.
 * - Never falls back to legacy `user_roles`, `users`, or anon `supabase`.
 * - Never caches privilege decisions across requests; fails closed to 'customer'.
 */
export const resolveUserRoleFromDb = async (
  uid: string,
  adminDb: any = supabaseAdmin
): Promise<string> => {
  if (!uid || !isServiceRoleClientAvailable(adminDb)) return 'customer';

  try {
    const { data: profileData, error } = await adminDb
      .from('profiles')
      .select('role')
      .eq('id', uid)
      .maybeSingle();

    if (error || !profileData?.role) {
      return 'customer';
    }

    const normalized = String(profileData.role).toLowerCase().trim();
    return normalized || 'customer';
  } catch (err: any) {
    console.warn('[AuthMiddleware] Database role lookup warning:', err?.message || err);
    return 'customer';
  }
};

export const isUserAdminInDb = async (
  uid?: string,
  adminDb: any = supabaseAdmin
): Promise<boolean> => {
  if (!uid) return false;
  const role = await resolveUserRoleFromDb(uid, adminDb);
  return isPrivilegedRole(role);
};

export const invalidateUserRoleCache = (_uid?: string): void => {
  // Privilege decisions are never cached; clearing token cache guarantees immediate session revocation.
  verifiedTokenCache.clear();
};

export const verifyAccessTokenLive = async (
  token: string,
  authClient: any = supabasePublic
): Promise<any> => {
  const expMs = getJwtExpirationMs(token);
  if (expMs !== null && expMs <= Date.now()) {
    verifiedTokenCache.delete(token);
    const expErr: any = new Error('TOKEN_EXPIRED');
    expErr.code = 'TOKEN_EXPIRED';
    throw expErr;
  }

  const authResult = await Promise.race([
    authClient.auth.getUser(token),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('AUTH_SERVICE_TIMEOUT')), 5000)
    ),
  ]);

  const { data, error } = authResult || {};
  const user = data?.user;
  if (error || !user || !user.id) {
    verifiedTokenCache.delete(token);
    const invErr: any = new Error('TOKEN_INVALID');
    invErr.code = 'TOKEN_INVALID';
    throw invErr;
  }

  return user;
};

export interface AuthMiddlewareDeps {
  authClient: any;
  adminDb: any;
  tokenCache?: Map<string, { authUser: any; expiresAt: number }>;
  tokenCacheTtlMs?: number;
}

export const createAuthMiddleware = (deps?: Partial<AuthMiddlewareDeps>) => {
  const authClient = deps?.authClient !== undefined ? deps.authClient : supabasePublic;
  const adminDb = deps?.adminDb !== undefined ? deps.adminDb : supabaseAdmin;
  const tokenCache = deps?.tokenCache || verifiedTokenCache;
  const ttlMs = deps?.tokenCacheTtlMs ?? TOKEN_CACHE_TTL_MS;

  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader =
      req.headers?.authorization ||
      (req.headers as any)?.Authorization ||
      (typeof req.header === 'function' ? req.header('Authorization') : undefined);

    if (!authHeader || !String(authHeader).startsWith('Bearer ')) {
      res.status(401).json({ error: 'Unauthorized: No token provided' });
      return;
    }

    const token = String(authHeader).slice(7).trim();
    if (!token || token.split('.').length !== 3) {
      res.status(401).json({ error: 'Unauthorized: Malformed token' });
      return;
    }

    const now = Date.now();
    const jwtExpMs = getJwtExpirationMs(token);
    if (jwtExpMs !== null && jwtExpMs <= now) {
      tokenCache.delete(token);
      res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
      return;
    }

    const cached = tokenCache.get(token);
    if (cached && cached.expiresAt > now) {
      const freshRole = await resolveUserRoleFromDb(cached.authUser.id, adminDb);
      if (!isPrivilegedRole(freshRole)) {
        // Cached customer tokens are NOT recorded as live-verified for privileged adminMiddleware.
        req.user = {
          ...cached.authUser,
          uid: cached.authUser.id,
          email: cached.authUser.email || '',
          role: freshRole,
        };
        next();
        return;
      }
      // Privileged users must NEVER use cached authentication; purge and verify live.
      tokenCache.delete(token);
    }

    try {
      const user = await verifyAccessTokenLive(token, authClient);
      const dbRole = await resolveUserRoleFromDb(user.id, adminDb);

      const userObj = {
        ...user,
        uid: user.id,
        email: user.email || '',
        role: dbRole,
      };

      recordLiveAuthVerification(req, {
        token,
        userId: user.id,
        email: user.email || '',
        authClient,
        verifiedAtMs: Date.now(),
        jwtExpMs,
      });

      if (!isPrivilegedRole(dbRole)) {
        if (tokenCache.size > 500) {
          tokenCache.clear();
        }
        const boundedExpiry =
          jwtExpMs !== null ? Math.min(now + ttlMs, jwtExpMs) : now + ttlMs;
        if (boundedExpiry > now) {
          tokenCache.set(token, { authUser: user, expiresAt: boundedExpiry });
        }
      } else {
        tokenCache.delete(token);
      }

      req.user = userObj;
      next();
    } catch (error: any) {
      if (error?.message === 'AUTH_SERVICE_TIMEOUT') {
        console.error('[AuthMiddleware] Supabase token verification timed out.');
        res.status(503).json({ error: 'Authentication service temporarily unavailable. Please retry.' });
        return;
      }

      res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
    }
  };
};

export const authMiddleware = createAuthMiddleware();
