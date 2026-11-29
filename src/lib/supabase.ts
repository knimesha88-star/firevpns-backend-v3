import { createClient, SupabaseClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://pqjgtjiqxltymnbdgxwc.supabase.co';
const DEFAULT_PUBLIC_ANON_KEY = 'sb_publishable_yUbm1pnfUsJy0GeUHXtYGA_iu9XRdSb';

const SERVICE_ROLE_CLIENT_MARKER = Symbol.for('firevpns.supabase.service_role_client');
const PUBLIC_OR_SCOPED_CLIENT_MARKER = Symbol.for('firevpns.supabase.public_or_scoped_client');
const SERVICE_ROLE_UNAVAILABLE_MARKER = Symbol.for('firevpns.supabase.service_role_unavailable');
const SANITIZED_UNAVAILABLE_MESSAGE = 'Privileged database client is unavailable.';
const DEFAULT_PRIVILEGE_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_PRIVILEGE_PROBE_TIMEOUT_MS = 5000;

export interface ServiceRoleVerificationResult {
  ok: boolean;
  mode: 'rpc_and_auth_admin' | 'profiles_head_and_auth_admin' | 'unavailable';
  reason?: string;
  verifiedAt?: number;
}

const verifiedServiceRoleCache = new WeakMap<
  object,
  { result: ServiceRoleVerificationResult; expiresAt: number }
>();
const inFlightServiceRoleVerifications = new WeakMap<
  object,
  Promise<ServiceRoleVerificationResult>
>();

const tagClient = (client: any, marker: symbol): void => {
  if (!client || typeof client !== 'object') return;
  try {
    Object.defineProperty(client, marker, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  } catch {
    client[marker] = true;
  }
};

const fetchWithTimeout: typeof fetch = (input, init) => {
  const timeoutSignal = AbortSignal.timeout(15000);
  const signal = init?.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return fetch(input, { ...init, signal });
};

const decodeJwtPayload = (token: string): Record<string, any> | null => {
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
};

/**
 * Validates that a candidate key has valid Supabase service-role / secret key format,
 * is not an anon/publishable key, and (for legacy JWT keys) is not expired.
 */
export const isValidServiceRoleKey = (
  candidate?: string | null,
  knownPublicKeys: Array<string | undefined | null> = [],
  nowMs: number = Date.now()
): boolean => {
  const key = String(candidate || '').trim();
  if (!key || key.length < 20) return false;

  // Explicitly reject Supabase publishable keys
  if (key.startsWith('sb_publishable_')) return false;

  // Reject any key matching configured or default anon/publishable keys
  const normalizedPublicKeys = new Set(
    [DEFAULT_PUBLIC_ANON_KEY, ...knownPublicKeys]
      .map((k) => String(k || '').trim())
      .filter(Boolean)
  );
  if (normalizedPublicKeys.has(key)) return false;

  // Support modern Supabase secret keys (sb_secret_*)
  if (key.startsWith('sb_secret_')) {
    return key.length >= 24;
  }

  // Legacy Supabase JWT keys must carry role === 'service_role' and must not be expired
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
};

export const isRealSupabaseClientShape = (client: any): boolean => {
  if (!client || typeof client !== 'object') return false;
  return (
    'supabaseUrl' in client ||
    'supabaseKey' in client ||
    'rest' in client
  );
};

export const createUnavailableServiceRoleClient = (): SupabaseClient<any, any, any> => {
  const unavailableError = {
    code: 'SERVICE_ROLE_UNAVAILABLE',
    message: SANITIZED_UNAVAILABLE_MESSAGE,
    details: null,
    hint: null,
  };
  const unavailableResponse = { data: null, error: unavailableError };

  const makeQueryBuilder = (): any => {
    const builder: any = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === SERVICE_ROLE_UNAVAILABLE_MARKER) return true;
          if (prop === 'then') {
            return (resolve: (val: any) => any) => Promise.resolve(unavailableResponse).then(resolve);
          }
          if (prop === 'maybeSingle' || prop === 'single') {
            return async () => unavailableResponse;
          }
          return () => builder;
        },
      }
    );
    return builder;
  };

  const storageBucketStub = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === SERVICE_ROLE_UNAVAILABLE_MARKER) return true;
        return async () => unavailableResponse;
      },
    }
  );

  const unavailableClient: any = {
    from: () => makeQueryBuilder(),
    schema: () => ({ from: () => makeQueryBuilder(), rpc: async () => unavailableResponse }),
    rpc: async () => unavailableResponse,
    storage: {
      getBucket: async () => unavailableResponse,
      createBucket: async () => unavailableResponse,
      updateBucket: async () => unavailableResponse,
      deleteBucket: async () => unavailableResponse,
      listBuckets: async () => unavailableResponse,
      from: () => storageBucketStub,
    },
    auth: {
      getUser: async () => ({ data: { user: null }, error: unavailableError }),
      admin: new Proxy(
        {},
        {
          get() {
            return async () => unavailableResponse;
          },
        }
      ),
    },
  };

  tagClient(unavailableClient, SERVICE_ROLE_UNAVAILABLE_MARKER);
  return unavailableClient as SupabaseClient<any, any, any>;
};

/**
 * Positive-marker check verifying a client is an authorized service-role client
 * (and NEVER an unavailable proxy, supabasePublic, user-scoped client, or untagged anon SupabaseClient).
 */
export const isServiceRoleClientAvailable = (client: any = supabaseAdmin): boolean => {
  if (!client || typeof client !== 'object') return false;
  if (client[SERVICE_ROLE_UNAVAILABLE_MARKER] === true) return false;
  if (client[PUBLIC_OR_SCOPED_CLIENT_MARKER] === true) return false;
  if (client[SERVICE_ROLE_CLIENT_MARKER] === true) return true;
  if (isRealSupabaseClientShape(client)) return false;
  return typeof client.from === 'function';
};

export const requireServiceRoleClient = (
  _context?: string,
  client: any = supabaseAdmin
): SupabaseClient<any, any, any> => {
  if (!isServiceRoleClientAvailable(client)) {
    throw new Error(SANITIZED_UNAVAILABLE_MESSAGE);
  }
  return client as SupabaseClient<any, any, any>;
};

const isMissingRpcError = (error: any): boolean => {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase().trim();
  const msg = String(error.message || '').toLowerCase();
  return (
    code === 'PGRST202' ||
    code === '42883' ||
    msg.includes('could not find the function') ||
    (msg.includes('function') && msg.includes('does not exist'))
  );
};

/**
 * Performs strictly READ-ONLY live verification that a service-role client holds
 * genuine active Supabase service-role privileges without modifying any data:
 *  1. Rejects unavailable, public, user-scoped, or untagged clients immediately.
 *  2. Executes read-only GoTrue Auth Admin probe: auth.admin.listUsers({ page: 1, perPage: 1 }).
 *     Anon, authenticated, revoked, and forged keys fail this check with 401/403.
 *  3. Executes read-only PostgREST probe:
 *     - Post-migration: calls STABLE read-only RPC _ec_verify_service_role_readonly()
 *       and verifies ok === true && is_trusted_actor === true && db_role === 'service_role'.
 *     - Pre-migration fallback (only when RPC is absent with PGRST202/42883): executes
 *       read-only HEAD query on public.profiles (count: exact, head: true, limit 1).
 * Never mutates production data and never exposes secret keys in errors.
 */
export const verifyServiceRolePrivilegesReadOnly = async (
  client: any = supabaseAdmin,
  options?: {
    forceRefresh?: boolean;
    timeoutMs?: number;
    cacheTtlMs?: number;
  }
): Promise<ServiceRoleVerificationResult> => {
  if (!isServiceRoleClientAvailable(client)) {
    return {
      ok: false,
      mode: 'unavailable',
      reason: SANITIZED_UNAVAILABLE_MESSAGE,
    };
  }

  const now = Date.now();
  const forceRefresh = Boolean(options?.forceRefresh);
  const timeoutMs = Math.max(250, options?.timeoutMs ?? DEFAULT_PRIVILEGE_PROBE_TIMEOUT_MS);
  const cacheTtlMs = Math.max(0, options?.cacheTtlMs ?? DEFAULT_PRIVILEGE_CACHE_TTL_MS);

  if (!forceRefresh && cacheTtlMs > 0) {
    const cached = verifiedServiceRoleCache.get(client);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
  }

  if (!forceRefresh) {
    const inFlight = inFlightServiceRoleVerifications.get(client);
    if (inFlight) {
      return inFlight;
    }
  }

  const probePromise = (async (): Promise<ServiceRoleVerificationResult> => {
    try {
      const executeProbes = async (): Promise<ServiceRoleVerificationResult> => {
        // Probe 1 (Read-only GET): GoTrue Auth Admin requires genuine active service_role key
        if (typeof client.auth?.admin?.listUsers !== 'function') {
          return {
            ok: false,
            mode: 'unavailable',
            reason: SANITIZED_UNAVAILABLE_MESSAGE,
          };
        }

        const authAdminRes = await client.auth.admin.listUsers({ page: 1, perPage: 1 });
        if (authAdminRes?.error || !Array.isArray(authAdminRes?.data?.users)) {
          return {
            ok: false,
            mode: 'unavailable',
            reason: SANITIZED_UNAVAILABLE_MESSAGE,
          };
        }

        // Probe 2 (Read-only RPC / HEAD): Verify database-layer service_role execution context
        if (typeof client.rpc === 'function') {
          const rpcRes = await client.rpc('_ec_verify_service_role_readonly');
          if (!rpcRes?.error) {
            const payload = rpcRes?.data;
            const trusted =
              payload &&
              typeof payload === 'object' &&
              payload.ok === true &&
              payload.is_trusted_actor === true &&
              String(payload.db_role || '').toLowerCase().trim() === 'service_role';
            if (trusted) {
              return {
                ok: true,
                mode: 'rpc_and_auth_admin',
                verifiedAt: Date.now(),
              };
            }
            return {
              ok: false,
              mode: 'unavailable',
              reason: SANITIZED_UNAVAILABLE_MESSAGE,
            };
          }

          if (!isMissingRpcError(rpcRes.error)) {
            return {
              ok: false,
              mode: 'unavailable',
              reason: SANITIZED_UNAVAILABLE_MESSAGE,
            };
          }
        }

        // Pre-migration fallback (only when _ec_verify_service_role_readonly is not yet installed):
        // strictly read-only HEAD check on public.profiles with zero rows returned and zero writes.
        if (typeof client.from !== 'function') {
          return {
            ok: false,
            mode: 'unavailable',
            reason: SANITIZED_UNAVAILABLE_MESSAGE,
          };
        }

        const profilesHeadRes = await client
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .limit(1);

        if (profilesHeadRes?.error) {
          return {
            ok: false,
            mode: 'unavailable',
            reason: SANITIZED_UNAVAILABLE_MESSAGE,
          };
        }

        return {
          ok: true,
          mode: 'profiles_head_and_auth_admin',
          verifiedAt: Date.now(),
        };
      };

      const result = await Promise.race<ServiceRoleVerificationResult>([
        executeProbes(),
        new Promise<ServiceRoleVerificationResult>((resolve) =>
          setTimeout(
            () =>
              resolve({
                ok: false,
                mode: 'unavailable',
                reason: SANITIZED_UNAVAILABLE_MESSAGE,
              }),
            timeoutMs
          )
        ),
      ]);

      if (result.ok && cacheTtlMs > 0) {
        verifiedServiceRoleCache.set(client, {
          result,
          expiresAt: Date.now() + cacheTtlMs,
        });
      } else if (!result.ok) {
        verifiedServiceRoleCache.delete(client);
      }

      return result;
    } catch {
      verifiedServiceRoleCache.delete(client);
      return {
        ok: false,
        mode: 'unavailable',
        reason: SANITIZED_UNAVAILABLE_MESSAGE,
      };
    } finally {
      inFlightServiceRoleVerifications.delete(client);
    }
  })();

  inFlightServiceRoleVerifications.set(client, probePromise);
  return probePromise;
};

export const resetServiceRoleVerificationCacheForTests = (client?: object): void => {
  if (client) {
    verifiedServiceRoleCache.delete(client);
    inFlightServiceRoleVerifications.delete(client);
  }
};

export const createSupabaseClients = (
  env: Record<string, string | undefined> = process.env,
  options?: { fetchFn?: typeof fetch }
) => {
  const url = String(env.VITE_SUPABASE_URL || env.SUPABASE_URL || DEFAULT_SUPABASE_URL).trim();
  const publicAnonKey = String(
    env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || DEFAULT_PUBLIC_ANON_KEY
  ).trim();
  const candidateServiceKey = String(
    env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || ''
  ).trim();
  const activeFetch = options?.fetchFn || fetchWithTimeout;

  const hasValidServiceRoleKey = isValidServiceRoleKey(candidateServiceKey, [
    env.VITE_SUPABASE_ANON_KEY,
    env.SUPABASE_ANON_KEY,
    DEFAULT_PUBLIC_ANON_KEY,
  ]);

  const publicClient = createClient(url, publicAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: activeFetch,
    },
  });
  tagClient(publicClient, PUBLIC_OR_SCOPED_CLIENT_MARKER);

  const adminClient = hasValidServiceRoleKey
    ? createClient(url, candidateServiceKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
        global: {
          fetch: activeFetch,
        },
      })
    : createUnavailableServiceRoleClient();

  if (hasValidServiceRoleKey) {
    tagClient(adminClient, SERVICE_ROLE_CLIENT_MARKER);
  }

  const getScopedClient = (token?: string) => {
    if (hasValidServiceRoleKey) {
      return adminClient;
    }
    const cleanToken = String(token || '').trim();
    if (!cleanToken) {
      return adminClient;
    }
    const scopedClient = createClient(url, publicAnonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
      global: {
        fetch: activeFetch,
        headers: {
          Authorization: `Bearer ${cleanToken}`,
        },
      },
    });
    tagClient(scopedClient, PUBLIC_OR_SCOPED_CLIENT_MARKER);
    return scopedClient;
  };

  return {
    supabaseUrl: url,
    isServiceRoleConfigured: hasValidServiceRoleKey,
    supabasePublic: publicClient,
    supabaseAdmin: adminClient,
    supabase: adminClient,
    getSupabaseClient: getScopedClient,
    getAuthenticatedSupabase: getScopedClient,
    getPublicSupabaseClient: () => publicClient,
  };
};

const defaultClients = createSupabaseClients(process.env);

export const isServiceRoleConfigured = defaultClients.isServiceRoleConfigured;
export const supabasePublic = defaultClients.supabasePublic;
// Backend Service Role Supabase Client for privileged database reads and writes.
// Never silently falls back to the anon/publishable key when service-role credentials are missing or invalid.
export const supabaseAdmin = defaultClients.supabaseAdmin;
export const supabase = defaultClients.supabase;
export const getSupabaseClient = defaultClients.getSupabaseClient;
export const getAuthenticatedSupabase = defaultClients.getAuthenticatedSupabase;
export const getPublicSupabaseClient = defaultClients.getPublicSupabaseClient;
