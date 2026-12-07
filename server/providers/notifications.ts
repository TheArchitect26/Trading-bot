import { randomUUID } from 'crypto';
import { db, addSystemLog, getSetting } from '../db';

export type NotificationDispatcher = (notif: {
  id: string;
  severity: string;
  title: string;
  message: string;
  symbol?: string | null;
  createdAt: string;
}) => void;

let wsBroadcast: NotificationDispatcher = () => {};

export function setNotificationBroadcaster(fn: NotificationDispatcher) {
  wsBroadcast = fn;
}

export async function dispatchNotification(params: {
  alertId?: string | null;
  severity?: 'info' | 'success' | 'warning' | 'error';
  title: string;
  message: string;
  symbol?: string | null;
  sendTelegram?: boolean;
  sendEmailWebhook?: boolean;
}) {
  const id = randomUUID();
  const now = new Date().toISOString();
  const severity = params.severity || 'info';

  db.prepare(`
    INSERT INTO notifications (id, alert_id, severity, title, message, symbol, is_read, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(id, params.alertId || null, severity, params.title, params.message, params.symbol || null, now);

  wsBroadcast({
    id,
    severity,
    title: params.title,
    message: params.message,
    symbol: params.symbol || null,
    createdAt: now,
  });

  const notifCfg = getSetting<Record<string, any>>('notifications', { inApp: true, telegramConfigured: false });

  // Optional Telegram integration when credentials exist in server environment
  const tgToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const tgChat = process.env.TELEGRAM_CHAT_ID?.trim();
  if ((params.sendTelegram || notifCfg.telegramConfigured) && tgToken && tgChat) {
    try {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(tgToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tgChat,
          text: `[QuantPilot ${severity.toUpperCase()}] ${params.title}\n${params.message}`,
        }),
        signal: AbortSignal.timeout(4000),
      });
    } catch (err: any) {
      addSystemLog('WARN', 'Notifications', 'Telegram dispatch failed', err.message);
    }
  }

  // Optional Email / Webhook relay
  const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim();
  if (params.sendEmailWebhook && webhookUrl) {
    const { validatePublicWebhookUrl } = await import('../security');
    const validWebhook = validatePublicWebhookUrl(webhookUrl);
    if (!validWebhook.ok) {
      addSystemLog('WARN', 'Notifications', 'Blocked unsafe webhook URL', validWebhook.error);
    } else {
      try {
        await fetch(validWebhook.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: params.title, message: params.message, severity, symbol: params.symbol, timestamp: now }),
          signal: AbortSignal.timeout(4000),
        });
      } catch (err: any) {
        addSystemLog('WARN', 'Notifications', 'Webhook dispatch failed', err.message);
      }
    }
  }

  return id;
}
