import { supabaseAdmin } from '../../lib/supabase.js';

export const ANALYTICS_TIMEZONE = 'Asia/Colombo';
export const ANALYTICS_CURRENCY = 'LKR';
export const ANALYTICS_REVENUE_LABEL = 'Gross Confirmed Sales Income';
export const DEFAULT_PAGINATION_BATCH_SIZE = 1000;

export type AnalyticsPreset =
  | 'today'
  | 'this_month'
  | 'last_month'
  | 'this_year'
  | 'lifetime'
  | 'custom';

export interface SalesAnalyticsQueryInput {
  preset?: string;
  year?: string | number;
  month?: string | number;
  startDate?: string;
  endDate?: string;
}

export interface ValidatedSalesAnalyticsFilter {
  preset: AnalyticsPreset;
  year: number;
  month: number;
  selectedMonthKey: string;
  startDate: string | null;
  endDate: string | null;
  rangeLabel: string;
}

export class AnalyticsValidationError extends Error {
  statusCode = 400;
  code = 'invalid_analytics_query';
  constructor(message: string) {
    super(message);
    this.name = 'AnalyticsValidationError';
  }
}

export class AnalyticsDatabaseError extends Error {
  statusCode = 503;
  code = 'analytics_database_error';
  constructor(message: string) {
    super(message);
    this.name = 'AnalyticsDatabaseError';
  }
}

export interface SalesRevenueBreakdown {
  grossRevenueLkr: number;
  newPurchaseRevenueLkr: number;
  renewalRevenueLkr: number;
  totalSalesCount: number;
  newPurchaseCount: number;
  renewalCount: number;
  totalDiscountLkr: number;
  estimatedTimestampCount: number;
  estimatedTimestampAmountLkr: number;
  estimatedPurchaseCount: number;
  estimatedPurchaseAmountLkr: number;
  estimatedRenewalCount: number;
  estimatedRenewalAmountLkr: number;
}

export interface MonthlySalesPoint {
  monthKey: string;
  label: string;
  grossRevenueLkr: number;
  newPurchaseRevenueLkr: number;
  renewalRevenueLkr: number;
  totalSalesCount: number;
  newPurchaseCount: number;
  renewalCount: number;
  estimatedTimestampCount: number;
  estimatedTimestampAmountLkr: number;
}

export interface DailySalesPoint {
  date: string;
  label: string;
  grossRevenueLkr: number;
  newPurchaseRevenueLkr: number;
  renewalRevenueLkr: number;
  totalSalesCount: number;
  newPurchaseCount: number;
  renewalCount: number;
  estimatedTimestampCount: number;
}

export interface BestSellingPackageMetric {
  packageName: string;
  totalSalesCount: number;
  newPurchaseCount: number;
  renewalCount: number;
  grossRevenueLkr: number;
  newPurchaseRevenueLkr: number;
  renewalRevenueLkr: number;
  totalDiscountLkr: number;
  revenueSharePercent: number;
}

export interface OrderCategoryStats {
  orders: {
    approved: number;
    pending: number;
    provisional: number;
    rejected: number;
    excludedTrials: number;
  };
  renewals: {
    approved: number;
    pending: number;
    provisional: number;
    rejected: number;
  };
  combined: {
    approved: number;
    pending: number;
    rejected: number;
  };
}

export interface PendingPaymentsSummary {
  totalPendingAmountLkr: number;
  totalPendingCount: number;
  pendingOrdersAmountLkr: number;
  pendingOrdersCount: number;
  pendingRenewalsAmountLkr: number;
  pendingRenewalsCount: number;
  provisionalAwaitingVerificationAmountLkr: number;
  provisionalAwaitingVerificationCount: number;
}

export interface MonthComparisonSummary {
  currentMonthKey: string;
  previousMonthKey: string;
  isCurrentPartialMonth: boolean;
  currentMonthElapsedDays: number;
  currentMonthTotalDays: number;
  previousMonthTotalDays: number;
  currentMonthRevenueLkr: number;
  previousMonthRevenueLkr: number;
  previousMonthSameDayPacingRevenueLkr: number;
  deltaVsPreviousMonthFullLkr: number;
  growthPercentVsPreviousMonthFull: number | null;
  deltaVsPreviousMonthSameDayPacingLkr: number;
  growthPercentVsPreviousMonthSameDayPacing: number | null;
  comparisonStatus: 'growth' | 'decline' | 'flat' | 'no_prior_baseline';
  comparisonNote: string;
}

export interface DataQualityIssue {
  code:
    | 'legacy_pending_verified_excluded'
    | 'invalid_or_missing_amount'
    | 'duplicate_row_id_skipped'
    | 'duplicate_order_id_detected'
    | 'invalid_timestamp_fallback'
    | 'estimated_timestamps_used';
  severity: 'error' | 'warning' | 'info';
  table: 'orders' | 'renew_requests' | 'vpn_entitlement_grants' | 'combined';
  referenceId: string;
  status?: string;
  amountLkr?: number | null;
  message: string;
}

export interface AnonymizedConfirmedTransaction {
  recordType: 'new_purchase' | 'renewal';
  referenceId: string;
  colomboDate: string;
  colomboMonthKey: string;
  colomboYear: number;
  timestampIso: string;
  timestampSource: 'verified' | 'estimated';
  packageName: string;
  amountLkr: number;
  discountLkr: number;
}

export interface SalesAnalyticsReport {
  success: true;
  readOnly: true;
  meta: {
    currency: typeof ANALYTICS_CURRENCY;
    timezone: typeof ANALYTICS_TIMEZONE;
    revenueLabel: typeof ANALYTICS_REVENUE_LABEL;
    generatedAtIso: string;
    colomboNowDate: string;
    colomboNowMonth: string;
    colomboNowYear: number;
    asOfDayInColombo: number;
    dailyRangeStart: string;
    dailyRangeEnd: string;
    dailyRangeNote: string | null;
    methodologyNote: string;
  };
  filters: ValidatedSalesAnalyticsFilter;
  summary: {
    today: SalesRevenueBreakdown;
    currentMonth: SalesRevenueBreakdown;
    previousMonth: SalesRevenueBreakdown;
    selectedMonth: SalesRevenueBreakdown;
    selectedYear: SalesRevenueBreakdown;
    lifetime: SalesRevenueBreakdown;
    filteredPeriod: SalesRevenueBreakdown;
  };
  monthComparison: MonthComparisonSummary;
  pendingPayments: PendingPaymentsSummary;
  orderStatistics: {
    overall: OrderCategoryStats;
    filtered: OrderCategoryStats;
  };
  monthlySeries: MonthlySalesPoint[];
  dailySeries: DailySalesPoint[];
  bestSellingPackages: BestSellingPackageMetric[];
  dataQualityIssues: DataQualityIssue[];
  dataQualitySummary: {
    totalIssuesCount: number;
    errorCount: number;
    warningCount: number;
    infoCount: number;
  };
  recentTransactions: AnonymizedConfirmedTransaction[];
}

export interface SalesAnalyticsInternalPayload {
  report: SalesAnalyticsReport;
  filteredTransactionsForCsv: AnonymizedConfirmedTransaction[];
}

export interface ComputeSalesAnalyticsOptions {
  db?: any;
  now?: Date;
  pageSize?: number;
}

interface RawOrderRow {
  id: string;
  order_id?: string | null;
  package_name?: string | null;
  amount?: unknown;
  payment_method?: unknown;
  payment_status?: string | null;
  status?: string | null;
  provisioning_status?: string | null;
  is_trial?: boolean | null;
  activated_at?: string | null;
  created_at?: string | null;
}

interface RawRenewRow {
  id: string;
  plan_name?: string | null;
  amount?: unknown;
  status?: string | null;
  hidden?: boolean | null;
  notes?: unknown;
  created_at?: string | null;
  updated_at?: string | null;
  approved_at?: string | null;
  provisioning_status?: string | null;
}

interface RawGrantRow {
  id: string;
  grant_type?: string | null;
  source_id?: string | null;
  order_id?: string | null;
  renew_request_id?: string | null;
  provisional?: boolean | null;
  status?: string | null;
  verified_at?: string | null;
  created_at?: string | null;
}

interface ConfirmedInternalRecord {
  recordType: 'new_purchase' | 'renewal';
  referenceId: string;
  packageKey: string;
  packageName: string;
  amountMinor: number;
  discountMinor: number;
  timestampMs: number;
  timestampIso: string;
  timestampSource: 'verified' | 'estimated';
  colomboYear: number;
  colomboMonth: number;
  colomboDay: number;
  colomboDate: string;
  colomboMonthKey: string;
}

const COLOMBO_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: ANALYTICS_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const MONTH_SHORT_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

const SAFE_ORDER_SELECT_COLUMNS =
  'id, order_id, package_name, amount, payment_method, payment_status, status, provisioning_status, is_trial, activated_at, created_at';

const SAFE_RENEW_SELECT_COLUMNS =
  'id, plan_name, amount, status, hidden, notes, created_at, updated_at, approved_at, provisioning_status';

const SAFE_GRANT_SELECT_COLUMNS =
  'id, grant_type, source_id, order_id, renew_request_id, provisional, status, verified_at, created_at';

/**
 * Protects CSV cells against RFC-4180 breaking and spreadsheet formula injection,
 * including leading whitespace, BOM, and control characters before =, +, -, @, |.
 */
export function sanitizeAnalyticsCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '""';
  }
  const raw = String(value);
  let normalized = raw
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '');

  const trimmedLeading = normalized.replace(/^[\s\uFEFF\u200B-\u200D]+/, '');
  if (trimmedLeading.length > 0 && /^[=+\-@|]/.test(trimmedLeading)) {
    normalized = `'${normalized}`;
  }

  const escaped = normalized.replace(/"/g, '""');
  return `"${escaped}"`;
}

export function getColomboDateParts(dateInput: Date | number): {
  year: number;
  month: number;
  day: number;
  dateKey: string;
  monthKey: string;
} {
  const dateObj = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const formatted = COLOMBO_DATE_FORMATTER.format(dateObj); // YYYY-MM-DD
  const [yStr, mStr, dStr] = formatted.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  return {
    year,
    month,
    day,
    dateKey: `${yStr}-${mStr}-${dStr}`,
    monthKey: `${yStr}-${mStr}`,
  };
}

export function getDaysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function isValidCalendarDateString(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() + 1 === m &&
    probe.getUTCDate() === d
  );
}

export function colomboDateStartMs(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00.000+05:30`);
}

export function colomboDateEndMs(dateKey: string): number {
  return Date.parse(`${dateKey}T23:59:59.999+05:30`);
}

export function shiftCalendarMonth(year: number, month: number, deltaMonths: number): {
  year: number;
  month: number;
  monthKey: string;
} {
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  return {
    year: nextYear,
    month: nextMonth,
    monthKey: `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`,
  };
}

export function formatMonthShortLabel(monthKey: string): string {
  const [yStr, mStr] = monthKey.split('-');
  const m = Number(mStr);
  const short = MONTH_SHORT_NAMES[m - 1] || mStr;
  return `${short} ${yStr}`;
}

export function formatDayShortLabel(dateKey: string): string {
  const [, mStr, dStr] = dateKey.split('-');
  const m = Number(mStr);
  const short = MONTH_SHORT_NAMES[m - 1] || mStr;
  return `${short} ${dStr}`;
}

export function enumerateContinuousDates(startDate: string, endDate: string): string[] {
  const startParts = startDate.split('-').map(Number);
  const endParts = endDate.split('-').map(Number);
  const cur = new Date(Date.UTC(startParts[0], startParts[1] - 1, startParts[2]));
  const end = new Date(Date.UTC(endParts[0], endParts[1] - 1, endParts[2]));
  const dates: string[] = [];
  while (cur.getTime() <= end.getTime()) {
    const y = cur.getUTCFullYear();
    const m = String(cur.getUTCMonth() + 1).padStart(2, '0');
    const d = String(cur.getUTCDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

export function parseLkrToMinorUnits(raw: unknown): {
  ok: boolean;
  minorUnits: number;
  numericPreview: number | null;
} {
  if (raw === null || raw === undefined || typeof raw === 'boolean') {
    return { ok: false, minorUnits: 0, numericPreview: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { ok: false, minorUnits: 0, numericPreview: null };
    }
    const scaled = Math.round(Number(raw.toFixed(4)) * 100);
    if (!Number.isSafeInteger(scaled)) {
      return { ok: false, minorUnits: 0, numericPreview: raw };
    }
    return { ok: true, minorUnits: scaled, numericPreview: Number((scaled / 100).toFixed(2)) };
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/,/g, '');
    if (!cleaned || !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
      return { ok: false, minorUnits: 0, numericPreview: null };
    }
    const parsed = Number(cleaned);
    if (!Number.isFinite(parsed)) {
      return { ok: false, minorUnits: 0, numericPreview: null };
    }
    const negative = cleaned.startsWith('-');
    const unsigned = cleaned.replace(/^[+-]/, '');
    const [wholePart, fracPart = ''] = unsigned.split('.');
    const paddedFrac = (fracPart + '000').slice(0, 3);
    const twoDigits = Number(paddedFrac.slice(0, 2));
    const thirdDigit = Number(paddedFrac[2]);
    const roundedFrac = thirdDigit >= 5 ? twoDigits + 1 : twoDigits;
    const minorAbs = Number(wholePart) * 100 + roundedFrac;
    const minor = negative ? -minorAbs : minorAbs;
    if (!Number.isSafeInteger(minor)) {
      return { ok: false, minorUnits: 0, numericPreview: parsed };
    }
    return { ok: true, minorUnits: minor, numericPreview: Number((minor / 100).toFixed(2)) };
  }
  return { ok: false, minorUnits: 0, numericPreview: null };
}

export function minorUnitsToLkr(minorUnits: number): number {
  if (!Number.isFinite(minorUnits)) return 0;
  return Number((Math.round(minorUnits) / 100).toFixed(2));
}

function parseJsonObjectSafe(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function parseValidTimestampMs(raw: unknown): { ok: true; ms: number; iso: string } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: false };
  const s = String(raw).trim();
  if (!s) return { ok: false };
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return { ok: false };
  return { ok: true, ms, iso: new Date(ms).toISOString() };
}

function normalizePackageName(rawName: unknown): { key: string; label: string } {
  const cleaned = String(rawName || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) {
    return { key: 'unspecified package', label: 'Unspecified Package' };
  }
  return {
    key: cleaned.toLowerCase(),
    label: cleaned,
  };
}

function isTrialOrderRecord(row: RawOrderRow, paymentMeta: Record<string, any>): boolean {
  if (row.is_trial === true) return true;
  if (paymentMeta.is_trial === true || paymentMeta.isTrial === true) return true;
  const methodStr = String(
    paymentMeta.paymentMethod || paymentMeta.payment_method || (typeof row.payment_method === 'string' && !row.payment_method.trim().startsWith('{') ? row.payment_method : '')
  )
    .toLowerCase()
    .trim();
  if (methodStr === 'free trial' || methodStr.includes('free trial')) return true;

  const orderIdStr = String(row.order_id || row.id || '').toUpperCase().trim();
  if (orderIdStr.startsWith('TRIAL-')) return true;

  const pkgStr = String(row.package_name || paymentMeta.packageName || paymentMeta.package_name || '').toLowerCase();
  if (pkgStr.includes('free trial') || /\btrial\b/.test(pkgStr)) return true;

  const payStatus = String(row.payment_status || '').toLowerCase();
  if (payStatus.includes('trial')) return true;

  return false;
}

function isTrialRenewRecord(row: RawRenewRow, notesMeta: Record<string, any>): boolean {
  const planStr = String(row.plan_name || notesMeta.plan_name || notesMeta.package_name || '').toLowerCase();
  return planStr.includes('free trial') || /\btrial\b/.test(planStr);
}

function pickHigherPriorityGrant(existing: RawGrantRow | undefined, candidate: RawGrantRow): RawGrantRow {
  if (!existing) return candidate;

  const scoreGrant = (g: RawGrantRow): [number, number, number, string] => {
    const statusLower = String(g.status || '').toLowerCase().trim();
    const hasVerifiedAt = parseValidTimestampMs(g.verified_at).ok ? 1 : 0;
    const notRevoked = statusLower !== 'revoked' && statusLower !== 'rejected' ? 1 : 0;
    const isVerifiedStatus = statusLower === 'verified' || statusLower === 'completed' || statusLower === 'active' ? 1 : 0;
    const verifiedAtParsed = parseValidTimestampMs(g.verified_at);
    const createdAtParsed = parseValidTimestampMs(g.created_at);
    const rank =
      notRevoked * 100 +
      hasVerifiedAt * 50 +
      isVerifiedStatus * 20 +
      (g.provisional === false ? 10 : 0);
    return [
      rank,
      verifiedAtParsed.ok ? verifiedAtParsed.ms : 0,
      createdAtParsed.ok ? createdAtParsed.ms : 0,
      String(g.id || ''),
    ];
  };

  const a = scoreGrant(existing);
  const b = scoreGrant(candidate);
  for (let i = 0; i < a.length; i++) {
    if (b[i] > a[i]) return candidate;
    if (b[i] < a[i]) return existing;
  }
  return existing;
}

function extractHistoricalDiscountMinor(
  meta: Record<string, any>,
  paidAmountMinor: number
): number {
  const candidates = [meta.discount_amount, meta.discountAmount];
  for (const cand of candidates) {
    const parsed = parseLkrToMinorUnits(cand);
    if (parsed.ok && parsed.minorUnits > 0) {
      return parsed.minorUnits;
    }
  }
  const origParsed = parseLkrToMinorUnits(meta.original_price ?? meta.originalPrice);
  if (origParsed.ok && origParsed.minorUnits > paidAmountMinor && paidAmountMinor > 0) {
    return origParsed.minorUnits - paidAmountMinor;
  }
  return 0;
}

export function parseAndValidateAnalyticsFilters(
  query: SalesAnalyticsQueryInput,
  now: Date = new Date()
): ValidatedSalesAnalyticsFilter {
  const colomboNow = getColomboDateParts(now);

  const rawPreset = query.preset !== undefined && query.preset !== null ? String(query.preset).trim().toLowerCase() : '';
  const rawStartDate = query.startDate !== undefined && query.startDate !== null ? String(query.startDate).trim() : '';
  const rawEndDate = query.endDate !== undefined && query.endDate !== null ? String(query.endDate).trim() : '';
  const rawYear = query.year !== undefined && query.year !== null ? String(query.year).trim() : '';
  const rawMonth = query.month !== undefined && query.month !== null ? String(query.month).trim() : '';

  const allowedPresets = new Set<AnalyticsPreset>([
    'today',
    'this_month',
    'last_month',
    'this_year',
    'lifetime',
    'custom',
  ]);

  if (rawPreset && !allowedPresets.has(rawPreset as AnalyticsPreset)) {
    throw new AnalyticsValidationError(
      `Invalid preset parameter "${rawPreset}". Expected today, this_month, last_month, this_year, lifetime, or custom.`
    );
  }

  let year = colomboNow.year;
  let month = colomboNow.month;

  if (rawYear) {
    if (!/^\d{4}$/.test(rawYear)) {
      throw new AnalyticsValidationError('Invalid year parameter. Expected a 4-digit year (2020-2100).');
    }
    const parsedYear = Number(rawYear);
    if (!Number.isInteger(parsedYear) || parsedYear < 2020 || parsedYear > 2100) {
      throw new AnalyticsValidationError('Year out of allowed range (2020-2100).');
    }
    year = parsedYear;
  }

  if (rawMonth) {
    if (/^\d{4}-\d{2}$/.test(rawMonth)) {
      const [ymYearStr, ymMonthStr] = rawMonth.split('-');
      const ymYear = Number(ymYearStr);
      const ymMonth = Number(ymMonthStr);
      if (ymYear < 2020 || ymYear > 2100 || ymMonth < 1 || ymMonth > 12) {
        throw new AnalyticsValidationError('Invalid YYYY-MM month parameter.');
      }
      if (rawYear && ymYear !== year) {
        throw new AnalyticsValidationError('Conflicting year and YYYY-MM month parameters.');
      }
      year = ymYear;
      month = ymMonth;
    } else if (/^\d{1,2}$/.test(rawMonth)) {
      const parsedMonth = Number(rawMonth);
      if (!Number.isInteger(parsedMonth) || parsedMonth < 1 || parsedMonth > 12) {
        throw new AnalyticsValidationError('Invalid month parameter. Expected 1-12 or YYYY-MM.');
      }
      month = parsedMonth;
    } else {
      throw new AnalyticsValidationError('Invalid month parameter. Expected 1-12 or YYYY-MM.');
    }
  }

  let preset: AnalyticsPreset = (rawPreset as AnalyticsPreset) || 'this_month';

  if (rawStartDate || rawEndDate) {
    if (!rawStartDate || !rawEndDate) {
      throw new AnalyticsValidationError('Both startDate and endDate are required when filtering a custom date range.');
    }
    if (!isValidCalendarDateString(rawStartDate) || !isValidCalendarDateString(rawEndDate)) {
      throw new AnalyticsValidationError('Invalid custom date format or calendar date. Expected YYYY-MM-DD.');
    }
    if (rawStartDate > rawEndDate) {
      throw new AnalyticsValidationError('startDate cannot be later than endDate.');
    }
    if (rawPreset && rawPreset !== 'custom') {
      throw new AnalyticsValidationError('startDate/endDate can only be used with preset=custom or omitted preset.');
    }
    preset = 'custom';
  } else if (preset === 'custom') {
    throw new AnalyticsValidationError('Custom date range preset requires both startDate and endDate.');
  }

  // If user explicitly picked year/month without custom/today/lifetime/last_month preset, default gracefully
  if (!rawPreset && (rawMonth || rawYear) && !rawStartDate && !rawEndDate) {
    if (rawMonth) {
      preset = 'this_month';
    } else if (rawYear) {
      preset = 'this_year';
    }
  }

  if (preset === 'last_month' && !rawMonth && !rawYear) {
    const prev = shiftCalendarMonth(colomboNow.year, colomboNow.month, -1);
    year = prev.year;
    month = prev.month;
  }

  const selectedMonthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  let startDate: string | null = null;
  let endDate: string | null = null;
  let rangeLabel = '';

  if (preset === 'today') {
    startDate = colomboNow.dateKey;
    endDate = colomboNow.dateKey;
    rangeLabel = `Today (${colomboNow.dateKey}, Colombo)`;
  } else if (preset === 'custom') {
    startDate = rawStartDate;
    endDate = rawEndDate;
    rangeLabel = `${rawStartDate} to ${rawEndDate}`;
  } else if (preset === 'this_month' || preset === 'last_month') {
    const lastDay = String(getDaysInCalendarMonth(year, month)).padStart(2, '0');
    startDate = `${selectedMonthKey}-01`;
    endDate = `${selectedMonthKey}-${lastDay}`;
    rangeLabel = formatMonthShortLabel(selectedMonthKey);
  } else if (preset === 'this_year') {
    startDate = `${year}-01-01`;
    endDate = `${year}-12-31`;
    rangeLabel = `Year ${year}`;
  } else {
    rangeLabel = 'Lifetime (All Confirmed Sales)';
  }

  return {
    preset,
    year,
    month,
    selectedMonthKey,
    startDate,
    endDate,
    rangeLabel,
  };
}

export async function fetchAllPaginatedRows<T>(
  db: any,
  table: string,
  selectColumns: string,
  orderColumns: string[],
  pageSize: number = DEFAULT_PAGINATION_BATCH_SIZE
): Promise<T[]> {
  if (!db || typeof db.from !== 'function') {
    throw new AnalyticsDatabaseError(`Database client unavailable when querying ${table}.`);
  }
  const safePageSize = Math.max(1, Math.min(5000, Math.floor(pageSize)));
  const allRows: T[] = [];
  let offset = 0;

  while (true) {
    let query = db.from(table).select(selectColumns);
    for (const col of orderColumns) {
      query = query.order(col, { ascending: true });
    }
    query = query.range(offset, offset + safePageSize - 1);

    const { data, error } = await query;
    if (error) {
      throw new AnalyticsDatabaseError(
        `Failed to retrieve records from ${table}: ${error.message || error.code || 'Unknown database error'}`
      );
    }
    const batch = Array.isArray(data) ? (data as T[]) : [];
    allRows.push(...batch);
    if (batch.length < safePageSize) {
      break;
    }
    offset += safePageSize;
  }

  return allRows;
}

function createEmptyBreakdownAcc() {
  return {
    newPurchaseRevenueMinor: 0,
    renewalRevenueMinor: 0,
    newPurchaseCount: 0,
    renewalCount: 0,
    totalDiscountMinor: 0,
    estimatedPurchaseCount: 0,
    estimatedPurchaseAmountMinor: 0,
    estimatedRenewalCount: 0,
    estimatedRenewalAmountMinor: 0,
  };
}

function addRecordToBreakdownAcc(acc: ReturnType<typeof createEmptyBreakdownAcc>, rec: ConfirmedInternalRecord) {
  acc.totalDiscountMinor += rec.discountMinor;
  if (rec.recordType === 'new_purchase') {
    acc.newPurchaseRevenueMinor += rec.amountMinor;
    acc.newPurchaseCount += 1;
    if (rec.timestampSource === 'estimated') {
      acc.estimatedPurchaseCount += 1;
      acc.estimatedPurchaseAmountMinor += rec.amountMinor;
    }
  } else {
    acc.renewalRevenueMinor += rec.amountMinor;
    acc.renewalCount += 1;
    if (rec.timestampSource === 'estimated') {
      acc.estimatedRenewalCount += 1;
      acc.estimatedRenewalAmountMinor += rec.amountMinor;
    }
  }
}

function finalizeBreakdownAcc(acc: ReturnType<typeof createEmptyBreakdownAcc>): SalesRevenueBreakdown {
  const grossMinor = acc.newPurchaseRevenueMinor + acc.renewalRevenueMinor;
  const estCount = acc.estimatedPurchaseCount + acc.estimatedRenewalCount;
  const estMinor = acc.estimatedPurchaseAmountMinor + acc.estimatedRenewalAmountMinor;
  return {
    grossRevenueLkr: minorUnitsToLkr(grossMinor),
    newPurchaseRevenueLkr: minorUnitsToLkr(acc.newPurchaseRevenueMinor),
    renewalRevenueLkr: minorUnitsToLkr(acc.renewalRevenueMinor),
    totalSalesCount: acc.newPurchaseCount + acc.renewalCount,
    newPurchaseCount: acc.newPurchaseCount,
    renewalCount: acc.renewalCount,
    totalDiscountLkr: minorUnitsToLkr(acc.totalDiscountMinor),
    estimatedTimestampCount: estCount,
    estimatedTimestampAmountLkr: minorUnitsToLkr(estMinor),
    estimatedPurchaseCount: acc.estimatedPurchaseCount,
    estimatedPurchaseAmountLkr: minorUnitsToLkr(acc.estimatedPurchaseAmountMinor),
    estimatedRenewalCount: acc.estimatedRenewalCount,
    estimatedRenewalAmountLkr: minorUnitsToLkr(acc.estimatedRenewalAmountMinor),
  };
}

function createEmptyOrderCategoryStats(): OrderCategoryStats {
  return {
    orders: { approved: 0, pending: 0, provisional: 0, rejected: 0, excludedTrials: 0 },
    renewals: { approved: 0, pending: 0, provisional: 0, rejected: 0 },
    combined: { approved: 0, pending: 0, rejected: 0 },
  };
}

function incrementOrderStatCategory(
  stats: OrderCategoryStats,
  source: 'orders' | 'renewals',
  bucket: 'approved' | 'pending' | 'provisional' | 'rejected' | 'excludedTrials'
) {
  if (source === 'orders') {
    stats.orders[bucket] += 1;
    if (bucket === 'approved') stats.combined.approved += 1;
    else if (bucket === 'pending' || bucket === 'provisional') stats.combined.pending += 1;
    else if (bucket === 'rejected') stats.combined.rejected += 1;
  } else if (bucket !== 'excludedTrials') {
    stats.renewals[bucket] += 1;
    if (bucket === 'approved') stats.combined.approved += 1;
    else if (bucket === 'pending' || bucket === 'provisional') stats.combined.pending += 1;
    else if (bucket === 'rejected') stats.combined.rejected += 1;
  }
}

export async function generateSalesAnalyticsReport(
  query: SalesAnalyticsQueryInput = {},
  options: ComputeSalesAnalyticsOptions = {}
): Promise<SalesAnalyticsInternalPayload> {
  const now = options.now ?? new Date();
  const db = options.db ?? supabaseAdmin;
  const pageSize = options.pageSize ?? DEFAULT_PAGINATION_BATCH_SIZE;

  const filters = parseAndValidateAnalyticsFilters(query, now);
  const colomboNow = getColomboDateParts(now);
  const prevMonthInfo = shiftCalendarMonth(colomboNow.year, colomboNow.month, -1);

  const [rawOrders, rawRenews, rawGrants] = await Promise.all([
    fetchAllPaginatedRows<RawOrderRow>(db, 'orders', SAFE_ORDER_SELECT_COLUMNS, ['created_at', 'id'], pageSize),
    fetchAllPaginatedRows<RawRenewRow>(
      db,
      'renew_requests',
      SAFE_RENEW_SELECT_COLUMNS,
      ['created_at', 'id'],
      pageSize
    ),
    fetchAllPaginatedRows<RawGrantRow>(
      db,
      'vpn_entitlement_grants',
      SAFE_GRANT_SELECT_COLUMNS,
      ['created_at', 'id'],
      pageSize
    ),
  ]);

  const dataQualityIssues: DataQualityIssue[] = [];

  // 1. Deduplicate grants by row ID and deterministically select canonical grant per order / renewal
  const seenGrantIds = new Set<string>();
  const grantsByOrderId = new Map<string, RawGrantRow>();
  const grantsByRenewId = new Map<string, RawGrantRow>();

  for (const grant of rawGrants) {
    const gid = String(grant.id || '').trim();
    if (!gid) continue;
    if (seenGrantIds.has(gid)) {
      dataQualityIssues.push({
        code: 'duplicate_row_id_skipped',
        severity: 'warning',
        table: 'vpn_entitlement_grants',
        referenceId: gid.slice(0, 12),
        message: 'Duplicate entitlement grant row ID skipped during pagination deduplication.',
      });
      continue;
    }
    seenGrantIds.add(gid);

    const gType = String(grant.grant_type || '').toLowerCase().trim();
    const orderRef = String(grant.order_id || (gType === 'new_order' ? grant.source_id : '') || '').trim();
    const renewRef = String(
      grant.renew_request_id || (gType === 'renewal' ? grant.source_id : '') || ''
    ).trim();

    if (gType === 'new_order' || (!gType && orderRef)) {
      if (orderRef) {
        grantsByOrderId.set(orderRef, pickHigherPriorityGrant(grantsByOrderId.get(orderRef), grant));
      }
    }
    if (gType === 'renewal' || (!gType && renewRef)) {
      if (renewRef) {
        grantsByRenewId.set(renewRef, pickHigherPriorityGrant(grantsByRenewId.get(renewRef), grant));
      }
    }
  }

  // 2. Deduplicate orders & renewals by primary ID
  const seenOrderRowIds = new Set<string>();
  const seenOrderBusinessIds = new Map<string, string>();
  const dedupedOrders: RawOrderRow[] = [];
  for (const ord of rawOrders) {
    const idStr = String(ord.id || '').trim();
    if (idStr) {
      if (seenOrderRowIds.has(idStr)) {
        dataQualityIssues.push({
          code: 'duplicate_row_id_skipped',
          severity: 'warning',
          table: 'orders',
          referenceId: String(ord.order_id || idStr.slice(0, 12)),
          message: 'Duplicate order row ID skipped during paginated fetch.',
        });
        continue;
      }
      seenOrderRowIds.add(idStr);
    }
    const bizOrderId = String(ord.order_id || '').trim();
    if (bizOrderId) {
      const priorId = seenOrderBusinessIds.get(bizOrderId);
      if (priorId && priorId !== idStr) {
        dataQualityIssues.push({
          code: 'duplicate_order_id_detected',
          severity: 'warning',
          table: 'orders',
          referenceId: bizOrderId,
          message: `Multiple database rows share order_id ${bizOrderId}; processed individually by primary key.`,
        });
      } else {
        seenOrderBusinessIds.set(bizOrderId, idStr);
      }
    }
    dedupedOrders.push(ord);
  }

  const seenRenewRowIds = new Set<string>();
  const dedupedRenews: RawRenewRow[] = [];
  for (const rn of rawRenews) {
    const idStr = String(rn.id || '').trim();
    if (idStr) {
      if (seenRenewRowIds.has(idStr)) {
        dataQualityIssues.push({
          code: 'duplicate_row_id_skipped',
          severity: 'warning',
          table: 'renew_requests',
          referenceId: `REN-${idStr.slice(0, 8)}`,
          message: 'Duplicate renewal request row ID skipped during paginated fetch.',
        });
        continue;
      }
      seenRenewRowIds.add(idStr);
    }
    dedupedRenews.push(rn);
  }

  const confirmedRecords: ConfirmedInternalRecord[] = [];
  const overallOrderStats = createEmptyOrderCategoryStats();
  const filteredOrderStats = createEmptyOrderCategoryStats();

  let pendingOrdersMinor = 0;
  let pendingOrdersCount = 0;
  let pendingRenewalsMinor = 0;
  let pendingRenewalsCount = 0;
  let provisionalAwaitingMinor = 0;
  let provisionalAwaitingCount = 0;

  const isDateInActiveFilter = (dateKey: string): boolean => {
    if (!filters.startDate || !filters.endDate) return true;
    return dateKey >= filters.startDate && dateKey <= filters.endDate;
  };

  // 3. Classify Orders
  for (const ord of dedupedOrders) {
    const paymentMeta = parseJsonObjectSafe(ord.payment_method);
    const refId = String(ord.order_id || `ORD-${String(ord.id || '').slice(0, 8)}`).trim();
    const st = String(ord.status || '').toLowerCase().trim();
    const pst = String(ord.payment_status || '').toLowerCase().trim();
    const provStatus = String(ord.provisioning_status || '').toLowerCase().trim();
    const linkedGrant =
      grantsByOrderId.get(String(ord.id || '').trim()) ||
      (ord.order_id ? grantsByOrderId.get(String(ord.order_id).trim()) : undefined);
    const grantStatusLower = String(linkedGrant?.status || '').toLowerCase().trim();

    const createdAtParsed = parseValidTimestampMs(ord.created_at);
    const createdDateKey = createdAtParsed.ok
      ? getColomboDateParts(createdAtParsed.ms).dateKey
      : null;

    if (isTrialOrderRecord(ord, paymentMeta)) {
      incrementOrderStatCategory(overallOrderStats, 'orders', 'excludedTrials');
      if (createdDateKey && isDateInActiveFilter(createdDateKey)) {
        incrementOrderStatCategory(filteredOrderStats, 'orders', 'excludedTrials');
      }
      continue;
    }

    const isRejectedOrCancelled =
      st === 'rejected' ||
      st === 'cancelled' ||
      st === 'revoked' ||
      pst === 'rejected' ||
      pst === 'cancelled' ||
      pst === 'revoked' ||
      pst === 'failed' ||
      pst === 'unpaid' ||
      provStatus === 'revoked' ||
      provStatus === 'revoke_failed';

    if (isRejectedOrCancelled) {
      incrementOrderStatCategory(overallOrderStats, 'orders', 'rejected');
      if (createdDateKey && isDateInActiveFilter(createdDateKey)) {
        incrementOrderStatCategory(filteredOrderStats, 'orders', 'rejected');
      }
      continue;
    }

    // Check provisional state strictly before confirmed revenue
    const isCurrentlyProvisional =
      provStatus === 'provisional' ||
      provStatus === 'uncertain' ||
      linkedGrant?.provisional === true ||
      grantStatusLower === 'provisional';

    // Strict confirmed purchase criteria:
    // - status is finalized ('completed' | 'active' | 'approved') -> excludes legacy pending/Verified!
    // - payment_status is not pending / pending verification / rejected / unpaid
    // - not currently provisional
    const isFinalizedStatus = st === 'completed' || st === 'active' || st === 'approved';
    const isPaymentBlocked =
      pst === 'pending' ||
      pst === 'pending verification' ||
      pst === 'pending_verification' ||
      pst === 'unpaid' ||
      pst === 'failed' ||
      pst === 'expired';

    if (!isFinalizedStatus || isCurrentlyProvisional || isPaymentBlocked) {
      // Check specifically for legacy Rs. 1,800 pending/Verified or any pending/Verified anomaly
      if (st === 'pending' && pst === 'verified') {
        const parsedAmt = parseLkrToMinorUnits(ord.amount);
        dataQualityIssues.push({
          code: 'legacy_pending_verified_excluded',
          severity: 'info',
          table: 'orders',
          referenceId: refId,
          status: `${ord.status}/${ord.payment_status}`,
          amountLkr: parsedAmt.ok ? minorUnitsToLkr(parsedAmt.minorUnits) : null,
          message: `Legacy order ${refId} (status=${ord.status}, payment_status=${ord.payment_status}) excluded from confirmed revenue.`,
        });
      }

      const bucket = isCurrentlyProvisional ? 'provisional' : 'pending';
      incrementOrderStatCategory(overallOrderStats, 'orders', bucket);
      if (createdDateKey && isDateInActiveFilter(createdDateKey)) {
        incrementOrderStatCategory(filteredOrderStats, 'orders', bucket);
      }

      const pendingAmt = parseLkrToMinorUnits(ord.amount);
      if (!pendingAmt.ok || pendingAmt.minorUnits <= 0) {
        dataQualityIssues.push({
          code: 'invalid_or_missing_amount',
          severity: 'warning',
          table: 'orders',
          referenceId: refId,
          status: ord.status || 'pending',
          amountLkr: pendingAmt.numericPreview,
          message: `Pending order ${refId} has missing, zero, negative, or non-finite amount.`,
        });
      } else {
        pendingOrdersMinor += pendingAmt.minorUnits;
        pendingOrdersCount += 1;
        if (isCurrentlyProvisional) {
          provisionalAwaitingMinor += pendingAmt.minorUnits;
          provisionalAwaitingCount += 1;
        }
      }
      continue;
    }

    // Confirmed Purchase
    const amountParsed = parseLkrToMinorUnits(ord.amount);
    if (!amountParsed.ok || amountParsed.minorUnits <= 0) {
      dataQualityIssues.push({
        code: 'invalid_or_missing_amount',
        severity: 'error',
        table: 'orders',
        referenceId: refId,
        status: ord.status || 'completed',
        amountLkr: amountParsed.numericPreview,
        message: `Confirmed order ${refId} has invalid, missing, negative, or non-positive amount (${String(ord.amount)}). Excluded from revenue totals.`,
      });
      continue;
    }

    // Timestamp attribution chain for orders (NEVER use orders.updated_at; NEVER use provisional activated_at):
    // 1. grant.verified_at (exact verified)
    // 2. orders.activated_at ONLY if NO grant row exists (legacy pre-grant manual approval) and never provisional
    // 3. orders.created_at (estimated fallback)
    const verifiedAtParsed = parseValidTimestampMs(linkedGrant?.verified_at);
    const activatedAtParsed = parseValidTimestampMs(ord.activated_at);
    const hadProvisionalLifecycleGrant = Boolean(linkedGrant);

    let chosenMs: number;
    let chosenIso: string;
    let timestampSource: 'verified' | 'estimated';

    if (verifiedAtParsed.ok) {
      chosenMs = verifiedAtParsed.ms;
      chosenIso = verifiedAtParsed.iso;
      timestampSource = 'verified';
    } else if (!hadProvisionalLifecycleGrant && activatedAtParsed.ok) {
      chosenMs = activatedAtParsed.ms;
      chosenIso = activatedAtParsed.iso;
      timestampSource = 'verified';
    } else if (createdAtParsed.ok) {
      chosenMs = createdAtParsed.ms;
      chosenIso = createdAtParsed.iso;
      timestampSource = 'estimated';
    } else {
      dataQualityIssues.push({
        code: 'invalid_timestamp_fallback',
        severity: 'error',
        table: 'orders',
        referenceId: refId,
        status: ord.status || 'completed',
        amountLkr: minorUnitsToLkr(amountParsed.minorUnits),
        message: `Confirmed order ${refId} lacks any valid timestamp (verified_at/activated_at/created_at). Excluded from revenue.`,
      });
      continue;
    }

    const colomboParts = getColomboDateParts(chosenMs);
    incrementOrderStatCategory(overallOrderStats, 'orders', 'approved');
    if (isDateInActiveFilter(colomboParts.dateKey)) {
      incrementOrderStatCategory(filteredOrderStats, 'orders', 'approved');
    }

    const pkg = normalizePackageName(ord.package_name || paymentMeta.packageName || paymentMeta.package_name);
    const discountMinor = extractHistoricalDiscountMinor(paymentMeta, amountParsed.minorUnits);

    confirmedRecords.push({
      recordType: 'new_purchase',
      referenceId: refId,
      packageKey: pkg.key,
      packageName: pkg.label,
      amountMinor: amountParsed.minorUnits,
      discountMinor,
      timestampMs: chosenMs,
      timestampIso: chosenIso,
      timestampSource,
      colomboYear: colomboParts.year,
      colomboMonth: colomboParts.month,
      colomboDay: colomboParts.day,
      colomboDate: colomboParts.dateKey,
      colomboMonthKey: colomboParts.monthKey,
    });
  }

  // 4. Classify Renew Requests (includes historical hidden=true approved records without double-counting)
  for (const rn of dedupedRenews) {
    const notesMeta = parseJsonObjectSafe(rn.notes);
    const refId = `REN-${String(rn.id || '').slice(0, 8)}`;
    const st = String(rn.status || '').toLowerCase().trim();
    const provStatus = String(rn.provisioning_status || '').toLowerCase().trim();
    const linkedGrant = grantsByRenewId.get(String(rn.id || '').trim());
    const grantStatusLower = String(linkedGrant?.status || '').toLowerCase().trim();

    const createdAtParsed = parseValidTimestampMs(rn.created_at);
    const createdDateKey = createdAtParsed.ok
      ? getColomboDateParts(createdAtParsed.ms).dateKey
      : null;

    if (isTrialRenewRecord(rn, notesMeta)) {
      continue;
    }

    const isRejectedOrCancelled =
      st === 'rejected' ||
      st === 'cancelled' ||
      st === 'revoked' ||
      provStatus === 'revoked' ||
      provStatus === 'revoke_failed';

    if (isRejectedOrCancelled) {
      incrementOrderStatCategory(overallOrderStats, 'renewals', 'rejected');
      if (createdDateKey && isDateInActiveFilter(createdDateKey)) {
        incrementOrderStatCategory(filteredOrderStats, 'renewals', 'rejected');
      }
      continue;
    }

    const isCurrentlyProvisional =
      provStatus === 'provisional' ||
      provStatus === 'uncertain' ||
      linkedGrant?.provisional === true ||
      grantStatusLower === 'provisional' ||
      (st === 'pending' && notesMeta.provisional_renewal === true);

    const isApprovedStatus = st === 'approved' || st === 'completed';

    if (!isApprovedStatus || isCurrentlyProvisional) {
      const bucket = isCurrentlyProvisional ? 'provisional' : 'pending';
      incrementOrderStatCategory(overallOrderStats, 'renewals', bucket);
      if (createdDateKey && isDateInActiveFilter(createdDateKey)) {
        incrementOrderStatCategory(filteredOrderStats, 'renewals', bucket);
      }

      const pendingAmt = parseLkrToMinorUnits(rn.amount);
      if (!pendingAmt.ok || pendingAmt.minorUnits <= 0) {
        dataQualityIssues.push({
          code: 'invalid_or_missing_amount',
          severity: 'warning',
          table: 'renew_requests',
          referenceId: refId,
          status: rn.status || 'pending',
          amountLkr: pendingAmt.numericPreview,
          message: `Pending renewal ${refId} has missing, zero, negative, or non-finite amount.`,
        });
      } else {
        pendingRenewalsMinor += pendingAmt.minorUnits;
        pendingRenewalsCount += 1;
        if (isCurrentlyProvisional) {
          provisionalAwaitingMinor += pendingAmt.minorUnits;
          provisionalAwaitingCount += 1;
        }
      }
      continue;
    }

    // Confirmed Renewal
    const amountParsed = parseLkrToMinorUnits(rn.amount);
    if (!amountParsed.ok || amountParsed.minorUnits <= 0) {
      dataQualityIssues.push({
        code: 'invalid_or_missing_amount',
        severity: 'error',
        table: 'renew_requests',
        referenceId: refId,
        status: rn.status || 'approved',
        amountLkr: amountParsed.numericPreview,
        message: `Confirmed renewal ${refId} has invalid, missing, negative, or non-positive amount (${String(rn.amount)}). Excluded from revenue totals.`,
      });
      continue;
    }

    // Timestamp attribution chain for renewals:
    // 1. grant.verified_at
    // 2. renew_requests.approved_at
    // 3. renew_requests.notes.approved_at
    // 4. renew_requests.updated_at / created_at (labeled estimated!)
    const grantVerifiedParsed = parseValidTimestampMs(linkedGrant?.verified_at);
    const colApprovedParsed = parseValidTimestampMs(rn.approved_at);
    const notesApprovedParsed = parseValidTimestampMs(notesMeta.approved_at);
    const updatedAtParsed = parseValidTimestampMs(rn.updated_at);

    let chosenMs: number;
    let chosenIso: string;
    let timestampSource: 'verified' | 'estimated';

    if (grantVerifiedParsed.ok) {
      chosenMs = grantVerifiedParsed.ms;
      chosenIso = grantVerifiedParsed.iso;
      timestampSource = 'verified';
    } else if (!linkedGrant && colApprovedParsed.ok) {
      chosenMs = colApprovedParsed.ms;
      chosenIso = colApprovedParsed.iso;
      timestampSource = 'verified';
    } else if (!linkedGrant && notesApprovedParsed.ok) {
      chosenMs = notesApprovedParsed.ms;
      chosenIso = notesApprovedParsed.iso;
      timestampSource = 'verified';
    } else if (colApprovedParsed.ok && linkedGrant && !linkedGrant.provisional) {
      // Wait: if linkedGrant existed without verified_at (shouldn't happen normally unless backfilled), check updated_at/approved_at cautiously:
      // Requirement #7 forbids treating provisional activation timestamp as payment approval; for renewals approved_at is only set on payment approval.
      chosenMs = colApprovedParsed.ms;
      chosenIso = colApprovedParsed.iso;
      timestampSource = 'verified';
    } else if (updatedAtParsed.ok) {
      chosenMs = updatedAtParsed.ms;
      chosenIso = updatedAtParsed.iso;
      timestampSource = 'estimated';
    } else if (createdAtParsed.ok) {
      chosenMs = createdAtParsed.ms;
      chosenIso = createdAtParsed.iso;
      timestampSource = 'estimated';
    } else {
      dataQualityIssues.push({
        code: 'invalid_timestamp_fallback',
        severity: 'error',
        table: 'renew_requests',
        referenceId: refId,
        status: rn.status || 'approved',
        amountLkr: minorUnitsToLkr(amountParsed.minorUnits),
        message: `Confirmed renewal ${refId} lacks any valid timestamp. Excluded from revenue.`,
      });
      continue;
    }

    const colomboParts = getColomboDateParts(chosenMs);
    incrementOrderStatCategory(overallOrderStats, 'renewals', 'approved');
    if (isDateInActiveFilter(colomboParts.dateKey)) {
      incrementOrderStatCategory(filteredOrderStats, 'renewals', 'approved');
    }

    const pkg = normalizePackageName(rn.plan_name || notesMeta.plan_name || notesMeta.package_name);
    const discountMinor = extractHistoricalDiscountMinor(notesMeta, amountParsed.minorUnits);

    confirmedRecords.push({
      recordType: 'renewal',
      referenceId: refId,
      packageKey: pkg.key,
      packageName: pkg.label,
      amountMinor: amountParsed.minorUnits,
      discountMinor,
      timestampMs: chosenMs,
      timestampIso: chosenIso,
      timestampSource,
      colomboYear: colomboParts.year,
      colomboMonth: colomboParts.month,
      colomboDay: colomboParts.day,
      colomboDate: colomboParts.dateKey,
      colomboMonthKey: colomboParts.monthKey,
    });
  }

  // 5. Aggregate KPI buckets & series
  const todayAcc = createEmptyBreakdownAcc();
  const currentMonthAcc = createEmptyBreakdownAcc();
  const previousMonthAcc = createEmptyBreakdownAcc();
  const selectedMonthAcc = createEmptyBreakdownAcc();
  const selectedYearAcc = createEmptyBreakdownAcc();
  const lifetimeAcc = createEmptyBreakdownAcc();
  const filteredAcc = createEmptyBreakdownAcc();

  let prevMonthPacingMinor = 0;
  const prevMonthDaysCount = getDaysInCalendarMonth(prevMonthInfo.year, prevMonthInfo.month);
  const currentMonthDaysCount = getDaysInCalendarMonth(colomboNow.year, colomboNow.month);
  const pacingDayCutoff = Math.min(colomboNow.day, prevMonthDaysCount);

  const monthBucketsMap = new Map<
    string,
    {
      newMinor: number;
      renewMinor: number;
      newCount: number;
      renewCount: number;
      estCount: number;
      estMinor: number;
    }
  >();

  const dayBucketsMap = new Map<
    string,
    {
      newMinor: number;
      renewMinor: number;
      newCount: number;
      renewCount: number;
      estCount: number;
    }
  >();

  const packageAggMap = new Map<
    string,
    {
      label: string;
      newCount: number;
      renewCount: number;
      newMinor: number;
      renewMinor: number;
      discountMinor: number;
    }
  >();

  const filteredRecords: ConfirmedInternalRecord[] = [];
  let minConfirmedDateKey: string | null = null;
  let maxConfirmedDateKey: string | null = null;
  let minConfirmedMonthKey: string | null = null;
  let maxConfirmedMonthKey: string | null = null;

  for (const rec of confirmedRecords) {
    addRecordToBreakdownAcc(lifetimeAcc, rec);

    if (!minConfirmedDateKey || rec.colomboDate < minConfirmedDateKey) minConfirmedDateKey = rec.colomboDate;
    if (!maxConfirmedDateKey || rec.colomboDate > maxConfirmedDateKey) maxConfirmedDateKey = rec.colomboDate;
    if (!minConfirmedMonthKey || rec.colomboMonthKey < minConfirmedMonthKey) minConfirmedMonthKey = rec.colomboMonthKey;
    if (!maxConfirmedMonthKey || rec.colomboMonthKey > maxConfirmedMonthKey) maxConfirmedMonthKey = rec.colomboMonthKey;

    if (rec.colomboDate === colomboNow.dateKey) {
      addRecordToBreakdownAcc(todayAcc, rec);
    }
    if (rec.colomboMonthKey === colomboNow.monthKey) {
      addRecordToBreakdownAcc(currentMonthAcc, rec);
    }
    if (rec.colomboMonthKey === prevMonthInfo.monthKey) {
      addRecordToBreakdownAcc(previousMonthAcc, rec);
      if (rec.colomboDay <= pacingDayCutoff) {
        prevMonthPacingMinor += rec.amountMinor;
      }
    }
    if (rec.colomboMonthKey === filters.selectedMonthKey) {
      addRecordToBreakdownAcc(selectedMonthAcc, rec);
    }
    if (rec.colomboYear === filters.year) {
      addRecordToBreakdownAcc(selectedYearAcc, rec);
    }

    // Monthly map (globally populated, sliced cleanly below)
    const mEntry = monthBucketsMap.get(rec.colomboMonthKey) || {
      newMinor: 0,
      renewMinor: 0,
      newCount: 0,
      renewCount: 0,
      estCount: 0,
      estMinor: 0,
    };
    if (rec.recordType === 'new_purchase') {
      mEntry.newMinor += rec.amountMinor;
      mEntry.newCount += 1;
    } else {
      mEntry.renewMinor += rec.amountMinor;
      mEntry.renewCount += 1;
    }
    if (rec.timestampSource === 'estimated') {
      mEntry.estCount += 1;
      mEntry.estMinor += rec.amountMinor;
    }
    monthBucketsMap.set(rec.colomboMonthKey, mEntry);

    // Daily map (globally populated, sliced cleanly below)
    const dEntry = dayBucketsMap.get(rec.colomboDate) || {
      newMinor: 0,
      renewMinor: 0,
      newCount: 0,
      renewCount: 0,
      estCount: 0,
    };
    if (rec.recordType === 'new_purchase') {
      dEntry.newMinor += rec.amountMinor;
      dEntry.newCount += 1;
    } else {
      dEntry.renewMinor += rec.amountMinor;
      dEntry.renewCount += 1;
    }
    if (rec.timestampSource === 'estimated') {
      dEntry.estCount += 1;
    }
    dayBucketsMap.set(rec.colomboDate, dEntry);

    // Filtered period & best selling packages
    if (isDateInActiveFilter(rec.colomboDate)) {
      filteredRecords.push(rec);
      addRecordToBreakdownAcc(filteredAcc, rec);

      const pkgEntry = packageAggMap.get(rec.packageKey) || {
        label: rec.packageName,
        newCount: 0,
        renewCount: 0,
        newMinor: 0,
        renewMinor: 0,
        discountMinor: 0,
      };
      if (rec.recordType === 'new_purchase') {
        pkgEntry.newCount += 1;
        pkgEntry.newMinor += rec.amountMinor;
      } else {
        pkgEntry.renewCount += 1;
        pkgEntry.renewMinor += rec.amountMinor;
      }
      pkgEntry.discountMinor += rec.discountMinor;
      packageAggMap.set(rec.packageKey, pkgEntry);
    }
  }

  const todaySummary = finalizeBreakdownAcc(todayAcc);
  const currentMonthSummary = finalizeBreakdownAcc(currentMonthAcc);
  const previousMonthSummary = finalizeBreakdownAcc(previousMonthAcc);
  const selectedMonthSummary = finalizeBreakdownAcc(selectedMonthAcc);
  const selectedYearSummary = finalizeBreakdownAcc(selectedYearAcc);
  const lifetimeSummary = finalizeBreakdownAcc(lifetimeAcc);
  const filteredPeriodSummary = finalizeBreakdownAcc(filteredAcc);

  if (lifetimeSummary.estimatedTimestampCount > 0) {
    dataQualityIssues.push({
      code: 'estimated_timestamps_used',
      severity: 'info',
      table: 'combined',
      referenceId: 'HISTORICAL_DATES',
      amountLkr: lifetimeSummary.estimatedTimestampAmountLkr,
      message: `${lifetimeSummary.estimatedTimestampCount} historical confirmed transaction(s) totaling LKR ${lifetimeSummary.estimatedTimestampAmountLkr.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} use estimated fallback dates due to missing legacy verification/activation timestamps.`,
    });
  }

  // 6. Monthly Comparison (null-safe on zero prior month + partial-month clarity)
  const curMonthMinor =
    currentMonthAcc.newPurchaseRevenueMinor + currentMonthAcc.renewalRevenueMinor;
  const prevMonthMinor =
    previousMonthAcc.newPurchaseRevenueMinor + previousMonthAcc.renewalRevenueMinor;
  const deltaFullMinor = curMonthMinor - prevMonthMinor;
  const deltaPacingMinor = curMonthMinor - prevMonthPacingMinor;

  const growthFullPercent =
    prevMonthMinor > 0
      ? Number((((curMonthMinor - prevMonthMinor) / prevMonthMinor) * 100).toFixed(1))
      : null;

  const growthPacingPercent =
    prevMonthPacingMinor > 0
      ? Number(
          (((curMonthMinor - prevMonthPacingMinor) / prevMonthPacingMinor) * 100).toFixed(1)
        )
      : null;

  let comparisonStatus: MonthComparisonSummary['comparisonStatus'] = 'flat';
  if (prevMonthMinor === 0) {
    comparisonStatus = 'no_prior_baseline';
  } else if (deltaFullMinor > 0) {
    comparisonStatus = 'growth';
  } else if (deltaFullMinor < 0) {
    comparisonStatus = 'decline';
  }

  const isCurrentPartialMonth = colomboNow.day < currentMonthDaysCount;
  const comparisonNote =
    prevMonthMinor === 0
      ? `No confirmed prior-month (${formatMonthShortLabel(prevMonthInfo.monthKey)}) revenue baseline; growth percentage is N/A.`
      : isCurrentPartialMonth
      ? `Current month (${formatMonthShortLabel(colomboNow.monthKey)}) is partial MTD (day ${colomboNow.day} of ${currentMonthDaysCount}) compared against full ${formatMonthShortLabel(prevMonthInfo.monthKey)} (${prevMonthDaysCount} days). Same-day pacing compares days 1-${colomboNow.day}.`
      : `Comparing ${formatMonthShortLabel(colomboNow.monthKey)} against ${formatMonthShortLabel(prevMonthInfo.monthKey)}.`;

  const monthComparison: MonthComparisonSummary = {
    currentMonthKey: colomboNow.monthKey,
    previousMonthKey: prevMonthInfo.monthKey,
    isCurrentPartialMonth,
    currentMonthElapsedDays: colomboNow.day,
    currentMonthTotalDays: currentMonthDaysCount,
    previousMonthTotalDays: prevMonthDaysCount,
    currentMonthRevenueLkr: currentMonthSummary.grossRevenueLkr,
    previousMonthRevenueLkr: previousMonthSummary.grossRevenueLkr,
    previousMonthSameDayPacingRevenueLkr: minorUnitsToLkr(prevMonthPacingMinor),
    deltaVsPreviousMonthFullLkr: minorUnitsToLkr(deltaFullMinor),
    growthPercentVsPreviousMonthFull: growthFullPercent,
    deltaVsPreviousMonthSameDayPacingLkr: minorUnitsToLkr(deltaPacingMinor),
    growthPercentVsPreviousMonthSameDayPacing: growthPacingPercent,
    comparisonStatus,
    comparisonNote,
  };

  // 7. Build Monthly Series
  const monthlySeries: MonthlySalesPoint[] = [];
  if (filters.preset === 'lifetime' && minConfirmedMonthKey) {
    const startYear = Number(minConfirmedMonthKey.slice(0, 4));
    const startMonth = Number(minConfirmedMonthKey.slice(5, 7));
    const endMonthKey =
      maxConfirmedMonthKey && maxConfirmedMonthKey > colomboNow.monthKey
        ? maxConfirmedMonthKey
        : colomboNow.monthKey;
    const endYear = Number(endMonthKey.slice(0, 4));
    const endMonth = Number(endMonthKey.slice(5, 7));

    let curY = startYear;
    let curM = startMonth;
    let guard = 0;
    while ((curY < endYear || (curY === endYear && curM <= endMonth)) && guard < 120) {
      const mKey = `${String(curY).padStart(4, '0')}-${String(curM).padStart(2, '0')}`;
      const b = monthBucketsMap.get(mKey);
      monthlySeries.push({
        monthKey: mKey,
        label: formatMonthShortLabel(mKey),
        grossRevenueLkr: b ? minorUnitsToLkr(b.newMinor + b.renewMinor) : 0,
        newPurchaseRevenueLkr: b ? minorUnitsToLkr(b.newMinor) : 0,
        renewalRevenueLkr: b ? minorUnitsToLkr(b.renewMinor) : 0,
        totalSalesCount: b ? b.newCount + b.renewCount : 0,
        newPurchaseCount: b ? b.newCount : 0,
        renewalCount: b ? b.renewCount : 0,
        estimatedTimestampCount: b ? b.estCount : 0,
        estimatedTimestampAmountLkr: b ? minorUnitsToLkr(b.estMinor) : 0,
      });
      const nxt = shiftCalendarMonth(curY, curM, 1);
      curY = nxt.year;
      curM = nxt.month;
      guard++;
    }
  } else {
    for (let m = 1; m <= 12; m++) {
      const mKey = `${String(filters.year).padStart(4, '0')}-${String(m).padStart(2, '0')}`;
      const b = monthBucketsMap.get(mKey);
      monthlySeries.push({
        monthKey: mKey,
        label: MONTH_SHORT_NAMES[m - 1],
        grossRevenueLkr: b ? minorUnitsToLkr(b.newMinor + b.renewMinor) : 0,
        newPurchaseRevenueLkr: b ? minorUnitsToLkr(b.newMinor) : 0,
        renewalRevenueLkr: b ? minorUnitsToLkr(b.renewMinor) : 0,
        totalSalesCount: b ? b.newCount + b.renewCount : 0,
        newPurchaseCount: b ? b.newCount : 0,
        renewalCount: b ? b.renewCount : 0,
        estimatedTimestampCount: b ? b.estCount : 0,
        estimatedTimestampAmountLkr: b ? minorUnitsToLkr(b.estMinor) : 0,
      });
    }
  }

  // 8. Build Daily Series (bounded to readable chart window <= 90 days)
  let dailyStart: string;
  let dailyEnd: string;
  let dailyRangeNote: string | null = null;

  if (filters.preset === 'this_month' || filters.preset === 'last_month') {
    dailyStart = filters.startDate!;
    dailyEnd = filters.endDate!;
    if (filters.selectedMonthKey === colomboNow.monthKey && colomboNow.dateKey < dailyEnd) {
      dailyEnd = colomboNow.dateKey;
    }
  } else if (filters.preset === 'today') {
    const endDateObj = new Date(colomboDateStartMs(colomboNow.dateKey));
    const startDateObj = new Date(endDateObj.getTime() - 13 * 24 * 60 * 60 * 1000);
    dailyStart = getColomboDateParts(startDateObj).dateKey;
    dailyEnd = colomboNow.dateKey;
    dailyRangeNote = `Showing trailing 14 Colombo days ending ${colomboNow.dateKey} alongside today's income.`;
  } else if (filters.preset === 'custom' && filters.startDate && filters.endDate) {
    const allCustomDays = enumerateContinuousDates(filters.startDate, filters.endDate);
    if (allCustomDays.length > 90) {
      dailyStart = allCustomDays[allCustomDays.length - 90];
      dailyEnd = filters.endDate;
      dailyRangeNote = `Custom range spans ${allCustomDays.length} days; daily chart shows the most recent 90 days (${dailyStart} to ${dailyEnd}).`;
    } else {
      dailyStart = filters.startDate;
      dailyEnd = filters.endDate;
    }
  } else {
    // this_year or lifetime: show trailing 30 days ending at anchor date (today or Dec 31 of past selected year)
    const anchorEnd =
      filters.preset === 'this_year' && filters.year < colomboNow.year
        ? `${filters.year}-12-31`
        : colomboNow.dateKey;
    const anchorMs = colomboDateStartMs(anchorEnd);
    const startMs = anchorMs - 29 * 24 * 60 * 60 * 1000;
    dailyStart = getColomboDateParts(startMs).dateKey;
    dailyEnd = anchorEnd;
    dailyRangeNote = `Daily chart shows 30 days (${dailyStart} to ${dailyEnd}); KPI cards & monthly chart cover the full ${filters.rangeLabel}.`;
  }

  const dailySeries: DailySalesPoint[] = enumerateContinuousDates(dailyStart, dailyEnd).map((dKey) => {
    const b = dayBucketsMap.get(dKey);
    return {
      date: dKey,
      label: formatDayShortLabel(dKey),
      grossRevenueLkr: b ? minorUnitsToLkr(b.newMinor + b.renewMinor) : 0,
      newPurchaseRevenueLkr: b ? minorUnitsToLkr(b.newMinor) : 0,
      renewalRevenueLkr: b ? minorUnitsToLkr(b.renewMinor) : 0,
      totalSalesCount: b ? b.newCount + b.renewCount : 0,
      newPurchaseCount: b ? b.newCount : 0,
      renewalCount: b ? b.renewCount : 0,
      estimatedTimestampCount: b ? b.estCount : 0,
    };
  });

  // 9. Best-selling VPN packages (within active filter)
  const filteredTotalRevenueMinor =
    filteredAcc.newPurchaseRevenueMinor + filteredAcc.renewalRevenueMinor;

  const bestSellingPackages: BestSellingPackageMetric[] = Array.from(packageAggMap.values())
    .map((pkg) => {
      const totalRevenueMinor = pkg.newMinor + pkg.renewMinor;
      const totalCount = pkg.newCount + pkg.renewCount;
      const share =
        filteredTotalRevenueMinor > 0
          ? Number(((totalRevenueMinor / filteredTotalRevenueMinor) * 100).toFixed(1))
          : 0;
      return {
        packageName: pkg.label,
        totalSalesCount: totalCount,
        newPurchaseCount: pkg.newCount,
        renewalCount: pkg.renewCount,
        grossRevenueLkr: minorUnitsToLkr(totalRevenueMinor),
        newPurchaseRevenueLkr: minorUnitsToLkr(pkg.newMinor),
        renewalRevenueLkr: minorUnitsToLkr(pkg.renewMinor),
        totalDiscountLkr: minorUnitsToLkr(pkg.discountMinor),
        revenueSharePercent: share,
      };
    })
    .sort((a, b) => {
      if (b.totalSalesCount !== a.totalSalesCount) return b.totalSalesCount - a.totalSalesCount;
      if (b.grossRevenueLkr !== a.grossRevenueLkr) return b.grossRevenueLkr - a.grossRevenueLkr;
      return a.packageName.localeCompare(b.packageName);
    });

  // 10. Sort anonymized transactions newest-first
  const sortedFilteredTx: AnonymizedConfirmedTransaction[] = [...filteredRecords]
    .sort((a, b) => b.timestampMs - a.timestampMs)
    .map((r) => ({
      recordType: r.recordType,
      referenceId: r.referenceId,
      colomboDate: r.colomboDate,
      colomboMonthKey: r.colomboMonthKey,
      colomboYear: r.colomboYear,
      timestampIso: r.timestampIso,
      timestampSource: r.timestampSource,
      packageName: r.packageName,
      amountLkr: minorUnitsToLkr(r.amountMinor),
      discountLkr: minorUnitsToLkr(r.discountMinor),
    }));

  const errorCount = dataQualityIssues.filter((i) => i.severity === 'error').length;
  const warningCount = dataQualityIssues.filter((i) => i.severity === 'warning').length;
  const infoCount = dataQualityIssues.filter((i) => i.severity === 'info').length;

  const report: SalesAnalyticsReport = {
    success: true,
    readOnly: true,
    meta: {
      currency: ANALYTICS_CURRENCY,
      timezone: ANALYTICS_TIMEZONE,
      revenueLabel: ANALYTICS_REVENUE_LABEL,
      generatedAtIso: now.toISOString(),
      colomboNowDate: colomboNow.dateKey,
      colomboNowMonth: colomboNow.monthKey,
      colomboNowYear: colomboNow.year,
      asOfDayInColombo: colomboNow.day,
      dailyRangeStart: dailyStart,
      dailyRangeEnd: dailyEnd,
      dailyRangeNote,
      methodologyNote:
        'Gross Confirmed Sales Income includes only manually verified/approved paid purchases and renewals in Asia/Colombo time. Excludes free trials, provisional activations awaiting payment verification, rejected/cancelled/revoked/unpaid records, and legacy unfulfilled pending/Verified rows.',
    },
    filters,
    summary: {
      today: todaySummary,
      currentMonth: currentMonthSummary,
      previousMonth: previousMonthSummary,
      selectedMonth: selectedMonthSummary,
      selectedYear: selectedYearSummary,
      lifetime: lifetimeSummary,
      filteredPeriod: filteredPeriodSummary,
    },
    monthComparison,
    pendingPayments: {
      totalPendingAmountLkr: minorUnitsToLkr(pendingOrdersMinor + pendingRenewalsMinor),
      totalPendingCount: pendingOrdersCount + pendingRenewalsCount,
      pendingOrdersAmountLkr: minorUnitsToLkr(pendingOrdersMinor),
      pendingOrdersCount,
      pendingRenewalsAmountLkr: minorUnitsToLkr(pendingRenewalsMinor),
      pendingRenewalsCount,
      provisionalAwaitingVerificationAmountLkr: minorUnitsToLkr(provisionalAwaitingMinor),
      provisionalAwaitingVerificationCount: provisionalAwaitingCount,
    },
    orderStatistics: {
      overall: overallOrderStats,
      filtered: filteredOrderStats,
    },
    monthlySeries,
    dailySeries,
    bestSellingPackages,
    dataQualityIssues,
    dataQualitySummary: {
      totalIssuesCount: dataQualityIssues.length,
      errorCount,
      warningCount,
      infoCount,
    },
    recentTransactions: sortedFilteredTx.slice(0, 25),
  };

  return {
    report,
    filteredTransactionsForCsv: sortedFilteredTx,
  };
}

export function formatSalesAnalyticsCsv(payload: SalesAnalyticsInternalPayload): string {
  const { report, filteredTransactionsForCsv } = payload;
  const lines: string[] = [];

  const pushRow = (cells: unknown[]) => {
    lines.push(cells.map((c) => sanitizeAnalyticsCsvCell(c)).join(','));
  };

  // Section 1: Report Metadata & Summary KPIs
  pushRow([
    'section',
    'metric',
    'colombo_period',
    'gross_confirmed_revenue_lkr',
    'new_purchase_revenue_lkr',
    'renewal_revenue_lkr',
    'total_sales_count',
    'new_purchase_count',
    'renewal_count',
    'estimated_timestamp_count',
    'estimated_timestamp_amount_lkr',
    'notes',
  ]);

  const summaryRows: Array<[string, string, string, SalesRevenueBreakdown, string]> = [
    ['summary_kpi', 'Today Confirmed Income', report.meta.colomboNowDate, report.summary.today, report.meta.revenueLabel],
    ['summary_kpi', 'Current Month Confirmed Income (MTD)', report.meta.colomboNowMonth, report.summary.currentMonth, report.monthComparison.comparisonNote],
    ['summary_kpi', 'Previous Month Confirmed Income', report.monthComparison.previousMonthKey, report.summary.previousMonth, 'Full prior calendar month'],
    ['summary_kpi', 'Selected Filter Period', report.filters.rangeLabel, report.summary.filteredPeriod, `Preset=${report.filters.preset}`],
    ['summary_kpi', 'Selected Year Total', String(report.filters.year), report.summary.selectedYear, 'Calendar year in Asia/Colombo'],
    ['summary_kpi', 'Lifetime Confirmed Income', 'ALL_TIME', report.summary.lifetime, report.meta.methodologyNote],
  ];

  for (const [sec, label, period, s, note] of summaryRows) {
    pushRow([
      sec,
      label,
      period,
      s.grossRevenueLkr.toFixed(2),
      s.newPurchaseRevenueLkr.toFixed(2),
      s.renewalRevenueLkr.toFixed(2),
      s.totalSalesCount,
      s.newPurchaseCount,
      s.renewalCount,
      s.estimatedTimestampCount,
      s.estimatedTimestampAmountLkr.toFixed(2),
      note,
    ]);
  }

  pushRow([
    'pending_excluded',
    'Pending Verification Payments (Excluded from Revenue)',
    'CURRENT_PENDING',
    report.pendingPayments.totalPendingAmountLkr.toFixed(2),
    report.pendingPayments.pendingOrdersAmountLkr.toFixed(2),
    report.pendingPayments.pendingRenewalsAmountLkr.toFixed(2),
    report.pendingPayments.totalPendingCount,
    report.pendingPayments.pendingOrdersCount,
    report.pendingPayments.pendingRenewalsCount,
    report.pendingPayments.provisionalAwaitingVerificationCount,
    report.pendingPayments.provisionalAwaitingVerificationAmountLkr.toFixed(2),
    'Strictly excluded from confirmed revenue',
  ]);

  lines.push('');

  // Section 2: Monthly Breakdown
  pushRow([
    'section',
    'month_key',
    'label',
    'gross_confirmed_revenue_lkr',
    'new_purchase_revenue_lkr',
    'renewal_revenue_lkr',
    'total_sales_count',
    'new_purchase_count',
    'renewal_count',
    'estimated_timestamp_count',
    'estimated_timestamp_amount_lkr',
  ]);
  for (const m of report.monthlySeries) {
    pushRow([
      'monthly_series',
      m.monthKey,
      m.label,
      m.grossRevenueLkr.toFixed(2),
      m.newPurchaseRevenueLkr.toFixed(2),
      m.renewalRevenueLkr.toFixed(2),
      m.totalSalesCount,
      m.newPurchaseCount,
      m.renewalCount,
      m.estimatedTimestampCount,
      m.estimatedTimestampAmountLkr.toFixed(2),
    ]);
  }

  lines.push('');

  // Section 3: Best-Selling VPN Packages (Filtered Period)
  pushRow([
    'section',
    'package_name',
    'total_sales_count',
    'new_purchase_count',
    'renewal_count',
    'gross_confirmed_revenue_lkr',
    'new_purchase_revenue_lkr',
    'renewal_revenue_lkr',
    'historical_discounts_lkr',
    'revenue_share_percent',
  ]);
  for (const pkg of report.bestSellingPackages) {
    pushRow([
      'best_selling_package',
      pkg.packageName,
      pkg.totalSalesCount,
      pkg.newPurchaseCount,
      pkg.renewalCount,
      pkg.grossRevenueLkr.toFixed(2),
      pkg.newPurchaseRevenueLkr.toFixed(2),
      pkg.renewalRevenueLkr.toFixed(2),
      pkg.totalDiscountLkr.toFixed(2),
      pkg.revenueSharePercent.toFixed(1),
    ]);
  }

  lines.push('');

  // Section 4: Anonymized Confirmed Transactions Ledger (ZERO PII)
  pushRow([
    'section',
    'record_type',
    'reference_id',
    'colombo_date',
    'timestamp_source',
    'package_name',
    'gross_amount_lkr',
    'discount_lkr',
  ]);
  for (const tx of filteredTransactionsForCsv) {
    pushRow([
      'confirmed_transaction',
      tx.recordType,
      tx.referenceId,
      tx.colomboDate,
      tx.timestampSource,
      tx.packageName,
      tx.amountLkr.toFixed(2),
      tx.discountLkr.toFixed(2),
    ]);
  }

  return `${lines.join('\r\n')}\r\n`;
}
