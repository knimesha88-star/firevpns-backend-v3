import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerTelegramCallbackQuery,
  handleTelegramCallbackQuery,
  verifyTelegramAdminAuthorization,
} from '../telegramService.js';
import { createTelegramWebhookHandler } from '../../routes/telegramRoutes.js';

function createTelegramMockDb(options?: {
  orders?: any[];
  renew_requests?: any[];
  vpn_configs?: any[];
  failTable?: string;
  failError?: any;
}) {
  const tables: Record<string, any[]> = {
    orders: (options?.orders || []).map((r) => ({ ...r })),
    renew_requests: (options?.renew_requests || []).map((r) => ({ ...r })),
    vpn_configs: (options?.vpn_configs || []).map((r) => ({ ...r })),
  };

  return {
    tables,
    from(table: string) {
      const filters: Array<{ op: 'eq' | 'or'; col?: string; val?: any; expr?: string }> = [];

      const runSelect = () => {
        if (options?.failTable === table) {
          return {
            data: null,
            error: options.failError || {
              code: 'SERVICE_ROLE_UNAVAILABLE',
              message: 'Privileged database client is unavailable.',
            },
          };
        }
        const rows = (tables[table] || []).filter((row) => {
          return filters.every((f) => {
            if (f.op === 'eq' && f.col) {
              return String(row[f.col] ?? '') === String(f.val ?? '');
            }
            if (f.op === 'or' && f.expr) {
              const clauses = f.expr.split(',').map((c) => c.trim());
              return clauses.some((clause) => {
                const m = clause.match(/^([^.]+)\.eq\.(.+)$/);
                if (!m) return false;
                return String(row[m[1]] ?? '') === m[2];
              });
            }
            return true;
          });
        });
        return { data: rows[0] ? { ...rows[0] } : null, error: null };
      };

      const builder: any = {
        select() {
          return builder;
        },
        eq(col: string, val: any) {
          filters.push({ op: 'eq', col, val });
          return builder;
        },
        or(expr: string) {
          filters.push({ op: 'or', expr });
          return builder;
        },
        async maybeSingle() {
          return runSelect();
        },
      };

      return builder;
    },
  };
}

function createMockExpressRes() {
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: any) {
      body = payload;
      return res;
    },
    getStatus: () => statusCode,
    getBody: () => body,
  };
  return res;
}

// -----------------------------------------------------------------------------
// 1. All four actions: processing ack BEFORE execution + clear success feedback + verified dbClient
// -----------------------------------------------------------------------------
test('TB1: All four actions (approve_order, reject_order, approve_renew, reject_renew) ack before execution, pass dbClient, and update messages', async () => {
  const scenarios: Array<{
    callbackData: string;
    expectedProcessingText: RegExp;
    expectedFinalStatus: 'APPROVED' | 'REJECTED';
    isRenew: boolean;
  }> = [
    {
      callbackData: 'approve_order:ORD-TB-1001',
      expectedProcessingText: /Approving order #ORD-TB-1001/,
      expectedFinalStatus: 'APPROVED',
      isRenew: false,
    },
    {
      callbackData: 'reject_order:ORD-TB-1001',
      expectedProcessingText: /Rejecting order #ORD-TB-1001/,
      expectedFinalStatus: 'REJECTED',
      isRenew: false,
    },
    {
      callbackData: 'approve_renew:ren-tb-2001',
      expectedProcessingText: /Approving renewal #ren-tb-2001/,
      expectedFinalStatus: 'APPROVED',
      isRenew: true,
    },
    {
      callbackData: 'reject_renew:ren-tb-2001',
      expectedProcessingText: /Rejecting renewal #ren-tb-2001/,
      expectedFinalStatus: 'REJECTED',
      isRenew: true,
    },
  ];

  for (const sc of scenarios) {
    const events: string[] = [];
    const ackCalls: Array<{ qid: string; text?: string; showAlert?: boolean }> = [];
    const editCalls: any[] = [];
    const followUps: any[] = [];
    let receivedDbClient: any = null;

    const db = createTelegramMockDb({
      orders: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          order_id: 'ORD-TB-1001',
          status: 'pending',
          payment_status: 'Pending Verification',
          provisioning_status: 'provisional',
          client_uuid: 'aaaa1111-2222-4333-8444-555566667777',
          vless_url: 'vless://test',
          email: 'cust@example.com',
        },
      ],
      renew_requests: [
        {
          id: 'ren-tb-2001',
          status: 'pending',
          provisioning_status: 'provisional',
          user_email: 'cust@example.com',
          plan_name: 'Dialog Unlimited',
        },
      ],
    });

    await handleTelegramCallbackQuery(
      {
        id: `cbq-${sc.callbackData}`,
        from: { id: 555001, username: 'fire_admin' },
        data: sc.callbackData,
        message: {
          message_id: 901,
          chat: { id: 555001 },
          text: `Notification for ${sc.callbackData}`,
        },
      },
      {
        dbClient: db,
        verifyAdminFn: async () => ({ authorized: true }),
        answerCallbackFn: async (qid, text, showAlert) => {
          events.push('answerCallback');
          ackCalls.push({ qid, text, showAlert });
          return true;
        },
        sendFollowUpFn: async (chatId, text, replyTo) => {
          events.push('sendFollowUp');
          followUps.push({ chatId, text, replyTo });
          return true;
        },
        editOrderMessageFn: async (params) => {
          events.push('editOrderMsg');
          editCalls.push(params);
          return true;
        },
        editRenewMessageFn: async (params) => {
          events.push('editRenewMsg');
          editCalls.push(params);
          return true;
        },
        executeOrderApprovalFn: async (_id, _inb, opts) => {
          events.push('executeAction');
          receivedDbClient = opts?.dbClient;
          return { success: true, uuid: 'aaaa1111-2222-4333-8444-555566667777' };
        },
        executeOrderRejectionFn: async (_id, _reason, opts) => {
          events.push('executeAction');
          receivedDbClient = opts?.dbClient;
          return { success: true };
        },
        executeRenewalApprovalFn: async (_id, opts) => {
          events.push('executeAction');
          receivedDbClient = opts?.dbClient;
          return { success: true, uuid: 'bbbb1111-2222-4333-8444-555566667777', newExpiryIso: '2027-01-01T00:00:00.000Z' };
        },
        executeRenewalRejectionFn: async (_id, _reason, opts) => {
          events.push('executeAction');
          receivedDbClient = opts?.dbClient;
          return { success: true };
        },
      }
    );

    assert.equal(ackCalls.length, 1, `${sc.callbackData}: must acknowledge callback once before execution`);
    assert.match(ackCalls[0].text || '', sc.expectedProcessingText);
    assert.equal(events[0], 'answerCallback', `${sc.callbackData}: answerCallback MUST precede executeAction`);
    assert.equal(events[1], 'executeAction', `${sc.callbackData}: executeAction must run after processing ack`);
    assert.equal(events[2], sc.isRenew ? 'editRenewMsg' : 'editOrderMsg');
    assert.equal(receivedDbClient, db, `${sc.callbackData}: verified dbClient must be forwarded to controller`);
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].finalStatus, sc.expectedFinalStatus);
    assert.equal(followUps.length, 0, 'No extra follow-up needed when original message edit succeeded');
  }
});

// -----------------------------------------------------------------------------
// 2. Slow REJECT_ORDER acknowledges BEFORE slow 3X-UI revocation completes, and falls back to follow-up if edit fails
// -----------------------------------------------------------------------------
test('TB2: Slow REJECT_ORDER acknowledges callback immediately before slow 3X-UI revocation and sends fallback confirmation if message edit fails', async () => {
  const timeline: string[] = [];
  const followUps: Array<{ chatId: string | number; text: string; replyTo?: number }> = [];

  const db = createTelegramMockDb({
    orders: [
      {
        id: '22222222-2222-4222-8222-222222222222',
        order_id: 'ORD-SLOW-REJ-1',
        status: 'pending',
        payment_status: 'Pending Verification',
        provisioning_status: 'provisional',
        client_uuid: 'cccc1111-2222-4333-8444-555566667777',
        vless_url: 'vless://provisional',
      },
    ],
  });

  await handleTelegramCallbackQuery(
    {
      id: 'cbq-slow-reject',
      from: { id: 555001, username: 'fire_admin' },
      data: 'reject_order:ORD-SLOW-REJ-1',
      message: {
        message_id: 902,
        chat: { id: -100123456 },
        text: 'Order #ORD-SLOW-REJ-1',
      },
    },
    {
      dbClient: db,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async (_qid, text) => {
        timeline.push(`ack:${text}`);
        return true;
      },
      executeOrderRejectionFn: async () => {
        timeline.push('revoke:start');
        await new Promise((r) => setTimeout(r, 40));
        timeline.push('revoke:done');
        return { success: true };
      },
      editOrderMessageFn: async () => {
        timeline.push('edit:failed');
        return false;
      },
      sendFollowUpFn: async (chatId, text, replyTo) => {
        timeline.push('followup:sent');
        followUps.push({ chatId, text, replyTo });
        return true;
      },
    }
  );

  assert.equal(timeline[0], 'ack:⏳ Rejecting order #ORD-SLOW-REJ-1...');
  assert.equal(timeline[1], 'revoke:start');
  assert.equal(timeline[2], 'revoke:done');
  assert.equal(timeline[3], 'edit:failed');
  assert.equal(timeline[4], 'followup:sent');
  assert.equal(followUps.length, 1);
  assert.match(followUps[0].text, /Order #ORD-SLOW-REJ-1 REJECTED/);
  assert.equal(followUps[0].replyTo, 902);
});

// -----------------------------------------------------------------------------
// 3. Expired / failed callback acknowledgement NEVER suppresses follow-up error notification
// -----------------------------------------------------------------------------
test('TB3: Failed or expired answerCallbackQuery (HTTP 400 query too old) triggers sanitized follow-up error reply on BOTH pre-ack DB errors and post-ack downstream errors', async () => {
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN_SECRET_VALUE';

  try {
    // 3a: Unit check on answerTelegramCallbackQuery returning false on HTTP 400 expired query
    const expiredOk = await answerTelegramCallbackQuery(
      'cbq-expired-400',
      'Processing...',
      false,
      (async () =>
        ({
          ok: false,
          status: 400,
          json: async () => ({
            ok: false,
            error_code: 400,
            description: 'Bad Request: query is too old and response timeout expired or query ID is invalid',
          }),
        }) as any) as typeof fetch
    );
    assert.equal(expiredOk, false, 'Expired Telegram callback ack must return false');

    // 3b: Error BEFORE processing ack (DB query fails) + catch answerCallback returns false -> MUST send follow-up error AND MUST NOT strip keyboard
    const followUpsPreAck: any[] = [];
    const removedKeyboards: any[] = [];
    const failingDb = createTelegramMockDb({
      failTable: 'orders',
      failError: { code: 'SERVICE_ROLE_UNAVAILABLE', message: 'Privileged database client is unavailable.' },
    });

    await handleTelegramCallbackQuery(
      {
        id: 'cbq-pre-ack-fail',
        from: { id: 555001, username: 'fire_admin' },
        data: 'reject_order:ORD-DB-FAIL-1',
        message: {
          message_id: 903,
          chat: { id: -100123456 },
          text: 'Order #ORD-DB-FAIL-1',
        },
      },
      {
        dbClient: failingDb,
        verifyAdminFn: async () => ({ authorized: true }),
        answerCallbackFn: async () => false, // Simulates expired callback query ID
        removeInlineKeyboardFn: async (cid, mid) => {
          removedKeyboards.push({ cid, mid });
          return true;
        },
        sendFollowUpFn: async (chatId, text, replyTo) => {
          followUpsPreAck.push({ chatId, text, replyTo });
          return true;
        },
      }
    );

    assert.equal(removedKeyboards.length, 0, 'DB lookup error must NOT falsely strip inline keyboard as not-found');
    assert.equal(followUpsPreAck.length, 1, 'Failed/expired catch answerCallback MUST trigger follow-up error notification');
    assert.match(followUpsPreAck[0].text, /Order Rejection Failed \(#ORD-DB-FAIL-1\)/);

    // 3c: Initial processing ack fails/expires (returns false) AND downstream 3X-UI rejection fails -> MUST send sanitized follow-up error
    const followUpsPostAck: any[] = [];
    const db = createTelegramMockDb({
      orders: [
        {
          id: '33333333-3333-4333-8333-333333333333',
          order_id: 'ORD-REJ-FAIL-2',
          status: 'pending',
          payment_status: 'Pending Verification',
          provisioning_status: 'provisional',
        },
      ],
    });

    await handleTelegramCallbackQuery(
      {
        id: 'cbq-post-ack-expired-and-fail',
        from: { id: 555001, username: 'fire_admin' },
        data: 'reject_order:ORD-REJ-FAIL-2',
        message: {
          message_id: 904,
          chat: { id: -100123456 },
          text: 'Order #ORD-REJ-FAIL-2',
        },
      },
      {
        dbClient: db,
        verifyAdminFn: async () => ({ authorized: true }),
        answerCallbackFn: async () => false,
        executeOrderRejectionFn: async () => {
          const err: any = new Error(
            '3X-UI timeout at https://panel.internal:2053/update with bot123456:TEST_BOT_TOKEN_SECRET_VALUE and customer@example.com'
          );
          err.code = 'RECONCILIATION_REQUIRED';
          throw err;
        },
        sendFollowUpFn: async (chatId, text, replyTo) => {
          followUpsPostAck.push({ chatId, text, replyTo });
          return true;
        },
      }
    );

    assert.equal(followUpsPostAck.length, 1);
    assert.match(followUpsPostAck[0].text, /Order Rejection Failed \(#ORD-REJ-FAIL-2\)/);
    assert.match(followUpsPostAck[0].text, /Uncertain prior state detected/);
    assert.doesNotMatch(followUpsPostAck[0].text, /TEST_BOT_TOKEN_SECRET_VALUE/);
    assert.doesNotMatch(followUpsPostAck[0].text, /panel\.internal/);
    assert.doesNotMatch(followUpsPostAck[0].text, /customer@example\.com/);
  } finally {
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
  }
});

// -----------------------------------------------------------------------------
// 4. Unauthorized callbacks & unchanged administrator authorization policy
// -----------------------------------------------------------------------------
test('TB4: Unauthorized users are denied without DB/action execution, and existing TELEGRAM_ADMIN_IDS policy is strictly enforced', async () => {
  const prevAdminIds = process.env.TELEGRAM_ADMIN_IDS;
  const prevAdminId = process.env.TELEGRAM_ADMIN_ID;
  const prevChatId = process.env.TELEGRAM_CHAT_ID;

  try {
    process.env.TELEGRAM_ADMIN_IDS = '111222333';
    delete process.env.TELEGRAM_ADMIN_ID;
    process.env.TELEGRAM_CHAT_ID = '-100999888';

    // Non-listed user in group chat MUST be denied immediately when TELEGRAM_ADMIN_IDS is set (no policy expansion)
    let getChatMemberCalled = false;
    const deniedInGroup = await verifyTelegramAdminAuthorization(
      '444555666',
      '-100999888',
      (async () => {
        getChatMemberCalled = true;
        return { ok: true, json: async () => ({ ok: true, result: { status: 'administrator' } }) } as any;
      }) as typeof fetch
    );
    assert.equal(deniedInGroup.authorized, false);
    assert.equal(getChatMemberCalled, false, 'Must not expand authorization beyond configured TELEGRAM_ADMIN_IDS');

    // Authorized numeric ID passes
    const allowedAdmin = await verifyTelegramAdminAuthorization('111222333', '-100999888');
    assert.equal(allowedAdmin.authorized, true);

    // End-to-end unauthorized callback must never invoke order execution
    let actionInvoked = false;
    const ackCalls: Array<{ text?: string; showAlert?: boolean }> = [];
    await handleTelegramCallbackQuery(
      {
        id: 'cbq-unauth-1',
        from: { id: 444555666, username: 'random_user' },
        data: 'approve_order:ORD-UNAUTH-1',
        message: { message_id: 905, chat: { id: -100999888 }, text: 'Order #ORD-UNAUTH-1' },
      },
      {
        answerCallbackFn: async (_qid, text, showAlert) => {
          ackCalls.push({ text, showAlert });
          return true;
        },
        executeOrderApprovalFn: async () => {
          actionInvoked = true;
          return { success: true };
        },
      }
    );

    assert.equal(actionInvoked, false);
    assert.equal(ackCalls.length, 1);
    assert.equal(ackCalls[0].showAlert, true);
    assert.match(ackCalls[0].text || '', /Unauthorized/);
  } finally {
    if (prevAdminIds === undefined) delete process.env.TELEGRAM_ADMIN_IDS;
    else process.env.TELEGRAM_ADMIN_IDS = prevAdminIds;
    if (prevAdminId === undefined) delete process.env.TELEGRAM_ADMIN_ID;
    else process.env.TELEGRAM_ADMIN_ID = prevAdminId;
    if (prevChatId === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChatId;
  }
});

// -----------------------------------------------------------------------------
// 5. Webhook authentication fails CLOSED when TELEGRAM_WEBHOOK_SECRET is absent or mismatched
// -----------------------------------------------------------------------------
test('TB5: Inbound /api/telegram/webhook rejects forged callbacks when TELEGRAM_WEBHOOK_SECRET is absent or mismatched, and accepts valid secret', async () => {
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;

  try {
    let handledUpdates = 0;
    const handler = createTelegramWebhookHandler(async () => {
      handledUpdates += 1;
    });

    // 5a: TELEGRAM_WEBHOOK_SECRET absent -> MUST reject forged callback with HTTP 401
    delete process.env.TELEGRAM_WEBHOOK_SECRET;
    const resNoSecret = createMockExpressRes();
    await handler(
      {
        path: '/webhook',
        headers: {},
        body: {
          update_id: 1001,
          callback_query: {
            id: 'forged-cbq',
            from: { id: 111222333 },
            data: 'approve_order:ORD-FORGED-1',
          },
        },
      } as any,
      resNoSecret
    );
    assert.equal(resNoSecret.getStatus(), 401, 'Webhook MUST fail closed (401) when TELEGRAM_WEBHOOK_SECRET is unset');
    assert.equal(handledUpdates, 0, 'Forged callback must NEVER reach handleTelegramUpdate');

    // 5b: TELEGRAM_WEBHOOK_SECRET configured, wrong header -> MUST reject with HTTP 401
    process.env.TELEGRAM_WEBHOOK_SECRET = 'super-strong-webhook-secret-token-2026';
    const resWrongSecret = createMockExpressRes();
    await handler(
      {
        path: '/webhook',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: { update_id: 1002, callback_query: { id: 'bad-cbq', data: 'approve_order:ORD-2' } },
      } as any,
      resWrongSecret
    );
    assert.equal(resWrongSecret.getStatus(), 401);
    assert.equal(handledUpdates, 0);

    // 5c: TELEGRAM_WEBHOOK_SECRET configured, exact matching header -> HTTP 200 and dispatches update
    const resValid = createMockExpressRes();
    await handler(
      {
        path: '/webhook',
        headers: { 'x-telegram-bot-api-secret-token': 'super-strong-webhook-secret-token-2026' },
        body: { update_id: 1003, callback_query: { id: 'valid-cbq', data: 'approve_order:ORD-3' } },
      } as any,
      resValid
    );
    assert.equal(resValid.getStatus(), 200);
    assert.deepEqual(resValid.getBody(), { ok: true });
    assert.equal(handledUpdates, 1);
  } finally {
    if (prevSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
  }
});

// -----------------------------------------------------------------------------
// 6. Duplicate rapid clicks & concurrent Website/Telegram approval protection
// -----------------------------------------------------------------------------
test('TB6: Rapid duplicate clicks execute only once, and concurrent website approval is handled safely without duplicate provisioning', async () => {
  let approveExecCount = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const acks: Array<{ qid: string; text?: string }> = [];

  const db = createTelegramMockDb({
    orders: [
      {
        id: '44444444-4444-4444-8444-444444444444',
        order_id: 'ORD-DUP-1',
        status: 'pending',
        payment_status: 'Pending Verification',
      },
    ],
  });

  const deps = {
    dbClient: db,
    verifyAdminFn: async () => ({ authorized: true }),
    answerCallbackFn: async (qid: string, text?: string) => {
      acks.push({ qid, text });
      return true;
    },
    editOrderMessageFn: async () => true,
    sendFollowUpFn: async () => true,
    executeOrderApprovalFn: async () => {
      approveExecCount += 1;
      await firstGate;
      return { success: true, uuid: 'dddd1111-2222-4333-8444-555566667777' };
    },
  };

  const p1 = handleTelegramCallbackQuery(
    {
      id: 'cbq-dup-1',
      from: { id: 555001, username: 'fire_admin' },
      data: 'approve_order:ORD-DUP-1',
      message: { message_id: 906, chat: { id: 555001 }, text: 'Order #ORD-DUP-1' },
    },
    deps
  );

  // Second click arrives immediately while first is in-flight
  await new Promise((r) => setTimeout(r, 10));
  await handleTelegramCallbackQuery(
    {
      id: 'cbq-dup-2',
      from: { id: 555001, username: 'fire_admin' },
      data: 'approve_order:ORD-DUP-1',
      message: { message_id: 906, chat: { id: 555001 }, text: 'Order #ORD-DUP-1' },
    },
    deps
  );

  releaseFirst();
  await p1;

  assert.equal(approveExecCount, 1, 'Duplicate rapid clicks must only execute approval once');
  assert.ok(
    acks.some((a) => a.qid === 'cbq-dup-2' && /currently being processed/i.test(a.text || '')),
    'Second click must receive clear in-progress feedback'
  );

  // 6b: Concurrent Website Admin Panel approval already completed the order in DB before Telegram click
  let secondApproveCalled = false;
  const alreadyApprovedEdits: any[] = [];
  const alreadyApprovedAcks: string[] = [];
  const completedDb = createTelegramMockDb({
    orders: [
      {
        id: '55555555-5555-4555-8555-555555555555',
        order_id: 'ORD-WEB-DONE-1',
        status: 'completed',
        payment_status: 'Paid',
        client_uuid: 'eeee1111-2222-4333-8444-555566667777',
      },
    ],
  });

  await handleTelegramCallbackQuery(
    {
      id: 'cbq-web-done-1',
      from: { id: 555001, username: 'fire_admin' },
      data: 'approve_order:ORD-WEB-DONE-1',
      message: { message_id: 907, chat: { id: 555001 }, text: 'Order #ORD-WEB-DONE-1' },
    },
    {
      dbClient: completedDb,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async (_qid, text) => {
        alreadyApprovedAcks.push(text || '');
        return true;
      },
      editOrderMessageFn: async (params) => {
        alreadyApprovedEdits.push(params);
        return true;
      },
      executeOrderApprovalFn: async () => {
        secondApproveCalled = true;
        return { success: true };
      },
    }
  );

  assert.equal(secondApproveCalled, false, 'Order already approved in Website Admin Panel must NOT be provisioned again');
  assert.equal(alreadyApprovedEdits.length, 1);
  assert.equal(alreadyApprovedEdits[0].finalStatus, 'APPROVED');
  assert.match(alreadyApprovedAcks[0], /already been APPROVED/);

  // 6c: Concurrent Website Admin Panel approval holding durable lock returns 409 OPERATION_IN_PROGRESS
  const lockConflictFollowUps: string[] = [];
  const pendingDb = createTelegramMockDb({
    orders: [
      {
        id: '66666666-6666-4666-8666-666666666666',
        order_id: 'ORD-WEB-LOCK-1',
        status: 'pending',
        payment_status: 'Pending Verification',
      },
    ],
  });

  await handleTelegramCallbackQuery(
    {
      id: 'cbq-web-lock-1',
      from: { id: 555001, username: 'fire_admin' },
      data: 'approve_order:ORD-WEB-LOCK-1',
      message: { message_id: 908, chat: { id: 555001 }, text: 'Order #ORD-WEB-LOCK-1' },
    },
    {
      dbClient: pendingDb,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async () => true,
      sendFollowUpFn: async (_cid, text) => {
        lockConflictFollowUps.push(text);
        return true;
      },
      executeOrderApprovalFn: async () => {
        const err: any = new Error('Operation lock active');
        err.statusCode = 409;
        err.code = 'OPERATION_IN_PROGRESS';
        throw err;
      },
    }
  );

  assert.equal(lockConflictFollowUps.length, 1);
  assert.match(lockConflictFollowUps[0], /Another operation is currently in progress/);
});

// -----------------------------------------------------------------------------
// 7. Older / legacy Telegram notification buttons remain 100% compatible (approve:<id>, reject:<id>, UUID or ORD-id)
// -----------------------------------------------------------------------------
test('TB7: Legacy Telegram notification buttons (approve:<uuid>, reject:<orderId>) remain fully compatible', async () => {
  const orderUuid = '77777777-7777-4777-8777-777777777777';
  const db = createTelegramMockDb({
    orders: [
      {
        id: orderUuid,
        order_id: 'ORD-LEGACY-777',
        status: 'pending',
        payment_status: 'Pending Verification',
      },
    ],
  });

  const approvedIds: string[] = [];
  const rejectedIds: string[] = [];

  // Legacy approve:<uuid>
  await handleTelegramCallbackQuery(
    {
      id: 'cbq-legacy-approve',
      from: { id: 555001, username: 'fire_admin' },
      data: `approve:${orderUuid}`,
      message: { message_id: 909, chat: { id: 555001 }, text: 'Legacy Order Notification' },
    },
    {
      dbClient: db,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async () => true,
      editOrderMessageFn: async () => true,
      executeOrderApprovalFn: async (id) => {
        approvedIds.push(id);
        return { success: true, uuid: 'ffff1111-2222-4333-8444-555566667777' };
      },
    }
  );

  // Legacy reject:<ORD-id>
  await handleTelegramCallbackQuery(
    {
      id: 'cbq-legacy-reject',
      from: { id: 555001, username: 'fire_admin' },
      data: 'reject:ORD-LEGACY-777',
      message: { message_id: 910, chat: { id: 555001 }, text: 'Legacy Order Notification' },
    },
    {
      dbClient: db,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async () => true,
      editOrderMessageFn: async () => true,
      executeOrderRejectionFn: async (id) => {
        rejectedIds.push(id);
        return { success: true };
      },
    }
  );

  assert.deepEqual(approvedIds, [orderUuid]);
  assert.deepEqual(rejectedIds, [orderUuid]);
});

// -----------------------------------------------------------------------------
// 8. Downstream failures across ALL four actions send clear, sanitized follow-up error replies
// -----------------------------------------------------------------------------
test('TB8: Downstream failures across all four actions (APPROVE_ORDER, REJECT_ORDER, APPROVE_RENEW, REJECT_RENEW) send clear sanitized follow-up errors', async () => {
  const cases: Array<{
    callbackData: string;
    expectedTitle: RegExp;
  }> = [
    { callbackData: 'approve_order:ORD-ERR-1', expectedTitle: /Order Approval Failed \(#ORD-ERR-1\)/ },
    { callbackData: 'reject_order:ORD-ERR-1', expectedTitle: /Order Rejection Failed \(#ORD-ERR-1\)/ },
    { callbackData: 'approve_renew:ren-err-1', expectedTitle: /Renewal Approval Failed \(#ren-err-1\)/ },
    { callbackData: 'reject_renew:ren-err-1', expectedTitle: /Renewal Rejection Failed \(#ren-err-1\)/ },
  ];

  for (const c of cases) {
    const followUps: string[] = [];
    const db = createTelegramMockDb({
      orders: [
        {
          id: '88888888-8888-4888-8888-888888888888',
          order_id: 'ORD-ERR-1',
          status: 'pending',
          payment_status: 'Pending Verification',
        },
      ],
      renew_requests: [
        {
          id: 'ren-err-1',
          status: 'pending',
          user_email: 'user@example.com',
        },
      ],
    });

    const throwLeakError = async () => {
      throw new Error(
        '3X-UI failed at https://secret-xui.internal:2053/login bot999888:LEAKED_TOKEN_ABC Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.sig'
      );
    };

    await handleTelegramCallbackQuery(
      {
        id: `cbq-err-${c.callbackData}`,
        from: { id: 555001, username: 'fire_admin' },
        data: c.callbackData,
        message: { message_id: 911, chat: { id: -100123456 }, text: 'Notification' },
      },
      {
        dbClient: db,
        verifyAdminFn: async () => ({ authorized: true }),
        answerCallbackFn: async () => true,
        sendFollowUpFn: async (_cid, text) => {
          followUps.push(text);
          return true;
        },
        executeOrderApprovalFn: throwLeakError,
        executeOrderRejectionFn: throwLeakError,
        executeRenewalApprovalFn: throwLeakError,
        executeRenewalRejectionFn: throwLeakError,
      }
    );

    assert.equal(followUps.length, 1, `${c.callbackData} must send follow-up error`);
    assert.match(followUps[0], c.expectedTitle);
    assert.doesNotMatch(followUps[0], /LEAKED_TOKEN_ABC/);
    assert.doesNotMatch(followUps[0], /secret-xui\.internal/);
    assert.doesNotMatch(followUps[0], /eyJhbGciOi/);
  }
});

// -----------------------------------------------------------------------------
// 9. Consistent injected helpers on early-return branches + zero secret leakage in webhook logs
// -----------------------------------------------------------------------------
test('TB9: Early-return branches use injected helpers consistently and webhook mismatch logs never expose secrets', async () => {
  const acks: string[] = [];
  const removed: Array<{ cid: string | number; mid: number }> = [];
  const followUps: string[] = [];
  const emptyDb = createTelegramMockDb({ orders: [], renew_requests: [] });

  // Order not found with expired callback ack -> uses injected answerCallbackFn, sendFollowUpFn, removeInlineKeyboardFn
  await handleTelegramCallbackQuery(
    {
      id: 'cbq-missing-ord',
      from: { id: 555001, username: 'fire_admin' },
      data: 'approve_order:ORD-MISSING-999',
      message: { message_id: 912, chat: { id: 555001 }, text: 'Order #ORD-MISSING-999' },
    },
    {
      dbClient: emptyDb,
      verifyAdminFn: async () => ({ authorized: true }),
      answerCallbackFn: async (_qid, text) => {
        acks.push(text || '');
        return false; // expired
      },
      sendFollowUpFn: async (_cid, text) => {
        followUps.push(text);
        return true;
      },
      removeInlineKeyboardFn: async (cid, mid) => {
        removed.push({ cid, mid });
        return true;
      },
    }
  );

  assert.equal(acks.length, 1);
  assert.match(acks[0], /no longer exists/);
  assert.equal(followUps.length, 1, 'Expired not-found ack must fall back to follow-up');
  assert.equal(removed.length, 1);
  assert.deepEqual(removed[0], { cid: 555001, mid: 912 });

  // Verify webhook secret mismatch diagnostic logs never print the expected or provided secret
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const origWarn = console.warn;
  const capturedWarns: string[] = [];
  console.warn = (...args: any[]) => {
    capturedWarns.push(args.map((a) => String(a)).join(' '));
  };

  try {
    process.env.TELEGRAM_WEBHOOK_SECRET = 'EXPECTED_TOP_SECRET_999';
    const handler = createTelegramWebhookHandler(async () => {});
    const res = createMockExpressRes();
    await handler(
      {
        path: '/webhook',
        headers: { 'x-telegram-bot-api-secret-token': 'PROVIDED_BAD_SECRET_888' },
        body: { update_id: 2001 },
      } as any,
      res
    );
    assert.equal(res.getStatus(), 401);
    const joined = capturedWarns.join('\n');
    assert.match(joined, /webhook secret mismatch/i);
    assert.doesNotMatch(joined, /EXPECTED_TOP_SECRET_999/);
    assert.doesNotMatch(joined, /PROVIDED_BAD_SECRET_888/);
  } finally {
    console.warn = origWarn;
    if (prevSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
  }
});

// -----------------------------------------------------------------------------
// 10. Startup getWebhookInfo diagnostic logging NEVER calls deleteWebhook/setWebhook and NEVER switches modes
// -----------------------------------------------------------------------------
test('TB10: startTelegramBotPolling logs sanitized webhook diagnostics without calling deleteWebhook/setWebhook or switching modes', async () => {
  const { startTelegramBotPolling } = await import('../telegramService.js');
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevUsePolling = process.env.TELEGRAM_USE_POLLING;
  const prevSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const origFetch = globalThis.fetch;
  const origLog = console.log;
  const origWarn = console.warn;

  const calledUrls: string[] = [];
  const logs: string[] = [];

  try {
    process.env.TELEGRAM_BOT_TOKEN = '777111:BOT_TOKEN_NEVER_LOG_ME';
    delete process.env.TELEGRAM_USE_POLLING;
    delete process.env.TELEGRAM_WEBHOOK_SECRET;

    console.log = (...args: any[]) => logs.push(args.map(String).join(' '));
    console.warn = (...args: any[]) => logs.push(args.map(String).join(' '));

    globalThis.fetch = (async (input: any) => {
      const urlStr = String(input);
      calledUrls.push(urlStr);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          result: {
            url: 'https://api.firevpns.example/api/telegram/webhook?token=QUERY_SECRET_SHOULD_STRIP',
            pending_update_count: 3,
            allowed_updates: ['message'],
            last_error_message: 'Wrong response from the webhook: 401 Unauthorized',
          },
        }),
      } as any;
    }) as typeof fetch;

    await startTelegramBotPolling();

    // Must ONLY call getWebhookInfo — NEVER deleteWebhook, setWebhook, or getUpdates
    assert.equal(calledUrls.length, 1);
    assert.match(calledUrls[0], /\/getWebhookInfo$/);
    assert.ok(!calledUrls.some((u) => u.includes('deleteWebhook') || u.includes('setWebhook') || u.includes('getUpdates')));

    const output = logs.join('\n');
    assert.match(output, /Active Telegram webhook detected/);
    assert.match(output, /target=https:\/\/api\.firevpns\.example\/api\/telegram\/webhook/);
    assert.match(output, /pending_updates=3/);
    assert.match(output, /webhook_secret_configured=false/);
    assert.match(output, /omits callback_query/);
    assert.doesNotMatch(output, /BOT_TOKEN_NEVER_LOG_ME/);
    assert.doesNotMatch(output, /QUERY_SECRET_SHOULD_STRIP/);
  } finally {
    globalThis.fetch = origFetch;
    console.log = origLog;
    console.warn = origWarn;
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevUsePolling === undefined) delete process.env.TELEGRAM_USE_POLLING;
    else process.env.TELEGRAM_USE_POLLING = prevUsePolling;
    if (prevSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
    else process.env.TELEGRAM_WEBHOOK_SECRET = prevSecret;
  }
});

