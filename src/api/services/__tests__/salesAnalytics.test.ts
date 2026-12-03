import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AnalyticsDatabaseError,
  AnalyticsValidationError,
  formatSalesAnalyticsCsv,
  generateSalesAnalyticsReport,
  getColomboDateParts,
  parseAndValidateAnalyticsFilters,
  sanitizeAnalyticsCsvCell,
} from '../analyticsService.js';
import { createSalesAnalyticsHandlers } from '../../controllers/analyticsController.js';
import { createAdminMiddleware } from '../../middleware/adminMiddleware.js';

function createPaginatedMockDb(options: {
  orders?: any[];
  renew_requests?: any[];
  vpn_entitlement_grants?: any[];
  failTable?: string;
  overlapBetweenPages?: boolean;
}) {
  const tables: Record<string, any[]> = {
    orders: (options.orders || []).map((r) => ({ ...r })),
    renew_requests: (options.renew_requests || []).map((r) => ({ ...r })),
    vpn_entitlement_grants: (options.vpn_entitlement_grants || []).map((r) => ({ ...r })),
  };
  const selectColumnsSeen: Record<string, string[]> = {};
  const rangesSeen: Record<string, Array<[number, number]>> = {};

  const db = {
    selectColumnsSeen,
    rangesSeen,
    from(table: string) {
      let selectCols = '*';
      const orderBy: Array<{ col: string; ascending: boolean }> = [];
      let rangeStart = 0;
      let rangeEnd = 999;

      const execute = () => {
        if (options.failTable === table) {
          return {
            data: null,
            error: {
              code: 'DB_READ_ERROR',
              message: `Simulated read failure on ${table}`,
            },
          };
        }
        selectColumnsSeen[table] = selectColumnsSeen[table] || [];
        selectColumnsSeen[table].push(selectCols);
        rangesSeen[table] = rangesSeen[table] || [];
        rangesSeen[table].push([rangeStart, rangeEnd]);

        const rows = [...(tables[table] || [])];
        if (orderBy.length > 0) {
          rows.sort((a, b) => {
            for (const o of orderBy) {
              const av = String(a?.[o.col] ?? '');
              const bv = String(b?.[o.col] ?? '');
              if (av < bv) return o.ascending ? -1 : 1;
              if (av > bv) return o.ascending ? 1 : -1;
            }
            return 0;
          });
        }

        let sliced = rows.slice(rangeStart, rangeEnd + 1);
        if (options.overlapBetweenPages && rangeStart > 0 && rows[0] && sliced.length > 0) {
          // Inject duplicate row from page 0 to test deduplication across page boundaries
          sliced = [rows[0], ...sliced];
        }
        return { data: sliced.map((r) => ({ ...r })), error: null };
      };

      const builder: any = {
        select(cols: string) {
          selectCols = cols;
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        range(fromIdx: number, toIdx: number) {
          rangeStart = fromIdx;
          rangeEnd = toIdx;
          return Promise.resolve(execute());
        },
      };
      return builder;
    },
  };

  return db;
}

function createMockRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    statusCode: 200,
    headers,
    body: undefined as any,
    headersSent: false,
    writableEnded: false,
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = String(val);
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: any) {
      res.body = payload;
      res.headersSent = true;
      res.writableEnded = true;
      return res;
    },
    send(payload: any) {
      res.body = payload;
      res.headersSent = true;
      res.writableEnded = true;
      return res;
    },
  };
  return res;
}

test('excludes legacy pending/Verified row, free trials, provisional orders/renewals, and rejected/unpaid rows', async () => {
  const now = new Date('2026-12-03T10:00:00.000+05:30');
  const db = createPaginatedMockDb({
    orders: [
      // 1. Legacy pending/Verified Rs. 1,800 -> MUST be excluded from revenue
      {
        id: 'ord-legacy-1800',
        order_id: 'ORD-LEGACY-1800',
        package_name: '1 Month Unlimited',
        amount: 1800,
        status: 'pending',
        payment_status: 'Verified',
        provisioning_status: null,
        is_trial: false,
        activated_at: null,
        created_at: '2026-07-24T08:00:00.000Z',
        email: 'secret-customer@example.com',
        slip_url: 'https://private.example.com/slip.png',
      },
      // 2. Completed Free Trial (status='completed', payment_status='Paid') -> MUST be excluded
      {
        id: 'ord-trial-1',
        order_id: 'TRIAL-999111',
        package_name: 'Free Trial 3 Days',
        amount: 0,
        status: 'completed',
        payment_status: 'Paid',
        is_trial: true,
        payment_method: JSON.stringify({ is_trial: true, paymentMethod: 'Free Trial' }),
        activated_at: '2026-12-03T02:00:00.000Z',
        created_at: '2026-12-03T01:55:00.000Z',
      },
      // 3. Provisional order awaiting verification -> MUST NOT count as confirmed revenue
      {
        id: 'ord-prov-1',
        order_id: 'ORD-PROV-001',
        package_name: 'VIP 100GB',
        amount: 1200,
        status: 'pending',
        payment_status: 'Pending Verification',
        provisioning_status: 'provisional',
        activated_at: '2026-12-03T03:00:00.000Z',
        created_at: '2026-12-03T03:00:00.000Z',
      },
      // 4. Rejected order -> MUST be excluded
      {
        id: 'ord-rej-1',
        order_id: 'ORD-REJ-001',
        package_name: 'VIP 100GB',
        amount: 1200,
        status: 'rejected',
        payment_status: 'Cancelled',
        provisioning_status: 'revoked',
        created_at: '2026-12-02T10:00:00.000Z',
      },
      // 5. Confirmed discounted order today (Colombo)
      {
        id: 'ord-ok-today',
        order_id: 'ORD-OK-TODAY',
        package_name: 'VIP 100GB',
        amount: 950,
        status: 'completed',
        payment_status: 'Paid',
        provisioning_status: 'completed',
        payment_method: JSON.stringify({
          original_price: 1200,
          discount_amount: 250,
          final_price: 950,
        }),
        activated_at: '2026-12-03T02:00:00.000Z',
        created_at: '2026-12-03T01:50:00.000Z',
      },
    ],
    renew_requests: [
      // Provisional renewal -> excluded from confirmed revenue, counted in pendingPayments
      {
        id: 'ren-prov-1',
        plan_name: 'VIP 100GB',
        amount: 800,
        status: 'pending',
        provisioning_status: 'provisional',
        notes: JSON.stringify({ provisional_renewal: true }),
        created_at: '2026-12-03T04:00:00.000Z',
      },
      // Rejected hidden renewal -> excluded from revenue, counted in rejected stats
      {
        id: 'ren-rej-1',
        plan_name: 'VIP 100GB',
        amount: 800,
        status: 'rejected',
        hidden: true,
        provisioning_status: 'revoked',
        created_at: '2026-12-01T04:00:00.000Z',
      },
      // Approved hidden=true historical renewal -> MUST be included without double-counting
      {
        id: 'ren-ok-hidden',
        plan_name: 'VIP 100GB',
        amount: 1000,
        status: 'approved',
        hidden: true,
        provisioning_status: 'completed',
        approved_at: '2026-11-15T10:00:00.000+05:30',
        created_at: '2026-11-15T09:00:00.000+05:30',
        updated_at: '2026-11-15T10:00:00.000+05:30',
      },
    ],
    vpn_entitlement_grants: [
      {
        id: 'gr-prov-1',
        grant_type: 'new_order',
        order_id: 'ord-prov-1',
        provisional: true,
        status: 'provisional',
        verified_at: null,
        created_at: '2026-12-03T03:00:00.000Z',
      },
      {
        id: 'gr-ok-today',
        grant_type: 'new_order',
        order_id: 'ord-ok-today',
        provisional: false,
        status: 'verified',
        verified_at: '2026-12-03T08:30:00.000+05:30',
        created_at: '2026-12-03T07:00:00.000+05:30',
      },
    ],
  });

  const { report, filteredTransactionsForCsv } = await generateSalesAnalyticsReport(
    { preset: 'lifetime' },
    { db, now }
  );

  // Confirmed lifetime revenue: 950 (today order) + 1000 (Nov hidden approved renewal) = 1950
  assert.equal(report.summary.today.grossRevenueLkr, 950);
  assert.equal(report.summary.today.totalDiscountLkr, 250);
  assert.equal(report.summary.previousMonth.grossRevenueLkr, 1000);
  assert.equal(report.summary.previousMonth.renewalRevenueLkr, 1000);
  assert.equal(report.summary.lifetime.grossRevenueLkr, 1950);
  assert.equal(report.summary.lifetime.totalSalesCount, 2);

  // Pending payments tracked separately: 1800 (legacy pending) + 1200 (prov order) + 800 (prov renew) = 3800
  assert.equal(report.pendingPayments.totalPendingAmountLkr, 3800);
  assert.equal(report.pendingPayments.totalPendingCount, 3);
  assert.equal(report.pendingPayments.provisionalAwaitingVerificationAmountLkr, 2000);
  assert.equal(report.pendingPayments.provisionalAwaitingVerificationCount, 2);

  // Legacy 1,800 exclusion logged in dataQualityIssues
  const legacyIssue = report.dataQualityIssues.find(
    (i) => i.code === 'legacy_pending_verified_excluded'
  );
  assert.ok(legacyIssue);
  assert.equal(legacyIssue.amountLkr, 1800);

  // Order stats
  assert.equal(report.orderStatistics.overall.orders.excludedTrials, 1);
  assert.equal(report.orderStatistics.overall.orders.approved, 1);
  assert.equal(report.orderStatistics.overall.orders.rejected, 1);
  assert.equal(report.orderStatistics.overall.renewals.approved, 1);
  assert.equal(report.orderStatistics.overall.renewals.rejected, 1);

  // Zero PII check in JSON & CSV
  const jsonText = JSON.stringify(report);
  assert.equal(jsonText.includes('secret-customer@example.com'), false);
  assert.equal(jsonText.includes('slip.png'), false);

  const csvText = formatSalesAnalyticsCsv({ report, filteredTransactionsForCsv });
  assert.equal(csvText.includes('secret-customer@example.com'), false);
  assert.equal(csvText.includes('ORD-OK-TODAY'), true);
});

test('never treats provisional activation timestamp as payment approval timestamp and never uses orders.updated_at', async () => {
  const now = new Date('2026-12-03T12:00:00.000+05:30');
  const db = createPaginatedMockDb({
    orders: [
      // Provisionally activated in November (activated_at=Nov 29), payment verified in December (grant.verified_at=Dec 01),
      // and later mutated by a renewal in Jan 2027 (updated_at=2027-01-10 if ever read).
      {
        id: 'ord-prov-then-approved',
        order_id: 'ORD-PROV-APP',
        package_name: 'Starter 50GB',
        amount: 600,
        status: 'completed',
        payment_status: 'Paid',
        provisioning_status: 'completed',
        activated_at: '2026-11-29T10:00:00.000+05:30',
        created_at: '2026-11-29T09:59:00.000+05:30',
        updated_at: '2027-01-10T10:00:00.000+05:30',
      },
      // Approved provisional-lifecycle order missing verified_at in grant -> MUST NOT use provisional activated_at;
      // falls back to created_at marked ESTIMATED!
      {
        id: 'ord-grant-no-verified-at',
        order_id: 'ORD-NO-VER',
        package_name: 'Starter 50GB',
        amount: 700,
        status: 'completed',
        payment_status: 'Paid',
        provisioning_status: 'completed',
        activated_at: '2026-11-25T10:00:00.000+05:30',
        created_at: '2026-10-15T10:00:00.000+05:30',
      },
    ],
    vpn_entitlement_grants: [
      // Duplicate grant rows for same order: should deterministically select the verified one (no double count!)
      {
        id: 'gr-dup-revoked',
        grant_type: 'new_order',
        order_id: 'ord-prov-then-approved',
        provisional: false,
        status: 'revoked',
        verified_at: null,
        created_at: '2026-11-29T09:59:00.000+05:30',
      },
      {
        id: 'gr-dup-verified',
        grant_type: 'new_order',
        order_id: 'ord-prov-then-approved',
        provisional: false,
        status: 'verified',
        verified_at: '2026-12-01T14:00:00.000+05:30',
        created_at: '2026-11-29T10:00:00.000+05:30',
      },
      {
        id: 'gr-no-ver-date',
        grant_type: 'new_order',
        order_id: 'ord-grant-no-verified-at',
        provisional: false,
        status: 'verified',
        verified_at: null,
        created_at: '2026-11-25T10:00:00.000+05:30',
      },
    ],
  });

  const { report } = await generateSalesAnalyticsReport({ preset: 'lifetime' }, { db, now });

  // Order 1 attributed to December (grant.verified_at = Dec 01), NOT Nov (provisional activated_at)
  assert.equal(report.summary.currentMonth.grossRevenueLkr, 600);
  assert.equal(report.summary.currentMonth.estimatedTimestampCount, 0);

  // Order 2 attributed to Oct (created_at) and flagged as ESTIMATED (did not use Nov provisional activated_at!)
  assert.equal(report.summary.previousMonth.grossRevenueLkr, 0);
  assert.equal(report.summary.lifetime.grossRevenueLkr, 1300);
  assert.equal(report.summary.lifetime.estimatedTimestampCount, 1);
  assert.equal(report.summary.lifetime.estimatedTimestampAmountLkr, 700);
  assert.equal(report.summary.lifetime.estimatedPurchaseCount, 1);
  assert.equal(report.summary.lifetime.estimatedPurchaseAmountLkr, 700);
});

test('reports invalid, negative, zero, and non-finite amounts as data quality issues and aggregates currency decimal-safely', async () => {
  const now = new Date('2026-12-03T12:00:00.000+05:30');
  const db = createPaginatedMockDb({
    orders: [
      {
        id: 'ord-dec-1',
        order_id: 'ORD-DEC-1',
        package_name: 'Micro',
        amount: 0.1,
        status: 'completed',
        payment_status: 'Paid',
        activated_at: '2026-12-03T10:00:00.000+05:30',
        created_at: '2026-12-03T10:00:00.000+05:30',
      },
      {
        id: 'ord-dec-2',
        order_id: 'ORD-DEC-2',
        package_name: 'Micro',
        amount: '0.2',
        status: 'completed',
        payment_status: 'Paid',
        activated_at: '2026-12-03T10:05:00.000+05:30',
        created_at: '2026-12-03T10:05:00.000+05:30',
      },
      {
        id: 'ord-bad-neg',
        order_id: 'ORD-BAD-NEG',
        package_name: 'Broken',
        amount: -500,
        status: 'completed',
        payment_status: 'Paid',
        created_at: '2026-12-03T10:10:00.000+05:30',
      },
      {
        id: 'ord-bad-nan',
        order_id: 'ORD-BAD-NAN',
        package_name: 'Broken',
        amount: 'not-a-number',
        status: 'completed',
        payment_status: 'Paid',
        created_at: '2026-12-03T10:15:00.000+05:30',
      },
      {
        id: 'ord-bad-zero',
        order_id: 'ORD-BAD-ZERO',
        package_name: 'Broken',
        amount: 0,
        status: 'completed',
        payment_status: 'Paid',
        created_at: '2026-12-03T10:20:00.000+05:30',
      },
    ],
  });

  const { report } = await generateSalesAnalyticsReport({ preset: 'today' }, { db, now });
  assert.equal(report.summary.today.grossRevenueLkr, 0.3);
  assert.equal(report.summary.today.totalSalesCount, 2);

  const amountErrors = report.dataQualityIssues.filter((i) => i.code === 'invalid_or_missing_amount');
  assert.equal(amountErrors.length, 3);
});

test('enforces Asia/Colombo UTC+05:30 midnight boundary and handles zero previous month safely without Infinity', async () => {
  const now = new Date('2026-12-03T00:05:00.000+05:30'); // 2026-12-02T18:35:00.000Z
  assert.equal(getColomboDateParts(Date.parse('2026-12-02T18:30:00.000Z')).dateKey, '2026-12-03');
  assert.equal(getColomboDateParts(Date.parse('2026-12-02T18:29:59.999Z')).dateKey, '2026-12-02');

  const db = createPaginatedMockDb({
    orders: [
      {
        id: 'ord-midnight-today',
        order_id: 'ORD-MID-TODAY',
        package_name: 'Pro',
        amount: 1500,
        status: 'completed',
        payment_status: 'Paid',
        activated_at: '2026-12-02T18:30:00.000Z', // Exactly 00:00 Colombo on Dec 03
        created_at: '2026-12-02T18:30:00.000Z',
      },
      {
        id: 'ord-midnight-yesterday',
        order_id: 'ORD-MID-YEST',
        package_name: 'Pro',
        amount: 1100,
        status: 'completed',
        payment_status: 'Paid',
        activated_at: '2026-12-02T18:29:59.000Z', // 23:59:59 Colombo on Dec 02
        created_at: '2026-12-02T18:29:59.000Z',
      },
    ],
  });

  const { report } = await generateSalesAnalyticsReport({ preset: 'this_month' }, { db, now });
  assert.equal(report.summary.today.grossRevenueLkr, 1500);
  assert.equal(report.summary.currentMonth.grossRevenueLkr, 2600);
  assert.equal(report.summary.previousMonth.grossRevenueLkr, 0);
  assert.equal(report.monthComparison.growthPercentVsPreviousMonthFull, null);
  assert.equal(report.monthComparison.comparisonStatus, 'no_prior_baseline');
  assert.equal(report.monthComparison.isCurrentPartialMonth, true);
});

test('paginates completely beyond pageSize and deduplicates overlapping row IDs across pages', async () => {
  const now = new Date('2026-12-03T12:00:00.000+05:30');
  const orders = Array.from({ length: 5 }).map((_, idx) => ({
    id: `ord-page-${idx + 1}`,
    order_id: `ORD-P-${idx + 1}`,
    package_name: 'Plan A',
    amount: 500,
    status: 'completed',
    payment_status: 'Paid',
    activated_at: `2026-12-01T0${idx}:00:00.000+05:30`,
    created_at: `2026-12-01T0${idx}:00:00.000+05:30`,
  }));

  const db = createPaginatedMockDb({ orders, overlapBetweenPages: true });
  const { report } = await generateSalesAnalyticsReport(
    { preset: 'this_month' },
    { db, now, pageSize: 2 }
  );

  // Must count all 5 unique orders across 3 pages despite overlapping duplicate rows injected
  assert.equal(report.summary.currentMonth.totalSalesCount, 5);
  assert.equal(report.summary.currentMonth.grossRevenueLkr, 2500);
  assert.ok(db.rangesSeen.orders.length >= 3);
  assert.ok(report.dataQualityIssues.some((i) => i.code === 'duplicate_row_id_skipped'));
});

test('validates query parameters strictly and rejects invalid dates and ranges', () => {
  assert.throws(
    () => parseAndValidateAnalyticsFilters({ startDate: '2026-02-30', endDate: '2026-03-01' }),
    AnalyticsValidationError
  );
  assert.throws(
    () => parseAndValidateAnalyticsFilters({ startDate: '2026-12-10', endDate: '2026-12-01' }),
    AnalyticsValidationError
  );
  assert.throws(
    () => parseAndValidateAnalyticsFilters({ preset: 'invalid_preset' }),
    AnalyticsValidationError
  );
  assert.throws(
    () => parseAndValidateAnalyticsFilters({ month: '13' }),
    AnalyticsValidationError
  );
});

test('CSV sanitizer neutralizes spreadsheet formula injection including BOM and leading whitespace', () => {
  assert.equal(sanitizeAnalyticsCsvCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
  assert.equal(sanitizeAnalyticsCsvCell('  +SUM(A1:A2)'), '"\'  +SUM(A1:A2)"');
  assert.equal(sanitizeAnalyticsCsvCell('\uFEFF-1+1'), '"\'\uFEFF-1+1"');
  assert.equal(sanitizeAnalyticsCsvCell('@IMPORTXML()'), '"\'@IMPORTXML()"');
  assert.equal(sanitizeAnalyticsCsvCell('|ls'), '"\'|ls"');
  assert.equal(sanitizeAnalyticsCsvCell('VIP 100GB'), '"VIP 100GB"');
});

test('HTTP analytics controller enforces no-store headers, fails closed on DB error, and protects admin routes', async () => {
  const { getSalesAnalyticsHandler, getSalesAnalyticsCsvHandler } = createSalesAnalyticsHandlers({
    generateReportFn: async () => {
      throw new AnalyticsDatabaseError('Supabase connection failed');
    },
  });

  const errRes = createMockRes();
  await getSalesAnalyticsHandler({ query: {}, user: { uid: 'admin-1' } } as any, errRes);
  assert.equal(errRes.statusCode, 503);
  assert.equal(errRes.body.success, false);
  assert.equal(errRes.headers['cache-control'], 'no-store, no-cache, must-revalidate, private');

  const csvErrRes = createMockRes();
  await getSalesAnalyticsCsvHandler({ query: {}, user: { uid: 'admin-1' } } as any, csvErrRes);
  assert.equal(csvErrRes.statusCode, 503);
  assert.equal(csvErrRes.body.success, false);

  // AdminMiddleware blocks missing auth (401) and non-admin customer (403)
  const adminMw = createAdminMiddleware({
    authClient: {
      auth: {
        getUser: async (token: string) => {
          if (token === 'cust.token.sig') {
            return { data: { user: { id: 'cust-1', email: 'cust@example.com' } }, error: null };
          }
          return { data: { user: { id: 'admin-1', email: 'admin@example.com' } }, error: null };
        },
      },
    },
    adminDb: {
      from: () => ({
        select: () => ({
          eq: (_col: string, val: string) => ({
            maybeSingle: async () => ({
              data: { role: val === 'admin-1' ? 'admin' : 'customer' },
              error: null,
            }),
          }),
        }),
      }),
    },
  });

  const res401 = createMockRes();
  let nextCalled = false;
  await adminMw({ headers: {} } as any, res401, () => {
    nextCalled = true;
  });
  assert.equal(res401.statusCode, 401);
  assert.equal(nextCalled, false);

  const res403 = createMockRes();
  await adminMw(
    { headers: { authorization: 'Bearer cust.token.sig' } } as any,
    res403,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(res403.statusCode, 403);
  assert.equal(nextCalled, false);

  const res200 = createMockRes();
  await adminMw(
    { headers: { authorization: 'Bearer admin.token.sig' } } as any,
    res200,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, true);
});
