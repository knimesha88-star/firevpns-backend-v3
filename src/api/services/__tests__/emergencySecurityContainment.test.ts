import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { createClient as createRawSupabaseClient } from '@supabase/supabase-js';

import {
  validateXuiPanelUrl,
  canonicalizeXuiPanelUrl,
  isSameTrustedPanelDestination,
  sanitizeUrlForLog,
  sanitizeLogMessage,
  resolveBoundXuiConfigFromSettingsData,
  getXuiConfig,
  getMaskedXuiSettings,
  resolveDiagnosticXuiConfigReadOnly,
  getXuiAuthHeaders,
  testApiConnection,
  resetXuiServiceCachesForTests,
} from '../xuiService.js';
import * as xuiService from '../xuiService.js';
import {
  resolveBoundStoredXuiSecret,
  createXuiControllerHandlers,
} from '../../controllers/xuiController.js';
import {
  resolveUserRoleFromDb,
  isUserAdminInDb,
  createAuthMiddleware,
} from '../../middleware/authMiddleware.js';
import { createAdminMiddleware } from '../../middleware/adminMiddleware.js';
import {
  isValidServiceRoleKey,
  createSupabaseClients,
  isServiceRoleClientAvailable,
  requireServiceRoleClient,
  verifyServiceRolePrivilegesReadOnly,
  resetServiceRoleVerificationCacheForTests,
} from '../../../lib/supabase.js';

function makeJwtWithExp(expOffsetSeconds: number, sub = 'user-1'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      exp: Math.floor(Date.now() / 1000) + expOffsetSeconds,
    })
  ).toString('base64url');
  return `${header}.${payload}.synthetic-sig`;
}

function makeMockDb(settingsDoc: any, settingsErr: any = null, profileByUid?: Record<string, any>) {
  return {
    from(table: string) {
      let eqKey = '';
      let eqVal = '';
      const builder: any = {
        select() {
          return builder;
        },
        eq(col: string, val: any) {
          eqKey = col;
          eqVal = val;
          return builder;
        },
        abortSignal() {
          return builder;
        },
        maybeSingle: async () => {
          if (table === 'settings') {
            if (settingsErr) return { data: null, error: settingsErr };
            return { data: settingsDoc ? { id: 'xui', data: settingsDoc } : null, error: null };
          }
          if (table === 'profiles') {
            if (profileByUid && profileByUid[eqVal] instanceof Error) {
              throw profileByUid[eqVal];
            }
            if (profileByUid && profileByUid[eqVal]?.__error) {
              return { data: null, error: profileByUid[eqVal].__error };
            }
            const row = profileByUid && eqKey === 'id' ? profileByUid[eqVal] ?? null : null;
            return { data: row, error: null };
          }
          // Even if queried, stale tables should NOT be queried by hardened backend
          if (table === 'user_roles' || table === 'users') {
            throw new Error(`FORBIDDEN_STALE_ROLE_TABLE_QUERY:${table}`);
          }
          return { data: null, error: null };
        },
        upsert: async () => ({ data: null, error: null }),
        delete: () => builder,
      };
      return builder;
    },
  };
}

function createMockRes() {
  const state: { statusCode: number; body: any } = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: any) {
      state.body = payload;
      return res;
    },
  };
  return { res, state };
}

async function startServer(app: express.Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('EC-1: URL validation rejects embedded credentials, queries, and fragments; destination binding canonicalizes safely', () => {
  assert.throws(
    () => validateXuiPanelUrl('https://admin:secret@panel.example.com:2053/panel'),
    /embedded credentials/i
  );
  assert.throws(
    () => validateXuiPanelUrl('https://panel.example.com:2053/panel?token=abc'),
    /query parameters or fragments/i
  );
  assert.throws(
    () => validateXuiPanelUrl('https://panel.example.com:2053/panel#frag'),
    /query parameters or fragments/i
  );

  assert.equal(
    canonicalizeXuiPanelUrl('https://PANEL.Example.COM:443/custom/panel/'),
    'https://panel.example.com:443/custom'
  );
  assert.equal(
    isSameTrustedPanelDestination(
      'https://panel.example.com:2053/panel/',
      'https://PANEL.example.com:2053'
    ),
    true
  );
  assert.equal(
    isSameTrustedPanelDestination(
      'https://attacker.example.com:2053/panel',
      'https://panel.example.com:2053/panel'
    ),
    false
  );
  assert.equal(
    isSameTrustedPanelDestination(
      'https://panel.example.com:8443/panel',
      'https://panel.example.com:2053/panel'
    ),
    false
  );
});

test('EC-2: Missing panel provenance NEVER combines DB-stored secret with env panelUrl (or DB panelUrl with env secret)', async () => {
  const origUrl = process.env.XUI_PANEL_URL;
  const origToken = process.env.XUI_API_TOKEN;
  const origPass = process.env.XUI_PASSWORD;
  process.env.XUI_PANEL_URL = 'https://env-panel.example.com:2053/panel';
  process.env.XUI_API_TOKEN = 'SYNTH_ENV_SECRET_TOKEN';
  process.env.XUI_PASSWORD = '';
  resetXuiServiceCachesForTests();

  try {
    // Case A: DB secret present WITHOUT DB panelUrl -> MUST fail closed everywhere
    const orphanSecretDb = makeMockDb({ apiToken: 'SYNTH_DB_SECRET_WITHOUT_URL', username: 'admin' });

    const boundRes = resolveBoundXuiConfigFromSettingsData({ apiToken: 'SYNTH_DB_SECRET_WITHOUT_URL' });
    assert.equal(boundRes.ok, false);

    await assert.rejects(
      () => getXuiConfig(true, { dbClient: orphanSecretDb }),
      /missing a bound panel URL|destination provenance/i
    );

    const diagRes = await resolveDiagnosticXuiConfigReadOnly({
      dbClient: orphanSecretDb,
      bypassWarmCache: true,
    });
    assert.equal(diagRes.ok, false);
    assert.equal(diagRes.errorCode, 'panel_config_unavailable');

    const maskedOrphan = await getMaskedXuiSettings({ dbClient: orphanSecretDb });
    assert.equal(maskedOrphan.panelUrl, '');
    assert.equal(maskedOrphan.hasPassword, false);

    await assert.rejects(
      () => resolveBoundStoredXuiSecret('https://env-panel.example.com:2053/panel', 'test', orphanSecretDb),
      /lack a bound panel URL/i
    );

    // Case B: DB panelUrl present WITHOUT DB secret -> MUST NOT pull env secret
    const dbUrlNoSecret = makeMockDb({ panelUrl: 'https://db-panel.example.com:2053/panel', username: 'admin' });
    const cfgDbUrlOnly = await getXuiConfig(true, { dbClient: dbUrlNoSecret });
    assert.equal(cfgDbUrlOnly.panelUrl, 'https://db-panel.example.com:2053/panel');
    assert.equal(cfgDbUrlOnly.password, '');
    assert.equal(cfgDbUrlOnly.apiToken, '');

    await assert.rejects(
      () => resolveBoundStoredXuiSecret('https://db-panel.example.com:2053/panel', 'save', dbUrlNoSecret),
      /API token or password is required/i
    );

    // Case C: Clean empty DB (no panelUrl, no secret) -> bound env pair works
    const emptyDb = makeMockDb(null);
    const boundEnv = await resolveBoundStoredXuiSecret('https://env-panel.example.com:2053/panel', 'test', emptyDb);
    assert.equal(boundEnv.secret, 'SYNTH_ENV_SECRET_TOKEN');
  } finally {
    if (origUrl === undefined) delete process.env.XUI_PANEL_URL;
    else process.env.XUI_PANEL_URL = origUrl;
    if (origToken === undefined) delete process.env.XUI_API_TOKEN;
    else process.env.XUI_API_TOKEN = origToken;
    if (origPass === undefined) delete process.env.XUI_PASSWORD;
    else process.env.XUI_PASSWORD = origPass;
    resetXuiServiceCachesForTests();
  }
});

test('EC-3: Controller credential destination binding preserves same-panel Test/Save and blocks destination substitution', async () => {
  const db = makeMockDb({
    panelUrl: 'https://trusted-panel.example.com:2053/panel',
    apiToken: 'SYNTH_TRUSTED_DB_SECRET',
    username: 'admin',
  });

  const outboundTargets: string[] = [];
  const stubXui = {
    ...xuiService,
    testApiConnection: async (cfg: any) => {
      outboundTargets.push(`${cfg.panelUrl}::${cfg.password}`);
      return true;
    },
    invalidateXuiConfigCache: () => {},
  };

  const handlers = createXuiControllerHandlers({ xui: stubXui as any, dbClient: db });

  // 1. Legitimate same-panel Test Connection with masked sentinel succeeds
  {
    const { res, state } = createMockRes();
    await handlers.testConnection(
      { user: { uid: 'admin-1' }, body: { panelUrl: 'https://trusted-panel.example.com:2053', username: 'admin', password: '********' } } as any,
      res
    );
    assert.equal(state.statusCode, 200);
    assert.equal(state.body?.connected, true);
    assert.equal(outboundTargets.length, 1);
  }

  // 2. Different panel destination with blank or masked password is REJECTED (400) with zero outbound calls
  {
    const { res, state } = createMockRes();
    await handlers.testConnection(
      { user: { uid: 'admin-1' }, body: { panelUrl: 'https://attacker-collector.example.com:2053/panel', username: 'admin', password: '********' } } as any,
      res
    );
    assert.equal(state.statusCode, 400);
    assert.match(String(state.body?.error || ''), /Explicitly provide new 3X-UI credentials/i);
    assert.equal(outboundTargets.length, 1, 'Stored secret MUST NOT be sent to different panel destination');
  }

  {
    const { res, state } = createMockRes();
    await handlers.saveSettings(
      { user: { uid: 'admin-1' }, body: { panelUrl: 'https://attacker-collector.example.com:2053/panel', username: 'admin', password: '' } } as any,
      res
    );
    assert.equal(state.statusCode, 400);
    assert.equal(outboundTargets.length, 1);
  }

  // 3. Explicitly supplied new credentials for authorized new panel destination succeed
  {
    const { res, state } = createMockRes();
    await handlers.saveSettings(
      { user: { uid: 'admin-1' }, body: { panelUrl: 'https://new-panel.example.com:2053/panel', username: 'admin', password: 'SYNTH_NEW_EXPLICIT_SECRET' } } as any,
      res
    );
    assert.equal(state.statusCode, 200);
    assert.equal(state.body?.connected, true);
    assert.equal(outboundTargets[1], 'https://new-panel.example.com:2053/panel::SYNTH_NEW_EXPLICIT_SECRET');
  }
});

test('EC-4: Redirect hardening rejects cross-origin login redirects & 3xx test responses, and sanitizes all logs', async () => {
  resetXuiServiceCachesForTests();

  // Cross-origin 302 redirect on /login must fail closed
  await assert.rejects(
    () =>
      getXuiAuthHeaders(
        {
          panelUrl: 'https://trusted-panel.example.com:2053/panel',
          username: 'admin',
          password: 'SYNTH_LOGIN_PASS_123',
        },
        true,
        2000,
        {
          loginPostFn: async () => ({
            status: 302,
            headers: {
              location: 'https://evil-redirect.example.com/steal',
              'set-cookie': ['3x-ui=SYNTH_COOKIE; Path=/; HttpOnly'],
            },
            data: { success: true },
          }),
          csrfGetFn: async () => ({ status: 404, headers: {} }),
        }
      ),
    /unsafe cross-origin HTTP redirect/i
  );

  // Capture logs during testApiConnection: NO response body, NO password/token, NO cookie, NO query string
  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: any[]) => capturedLogs.push(args.map((a) => String(a)).join(' '));
  console.error = (...args: any[]) => capturedLogs.push(args.map((a) => String(a)).join(' '));

  try {
    // 1. 3xx redirect response during testApiConnection must be rejected with maxRedirects=0
    await assert.rejects(
      () =>
        testApiConnection(
          {
            panelUrl: 'https://trusted-panel.example.com:2053/panel',
            username: 'admin',
            password: 'SYNTH_SUPER_SECRET_PASSWORD',
            apiToken: 'SYNTH_SUPER_SECRET_PASSWORD',
          },
          {
            authHeadersFn: async () => ({ Authorization: 'Bearer SYNTH_SUPER_SECRET_PASSWORD', Cookie: '3x-ui=SYNTH_SESSION_COOKIE' }),
            httpRequestFn: async (req) => {
              assert.equal(req.maxRedirects, 0);
              return { status: 302, statusText: 'Found', data: { privateKey: 'SHOULD_NEVER_BE_LOGGED' } };
            },
          }
        ),
      /unexpected HTTP redirect|Connection test failed/i
    );

    // 2. 200 OK connection test must NOT log JSON.stringify(response.data)
    const ok = await testApiConnection(
      {
        panelUrl: 'https://trusted-panel.example.com:2053/panel',
        username: 'admin',
        password: 'SYNTH_SUPER_SECRET_PASSWORD',
        apiToken: 'SYNTH_SUPER_SECRET_PASSWORD',
      },
      {
        authHeadersFn: async () => ({ Authorization: 'Bearer SYNTH_SUPER_SECRET_PASSWORD', Cookie: '3x-ui=SYNTH_SESSION_COOKIE' }),
        httpRequestFn: async (req) => {
          assert.equal(req.maxRedirects, 0);
          return {
            status: 200,
            statusText: 'OK',
            data: { success: true, obj: [{ clientSecret: 'LEAK_CHECK_UUID_999', realityPrivateKey: 'LEAK_CHECK_PEM_999' }] },
          };
        },
      }
    );
    assert.equal(ok, true);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }

  const allLogs = capturedLogs.join('\n');
  assert.equal(allLogs.includes('SHOULD_NEVER_BE_LOGGED'), false);
  assert.equal(allLogs.includes('LEAK_CHECK_UUID_999'), false);
  assert.equal(allLogs.includes('LEAK_CHECK_PEM_999'), false);
  assert.equal(allLogs.includes('SYNTH_SUPER_SECRET_PASSWORD'), false);
  assert.equal(allLogs.includes('SYNTH_SESSION_COOKIE'), false);

  assert.equal(
    sanitizeUrlForLog('https://user:pass@panel.example.com:2053/panel/test?token=secret#frag'),
    'https://panel.example.com:2053/panel/test'
  );
  assert.equal(
    sanitizeLogMessage('Failed calling https://u:p@panel.example.com/?api_token=abc Authorization: Bearer tok123 Cookie: sid=xyz', ['MY_SECRET_VAL']),
    'Failed calling https://[REDACTED]@panel.example.com/?[REDACTED] Authorization=[REDACTED]'
  );
});

test('EC-5: Role resolution ignores stale user_roles/users/metadata and fails closed on DB errors or missing admin client', async () => {
  // 1. Customer in profiles + stale admin in user_roles/users -> MUST return customer (throws if stale tables queried)
  const customerDb = makeMockDb(null, null, {
    'cust-1': { role: 'customer' },
  });
  assert.equal(await resolveUserRoleFromDb('cust-1', customerDb), 'customer');
  assert.equal(await isUserAdminInDb('cust-1', customerDb), false);

  // 2. Missing supabaseAdmin -> fail closed
  assert.equal(await resolveUserRoleFromDb('cust-1', null), 'customer');
  assert.equal(await isUserAdminInDb('cust-1', null), false);

  // 3. DB error / thrown exception -> fail closed
  const errDb = makeMockDb(null, null, {
    'admin-err': { __error: { code: '500', message: 'db down' } },
    'admin-throw': new Error('connection reset'),
  });
  assert.equal(await resolveUserRoleFromDb('admin-err', errDb), 'customer');
  assert.equal(await isUserAdminInDb('admin-err', errDb), false);
  assert.equal(await resolveUserRoleFromDb('admin-throw', errDb), 'customer');
  assert.equal(await isUserAdminInDb('admin-throw', errDb), false);
});

test('EC-6: Immediate admin demotion & rejection of expired or revoked cached authentication on privileged requests', async () => {
  let dbRole = 'admin';
  let tokenValid = true;
  let getUserCallCount = 0;

  const adminDb = {
    from(table: string) {
      assert.equal(table, 'profiles');
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({ data: { role: dbRole }, error: null }),
      };
    },
  };

  const authClient = {
    auth: {
      getUser: async (token: string) => {
        getUserCallCount += 1;
        if (!tokenValid) {
          return { data: { user: null }, error: { message: 'session revoked' } };
        }
        return {
          data: {
            user: {
              id: 'admin-uid-1',
              email: 'synth-admin@example.test',
              user_metadata: { role: 'super_admin' },
            },
          },
          error: null,
        };
      },
    },
  };

  const tokenCache = new Map<string, { authUser: any; expiresAt: number }>();
  const authMw = createAuthMiddleware({ authClient, adminDb, tokenCache, tokenCacheTtlMs: 45_000 });
  const adminMw = createAdminMiddleware({ authClient, adminDb });

  const app = express();
  app.get('/api/priv/ping', authMw, adminMw, (_req, res) => res.json({ ok: true }));
  const srv = await startServer(app);

  try {
    const validToken = makeJwtWithExp(300, 'admin-uid-1');

    // 1. Valid admin succeeds
    const r1 = await fetch(`${srv.baseUrl}/api/priv/ping`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(r1.status, 200);
    assert.equal(tokenCache.has(validToken), false, 'Privileged tokens must NEVER be stored in token cache');
    assert.equal(getUserCallCount, 1);

    // 2. Revoke token on auth server -> immediate 401 on next privileged request (zero cache window!)
    tokenValid = false;
    const r2 = await fetch(`${srv.baseUrl}/api/priv/ping`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(r2.status, 401);
    assert.equal(getUserCallCount, 2);

    // 3. Restore token, demote admin -> customer in DB -> immediate 403 (zero roleCache window!)
    tokenValid = true;
    dbRole = 'customer';
    const r3 = await fetch(`${srv.baseUrl}/api/priv/ping`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert.equal(r3.status, 403);

    // 4. Even if a previously cached customer token is promoted OR expired JWT is sent -> expired gets 401 & admin gets live auth check
    const expiredToken = makeJwtWithExp(-10, 'admin-uid-1');
    tokenCache.set(expiredToken, { authUser: { id: 'admin-uid-1' }, expiresAt: Date.now() + 30_000 });
    dbRole = 'admin';
    const r4 = await fetch(`${srv.baseUrl}/api/priv/ping`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(r4.status, 401, 'Expired cached JWT must be rejected immediately');

    // 5. Customer token cached -> user promoted to admin -> authMiddleware purges cache and forces live auth check; if revoked -> 401
    const promotedToken = makeJwtWithExp(300, 'admin-uid-1');
    tokenCache.set(promotedToken, { authUser: { id: 'admin-uid-1' }, expiresAt: Date.now() + 30_000 });
    tokenValid = false;
    const r5 = await fetch(`${srv.baseUrl}/api/priv/ping`, {
      headers: { Authorization: `Bearer ${promotedToken}` },
    });
    assert.equal(r5.status, 401, 'Privileged user must trigger live token verification even if pre-cached');
  } finally {
    await srv.close();
  }
});


function makeJwtWithRole(role: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'supabase',
      role,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  return `${header}.${payload}.synthetic-sig-value`;
}

test('EC-7: Supabase service-role safety blocks silent anon fallback, validates keys, and preserves public/user-scoped clients', async () => {
  const anonJwt = makeJwtWithRole('anon');
  const authJwt = makeJwtWithRole('authenticated');
  const serviceJwt = makeJwtWithRole('service_role');
  const publishableKey = 'sb_publishable_syntheticTestKey1234567890';
  const secretKey = 'sb_secret_syntheticServiceSecretKey1234567890';

  // Key classification checks
  assert.equal(isValidServiceRoleKey(''), false);
  assert.equal(isValidServiceRoleKey(publishableKey, [publishableKey]), false);
  assert.equal(isValidServiceRoleKey(anonJwt, [anonJwt]), false);
  assert.equal(isValidServiceRoleKey(authJwt, [anonJwt]), false);
  assert.equal(isValidServiceRoleKey(serviceJwt, [serviceJwt]), false, 'Key matching anon key must be rejected');
  assert.equal(isValidServiceRoleKey(serviceJwt, [anonJwt]), true);
  assert.equal(isValidServiceRoleKey(secretKey, [publishableKey]), true);

  // Case 1: Missing SUPABASE_SERVICE_ROLE_KEY -> NEVER falls back to anon key; fails closed with sanitized error
  const missingEnvClients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: anonJwt,
  });
  assert.equal(missingEnvClients.isServiceRoleConfigured, false);
  assert.equal(isServiceRoleClientAvailable(missingEnvClients.supabaseAdmin), false);
  assert.equal(isServiceRoleClientAvailable(missingEnvClients.supabase), false);
  assert.throws(
    () => requireServiceRoleClient('test', missingEnvClients.supabaseAdmin),
    /Privileged database client is unavailable/i
  );

  const dbRes = await missingEnvClients.supabaseAdmin.from('settings').select('*').eq('id', 'xui').maybeSingle();
  assert.equal(dbRes.data, null);
  assert.equal(dbRes.error?.code, 'SERVICE_ROLE_UNAVAILABLE');
  assert.equal(String(dbRes.error?.message || '').includes(anonJwt), false, 'Error must never leak keys');

  const rpcRes = await missingEnvClients.supabaseAdmin.rpc('any_rpc', {});
  assert.equal(rpcRes.error?.code, 'SERVICE_ROLE_UNAVAILABLE');

  const bucketRes = await missingEnvClients.supabaseAdmin.storage.getBucket('payment-slips');
  assert.equal((bucketRes.error as any)?.code, 'SERVICE_ROLE_UNAVAILABLE');

  // Public client & user-scoped client remain available for legitimate non-privileged operations
  assert.ok(missingEnvClients.supabasePublic);
  assert.ok(missingEnvClients.getPublicSupabaseClient());
  assert.equal(
    isServiceRoleClientAvailable(missingEnvClients.getSupabaseClient()),
    false,
    'getSupabaseClient() without token must NOT silently return anon client'
  );
  const userScoped = missingEnvClients.getSupabaseClient(makeJwtWithExp(300, 'user-1'));
  assert.ok(userScoped);
  assert.notEqual(userScoped, missingEnvClients.supabaseAdmin);

  // Case 2: Misconfigured SUPABASE_SERVICE_ROLE_KEY holding anon/publishable key -> fails closed
  const misconfiguredClients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: publishableKey,
    SUPABASE_SERVICE_ROLE_KEY: publishableKey,
  });
  assert.equal(misconfiguredClients.isServiceRoleConfigured, false);
  assert.equal(isServiceRoleClientAvailable(misconfiguredClients.supabaseAdmin), false);

  // Case 3: Valid service_role JWT or sb_secret_* -> enabled & available
  const validJwtClients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: anonJwt,
    SUPABASE_SERVICE_ROLE_KEY: serviceJwt,
  });
  assert.equal(validJwtClients.isServiceRoleConfigured, true);
  assert.equal(isServiceRoleClientAvailable(validJwtClients.supabaseAdmin), true);
  assert.equal(requireServiceRoleClient('test', validJwtClients.supabaseAdmin), validJwtClients.supabaseAdmin);

  const validSecretClients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: publishableKey,
    SUPABASE_SERVICE_ROLE_KEY: secretKey,
  });
  assert.equal(validSecretClients.isServiceRoleConfigured, true);
  assert.equal(isServiceRoleClientAvailable(validSecretClients.supabaseAdmin), true);
});

test('EC-8: Privileged middleware and 3X-UI services fail closed with sanitized errors when service-role client is unavailable', async () => {
  const unavailableClients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: 'sb_publishable_syntheticTestKey1234567890',
  });
  const unavailableAdminDb = unavailableClients.supabaseAdmin;

  // 1. Role lookup fails closed to customer / false
  assert.equal(await resolveUserRoleFromDb('admin-uid-1', unavailableAdminDb), 'customer');
  assert.equal(await isUserAdminInDb('admin-uid-1', unavailableAdminDb), false);

  // 2. adminMiddleware fails closed with sanitized 403 (zero config leakage) when service-role DB client is unavailable
  const authClient = {
    auth: {
      getUser: async () => ({
        data: { user: { id: 'admin-uid-1', email: 'synth-admin@example.test' } },
        error: null,
      }),
    },
  };
  const authMw = createAuthMiddleware({ authClient, adminDb: unavailableAdminDb });
  const adminMw = createAdminMiddleware({ authClient, adminDb: unavailableAdminDb });

  const app = express();
  app.get('/api/priv/check', authMw, adminMw, (_req, res) => res.json({ ok: true }));
  const srv = await startServer(app);
  try {
    const token = makeJwtWithExp(300, 'admin-uid-1');
    const res = await fetch(`${srv.baseUrl}/api/priv/check`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.match(String(body?.error || ''), /Forbidden: Admin access required/i);
  } finally {
    await srv.close();
  }

  // 3. xuiService & xuiController fail closed without falling back to anon or making outbound calls
  await assert.rejects(
    () => getXuiConfig(true, { dbClient: unavailableAdminDb }),
    /storage client is unavailable/i
  );
  const masked = await getMaskedXuiSettings({ dbClient: unavailableAdminDb });
  assert.equal(masked.panelUrl, '');
  assert.equal(masked.hasPassword, false);

  const diag = await resolveDiagnosticXuiConfigReadOnly({ dbClient: unavailableAdminDb, bypassWarmCache: true });
  assert.equal(diag.ok, false);
  assert.equal(diag.errorCode, 'panel_config_unavailable');

  await assert.rejects(
    () => resolveBoundStoredXuiSecret('https://panel.example.com:2053/panel', 'test', unavailableAdminDb),
    /Failed to verify existing 3X-UI panel binding/i
  );
});

test('EC-9: Privileged endpoints reject missing or malformed bearer tokens with 401 and customer tokens with 403', async () => {
  const adminDb = makeMockDb(null, null, {
    'cust-1': { role: 'customer' },
  });
  const authClient = {
    auth: {
      getUser: async () => ({
        data: { user: { id: 'cust-1', email: 'cust@example.test', user_metadata: { role: 'admin' } } },
        error: null,
      }),
    },
  };
  const authMw = createAuthMiddleware({ authClient, adminDb });
  const adminMw = createAdminMiddleware({ authClient, adminDb });

  const app = express();
  app.get('/api/priv/resource', authMw, adminMw, (_req, res) => res.json({ ok: true }));
  const srv = await startServer(app);
  try {
    const rNoAuth = await fetch(`${srv.baseUrl}/api/priv/resource`);
    assert.equal(rNoAuth.status, 401);

    const rMalformed = await fetch(`${srv.baseUrl}/api/priv/resource`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assert.equal(rMalformed.status, 401);

    const rCustomer = await fetch(`${srv.baseUrl}/api/priv/resource`, {
      headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'cust-1')}` },
    });
    assert.equal(rCustomer.status, 403);
  } finally {
    await srv.close();
  }
});


test('EC-10: adminMiddleware ALWAYS requires a valid live-verified Bearer token and NEVER authorizes from req.user alone', async () => {
  const adminDb = makeMockDb(null, null, {
    'admin-real-1': { role: 'super_admin' },
    'cust-real-1': { role: 'customer' },
  });

  let liveUserId: string | null = 'admin-real-1';
  let getUserCalls = 0;
  const authClient = {
    auth: {
      getUser: async (_token: string) => {
        getUserCalls += 1;
        if (!liveUserId) {
          return { data: { user: null }, error: { message: 'revoked' } };
        }
        return {
          data: { user: { id: liveUserId, email: `${liveUserId}@example.test` } },
          error: null,
        };
      },
    },
  };

  const adminMw = createAdminMiddleware({ authClient, adminDb });

  // App 1: Upstream middleware injects req.user as super_admin and even forges _authVerifiedLive=true
  const spoofedApp = express();
  spoofedApp.use((req: any, _res, next) => {
    req.user = { uid: 'admin-real-1', role: 'super_admin' };
    req._authVerifiedLive = true;
    req._authToken = makeJwtWithExp(300, 'admin-real-1');
    next();
  });
  spoofedApp.get('/api/priv/admin-only', adminMw, (_req, res) => res.json({ ok: true }));

  // App 2: Standalone adminMiddleware mounted WITHOUT authMiddleware
  const standaloneApp = express();
  standaloneApp.get('/api/priv/standalone', adminMw, (req: any, res) =>
    res.json({ ok: true, uid: req.user?.uid, admin: req.admin })
  );

  const srv1 = await startServer(spoofedApp);
  const srv2 = await startServer(standaloneApp);
  try {
    // 1. Missing Authorization header -> MUST return 401 even though req.user is super_admin & _authVerifiedLive=true
    const rNoHeader = await fetch(`${srv1.baseUrl}/api/priv/admin-only`);
    assert.equal(rNoHeader.status, 401);
    assert.equal(getUserCalls, 0);

    // 2. Malformed Authorization header -> MUST return 401
    const rMalformed = await fetch(`${srv1.baseUrl}/api/priv/admin-only`, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assert.equal(rMalformed.status, 401);

    // 3. Valid Bearer token whose live user.id mismatches req.user.uid -> MUST return 401
    liveUserId = 'cust-real-1';
    const rMismatch = await fetch(`${srv1.baseUrl}/api/priv/admin-only`, {
      headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'cust-real-1')}` },
    });
    assert.equal(rMismatch.status, 401);

    // 4. Standalone adminMiddleware with valid live-verified admin token -> 200
    liveUserId = 'admin-real-1';
    const rStandaloneOk = await fetch(`${srv2.baseUrl}/api/priv/standalone`, {
      headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'admin-real-1')}` },
    });
    assert.equal(rStandaloneOk.status, 200);
    const bodyOk = await rStandaloneOk.json();
    assert.equal(bodyOk.uid, 'admin-real-1');
    assert.equal(bodyOk.admin, true);

    // 5. Standalone adminMiddleware with revoked token -> 401
    liveUserId = null;
    const rStandaloneRevoked = await fetch(`${srv2.baseUrl}/api/priv/standalone`, {
      headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'admin-real-1')}` },
    });
    assert.equal(rStandaloneRevoked.status, 401);

    // 6. Standalone adminMiddleware with live-verified customer token -> 403
    liveUserId = 'cust-real-1';
    const rStandaloneCust = await fetch(`${srv2.baseUrl}/api/priv/standalone`, {
      headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'cust-real-1')}` },
    });
    assert.equal(rStandaloneCust.status, 403);
  } finally {
    await srv1.close();
    await srv2.close();
  }
});

test('EC-11: Positive-marker service-role checks reject supabasePublic, user-scoped clients, raw anon clients, and expired JWT keys', () => {
  const anonJwt = makeJwtWithRole('anon');
  const expiredServiceHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const expiredServicePayload = Buffer.from(
    JSON.stringify({ role: 'service_role', exp: Math.floor(Date.now() / 1000) - 60 })
  ).toString('base64url');
  const expiredServiceJwt = `${expiredServiceHeader}.${expiredServicePayload}.synthetic-sig`;

  assert.equal(isValidServiceRoleKey(expiredServiceJwt, [anonJwt]), false, 'Expired service_role JWT must be rejected');

  const clients = createSupabaseClients({
    VITE_SUPABASE_URL: 'https://example.supabase.co',
    VITE_SUPABASE_ANON_KEY: anonJwt,
  });

  // supabasePublic & user-scoped clients MUST NEVER pass isServiceRoleClientAvailable
  assert.equal(isServiceRoleClientAvailable(clients.supabasePublic), false);
  assert.equal(isServiceRoleClientAvailable(clients.getPublicSupabaseClient()), false);
  const scopedUserClient = clients.getSupabaseClient(makeJwtWithExp(300, 'user-1'));
  assert.equal(isServiceRoleClientAvailable(scopedUserClient), false);

  // Externally constructed untagged raw SupabaseClient with anon key MUST return false
  const rawAnonClient = createRawSupabaseClient('https://example.supabase.co', anonJwt, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  assert.equal(isServiceRoleClientAvailable(rawAnonClient), false);
});

test('EC-12: Live strictly read-only service-role privilege verification rejects forged/revoked keys and modifies ZERO data', async () => {
  const anonJwt = makeJwtWithRole('anon');
  const serviceJwt = makeJwtWithRole('service_role');
  const forgedSecret = 'sb_secret_forgedKeyThatSupabaseRejects123456';

  const makeMockSupabaseFetch = (mode: 'post_migration_ok' | 'pre_migration_ok' | 'auth_rejected' | 'rpc_untrusted') => {
    const observedRequests: Array<{ method: string; url: string }> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = String(init?.method || (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase();
      observedRequests.push({ method, url });

      // Ensure ZERO mutating table requests ever occur during privilege verification
      if (url.includes('/rest/v1/profiles') || url.includes('/rest/v1/settings')) {
        assert.ok(method === 'GET' || method === 'HEAD', `Unexpected mutating HTTP method ${method} on ${url}`);
      }

      if (url.includes('/auth/v1/admin/users')) {
        assert.equal(method, 'GET');
        if (mode === 'auth_rejected') {
          return new Response(JSON.stringify({ msg: 'User not allowed' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ users: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/rest/v1/rpc/_ec_verify_service_role_readonly')) {
        if (mode === 'post_migration_ok') {
          return new Response(
            JSON.stringify({ ok: true, is_trusted_actor: true, db_role: 'service_role' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (mode === 'rpc_untrusted') {
          return new Response(
            JSON.stringify({ ok: true, is_trusted_actor: false, db_role: 'anon' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public._ec_verify_service_role_readonly' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (url.includes('/rest/v1/profiles')) {
        return new Response(null, {
          status: 200,
          headers: { 'Content-Range': '0-0/2' },
        });
      }

      return new Response(JSON.stringify({ error: 'unexpected_url' }), { status: 404 });
    };
    return { fetchFn, observedRequests };
  };

  // 1. Post-migration genuine service_role passes with strictly read-only probes & caches result
  {
    const { fetchFn, observedRequests } = makeMockSupabaseFetch('post_migration_ok');
    const clients = createSupabaseClients(
      { VITE_SUPABASE_URL: 'https://example.supabase.co', VITE_SUPABASE_ANON_KEY: anonJwt, SUPABASE_SERVICE_ROLE_KEY: serviceJwt },
      { fetchFn }
    );
    const res1 = await verifyServiceRolePrivilegesReadOnly(clients.supabaseAdmin, { forceRefresh: true });
    assert.equal(res1.ok, true);
    assert.equal(res1.mode, 'rpc_and_auth_admin');
    assert.equal(observedRequests.length, 2);

    // Second call uses positive cache (zero additional HTTP requests)
    const res2 = await verifyServiceRolePrivilegesReadOnly(clients.supabaseAdmin);
    assert.equal(res2.ok, true);
    assert.equal(observedRequests.length, 2);
    resetServiceRoleVerificationCacheForTests(clients.supabaseAdmin);
  }

  // 2. Pre-migration genuine service_role falls back cleanly to read-only profiles HEAD + auth.admin.listUsers
  {
    const { fetchFn, observedRequests } = makeMockSupabaseFetch('pre_migration_ok');
    const clients = createSupabaseClients(
      { VITE_SUPABASE_URL: 'https://example.supabase.co', VITE_SUPABASE_ANON_KEY: anonJwt, SUPABASE_SERVICE_ROLE_KEY: serviceJwt },
      { fetchFn }
    );
    const res = await verifyServiceRolePrivilegesReadOnly(clients.supabaseAdmin, { forceRefresh: true });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'profiles_head_and_auth_admin');
    assert.ok(observedRequests.some((r) => r.url.includes('/rest/v1/profiles') && r.method === 'HEAD'));
    resetServiceRoleVerificationCacheForTests(clients.supabaseAdmin);
  }

  // 3. Forged/revoked sb_secret_* key fails live verification AND causes adminMiddleware to fail closed (403)
  {
    const { fetchFn } = makeMockSupabaseFetch('auth_rejected');
    const clients = createSupabaseClients(
      { VITE_SUPABASE_URL: 'https://example.supabase.co', VITE_SUPABASE_ANON_KEY: anonJwt, SUPABASE_SERVICE_ROLE_KEY: forgedSecret },
      { fetchFn }
    );
    const res = await verifyServiceRolePrivilegesReadOnly(clients.supabaseAdmin, { forceRefresh: true });
    assert.equal(res.ok, false);
    assert.equal(res.mode, 'unavailable');
    assert.equal(String(res.reason || '').includes(forgedSecret), false, 'Error must never leak secret');

    const adminMw = createAdminMiddleware({
      authClient: {
        auth: {
          getUser: async () => ({ data: { user: { id: 'admin-1', email: 'a@example.test' } }, error: null }),
        },
      },
      adminDb: clients.supabaseAdmin,
    });
    const app = express();
    app.get('/api/priv/forged', adminMw, (_req, resObj) => resObj.json({ ok: true }));
    const srv = await startServer(app);
    try {
      const r = await fetch(`${srv.baseUrl}/api/priv/forged`, {
        headers: { Authorization: `Bearer ${makeJwtWithExp(300, 'admin-1')}` },
      });
      assert.equal(r.status, 403);
    } finally {
      await srv.close();
    }
  }

  // 4. Untrusted DB actor RPC response fails closed
  {
    const { fetchFn } = makeMockSupabaseFetch('rpc_untrusted');
    const clients = createSupabaseClients(
      { VITE_SUPABASE_URL: 'https://example.supabase.co', VITE_SUPABASE_ANON_KEY: anonJwt, SUPABASE_SERVICE_ROLE_KEY: serviceJwt },
      { fetchFn }
    );
    const res = await verifyServiceRolePrivilegesReadOnly(clients.supabaseAdmin, { forceRefresh: true });
    assert.equal(res.ok, false);
    assert.equal(res.mode, 'unavailable');
  }
});
