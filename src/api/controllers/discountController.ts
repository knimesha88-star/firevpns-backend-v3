import { Request, Response } from 'express';
import { AuthRequest } from '../../types/interfaces.js';
import {
  getAllDiscounts,
  getActiveDiscounts,
  getAllAvailablePackages,
  createDiscount,
  updateDiscount,
  toggleDiscountStatus,
  deleteDiscount,
  computeDiscountStatus,
  calculateVerifiedOrderPrice,
  getLivePlanPricing,
  getLiveAppSettingsWithVersion,
  saveLivePlanPricing,
  invalidatePricingCache,
} from '../services/discountService.js';

function extractToken(req: Request): string | undefined {
  const authHeader = req?.headers?.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.split('Bearer ')[1].trim();
  }
  return undefined;
}

/**
 * GET /api/vpn/discounts/active
 * Public endpoint returning currently active discounts, available packages, and live package pricing for the Store UI.
 */
export const getPublicActiveDiscountsHandler = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const [activeDiscounts, packages, plans] = await Promise.all([
      getActiveDiscounts(),
      getAllAvailablePackages(undefined, true),
      getLivePlanPricing(true),
    ]);
    res.json({
      discounts: activeDiscounts,
      packages,
      plans,
      serverTime: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[DiscountController] Error fetching active discounts:', error?.message || error);
    res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Failed to fetch active discounts' : (error?.message || 'Failed to fetch active discounts')
    });
  }
};

/**
 * POST /api/vpn/validate-order-price
 * Server-side price, discount & special offer calculation and validation before order creation.
 */
export const validateOrderPriceHandler = async (req: Request, res: Response): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const {
      offerId,
      packageId,
      packageName,
      category,
      packageType,
      type,
      dataLimit,
      tierId,
      planId,
      monthlyQuotaGb,
      duration,
      durationMonths,
      submittedFinalPrice,
    } = req.body || {};

    if (offerId) {
      const { verifySpecialOfferCheckoutPrice } = await import('../services/specialOfferService.js');
      const offerVerified = await verifySpecialOfferCheckoutPrice({
        offerId: String(offerId),
        packageId,
        packageName,
        category,
        packageType,
        type,
        dataLimit,
        tierId,
        planId,
        monthlyQuotaGb,
        duration,
        durationMonths,
      });

      const verifiedPayload = {
        packageId: offerVerified.packageId,
        packageName: offerVerified.packageName,
        tierId: offerVerified.tierId,
        tierKey: offerVerified.tierKey,
        packageType: offerVerified.packageType,
        dataLimit: offerVerified.dataLimit,
        quotaMode: offerVerified.quotaMode,
        monthlyQuotaGb: offerVerified.monthlyQuotaGb,
        totalQuotaGb: offerVerified.totalQuotaGb,
        totalQuotaBytes: offerVerified.totalQuotaBytes,
        originalPrice: offerVerified.originalPrice,
        discountAmount: offerVerified.discountAmount,
        discountPercentage: offerVerified.discountPercentage,
        finalPrice: offerVerified.finalPrice,
        appliedDiscount: null,
        appliedOffer: offerVerified.offer,
        durationMonths: offerVerified.durationMonths,
        durationLabel: offerVerified.durationLabel,
        plans: offerVerified.plans,
      };

      if (submittedFinalPrice !== undefined && submittedFinalPrice !== null) {
        const clientPrice = Math.round(Number(submittedFinalPrice));
        if (!Number.isFinite(clientPrice) || clientPrice <= 0 || clientPrice !== offerVerified.finalPrice) {
          res.status(400).json({
            valid: false,
            priceChanged: true,
            error: `The promotional price for "${offerVerified.offer.name}" is LKR ${offerVerified.finalPrice}. Please review the updated total and confirm your order again.`,
            submittedFinalPrice: clientPrice,
            verified: verifiedPayload,
          });
          return;
        }
      }

      res.json({
        valid: true,
        priceChanged: false,
        verified: verifiedPayload,
      });
      return;
    }

    const verified = await calculateVerifiedOrderPrice({
      packageId,
      packageName,
      category,
      packageType,
      type,
      dataLimit,
      tierId,
      planId,
      monthlyQuotaGb,
      duration,
      durationMonths,
    });

    if (submittedFinalPrice !== undefined && submittedFinalPrice !== null) {
      const clientPrice = Math.round(Number(submittedFinalPrice));
      if (!Number.isFinite(clientPrice) || clientPrice <= 0 || clientPrice !== verified.finalPrice) {
        res.status(400).json({
          valid: false,
          priceChanged: true,
          error: `The price for this package has been updated to LKR ${verified.finalPrice}. Please review the updated total and confirm your order again.`,
          submittedFinalPrice: clientPrice,
          verified,
        });
        return;
      }
    }

    res.json({
      valid: true,
      priceChanged: false,
      verified,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error validating order price:', error?.message || error);
    const msg = String(error?.message || '').toLowerCase();
    const errCode = String(error?.code || '');
    const isClientErr =
      error?.statusCode === 400 ||
      errCode === 'INVALID_QUOTA_METADATA' ||
      errCode === 'CONFLICTING_QUOTA_METADATA' ||
      errCode === 'CONFLICTING_PACKAGE_CATEGORY_METADATA' ||
      errCode === 'AMBIGUOUS_QUOTA_METADATA' ||
      errCode === 'INVALID_ORDER_DURATION' ||
      errCode === 'CONFLICTING_DURATION_METADATA' ||
      msg.includes('inactive or unavailable') ||
      msg.includes('special offer') ||
      msg.includes('not eligible') ||
      msg.includes('invalid duration') ||
      msg.includes('expired') ||
      msg.includes('disabled') ||
      msg.includes('unsupported') ||
      msg.includes('invalid') ||
      msg.includes('conflicting') ||
      msg.includes('quota') ||
      msg.includes('allowance');
    res.status(isClientErr ? 400 : 500).json({
      valid: false,
      priceChanged: false,
      ...(errCode ? { code: errCode } : {}),
      error: isClientErr
        ? (error?.message || 'Invalid order pricing request')
        : (process.env.NODE_ENV === 'production' ? 'Failed to validate order price' : (error?.message || 'Failed to validate order price')),
    });
  }
};

/**
 * GET /api/admin/discounts
 * Admin endpoint returning all discounts with computed status, available packages, and live plan pricing.
 */
export const getAdminDiscountsHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const token = extractToken(req);
    const [discounts, packages, appSettings] = await Promise.all([
      getAllDiscounts(token),
      getAllAvailablePackages(token, true),
      getLiveAppSettingsWithVersion(token),
    ]);

    const nowMs = Date.now();
    const enriched = discounts.map((d) => ({
      ...d,
      status: computeDiscountStatus(d, nowMs),
    }));

    res.json({
      discounts: enriched,
      packages,
      plans: appSettings.plans,
      settingsUpdatedAt: appSettings.updatedAt,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error fetching admin discounts:', error?.message || error);
    res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Failed to fetch discounts' : (error?.message || 'Failed to fetch discounts')
    });
  }
};

/**
 * POST /api/admin/pricing
 * Admin endpoint to save package prices and finite GB allowances in Supabase `settings` (id = 'app') and invalidate pricing cache.
 */
export const saveAdminPricingHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const token = extractToken(req);
    const {
      sim50,
      sim100,
      sim200,
      simUnlimited,
      routerUnlimited,
      sim50Gb,
      sim100Gb,
      sim200Gb,
      simStartingPrice,
      packagePrices,
      packageQuotas,
      clearPackagePriceKeys,
      clearPackageQuotaKeys,
      expectedUpdatedAt,
      plans,
    } = req.body || {};

    const updatedPlans = await saveLivePlanPricing(
      {
        sim50: sim50 ?? plans?.sim50,
        sim100: sim100 ?? plans?.sim100,
        sim200: sim200 ?? plans?.sim200,
        simUnlimited: simUnlimited ?? plans?.simUnlimited,
        routerUnlimited: routerUnlimited ?? plans?.routerUnlimited,
        sim50Gb: sim50Gb ?? plans?.sim50Gb,
        sim100Gb: sim100Gb ?? plans?.sim100Gb,
        sim200Gb: sim200Gb ?? plans?.sim200Gb,
        simStartingPrice: simStartingPrice ?? plans?.simStartingPrice,
        packagePrices: packagePrices ?? plans?.packagePrices,
        packageQuotas: packageQuotas ?? plans?.packageQuotas,
        clearPackagePriceKeys: Array.isArray(clearPackagePriceKeys) ? clearPackagePriceKeys : undefined,
        clearPackageQuotaKeys: Array.isArray(clearPackageQuotaKeys) ? clearPackageQuotaKeys : undefined,
        expectedUpdatedAt: expectedUpdatedAt ?? plans?.expectedUpdatedAt,
      },
      token
    );

    const packages = await getAllAvailablePackages(token, true);

    res.json({
      success: true,
      plans: updatedPlans,
      packages,
      settingsUpdatedAt: updatedPlans.settingsUpdatedAt ?? null,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error saving admin pricing:', error?.message || error);
    const statusCode = error?.statusCode === 409 ? 409 : error?.statusCode === 500 ? 500 : 400;
    res.status(statusCode).json({
      error: error?.message || 'Failed to save package prices',
      ...(error?.code ? { code: error.code } : {}),
    });
  }
};

/**
 * GET /api/admin/app-settings
 * Admin endpoint returning the full `settings(id = 'app')` payload along with normalized plans and updated_at concurrency token.
 */
export const getAdminAppSettingsHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const token = extractToken(req);
    const appSettings = await getLiveAppSettingsWithVersion(token);
    res.json({
      success: true,
      data: appSettings.appData,
      plans: appSettings.plans,
      settingsUpdatedAt: appSettings.updatedAt,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error fetching admin app settings:', error?.message || error);
    const statusCode = error?.statusCode === 400 ? 400 : 500;
    res.status(statusCode).json({
      error: error?.message || 'Failed to load application settings',
      ...(error?.code ? { code: error.code } : {}),
    });
  }
};

/**
 * POST /api/admin/app-settings
 * Atomically updates bank/contact/social/currency and/or pricing & finite quotas under optimistic concurrency (`expectedUpdatedAt`)
 * while preserving unrelated fields and per-package overrides.
 */
export const saveAdminAppSettingsHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const token = extractToken(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const bodyData = body.data && typeof body.data === 'object' ? body.data : {};
    const rawPlans = body.plans && typeof body.plans === 'object' ? body.plans : bodyData.plans;

    const appDataPatch: Record<string, any> = {};
    for (const key of ['bank', 'contact', 'social', 'currency']) {
      if (body[key] !== undefined) {
        appDataPatch[key] = body[key];
      } else if (bodyData[key] !== undefined) {
        appDataPatch[key] = bodyData[key];
      }
    }

    const updatedPlans = await saveLivePlanPricing(
      {
        sim50: body.sim50 ?? rawPlans?.sim50,
        sim100: body.sim100 ?? rawPlans?.sim100,
        sim200: body.sim200 ?? rawPlans?.sim200,
        simUnlimited: body.simUnlimited ?? rawPlans?.simUnlimited,
        routerUnlimited: body.routerUnlimited ?? rawPlans?.routerUnlimited,
        sim50Gb: body.sim50Gb ?? rawPlans?.sim50Gb,
        sim100Gb: body.sim100Gb ?? rawPlans?.sim100Gb,
        sim200Gb: body.sim200Gb ?? rawPlans?.sim200Gb,
        simStartingPrice: body.simStartingPrice ?? rawPlans?.simStartingPrice,
        packagePrices: body.packagePrices ?? bodyData.packagePrices ?? rawPlans?.packagePrices,
        packageQuotas: body.packageQuotas ?? bodyData.packageQuotas ?? rawPlans?.packageQuotas,
        clearPackagePriceKeys: Array.isArray(body.clearPackagePriceKeys)
          ? body.clearPackagePriceKeys
          : undefined,
        clearPackageQuotaKeys: Array.isArray(body.clearPackageQuotaKeys)
          ? body.clearPackageQuotaKeys
          : undefined,
        expectedUpdatedAt: body.expectedUpdatedAt ?? bodyData.expectedUpdatedAt,
        appDataPatch,
      },
      token
    );

    const [packages, reloaded] = await Promise.all([
      getAllAvailablePackages(token, true),
      getLiveAppSettingsWithVersion(token),
    ]);

    res.json({
      success: true,
      data: reloaded.appData,
      plans: updatedPlans,
      packages,
      settingsUpdatedAt: reloaded.updatedAt ?? updatedPlans.settingsUpdatedAt ?? null,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error saving admin app settings:', error?.message || error);
    const statusCode = error?.statusCode === 409 ? 409 : error?.statusCode === 500 ? 500 : 400;
    res.status(statusCode).json({
      error: error?.message || 'Failed to save application settings',
      ...(error?.code ? { code: error.code } : {}),
    });
  }
};

/**
 * POST /api/admin/pricing/invalidate
 * Admin endpoint to immediately invalidate backend cached pricing after settings update.
 */
export const invalidateAdminPricingHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const token = extractToken(req);
    invalidatePricingCache();
    const [plans, packages] = await Promise.all([
      getLivePlanPricing(true, token),
      getAllAvailablePackages(token, true),
    ]);
    res.json({
      success: true,
      plans,
      packages,
    });
  } catch (error: any) {
    console.error('[DiscountController] Error refreshing pricing cache:', error?.message || error);
    res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Failed to refresh pricing cache' : (error?.message || 'Failed to refresh pricing cache')
    });
  }
};

/**
 * POST /api/admin/discounts
 */
export const createAdminDiscountHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const token = extractToken(req);
    const created = await createDiscount(
      {
        name: req.body?.name,
        description: req.body?.description,
        discount_type: req.body?.discount_type,
        discount_amount: Number(req.body?.discount_amount),
        discount_percentage:
          req.body?.discount_percentage !== undefined ? Number(req.body?.discount_percentage) : null,
        package_ids: Array.isArray(req.body?.package_ids) ? req.body.package_ids : [],
        start_date: req.body?.start_date || null,
        end_date: req.body?.end_date || null,
        is_active: req.body?.is_active ?? true,
        banner_text: req.body?.banner_text || null,
        badge_text: req.body?.badge_text || null,
      },
      token
    );

    res.status(201).json({
      success: true,
      discount: {
        ...created,
        status: computeDiscountStatus(created),
      },
    });
  } catch (error: any) {
    console.error('[DiscountController] Error creating discount:', error?.message || error);
    res.status(400).json({ error: error?.message || 'Failed to create discount' });
  }
};

/**
 * PUT /api/admin/discounts/:id
 */
export const updateAdminDiscountHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ error: 'Discount ID is required' });
      return;
    }

    const token = extractToken(req);
    const updated = await updateDiscount(
      id,
      {
        name: req.body?.name,
        description: req.body?.description,
        discount_type: req.body?.discount_type,
        discount_amount: Number(req.body?.discount_amount),
        discount_percentage:
          req.body?.discount_percentage !== undefined ? Number(req.body?.discount_percentage) : null,
        package_ids: Array.isArray(req.body?.package_ids) ? req.body.package_ids : [],
        start_date: req.body?.start_date || null,
        end_date: req.body?.end_date || null,
        is_active: req.body?.is_active ?? true,
        banner_text: req.body?.banner_text || null,
        badge_text: req.body?.badge_text || null,
      },
      token
    );

    res.json({
      success: true,
      discount: {
        ...updated,
        status: computeDiscountStatus(updated),
      },
    });
  } catch (error: any) {
    console.error('[DiscountController] Error updating discount:', error?.message || error);
    res.status(400).json({ error: error?.message || 'Failed to update discount' });
  }
};

/**
 * PATCH / PUT / POST /api/admin/discounts/:id/status
 */
export const toggleAdminDiscountHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ error: 'Discount ID is required' });
      return;
    }

    const token = extractToken(req);
    const isActive = Boolean(req.body?.is_active);
    const updated = await toggleDiscountStatus(id, isActive, token);

    res.json({
      success: true,
      discount: {
        ...updated,
        status: computeDiscountStatus(updated),
      },
    });
  } catch (error: any) {
    console.error('[DiscountController] Error toggling discount status:', error?.message || error);
    res.status(400).json({ error: error?.message || 'Failed to update discount status' });
  }
};

/**
 * DELETE /api/admin/discounts/:id
 */
export const deleteAdminDiscountHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ error: 'Discount ID is required' });
      return;
    }

    const token = extractToken(req);
    await deleteDiscount(id, token);

    res.json({
      success: true,
      message: 'Discount deleted successfully',
    });
  } catch (error: any) {
    console.error('[DiscountController] Error deleting discount:', error?.message || error);
    res.status(400).json({ error: error?.message || 'Failed to delete discount' });
  }
};
