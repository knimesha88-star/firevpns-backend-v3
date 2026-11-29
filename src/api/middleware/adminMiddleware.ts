import { Response, NextFunction } from 'express';
import {
  supabaseAdmin,
  supabasePublic,
  isServiceRoleClientAvailable,
  isRealSupabaseClientShape,
  verifyServiceRolePrivilegesReadOnly,
  ServiceRoleVerificationResult,
} from '../../lib/supabase.js';
import { AuthRequest } from '../../types/interfaces.js';
import {
  extractBearerToken,
  getLiveAuthVerification,
  getJwtExpirationMs,
  isUserAdminInDb,
  recordLiveAuthVerification,
  verifyAccessTokenLive,
} from './authMiddleware.js';

export interface AdminMiddlewareDeps {
  authClient: any;
  adminDb: any;
  verifyServiceRole?: (client: any) => Promise<ServiceRoleVerificationResult>;
}

export const createAdminMiddleware = (deps?: Partial<AdminMiddlewareDeps>) => {
  const authClient = deps?.authClient !== undefined ? deps.authClient : supabasePublic;
  const adminDb = deps?.adminDb !== undefined ? deps.adminDb : supabaseAdmin;
  const verifyServiceRole = deps?.verifyServiceRole;

  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      // STRICT REQUIREMENT: Privileged routes MUST always present a valid Bearer token
      // in the Authorization header. NEVER authorize based solely on req.user.
      const bearerToken = extractBearerToken(req);
      if (!bearerToken) {
        res.status(401).json({ error: 'Unauthorized: Valid authentication token required' });
        return;
      }

      let verifiedUserId: string | null = null;
      let verifiedEmail = '';
      let liveUserObj: any = null;

      // Reuse same-request live verification ONLY from module-private WeakMap
      // (strictly matching this exact request object, Bearer token, and authClient).
      const existingLive = getLiveAuthVerification(req, bearerToken, authClient);
      if (existingLive) {
        verifiedUserId = existingLive.userId;
        verifiedEmail = existingLive.email;
      } else {
        try {
          liveUserObj = await verifyAccessTokenLive(bearerToken, authClient);
          if (!liveUserObj?.id) {
            res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
            return;
          }
          verifiedUserId = String(liveUserObj.id);
          verifiedEmail = String(liveUserObj.email || '');
          recordLiveAuthVerification(req, {
            token: bearerToken,
            userId: verifiedUserId,
            email: verifiedEmail,
            authClient,
            verifiedAtMs: Date.now(),
            jwtExpMs: getJwtExpirationMs(bearerToken),
          });
        } catch (authErr: any) {
          if (authErr?.message === 'AUTH_SERVICE_TIMEOUT') {
            res.status(503).json({ error: 'Authentication service temporarily unavailable. Please retry.' });
            return;
          }
          res.status(401).json({ error: 'Unauthorized: Invalid or expired token' });
          return;
        }
      }

      // If req.user was populated upstream, its UID MUST strictly match the live-verified token subject.
      if (req.user?.uid && req.user.uid !== verifiedUserId) {
        res.status(401).json({ error: 'Unauthorized: Token identity mismatch' });
        return;
      }

      if (!isServiceRoleClientAvailable(adminDb)) {
        console.error('[AdminMiddleware] Privileged database client is unavailable; denying admin access.');
        res.status(403).json({ error: 'Forbidden: Admin access required' });
        return;
      }

      // Verify genuine active service-role privileges without modifying data for real Supabase clients
      // (or whenever a custom verifier is injected).
      if (verifyServiceRole || isRealSupabaseClientShape(adminDb)) {
        const privCheck = await (verifyServiceRole
          ? verifyServiceRole(adminDb)
          : verifyServiceRolePrivilegesReadOnly(adminDb));
        if (!privCheck?.ok) {
          console.error('[AdminMiddleware] Service-role privilege verification failed; denying admin access.');
          res.status(403).json({ error: 'Forbidden: Admin access required' });
          return;
        }
      }

      const isAdmin = await isUserAdminInDb(verifiedUserId, adminDb);
      if (!isAdmin) {
        res.status(403).json({ error: 'Forbidden: Admin access required' });
        return;
      }

      if (!req.user || !req.user.uid) {
        req.user = {
          ...(liveUserObj || {}),
          uid: verifiedUserId,
          email: verifiedEmail,
          role: 'admin',
        };
      }
      req.admin = true;
      next();
    } catch {
      res.status(403).json({ error: 'Forbidden: Admin access required' });
    }
  };
};

export const adminMiddleware = createAdminMiddleware();
