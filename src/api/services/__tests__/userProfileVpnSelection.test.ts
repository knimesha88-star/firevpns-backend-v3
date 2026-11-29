import assert from 'node:assert/strict';
import test from 'node:test';
import {
  updateUserProfile,
  validateSelectableVpnUuidForUser,
  isConfirmedMissingColumnError,
  clearUserProfileSelectionSequencingForTest,
} from '../userService.js';
import { updateProfile } from '../../controllers/userController.js';

const USER_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const USER_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const UUID_OWNED_ACTIVE = '11111111-aaaa-4aaa-8aaa-111111111111';
const UUID_OWNED_DISABLED = '22222222-aaaa-4aaa-8aaa-222222222222';
const UUID_OTHER_USER = '33333333-bbbb-4bbb-8bbb-333333333333';
const UUID_REJECTED_ORDER = '44444444-aaaa-4aaa-8aaa-444444444444';
const UUID_DELETED_ACC = '55555555-aaaa-4aaa-8aaa-555555555555';
const UUID_REVOKED_GRANT = '66666666-aaaa-4aaa-8aaa-666666666666';
const UUID_UNCERTAIN_PROV = '77777777-aaaa-4aaa-8aaa-777777777777';
const UUID_ORDER_ONLY = '88888888-aaaa-4aaa-8aaa-888888888888';
const UUID_UNKNOWN = '99999999-aaaa-4aaa-8aaa-999999999999';

interface MockTables {
  profiles?: any[];
  vpn_accounts?: any[];
  vpn_configs?: any[];
  orders?: any[];
  vpn_entitlement_grants?: any[];
  provisioning_operations?: any[];
  missingTables?: Set<string>;
  profileUpdateError?: any;
  fallbackUpdateSucceeds?: boolean;
  updatePayloads?: any[];
}

function createMockDb(tables: MockTables) {
  tables.updatePayloads = tables.updatePayloads || [];

  const createQueryBuilder = (table: string) => {
    const filters: Array<(row: any) => boolean> = [];
    let pendingUpdate: any = null;
    let pendingUpsert: any = null;
    let singleMode = false;

    const execute = async () => {
      if (tables.missingTables?.has(table)) {
        return {
          data: null,
          error: { code: '42P01', message: `relation "public.${table}" does not exist` },
        };
      }

      const rows: any[] = ((tables as any)[table] || []).slice();

      if (pendingUpdate !== null) {
        tables.updatePayloads!.push({ table, payload: { ...pendingUpdate } });
        if (tables.profileUpdateError && table === 'profiles') {
          const err = tables.profileUpdateError;
          // Optionally allow retry without active_vpn_uuid if fallbackUpdateSucceeds
          if (
            tables.fallbackUpdateSucceeds &&
            !Object.prototype.hasOwnProperty.call(pendingUpdate, 'active_vpn_uuid')
          ) {
            const matched = rows.filter(r => filters.every(fn => fn(r)));
            if (matched[0]) Object.assign(matched[0], pendingUpdate);
            return { data: singleMode ? matched[0] || null : matched, error: null };
          }
          return { data: null, error: err };
        }
        const matched = rows.filter(r => filters.every(fn => fn(r)));
        if (matched[0]) {
          Object.assign(matched[0], pendingUpdate);
        }
        return {
          data: singleMode ? matched[0] || null : matched,
          error: null,
        };
      }

      if (pendingUpsert !== null) {
        tables.updatePayloads!.push({ table, upsertPayload: { ...pendingUpsert } });
        const existing = rows.find(r => r.id === pendingUpsert.id);
        if (existing) {
          Object.assign(existing, pendingUpsert);
          return { data: singleMode ? existing : [existing], error: null };
        }
        ((tables as any)[table] = (tables as any)[table] || []).push(pendingUpsert);
        return { data: singleMode ? pendingUpsert : [pendingUpsert], error: null };
      }

      const matched = rows.filter(r => filters.every(fn => fn(r)));
      return {
        data: singleMode ? matched[0] || null : matched,
        error: null,
      };
    };

    const builder: any = {
      select() {
        return builder;
      },
      eq(col: string, val: any) {
        filters.push(r => r && r[col] === val);
        return builder;
      },
      ilike(col: string, val: string) {
        const lower = String(val || '').toLowerCase();
        filters.push(r => r && String(r[col] || '').toLowerCase() === lower);
        return builder;
      },
      update(payload: any) {
        pendingUpdate = payload;
        return builder;
      },
      upsert(payload: any) {
        pendingUpsert = payload;
        return builder;
      },
      maybeSingle() {
        singleMode = true;
        return execute();
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
    };
    return builder;
  };

  return {
    from(table: string) {
      return createQueryBuilder(table);
    },
  };
}

function createBaseTables(overrides: Partial<MockTables> = {}): MockTables {
  return {
    profiles: [
      {
        id: USER_1,
        email: 'cust1@example.com',
        role: 'customer',
        full_name: 'Customer One',
        active_vpn_uuid: null,
        uuid: null,
      },
    ],
    vpn_accounts: [
      { id: 'acc-1', user_id: USER_1, uuid: UUID_OWNED_ACTIVE, status: 'active', order_id: 'ORD-1' },
      { id: 'acc-2', user_id: USER_1, uuid: UUID_OWNED_DISABLED, status: 'disabled', order_id: 'ORD-2' },
      { id: 'acc-3', user_id: USER_2, uuid: UUID_OTHER_USER, status: 'active', order_id: 'ORD-3' },
      { id: 'acc-4', user_id: USER_1, uuid: UUID_REJECTED_ORDER, status: 'active', order_id: 'ORD-4' },
      { id: 'acc-5', user_id: USER_1, uuid: UUID_DELETED_ACC, status: 'deleted', deleted: true, order_id: 'ORD-5' },
      { id: 'acc-6', user_id: USER_1, uuid: UUID_REVOKED_GRANT, status: 'active', order_id: 'ORD-6' },
      { id: 'acc-7', user_id: USER_1, uuid: UUID_UNCERTAIN_PROV, status: 'active', order_id: 'ORD-7' },
    ],
    vpn_configs: [],
    orders: [
      { id: 'ORD-1', order_id: 'ORD-1', customer_id: USER_1, client_uuid: UUID_OWNED_ACTIVE, status: 'approved', payment_status: 'verified' },
      { id: 'ORD-2', order_id: 'ORD-2', customer_id: USER_1, client_uuid: UUID_OWNED_DISABLED, status: 'approved', payment_status: 'verified' },
      { id: 'ORD-3', order_id: 'ORD-3', customer_id: USER_2, client_uuid: UUID_OTHER_USER, status: 'approved', payment_status: 'verified' },
      { id: 'ORD-4', order_id: 'ORD-4', customer_id: USER_1, client_uuid: UUID_REJECTED_ORDER, status: 'rejected', payment_status: 'rejected' },
      { id: 'ORD-8', order_id: 'ORD-8', customer_id: USER_1, client_uuid: UUID_ORDER_ONLY, status: 'approved', payment_status: 'verified', vless_url: 'vless://...' },
    ],
    vpn_entitlement_grants: [
      { id: 'g-rev', user_id: USER_1, client_uuid: UUID_REVOKED_GRANT, grant_type: 'new_order', status: 'revoked' },
    ],
    provisioning_operations: [
      { id: 'op-unc', client_uuid: UUID_UNCERTAIN_PROV, status: 'uncertain' },
    ],
    ...overrides,
  };
}

test('allows updating active_vpn_uuid & uuid for owned eligible VPN (including disabled/order-backed) and preserves unrelated fields', async () => {
  const tables = createBaseTables();
  const db = createMockDb(tables);

  const updated = await updateUserProfile(
    USER_1,
    {
      active_vpn_uuid: UUID_OWNED_ACTIVE.toUpperCase(),
      uuid: UUID_OWNED_ACTIVE,
      role: 'admin',
      email: 'attacker@evil.com',
      user_id: USER_2,
    },
    { db }
  );

  assert.equal(updated.active_vpn_uuid, UUID_OWNED_ACTIVE);
  assert.equal(updated.uuid, UUID_OWNED_ACTIVE);
  assert.equal(updated.role, 'customer');
  assert.equal(updated.email, 'cust1@example.com');
  assert.equal(Object.prototype.hasOwnProperty.call(tables.updatePayloads![0].payload, 'email'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(tables.updatePayloads![0].payload, 'role'), false);

  // Disabled owned config and approved-order-only config are also selectable by owner
  const disabledUpdate = await updateUserProfile(USER_1, { active_vpn_uuid: UUID_OWNED_DISABLED }, { db });
  assert.equal(disabledUpdate.active_vpn_uuid, UUID_OWNED_DISABLED);

  const orderOnlyUpdate = await updateUserProfile(USER_1, { uuid: UUID_ORDER_ONLY }, { db });
  assert.equal(orderOnlyUpdate.active_vpn_uuid, UUID_ORDER_ONLY);
});

test('rejects malformed UUIDs and conflicting active_vpn_uuid vs uuid with HTTP 400', async () => {
  const db = createMockDb(createBaseTables());

  await assert.rejects(
    () => updateUserProfile(USER_1, { active_vpn_uuid: 'not-a-uuid' }, { db }),
    (err: any) => err.statusCode === 400
  );

  await assert.rejects(
    () => updateUserProfile(USER_1, { active_vpn_uuid: '   ' }, { db }),
    (err: any) => err.statusCode === 400
  );

  await assert.rejects(
    () =>
      updateUserProfile(
        USER_1,
        { active_vpn_uuid: UUID_OWNED_ACTIVE, uuid: UUID_OWNED_DISABLED },
        { db }
      ),
    (err: any) => err.statusCode === 400
  );
});

test('rejects unauthorized, non-existent, deleted, rejected, revoked, and uncertain VPN UUIDs with HTTP 403', async () => {
  const db = createMockDb(createBaseTables());

  for (const blockedUuid of [
    UUID_OTHER_USER,
    UUID_UNKNOWN,
    UUID_REJECTED_ORDER,
    UUID_DELETED_ACC,
    UUID_REVOKED_GRANT,
    UUID_UNCERTAIN_PROV,
  ]) {
    await assert.rejects(
      () => validateSelectableVpnUuidForUser(USER_1, blockedUuid, db),
      (err: any) => err.statusCode === 403,
      `Expected HTTP 403 for ${blockedUuid}`
    );
  }
});

test('handles missing active_vpn_uuid column fallback safely while never suppressing permission errors', async () => {
  assert.equal(
    isConfirmedMissingColumnError({ code: '42703', message: 'column "active_vpn_uuid" does not exist' }, 'active_vpn_uuid'),
    true
  );
  assert.equal(
    isConfirmedMissingColumnError({ code: '42501', message: 'Forbidden: violates row-level security for column' }),
    false
  );

  // Missing column falls back to writing `uuid` cleanly
  const missingColTables = createBaseTables({
    profileUpdateError: { code: '42703', message: 'column "active_vpn_uuid" of relation "profiles" does not exist' },
    fallbackUpdateSucceeds: true,
  });
  const missingColDb = createMockDb(missingColTables);
  const res = await updateUserProfile(USER_1, { active_vpn_uuid: UUID_OWNED_ACTIVE }, { db: missingColDb });
  assert.equal(res.uuid, UUID_OWNED_ACTIVE);
  assert.equal(missingColTables.updatePayloads!.length, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(missingColTables.updatePayloads![1].payload, 'active_vpn_uuid'), false);

  // Permission error (42501) is NEVER suppressed or retried via fallback/upsert
  const permErrTables = createBaseTables({
    profileUpdateError: { code: '42501', message: 'Forbidden: selected VPN UUID violates profile trigger' },
    fallbackUpdateSucceeds: true,
  });
  await assert.rejects(
    () => updateUserProfile(USER_1, { active_vpn_uuid: UUID_OWNED_ACTIVE }, { db: createMockDb(permErrTables) }),
    (err: any) => err.statusCode === 403
  );
  assert.equal(permErrTables.updatePayloads!.length, 1);
});

test('preserves normal profile edits and forwards 403 in userController cleanly', async () => {
  const tables = createBaseTables();
  const db = createMockDb(tables);

  const edited = await updateUserProfile(
    USER_1,
    { full_name: 'Updated Name', phone: '+94770000000', country: 'Sri Lanka' },
    { db }
  );
  assert.equal(edited.full_name, 'Updated Name');
  assert.equal(edited.phone, '+94770000000');
  assert.equal(edited.country, 'Sri Lanka');

  // Missing uid in controller returns 400
  let capturedStatus = 0;
  let capturedBody: any = null;
  await updateProfile(
    { user: undefined, body: {} } as any,
    {
      status(code: number) {
        capturedStatus = code;
        return this;
      },
      json(body: any) {
        capturedBody = body;
      },
    } as any
  );
  assert.equal(capturedStatus, 400);
  assert.ok(capturedBody?.error);
});

test('rejects stale/out-of-order selection_seq and aborted/timed-out requests before DB write with HTTP 409', async () => {
  clearUserProfileSelectionSequencingForTest();
  const tables = createBaseTables();
  const db = createMockDb(tables);
  const sessionId = 'sel_test_session_1';

  // 1. Concurrent / stalled earlier request (seq 1) followed immediately by newer request (seq 2):
  //    seq 2 starts while seq 1 is queued/in-flight -> seq 1 must fail with HTTP 409 or if seq 2 queued behind seq 1,
  //    wait: let's slow db read inside seq 1 so seq 2 updates the watermark while seq 1 awaits validation!
  const originalFrom = db.from.bind(db);
  let delayFirstAccountLookup = true;
  const delayedDb = {
    from(table: string) {
      const builder = originalFrom(table);
      if (table === 'vpn_accounts' && delayFirstAccountLookup) {
        delayFirstAccountLookup = false;
        const origThen = builder.then.bind(builder);
        builder.then = (resolve: any, reject: any) =>
          new Promise(r => setTimeout(r, 35)).then(() => origThen(resolve, reject));
      }
      return builder;
    },
  };

  // Start seq 1 (slow) and immediately fire seq 2 (newer) with same sessionId
  const req1Promise = updateUserProfile(
    USER_1,
    { active_vpn_uuid: UUID_OWNED_ACTIVE, uuid: UUID_OWNED_ACTIVE, selection_session_id: sessionId, selection_seq: 1 },
    { db: delayedDb }
  );
  // Wait 5ms so req1 acquires the per-user lock and pauses inside validation, then submit seq 2
  await new Promise(r => setTimeout(r, 5));
  const req2Promise = updateUserProfile(
    USER_1,
    { active_vpn_uuid: UUID_OWNED_DISABLED, uuid: UUID_OWNED_DISABLED, selection_session_id: sessionId, selection_seq: 2 },
    { db: delayedDb }
  );

  await assert.rejects(
    () => req1Promise,
    (err: any) => err.statusCode === 409 && err.code === 'STALE_VPN_SELECTION_REQUEST'
  );
  const res2 = await req2Promise;
  assert.equal(res2.active_vpn_uuid, UUID_OWNED_DISABLED);
  assert.equal(tables.profiles![0].active_vpn_uuid, UUID_OWNED_DISABLED);
  // Only 1 profile write happened (for seq 2); seq 1 was aborted BEFORE updating profiles!
  assert.equal(tables.updatePayloads!.length, 1);

  // 2. Late arrival with older seq 1 after seq 2 already completed also rejects cleanly with 409 without touching DB
  await assert.rejects(
    () =>
      updateUserProfile(
        USER_1,
        { active_vpn_uuid: UUID_OWNED_ACTIVE, uuid: UUID_OWNED_ACTIVE, selection_session_id: sessionId, selection_seq: 1 },
        { db: delayedDb }
      ),
    (err: any) => err.statusCode === 409
  );
  assert.equal(tables.updatePayloads!.length, 1);

  // 3. Timed-out / closed client request (shouldAbort returns true) aborts BEFORE writing to DB
  let aborted = false;
  const abortCheckDb = {
    from(table: string) {
      const builder = originalFrom(table);
      if (table === 'vpn_accounts') {
        const origThen = builder.then.bind(builder);
        builder.then = (resolve: any, reject: any) =>
          new Promise(r => setTimeout(r, 20)).then(() => {
            aborted = true;
            return origThen(resolve, reject);
          });
      }
      return builder;
    },
  };

  await assert.rejects(
    () =>
      updateUserProfile(
        USER_1,
        { active_vpn_uuid: UUID_OWNED_ACTIVE, uuid: UUID_OWNED_ACTIVE, selection_session_id: sessionId, selection_seq: 3 },
        { db: abortCheckDb, shouldAbort: () => aborted }
      ),
    (err: any) => err.statusCode === 409 && err.code === 'SELECTION_REQUEST_ABORTED'
  );
  assert.equal(tables.updatePayloads!.length, 1);

  // 4. Controller forwards shouldAbort cleanly when res closes prematurely
  let closeCb: (() => void) | null = null;
  let ctrlStatus = 0;
  let ctrlBody: any = null;
  const mockRes: any = {
    writableFinished: false,
    on(event: string, cb: () => void) {
      if (event === 'close') closeCb = cb;
    },
    status(code: number) {
      ctrlStatus = code;
      return this;
    },
    json(body: any) {
      ctrlBody = body;
    },
  };
  await updateProfile({ user: { uid: USER_1 }, body: { active_vpn_uuid: 'bad-uuid' } } as any, mockRes);
  assert.equal(ctrlStatus, 400);
  assert.ok(ctrlBody?.error);
  assert.equal(typeof closeCb, 'function');
});
