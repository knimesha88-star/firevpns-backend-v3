import { supabaseAdmin } from '../../lib/supabase.js';

export interface RenewNotificationData {
  requestId?: string;
  email?: string;
  userEmail?: string;
  planName?: string;
  plan?: string;
  durationMonths?: number | string;
  duration?: number | string;
  amount?: number | string;
  receiptNumber?: string;
  message?: string;
  paymentDate?: string;
  slipUrl?: string;
  status?: string;
  provisional?: boolean;
  provisioningStatus?: string;
  newExpiry?: string;
  oldExpiry?: string;
  autoRenewalBlockedReason?: string;
  dbClient?: any;
  fetchFn?: typeof fetch;
}

export interface RenewApprovedNotificationData {
  email?: string;
  userEmail?: string;
  planName?: string;
  plan?: string;
  durationMonths?: number | string;
  duration?: number | string;
  new_expiry?: string | number | Date;
  approved_at?: string | number | Date;
}

const formatDateTime = (val: any): string => {
  if (!val) return 'N/A';
  if (val instanceof Date) {
    return val.toISOString().replace('T', ' ').substring(0, 19);
  }
  const num = Number(val);
  if (!isNaN(num) && num > 1000000000) {
    return new Date(num).toISOString().replace('T', ' ').substring(0, 19);
  }
  const dateObj = new Date(String(val));
  if (!isNaN(dateObj.getTime())) {
    return dateObj.toISOString().replace('T', ' ').substring(0, 19);
  }
  return String(val);
};

interface StoredTelegramRenewMessage {
  chatId: string;
  messageId: number;
  text: string;
}

const renewTelegramMessageCache = new Map<string, StoredTelegramRenewMessage>();

export const sendRenewNotification = async (data: RenewNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dbClient = data.dbClient || supabaseAdmin;
  const fetchCall = data.fetchFn || fetch;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram notification.');
    return;
  }

  const canonicalRef = String(data.requestId || '').trim();
  const dispatchClaim = canonicalRef
    ? await claimTelegramDispatch({
        dbClient,
        eventType: 'renew_created',
        referenceId: canonicalRef,
        recipient: String(chatId),
      })
    : { proceed: true, dispatchId: null, duplicatePrevented: false };

  if (!dispatchClaim.proceed) {
    console.log(
      `[TelegramService] Duplicate renew_created Telegram notification prevented for ${canonicalRef} (status=${dispatchClaim.existingStatus}).`
    );
    return;
  }

  const email = data.email || data.userEmail || 'N/A';
  const planName = data.planName || data.plan || 'N/A';
  const durationMonths = data.durationMonths || data.duration || 1;
  const amount = data.amount !== undefined && data.amount !== null ? data.amount : '0';
  const receiptNumber = data.receiptNumber || 'N/A';
  const message = data.message && data.message.trim() ? data.message.trim() : 'None';
  const paymentDate = data.paymentDate || 'N/A';
  const isProvisional = Boolean(data.provisional || data.provisioningStatus === 'provisional');
  const blockedNote = data.autoRenewalBlockedReason
    ? `\n⚠️ Auto-Renewal Held (${data.autoRenewalBlockedReason}) — Manual Review Required`
    : '';
  const statusDisplayBlock = isProvisional
    ? `🟡 Pending Verification\n⚡ VPN Status: Renewed & Active (Full Package - Provisional)${
        data.newExpiry ? `\n📆 Provisional Expiry: ${formatDateTime(data.newExpiry)}` : ''
      }`
    : `🟡 Pending Verification${blockedNote}`;

  const text = `🔔 FIREVPNs

New Renewal Request${canonicalRef ? `\n\n🆔 Request ID:\n${canonicalRef}` : ''}

👤 Customer:
${email}

📦 Plan:
${planName}

📅 Duration:
${durationMonths} Month(s)

💰 Amount:
LKR ${amount}

🧾 Receipt:
${receiptNumber}

💬 Message:
${message}

🕒 Date:
${paymentDate}

Status:
${statusDisplayBlock}`;

  const canAttachInlineButtons =
    Boolean(canonicalRef) &&
    canonicalRef !== 'N/A' &&
    Buffer.byteLength(`approve_renew:${canonicalRef}`, 'utf8') <= 64 &&
    Buffer.byteLength(`reject_renew:${canonicalRef}`, 'utf8') <= 64;

  const replyMarkup = canAttachInlineButtons
    ? {
        inline_keyboard: [
          [
            {
              text: '✓ Approve Renewal',
              callback_data: `approve_renew:${canonicalRef}`,
            },
            {
              text: '✕ Reject Renewal',
              callback_data: `reject_renew:${canonicalRef}`,
            },
          ],
        ],
      }
    : undefined;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      text: text,
    };
    if (replyMarkup) {
      payload.reply_markup = replyMarkup;
    }

    const response = await fetchCall(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'failed',
        errorMessage: `HTTP ${response.status}`,
      });
      return;
    }

    const resJson: any = await response.json().catch(() => null);
    const sentMsg = resJson?.result;
    const sentChatId = sentMsg?.chat?.id ? String(sentMsg.chat.id) : String(chatId);
    const sentMessageId = sentMsg?.message_id ? Number(sentMsg.message_id) : null;

    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'sent',
      chatId: sentChatId,
      messageId: sentMessageId,
      metadata: {
        requestId: canonicalRef || null,
      },
    });

    if (sentMessageId && sentChatId && canonicalRef) {
      renewTelegramMessageCache.set(canonicalRef, {
        chatId: sentChatId,
        messageId: sentMessageId,
        text,
      });
    }
  } catch (err: any) {
    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'uncertain',
      errorMessage: err?.message || String(err),
    });
    console.error('[TelegramService] Failed to send Telegram notification:', err?.message || err);
  }
};

export const sendRenewApprovedNotification = async (data: RenewApprovedNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram approved notification.');
    return;
  }

  const email = data.email || data.userEmail || 'N/A';
  const planName = data.planName || data.plan || 'N/A';
  const durationMonths = data.durationMonths || data.duration || 1;
  const new_expiry = formatDateTime(data.new_expiry);
  const approved_at = formatDateTime(data.approved_at);

  const text = `✅ FIREVPNs

Renewal Approved

👤 Customer:
${email}

📦 Plan:
${planName}

📅 Duration:
${durationMonths} Month(s)

📆 New Expiry:
${new_expiry}

🕒 Approved:
${approved_at}

✅ 3X-UI Updated Successfully`;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
    } else {
    }
  } catch (err: any) {
    console.error('[TelegramService] Failed to send Telegram approved notification:', err?.message || err);
  }
};

export interface SupportTicketNotificationData {
  ticketId?: string;
  customerName?: string;
  email?: string;
  category?: string;
  priority?: string;
  subject?: string;
  message?: string;
  time?: string;
}

export const sendNewSupportTicketNotification = async (data: SupportTicketNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram new support ticket notification.');
    return;
  }

  const ticketId = data.ticketId || 'N/A';
  const customer = data.customerName || 'N/A';
  const email = data.email || 'N/A';
  const category = data.category || 'N/A';
  const priority = data.priority || 'N/A';
  const subject = data.subject || 'N/A';
  const message = data.message || 'N/A';
  
  let currentDateTime = data.time;
  if (!currentDateTime) {
    try {
      currentDateTime = new Date().toISOString().replace('T', ' ').substring(0, 16) + ' UTC';
    } catch (e) {
      currentDateTime = 'N/A';
    }
  }

  const text = `🎫 New Support Ticket

Ticket ID: ${ticketId}
Customer: ${customer}
Email: ${email}
Category: ${category}
Priority: ${priority}
Subject: ${subject}

Message:
${message}

Time:
${currentDateTime}

🔗 Admin Support Page: https://firevpns.com/admin/support`;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
    } else {
    }
  } catch (err: any) {
    console.error('[TelegramService] Failed to send Telegram new support ticket notification:', err?.message || err);
  }
};

export interface OrderNotificationData {
  orderId?: string;
  orderDocId?: string;
  customerName?: string;
  email?: string;
  plan?: string;
  server?: string;
  duration?: string;
  packageType?: string;
  amount?: number | string;
  originalPrice?: number | string;
  discountAmount?: number | string;
  finalPrice?: number | string;
  paymentMethod?: string;
  transactionRef?: string;
  paymentDate?: string;
  paymentTime?: string;
  slipUrl?: string;
  slipName?: string;
  notes?: string;
  status?: string;
  provisional?: boolean;
  provisioningStatus?: string;
  clientUuid?: string;
  vlessUrl?: string;
  expiryDate?: string;
  autoActivationBlockedReason?: string;
  dbClient?: any;
  fetchFn?: typeof fetch;
}

interface StoredTelegramOrderMessage {
  chatId: string;
  messageId: number;
  text: string;
}

const orderTelegramMessageCache = new Map<string, StoredTelegramOrderMessage>();
const inFlightTelegramOrderActions = new Set<string>();

interface NotificationDispatchClaimResult {
  proceed: boolean;
  dispatchId: string | null;
  duplicatePrevented: boolean;
  existingStatus?: string | null;
}

const isMissingNotificationRpcError = (err: any): boolean => {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    code === '42883' ||
    code === '42P01' ||
    msg.includes('claim_notification_dispatch') ||
    msg.includes('notification_dispatches')
  );
};

async function claimTelegramDispatch(params: {
  dbClient: any;
  eventType: string;
  referenceId: string;
  recipient: string;
}): Promise<NotificationDispatchClaimResult> {
  const { dbClient, eventType, referenceId, recipient } = params;
  if (!referenceId || referenceId === 'N/A' || !dbClient || typeof dbClient.rpc !== 'function') {
    return { proceed: true, dispatchId: null, duplicatePrevented: false };
  }

  try {
    const { data, error } = await dbClient.rpc('claim_notification_dispatch', {
      p_channel: 'telegram',
      p_event_type: eventType,
      p_reference_id: String(referenceId).trim(),
      p_recipient: String(recipient || '').trim().toLowerCase(),
      p_stale_seconds: 120,
    });

    if (error) {
      if (isMissingNotificationRpcError(error)) {
        return { proceed: true, dispatchId: null, duplicatePrevented: false };
      }
      console.warn(`[TelegramService] claim_notification_dispatch warning (${eventType}/${referenceId}):`, error.message || error);
      return { proceed: true, dispatchId: null, duplicatePrevented: false };
    }

    const row = Array.isArray(data) ? data[0] : data;
    if (!row) {
      return { proceed: true, dispatchId: null, duplicatePrevented: false };
    }

    if (!row.claimed) {
      return {
        proceed: false,
        dispatchId: row.dispatch_id || null,
        duplicatePrevented: true,
        existingStatus: row.existing_status || null,
      };
    }

    return {
      proceed: true,
      dispatchId: row.dispatch_id || null,
      duplicatePrevented: false,
    };
  } catch (err: any) {
    if (!isMissingNotificationRpcError(err)) {
      console.warn(`[TelegramService] claimTelegramDispatch exception (${eventType}/${referenceId}):`, err?.message || err);
    }
    return { proceed: true, dispatchId: null, duplicatePrevented: false };
  }
}

async function finalizeTelegramDispatch(params: {
  dbClient: any;
  dispatchId: string | null;
  status: 'sent' | 'failed' | 'uncertain';
  chatId?: string | null;
  messageId?: number | null;
  errorMessage?: string | null;
  metadata?: Record<string, any>;
}): Promise<void> {
  if (!params.dispatchId || !params.dbClient) return;
  try {
    await params.dbClient
      .from('notification_dispatches')
      .update({
        status: params.status,
        ...(params.chatId ? { chat_id: String(params.chatId) } : {}),
        ...(params.messageId ? { message_id: Number(params.messageId) } : {}),
        ...(params.messageId ? { provider_message_id: String(params.messageId) } : {}),
        error_message: params.errorMessage || null,
        ...(params.metadata ? { metadata: params.metadata } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq('id', params.dispatchId);
  } catch {
    // Non-critical update
  }
}

const formatColomboTimestamp = (): string => {
  try {
    return new Date().toLocaleString('en-US', {
      timeZone: 'Asia/Colombo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });
  } catch {
    return new Date().toISOString().replace('T', ' ').substring(0, 19);
  }
};

const resolvePaymentSlipSummaryForTelegram = async (data: OrderNotificationData): Promise<string> => {
  const lines: string[] = [];
  const rawSlip = String(data.slipUrl || '').trim();
  const txRef = String(data.transactionRef || '').trim();
  const payDate = String(data.paymentDate || '').trim();
  const payTime = String(data.paymentTime || '').trim();
  const notes = String(data.notes || '').trim();

  if (rawSlip) {
    if (rawSlip.startsWith('data:')) {
      lines.push('Receipt: Uploaded (Inline Receipt Attached)');
    } else if (/^https?:\/\//i.test(rawSlip) && rawSlip.length <= 600) {
      lines.push('Receipt: Uploaded');
      lines.push(`Slip Link: ${rawSlip}`);
    } else {
      // Storage path like "payment-slips/orders/..."
      let bucket = 'payment-slips';
      let objectPath = rawSlip.replace(/^\/+/, '');
      if (objectPath.startsWith('payment-slips/')) {
        objectPath = objectPath.slice('payment-slips/'.length);
      } else if (objectPath.startsWith('payment_slips/')) {
        bucket = 'payment_slips';
        objectPath = objectPath.slice('payment_slips/'.length);
      }
      let signedLink = '';
      try {
        const { data: signedData } = await supabaseAdmin.storage
          .from(bucket)
          .createSignedUrl(objectPath, 86400);
        if (signedData?.signedUrl && signedData.signedUrl.length <= 600) {
          signedLink = signedData.signedUrl;
        }
      } catch {
        // Fallback to path summary
      }
      if (signedLink) {
        lines.push('Receipt: Uploaded');
        lines.push(`Slip Link: ${signedLink}`);
      } else {
        lines.push(`Receipt: Uploaded (${data.slipName || objectPath || 'Attached'})`);
      }
    }
  } else {
    lines.push('Receipt: Not Uploaded');
  }

  if (txRef && txRef !== 'N/A') {
    lines.push(`Reference: ${txRef}`);
  }
  if (payDate && payDate !== 'N/A') {
    lines.push(`Payment Date: ${payDate}${payTime ? ` ${payTime}` : ''}`);
  }
  if (notes) {
    lines.push(`Notes: ${notes}`);
  }

  return lines.join('\n');
};

export const sendNewOrderNotification = async (data: OrderNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dbClient = data.dbClient || supabaseAdmin;
  const fetchCall = data.fetchFn || fetch;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram new order notification.');
    return;
  }

  const canonicalRef = String(data.orderDocId || data.orderId || '').trim();
  const dispatchClaim = await claimTelegramDispatch({
    dbClient,
    eventType: 'order_created',
    referenceId: canonicalRef,
    recipient: String(chatId),
  });
  if (!dispatchClaim.proceed) {
    console.log(`[TelegramService] Duplicate order_created Telegram notification prevented for ${canonicalRef} (status=${dispatchClaim.existingStatus}).`);
    return;
  }

  const email = data.email || 'N/A';
  const customerName =
    (data.customerName && data.customerName.trim()) ||
    (email !== 'N/A' && email.includes('@') ? email.split('@')[0] : 'Customer');
  const plan = data.plan || 'N/A';
  const server = data.server || 'N/A';
  const duration = data.duration || 'N/A';
  const packageType = data.packageType || 'N/A';
  const amount = data.amount !== undefined && data.amount !== null ? data.amount : '0';
  const orderId = data.orderId || data.orderDocId || 'N/A';
  const paymentMethod =
    (data.paymentMethod && data.paymentMethod.trim()) ||
    'Bank Transfer (Commercial Bank - G.K Nimesha, Ganemulla)';
  const currentStatus =
    (data.status && data.status.trim()) || 'Pending Verification';

  const priceStr =
    typeof amount === 'number'
      ? amount.toLocaleString()
      : Number(amount).toLocaleString();

  const currentDateTime = formatColomboTimestamp();
  const slipInfoBlock = await resolvePaymentSlipSummaryForTelegram(data);

  const isProvisional = Boolean(data.provisional || data.provisioningStatus === 'provisional');
  const blockedNote = data.autoActivationBlockedReason
    ? `\n⚠️ Auto-Activation Held (${data.autoActivationBlockedReason}) — Manual Review Required`
    : '';
  const statusDisplayBlock = isProvisional
    ? `🟡 ${currentStatus}\n⚡ VPN Status: Active (Full Package - Provisional)`
    : `🟡 ${currentStatus}${blockedNote}`;

  const text = `🛒 NEW FIREVPNs ORDER

━━━━━━━━━━━━━━━━━━

🆔 Order ID
${orderId}

👤 Customer
Name: ${customerName}
Email: ${email}

📦 Package
Package Name: ${plan}
Package Type: ${packageType}
Server: ${server}
Duration: ${duration}

💰 Package Price
LKR ${priceStr}

💳 Payment Method
${paymentMethod}

🧾 Payment Slip Info
${slipInfoBlock}

━━━━━━━━━━━━━━━━━━

🕒 Order Time
${currentDateTime}

Status:
${statusDisplayBlock}`;

  const callbackOrderId = String(
    data.orderId && data.orderId !== 'N/A'
      ? data.orderId
      : data.orderDocId || ''
  ).trim();

  // Telegram callback_data must be <= 64 bytes
  const canAttachInlineButtons =
    Boolean(callbackOrderId) &&
    callbackOrderId !== 'N/A' &&
    Buffer.byteLength(`approve_order:${callbackOrderId}`, 'utf8') <= 64 &&
    Buffer.byteLength(`reject_order:${callbackOrderId}`, 'utf8') <= 64;

  const replyMarkup = canAttachInlineButtons
    ? {
        inline_keyboard: [
          [
            {
              text: '✓ Approve Order',
              callback_data: `approve_order:${callbackOrderId}`,
            },
            {
              text: '✕ Reject Order',
              callback_data: `reject_order:${callbackOrderId}`,
            },
          ],
        ],
      }
    : undefined;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const payload: Record<string, any> = {
      chat_id: chatId,
      text: text,
    };
    if (replyMarkup) {
      payload.reply_markup = replyMarkup;
    }

    const response = await fetchCall(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'failed',
        errorMessage: `HTTP ${response.status}`,
      });
      return;
    }

    const resJson: any = await response.json().catch(() => null);
    const sentMsg = resJson?.result;
    const sentChatId = sentMsg?.chat?.id ? String(sentMsg.chat.id) : String(chatId);
    const sentMessageId = sentMsg?.message_id ? Number(sentMsg.message_id) : null;

    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'sent',
      chatId: sentChatId,
      messageId: sentMessageId,
      metadata: {
        orderId: data.orderId || null,
        orderDocId: data.orderDocId || null,
      },
    });

    if (sentMessageId && sentChatId) {
      const storedMsg: StoredTelegramOrderMessage = {
        chatId: sentChatId,
        messageId: sentMessageId,
        text,
      };
      if (data.orderId && data.orderId !== 'N/A') {
        orderTelegramMessageCache.set(String(data.orderId).trim(), storedMsg);
      }
      if (data.orderDocId) {
        orderTelegramMessageCache.set(String(data.orderDocId).trim(), storedMsg);
      }
    }
  } catch (err: any) {
    // Network timeout or abort leaves external Telegram delivery state uncertain;
    // mark 'uncertain' so automated retries do not blindly double-send.
    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'uncertain',
      errorMessage: err?.message || String(err),
    });
    console.error('[TelegramService] Failed to send Telegram new order notification:', err?.message || err);
  }
};

export interface OrderApprovedNotificationData {
  customerEmail?: string;
  email?: string;
  packageName?: string;
  package?: string;
  plan?: string;
  packageType?: string;
  server?: string;
  duration?: string;
  price?: number | string;
  amount?: number | string;
  uuid?: string;
  orderId?: string;
  status?: string;
  dbClient?: any;
  fetchFn?: typeof fetch;
}

export const sendOrderApprovedNotification = async (data: OrderApprovedNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dbClient = data.dbClient || supabaseAdmin;
  const fetchCall = data.fetchFn || fetch;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram order approved notification.');
    return;
  }

  const orderId = data.orderId || 'N/A';
  const dispatchClaim = await claimTelegramDispatch({
    dbClient,
    eventType: 'order_approved',
    referenceId: orderId,
    recipient: String(chatId),
  });
  if (!dispatchClaim.proceed) {
    console.log(`[TelegramService] Duplicate order_approved Telegram notification prevented for ${orderId} (status=${dispatchClaim.existingStatus}).`);
    return;
  }

  const customerEmail = data.customerEmail || data.email || 'N/A';
  const packageName = data.packageName || data.package || data.plan || 'N/A';
  const packageType = data.packageType || 'SIM Unlimited';
  const server = data.server || 'N/A';
  const duration = data.duration || 'N/A';
  const rawPrice = data.price !== undefined ? data.price : (data.amount !== undefined ? data.amount : 0);
  const priceStr = typeof rawPrice === 'number' ? rawPrice.toLocaleString() : Number(rawPrice).toLocaleString();
  const uuid = data.uuid || 'N/A';

  const text = `✅ FIREVPNs ORDER APPROVED

━━━━━━━━━━━━━━━━━━━━

👤 Customer
${customerEmail}

📦 Package
${packageName}

📡 Package Type
${packageType}

🌍 Server
${server}

📅 Duration
${duration}

💰 Amount
LKR ${priceStr}

━━━━━━━━━━━━━━━━━━━━

🔑 VPN Created Successfully

UUID:
${uuid}

━━━━━━━━━━━━━━━━━━━━

Order ID:
${orderId}

Status:
🟢 COMPLETED

VPN has been generated successfully.`;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const response = await fetchCall(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'failed',
        errorMessage: `HTTP ${response.status}`,
      });
    } else {
      const resJson: any = await response.json().catch(() => null);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'sent',
        chatId: String(resJson?.result?.chat?.id || chatId),
        messageId: resJson?.result?.message_id ? Number(resJson.result.message_id) : null,
      });
    }
  } catch (err: any) {
    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'uncertain',
      errorMessage: err?.message || String(err),
    });
    console.error('[TelegramService] Failed to send Telegram order approved notification:', err?.message || err);
  }
};

export interface TrialRequestNotificationData {
  customerName?: string;
  email?: string;
  packageName?: string;
  templateName?: string;
  trialLimits?: string;
  requestTime?: string;
  requestId?: string;
}

export const sendTrialRequestNotification = async (data: TrialRequestNotificationData): Promise<any> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    const errorMsg = 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing from backend environment variables.';
    console.warn(`[TelegramService] ${errorMsg}`);
    throw new Error(errorMsg);
  }

  const customerName = data.customerName || 'N/A';
  const email = data.email || 'N/A';
  const packageName = data.packageName || 'N/A';
  const templateName = data.templateName || 'N/A';
  const trialLimits = data.trialLimits || '1 GB / 1 Day';
  const requestId = data.requestId || 'N/A';

  let currentDateTime = data.requestTime;
  if (!currentDateTime) {
    try {
      currentDateTime = new Date().toLocaleString('en-US', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      });
    } catch (e) {
      currentDateTime = new Date().toISOString().replace('T', ' ').substring(0, 19);
    }
  }

  const text = `🎁 NEW FREE TRIAL REQUEST

━━━━━━━━━━━━━━━━━━━━

👤 Customer Name
${customerName}

✉️ Customer Email
${email}

📦 Package Name
${packageName}

📑 Template Name
${templateName}

⚡ Trial Limits
${trialLimits}

🕒 Request Time
${currentDateTime}

🆔 Request ID
${requestId}

━━━━━━━━━━━━━━━━━━━━

Status:
🟡 Pending Admin Approval`;

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text: text,
  };

  console.log('[TelegramService] Sending Free Trial Telegram notification for request:', requestId);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify(payload),
    });

    const resBody = await response.text();

    if (!response.ok) {
      const errText = `Telegram API Error (Status ${response.status}): ${resBody}`;
      console.error(`[TelegramService] ${redactTelegramSecrets(errText)}`);
      throw new Error(`Telegram API Error (Status ${response.status})`);
    }

    return { status: response.status, body: resBody };
  } catch (err: any) {
    console.error(
      '[TelegramService] Exception occurred in sendTrialRequestNotification:',
      redactTelegramSecrets(err?.message || err)
    );
    throw err;
  }
};

export interface OrderRejectedNotificationData {
  customerEmail?: string;
  email?: string;
  reason?: string;
  orderId?: string;
  dbClient?: any;
  fetchFn?: typeof fetch;
}

export const sendOrderRejectedNotification = async (data: OrderRejectedNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const dbClient = data.dbClient || supabaseAdmin;
  const fetchCall = data.fetchFn || fetch;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram order rejected notification.');
    return;
  }

  const dispatchClaim = await claimTelegramDispatch({
    dbClient,
    eventType: 'order_rejected',
    referenceId: String(data.orderId || '').trim(),
    recipient: String(chatId),
  });
  if (!dispatchClaim.proceed) {
    console.log(`[TelegramService] Duplicate order_rejected Telegram notification prevented for ${data.orderId} (status=${dispatchClaim.existingStatus}).`);
    return;
  }

  const email = data.customerEmail || data.email || 'N/A';
  const reason = data.reason || 'Payment verification failed.';

  const text = `❌ Order Rejected

Customer:
${email}

Reason:
${reason}`;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const response = await fetchCall(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: chatId,
        text: text,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'failed',
        errorMessage: `HTTP ${response.status}`,
      });
    } else {
      const resJson: any = await response.json().catch(() => null);
      await finalizeTelegramDispatch({
        dbClient,
        dispatchId: dispatchClaim.dispatchId,
        status: 'sent',
        chatId: String(resJson?.result?.chat?.id || chatId),
        messageId: resJson?.result?.message_id ? Number(resJson.result.message_id) : null,
      });
    }
  } catch (err: any) {
    await finalizeTelegramDispatch({
      dbClient,
      dispatchId: dispatchClaim.dispatchId,
      status: 'uncertain',
      errorMessage: err?.message || String(err),
    });
    console.error('[TelegramService] Failed to send Telegram order rejected notification:', err?.message || err);
  }
};



export const escapeTelegramHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const redactTelegramSecrets = (value: unknown): string =>
  String(value ?? '').replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');

export interface LiveChatNotificationData {
  customerEmail: string;
  customerName?: string;
  message: string;
}

export const sendLiveChatNotification = async (data: LiveChatNotificationData): Promise<void> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!botToken || !chatId) {
    console.warn('[TelegramService] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing. Skipping Telegram live chat notification.');
    return;
  }

  const customer = escapeTelegramHtml(data.customerName || data.customerEmail.split('@')[0] || 'Unknown');
  const email = escapeTelegramHtml(data.customerEmail || 'N/A');
  const msg = escapeTelegramHtml(data.message || '');

  const telegramMessage = `🔥 <b>FIREVPNs — New Live Chat</b>

👤 <b>Customer:</b> ${customer} (${email})

💬 <b>Message:</b>
"${msg}"

<i>Open the Admin Panel to reply.</i>`;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: chatId,
        text: telegramMessage,
        parse_mode: 'HTML',
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[TelegramService] Telegram API error (${response.status}):`, errText);
    }
  } catch (err: any) {
    console.error('[TelegramService] Failed to send Telegram live chat notification:', err?.message || err);
  }
};

// ============================================================================
// TELEGRAM INLINE BUTTON CALLBACK HANDLING, SECURITY & POLLING
// ============================================================================

export interface TelegramAdminAuditLogEntry {
  adminId: string | number;
  adminUsername?: string;
  orderId: string;
  action:
    | 'APPROVE_ORDER'
    | 'REJECT_ORDER'
    | 'APPROVE_RENEW'
    | 'REJECT_RENEW'
    | 'UNAUTHORIZED_ATTEMPT'
    | 'INVALID_CALLBACK';
  outcome: string;
  timestamp: string;
}

const logTelegramAdminAction = (entry: TelegramAdminAuditLogEntry): void => {
  console.log(
    `[TelegramAdminAudit] timestamp="${entry.timestamp}" adminId="${entry.adminId}" adminUsername="${entry.adminUsername || 'N/A'}" orderId="${entry.orderId}" action="${entry.action}" outcome="${entry.outcome}"`
  );
};

/**
 * Produces a concise, admin-actionable Telegram error message while strictly redacting
 * bot tokens, Bearer tokens, JWTs, Supabase/API keys, database/panel URLs, credentials,
 * customer secrets, stack traces, and raw upstream/SQL errors.
 */
export const sanitizeTelegramErrorMessage = (err: any): string => {
  const code = String(err?.code || err?.blockedReason || '').trim().toUpperCase();
  const mappedMessages: Record<string, string> = {
    RECONCILIATION_REQUIRED:
      'Uncertain prior state detected. Verify live 3X-UI and database state before reconciling.',
    CLIENT_LOCK_UNCERTAIN:
      'VPN client has an uncertain prior operation lock. Verify 3X-UI state before reconciling.',
    INBOUND_LOCK_UNCERTAIN:
      'Inbound write lock is in an uncertain state. Verify 3X-UI state before reconciling.',
    OPERATION_IN_PROGRESS:
      'Another operation is currently in progress for this request. Please wait and retry.',
    CLIENT_LOCK_BUSY:
      'Another operation is currently modifying this VPN client. Please wait and retry.',
    UNVERIFIED_RENEWAL_QUOTA_METADATA:
      'Renewal quota tier (100GB vs Unlimited) could not be verified. Held for manual reconciliation without changing 3X-UI.',
    CONFLICTING_QUOTA_METADATA:
      'Conflicting renewal quota metadata detected. Held for manual reconciliation without changing 3X-UI.',
    CONFLICTING_SPECIAL_OFFER_QUOTA_METADATA:
      'Special Offer quota metadata conflicts with existing 100GB account. Held for manual reconciliation without changing 3X-UI.',
    CONFLICTING_PACKAGE_CATEGORY_METADATA:
      'Package category conflicts with renewal quota metadata. Held for manual reconciliation without changing 3X-UI.',
    AMBIGUOUS_QUOTA_METADATA:
      'Ambiguous renewal quota metadata detected. Held for manual reconciliation without changing 3X-UI.',
    LOCK_PERMISSION_ERROR:
      'Database lock permission error prevented safe execution. Check Supabase RPC grants.',
    LOCK_SERVICE_UNAVAILABLE:
      'Lock service temporarily unavailable. No 3X-UI changes were made; please retry shortly.',
    REQUEST_TIMEOUT_BEFORE_MUTATION:
      'Request timed out before contacting 3X-UI. No panel changes were made; safe to retry.',
  };

  if (code && mappedMessages[code]) {
    return mappedMessages[code];
  }

  const raw = String(err?.message || 'Unexpected processing error');

  // Avoid leaking raw upstream HTTP/SQL/HTML dumps directly to Telegram chat
  if (
    /<!doctype|<html|select\s+.+\s+from|insert\s+into|update\s+.+\s+set|postgres|supabase|syntax error at or near|violates check constraint|econnrefused|enotfound/i.test(
      raw
    )
  ) {
    return 'Backend or upstream service error occurred. Check server logs and admin panel before retrying.';
  }

  const redacted = raw
    .replace(/bot[0-9]+:[A-Za-z0-9_-]+/gi, 'bot[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:sb_secret|sb_publishable|sbp|sk|pk|xui|ghp|AIza)[A-Za-z0-9_-]{6,}\b/gi, '[REDACTED_KEY]')
    .replace(/\b(?:postgres(?:ql)?|mysql|redis|https?):\/\/[^\s'"<>]+/gi, '[REDACTED_URL]')
    .replace(
      /\b(?:password|passwd|secret|token|api[_-]?key|service[_-]?role[_-]?key|cookie|session|authorization)\s*[:=]\s*[^\s,;]+/gi,
      '[REDACTED_CREDENTIAL]'
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[REDACTED_EMAIL]')
    .replace(/\r?\n.*$/s, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!redacted) {
    return 'Unexpected processing error. Check admin panel and server logs.';
  }
  return redacted.slice(0, 180);
};

const sanitizeWebhookUrlForLog = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[INVALID_WEBHOOK_URL]';
  }
};

export const answerTelegramCallbackQuery = async (
  callbackQueryId: string,
  text?: string,
  showAlert = false,
  fetchFn: typeof fetch = fetch
): Promise<boolean> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !callbackQueryId) return false;

  try {
    const url = `https://api.telegram.org/bot${botToken}/answerCallbackQuery`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text ? String(text).slice(0, 195) : undefined,
        show_alert: showAlert,
      }),
    });
    const resJson: any = await response.json().catch(() => null);
    if (!response.ok || resJson?.ok === false) {
      const reason = sanitizeTelegramErrorMessage({
        message: resJson?.description || `HTTP ${response.status}`,
      });
      console.warn(
        `[TelegramService] answerCallbackQuery rejected by Telegram (http=${response.status}, error_code=${resJson?.error_code ?? 'unknown'}, reason=${reason}).`
      );
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[TelegramService] Failed to answerCallbackQuery:', sanitizeTelegramErrorMessage(err));
    return false;
  }
};

export const sendTelegramFollowUpMessage = async (
  chatId: string | number,
  text: string,
  replyToMessageId?: number,
  fetchFn: typeof fetch = fetch
): Promise<boolean> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !chatId || !text) return false;

  try {
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
    const bodyPayload: Record<string, any> = {
      chat_id: chatId,
      text: String(text).slice(0, 1000),
      disable_web_page_preview: true,
    };
    if (replyToMessageId && Number.isFinite(replyToMessageId) && replyToMessageId > 0) {
      bodyPayload.reply_to_message_id = replyToMessageId;
      bodyPayload.allow_sending_without_reply = true;
    }
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify(bodyPayload),
    });
    const resJson: any = await response.json().catch(() => null);
    if (!response.ok || resJson?.ok === false) {
      const reason = sanitizeTelegramErrorMessage({
        message: resJson?.description || `HTTP ${response.status}`,
      });
      console.warn(
        `[TelegramService] Failed to send follow-up message (http=${response.status}, reason=${reason}).`
      );
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[TelegramService] Failed to send follow-up error message:', sanitizeTelegramErrorMessage(err));
    return false;
  }
};

const removeTelegramMessageInlineKeyboard = async (
  chatId: string | number,
  messageId: number,
  fetchFn: typeof fetch = fetch
): Promise<boolean> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !chatId || !messageId) return false;

  try {
    const url = `https://api.telegram.org/bot${botToken}/editMessageReplyMarkup`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      }),
    });
    return response.ok;
  } catch {
    // Ignore if already removed
    return false;
  }
};

const buildUpdatedOrderTelegramText = (
  originalText: string | undefined,
  order: any,
  finalStatus: 'APPROVED' | 'REJECTED',
  meta?: { adminLabel?: string; uuid?: string; reason?: string; timestamp?: string }
): string => {
  const timestamp = meta?.timestamp || formatColomboTimestamp();
  const adminLabel = meta?.adminLabel || 'Authorized Admin';
  const statusSection =
    finalStatus === 'APPROVED'
      ? `Status:\n🟢 APPROVED\n✅ Processed By: ${adminLabel}${meta?.uuid ? `\n🔑 VPN UUID: ${meta.uuid}` : ''}\n🕒 Updated At: ${timestamp}`
      : `Status:\n🔴 REJECTED\n❌ Processed By: ${adminLabel}${meta?.reason ? `\n📝 Reason: ${meta.reason}` : ''}\n🕒 Updated At: ${timestamp}`;

  if (originalText && originalText.trim()) {
    const statusIndex = originalText.lastIndexOf('Status:');
    if (statusIndex !== -1) {
      return `${originalText.substring(0, statusIndex).trimEnd()}\n\n${statusSection}`;
    }
    return `${originalText.trimEnd()}\n\n━━━━━━━━━━━━━━━━━━\n\n${statusSection}`;
  }

  // Fallback reconstruction if original message text wasn't cached
  let extra: any = {};
  if (typeof order?.payment_method === 'string' && order.payment_method.startsWith('{')) {
    try {
      extra = JSON.parse(order.payment_method);
    } catch {
      extra = {};
    }
  }
  const orderId = order?.order_id || order?.id || 'N/A';
  const email = order?.email || 'N/A';
  const customerName =
    extra?.configurationName ||
    extra?.customerName ||
    (email !== 'N/A' && email.includes('@') ? email.split('@')[0] : 'Customer');
  const plan = extra?.plan || order?.package_name || 'VPN Plan';
  const priceStr = Number(order?.amount || 0).toLocaleString();

  return `🛒 FIREVPNs ORDER

━━━━━━━━━━━━━━━━━━

🆔 Order ID
${orderId}

👤 Customer
Name: ${customerName}
Email: ${email}

📦 Package
Package Name: ${plan}

💰 Package Price
LKR ${priceStr}

━━━━━━━━━━━━━━━━━━

${statusSection}`;
};

export const editTelegramOrderMessage = async (
  params: {
    chatId: string | number;
    messageId: number;
    originalText?: string;
    order?: any;
    finalStatus: 'APPROVED' | 'REJECTED';
    adminLabel?: string;
    uuid?: string;
    reason?: string;
  },
  fetchFn: typeof fetch = fetch
): Promise<boolean> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !params.chatId || !params.messageId) return false;

  const updatedText = buildUpdatedOrderTelegramText(
    params.originalText,
    params.order,
    params.finalStatus,
    {
      adminLabel: params.adminLabel,
      uuid: params.uuid,
      reason: params.reason,
      timestamp: formatColomboTimestamp(),
    }
  );

  try {
    const url = `https://api.telegram.org/bot${botToken}/editMessageText`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: params.chatId,
        message_id: params.messageId,
        text: updatedText,
        reply_markup: { inline_keyboard: [] },
      }),
    });

    const resJson: any = await response.json().catch(() => null);
    if (!response.ok || resJson?.ok === false) {
      const desc = String(resJson?.description || '');
      if (desc.toLowerCase().includes('message is not modified')) {
        return true;
      }
      console.warn(
        `[TelegramService] editTelegramOrderMessage rejected (http=${response.status}, reason=${sanitizeTelegramErrorMessage({ message: desc || `HTTP ${response.status}` })}).`
      );
      // Ensure inline buttons are still removed even if editMessageText had a minor warning
      await removeTelegramMessageInlineKeyboard(params.chatId, params.messageId, fetchFn);
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[TelegramService] Failed to editTelegramOrderMessage:', sanitizeTelegramErrorMessage(err));
    await removeTelegramMessageInlineKeyboard(params.chatId, params.messageId, fetchFn);
    return false;
  }
};

export const syncOrderTelegramInlineMessage = async (
  orderIdentifier: string,
  finalStatus: 'APPROVED' | 'REJECTED',
  meta?: { adminLabel?: string; uuid?: string; reason?: string }
): Promise<void> => {
  if (!orderIdentifier) return;
  const cleanId = String(orderIdentifier).trim();
  let cached = orderTelegramMessageCache.get(cleanId);
  let orderRow: any = null;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
  try {
    if (isUuid) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('*')
        .or(`id.eq.${cleanId},order_id.eq.${cleanId}`)
        .maybeSingle();
      orderRow = data;
    } else {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('*')
        .eq('order_id', cleanId)
        .maybeSingle();
      orderRow = data;
    }
  } catch {
    // Ignore DB lookup failure during sync
  }

  if (!cached && orderRow) {
    cached =
      orderTelegramMessageCache.get(String(orderRow.id || '')) ||
      orderTelegramMessageCache.get(String(orderRow.order_id || ''));

    // Primary durable lookup: notification_dispatches table (keeps orders.payment_method untouched)
    if (!cached) {
      try {
        const refCandidates = [String(orderRow.id || '').trim(), String(orderRow.order_id || '').trim()].filter(Boolean);
        for (const ref of refCandidates) {
          const { data: dispatchRow } = await supabaseAdmin
            .from('notification_dispatches')
            .select('chat_id, message_id')
            .eq('channel', 'telegram')
            .eq('event_type', 'order_created')
            .eq('reference_id', ref)
            .maybeSingle();
          if (dispatchRow?.chat_id && dispatchRow?.message_id) {
            cached = {
              chatId: String(dispatchRow.chat_id),
              messageId: Number(dispatchRow.message_id),
              text: '',
            };
            break;
          }
        }
      } catch {
        // Ignore if notification_dispatches table is not migrated yet
      }
    }

    // Read-only backward-compatible fallback for pre-migration orders that already stored tg_chat_id
    if (!cached && typeof orderRow.payment_method === 'string' && orderRow.payment_method.startsWith('{')) {
      try {
        const extra = JSON.parse(orderRow.payment_method);
        if (extra?.tg_chat_id && extra?.tg_message_id) {
          cached = {
            chatId: String(extra.tg_chat_id),
            messageId: Number(extra.tg_message_id),
            text: '',
          };
        }
      } catch {
        // Ignore parse error
      }
    }
  }

  if (!cached || !cached.chatId || !cached.messageId) return;

  await editTelegramOrderMessage({
    chatId: cached.chatId,
    messageId: cached.messageId,
    originalText: cached.text || undefined,
    order: orderRow,
    finalStatus,
    adminLabel: meta?.adminLabel,
    uuid: meta?.uuid || orderRow?.client_uuid,
    reason: meta?.reason,
  });
};

const buildUpdatedRenewTelegramText = (
  originalText: string | undefined,
  renewRow: any,
  finalStatus: 'APPROVED' | 'REJECTED',
  meta?: { adminLabel?: string; uuid?: string; newExpiry?: string; reason?: string; timestamp?: string }
): string => {
  const timestamp = meta?.timestamp || formatColomboTimestamp();
  const adminLabel = meta?.adminLabel || 'Authorized Admin';
  const statusSection =
    finalStatus === 'APPROVED'
      ? `Status:\n🟢 APPROVED\n✅ Processed By: ${adminLabel}${meta?.uuid ? `\n🔑 VPN UUID: ${meta.uuid}` : ''}${
          meta?.newExpiry ? `\n📆 New Expiry: ${formatDateTime(meta.newExpiry)}` : ''
        }\n🕒 Updated At: ${timestamp}`
      : `Status:\n🔴 REJECTED\n❌ Processed By: ${adminLabel}${meta?.reason ? `\n📝 Reason: ${meta.reason}` : ''}\n🕒 Updated At: ${timestamp}`;

  if (originalText && originalText.trim()) {
    const statusIndex = originalText.lastIndexOf('Status:');
    if (statusIndex !== -1) {
      return `${originalText.substring(0, statusIndex).trimEnd()}\n\n${statusSection}`;
    }
    return `${originalText.trimEnd()}\n\n━━━━━━━━━━━━━━━━━━\n\n${statusSection}`;
  }

  const reqId = renewRow?.id || 'N/A';
  const email = renewRow?.user_email || renewRow?.email || 'N/A';
  const plan = renewRow?.plan_name || renewRow?.plan || 'VPN Plan';
  const amount = Number(renewRow?.amount || 0).toLocaleString();

  return `🔔 FIREVPNs

Renewal Request

🆔 Request ID:
${reqId}

👤 Customer:
${email}

📦 Plan:
${plan}

💰 Amount:
LKR ${amount}

${statusSection}`;
};

export const editTelegramRenewMessage = async (
  params: {
    chatId: string | number;
    messageId: number;
    originalText?: string;
    renewRow?: any;
    finalStatus: 'APPROVED' | 'REJECTED';
    adminLabel?: string;
    uuid?: string;
    newExpiry?: string;
    reason?: string;
  },
  fetchFn: typeof fetch = fetch
): Promise<boolean> => {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !params.chatId || !params.messageId) return false;

  const updatedText = buildUpdatedRenewTelegramText(
    params.originalText,
    params.renewRow,
    params.finalStatus,
    {
      adminLabel: params.adminLabel,
      uuid: params.uuid,
      newExpiry: params.newExpiry,
      reason: params.reason,
      timestamp: formatColomboTimestamp(),
    }
  );

  try {
    const url = `https://api.telegram.org/bot${botToken}/editMessageText`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        chat_id: params.chatId,
        message_id: params.messageId,
        text: updatedText,
        reply_markup: { inline_keyboard: [] },
      }),
    });

    const resJson: any = await response.json().catch(() => null);
    if (!response.ok || resJson?.ok === false) {
      const desc = String(resJson?.description || '');
      if (desc.toLowerCase().includes('message is not modified')) {
        return true;
      }
      console.warn(
        `[TelegramService] editTelegramRenewMessage rejected (http=${response.status}, reason=${sanitizeTelegramErrorMessage({ message: desc || `HTTP ${response.status}` })}).`
      );
      await removeTelegramMessageInlineKeyboard(params.chatId, params.messageId, fetchFn);
      return false;
    }
    return true;
  } catch (err: any) {
    console.warn('[TelegramService] Failed to editTelegramRenewMessage:', sanitizeTelegramErrorMessage(err));
    await removeTelegramMessageInlineKeyboard(params.chatId, params.messageId, fetchFn);
    return false;
  }
};

export const syncRenewTelegramInlineMessage = async (
  requestId: string,
  finalStatus: 'APPROVED' | 'REJECTED',
  meta?: { adminLabel?: string; uuid?: string; newExpiry?: string; reason?: string }
): Promise<void> => {
  if (!requestId) return;
  const cleanId = String(requestId).trim();
  let cached = renewTelegramMessageCache.get(cleanId);
  let renewRow: any = null;

  try {
    const { data } = await supabaseAdmin
      .from('renew_requests')
      .select('*')
      .eq('id', cleanId)
      .maybeSingle();
    renewRow = data;
  } catch {
    // Ignore DB lookup failure during sync
  }

  if (!cached) {
    try {
      const { data: dispatchRow } = await supabaseAdmin
        .from('notification_dispatches')
        .select('chat_id, message_id')
        .eq('channel', 'telegram')
        .eq('event_type', 'renew_created')
        .eq('reference_id', cleanId)
        .maybeSingle();
      if (dispatchRow?.chat_id && dispatchRow?.message_id) {
        cached = {
          chatId: String(dispatchRow.chat_id),
          messageId: Number(dispatchRow.message_id),
          text: '',
        };
      }
    } catch {
      // Ignore if notification_dispatches table is not migrated yet
    }
  }

  if (!cached || !cached.chatId || !cached.messageId) return;

  await editTelegramRenewMessage({
    chatId: cached.chatId,
    messageId: cached.messageId,
    originalText: cached.text || undefined,
    renewRow,
    finalStatus,
    adminLabel: meta?.adminLabel,
    uuid: meta?.uuid,
    newExpiry: meta?.newExpiry,
    reason: meta?.reason,
  });
};

/**
 * Verifies whether a Telegram user ID is an authorized FIREVPNs administrator.
 * Checks TELEGRAM_ADMIN_IDS, TELEGRAM_ADMIN_ID, and TELEGRAM_CHAT_ID.
 * If TELEGRAM_CHAT_ID is a group/supergroup chat (negative ID) and no explicit TELEGRAM_ADMIN_IDS
 * list is provided, verifies that the callback came from that group chat AND that the user is
 * a 'creator' or 'administrator' of that chat via Telegram's getChatMember API.
 */
export const verifyTelegramAdminAuthorization = async (
  fromUserId: string | number | undefined,
  messageChatId?: string | number | undefined,
  fetchFn: typeof fetch = fetch
): Promise<{ authorized: boolean; reason?: string }> => {
  if (fromUserId === undefined || fromUserId === null || String(fromUserId).trim() === '') {
    return { authorized: false, reason: 'Missing Telegram user ID' };
  }

  const normalizedUserId = String(fromUserId).trim();
  const normalizedMessageChatId = messageChatId !== undefined && messageChatId !== null ? String(messageChatId).trim() : '';
  const configuredChatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  const rawAdminIdsEnv = [
    process.env.TELEGRAM_ADMIN_IDS || '',
    process.env.TELEGRAM_ADMIN_ID || '',
  ]
    .join(',')
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter(Boolean);

  const allowedUserIds = new Set<string>(rawAdminIdsEnv);

  // If TELEGRAM_CHAT_ID is a positive integer, it represents the admin's direct Telegram user ID
  if (configuredChatId && !configuredChatId.startsWith('-')) {
    allowedUserIds.add(configuredChatId);
  }

  if (allowedUserIds.has(normalizedUserId)) {
    return { authorized: true };
  }

  // If explicit TELEGRAM_ADMIN_IDS were configured and user is not in them, deny immediately
  if (rawAdminIdsEnv.length > 0) {
    return {
      authorized: false,
      reason: `Telegram user ${normalizedUserId} is not in TELEGRAM_ADMIN_IDS`,
    };
  }

  // If TELEGRAM_CHAT_ID is a negative group/channel ID and no explicit TELEGRAM_ADMIN_IDS are set,
  // verify the callback originated in TELEGRAM_CHAT_ID and the user is a chat administrator/creator.
  if (
    configuredChatId &&
    configuredChatId.startsWith('-') &&
    normalizedMessageChatId === configuredChatId
  ) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return { authorized: false, reason: 'Bot token unavailable for group admin check' };
    }
    try {
      const url = `https://api.telegram.org/bot${botToken}/getChatMember`;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({
          chat_id: configuredChatId,
          user_id: Number(normalizedUserId),
        }),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => null);
        const memberStatus = String(json?.result?.status || '').toLowerCase();
        if (memberStatus === 'creator' || memberStatus === 'administrator') {
          return { authorized: true };
        }
        console.warn(
          `[TelegramService] getChatMember denied user ${normalizedUserId} in configured admin chat (member_status=${memberStatus || 'unknown'}).`
        );
      } else {
        console.warn(
          `[TelegramService] getChatMember returned HTTP ${res.status} while verifying user ${normalizedUserId}.`
        );
      }
    } catch (err: any) {
      console.warn('[TelegramService] getChatMember verification error:', sanitizeTelegramErrorMessage(err));
    }
  }

  return {
    authorized: false,
    reason: `Telegram user ${normalizedUserId} is not an authorized administrator`,
  };
};

const fetchOrderFromSupabaseForTelegram = async (
  rawOrderId: string,
  dbClient: any = supabaseAdmin
): Promise<any | null> => {
  const cleanId = String(rawOrderId || '').trim();
  if (!cleanId) return null;

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
  if (isUuid) {
    const { data, error } = await dbClient
      .from('orders')
      .select('*')
      .or(`id.eq.${cleanId},order_id.eq.${cleanId}`)
      .maybeSingle();
    if (error) {
      throw error;
    }
    if (data) return data;
  }

  const { data: byOrderId, error: byOrderIdErr } = await dbClient
    .from('orders')
    .select('*')
    .eq('order_id', cleanId)
    .maybeSingle();

  if (byOrderIdErr) {
    throw byOrderIdErr;
  }

  return byOrderId || null;
};

export interface HandleTelegramCallbackQueryDeps {
  dbClient?: any;
  fetchFn?: typeof fetch;
  verifyAdminFn?: (fromUserId: any, messageChatId: any) => Promise<{ authorized: boolean; reason?: string }>;
  answerCallbackFn?: (callbackQueryId: string, text?: string, showAlert?: boolean) => Promise<boolean | void>;
  sendFollowUpFn?: (chatId: string | number, text: string, replyToMessageId?: number) => Promise<boolean | void>;
  editRenewMessageFn?: (params: Parameters<typeof editTelegramRenewMessage>[0]) => Promise<boolean | void>;
  editOrderMessageFn?: (params: Parameters<typeof editTelegramOrderMessage>[0]) => Promise<boolean | void>;
  removeInlineKeyboardFn?: (chatId: string | number, messageId: number) => Promise<boolean | void>;
  executeRenewalApprovalFn?: (requestId: string, options?: any) => Promise<any>;
  executeRenewalRejectionFn?: (requestId: string, reason?: string, options?: any) => Promise<any>;
  executeOrderApprovalFn?: (orderId: string, inboundId?: any, options?: any) => Promise<any>;
  executeOrderRejectionFn?: (orderId: string, reason?: string, options?: any) => Promise<any>;
}

export const handleTelegramCallbackQuery = async (
  callbackQuery: any,
  deps?: HandleTelegramCallbackQueryDeps
): Promise<void> => {
  if (!callbackQuery || !callbackQuery.id) return;

  const dbClient = deps?.dbClient || supabaseAdmin;
  const fetchFn = deps?.fetchFn || fetch;
  const verifyAdminFn =
    deps?.verifyAdminFn ||
    ((uid: any, cid: any) => verifyTelegramAdminAuthorization(uid, cid, fetchFn));
  const rawAnswerCallback =
    deps?.answerCallbackFn ||
    ((qid: string, text?: string, showAlert = false) =>
      answerTelegramCallbackQuery(qid, text, showAlert, fetchFn));
  const safeAnswerCallback = async (
    qid: string,
    text?: string,
    showAlert = false
  ): Promise<boolean> => {
    try {
      const ackRes = await rawAnswerCallback(qid, text, showAlert);
      return ackRes !== false;
    } catch (ackErr: any) {
      console.warn(
        '[TelegramService] answerCallback helper threw:',
        sanitizeTelegramErrorMessage(ackErr)
      );
      return false;
    }
  };
  const sendFollowUp = async (
    chatId: string | number,
    text: string,
    replyToMessageId?: number
  ): Promise<boolean> => {
    try {
      const res = deps?.sendFollowUpFn
        ? await deps.sendFollowUpFn(chatId, text, replyToMessageId)
        : await sendTelegramFollowUpMessage(chatId, text, replyToMessageId, fetchFn);
      return res !== false;
    } catch (followErr: any) {
      console.warn(
        '[TelegramService] sendFollowUp helper threw:',
        sanitizeTelegramErrorMessage(followErr)
      );
      return false;
    }
  };
  const editRenewMsg = async (
    params: Parameters<typeof editTelegramRenewMessage>[0]
  ): Promise<boolean> => {
    try {
      const res = deps?.editRenewMessageFn
        ? await deps.editRenewMessageFn(params)
        : await editTelegramRenewMessage(params, fetchFn);
      return res !== false;
    } catch (editErr: any) {
      console.warn(
        '[TelegramService] editRenewMsg helper threw:',
        sanitizeTelegramErrorMessage(editErr)
      );
      return false;
    }
  };
  const editOrderMsg = async (
    params: Parameters<typeof editTelegramOrderMessage>[0]
  ): Promise<boolean> => {
    try {
      const res = deps?.editOrderMessageFn
        ? await deps.editOrderMessageFn(params)
        : await editTelegramOrderMessage(params, fetchFn);
      return res !== false;
    } catch (editErr: any) {
      console.warn(
        '[TelegramService] editOrderMsg helper threw:',
        sanitizeTelegramErrorMessage(editErr)
      );
      return false;
    }
  };
  const removeInlineKeyboard = async (
    chatId: string | number,
    messageId: number
  ): Promise<boolean> => {
    try {
      const res = deps?.removeInlineKeyboardFn
        ? await deps.removeInlineKeyboardFn(chatId, messageId)
        : await removeTelegramMessageInlineKeyboard(chatId, messageId, fetchFn);
      return res !== false;
    } catch {
      return false;
    }
  };

  const callbackQueryId = String(callbackQuery.id);
  const fromUser = callbackQuery.from || {};
  const fromUserId = fromUser.id;
  const fromUsername =
    fromUser.username
      ? `@${fromUser.username}`
      : [fromUser.first_name, fromUser.last_name].filter(Boolean).join(' ') || String(fromUserId || 'Admin');
  const message = callbackQuery.message || {};
  const messageId = Number(message.message_id || 0);
  const messageChatId = message?.chat?.id;
  const originalMessageText = typeof message.text === 'string' ? message.text : undefined;
  const rawCallbackData = String(callbackQuery.data || '').trim();
  const timestamp = new Date().toISOString();

  // Parse callback_data: "approve_order:<orderId>", "reject_order:<orderId>", "approve_renew:<requestId>", "reject_renew:<requestId>"
  // Also preserves legacy "approve:<orderId>" and "reject:<orderId>" notification buttons.
  const match = rawCallbackData.match(
    /^(approve_order|reject_order|approve_renew|reject_renew|approve|reject):([A-Za-z0-9_-]{1,50})$/
  );
  if (!match) {
    console.warn(
      `[TelegramService] Ignored malformed callback_query (fromUserId=${fromUserId ?? 'unknown'}, chatId=${messageChatId ?? 'unknown'}, messageId=${messageId || 0}).`
    );
    logTelegramAdminAction({
      adminId: fromUserId || 'unknown',
      adminUsername: fromUsername,
      orderId: rawCallbackData || 'invalid',
      action: 'INVALID_CALLBACK',
      outcome: 'IGNORED_MALFORMED_CALLBACK_DATA',
      timestamp,
    });
    await safeAnswerCallback(callbackQueryId, '⚠️ Unsupported or invalid button action.', true);
    return;
  }

  const rawVerb = match[1];
  const isRenewCallback = rawVerb === 'approve_renew' || rawVerb === 'reject_renew';
  const actionVerb = isRenewCallback
    ? rawVerb === 'approve_renew'
      ? 'APPROVE_RENEW'
      : 'REJECT_RENEW'
    : rawVerb.startsWith('approve')
      ? 'APPROVE_ORDER'
      : 'REJECT_ORDER';
  const targetOrderId = match[2].trim();

  console.log(
    `[TelegramService] Received callback_query (action=${actionVerb}, verb=${rawVerb}, target=${targetOrderId}, fromUserId=${fromUserId ?? 'unknown'}, chatId=${messageChatId ?? 'unknown'}, messageId=${messageId || 0}).`
  );

  // 1. Verify Admin Authorization FIRST before trusting ID or performing any DB query
  const authCheck = await verifyAdminFn(fromUserId, messageChatId);
  if (!authCheck.authorized) {
    const sanitizedAuthReason = sanitizeTelegramErrorMessage({
      message: authCheck.reason || 'Unauthorized user',
    });
    console.warn(
      `[TelegramService] Callback authorization denied (action=${actionVerb}, target=${targetOrderId}, fromUserId=${fromUserId ?? 'unknown'}, chatId=${messageChatId ?? 'unknown'}, reason=${sanitizedAuthReason}).`
    );
    logTelegramAdminAction({
      adminId: fromUserId || 'unknown',
      adminUsername: fromUsername,
      orderId: targetOrderId,
      action: 'UNAUTHORIZED_ATTEMPT',
      outcome: `DENIED: ${authCheck.reason || 'Unauthorized user'}`,
      timestamp,
    });
    await safeAnswerCallback(
      callbackQueryId,
      '⛔ Unauthorized: Only authorized FIREVPNs administrators can approve or reject orders and renewals.',
      true
    );
    return;
  }

  // 2. Prevent duplicate concurrent processing on rapid double-clicks
  if (inFlightTelegramOrderActions.has(targetOrderId)) {
    await safeAnswerCallback(
      callbackQueryId,
      '⏳ This request is currently being processed. Please wait...',
      false
    );
    return;
  }

  inFlightTelegramOrderActions.add(targetOrderId);
  let lockedDbId = '';
  let lockedCanonicalOrderId = '';
  let initialProcessingAckAttempted = false;

  try {
    if (isRenewCallback) {
      const { data: renewRow, error: renewFetchErr } = await dbClient
        .from('renew_requests')
        .select('*')
        .eq('id', targetOrderId)
        .maybeSingle();

      if (renewFetchErr) {
        throw renewFetchErr;
      }

      if (!renewRow) {
        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: targetOrderId,
          action: actionVerb,
          outcome: 'RENEW_REQUEST_NOT_FOUND',
          timestamp,
        });
        const ackOk = await safeAnswerCallback(
          callbackQueryId,
          `⚠️ Renewal request "${targetOrderId}" no longer exists in the database.`,
          true
        );
        if (!ackOk && messageChatId) {
          await sendFollowUp(
            messageChatId,
            `⚠️ Renewal request #${targetOrderId} no longer exists in the database.`,
            messageId > 0 ? messageId : undefined
          );
        }
        if (messageChatId && messageId) {
          await removeInlineKeyboard(messageChatId, messageId);
        }
        return;
      }

      lockedDbId = String(renewRow.id || targetOrderId);
      lockedCanonicalOrderId = lockedDbId;

      const statusLower = String(renewRow.status || '').toLowerCase().trim();
      if (statusLower === 'approved') {
        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: lockedCanonicalOrderId,
          action: actionVerb,
          outcome: 'SKIPPED_ALREADY_APPROVED',
          timestamp,
        });
        const ackOk = await safeAnswerCallback(
          callbackQueryId,
          `ℹ️ Renewal #${lockedCanonicalOrderId} has already been APPROVED.`,
          true
        );
        const editedOk =
          messageChatId && messageId
            ? await editRenewMsg({
                chatId: messageChatId,
                messageId,
                originalText: originalMessageText,
                renewRow,
                finalStatus: 'APPROVED',
                adminLabel: 'Already Approved',
              })
            : false;
        if (!ackOk && !editedOk && messageChatId) {
          await sendFollowUp(
            messageChatId,
            `ℹ️ Renewal #${lockedCanonicalOrderId} has already been APPROVED.`,
            messageId > 0 ? messageId : undefined
          );
        }
        return;
      }

      if (statusLower === 'rejected') {
        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: lockedCanonicalOrderId,
          action: actionVerb,
          outcome: 'SKIPPED_ALREADY_REJECTED',
          timestamp,
        });
        const ackOk = await safeAnswerCallback(
          callbackQueryId,
          `ℹ️ Renewal #${lockedCanonicalOrderId} has already been REJECTED.`,
          true
        );
        const editedOk =
          messageChatId && messageId
            ? await editRenewMsg({
                chatId: messageChatId,
                messageId,
                originalText: originalMessageText,
                renewRow,
                finalStatus: 'REJECTED',
                adminLabel: 'Already Rejected',
              })
            : false;
        if (!ackOk && !editedOk && messageChatId) {
          await sendFollowUp(
            messageChatId,
            `ℹ️ Renewal #${lockedCanonicalOrderId} has already been REJECTED.`,
            messageId > 0 ? messageId : undefined
          );
        }
        return;
      }

      const adminDisplayLabel = `${fromUsername} (ID: ${fromUserId})`;

      if (actionVerb === 'APPROVE_RENEW') {
        initialProcessingAckAttempted = true;
        await safeAnswerCallback(
          callbackQueryId,
          `⏳ Approving renewal #${lockedCanonicalOrderId}...`,
          false
        );

        const executeRenewalApprovalFn =
          deps?.executeRenewalApprovalFn ||
          (await import('../controllers/renewController.js')).executeRenewalApproval;
        const result = await executeRenewalApprovalFn(renewRow.id, {
          adminLabel: `Telegram Admin ${adminDisplayLabel}`,
          dbClient,
        });

        const editedOk =
          messageChatId && messageId
            ? await editRenewMsg({
                chatId: messageChatId,
                messageId,
                originalText: originalMessageText,
                renewRow,
                finalStatus: 'APPROVED',
                adminLabel: `Telegram Admin ${adminDisplayLabel}`,
                uuid: result?.uuid,
                newExpiry: result?.newExpiryIso,
              })
            : false;

        if (!editedOk && messageChatId) {
          await sendFollowUp(
            messageChatId,
            `✅ Renewal #${lockedCanonicalOrderId} APPROVED by Telegram Admin ${adminDisplayLabel}${result?.uuid ? `\n🔑 VPN UUID: ${result.uuid}` : ''}`,
            messageId > 0 ? messageId : undefined
          );
        }

        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: lockedCanonicalOrderId,
          action: 'APPROVE_RENEW',
          outcome: `SUCCESS (uuid=${result?.uuid || 'N/A'})`,
          timestamp,
        });
      } else {
        initialProcessingAckAttempted = true;
        await safeAnswerCallback(
          callbackQueryId,
          `⏳ Rejecting renewal #${lockedCanonicalOrderId}...`,
          false
        );

        const executeRenewalRejectionFn =
          deps?.executeRenewalRejectionFn ||
          (await import('../controllers/renewController.js')).executeRenewalRejection;
        await executeRenewalRejectionFn(renewRow.id, 'Rejected by Admin via Telegram', {
          adminLabel: `Telegram Admin ${adminDisplayLabel}`,
          dbClient,
        });

        const editedOk =
          messageChatId && messageId
            ? await editRenewMsg({
                chatId: messageChatId,
                messageId,
                originalText: originalMessageText,
                renewRow,
                finalStatus: 'REJECTED',
                adminLabel: `Telegram Admin ${adminDisplayLabel}`,
                reason: 'Rejected by Admin via Telegram',
              })
            : false;

        if (!editedOk && messageChatId) {
          await sendFollowUp(
            messageChatId,
            `❌ Renewal #${lockedCanonicalOrderId} REJECTED by Telegram Admin ${adminDisplayLabel}`,
            messageId > 0 ? messageId : undefined
          );
        }

        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: lockedCanonicalOrderId,
          action: 'REJECT_RENEW',
          outcome: 'SUCCESS',
          timestamp,
        });
      }
      return;
    }

    // 3. Verify that the order exists in Supabase using the verified database client
    const order = await fetchOrderFromSupabaseForTelegram(targetOrderId, dbClient);
    if (!order) {
      logTelegramAdminAction({
        adminId: fromUserId,
        adminUsername: fromUsername,
        orderId: targetOrderId,
        action: actionVerb,
        outcome: 'ORDER_NOT_FOUND',
        timestamp,
      });
      const ackOk = await safeAnswerCallback(
        callbackQueryId,
        `⚠️ Order "${targetOrderId}" no longer exists in the database.`,
        true
      );
      if (!ackOk && messageChatId) {
        await sendFollowUp(
          messageChatId,
          `⚠️ Order #${targetOrderId} no longer exists in the database.`,
          messageId > 0 ? messageId : undefined
        );
      }
      if (messageChatId && messageId) {
        await removeInlineKeyboard(messageChatId, messageId);
      }
      return;
    }

    lockedDbId = String(order.id || '');
    lockedCanonicalOrderId = String(order.order_id || order.id || targetOrderId);

    if (
      (lockedDbId && lockedDbId !== targetOrderId && inFlightTelegramOrderActions.has(lockedDbId)) ||
      (lockedCanonicalOrderId &&
        lockedCanonicalOrderId !== targetOrderId &&
        inFlightTelegramOrderActions.has(lockedCanonicalOrderId))
    ) {
      await safeAnswerCallback(
        callbackQueryId,
        '⏳ This order is currently being processed. Please wait...',
        false
      );
      return;
    }

    if (lockedDbId) inFlightTelegramOrderActions.add(lockedDbId);
    if (lockedCanonicalOrderId) inFlightTelegramOrderActions.add(lockedCanonicalOrderId);

    // 4. Verify that the order is still pending and has not already been approved, rejected, or expired
    const statusLower = String(order.status || '').toLowerCase().trim();
    const paymentStatusLower = String(order.payment_status || '').toLowerCase().trim();

    // Check if an active VPN configuration already exists for this order to prevent duplicate provisioning
    let existingVpnConfig: any = null;
    try {
      const { data: cfgData } = await dbClient
        .from('vpn_configs')
        .select('id, uuid, vless_link, vless_url, status')
        .eq('order_id', order.id)
        .maybeSingle();
      existingVpnConfig = cfgData;
    } catch {
      // Ignore lookup warning
    }

    // An order is only considered already approved when its order status or payment_status is approved/completed/paid.
    // Provisionally activated orders have vless_url and vpn_configs while status='pending' and payment_status='Pending Verification',
    // and MUST remain actionable by Telegram Approve / Reject buttons.
    const isAlreadyApproved =
      statusLower === 'completed' ||
      statusLower === 'active' ||
      statusLower === 'approved' ||
      paymentStatusLower === 'paid' ||
      paymentStatusLower === 'approved' ||
      paymentStatusLower === 'verified';

    if (isAlreadyApproved) {
      logTelegramAdminAction({
        adminId: fromUserId,
        adminUsername: fromUsername,
        orderId: lockedCanonicalOrderId,
        action: actionVerb,
        outcome: 'SKIPPED_ALREADY_APPROVED',
        timestamp,
      });
      const ackOk = await safeAnswerCallback(
        callbackQueryId,
        `ℹ️ Order #${lockedCanonicalOrderId} has already been APPROVED.`,
        true
      );
      const editedOk =
        messageChatId && messageId
          ? await editOrderMsg({
              chatId: messageChatId,
              messageId,
              originalText: originalMessageText,
              order,
              finalStatus: 'APPROVED',
              adminLabel: 'Already Approved',
              uuid: order.client_uuid || existingVpnConfig?.uuid,
            })
          : false;
      if (!ackOk && !editedOk && messageChatId) {
        await sendFollowUp(
          messageChatId,
          `ℹ️ Order #${lockedCanonicalOrderId} has already been APPROVED.`,
          messageId > 0 ? messageId : undefined
        );
      }
      return;
    }

    const isAlreadyRejectedOrExpired =
      statusLower === 'rejected' ||
      statusLower === 'cancelled' ||
      statusLower === 'expired' ||
      paymentStatusLower === 'rejected' ||
      paymentStatusLower === 'cancelled';

    if (isAlreadyRejectedOrExpired) {
      const label = statusLower === 'expired' ? 'EXPIRED' : 'REJECTED';
      logTelegramAdminAction({
        adminId: fromUserId,
        adminUsername: fromUsername,
        orderId: lockedCanonicalOrderId,
        action: actionVerb,
        outcome: `SKIPPED_ALREADY_${label}`,
        timestamp,
      });
      const ackOk = await safeAnswerCallback(
        callbackQueryId,
        `ℹ️ Order #${lockedCanonicalOrderId} has already been ${label}.`,
        true
      );
      const editedOk =
        messageChatId && messageId
          ? await editOrderMsg({
              chatId: messageChatId,
              messageId,
              originalText: originalMessageText,
              order,
              finalStatus: 'REJECTED',
              adminLabel: `Already ${label}`,
            })
          : false;
      if (!ackOk && !editedOk && messageChatId) {
        await sendFollowUp(
          messageChatId,
          `ℹ️ Order #${lockedCanonicalOrderId} has already been ${label}.`,
          messageId > 0 ? messageId : undefined
        );
      }
      return;
    }

    const adminDisplayLabel = `${fromUsername} (ID: ${fromUserId})`;

    // 5. Execute Approve Order or Reject Order using existing backend workflow
    if (actionVerb === 'APPROVE_ORDER') {
      // Answer callback query promptly so Telegram button stops spinning during 3X-UI provisioning
      initialProcessingAckAttempted = true;
      await safeAnswerCallback(
        callbackQueryId,
        `⏳ Approving order #${lockedCanonicalOrderId} & provisioning VPN...`,
        false
      );

      const executeOrderApprovalFn =
        deps?.executeOrderApprovalFn ||
        (await import('../controllers/adminController.js')).executeOrderApproval;
      const result = await executeOrderApprovalFn(order.id, undefined, {
        adminLabel: `Telegram Admin ${adminDisplayLabel}`,
        dbClient,
      });

      if (result?.deduplicated) {
        logTelegramAdminAction({
          adminId: fromUserId,
          adminUsername: fromUsername,
          orderId: lockedCanonicalOrderId,
          action: 'APPROVE_ORDER',
          outcome: 'DEDUPLICATED_IN_PROGRESS',
          timestamp,
        });
        if (messageChatId) {
          await sendFollowUp(
            messageChatId,
            `⏳ Order #${lockedCanonicalOrderId} approval is already in progress. Please check the admin panel or wait for the status update.`,
            messageId > 0 ? messageId : undefined
          );
        }
        return;
      }

      const editedOk =
        messageChatId && messageId
          ? await editOrderMsg({
              chatId: messageChatId,
              messageId,
              originalText: originalMessageText,
              order,
              finalStatus: 'APPROVED',
              adminLabel: `Telegram Admin ${adminDisplayLabel}`,
              uuid: result?.uuid || order.client_uuid,
            })
          : false;

      if (!editedOk && messageChatId) {
        await sendFollowUp(
          messageChatId,
          `✅ Order #${lockedCanonicalOrderId} APPROVED by Telegram Admin ${adminDisplayLabel}${result?.uuid || order.client_uuid ? `\n🔑 VPN UUID: ${result?.uuid || order.client_uuid}` : ''}`,
          messageId > 0 ? messageId : undefined
        );
      }

      logTelegramAdminAction({
        adminId: fromUserId,
        adminUsername: fromUsername,
        orderId: lockedCanonicalOrderId,
        action: 'APPROVE_ORDER',
        outcome: `SUCCESS (uuid=${result?.uuid || 'N/A'})`,
        timestamp,
      });
    } else {
      // REJECT_ORDER — acknowledge promptly BEFORE potentially slow 3X-UI revocation & read-back verification
      initialProcessingAckAttempted = true;
      await safeAnswerCallback(
        callbackQueryId,
        `⏳ Rejecting order #${lockedCanonicalOrderId}...`,
        false
      );

      const executeOrderRejectionFn =
        deps?.executeOrderRejectionFn ||
        (await import('../controllers/adminController.js')).executeOrderRejection;
      await executeOrderRejectionFn(order.id, 'Rejected by Admin via Telegram', {
        adminLabel: `Telegram Admin ${adminDisplayLabel}`,
        dbClient,
      });

      const editedOk =
        messageChatId && messageId
          ? await editOrderMsg({
              chatId: messageChatId,
              messageId,
              originalText: originalMessageText,
              order,
              finalStatus: 'REJECTED',
              adminLabel: `Telegram Admin ${adminDisplayLabel}`,
              reason: 'Rejected by Admin via Telegram',
            })
          : false;

      if (!editedOk && messageChatId) {
        await sendFollowUp(
          messageChatId,
          `❌ Order #${lockedCanonicalOrderId} REJECTED by Telegram Admin ${adminDisplayLabel}`,
          messageId > 0 ? messageId : undefined
        );
      }

      logTelegramAdminAction({
        adminId: fromUserId,
        adminUsername: fromUsername,
        orderId: lockedCanonicalOrderId,
        action: 'REJECT_ORDER',
        outcome: 'SUCCESS',
        timestamp,
      });
    }
  } catch (err: any) {
    const safeErrorMessage = sanitizeTelegramErrorMessage(err);

    logTelegramAdminAction({
      adminId: fromUserId || 'unknown',
      adminUsername: fromUsername,
      orderId: lockedCanonicalOrderId || targetOrderId,
      action: actionVerb,
      outcome: `ERROR: ${safeErrorMessage}`,
      timestamp,
    });

    const actionTitle =
      actionVerb === 'APPROVE_RENEW'
        ? 'Renewal Approval'
        : actionVerb === 'REJECT_RENEW'
        ? 'Renewal Rejection'
        : actionVerb === 'APPROVE_ORDER'
        ? 'Order Approval'
        : 'Order Rejection';
    const targetRef = lockedCanonicalOrderId || targetOrderId;

    let errorDeliveredViaCallback = false;
    if (!initialProcessingAckAttempted) {
      errorDeliveredViaCallback = await safeAnswerCallback(
        callbackQueryId,
        `⚠️ Action failed: ${safeErrorMessage}`,
        true
      );
    }

    // If callback was already answered with a processing indicator OR the callback ack failed/expired,
    // send a clear sanitized follow-up error reply so failure feedback is never silently suppressed.
    if (!errorDeliveredViaCallback && messageChatId) {
      await sendFollowUp(
        messageChatId,
        `⚠️ ${actionTitle} Failed (#${targetRef})\nReason: ${safeErrorMessage}`,
        messageId > 0 ? messageId : undefined
      );
    }
  } finally {
    inFlightTelegramOrderActions.delete(targetOrderId);
    if (lockedDbId) inFlightTelegramOrderActions.delete(lockedDbId);
    if (lockedCanonicalOrderId) inFlightTelegramOrderActions.delete(lockedCanonicalOrderId);
  }
};

export const handleTelegramUpdate = async (
  update: any,
  deps?: HandleTelegramCallbackQueryDeps
): Promise<void> => {
  if (!update || typeof update !== 'object') return;
  if (update.callback_query) {
    await handleTelegramCallbackQuery(update.callback_query, deps);
  }
};

let telegramPollingInitialized = false;
let lastTelegramUpdateOffset = 0;
let lastTelegram409LogAt = 0;
let lastTelegramPollErrorLogAt = 0;

/**
 * Starts a resilient background polling worker for Telegram callback_query events
 * when TELEGRAM_BOT_TOKEN is configured and no active external webhook is registered
 * (or when TELEGRAM_USE_POLLING=true).
 */
export const startTelegramBotPolling = async (): Promise<void> => {
  if (telegramPollingInitialized) return;
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) {
    return;
  }

  telegramPollingInitialized = true;

  try {
    // Check if an active webhook is already configured on the bot
    const infoUrl = `https://api.telegram.org/bot${botToken}/getWebhookInfo`;
    const infoRes = await fetch(infoUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(6000),
    });
    if (infoRes.ok) {
      const infoJson: any = await infoRes.json().catch(() => null);
      const webhookResult = infoJson?.result || {};
      const activeWebhookUrl = String(webhookResult.url || '').trim();
      if (activeWebhookUrl) {
        const safeTarget = sanitizeWebhookUrlForLog(activeWebhookUrl);
        const pendingUpdates = Number(webhookResult.pending_update_count ?? 0);
        const allowedUpdatesList = Array.isArray(webhookResult.allowed_updates)
          ? webhookResult.allowed_updates.map((u: any) => String(u))
          : null;
        const allowedUpdatesLabel =
          allowedUpdatesList && allowedUpdatesList.length > 0
            ? allowedUpdatesList.join(',')
            : 'default';
        const lastError = webhookResult.last_error_message
          ? sanitizeTelegramErrorMessage({ message: webhookResult.last_error_message })
          : 'none';
        const webhookSecretConfigured = Boolean((process.env.TELEGRAM_WEBHOOK_SECRET || '').trim());

        if (process.env.TELEGRAM_USE_POLLING !== 'true') {
          console.log(
            `[TelegramService] Active Telegram webhook detected (target=${safeTarget}, pending_updates=${pendingUpdates}, allowed_updates=${allowedUpdatesLabel}, webhook_secret_configured=${webhookSecretConfigured}, last_error=${lastError}). Callback queries will be handled via /api/telegram/webhook.`
          );
          if (!webhookSecretConfigured) {
            console.warn(
              '[TelegramService] Active Telegram webhook detected, but TELEGRAM_WEBHOOK_SECRET is not configured. Inbound /api/telegram/webhook requests will be rejected until TELEGRAM_WEBHOOK_SECRET is configured.'
            );
          }
          if (
            allowedUpdatesList &&
            allowedUpdatesList.length > 0 &&
            !allowedUpdatesList.includes('callback_query')
          ) {
            console.warn(
              '[TelegramService] Active Telegram webhook allowed_updates omits callback_query; inline button clicks will not be delivered until webhook configuration includes callback_query.'
            );
          }
          return;
        }

        console.warn(
          `[TelegramService] TELEGRAM_USE_POLLING=true while an active Telegram webhook is still registered (target=${safeTarget}, pending_updates=${pendingUpdates}). Telegram getUpdates will receive HTTP 409 Conflict until the webhook is manually cleared.`
        );
      }
    } else {
      console.warn(
        `[TelegramService] getWebhookInfo returned HTTP ${infoRes.status} during startup check.`
      );
    }
  } catch (infoErr: any) {
    console.warn(
      '[TelegramService] getWebhookInfo check failed during startup:',
      sanitizeTelegramErrorMessage(infoErr)
    );
    // Proceed with polling loop
  }

  console.log('[TelegramService] Starting background Telegram callback_query polling worker...');

  const pollNextUpdates = async () => {
    const currentBotToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!currentBotToken) {
      setTimeout(pollNextUpdates, 10000);
      return;
    }

    try {
      const url = `https://api.telegram.org/bot${currentBotToken}/getUpdates`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(25000),
        body: JSON.stringify({
          offset: lastTelegramUpdateOffset > 0 ? lastTelegramUpdateOffset + 1 : undefined,
          timeout: 15,
          allowed_updates: ['callback_query'],
        }),
      });

      if (response.ok) {
        const json: any = await response.json().catch(() => null);
        const updates: any[] = Array.isArray(json?.result) ? json.result : [];
        for (const upd of updates) {
          if (typeof upd?.update_id === 'number' && upd.update_id > lastTelegramUpdateOffset) {
            lastTelegramUpdateOffset = upd.update_id;
          }
          if (upd?.callback_query) {
            await handleTelegramCallbackQuery(upd.callback_query);
          }
        }
        setTimeout(pollNextUpdates, 500);
        return;
      } else if (response.status === 409) {
        // Conflict: webhook is active or another instance is polling
        const now = Date.now();
        if (now - lastTelegram409LogAt >= 60000) {
          lastTelegram409LogAt = now;
          const errJson: any = await response.json().catch(() => null);
          const conflictReason = sanitizeTelegramErrorMessage({
            message: errJson?.description || 'Conflict: active webhook or duplicate polling instance',
          });
          console.warn(
            `[TelegramService] Telegram getUpdates HTTP 409 Conflict (${conflictReason}). Retrying in 15s.`
          );
        }
        setTimeout(pollNextUpdates, 15000);
        return;
      } else {
        const now = Date.now();
        if (now - lastTelegramPollErrorLogAt >= 60000) {
          lastTelegramPollErrorLogAt = now;
          console.warn(
            `[TelegramService] Telegram getUpdates returned HTTP ${response.status}. Retrying in 3s.`
          );
        }
      }
    } catch {
      // Transient network timeout or abort
    }

    setTimeout(pollNextUpdates, 3000);
  };

  setTimeout(pollNextUpdates, 1500);
};

