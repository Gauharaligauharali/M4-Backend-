'use strict';

// Separate Telegram archive channel for Player notifications.
// Image uploads continue using BOT_TOKEN + CHANNEL_ID in lib.js.
const NOTIFY_TOKEN = process.env.NOTIFICATION_BOT_TOKEN || '';
const NOTIFY_CHANNEL = process.env.NOTIFICATION_CHANNEL_ID || '';

function enabled() { return Boolean(NOTIFY_TOKEN && NOTIFY_CHANNEL); }

async function call(method, body) {
  if (!enabled()) return { skipped: true, reason: 'notification_telegram_not_configured' };
  const response = await fetch(`https://api.telegram.org/bot${NOTIFY_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.description || `Telegram HTTP ${response.status}`);
  return data.result;
}

async function archiveNotification({ title, body, eventType = '', matchId = '', target = '' }) {
  if (!enabled()) return { skipped: true, reason: 'notification_telegram_not_configured' };
  const text = [
    `🔔 ${title}`,
    body,
    '',
    `Event: ${eventType || '-'}`,
    `Match: ${matchId || '-'}`,
    `Target: ${target || '-'}`,
    `Time: ${new Date().toISOString()}`,
  ].join('\n').slice(0, 3900);
  await call('sendMessage', { chat_id: NOTIFY_CHANNEL, text, disable_web_page_preview: true });
  return { archived: true };
}

async function checkNotificationTelegram() {
  if (!enabled()) return { configured: false };
  const me = await call('getMe', {});
  const member = await call('getChatMember', { chat_id: NOTIFY_CHANNEL, user_id: me.id });
  const admin = member.status === 'administrator' || member.status === 'creator';
  return { configured: true, bot: me.username, channelAdmin: admin, canPost: member.can_post_messages !== false };
}

module.exports = { enabled, archiveNotification, checkNotificationTelegram };
