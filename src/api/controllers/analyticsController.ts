import { Response } from 'express';
import { AuthRequest } from '../../types/interfaces.js';
import {
  AnalyticsDatabaseError,
  AnalyticsValidationError,
  formatSalesAnalyticsCsv,
  generateSalesAnalyticsReport,
  type ComputeSalesAnalyticsOptions,
  type SalesAnalyticsInternalPayload,
  type SalesAnalyticsQueryInput,
} from '../services/analyticsService.js';

export interface SalesAnalyticsControllerDeps {
  generateReportFn?: (
    query: SalesAnalyticsQueryInput,
    options?: ComputeSalesAnalyticsOptions
  ) => Promise<SalesAnalyticsInternalPayload>;
}

const isProd = () => process.env.NODE_ENV === 'production';

function setNoStoreAnalyticsHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Analytics-Read-Only', 'true');
}

function buildSafeCsvFilename(rangeLabel: string, generatedAtIso: string): string {
  const safeRange = String(rangeLabel || 'sales')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const safeStamp = String(generatedAtIso || new Date().toISOString())
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
    .replace(/[^A-Za-z0-9TZ]/g, '');
  return `firevpns-sales-analytics-${safeRange || 'report'}-${safeStamp || 'export'}.csv`;
}

function extractQueryInput(req: AuthRequest): SalesAnalyticsQueryInput {
  const q = req.query || {};
  const singleString = (val: unknown): string | undefined => {
    if (val === undefined || val === null) return undefined;
    if (Array.isArray(val)) {
      throw new AnalyticsValidationError('Duplicate query parameters are not allowed.');
    }
    if (typeof val === 'object') {
      throw new AnalyticsValidationError('Invalid object query parameter.');
    }
    return String(val);
  };

  return {
    preset: singleString(q.preset),
    year: singleString(q.year),
    month: singleString(q.month),
    startDate: singleString(q.startDate),
    endDate: singleString(q.endDate),
  };
}

export function createSalesAnalyticsHandlers(deps?: SalesAnalyticsControllerDeps) {
  const generateReport = deps?.generateReportFn ?? generateSalesAnalyticsReport;

  const handleRequest = async (
    req: AuthRequest,
    res: Response,
    format: 'json' | 'csv'
  ): Promise<void> => {
    setNoStoreAnalyticsHeaders(res);

    try {
      const queryInput = extractQueryInput(req);
      const payload = await generateReport(queryInput);

      if (res.headersSent || res.writableEnded) {
        return;
      }

      if (format === 'csv') {
        const csvBody = formatSalesAnalyticsCsv(payload);
        const filename = buildSafeCsvFilename(
          payload.report.filters.rangeLabel,
          payload.report.meta.generatedAtIso
        );
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.status(200).send(csvBody);
        return;
      }

      res.status(200).json(payload.report);
    } catch (error: any) {
      if (res.headersSent || res.writableEnded) {
        return;
      }

      if (error instanceof AnalyticsValidationError || error?.statusCode === 400) {
        res.status(400).json({
          success: false,
          readOnly: true,
          errorCode: error?.code || 'invalid_analytics_query',
          error: error?.message || 'Invalid sales analytics filter parameters.',
        });
        return;
      }

      console.error('[AnalyticsController] Failed to compute sales analytics:', error?.message || error);

      const isDbErr = error instanceof AnalyticsDatabaseError || error?.statusCode === 503;
      const status = isDbErr ? 503 : 500;
      const publicMsg = isProd()
        ? 'Failed to load sales analytics data from the database. Please retry.'
        : error?.message || 'Failed to load sales analytics data.';

      res.status(status).json({
        success: false,
        readOnly: true,
        errorCode: error?.code || 'analytics_database_error',
        error: publicMsg,
      });
    }
  };

  return {
    getSalesAnalyticsHandler: (req: AuthRequest, res: Response) => handleRequest(req, res, 'json'),
    getSalesAnalyticsCsvHandler: (req: AuthRequest, res: Response) => handleRequest(req, res, 'csv'),
  };
}

const defaultHandlers = createSalesAnalyticsHandlers();

export const getSalesAnalyticsHandler = defaultHandlers.getSalesAnalyticsHandler;
export const getSalesAnalyticsCsvHandler = defaultHandlers.getSalesAnalyticsCsvHandler;
