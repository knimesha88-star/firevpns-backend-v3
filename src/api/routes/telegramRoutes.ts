import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import {
  handleTelegramUpdate,
  sanitizeTelegramErrorMessage,
} from '../services/telegramService.js';

const router = Router();

function safeCompareSecret(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getSafeCallbackActionLabel(update: any): string {
  const rawData = String(update?.callback_query?.data || '').trim();
  const match = rawData.match(
    /^(approve_order|reject_order|approve_renew|reject_renew|approve|reject):/
  );
  return match ? match[1] : rawData ? 'other' : 'none';
}

export const createTelegramWebhookHandler = (
  handleUpdateFn: (update: any) => Promise<void> = handleTelegramUpdate
) => {
  return async (req: Request, res: Response): Promise<void> => {
    const routePath = req.path || '/webhook';
    try {
      // Fail closed: never allow unauthenticated inbound webhook callbacks to be forged
      const expectedSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
      if (!expectedSecret) {
        console.warn(
          `[TelegramRoutes] Rejected unauthenticated webhook request on ${routePath}: TELEGRAM_WEBHOOK_SECRET is not configured.`
        );
        res.status(401).json({ ok: false, error: 'Unauthorized webhook secret' });
        return;
      }

      const providedRaw = req.headers['x-telegram-bot-api-secret-token'];
      const providedSecret = typeof providedRaw === 'string' ? providedRaw.trim() : '';
      if (!providedSecret || !safeCompareSecret(providedSecret, expectedSecret)) {
        console.warn(
          `[TelegramRoutes] Rejected webhook request on ${routePath}: ${
            providedSecret ? 'webhook secret mismatch' : 'missing x-telegram-bot-api-secret-token header'
          }.`
        );
        res.status(401).json({ ok: false, error: 'Unauthorized webhook secret' });
        return;
      }

      const update = req.body;
      const updateId = typeof update?.update_id === 'number' ? update.update_id : 'unknown';
      const hasCallbackQuery = Boolean(update?.callback_query);
      const actionSummary = hasCallbackQuery
        ? `, action=${getSafeCallbackActionLabel(update)}`
        : '';
      console.log(
        `[TelegramRoutes] Verified webhook update received (path=${routePath}, update_id=${updateId}, has_callback_query=${hasCallbackQuery}${actionSummary}).`
      );

      // Process callback_query / update and acknowledge Telegram webhook promptly
      await handleUpdateFn(update);
      res.status(200).json({ ok: true });
    } catch (err: any) {
      console.error(
        `[TelegramRoutes] Error processing Telegram webhook update on ${routePath}:`,
        sanitizeTelegramErrorMessage(err)
      );
      // Always return 200 to Telegram so it does not retry a bad payload infinitely
      res.status(200).json({ ok: true });
    }
  };
};

const telegramWebhookHandler = createTelegramWebhookHandler();

router.post('/webhook', telegramWebhookHandler);
router.post('/callback', telegramWebhookHandler);

export default router;
