import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computePanelIdentity,
  resetXuiServiceCachesForTests,
  setCachedInbounds,
  XuiInbound,
} from '../xuiService.js';
import {
  getMyConfigs,
  resetLastKnownClientTrafficCacheForTests,
} from '../vpnService.js';

const PANEL_URL = 'https://panel-phase1.firevpns.internal:2053/panel';
const PANEL_ID = computePanelIdentity(PANEL_URL);
const CUSTOMER_A_UID = 'cust-phase1-aaaa-0001';
const CUSTOMER_A_EMAIL = 'phase1-a@example.com';
const CUSTOMER_B_UID = 'cust-phase1-bbbb-0002';

const ACTIVE_UUID = '11111111-2222-4333-8444-555555555501';
const EXPIRED_UUID = '11111111-2222-4333-8444-555555555502';
const REJECTED_UUID = '11111111-2222-4333-8444-555555555503';
const REVOKED_UUID = '11111111-2222-4333-8444-555555555504';
const DELETED_UUID = '11111111-2222-4333-8444-555555555505';
const OTHER_CUSTOMER_UUID = '99999999-2222-4333-8444-555555555599';

const FUTURE_EXPIRY_MS = Date.now() + 20 * 24 * 60 * 60 * 1000;
const PAST_EXPIRY_MS = Date.now() - 3 * 24 * 60 * 60 * 1000;

interface RecordedQuery {
  table: string;
  filters: Array<{ op: string; col: string; val: any }>;
  startedAt: number;
  endedAt: number;
}

function makeInbound(
  id: number,
  clients: Array<{
    id: string;
    email: string;
    enable?: boolean;
    up?: number;
    down?: number;
    totalGB?: number;
    expiryTime?: number;
  }>
): XuiInbound {
  return {
    id,
    up: 0,
    down: 0,
    total: 0,
    remark: `Inbound-${id}`,
    enable: true,
    expiryTime: 0,
    port: 443,
    protocol: 'vless',
    settings: JSON.stringify({
      clients: clients.map((c) => ({
        id: c.id,
        email: c.email,
        limitIp: 0,
        totalGB: c.totalGB ?? 0,
        expiryTime: c.expiryTime ?? FUTURE_EXPIRY_MS,
        enable: c.enable ?? true,
        subId: '',
        reset: 0,
      })),
    }),
    clientStats: clients.map((c, idx) => ({
      id: idx + 1,
      inboundId: id,
      enable: c.enable ?? true,
      email: c.email,
      up: c.up ?? 0,
      down: c.down ?? 0,
      expiryTime: c.expiryTime ?? FUTURE_EXPIRY_MS,
      total: c.totalGB ?? 0,
      reset: 0,
    })),
    streamSettings: '{}',
    tag: `inbound-${id}`,
    sniffing: '{}',
  };
}

function createInstrumentedMockDb(params: {
  tables: Record<string, any[]>;
  delayMs?: number;
  failTable?: { table: string; error: { code?: string; message: string } };
}) {
  const delayMs = params.delayMs ?? 0;
  const queries: RecordedQuery[] = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const db = {
    from(table: string) {
      const filters: Array<{ op: string; col: string; val: any }> = [];
      let orderCol: string | null = null;
      let orderAsc = true;

      const execute = async () => {
        const startedAt = Date.now();
        inFlight += 1;
        if (inFlight > maxConcurrent) {
          maxConcurrent = inFlight;
        }
        try {
          if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
          }

          // Enforce verified production schema: vpn_configs has customer_uid, NOT user_id
          if (table === 'vpn_configs' && filters.some((f) => f.col === 'user_id')) {
            return {
              data: null,
              error: {
                code: '42703',
                message: 'column vpn_configs.user_id does not exist',
              },
            };
          }

          if (params.failTable && params.failTable.table === table) {
            return {
              data: null,
              error: params.failTable.error,
            };
          }

          let rows = structuredClone(params.tables[table] || []);
          for (const f of filters) {
            if (f.op === 'eq') {
              rows = rows.filter((r) => r[f.col] === f.val);
            } else if (f.op === 'ilike') {
              const target = String(f.val || '').toLowerCase();
              rows = rows.filter((r) => String(r[f.col] || '').toLowerCase() === target);
            } else if (f.op === 'in') {
              const set = new Set(Array.isArray(f.val) ? f.val : []);
              rows = rows.filter((r) => set.has(r[f.col]));
            }
          }
          if (orderCol) {
            const col = orderCol;
            rows.sort((a, b) => {
              const av = String(a[col] || '');
              const bv = String(b[col] || '');
              return orderAsc ? av.localeCompare(bv) : bv.localeCompare(av);
            });
          }

          return { data: rows, error: null };
        } finally {
          inFlight -= 1;
          queries.push({
            table,
            filters: [...filters],
            startedAt,
            endedAt: Date.now(),
          });
        }
      };

      const builder: any = {
        select() {
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        ilike(col: string, val: any) {
          filters.push({ op: 'ilike', col, val });
          return builder;
        },
        in(col: string, val: any[]) {
          filters.push({ op: 'in', col, val });
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderCol = col;
          orderAsc = opts?.ascending ?? true;
          return builder;
        },
        limit() {
          return builder;
        },
        maybeSingle: async () => {
          const res = await execute();
          if (res.error) return res;
          return { data: res.data?.[0] ?? null, error: null };
        },
        then(resolve: any, reject: any) {
          return execute().then(resolve, reject);
        },
      };
      return builder;
    },
  };

  return {
    db,
    queries,
    getMaxConcurrent: () => maxConcurrent,
  };
}

test.beforeEach(() => {
  resetXuiServiceCachesForTests();
  resetLastKnownClientTrafficCacheForTests();
});

test('1. getMyConfigs never queries nonexistent vpn_configs.user_id and runs independent queries in bounded parallel batches', async () => {
  const inbound = makeInbound(1, [
    {
      id: ACTIVE_UUID,
      email: 'phase1_active_user',
      enable: true,
      up: 512 * 1024 * 1024,
      down: 2 * 1024 * 1024 * 1024,
      totalGB: 100 * 1024 * 1024 * 1024,
      expiryTime: FUTURE_EXPIRY_MS,
    },
  ]);
  setCachedInbounds([inbound], PANEL_ID);

  const mock = createInstrumentedMockDb({
    delayMs: 60,
    tables: {
      vpn_configs: [
        {
          id: 'cfg-1',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-ACTIVE-1',
          uuid: ACTIVE_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          package_name: 'Dialog SIM 100GB',
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#phase1_active`,
        },
      ],
      orders: [
        {
          id: 'ord-row-1',
          order_id: 'ORD-ACTIVE-1',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Dialog SIM 100GB',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: ACTIVE_UUID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#phase1_active`,
          expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
          traffic_limit: '100GB',
          created_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      vpn_accounts: [
        {
          id: 'acc-1',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-ACTIVE-1',
          uuid: ACTIVE_UUID,
          remark: 'phase1_active_user',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#phase1_active`,
          total_bytes: 100 * 1024 * 1024 * 1024,
          expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
          created_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      vpn_entitlement_grants: [],
    },
  });

  const startedAt = Date.now();
  const result = await getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
    dbClient: mock.db,
    adminDbClient: mock.db,
    currentPanelIdentity: PANEL_ID,
    getCachedInboundsFn: async () => [inbound],
    getLiveInboundFn: async (id) => (id === 1 ? inbound : null),
  });
  const elapsedMs = Date.now() - startedAt;

  // Verify zero queries ever referenced vpn_configs.user_id
  const invalidUserIdQueries = mock.queries.filter(
    (q) => q.table === 'vpn_configs' && q.filters.some((f) => f.col === 'user_id')
  );
  assert.equal(invalidUserIdQueries.length, 0, 'vpn_configs.user_id must never be queried');

  // Verify vpn_configs was queried strictly via customer_uid
  const customerUidQueries = mock.queries.filter(
    (q) => q.table === 'vpn_configs' && q.filters.some((f) => f.col === 'customer_uid' && f.val === CUSTOMER_A_UID)
  );
  assert.equal(customerUidQueries.length, 1);

  // Verify bounded concurrency: parallel batch ran > 1 concurrently and stayed <= 4
  assert.ok(mock.getMaxConcurrent() >= 2, `Expected parallel query execution, saw max concurrency ${mock.getMaxConcurrent()}`);
  assert.ok(mock.getMaxConcurrent() <= 4, `Expected bounded concurrency <= 4, saw ${mock.getMaxConcurrent()}`);

  // Verify latency reflects parallel batching (~2 round-trips * 60ms instead of 6 sequential * 60ms = 360ms+)
  assert.ok(elapsedMs < 300, `Expected parallelized DB lookup under 300ms, got ${elapsedMs}ms`);

  // Verify returned config is live-verified Active
  assert.equal(result.configs.length, 1);
  assert.equal(result.configs[0].uuid, ACTIVE_UUID);
  assert.equal(result.configs[0].status, 'Active');
  assert.equal(result.configs[0].panelStatusVerified, true);
});

test('2. Failed or incomplete Supabase queries fail closed with 503 and NEVER treat failure as VPN deletion', async () => {
  setCachedInbounds([], PANEL_ID);

  for (const failingTable of ['vpn_configs', 'orders', 'vpn_accounts'] as const) {
    const mock = createInstrumentedMockDb({
      tables: {
        vpn_configs: [],
        orders: [],
        vpn_accounts: [],
        vpn_entitlement_grants: [],
      },
      failTable: {
        table: failingTable,
        error: { code: '57014', message: `simulated ${failingTable} query timeout` },
      },
    });

    await assert.rejects(
      () =>
        getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
          dbClient: mock.db,
          adminDbClient: mock.db,
          currentPanelIdentity: PANEL_ID,
        }),
      (err: any) => {
        assert.equal(err.code, 'CUSTOMER_CONFIG_QUERY_FAILED');
        assert.equal(err.status, 503);
        return true;
      },
      `Expected fail-closed 503 error when ${failingTable} query fails`
    );
  }
});

test('3. Rejected, revoked, deleted, expired, and cross-customer VPN security invariants are strictly preserved', async () => {
  const inbound = makeInbound(1, [
    {
      id: ACTIVE_UUID,
      email: 'active_client',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 50 * 1024 * 1024 * 1024,
    },
    {
      id: EXPIRED_UUID,
      email: 'expired_client',
      enable: true,
      expiryTime: PAST_EXPIRY_MS,
      totalGB: 50 * 1024 * 1024 * 1024,
    },
  ]);
  setCachedInbounds([inbound], PANEL_ID);

  const mock = createInstrumentedMockDb({
    tables: {
      vpn_configs: [
        {
          id: 'cfg-active',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-ACTIVE',
          uuid: ACTIVE_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#active`,
        },
        {
          id: 'cfg-expired',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-EXPIRED',
          uuid: EXPIRED_UUID,
          inbound_id: 1,
          status: 'expired',
          panel_identity: PANEL_ID,
          vless_url: `vless://${EXPIRED_UUID}@sg.firevpn.example:443#expired`,
        },
        {
          id: 'cfg-deleted',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-DELETED',
          uuid: DELETED_UUID,
          inbound_id: 1,
          status: 'deleted',
          deleted_from_panel_at: '2026-11-10T00:00:00.000Z',
          panel_identity: PANEL_ID,
          vless_url: `vless://${DELETED_UUID}@sg.firevpn.example:443#deleted`,
        },
        {
          id: 'cfg-other-customer',
          customer_uid: CUSTOMER_B_UID,
          order_id: 'ORD-OTHER',
          uuid: OTHER_CUSTOMER_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${OTHER_CUSTOMER_UUID}@sg.firevpn.example:443#other`,
        },
      ],
      orders: [
        {
          id: 'ord-active',
          order_id: 'ORD-ACTIVE',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Mobitel SIM 50GB',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: ACTIVE_UUID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#active`,
          expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
          traffic_limit: '50GB',
        },
        {
          id: 'ord-expired',
          order_id: 'ORD-EXPIRED',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Dialog Router 50GB',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: EXPIRED_UUID,
          vless_url: `vless://${EXPIRED_UUID}@sg.firevpn.example:443#expired`,
          expiry_date: new Date(PAST_EXPIRY_MS).toISOString(),
          traffic_limit: '50GB',
        },
        {
          id: 'ord-rejected',
          order_id: 'ORD-REJECTED',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Airtel SIM Unlimited',
          status: 'rejected',
          payment_status: 'Rejected',
          provisioning_status: 'revoked',
          reject_reason: 'Payment slip mismatch',
          client_uuid: REJECTED_UUID,
          vless_url: `vless://${REJECTED_UUID}@sg.firevpn.example:443#should-be-redacted`,
        },
        {
          id: 'ord-revoked',
          order_id: 'ORD-REVOKED',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Hutch SIM 100GB',
          status: 'cancelled',
          payment_status: 'Cancelled',
          provisioning_status: 'revoked',
          client_uuid: REVOKED_UUID,
          vless_url: `vless://${REVOKED_UUID}@sg.firevpn.example:443#should-not-leak`,
        },
        {
          id: 'ord-other',
          order_id: 'ORD-OTHER',
          customer_id: CUSTOMER_B_UID,
          email: 'other@example.com',
          package_name: 'Other Customer Plan',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: OTHER_CUSTOMER_UUID,
          vless_url: `vless://${OTHER_CUSTOMER_UUID}@sg.firevpn.example:443#other`,
        },
      ],
      vpn_accounts: [
        {
          id: 'acc-active',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-ACTIVE',
          uuid: ACTIVE_UUID,
          remark: 'active_client',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#active`,
          total_bytes: 50 * 1024 * 1024 * 1024,
          expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
        },
        {
          id: 'acc-expired',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-EXPIRED',
          uuid: EXPIRED_UUID,
          remark: 'expired_client',
          inbound_id: 1,
          status: 'expired',
          panel_identity: PANEL_ID,
          vless_url: `vless://${EXPIRED_UUID}@sg.firevpn.example:443#expired`,
          total_bytes: 50 * 1024 * 1024 * 1024,
          expiry_date: new Date(PAST_EXPIRY_MS).toISOString(),
        },
        {
          id: 'acc-deleted',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-DELETED',
          uuid: DELETED_UUID,
          remark: 'deleted_client',
          inbound_id: 1,
          status: 'deleted',
          deleted_from_panel_at: '2026-11-10T00:00:00.000Z',
          panel_identity: PANEL_ID,
          vless_url: `vless://${DELETED_UUID}@sg.firevpn.example:443#deleted`,
        },
      ],
      vpn_entitlement_grants: [],
    },
  });

  const result = await getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
    dbClient: mock.db,
    adminDbClient: mock.db,
    currentPanelIdentity: PANEL_ID,
    getCachedInboundsFn: async () => [inbound],
    getLiveInboundFn: async (id) => (id === 1 ? inbound : null),
  });

  // Active VPN present & verified
  const activeCfg = result.configs.find((c) => c.uuid === ACTIVE_UUID);
  assert.ok(activeCfg, 'Active config must be returned');
  assert.equal(activeCfg.status, 'Active');

  // Expired VPN present with Expired status (retains renewal visibility)
  const expiredCfg = result.configs.find((c) => c.uuid === EXPIRED_UUID);
  assert.ok(expiredCfg, 'Expired config must remain visible for renewal');
  assert.equal(expiredCfg.status, 'Expired');

  // Deleted VPN excluded from configs and reported in deletedUuids
  assert.equal(
    result.configs.some((c) => c.uuid === DELETED_UUID),
    false,
    'Deleted VPN must never be returned in configs'
  );
  assert.ok(result.deletedUuids.includes(DELETED_UUID));

  // Rejected order rendered as redacted Disabled card with zero credentials exposed
  const rejectedCfg = result.configs.find((c) => c.orderId === 'ORD-REJECTED');
  assert.ok(rejectedCfg, 'Rejected order must remain represented as redacted disabled card');
  assert.equal(rejectedCfg.isRejected, true);
  assert.equal(rejectedCfg.actionsDisabled, true);
  assert.equal(rejectedCfg.status, 'Disabled');
  assert.equal(rejectedCfg.configUrl, '');
  assert.equal(rejectedCfg.uuid, '');

  // Revoked/cancelled order must NOT expose usable credentials
  const leakedRevoked = result.configs.find(
    (c) => c.uuid === REVOKED_UUID || (c.configUrl && String(c.configUrl).includes(REVOKED_UUID))
  );
  assert.equal(leakedRevoked, undefined, 'Revoked VPN credentials must never be exposed');

  // Cross-customer isolation: Customer B's VPN must never appear
  assert.equal(
    result.configs.some((c) => c.uuid === OTHER_CUSTOMER_UUID),
    false,
    'Customer B config must never leak to Customer A'
  );
});

test('4. Controlled before-vs-after benchmark: Phase 1 reduces query count and DB wait latency under equivalent 50ms DB RTT', async () => {
  const inbound = makeInbound(1, [
    {
      id: ACTIVE_UUID,
      email: 'bench_user',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 100 * 1024 * 1024 * 1024,
    },
  ]);
  setCachedInbounds([inbound], PANEL_ID);

  const SIMULATED_DB_RTT_MS = 50;
  const baseTables = {
    vpn_configs: [
      {
        id: 'cfg-bench',
        customer_uid: CUSTOMER_A_UID,
        order_id: 'ORD-BENCH-1',
        uuid: ACTIVE_UUID,
        inbound_id: 1,
        status: 'active',
        panel_identity: PANEL_ID,
        vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#bench`,
      },
    ],
    orders: [
      {
        id: 'ord-bench',
        order_id: 'ORD-BENCH-1',
        customer_id: CUSTOMER_A_UID,
        email: CUSTOMER_A_EMAIL,
        package_name: 'Dialog SIM 100GB',
        status: 'approved',
        payment_status: 'Approved',
        provisioning_status: 'completed',
        client_uuid: ACTIVE_UUID,
        vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#bench`,
        expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
        traffic_limit: '100GB',
      },
    ],
    vpn_accounts: [
      {
        id: 'acc-bench',
        user_id: CUSTOMER_A_UID,
        email: CUSTOMER_A_EMAIL,
        order_id: 'ORD-BENCH-1',
        uuid: ACTIVE_UUID,
        remark: 'bench_user',
        inbound_id: 1,
        status: 'active',
        panel_identity: PANEL_ID,
        vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#bench`,
        total_bytes: 100 * 1024 * 1024 * 1024,
        expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
      },
    ],
    vpn_entitlement_grants: [],
  };

  // Baseline V5.4.4.3 pattern: 7 sequential DB queries (including guaranteed-failing vpn_configs.user_id)
  const beforeMock = createInstrumentedMockDb({ tables: baseTables, delayMs: SIMULATED_DB_RTT_MS });
  const beforeStart = Date.now();
  await beforeMock.db.from('vpn_configs').select('*').eq('user_id', CUSTOMER_A_UID); // guaranteed 400
  await beforeMock.db.from('vpn_configs').select('*').eq('customer_uid', CUSTOMER_A_UID);
  await beforeMock.db.from('orders').select('*').eq('customer_id', CUSTOMER_A_UID);
  await beforeMock.db.from('orders').select('*').ilike('email', CUSTOMER_A_EMAIL);
  await beforeMock.db.from('vpn_entitlement_grants').select('*').in('order_id', ['ord-bench', 'ORD-BENCH-1']);
  await beforeMock.db.from('vpn_accounts').select('*').eq('user_id', CUSTOMER_A_UID).order('created_at', { ascending: false });
  await beforeMock.db.from('vpn_entitlement_grants').select('*').in('client_uuid', [ACTIVE_UUID]);
  const beforeMs = Date.now() - beforeStart;
  const beforeQueryCount = beforeMock.queries.length;

  // Phase 1 V5.4.4.4 actual getMyConfigs() execution under identical 50ms DB RTT
  const afterMock = createInstrumentedMockDb({ tables: baseTables, delayMs: SIMULATED_DB_RTT_MS });
  const afterStart = Date.now();
  const afterRes = await getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
    dbClient: afterMock.db,
    adminDbClient: afterMock.db,
    currentPanelIdentity: PANEL_ID,
    getCachedInboundsFn: async () => [inbound],
    getLiveInboundFn: async (id) => (id === 1 ? inbound : null),
  });
  const afterMs = Date.now() - afterStart;
  const afterQueryCount = afterMock.queries.length;

  assert.equal(afterRes.configs.length, 1);
  assert.equal(beforeQueryCount, 7);
  assert.equal(afterQueryCount, 6);
  assert.ok(
    afterMs < beforeMs * 0.65,
    `Expected Phase 1 parallel DB phase (${afterMs}ms) to be significantly faster than sequential baseline (${beforeMs}ms)`
  );
  console.log(
    `[Phase1 Backend Benchmark @ ${SIMULATED_DB_RTT_MS}ms mock DB RTT] Before: ${beforeQueryCount} sequential queries (${beforeMs}ms, 1 guaranteed HTTP 400) -> After: ${afterQueryCount} parallel-batched queries (${afterMs}ms, 0 HTTP 400, maxConcurrency=${afterMock.getMaxConcurrent()})`
  );
});

test('5. Audit Item 4: Partial parallel DB failure (one query fails while peers succeed) fails closed with 503 and NEVER treats failure as VPN deletion', async () => {
  const inbound = makeInbound(1, [
    {
      id: ACTIVE_UUID,
      email: 'partial_fail_user',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 100 * 1024 * 1024 * 1024,
    },
  ]);
  setCachedInbounds([inbound], PANEL_ID);

  // Customer HAS a valid live VPN in vpn_configs & vpn_accounts, but parallel orders query fails
  const mockOrdersFail = createInstrumentedMockDb({
    delayMs: 25,
    tables: {
      vpn_configs: [
        {
          id: 'cfg-pf',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-PF-1',
          uuid: ACTIVE_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${ACTIVE_UUID}@sg.firevpn.example:443#pf`,
        },
      ],
      orders: [],
      vpn_accounts: [
        {
          id: 'acc-pf',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-PF-1',
          uuid: ACTIVE_UUID,
          remark: 'partial_fail_user',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
        },
      ],
      vpn_entitlement_grants: [],
    },
    failTable: {
      table: 'orders',
      error: { code: '08006', message: 'connection reset during parallel batch 1' },
    },
  });

  await assert.rejects(
    () =>
      getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
        dbClient: mockOrdersFail.db,
        adminDbClient: mockOrdersFail.db,
        currentPanelIdentity: PANEL_ID,
        getCachedInboundsFn: async () => [inbound],
      }),
    (err: any) => {
      assert.equal(err.code, 'CUSTOMER_CONFIG_QUERY_FAILED');
      assert.equal(err.status, 503);
      return true;
    },
    'Partial parallel orders failure must fail closed with 503 rather than returning partial configs or deletion'
  );
});

test('6. Audit Item 4: Parallel Batch 1 preserves totalRequestBudgetMs 504 deadline enforcement', async () => {
  const slowMock = createInstrumentedMockDb({
    delayMs: 250,
    tables: {
      vpn_configs: [],
      orders: [],
      vpn_accounts: [],
      vpn_entitlement_grants: [],
    },
  });

  await assert.rejects(
    () =>
      getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
        dbClient: slowMock.db,
        adminDbClient: slowMock.db,
        currentPanelIdentity: PANEL_ID,
        totalRequestBudgetMs: 60,
      }),
    (err: any) => {
      assert.equal(err.code, 'CUSTOMER_REQUEST_DEADLINE_EXCEEDED');
      assert.equal(err.status, 504);
      return true;
    },
    'Slow parallel DB batch must fail cleanly with 504 CUSTOMER_REQUEST_DEADLINE_EXCEEDED'
  );
});

test('7. Audit Item 4: Parallel Batch 2 preserves entitlement grant revocation vs renewal rejection and email ownership conflict isolation', async () => {
  const RENEWAL_PRESERVED_UUID = '11111111-2222-4333-8444-555555555506';
  const REVOKED_NEW_ORDER_UUID = '11111111-2222-4333-8444-555555555507';
  const CONFLICT_OTHER_OWNER_UUID = '99999999-2222-4333-8444-555555555588';

  const inbound = makeInbound(1, [
    {
      id: RENEWAL_PRESERVED_UUID,
      email: 'renewal_preserved_client',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 100 * 1024 * 1024 * 1024,
    },
    {
      id: REVOKED_NEW_ORDER_UUID,
      email: 'revoked_new_order_client',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 100 * 1024 * 1024 * 1024,
    },
    {
      id: CONFLICT_OTHER_OWNER_UUID,
      email: 'other_owner_client',
      enable: true,
      expiryTime: FUTURE_EXPIRY_MS,
      totalGB: 100 * 1024 * 1024 * 1024,
    },
  ]);
  setCachedInbounds([inbound], PANEL_ID);

  const mock = createInstrumentedMockDb({
    delayMs: 20,
    tables: {
      vpn_configs: [
        {
          id: 'cfg-renew-preserved',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-BASE-VALID',
          uuid: RENEWAL_PRESERVED_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${RENEWAL_PRESERVED_UUID}@sg.firevpn.example:443#renew-preserved`,
        },
        {
          id: 'cfg-revoked-new',
          customer_uid: CUSTOMER_A_UID,
          order_id: 'ORD-NEW-REVOKED',
          uuid: REVOKED_NEW_ORDER_UUID,
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${REVOKED_NEW_ORDER_UUID}@sg.firevpn.example:443#revoked-new`,
        },
      ],
      orders: [
        {
          id: 'ord-base-valid',
          order_id: 'ORD-BASE-VALID',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Dialog SIM 100GB',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: RENEWAL_PRESERVED_UUID,
          vless_url: `vless://${RENEWAL_PRESERVED_UUID}@sg.firevpn.example:443#renew-preserved`,
          expiry_date: new Date(FUTURE_EXPIRY_MS).toISOString(),
          traffic_limit: '100GB',
        },
        {
          id: 'ord-new-revoked',
          order_id: 'ORD-NEW-REVOKED',
          customer_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Hutch SIM 100GB',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'provisional',
          client_uuid: REVOKED_NEW_ORDER_UUID,
          vless_url: `vless://${REVOKED_NEW_ORDER_UUID}@sg.firevpn.example:443#revoked-new`,
        },
        // Ownership conflict: matches CUSTOMER_A_EMAIL via legacy email column, but customer_id belongs to CUSTOMER_B_UID!
        {
          id: 'ord-email-conflict',
          order_id: 'ORD-CONFLICT-B',
          customer_id: CUSTOMER_B_UID,
          email: CUSTOMER_A_EMAIL,
          package_name: 'Customer B Conflict Plan',
          status: 'approved',
          payment_status: 'Approved',
          provisioning_status: 'completed',
          client_uuid: CONFLICT_OTHER_OWNER_UUID,
          vless_url: `vless://${CONFLICT_OTHER_OWNER_UUID}@sg.firevpn.example:443#conflict-b`,
        },
      ],
      vpn_accounts: [
        {
          id: 'acc-renew-preserved',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-BASE-VALID',
          uuid: RENEWAL_PRESERVED_UUID,
          remark: 'renewal_preserved_client',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${RENEWAL_PRESERVED_UUID}@sg.firevpn.example:443#renew-preserved`,
        },
        {
          id: 'acc-revoked-new',
          user_id: CUSTOMER_A_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-NEW-REVOKED',
          uuid: REVOKED_NEW_ORDER_UUID,
          remark: 'revoked_new_order_client',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${REVOKED_NEW_ORDER_UUID}@sg.firevpn.example:443#revoked-new`,
        },
        // Ownership conflict row in vpn_accounts with Customer B user_id but matching email
        {
          id: 'acc-conflict-b',
          user_id: CUSTOMER_B_UID,
          email: CUSTOMER_A_EMAIL,
          order_id: 'ORD-CONFLICT-B',
          uuid: CONFLICT_OTHER_OWNER_UUID,
          remark: 'other_owner_client',
          inbound_id: 1,
          status: 'active',
          panel_identity: PANEL_ID,
          vless_url: `vless://${CONFLICT_OTHER_OWNER_UUID}@sg.firevpn.example:443#conflict-b`,
        },
      ],
      vpn_entitlement_grants: [
        // Rejected renewal grant MUST NOT hide Customer A's pre-existing valid VPN
        {
          id: 'grant-renewal-rejected',
          order_id: 'ORD-RENEWAL-REJECTED-1',
          client_uuid: RENEWAL_PRESERVED_UUID,
          grant_type: 'renewal',
          status: 'revoked',
          reject_reason: 'Renewal slip unclear',
        },
        // Revoked new_order grant MUST strictly block credentials for REVOKED_NEW_ORDER_UUID
        {
          id: 'grant-new-order-revoked',
          order_id: 'ORD-NEW-REVOKED',
          client_uuid: REVOKED_NEW_ORDER_UUID,
          grant_type: 'new_order',
          status: 'revoked',
          reject_reason: 'Fake payment slip',
        },
      ],
    },
  });

  const result = await getMyConfigs(CUSTOMER_A_UID, CUSTOMER_A_EMAIL, undefined, {
    dbClient: mock.db,
    adminDbClient: mock.db,
    currentPanelIdentity: PANEL_ID,
    getCachedInboundsFn: async () => [inbound],
    getLiveInboundFn: async (id) => (id === 1 ? inbound : null),
  });

  // 1. Pre-existing VPN with a rejected renewal grant stays Active & intact
  const preserved = result.configs.find((c) => c.uuid === RENEWAL_PRESERVED_UUID);
  assert.ok(preserved, 'Existing valid VPN must remain visible when a renewal grant is rejected');
  assert.equal(preserved.status, 'Active');

  // 2. Revoked new_order grant MUST NEVER expose live credentials
  const leakedRevokedNew = result.configs.find(
    (c) =>
      c.uuid === REVOKED_NEW_ORDER_UUID ||
      (c.configUrl && String(c.configUrl).includes(REVOKED_NEW_ORDER_UUID))
  );
  assert.equal(leakedRevokedNew, undefined, 'Revoked new_order grant must never expose usable VPN credentials');

  // 3. Ownership conflict row belonging to CUSTOMER_B_UID (even with matching email) MUST NEVER leak to Customer A
  const leakedOtherOwner = result.configs.find(
    (c) =>
      c.uuid === CONFLICT_OTHER_OWNER_UUID ||
      c.orderId === 'ORD-CONFLICT-B' ||
      (c.configUrl && String(c.configUrl).includes(CONFLICT_OTHER_OWNER_UUID))
  );
  assert.equal(leakedOtherOwner, undefined, 'Email-matching row owned by another user_id/customer_id must never leak');
});

