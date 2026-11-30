import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  provisionOrderClient,
  revokeProvisionalOrderClient,
  assertNoUnresolvedCustomerProvisionalOrderGrant,
  isProvisionalOrderLimitUniqueViolation,
  PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME,
  acquireDurableProvisioningOperationLock,
  finalizeDurableProvisioningOperationLock,
  type XuiInbound,
} from '../xuiService.js';
import {
  isUserAuthorizedForAutoActivateNewOrders,
  isUserAuthorizedForAutoActivateRenewals,
  isPaymentSlipStoragePathOwnedByUser,
} from '../../controllers/renewController.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTROLLER_PATH = path.resolve(__dirname, '../../controllers/renewController.ts');
const XUI_SERVICE_PATH = path.resolve(__dirname, '../xuiService.ts');

const CUSTOMER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CUSTOMER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORDER_A1 = '11111111-1111-4111-8111-111111111111';
const ORDER_A2 = '22222222-2222-4222-8222-222222222222';
const ORDER_A3 = '33333333-3333-4333-8333-333333333333';
const ORDER_B1 = '44444444-4444-4444-8444-444444444444';

const UNRESOLVED_STATUSES = new Set(['provisioning', 'provisional', 'uncertain', 'revoke_failed']);

interface MockLockRow {
  operation_key: string;
  operation_type: string;
  target_id: string;
  client_uuid: string | null;
  lock_owner_id: string | null;
  status: 'in_progress' | 'completed' | 'failed' | 'uncertain';
  lease_expires_at: number | null; // epoch ms
  uncertain_at: number | null;
  error_message: string | null;
}

interface MockDbOptions {
  orders?: any[];
  grants?: any[];
  enforcePartialUniqueIndex?: boolean;
  failGrantSelectError?: { code?: string; message: string } | null;
  failOrdersSelectError?: { code?: string; message: string } | null;
  failGrantInsertError?: any | null;
  failGrantDeleteError?: { code?: string; message: string } | null;
  failLockRpcError?: { code?: string; message: string } | null;
  onBeforeGrantInsert?: (payload: any, db: ReturnType<typeof createProvisionalLimitMockDb>) => Promise<void> | void;
  onAfterCustomerLockAcquire?: (key: string, ownerId: string, db: ReturnType<typeof createProvisionalLimitMockDb>) => Promise<void> | void;
  onBeforeCustomerLockRenew?: (key: string, ownerId: string, db: ReturnType<typeof createProvisionalLimitMockDb>) => Promise<void> | void;
}

/**
 * In-memory mocked PostgreSQL durable lock & table store simulating:
 * - acquire_provisioning_lock / renew_provisioning_lock / release_provisioning_lock
 *   with wall-clock lease expiry, 35s grace window, and lock_owner_id fencing
 * - optional partial unique index enforcement (23505) on vpn_entitlement_grants
 * NOTE: This is a mocked concurrency harness, NOT a live multi-session PostgreSQL runtime.
 */
function createProvisionalLimitMockDb(opts: MockDbOptions = {}) {
  let virtualNowMs = Date.now();
  let idSeq = 1;
  const locks = new Map<string, MockLockRow>();
  const state: Record<string, any[]> = {
    orders: (opts.orders || []).map((o) => ({ ...o })),
    vpn_entitlement_grants: (opts.grants || []).map((g) => ({ ...g })),
    vpn_accounts: [],
    vpn_configs: [],
    profiles: [
      { id: CUSTOMER_A, email: 'alice@example.com', full_name: 'Alice Customer' },
      { id: CUSTOMER_B, email: 'bob@example.com', full_name: 'Bob Customer' },
    ],
    xui_servers: [{ id: 'srv-1', panel_url: 'https://panel.firevpns.test', is_active: true }],
    notifications: [],
  };

  let failGrantSelectError = opts.failGrantSelectError || null;
  let failOrdersSelectError = opts.failOrdersSelectError || null;
  let failGrantInsertError = opts.failGrantInsertError || null;
  let failGrantDeleteError = opts.failGrantDeleteError || null;
  let failLockRpcError = opts.failLockRpcError || null;
  const releaseAttempts: Array<{ key: string; ownerId: string; status: string; succeeded: boolean }> = [];

  const matchesFilters = (row: any, filters: Array<{ op: string; col: string; val: any }>) => {
    for (const f of filters) {
      const rv = row[f.col];
      if (f.op === 'eq') {
        const a = typeof rv === 'string' ? rv.toLowerCase() : rv;
        const b = typeof f.val === 'string' ? f.val.toLowerCase() : f.val;
        if (a !== b) return false;
      } else if (f.op === 'in') {
        const list = (f.val || []).map((x: any) => (typeof x === 'string' ? x.toLowerCase() : x));
        const a = typeof rv === 'string' ? rv.toLowerCase() : rv;
        if (!list.includes(a)) return false;
      } else if (f.op === 'is') {
        if (f.val === null && rv !== null && rv !== undefined) return false;
      }
    }
    return true;
  };

  const api = {
    state,
    locks,
    releaseAttempts,
    advanceTimeMs(ms: number) {
      virtualNowMs += ms;
    },
    getNowMs() {
      return virtualNowMs;
    },
    setFailGrantSelect(err: any) {
      failGrantSelectError = err;
    },
    setFailOrdersSelect(err: any) {
      failOrdersSelectError = err;
    },
    setFailGrantInsert(err: any) {
      failGrantInsertError = err;
    },
    setFailGrantDelete(err: any) {
      failGrantDeleteError = err;
    },
    setFailLockRpc(err: any) {
      failLockRpcError = err;
    },
    async rpc(name: string, args: Record<string, any>) {
      if (failLockRpcError) {
        return { data: null, error: failLockRpcError };
      }

      if (name === 'acquire_provisioning_lock') {
        const key = String(args.p_operation_key);
        const opType = String(args.p_operation_type);
        const targetId = String(args.p_target_id);
        const ownerId = String(args.p_lock_owner_id);
        const leaseMs = Math.max(10, Math.min(Number(args.p_lease_seconds || 120), 900)) * 1000;
        const graceMs = Math.max(25, Math.min(Number(args.p_stale_grace_seconds ?? 35), 300)) * 1000;
        const allowUncertain = Boolean(args.p_allow_uncertain_recovery);
        const existing = locks.get(key);

        if (!existing) {
          locks.set(key, {
            operation_key: key,
            operation_type: opType,
            target_id: targetId,
            client_uuid: args.p_client_uuid || null,
            lock_owner_id: ownerId,
            status: 'in_progress',
            lease_expires_at: virtualNowMs + leaseMs,
            uncertain_at: null,
            error_message: null,
          });
          if (key.startsWith('customer_provisional_order:') && opts.onAfterCustomerLockAcquire) {
            await opts.onAfterCustomerLockAcquire(key, ownerId, api);
          }
          return {
            data: [
              {
                acquired: true,
                stale_recovery: false,
                previous_status: null,
                previous_operation_type: null,
                previous_client_uuid: null,
                holder_owner_id: ownerId,
                lease_expires_at: new Date(virtualNowMs + leaseMs).toISOString(),
              },
            ],
            error: null,
          };
        }

        let expiredPastGrace = false;
        if (existing.status === 'in_progress') {
          if (existing.lock_owner_id === ownerId && existing.lease_expires_at && existing.lease_expires_at > virtualNowMs) {
            // active same-owner refresh
          } else if (existing.lease_expires_at && existing.lease_expires_at + graceMs > virtualNowMs) {
            return {
              data: [
                {
                  acquired: false,
                  stale_recovery: false,
                  previous_status: existing.status,
                  previous_operation_type: existing.operation_type,
                  previous_client_uuid: existing.client_uuid,
                  holder_owner_id: existing.lock_owner_id,
                  lease_expires_at: new Date(existing.lease_expires_at).toISOString(),
                },
              ],
              error: null,
            };
          } else {
            expiredPastGrace = true;
          }
        }

        let wasStale = false;
        if (existing.status === 'uncertain' || expiredPastGrace) {
          if (!allowUncertain) {
            if (expiredPastGrace && existing.status === 'in_progress') {
              existing.status = 'uncertain';
              existing.uncertain_at = virtualNowMs;
              existing.lease_expires_at = null;
            }
            return {
              data: [
                {
                  acquired: false,
                  stale_recovery: false,
                  previous_status: 'uncertain',
                  previous_operation_type: existing.operation_type,
                  previous_client_uuid: existing.client_uuid,
                  holder_owner_id: existing.lock_owner_id,
                  lease_expires_at: null,
                },
              ],
              error: null,
            };
          }
          if (existing.status === 'uncertain' && existing.uncertain_at && existing.uncertain_at + graceMs > virtualNowMs) {
            return {
              data: [
                {
                  acquired: false,
                  stale_recovery: false,
                  previous_status: 'uncertain',
                  previous_operation_type: existing.operation_type,
                  previous_client_uuid: existing.client_uuid,
                  holder_owner_id: existing.lock_owner_id,
                  lease_expires_at: null,
                },
              ],
              error: null,
            };
          }
          wasStale = true;
        }

        const prevStatus = existing.status;
        const prevOp = existing.operation_type;
        const prevUuid = existing.client_uuid;
        existing.operation_type = opType;
        existing.target_id = targetId;
        existing.client_uuid = args.p_client_uuid || existing.client_uuid;
        existing.lock_owner_id = ownerId;
        existing.status = 'in_progress';
        existing.lease_expires_at = virtualNowMs + leaseMs;
        existing.uncertain_at = null;
        existing.error_message = null;

        if (key.startsWith('customer_provisional_order:') && opts.onAfterCustomerLockAcquire) {
          await opts.onAfterCustomerLockAcquire(key, ownerId, api);
        }

        return {
          data: [
            {
              acquired: true,
              stale_recovery: wasStale,
              previous_status: prevStatus,
              previous_operation_type: prevOp,
              previous_client_uuid: prevUuid,
              holder_owner_id: ownerId,
              lease_expires_at: new Date(virtualNowMs + leaseMs).toISOString(),
            },
          ],
          error: null,
        };
      }

      if (name === 'renew_provisioning_lock') {
        const key = String(args.p_operation_key);
        const ownerId = String(args.p_lock_owner_id);
        const leaseMs = Math.max(10, Math.min(Number(args.p_lease_seconds || 120), 900)) * 1000;
        if (key.startsWith('customer_provisional_order:') && opts.onBeforeCustomerLockRenew) {
          await opts.onBeforeCustomerLockRenew(key, ownerId, api);
        }
        const existing = locks.get(key);
        if (
          !existing ||
          existing.lock_owner_id !== ownerId ||
          existing.status !== 'in_progress' ||
          !existing.lease_expires_at ||
          existing.lease_expires_at <= virtualNowMs
        ) {
          return { data: false, error: null };
        }
        existing.lease_expires_at = virtualNowMs + leaseMs;
        return { data: true, error: null };
      }

      if (name === 'release_provisioning_lock') {
        const key = String(args.p_operation_key);
        const ownerId = String(args.p_lock_owner_id);
        const targetStatus = args.p_status === 'completed' || args.p_status === 'uncertain' ? args.p_status : 'failed';
        const existing = locks.get(key);
        if (
          !existing ||
          existing.lock_owner_id !== ownerId ||
          existing.status !== 'in_progress' ||
          !existing.lease_expires_at ||
          existing.lease_expires_at <= virtualNowMs
        ) {
          releaseAttempts.push({ key, ownerId, status: targetStatus, succeeded: false });
          return { data: false, error: null };
        }
        existing.status = targetStatus;
        existing.lease_expires_at = null;
        existing.uncertain_at = targetStatus === 'uncertain' ? virtualNowMs : null;
        existing.error_message = args.p_error_message || null;
        releaseAttempts.push({ key, ownerId, status: targetStatus, succeeded: true });
        return { data: true, error: null };
      }

      return { data: null, error: { code: 'PGRST202', message: `Unknown RPC ${name}` } };
    },

    from(table: string) {
      const filters: Array<{ op: string; col: string; val: any }> = [];
      let mode: 'select' | 'insert' | 'update' | 'delete' = 'select';
      let payload: any = null;
      let single = false;

      const exec = async () => {
        const rows = state[table] || [];
        if (mode === 'select') {
          if (table === 'vpn_entitlement_grants' && failGrantSelectError) {
            return { data: null, error: failGrantSelectError };
          }
          if (table === 'orders' && failOrdersSelectError && filters.some((f) => f.col === 'provisioning_status')) {
            return { data: null, error: failOrdersSelectError };
          }
          const matched = rows.filter((r) => matchesFilters(r, filters)).map((r) => ({ ...r }));
          return { data: single ? matched[0] || null : matched, error: null };
        }

        if (mode === 'insert') {
          if (table === 'vpn_entitlement_grants') {
            if (opts.onBeforeGrantInsert) {
              await opts.onBeforeGrantInsert(payload, api);
            }
            if (failGrantInsertError) {
              return { data: null, error: failGrantInsertError };
            }
            if (opts.enforcePartialUniqueIndex) {
              const isActiveProvNewOrder =
                payload.grant_type === 'new_order' &&
                payload.provisional === true &&
                payload.user_id != null &&
                UNRESOLVED_STATUSES.has(String(payload.status));
              if (isActiveProvNewOrder) {
                const dup = rows.find(
                  (r) =>
                    r.grant_type === 'new_order' &&
                    r.provisional === true &&
                    String(r.user_id || '').toLowerCase() === String(payload.user_id).toLowerCase() &&
                    UNRESOLVED_STATUSES.has(String(r.status))
                );
                if (dup) {
                  return {
                    data: null,
                    error: {
                      code: '23505',
                      constraint: PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME,
                      message: `duplicate key value violates unique constraint "${PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME}"`,
                    },
                  };
                }
              }
            }
          }
          const inserted = { id: payload.id || `${table}-row-${idSeq++}`, ...payload };
          rows.push(inserted);
          return { data: single ? { ...inserted } : [{ ...inserted }], error: null };
        }

        if (mode === 'update') {
          const updated: any[] = [];
          for (const r of rows) {
            if (matchesFilters(r, filters)) {
              Object.assign(r, payload);
              updated.push({ ...r });
            }
          }
          return { data: single ? updated[0] || null : updated, error: null };
        }

        if (mode === 'delete') {
          if (table === 'vpn_entitlement_grants' && failGrantDeleteError) {
            return { data: null, error: failGrantDeleteError };
          }
          const kept: any[] = [];
          const removed: any[] = [];
          for (const r of rows) {
            if (matchesFilters(r, filters)) {
              removed.push(r);
            } else {
              kept.push(r);
            }
          }
          state[table] = kept;
          return { data: removed, error: null };
        }

        return { data: null, error: null };
      };

      const builder: any = {
        select() {
          if (mode === 'select') mode = 'select';
          return builder;
        },
        insert(p: any) {
          mode = 'insert';
          payload = p;
          return builder;
        },
        upsert(p: any) {
          mode = 'insert';
          payload = p;
          return builder;
        },
        update(p: any) {
          mode = 'update';
          payload = p;
          return builder;
        },
        delete() {
          mode = 'delete';
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        is(col: string, val: any) {
          filters.push({ op: 'is', col, val });
          return builder;
        },
        order() {
          return builder;
        },
        limit() {
          return builder;
        },
        maybeSingle() {
          single = true;
          return exec();
        },
        single() {
          single = true;
          return exec();
        },
        then(resolve: any, reject: any) {
          return exec().then(resolve, reject);
        },
      };
      return builder;
    },
  };

  return api;
}

function makeOrder(id: string, orderCode: string, customerId: string, email: string) {
  return {
    id,
    order_id: orderCode,
    customer_id: customerId,
    email,
    package_name: '1 Month 100GB',
    amount: 1000,
    payment_status: 'Pending Verification',
    status: 'pending',
    provisioning_status: 'pending',
    client_uuid: null,
    vless_url: null,
    created_at: new Date(Date.now() - 60_000).toISOString(),
  };
}

function makeXuiHarness(opts: {
  delayUpdateMs?: number;
  failUpdateError?: any;
  failGetInboundError?: any;
} = {}) {
  const liveClients: any[] = [];
  let updateCalls = 0;

  const buildInbound = (): XuiInbound => ({
    id: 2,
    up: 0,
    down: 0,
    total: 0,
    remark: 'test-inbound',
    enable: true,
    expiryTime: 0,
    clientStats: [],
    port: 443,
    protocol: 'vless',
    settings: JSON.stringify({ clients: liveClients }),
    streamSettings: JSON.stringify({
      network: 'tcp',
      security: 'reality',
      realitySettings: { settings: { publicKey: 'pub-test', fingerprint: 'chrome' }, serverNames: ['vpn.firevpns.test'], shortIds: ['abcd'] },
    }),
    tag: 'inbound-443',
    sniffing: '{}',
  });

  return {
    liveClients,
    getUpdateCalls: () => updateCalls,
    getInboundsFn: async (): Promise<XuiInbound[]> => [buildInbound()],
    getClientByEmailFn: async () => null,
    findProvisioningTemplateFn: async () => ({
      id: 'tpl-1',
      inbound_id: 2,
      inboundId: 2,
      address: 'vpn.firevpns.test',
      sni: 'vpn.firevpns.test',
      remark_template: 'FIRE-{{orderId}}',
      server: 'Singapore',
      traffic_profiles: { '100GB': 100 },
    }),
    requestApiFn: async <T>(endpoint: string, method?: 'GET' | 'POST', data?: any): Promise<T> => {
      if (endpoint === '/panel/api/inbounds/get/2' && method === 'GET') {
        if (opts.failGetInboundError) throw opts.failGetInboundError;
        return { obj: buildInbound() } as unknown as T;
      }
      if (endpoint === '/panel/api/inbounds/update/2' && method === 'POST') {
        updateCalls++;
        if (opts.delayUpdateMs) {
          await new Promise((r) => setTimeout(r, opts.delayUpdateMs));
        }
        if (opts.failUpdateError) {
          throw opts.failUpdateError;
        }
        const parsed = JSON.parse(data.settings);
        liveClients.splice(0, liveClients.length, ...(parsed.clients || []));
        return { success: true } as unknown as T;
      }
      if (endpoint.startsWith('/panel/api/inbounds/updateClient/') && method === 'POST') {
        const parsed = JSON.parse(data.settings);
        for (const upd of parsed.clients || []) {
          const idx = liveClients.findIndex((c) => c.id === upd.id);
          if (idx >= 0) liveClients[idx] = { ...liveClients[idx], ...upd };
        }
        return { success: true } as unknown as T;
      }
      return { success: true } as unknown as T;
    },
  };
}

test('PROV-LIMIT-1: First provisional new purchase succeeds; second is blocked across provisioning, provisional, uncertain, and revoke_failed states', async () => {
  const db = createProvisionalLimitMockDb({
    orders: [
      makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A2, 'ORD-A2', CUSTOMER_A, 'alice@example.com'),
    ],
  });
  const xui = makeXuiHarness();

  // First provisional new purchase succeeds
  const res1 = await provisionOrderClient(ORDER_A1, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(res1.success, true);
  assert.equal(res1.provisional, true);
  assert.equal(xui.getUpdateCalls(), 1);
  assert.equal(db.state.vpn_entitlement_grants.length, 1);
  assert.equal(db.state.vpn_entitlement_grants[0].status, 'provisional');

  // Second provisional new purchase blocked across all 4 unresolved grant states
  for (const status of ['provisioning', 'provisional', 'uncertain', 'revoke_failed'] as const) {
    db.state.vpn_entitlement_grants[0].status = status;
    await assert.rejects(
      () =>
        provisionOrderClient(ORDER_A2, undefined, {
          provisional: true,
          customerUid: CUSTOMER_A,
          dbClient: db,
          skipSideEffects: true,
          ...xui,
        }),
      (err: any) => {
        assert.equal(err.code, 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER');
        assert.equal(err.statusCode, 409);
        return true;
      }
    );
  }
  // Zero extra 3X-UI writes occurred for Order A2
  assert.equal(xui.getUpdateCalls(), 1);
  assert.equal(db.state.orders.find((o) => o.id === ORDER_A2)?.provisioning_status, 'pending');
});

test('PROV-LIMIT-2: Simultaneous requests from separate backend replicas allow at most 1 provisional activation; distinct customers remain independent', async () => {
  const db = createProvisionalLimitMockDb({
    orders: [
      makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A2, 'ORD-A2', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_B1, 'ORD-B1', CUSTOMER_B, 'bob@example.com'),
    ],
    enforcePartialUniqueIndex: true,
    // Pause Replica 1 briefly inside customer mutex so Replica 2 genuinely contends simultaneously
    onAfterCustomerLockAcquire: async (key) => {
      if (key === `customer_provisional_order:${CUSTOMER_A}`) {
        await new Promise((r) => setTimeout(r, 30));
      }
    },
  });
  const xui = makeXuiHarness();

  const [rA1, rA2, rB1] = await Promise.allSettled([
    provisionOrderClient(ORDER_A1, undefined, {
      provisional: true,
      customerUid: CUSTOMER_A,
      dbClient: db,
      skipSideEffects: true,
      ...xui,
    }),
    provisionOrderClient(ORDER_A2, undefined, {
      provisional: true,
      customerUid: CUSTOMER_A,
      dbClient: db,
      skipSideEffects: true,
      ...xui,
    }),
    provisionOrderClient(ORDER_B1, undefined, {
      provisional: true,
      customerUid: CUSTOMER_B,
      dbClient: db,
      skipSideEffects: true,
      ...xui,
    }),
  ]);

  const customerAResults = [rA1, rA2];
  const aFulfilled = customerAResults.filter((r) => r.status === 'fulfilled');
  const aRejected = customerAResults.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

  assert.equal(aFulfilled.length, 1, 'Exactly one simultaneous provisional order for Customer A may succeed');
  assert.equal(aRejected.length, 1, 'Second simultaneous provisional order for Customer A must be held');
  assert.ok(
    aRejected[0].reason?.code === 'CUSTOMER_PROVISIONAL_ORDER_IN_PROGRESS' ||
      aRejected[0].reason?.code === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER'
  );
  // Customer B succeeds concurrently without interference
  assert.equal(rB1.status, 'fulfilled');
  assert.equal(xui.liveClients.length, 2);
});

test('PROV-LIMIT-3: Customer regains eligibility after admin approval (verified) OR full admin revocation (revoked); paid admin approval is unrestricted', async () => {
  const db = createProvisionalLimitMockDb({
    orders: [
      makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A2, 'ORD-A2', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A3, 'ORD-A3', CUSTOMER_A, 'alice@example.com'),
    ],
    enforcePartialUniqueIndex: true,
  });
  const xui = makeXuiHarness();

  // 1. Provisional Order A1 succeeds
  const p1 = await provisionOrderClient(ORDER_A1, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(p1.success, true);

  // 2. While Order A1 is still provisional, manual admin approval of Order A2 (provisional: false) MUST SUCCEED
  const paidManualA2 = await provisionOrderClient(ORDER_A2, 'admin@firevpns.com', {
    provisional: false,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(paidManualA2.success, true);
  assert.equal(db.state.orders.find((o) => o.id === ORDER_A2)?.status, 'completed');

  // 3. Provisional Order A3 is STILL blocked while Order A1 remains provisional
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A3, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: db,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER'
  );

  // 4. Admin approves provisional Order A1 -> grant transitions to 'verified' -> Order A3 now succeeds!
  const confirmA1 = await provisionOrderClient(ORDER_A1, 'admin@firevpns.com', {
    provisional: false,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(confirmA1.success, true);
  assert.equal(db.state.vpn_entitlement_grants.find((g) => g.source_id === ORDER_A1)?.status, 'verified');

  const p3 = await provisionOrderClient(ORDER_A3, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(p3.success, true);

  // 5. Revoke provisional Order A3 -> grant transitions to 'revoked' -> customer eligible again!
  const rev3 = await revokeProvisionalOrderClient(ORDER_A3, 'Invalid slip', {
    dbClient: db,
    getInboundsFn: xui.getInboundsFn,
    requestApiFn: xui.requestApiFn,
  });
  assert.equal(rev3.revoked, true);
  assert.equal(db.state.vpn_entitlement_grants.find((g) => g.source_id === ORDER_A3)?.status, 'revoked');

  const ORDER_A4 = '55555555-5555-4555-8555-555555555555';
  db.state.orders.push(makeOrder(ORDER_A4, 'ORD-A4', CUSTOMER_A, 'alice@example.com'));
  const p4 = await provisionOrderClient(ORDER_A4, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(p4.success, true);
});

test('PROV-LIMIT-4: Expired worker lease and delayed insert race fails fenced check without releasing newer worker lock', async () => {
  let expiredOnce = false;
  const db = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
    onBeforeCustomerLockRenew: async (key, oldOwnerId, mockDb) => {
      if (!expiredOnce) {
        expiredOnce = true;
        // Simulate worker 1 pausing past lease (30s) + grace (35s), and worker 2 taking ownership
        mockDb.advanceTimeMs(70_000);
        const lockRow = mockDb.locks.get(key);
        assert.ok(lockRow);
        assert.equal(lockRow.lock_owner_id, oldOwnerId);
        // Newer worker acquires the same customer lock cleanly
        const newerRes = await acquireDurableProvisioningOperationLock({
          dbClient: mockDb,
          operationKey: key,
          operationType: 'auto_order',
          targetId: CUSTOMER_A,
          leaseSeconds: 30,
          staleGraceSeconds: 35,
          requireDurableLock: true,
          allowUncertainRecovery: true,
        });
        assert.equal(newerRes.acquired, true);
        assert.notEqual(newerRes.lockOwnerId, oldOwnerId);
      }
    },
  });
  const xui = makeXuiHarness();

  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: db,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => {
      assert.equal(err.code, 'CUSTOMER_PROVISIONAL_LOCK_LOST');
      assert.equal(err.statusCode, 409);
      return true;
    }
  );

  // Zero grants inserted, zero 3X-UI writes, and newer worker's lock remains 'in_progress' untouched!
  assert.equal(db.state.vpn_entitlement_grants.length, 0);
  assert.equal(xui.getUpdateCalls(), 0);
  const activeCustomerLock = db.locks.get(`customer_provisional_order:${CUSTOMER_A}`);
  assert.equal(activeCustomerLock?.status, 'in_progress');
});

test('PROV-LIMIT-5: Stale lock owner attempting direct release cannot modify a newer worker lock', async () => {
  const db = createProvisionalLimitMockDb();
  const key = `customer_provisional_order:${CUSTOMER_A}`;

  const w1 = await acquireDurableProvisioningOperationLock({
    dbClient: db,
    operationKey: key,
    operationType: 'auto_order',
    targetId: CUSTOMER_A,
    leaseSeconds: 30,
    staleGraceSeconds: 35,
    requireDurableLock: true,
    allowUncertainRecovery: true,
  });
  assert.equal(w1.acquired, true);

  // Advance past lease + grace so Worker 2 legitimately recovers
  db.advanceTimeMs(70_000);
  const w2 = await acquireDurableProvisioningOperationLock({
    dbClient: db,
    operationKey: key,
    operationType: 'auto_order',
    targetId: CUSTOMER_A,
    leaseSeconds: 30,
    staleGraceSeconds: 35,
    requireDurableLock: true,
    allowUncertainRecovery: true,
  });
  assert.equal(w2.acquired, true);
  assert.notEqual(w2.lockOwnerId, w1.lockOwnerId);

  // Stale Worker 1 attempts release -> MUST be rejected (ownership_lost_or_expired)
  const staleRelease = await finalizeDurableProvisioningOperationLock({
    dbClient: db,
    operationKey: key,
    lockOwnerId: w1.lockOwnerId,
    status: 'completed',
  });
  assert.equal(staleRelease.released, false);
  assert.equal(staleRelease.reason, 'ownership_lost_or_expired');
  // Worker 2's lock remains strictly owned and in_progress
  assert.equal(db.locks.get(key)?.lock_owner_id, w2.lockOwnerId);
  assert.equal(db.locks.get(key)?.status, 'in_progress');
});

test('PROV-LIMIT-6: Crash before grant insertion blocks during lease+grace then recovers; crash after grant insertion keeps customer blocked across restart', async () => {
  const db = createProvisionalLimitMockDb({
    orders: [
      makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A2, 'ORD-A2', CUSTOMER_A, 'alice@example.com'),
    ],
  });
  const xui = makeXuiHarness();
  const key = `customer_provisional_order:${CUSTOMER_A}`;

  // Simulate Crash BEFORE grant insertion: Worker 1 holds customer lock and dies (never releases, zero grants written)
  const crashedWorker = await acquireDurableProvisioningOperationLock({
    dbClient: db,
    operationKey: key,
    operationType: 'auto_order',
    targetId: CUSTOMER_A,
    leaseSeconds: 30,
    staleGraceSeconds: 35,
    requireDurableLock: true,
    allowUncertainRecovery: true,
  });
  assert.equal(crashedWorker.acquired, true);

  // During lease + grace (e.g. +20s), Order A1 fails closed without creating VPN client
  db.advanceTimeMs(20_000);
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: db,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'CUSTOMER_PROVISIONAL_ORDER_IN_PROGRESS'
  );
  assert.equal(xui.getUpdateCalls(), 0);

  // After lease (30s) + grace (35s) elapses (+50s more = 70s total), customer recovers cleanly (no grant existed!)
  db.advanceTimeMs(50_000);
  // Simulate Crash AFTER grant insertion: Worker 2 inserts 'provisioning' grant and then process dies before 3X-UI completes
  db.state.vpn_entitlement_grants.push({
    id: 'grant-crashed-mid-xui',
    grant_type: 'new_order',
    source_id: ORDER_A1,
    order_id: ORDER_A1,
    user_id: CUSTOMER_A,
    provisional: true,
    status: 'provisioning',
  });

  // After server restart, Order A2 sees the durable 'provisioning' grant and stays safely blocked!
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A2, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: db,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER'
  );
  assert.equal(xui.getUpdateCalls(), 0);
});

test('PROV-LIMIT-7: PostgreSQL 23505 maps to provisional limit ONLY for the exact target index; unrelated 23505 errors are preserved', async () => {
  assert.equal(
    isProvisionalOrderLimitUniqueViolation({
      code: '23505',
      constraint: PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME,
      message: 'duplicate key',
    }),
    true
  );
  assert.equal(
    isProvisionalOrderLimitUniqueViolation({
      code: '23505',
      constraint: 'uq_vpn_entitlement_grant_source',
      message: 'duplicate key value violates unique constraint "uq_vpn_entitlement_grant_source"',
    }),
    false
  );
  assert.equal(
    isProvisionalOrderLimitUniqueViolation({
      code: '23505',
      message: 'duplicate key value violates unique constraint "vpn_entitlement_grants_pkey"',
    }),
    false
  );

  // Target index 23505 during insert -> maps to UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER
  const dbTarget = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
    failGrantInsertError: {
      code: '23505',
      constraint: PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME,
      message: `duplicate key value violates unique constraint "${PROVISIONAL_NEW_ORDER_UNIQUE_INDEX_NAME}"`,
    },
  });
  const xui = makeXuiHarness();
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbTarget,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER' && err?.statusCode === 409
  );

  // Unrelated 23505 during insert -> NOT misclassified as provisional limit
  const dbUnrelated = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
    failGrantInsertError: {
      code: '23505',
      constraint: 'uq_vpn_entitlement_grant_source',
      message: 'duplicate key value violates unique constraint "uq_vpn_entitlement_grant_source"',
    },
  });
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbUnrelated,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) =>
      err?.code !== 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER' &&
      String(err?.message || '').includes('uq_vpn_entitlement_grant_source')
  );
});

test('PROV-LIMIT-8: Positively-proven pre-write cleanup, failed cleanup fail-closed, and uncertain post-write preservation (ignores spoofed beforeExternalWrite)', async () => {
  // 8a. Strictly pre-external-write failure (GET inbound fails before POST update) -> cleans up ONLY newly inserted grant
  const dbPre = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
  });
  const xuiPreFail = makeXuiHarness({
    failGetInboundError: new Error('3X-UI GET inbound temporary error'),
  });
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbPre,
        skipSideEffects: true,
        ...xuiPreFail,
        // Also make fallback getInbounds(true) return [] so inbound lookup throws BEFORE external write
        getInboundsFn: async (force?: boolean): Promise<XuiInbound[]> => (force ? [] : xuiPreFail.getInboundsFn()),
      }),
    /Target inbound with ID 2 not found/
  );
  assert.equal(dbPre.state.vpn_entitlement_grants.length, 0, 'Pre-write temporary grant must be cleaned up');
  assert.equal(dbPre.state.orders[0].client_uuid, null, 'Pre-persisted client_uuid cleared on clean pre-write abort');
  assert.equal(dbPre.state.orders[0].provisioning_status, 'pending');

  // 8b. Failed grant cleanup -> fails closed (sets provisionalGrantCleanupFailed, leaves grant intact for safety)
  const dbCleanupFail = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
    failGrantDeleteError: { code: '57014', message: 'statement timeout on delete' },
  });
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbCleanupFail,
        skipSideEffects: true,
        ...xuiPreFail,
        getInboundsFn: async (force?: boolean): Promise<XuiInbound[]> => (force ? [] : xuiPreFail.getInboundsFn()),
      }),
    (err: any) => err?.provisionalGrantCleanupFailed === true
  );
  assert.equal(dbCleanupFail.state.vpn_entitlement_grants.length, 1);

  // 8c. Post-external-write failure (EVEN IF error mistakenly has beforeExternalWrite=true!) -> NEVER deletes grant; marks uncertain!
  const spoofedErr: any = new Error('Network reset after POST /inbounds/update');
  spoofedErr.beforeExternalWrite = true; // Must NOT trick cleanup into deleting grant after xuiWriteAttempted=true!
  const dbUncertain = createProvisionalLimitMockDb({
    orders: [
      makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com'),
      makeOrder(ORDER_A2, 'ORD-A2', CUSTOMER_A, 'alice@example.com'),
    ],
  });
  const xuiPostFail = makeXuiHarness({ failUpdateError: spoofedErr });
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbUncertain,
        skipSideEffects: true,
        ...xuiPostFail,
      }),
    /Network reset after POST/
  );
  assert.equal(dbUncertain.state.vpn_entitlement_grants.length, 1, 'Grant MUST NOT be deleted after external write phase entered');
  assert.equal(dbUncertain.state.vpn_entitlement_grants[0].status, 'uncertain');
  assert.equal(dbUncertain.state.orders[0].provisioning_status, 'uncertain');

  // Subsequent provisional Order A2 stays blocked because Order A1 is 'uncertain'
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A2, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbUncertain,
        skipSideEffects: true,
        ...makeXuiHarness(),
      }),
    (err: any) => err?.code === 'UNRESOLVED_CUSTOMER_PROVISIONAL_ORDER'
  );
});

test('PROV-LIMIT-9: Ownership mismatch, invalid UID, and database/RPC errors fail closed; idempotent retry succeeds without duplicate 3X-UI write', async () => {
  const db = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
  });
  const xui = makeXuiHarness();

  // Ownership mismatch -> 403 CUSTOMER_OWNERSHIP_MISMATCH, zero 3X-UI calls
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_B,
        dbClient: db,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'CUSTOMER_OWNERSHIP_MISMATCH' && err?.statusCode === 403
  );

  // Invalid UID -> 403 CUSTOMER_UID_MISSING_OR_INVALID
  await assert.rejects(
    () =>
      assertNoUnresolvedCustomerProvisionalOrderGrant({
        dbClient: db,
        customerUid: 'not-a-uuid',
      }),
    (err: any) => err?.code === 'CUSTOMER_UID_MISSING_OR_INVALID'
  );

  // DB select failure -> fails closed (PROVISIONAL_LIMIT_CHECK_FAILED)
  db.setFailGrantSelect({ code: '08006', message: 'connection failure' });
  await assert.rejects(
    () =>
      assertNoUnresolvedCustomerProvisionalOrderGrant({
        dbClient: db,
        customerUid: CUSTOMER_A,
      }),
    (err: any) => err?.code === 'PROVISIONAL_LIMIT_CHECK_FAILED' && err?.statusCode === 503
  );
  db.setFailGrantSelect(null);

  // Lock RPC unavailable -> fails closed (PROVISIONAL_LIMIT_LOCK_UNAVAILABLE)
  const dbRpcDown = createProvisionalLimitMockDb({
    orders: [makeOrder(ORDER_A1, 'ORD-A1', CUSTOMER_A, 'alice@example.com')],
  });
  // Fail lock RPC only on customer_provisional_order acquire (let order lock succeed first)
  const origRpc = dbRpcDown.rpc.bind(dbRpcDown);
  dbRpcDown.rpc = async (name: string, args: Record<string, any>) => {
    if (name === 'acquire_provisioning_lock' && String(args.p_operation_key).startsWith('customer_provisional_order:')) {
      return { data: null, error: { code: '08006', message: 'DB unavailable' } };
    }
    return origRpc(name, args);
  };
  await assert.rejects(
    () =>
      provisionOrderClient(ORDER_A1, undefined, {
        provisional: true,
        customerUid: CUSTOMER_A,
        dbClient: dbRpcDown,
        skipSideEffects: true,
        ...xui,
      }),
    (err: any) => err?.code === 'PROVISIONAL_LIMIT_LOCK_UNAVAILABLE' && err?.statusCode === 503
  );
  assert.equal(xui.getUpdateCalls(), 0);

  // Valid first activation + idempotent retry on the SAME order succeeds without extra 3X-UI write
  const first = await provisionOrderClient(ORDER_A1, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(first.success, true);
  assert.equal(xui.getUpdateCalls(), 1);

  const retry = await provisionOrderClient(ORDER_A1, undefined, {
    provisional: true,
    customerUid: CUSTOMER_A,
    dbClient: db,
    skipSideEffects: true,
    ...xui,
  });
  assert.equal(retry.success, true);
  assert.equal(retry.alreadyProvisioned, true);
  assert.equal(xui.getUpdateCalls(), 1, 'Idempotent retry must not issue duplicate 3X-UI write');
});

test('PROV-LIMIT-10: Both createOrder and createOrderNotification enforce customerUid, preserve receipts/renewals, and support pilot-only rollback', () => {
  const controllerSrc = fs.readFileSync(CONTROLLER_PATH, 'utf8');
  const xuiSrc = fs.readFileSync(XUI_SERVICE_PATH, 'utf8');

  // Both entry points pass verified customerUid: uid into provisional provisionOrderClient
  const customerUidMatches = controllerSrc.match(/provisionOrderClient\([^)]*\{\s*provisional:\s*true,\s*customerUid:\s*uid,/g) || [];
  assert.equal(customerUidMatches.length, 2, 'Both createOrder and createOrderNotification must pass customerUid: uid');

  // Both entry points map provisional limit errors to UNRESOLVED_PROVISIONAL_ORDER_LIMIT and preserve non-pending states
  const limitReasonMatches = controllerSrc.match(/UNRESOLVED_PROVISIONAL_ORDER_LIMIT/g) || [];
  assert.ok(limitReasonMatches.length >= 2);
  assert.match(controllerSrc, /claimPaymentReceiptForAutoActivation/);
  assert.match(controllerSrc, /claimPaymentReceiptForRenewal/);
  assert.match(xuiSrc, /assertNoUnresolvedClientRenewalGrant/);

  // Receipt ownership check remains strict
  assert.equal(
    isPaymentSlipStoragePathOwnedByUser({
      slipUrl: 'https://proj.supabase.co/storage/v1/object/public/payment-slips/orders/other@example.com/slip.jpg',
      uid: CUSTOMER_A,
      email: 'alice@example.com',
    }).valid,
    false
  );

  // Pilot-only rollback verification when retaining existing allowlists
  const prev = {
    AUTO_ACTIVATE_NEW_ORDERS_ENABLED: process.env.AUTO_ACTIVATE_NEW_ORDERS_ENABLED,
    AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS: process.env.AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS,
    AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST: process.env.AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST,
    AUTO_ACTIVATE_RENEWALS_ENABLED: process.env.AUTO_ACTIVATE_RENEWALS_ENABLED,
    AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS: process.env.AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS,
    AUTO_ACTIVATE_RENEWALS_ALLOWLIST: process.env.AUTO_ACTIVATE_RENEWALS_ALLOWLIST,
  };
  try {
    process.env.AUTO_ACTIVATE_NEW_ORDERS_ENABLED = 'true';
    process.env.AUTO_ACTIVATE_NEW_ORDERS_ALL_CUSTOMERS = 'false';
    process.env.AUTO_ACTIVATE_NEW_ORDERS_ALLOWLIST = 'pilot@example.com';
    process.env.AUTO_ACTIVATE_RENEWALS_ENABLED = 'true';
    process.env.AUTO_ACTIVATE_RENEWALS_ALL_CUSTOMERS = 'false';
    process.env.AUTO_ACTIVATE_RENEWALS_ALLOWLIST = 'pilot@example.com';

    assert.equal(isUserAuthorizedForAutoActivateNewOrders('uid-pilot', 'pilot@example.com'), true);
    assert.equal(isUserAuthorizedForAutoActivateNewOrders(CUSTOMER_A, 'alice@example.com'), false);
    assert.equal(isUserAuthorizedForAutoActivateRenewals('uid-pilot', 'pilot@example.com'), true);
    assert.equal(isUserAuthorizedForAutoActivateRenewals(CUSTOMER_A, 'alice@example.com'), false);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
