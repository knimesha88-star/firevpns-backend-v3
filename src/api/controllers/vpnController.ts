import { Response } from 'express';
import { AuthRequest } from '../../types/interfaces.js';
import * as vpnService from '../services/vpnService.js';
import * as xuiService from '../services/xuiService.js';
import { supabase, supabaseAdmin } from '../../lib/supabase.js';
import { isUserAdminInDb } from '../middleware/authMiddleware.js';
import { sendTrialRequestNotification } from '../services/telegramService.js';
import { createCustomerNotification } from '../services/notificationService.js';
import { sendTrialApprovedEmail } from '../services/emailService.js';
import {
  signOrderVerificationMetadata,
  verifyAuthoritativeTrialOrder,
  hasUntrustedOrExplicitTrialIndicators,
} from '../services/orderIntegrityService.js';

let testXuiOverrides: Partial<typeof xuiService> | null = null;
export const __setVpnControllerXuiOverridesForTests = (
  overrides: Partial<typeof xuiService> | null
): void => {
  testXuiOverrides = overrides;
};

export const getMyConfigs = async (req: AuthRequest, res: Response): Promise<void> => {
  const reqStart = Date.now();
  console.log(`[API Performance] [GET /api/vpn/my-configs] Request started for UID: ${req.user?.uid || 'none'}`);
  try {
    const uid = req.user?.uid;
    const email = req.user?.email;
    const authHeader = req.headers.authorization || (req.headers as any)?.Authorization;
    const token = authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

    if (!uid) {
      const totalTime = Date.now() - reqStart;
      console.log(`[API Performance] [GET /api/vpn/my-configs] Request finished (401) | Total Execution: ${totalTime}ms | Database Time: 0ms | 3X-UI Time: 0ms`);
      res.status(401).json({ success: false, error: 'Unauthorized: No UID found' });
      return;
    }

    const { configs, deletedUuids, deletedOrderIds, dbTime } = await vpnService.getMyConfigs(uid, email, token);
    const totalTime = Date.now() - reqStart;
    console.log(`[API Performance] [GET /api/vpn/my-configs] Request finished | Total Execution: ${totalTime}ms | Database Time: ${dbTime}ms | 3X-UI Time: 0ms`);
    res.json({ success: true, configs, deletedUuids, deletedOrderIds });
  } catch (error: any) {
    const totalTime = Date.now() - reqStart;
    console.error(`[API Performance] [GET /api/vpn/my-configs] Request failed after ${totalTime}ms:`, error);
    res.status(500).json({ success: false, error: error.message || 'Internal Server Error' });
  }
};

export const getClaimedTrials = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const email = req.user?.email;

    if (!uid && !email) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const db = supabaseAdmin || supabase;
    const selectCols = 'id, order_id, customer_id, email, package_name, payment_method, status, payment_status, provisioning_status';
    const cleanEmail = email ? email.trim().toLowerCase() : '';

    const [byUidRes, byEmailRes] = await Promise.all([
      uid
        ? db.from('orders').select(selectCols).eq('customer_id', uid)
        : Promise.resolve({ data: [] as any[] }),
      cleanEmail
        ? db.from('orders').select(selectCols).ilike('email', cleanEmail)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const seenIds = new Set<string>();
    const allOrders: any[] = [...(byUidRes.data || []), ...(byEmailRes.data || [])].filter((row) => {
      const key = String(row?.id || row?.order_id || '');
      if (!key || seenIds.has(key)) return false;
      seenIds.add(key);
      return true;
    });

    const claimedPackages: string[] = [];
    const claimedTemplates: string[] = [];
    const pendingPackages: string[] = [];
    const pendingTemplates: string[] = [];
    const approvedPackages: string[] = [];
    const approvedTemplates: string[] = [];

    allOrders.forEach((data) => {
      const docUid = String(data.customer_id || data.customerUid || data.customerId || '').trim();
      const docEmail = String(data.email || data.customerEmail || '').toLowerCase().trim();
      const matchesUser = (uid && docUid === uid) || (email && docEmail === email.toLowerCase().trim());

      if (matchesUser) {
        let pmJson: any = {};
        try {
          pmJson = typeof data.payment_method === 'string' ? JSON.parse(data.payment_method) : (data.payment_method || {});
        } catch (e) {}

        const isTrial = !!(
          pmJson.is_trial || 
          pmJson.isTrial || 
          pmJson.paymentMethod === 'Free Trial' || 
          String(data.order_id || data.id || '').startsWith('TRIAL-')
        );

        if (isTrial) {
          const pkgName = String(data.package_name || pmJson.packageName || pmJson.package_name || pmJson.plan || '').trim().toLowerCase();
          const tplId = String(data.template_id || pmJson.template_id || pmJson.templateId || '').trim().toLowerCase();
          const status = String(data.status || '').toLowerCase();
          const provStatus = String(data.provisioning_status || '').toLowerCase();
          const payStatus = String(data.payment_status || '').toLowerCase();

          if (status === 'cancelled' || status === 'canceled' || status === 'rejected') {
            return;
          }

          const isPending =
            status === 'pending' ||
            status === 'provisioning' ||
            provStatus === 'uncertain' ||
            payStatus === 'pending trial approval' ||
            payStatus === 'pending verification' ||
            payStatus === 'pending';

          if (pkgName) claimedPackages.push(pkgName);
          if (tplId) claimedTemplates.push(tplId);

          if (isPending) {
            if (pkgName) pendingPackages.push(pkgName);
            if (tplId) pendingTemplates.push(tplId);
          } else if (status === 'completed' || status === 'active') {
            if (pkgName) approvedPackages.push(pkgName);
            if (tplId) approvedTemplates.push(tplId);
          }
        }
      }
    });

    res.json({
      success: true,
      claimedPackages,
      claimedTemplates,
      pendingPackages,
      pendingTemplates,
      approvedPackages,
      approvedTemplates
    });
  } catch (error: any) {
    console.error('[vpnController] Error fetching claimed trials:', error);
    res.status(500).json({ success: false, error: error.message || 'Internal Server Error' });
  }
};

export const claimTrial = async (req: AuthRequest, res: Response): Promise<void> => {
  const reqPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {};
  if ('turnstileToken' in reqPayload) reqPayload.turnstileToken = '[REDACTED]';
  if ('captchaToken' in reqPayload) reqPayload.captchaToken = '[REDACTED]';
  if ('cf-turnstile-response' in reqPayload) reqPayload['cf-turnstile-response'] = '[REDACTED]';
  const file = 'backend/src/api/controllers/vpnController.ts';
  let line = 102;
  console.log('[vpnController] Incoming claimTrial request payload:', JSON.stringify(reqPayload, null, 2));

  try {
    line = 106;
    const uid = req.user?.uid;
    const email = req.user?.email;

    if (!uid || !email) {
      const errText = 'Please log in with a verified email to request your free trial.';
      console.warn(`[vpnController] ${errText}`);
      res.status(401).json({
        success: false,
        error: errText,
      });
      return;
    }

    line = 112;
    const { packageName, templateId, configurationName, customerName } = req.body;
    if (!packageName && !templateId) {
      const errText = 'Package Name or Template ID is required.';
      console.warn(`[vpnController] ${errText}`);
      res.status(400).json({
        success: false,
        error: errText,
      });
      return;
    }

    line = 172;
    // 2. Fetch templates to match the selected package
    console.log('[vpnController] Fetching provision templates');
    const { data: tpls, error: fetchTemplatesErr } = await supabase.from('provision_templates').select('*');
    if (fetchTemplatesErr) {
      console.error('[vpnController] Database error while fetching templates:', fetchTemplatesErr);
      res.status(500).json({
        success: false,
        error: 'Unable to load available trial packages right now. Please try again shortly.',
      });
      return;
    }

    line = 175;
    const templates: any[] = tpls || [];
    const matchedTemplate = templates.find((t: any) => {
      const tId = String(t.id || '').trim().toLowerCase();
      const tName = String(t.package_name || t.name || '').trim().toLowerCase();
      const reqPName = String(packageName || '').trim().toLowerCase();
      const reqTId = String(templateId || '').trim().toLowerCase();

      return (
        (reqTId && tId === reqTId) ||
        (reqPName && tName === reqPName) ||
        (reqPName && tName.replace(/_/g, ' ') === reqPName.replace(/_/g, ' ')) ||
        (reqPName && tId === reqPName)
      );
    });

    if (!matchedTemplate) {
      const errText = 'No matching VPN template found for this package.';
      console.warn(`[vpnController] ${errText} at ${file}:${line}`);
      res.status(400).json({
        success: false,
        error: errText,
        file,
        line
      });
      return;
    }

    line = 195;
    // 2.5. Before requesting a new trial, check any existing expired provisioning orders for this user and verify via 3X-UI,
    // clean up any forged unsigned pending/provisioning trial rows, and reuse any genuine in-flight server-signed trial for the same package on retry.
    const trimmedConfigName = (configurationName || `Trial-${matchedTemplate.package_name}`).trim();
    const finalCustomerName = (customerName || (email ? email.split('@')[0] : 'Customer')).trim();
    const targetPkgLower = String(matchedTemplate.package_name || matchedTemplate.name || '').trim().toLowerCase();
    const targetTplLower = String(matchedTemplate.id || '').trim().toLowerCase();

    let reusableAuthorizedTrialOrder: any = null;
    let reconciledCompletedOrder: { orderId: string; vlessUrl?: string | null; expiryDate?: string | null } | null = null;
    let unresolvedUncertainTrial: {
      orderId: string;
      orderDocId?: string;
      clientUuid?: string | null;
      statusCode: number;
      code: string;
      error: string;
      xuiUncertain: boolean;
      markLockUncertain: boolean;
    } | null = null;

    const uncertainGrantOrderIds = new Set<string>();
    try {
      const dbRead = supabaseAdmin || supabase;
      const { data: uncertainGrants } = await dbRead
        .from('vpn_entitlement_grants')
        .select('id, order_id, source_id, client_uuid, status')
        .eq('user_id', uid)
        .eq('grant_type', 'new_order')
        .eq('status', 'uncertain');
      if (Array.isArray(uncertainGrants)) {
        for (const ug of uncertainGrants) {
          if (ug?.order_id) uncertainGrantOrderIds.add(String(ug.order_id));
          if (ug?.source_id) uncertainGrantOrderIds.add(String(ug.source_id));
        }
      }
    } catch {
      // Non-fatal if table unavailable in lightweight test mocks
    }

    const reconcileTrialFn =
      testXuiOverrides?.reconcileTrialOrderProvisioning || xuiService.reconcileTrialOrderProvisioning;

    try {
      const { data: existingUserOrders } = await supabase
        .from('orders')
        .select('*')
        .eq('customer_id', uid);

      if (existingUserOrders && existingUserOrders.length > 0) {
        const now = Date.now();
        for (const existingRow of existingUserOrders) {
          if (existingRow.trial_quota_reset === true) continue;

          let pm: any = {};
          try {
            pm =
              typeof existingRow.payment_method === 'string'
                ? JSON.parse(existingRow.payment_method)
                : existingRow.payment_method || {};
          } catch {}

          const isTrialRow = hasUntrustedOrExplicitTrialIndicators({
            order: existingRow,
            extra: pm,
          });
          if (!isTrialRow) continue;

          const rowStatus = String(existingRow.status || '').trim().toLowerCase();
          const rowProvStatus = String(existingRow.provisioning_status || '').trim().toLowerCase();
          const hasUncertainGrant =
            uncertainGrantOrderIds.has(String(existingRow.id || '')) ||
            uncertainGrantOrderIds.has(String(existingRow.order_id || ''));
          const isExplicitlyUncertain = rowProvStatus === 'uncertain' || hasUncertainGrant;

          if ((rowStatus === 'cancelled' || rowStatus === 'canceled' || rowStatus === 'rejected') && !isExplicitlyUncertain) {
            continue;
          }

          const rowPkgLower = String(
            existingRow.package_name || pm.package_name || pm.packageName || pm.plan || ''
          )
            .trim()
            .toLowerCase();
          const rowTplLower = String(
            existingRow.template_id || pm.template_id || pm.templateId || ''
          )
            .trim()
            .toLowerCase();
          const matchesRequestedPackage =
            (targetPkgLower && rowPkgLower === targetPkgLower) ||
            (targetTplLower && rowTplLower === targetTplLower);

          if (rowStatus === 'completed' || rowStatus === 'active') {
            if (matchesRequestedPackage) {
              res.status(400).json({
                success: false,
                error: 'You have already claimed a free trial for this package.',
              });
              return;
            }
            continue;
          }

          if (rowStatus === 'pending' || rowStatus === 'provisioning' || isExplicitlyUncertain) {
            // Verify whether this in-flight trial row carries a genuine server-generated trial signature
            let isGenuineSignedTrial = false;
            try {
              verifyAuthoritativeTrialOrder({
                entityType: 'order',
                order: existingRow,
                extra: pm,
              });
              isGenuineSignedTrial = true;
            } catch {
              isGenuineSignedTrial = false;
            }

            if (!isGenuineSignedTrial && !isExplicitlyUncertain && !existingRow.client_uuid) {
              // Forged or unsigned direct-inserted trial row without UUID/uncertain grant: cancel immediately so it cannot consume eligibility or be provisioned
              await supabase
                .from('orders')
                .update({
                  status: 'cancelled',
                  payment_status: 'Failed',
                  reject_reason: 'Unverified trial order',
                })
                .eq('id', existingRow.id);
              continue;
            }

            const startedAt = pm.provisioning_started_at
              ? new Date(pm.provisioning_started_at).getTime()
              : new Date(existingRow.created_at).getTime();
            const isStaleProvisioning =
              rowStatus === 'provisioning' &&
              Number.isFinite(startedAt) &&
              now - startedAt > 30 * 60 * 1000;

            const shouldReconcileRow =
              isExplicitlyUncertain ||
              Boolean(existingRow.client_uuid) ||
              (rowStatus === 'provisioning' && (isStaleProvisioning || !matchesRequestedPackage));

            if (shouldReconcileRow) {
              let reconRes: any = null;
              try {
                reconRes = await reconcileTrialFn(String(existingRow.order_id || existingRow.id));
              } catch (reconErr: any) {
                reconRes = {
                  outcome: 'uncertain',
                  orderId: String(existingRow.order_id || existingRow.id),
                  orderDocId: String(existingRow.id || ''),
                  clientUuid: existingRow.client_uuid || null,
                  statusCode: Number(reconErr?.statusCode) === 503 ? 503 : 409,
                  code: reconErr?.code || 'RECONCILIATION_REQUIRED',
                  error: reconErr?.message || 'Unable to verify existing trial reservation against 3X-UI.',
                  xuiUncertain: true,
                  markLockUncertain: true,
                };
              }

              if (reconRes?.outcome === 'reconciled_completed') {
                existingRow.status = 'completed';
                existingRow.vless_url = reconRes.vlessUrl || existingRow.vless_url;
                if (matchesRequestedPackage && !reconciledCompletedOrder) {
                  reconciledCompletedOrder = {
                    orderId: String(existingRow.order_id || existingRow.id),
                    vlessUrl: reconRes.vlessUrl || existingRow.vless_url || null,
                    expiryDate: reconRes.expiryDate || existingRow.expiry_date || null,
                  };
                }
                continue;
              }

              if (reconRes?.outcome === 'confirmed_absent') {
                existingRow.status = 'cancelled';
                continue;
              }

              // Outcome is uncertain (panel unreachable, incomplete response, lock in safety grace/active, or ambiguous state):
              // Preserve the trial reservation & block additional trial claims while unresolved!
              if (!unresolvedUncertainTrial || matchesRequestedPackage) {
                unresolvedUncertainTrial = {
                  orderId: String(existingRow.order_id || existingRow.id),
                  orderDocId: String(existingRow.id || ''),
                  clientUuid: reconRes?.clientUuid || existingRow.client_uuid || null,
                  statusCode: Number(reconRes?.statusCode) === 503 ? 503 : 409,
                  code: String(reconRes?.code || 'RECONCILIATION_REQUIRED'),
                  error: String(
                    reconRes?.error ||
                      'A previous free trial activation is awaiting 3X-UI reconciliation. Your reservation has been preserved; please retry shortly.'
                  ),
                  xuiUncertain: reconRes?.xuiUncertain !== false,
                  markLockUncertain: reconRes?.markLockUncertain !== false,
                };
              }
              continue;
            }

            if (matchesRequestedPackage && !reusableAuthorizedTrialOrder) {
              reusableAuthorizedTrialOrder = { row: existingRow, pm };
            }
          }
        }
      }
    } catch (recoveryErr) {
      console.warn('[vpnController] Stale provisioning recovery check warning:', recoveryErr);
    }

    if (reconciledCompletedOrder) {
      const finalReconciledVless = reconciledCompletedOrder.vlessUrl || '';
      try {
        await createCustomerNotification({
          userId: uid,
          userEmail: email,
          title: 'Free Trial Activated!',
          message: 'Your free trial is now active. You can now connect to your VPN. Enjoy your 1 GB allowance for 1 day.',
          type: 'trial_approved',
          orderId: reconciledCompletedOrder.orderId,
          vpnName: matchedTemplate.package_name,
        });
      } catch {}

      sendTrialApprovedEmail({
        userEmail: email,
        customerName: finalCustomerName,
        trialId: reconciledCompletedOrder.orderId,
        orderId: reconciledCompletedOrder.orderId,
        packageName: matchedTemplate.package_name,
        vlessUrl: finalReconciledVless,
        expiryDate: reconciledCompletedOrder.expiryDate || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        userId: uid,
      }).catch(() => {});

      try {
        await sendTrialRequestNotification({
          customerName: finalCustomerName,
          email,
          packageName: matchedTemplate.package_name,
          templateName: matchedTemplate.package_name || matchedTemplate.name,
          trialLimits: '1 GB / 1 Day (24 Hours) [Auto-Activated]',
          requestTime: new Date().toLocaleString('en-US', { timeZone: 'Asia/Colombo' }),
          requestId: reconciledCompletedOrder.orderId,
        });
      } catch {}

      const { data: userCompletedOrdersRecon } = await supabase
        .from('orders')
        .select('id, order_id, payment_method, status, trial_quota_reset')
        .eq('customer_id', uid)
        .in('status', ['completed', 'active']);
      const successfulCountRecon = (userCompletedOrdersRecon || []).filter(
        (row: any) =>
          row?.trial_quota_reset !== true &&
          hasUntrustedOrExplicitTrialIndicators({ order: row })
      ).length;
      const remainingTrialsRecon = Math.max(0, 2 - Math.max(1, successfulCountRecon));

      res.json({
        success: true,
        reconciled: true,
        orderId: reconciledCompletedOrder.orderId,
        status: 'completed',
        vlessUrl: finalReconciledVless,
        remainingTrials: remainingTrialsRecon,
        message: `Free Trial Activated Successfully! You have ${remainingTrialsRecon} of 2 trials remaining.`,
      });
      return;
    }

    if (unresolvedUncertainTrial) {
      res.status(unresolvedUncertainTrial.statusCode).json({
        success: false,
        orderId: unresolvedUncertainTrial.orderId,
        status: 'provisioning',
        provisioningStatus: 'uncertain',
        clientUuid: unresolvedUncertainTrial.clientUuid || null,
        code: unresolvedUncertainTrial.code,
        xuiUncertain: unresolvedUncertainTrial.xuiUncertain,
        markLockUncertain: unresolvedUncertainTrial.markLockUncertain,
        beforeExternalWrite: false,
        error: unresolvedUncertainTrial.error,
      });
      return;
    }

    if (uncertainGrantOrderIds.size > 0) {
      res.status(409).json({
        success: false,
        status: 'provisioning',
        provisioningStatus: 'uncertain',
        code: 'RECONCILIATION_REQUIRED',
        xuiUncertain: true,
        markLockUncertain: true,
        beforeExternalWrite: false,
        error: 'An unresolved free trial reservation exists on your account and cannot be superseded while reconciliation is pending.',
      });
      return;
    }

    let orderId = '';

    if (reusableAuthorizedTrialOrder) {
      // Retry of an existing server-signed trial order for the same package:
      // Reuse the authorized trial order without calling claim_free_trial again so retries never consume an extra trial slot!
      orderId = String(reusableAuthorizedTrialOrder.row.order_id);
      const existingRow = reusableAuthorizedTrialOrder.row;
      const existingPm = {
        ...reusableAuthorizedTrialOrder.pm,
        provisioning_started_at:
          reusableAuthorizedTrialOrder.pm.provisioning_started_at || new Date().toISOString(),
      };
      const reSignedPm = signOrderVerificationMetadata({
        entityType: 'order',
        order: {
          id: existingRow.id,
          order_doc_id: existingRow.id,
          order_id: orderId,
          customer_id: uid,
          email,
          package_name: existingRow.package_name || matchedTemplate.package_name,
          amount: 0,
        },
        extra: existingPm,
      });

      if (String(existingRow.status || '').toLowerCase() === 'pending') {
        await supabase
          .from('orders')
          .update({
            status: 'provisioning',
            payment_method: JSON.stringify(reSignedPm),
          })
          .eq('order_id', orderId)
          .eq('customer_id', uid);
      }
    } else {
      // 3. Atomically check 2-trial limit and insert trial order via Supabase RPC function
      orderId = `TRIAL-${Math.floor(100000 + Math.random() * 900000)}`;

      const initialTrialMeta = {
        paymentMethod: 'Free Trial',
        is_trial: true,
        isTrial: true,
        trial: true,
        duration: '1 Day',
        packageType: '1GB',
        traffic: '1GB',
        configurationName: trimmedConfigName,
        customerName: finalCustomerName,
        plan: matchedTemplate.package_name,
        packageName: matchedTemplate.package_name,
        package_name: matchedTemplate.package_name,
        templateId: matchedTemplate.id,
        template_id: matchedTemplate.id,
        price: 0,
        original_price: 0,
        discount_amount: 0,
        final_price: 0,
        requestedAt: new Date().toISOString(),
      };

      console.log('[vpnController] Calling atomic claim_free_trial RPC function for order:', orderId);
      const { data: rpcData, error: rpcErr } = await supabase.rpc('claim_free_trial', {
        p_customer_id: uid,
        p_order_id: orderId,
        p_email: email,
        p_package_name: matchedTemplate.package_name,
        p_payment_method: initialTrialMeta,
      });

      if (rpcErr || !rpcData || !rpcData.success) {
        const errText =
          rpcData?.error ||
          rpcErr?.message ||
          'You have used all 2 free trials available for your account.';
        console.warn(`[vpnController] Atomic trial claim rejected at ${file}:${line}:`, errText);
        res.status(400).json({
          success: false,
          error: errText,
          file,
          line,
        });
        return;
      }

      // 3.5. Bind cryptographic server-generated trial authorization signature to the inserted order row and transition status from 'pending' to 'provisioning'
      console.log(`[vpnController] Fetching newly created trial order ${orderId} for customer ${uid}`);
      const { data: currentOrder, error: fetchErr } = await supabase
        .from('orders')
        .select('id, order_id, email, package_name, amount, payment_method, status, customer_id')
        .eq('order_id', orderId)
        .maybeSingle();

      console.log(`[vpnController] Current order lookup result for ${orderId}:`, { currentOrder, fetchErr });

      if (fetchErr || !currentOrder) {
        console.error(`[vpnController] Failed to fetch trial order ${orderId} (Customer: ${uid}) | DB Error:`, fetchErr);
        try {
          await supabase
            .from('orders')
            .update({ status: 'cancelled', payment_status: 'Failed' })
            .eq('order_id', orderId)
            .eq('customer_id', uid);
        } catch {}
        res.status(400).json({
          success: false,
          error: `Order state transition failed: Order not found (DB Error: ${fetchErr?.message || 'Not found'})`,
        });
        return;
      }

      if (currentOrder.status !== 'pending') {
        console.warn(`[vpnController] Order ${orderId} expected 'pending' status but found '${currentOrder.status}'`);
        res.status(400).json({
          success: false,
          error: `Order is no longer pending (Current status: ${currentOrder.status})`,
        });
        return;
      }

      const resolvedDocId = String(currentOrder.id || rpcData?.inserted_id || '').trim();
      if (!resolvedDocId) {
        try {
          await supabase
            .from('orders')
            .update({ status: 'cancelled', payment_status: 'Failed' })
            .eq('order_id', orderId)
            .eq('customer_id', uid);
        } catch {}
        res.status(400).json({
          success: false,
          error: 'Order state transition failed: Missing trial order document ID.',
        });
        return;
      }

      let currentPm: any = {};
      try {
        currentPm =
          typeof currentOrder?.payment_method === 'string'
            ? JSON.parse(currentOrder.payment_method)
            : currentOrder?.payment_method || {};
      } catch {}

      const trialExtraToSign = {
        ...currentPm,
        order_doc_id: resolvedDocId,
        order_id: orderId,
        customer_id: uid,
        email: String(currentOrder.email || email).trim().toLowerCase(),
        paymentMethod: 'Free Trial',
        is_trial: true,
        isTrial: true,
        trial: true,
        trial_verified_by_server: true,
        duration: '1 Day',
        packageType: '1GB',
        traffic: '1GB',
        configurationName: trimmedConfigName,
        customerName: finalCustomerName,
        plan: matchedTemplate.package_name,
        packageName: matchedTemplate.package_name,
        package_name: matchedTemplate.package_name,
        templateId: matchedTemplate.id,
        template_id: matchedTemplate.id,
        price: 0,
        original_price: 0,
        discount_amount: 0,
        final_price: 0,
        provisioning_started_at: new Date().toISOString(),
      };

      const signedTrialPm = signOrderVerificationMetadata({
        entityType: 'order',
        order: {
          id: resolvedDocId,
          order_doc_id: resolvedDocId,
          order_id: orderId,
          customer_id: uid,
          email: currentOrder.email || email,
          package_name: currentOrder.package_name || matchedTemplate.package_name,
          amount: 0,
        },
        extra: trialExtraToSign,
      });

      console.log(
        `[vpnController] Attempting atomic state transition for order ${orderId} (Customer: ${uid}) from 'pending' to 'provisioning'`
      );
      const { data: updatedProvisioningOrder, error: provTransErr } = await supabase
        .from('orders')
        .update({
          status: 'provisioning',
          payment_method: JSON.stringify(signedTrialPm),
        })
        .eq('order_id', orderId)
        .eq('customer_id', uid)
        .eq('status', 'pending')
        .select('order_id, status')
        .maybeSingle();

      console.log(`[vpnController] Atomic update result for ${orderId}:`, {
        updatedProvisioningOrder,
        provTransErr,
      });

      if (provTransErr || !updatedProvisioningOrder) {
        console.error(
          `[vpnController] State transition FAILED for order ${orderId} (Customer: ${uid}) | Attempted: pending -> provisioning | DB Error:`,
          provTransErr
        );
        try {
          await supabase
            .from('orders')
            .update({ status: 'cancelled', payment_status: 'Failed' })
            .eq('order_id', orderId)
            .eq('customer_id', uid)
            .eq('status', 'pending');
        } catch {}
        res.status(400).json({
          success: false,
          error: `Order state transition failed or order was cleaned up. (Details: ${provTransErr?.message || 'Atomic update matched 0 rows'})`,
        });
        return;
      }
    }

    // 4. Automatically provision through 3X-UI integration
    console.log(`[vpnController] Auto-provisioning trial order ${orderId} via 3X-UI`);
    let provResult: any = null;
    let provError: any = null;
    try {
      const provisionOrderClientFn = testXuiOverrides?.provisionOrderClient || xuiService.provisionOrderClient;
      provResult = await provisionOrderClientFn(orderId);
    } catch (provErr: any) {
      console.error(`[vpnController] Free trial auto-provisioning exception for order ${orderId}:`, provErr);
      provError = provErr;
      provResult = {
        success: false,
        error: provErr?.message || 'Provisioning exception',
        statusCode: provErr?.statusCode,
        code: provErr?.code,
        xuiUncertain: provErr?.xuiUncertain,
        markLockUncertain: provErr?.markLockUncertain,
        beforeExternalWrite: provErr?.beforeExternalWrite,
      };
    }

    // Ensure robust verification of provisioning success (checking 3X-UI result, database vless_url, and vpn accounts/configs)
    const { data: latestOrder } = await supabase
      .from('orders')
      .select('status, provisioning_status, vless_url, client_uuid, id')
      .eq('order_id', orderId)
      .maybeSingle();

    let { data: vpnAcc } = await supabase
      .from('vpn_accounts')
      .select('uuid, vless_url')
      .eq('order_id', latestOrder?.id || '')
      .maybeSingle();

    if (!vpnAcc && latestOrder?.id) {
      const { data: vpnCfg } = await supabase
        .from('vpn_configs')
        .select('uuid, vless_url, vless_link')
        .eq('order_id', latestOrder.id)
        .maybeSingle();
      if (vpnCfg) {
        vpnAcc = { uuid: vpnCfg.uuid, vless_url: vpnCfg.vless_url || vpnCfg.vless_link };
      }
    }

    const hasVless = Boolean(provResult?.vlessUrl || latestOrder?.vless_url || vpnAcc?.vless_url);
    const latestOrderStatusLower = String(latestOrder?.status || '').trim().toLowerCase();
    const isSuccessState =
      provResult?.success === true ||
      Boolean(
        latestOrder &&
          ['completed', 'active'].includes(latestOrderStatusLower) &&
          hasVless
      );

    if (!isSuccessState) {
      const dbRead = supabaseAdmin || supabase;
      let grantRow: any = null;
      let lockRow: any = null;
      if (latestOrder?.id) {
        try {
          const { data: gRow } = await dbRead
            .from('vpn_entitlement_grants')
            .select('id, status, client_uuid')
            .eq('grant_type', 'new_order')
            .eq('source_id', String(latestOrder.id))
            .maybeSingle();
          grantRow = gRow;
        } catch {}
        try {
          const { data: lRow } = await dbRead
            .from('provisioning_operations')
            .select('operation_key, status, client_uuid, error_message')
            .eq('operation_key', `order:${latestOrder.id}`)
            .maybeSingle();
          lockRow = lRow;
        } catch {}
      }

      const errMeta = provError || provResult || {};
      const errCode = String(errMeta.code || '');
      const latestProvStatus = String(latestOrder?.provisioning_status || '').trim().toLowerCase();
      const grantStatus = String(grantRow?.status || '').trim().toLowerCase();
      const lockStatus = String(lockRow?.status || '').trim().toLowerCase();

      const isOperationInProgress =
        errCode === 'OPERATION_IN_PROGRESS' || errCode === 'LOCK_ACTIVE';

      const hasUncertainSignal = Boolean(
        errMeta.xuiUncertain === true ||
          errMeta.markLockUncertain === true ||
          errCode === 'RECONCILIATION_REQUIRED' ||
          errCode === 'PANEL_UNAVAILABLE' ||
          errCode === 'INCOMPLETE_PANEL_RESPONSE' ||
          latestProvStatus === 'uncertain' ||
          grantStatus === 'uncertain' ||
          lockStatus === 'uncertain'
      );

      const isConfirmedFailure =
        !isOperationInProgress &&
        !hasUncertainSignal &&
        (errMeta.beforeExternalWrite === true || errMeta.xuiUncertain === false);

      if (isOperationInProgress) {
        console.warn(`[vpnController] Trial order ${orderId} already has an active provisioning operation in progress; preserving reservation.`);
        res.status(409).json({
          success: false,
          orderId,
          status: latestOrder?.status || 'provisioning',
          provisioningStatus: latestOrder?.provisioning_status || 'pending',
          clientUuid: latestOrder?.client_uuid || grantRow?.client_uuid || null,
          code: 'OPERATION_IN_PROGRESS',
          xuiUncertain: Boolean(errMeta.xuiUncertain),
          markLockUncertain: Boolean(errMeta.markLockUncertain),
          beforeExternalWrite: false,
          error:
            errMeta.error ||
            errMeta.message ||
            'Trial activation is already in progress. Please wait a moment and retry.',
        });
        return;
      }

      if (isConfirmedFailure) {
        console.warn(`[vpnController] Trial order ${orderId} confirmed failed cleanly without active panel entitlement. Releasing slot.`);
        await supabase
          .from('orders')
          .update({
            status: 'cancelled',
            payment_status: 'Failed',
            provisioning_status: 'failed',
          })
          .eq('order_id', orderId);
        res.status(400).json({
          success: false,
          orderId,
          status: 'cancelled',
          beforeExternalWrite: errMeta.beforeExternalWrite === true,
          xuiUncertain: false,
          markLockUncertain: false,
          error: provResult?.error || errMeta.message || 'Provisioning failed before completion. Please try again.',
        });
        return;
      }

      // Uncertain / ambiguous failure (default fail-closed):
      // NEVER cancel orders, NEVER clear client_uuid, NEVER wipe signed metadata!
      const rawErrText = String(errMeta.error || errMeta.message || '').toLowerCase();
      const statusCode =
        Number(errMeta.statusCode) === 503
          ? 503
          : Number(errMeta.statusCode) === 409
            ? 409
            : rawErrText.includes('timeout') ||
                rawErrText.includes('network') ||
                rawErrText.includes('unavailable') ||
                rawErrText.includes('econn') ||
                rawErrText.includes('incomplete') ||
                rawErrText.includes('502') ||
                rawErrText.includes('503') ||
                rawErrText.includes('504')
              ? 503
              : 409;

      if (latestOrder && ['pending', 'provisioning'].includes(latestOrderStatusLower)) {
        try {
          await supabase
            .from('orders')
            .update({
              status: 'provisioning',
              provisioning_status: 'uncertain',
            })
            .eq('order_id', orderId);
        } catch {}
      }

      console.warn(
        `[vpnController] Trial order ${orderId} provisioning outcome is uncertain (${statusCode}). Reservation, UUID, grant, and lock preserved.`
      );
      res.status(statusCode).json({
        success: false,
        orderId,
        status: 'provisioning',
        provisioningStatus: 'uncertain',
        clientUuid: latestOrder?.client_uuid || grantRow?.client_uuid || lockRow?.client_uuid || null,
        code: errCode || 'RECONCILIATION_REQUIRED',
        xuiUncertain: true,
        markLockUncertain: errMeta.markLockUncertain !== undefined ? Boolean(errMeta.markLockUncertain) : true,
        beforeExternalWrite: false,
        error:
          provResult?.error ||
          errMeta.message ||
          'Free trial provisioning outcome could not be confirmed on 3X-UI. Your reservation has been preserved; please retry shortly.',
      });
      return;
    }

    // Ensure order is successfully marked completed/paid with vless_url
    const finalVlessUrl = provResult?.vlessUrl || latestOrder?.vless_url || vpnAcc?.vless_url;
    await supabase.from('orders').update({
      status: 'completed',
      payment_status: 'Paid',
      provisioning_status: 'completed',
      vless_url: finalVlessUrl
    }).eq('order_id', orderId);

    // 5. Create customer notification in DB
    try {
      await createCustomerNotification({
        userId: uid,
        userEmail: email,
        title: 'Free Trial Activated!',
        message: 'Your free trial is now active. You can now connect to your VPN. Enjoy your 1 GB allowance for 1 day.',
        type: 'trial_approved',
        orderId: orderId,
        vpnName: matchedTemplate.package_name
      });
    } catch (notifErr: any) {
      console.error('[vpnController] Customer notification creation error:', notifErr);
    }

    // 5.5 Ensure Free Trial Approved & VPN Activation email is sent (non-blocking, deduplicated by orderId)
    sendTrialApprovedEmail({
      userEmail: email,
      customerName: finalCustomerName,
      trialId: orderId,
      orderId: orderId,
      packageName: matchedTemplate.package_name,
      vlessUrl: finalVlessUrl,
      expiryDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      userId: uid
    }).catch((emailErr: any) => {
      console.warn('[vpnController] Free trial approved email warning:', emailErr?.message || emailErr);
    });

    // 6. Send Telegram notification to Administrator
    try {
      await sendTrialRequestNotification({
        customerName: finalCustomerName,
        email: email,
        packageName: matchedTemplate.package_name,
        templateName: matchedTemplate.package_name || matchedTemplate.name,
        trialLimits: '1 GB / 1 Day (24 Hours) [Auto-Activated]',
        requestTime: new Date().toLocaleString('en-US', { timeZone: 'Asia/Colombo' }),
        requestId: orderId
      });
    } catch (tgErr: any) {
      console.error('[vpnController] Telegram notification error:', tgErr);
    }

    const { data: userCompletedOrders } = await supabase
      .from('orders')
      .select('id, order_id, payment_method, status, trial_quota_reset')
      .eq('customer_id', uid)
      .in('status', ['completed', 'active']);

    const successfulCount = (userCompletedOrders || []).filter(
      (row: any) =>
        row?.trial_quota_reset !== true &&
        hasUntrustedOrExplicitTrialIndicators({ order: row })
    ).length;

    const remainingTrials = Math.max(0, 2 - Math.max(1, successfulCount));

    // Success response
    console.log('[vpnController] Free Trial auto-activation completed successfully. Order ID:', orderId);
    res.json({
      success: true,
      orderId: orderId,
      status: 'completed',
      vlessUrl: finalVlessUrl,
      remainingTrials: remainingTrials,
      message: `Free Trial Activated Successfully! You have ${remainingTrials} of 2 trials remaining.`
    });

  } catch (error: any) {
    console.error(`[vpnController] Unhandled claimTrial Exception:`, error);
    res.status(500).json({
      success: false,
      error: process.env.NODE_ENV === 'production'
        ? 'Unable to activate free trial right now. Please try again shortly.'
        : (error?.message || 'An unhandled exception occurred.'),
    });
  }
};

export const resetTraffic = async (req: AuthRequest, res: Response): Promise<void> => {
  const reqStart = Date.now();
  try {
    const uid = req.user?.uid;
    const email = req.user?.email || '';
    const configUuid = req.body?.configUuid || req.body?.uuid || req.body?.configId;

    console.log(`[POST /api/vpn/reset-traffic] Request from user UID: '${uid}', UUID: '${configUuid}'`);

    if (!uid) {
      res.status(401).json({ success: false, error: 'Unauthorized: Authentication required' });
      return;
    }

    if (!configUuid) {
      res.status(400).json({ success: false, error: 'Missing required field: configUuid' });
      return;
    }

    const result = await vpnService.resetVpnTraffic(uid, email, configUuid);
    const duration = Date.now() - reqStart;
    console.log(`[POST /api/vpn/reset-traffic] Succeeded in ${duration}ms:`, result);
    res.json(result);
  } catch (error: any) {
    const duration = Date.now() - reqStart;
    const status =
      error.status ||
      error.statusCode ||
      (error.message?.includes('Forbidden') || error.message?.includes('eligible unlimited')
        ? 403
        : error.message?.includes('cooldown') || error.message?.includes('maximum')
          ? 429
          : error.message?.includes('not found')
            ? 404
            : 400);
    console.warn(`[POST /api/vpn/reset-traffic] Failed (${status}) after ${duration}ms:`, error.message);
    res.status(status).json({
      success: false,
      error: error.message || 'Failed to reset VPN traffic'
    });
  }
};

export const getResetTrafficStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const email = req.user?.email || '';
    const configUuid = req.params?.uuid || req.query?.uuid;

    if (!uid) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    if (!configUuid) {
      res.status(400).json({ success: false, error: 'Missing UUID parameter' });
      return;
    }

    const status = await vpnService.getResetTrafficStatus(uid, email, String(configUuid));
    res.json({ success: true, allowed: status.canReset, ...status });
  } catch (error: any) {
    res.status(error.status || error.statusCode || 500).json({
      success: false,
      error: error.message || 'Failed to retrieve reset traffic status'
    });
  }
};

export const getTrafficResetPolicyHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const policy = await vpnService.getTrafficResetPolicy();
    res.json({ success: true, policy });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export const saveTrafficResetPolicyHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const policy = req.body?.policy || req.body;
    const updated = await vpnService.saveTrafficResetPolicy(policy);
    res.json({ success: true, policy: updated });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export const trackOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user?.uid;
    const email = (req.user?.email || '').toLowerCase().trim();
    const role = req.user?.role || 'customer';
    const orderIdParam = String(req.params?.orderId || req.query?.orderId || '').trim();

    if (!uid && !email) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    if (!orderIdParam) {
      res.status(400).json({ success: false, error: 'Order ID is required' });
      return;
    }

    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderIdParam);

    let orderRecord: any = null;
    if (isUuid) {
      const { data } = await supabase
        .from('orders')
        .select('*')
        .or(`id.eq.${orderIdParam},order_id.eq.${orderIdParam}`)
        .maybeSingle();
      orderRecord = data;
    } else {
      const { data } = await supabase
        .from('orders')
        .select('*')
        .eq('order_id', orderIdParam)
        .maybeSingle();
      orderRecord = data;
    }

    if (!orderRecord) {
      res.status(404).json({ success: false, error: 'Order not found' });
      return;
    }

    const ownerUid = String(orderRecord.customer_id || '').trim();
    const ownerEmail = String(orderRecord.email || '').toLowerCase().trim();
    const callerIsAdmin = await isUserAdminInDb(uid);
    const isOwner =
      callerIsAdmin ||
      (uid && ownerUid === uid) ||
      (email && ownerEmail === email);

    if (!isOwner) {
      res.status(403).json({ success: false, error: 'Forbidden: You do not have access to this order' });
      return;
    }

    // Also fetch associated VPN configuration & account if provisioned
    let vpnConfig: any = null;
    let vpnAccount: any = null;
    const db = supabaseAdmin || supabase;
    try {
      const { data: cfgByOrder } = await db
        .from('vpn_configs')
        .select('*')
        .eq('order_id', orderRecord.id)
        .maybeSingle();

      if (cfgByOrder) {
        vpnConfig = cfgByOrder;
      } else if (orderRecord.client_uuid) {
        const { data: cfgByUuid } = await db
          .from('vpn_configs')
          .select('*')
          .eq('uuid', orderRecord.client_uuid)
          .maybeSingle();
        vpnConfig = cfgByUuid;
      }
    } catch {}

    try {
      const lookupUuid = String(orderRecord.client_uuid || vpnConfig?.uuid || '').trim();
      const { data: accByOrder } = await db
        .from('vpn_accounts')
        .select('*')
        .eq('order_id', orderRecord.id)
        .maybeSingle();

      if (accByOrder) {
        vpnAccount = accByOrder;
      } else if (lookupUuid) {
        const { data: accByUuid } = await db
          .from('vpn_accounts')
          .select('*')
          .ilike('uuid', lookupUuid)
          .maybeSingle();
        vpnAccount = accByUuid;
      }
    } catch {}

    let extra: any = {};
    if (orderRecord.payment_method && typeof orderRecord.payment_method === 'string' && orderRecord.payment_method.startsWith('{')) {
      try {
        extra = JSON.parse(orderRecord.payment_method);
      } catch {}
    }

    const rawStatus = String(orderRecord.status || '').toLowerCase();
    const rawProv = String(orderRecord.provisioning_status || '').toLowerCase();
    const rawPay = String(orderRecord.payment_status || '').toLowerCase();
    const vpnDeletedFromPanel = Boolean(
      String(vpnConfig?.status || '').toLowerCase() === 'deleted' ||
      Boolean(vpnConfig?.deleted_from_panel_at) ||
      String(vpnAccount?.status || '').toLowerCase() === 'deleted' ||
      Boolean(vpnAccount?.deleted_from_panel_at)
    );
    const deletedFromPanelAt =
      vpnAccount?.deleted_from_panel_at || vpnConfig?.deleted_from_panel_at || null;

    const resolvedClientUuid = vpnDeletedFromPanel
      ? null
      : (String(orderRecord.client_uuid || vpnConfig?.uuid || '').trim() || null);
    const resolvedVlessUrl = vpnDeletedFromPanel
      ? null
      : (String(orderRecord.vless_url || vpnConfig?.vless_link || vpnConfig?.vless_url || '').trim() || null);
    const resolvedSubUrl = vpnDeletedFromPanel
      ? null
      : (orderRecord.subscription_url || vpnConfig?.subscription_url || null);
    const hasVpnCredentials = Boolean(resolvedVlessUrl || resolvedClientUuid);
    const hasCompleteVpnCredentials = Boolean(resolvedVlessUrl && resolvedClientUuid);
    const isRejectedOrRevoked = Boolean(
      rawStatus === 'rejected' ||
      rawStatus === 'cancelled' ||
      rawStatus === 'canceled' ||
      rawStatus === 'deleted' ||
      rawStatus === 'revoked' ||
      rawProv === 'revoked' ||
      rawProv === 'revoke_failed' ||
      rawPay === 'cancelled' ||
      rawPay === 'rejected' ||
      orderRecord.reject_reason
    );
    const isFailedState = rawProv === 'failed' || rawPay === 'failed';
    const isConfirmedAutoActivated = Boolean(
      !vpnDeletedFromPanel &&
      !isRejectedOrRevoked &&
      !isFailedState &&
      hasCompleteVpnCredentials &&
      (
        rawProv === 'provisional' ||
        rawProv === 'completed' ||
        rawProv === 'active' ||
        rawStatus === 'completed' ||
        rawStatus === 'active'
      )
    );

    let normalizedStage: 'Pending' | 'Verified' | 'Provisioning' | 'Active' | 'Rejected' | 'Failed' = 'Pending';
    if (isRejectedOrRevoked) {
      normalizedStage = 'Rejected';
    } else if (isFailedState) {
      normalizedStage = 'Failed';
    } else if (
      rawStatus === 'completed' ||
      rawStatus === 'active' ||
      rawProv === 'provisional' ||
      rawProv === 'completed' ||
      rawProv === 'active' ||
      hasVpnCredentials
    ) {
      normalizedStage = 'Active';
    } else if (rawProv === 'provisioning' || rawProv === 'creating' || rawStatus === 'provisioning') {
      normalizedStage = 'Provisioning';
    } else if (rawPay === 'paid' || rawPay === 'approved') {
      normalizedStage = 'Verified';
    } else {
      normalizedStage = 'Pending';
    }

    // Preserve all historical order/payment fields while removing VPN connection details when deleted from 3X-UI
    const sanitizedOrderBase = vpnDeletedFromPanel
      ? {
          ...orderRecord,
          client_uuid: null,
          vless_url: null,
          subscription_url: null,
          vpn_credentials: null,
        }
      : orderRecord;

    res.json({
      success: true,
      order: {
        ...sanitizedOrderBase,
        orderId: orderRecord.order_id || orderRecord.id,
        customerId: orderRecord.customer_id,
        plan: extra.plan || orderRecord.package_name,
        packageType: extra.packageType || 'Unlimited',
        server: vpnConfig?.server_name || extra.server || 'Singapore',
        duration: extra.duration || '1 Month',
        payment_status: orderRecord.payment_status || 'Pending Verification',
        provisioning_status: normalizedStage,
        rawProvisioningStatus: orderRecord.provisioning_status || null,
        autoActivated: isConfirmedAutoActivated,
        vpnDeletedFromPanel,
        deletedFromPanelAt,
        createdAt: orderRecord.created_at,
        activatedAt: orderRecord.activated_at || vpnConfig?.activated_at || null,
        expiryDate: vpnDeletedFromPanel
          ? null
          : (orderRecord.expiry_date || orderRecord.expires_at || vpnConfig?.expiry_date || vpnConfig?.expires_at || null),
        inboundId: vpnDeletedFromPanel ? null : (vpnConfig?.inbound_id || null),
        clientUuid: resolvedClientUuid,
        vlessUrl: resolvedVlessUrl,
        subscriptionUrl: resolvedSubUrl,
        dataLimit: vpnConfig?.data_limit || extra.dataLimit || null,
        reject_reason: orderRecord.reject_reason || null
      }
    });
  } catch (error: any) {
    console.error('[vpnController] Error in trackOrder:', error);
    res.status(500).json({ success: false, error: error.message || 'Internal Server Error' });
  }
};


