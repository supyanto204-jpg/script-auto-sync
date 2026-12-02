'use strict';

function escapeHtml(value) {
  return String(value == null ? '-' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function rupiah(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? 'Rp' + Math.round(amount).toLocaleString('id-ID') : '-';
}
function notificationSettings(config = {}) {
  const n = config.notifications || {};
  return {
    token: process.env.TELEGRAM_BOT_TOKEN || n.telegramBotToken || '',
    otpChatId: process.env.TELEGRAM_CHANNEL_OTP_ID || n.otpChatId || process.env.TELEGRAM_CHANNEL_ID || '',
    depositChatId: process.env.TELEGRAM_CHANNEL_DEPOSIT_ID || n.depositChatId || process.env.TELEGRAM_CHANNEL_ID || '',
  };
}
async function sendRichMessage(token, chatId, html, timeoutMs = 8000) {
  if (!token || !chatId) return { sent:false, reason:'NO_CHANNEL_OR_TOKEN' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/sendRichMessage', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ chat_id:chatId, rich_message:{ html }, reply_markup:{ inline_keyboard:[[{ text:'Buka AsyrofOTP', url:'https://asyrofotp.my.id' }]] } }),
      signal:controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.ok !== true) throw new Error(payload.description || 'Telegram HTTP ' + response.status);
    return { sent:true, message_id:payload.result?.message_id || null };
  } finally { clearTimeout(timer); }
}
async function notifyOtpSuccess(pool, config, order, logger) {
  if (!order || !order.otp_code || order.notified_at) return { sent:false, reason:order?.notified_at ? 'ALREADY_NOTIFIED' : 'NO_OTP' };
  const settings = notificationSettings(config);
  if (!settings.token || !settings.otpChatId) return { sent:false, reason:'NO_CHANNEL_OR_TOKEN' };
  const userResult = await pool.query('SELECT username, name, user_code FROM users WHERE id=$1 LIMIT 1', [order.user_id]);
  const user = userResult.rows[0] || {};
  const server = order.server === 'ekonomi6' ? 'Server 1 · Ekonomi' : order.server === 'premium' ? 'Server 2 · Premium' : String(order.server || '-');
  const html = '<b>🔔 SUCCESSFULLY GET OTP</b>\n<table bordered striped>' +
    '<thead><tr><th>Informasi</th><th>Detail</th></tr></thead>' +
    '<tr><td>👤 User</td><td>' + escapeHtml(user.username || user.name) + '</td></tr>' +
    '<tr><td>🆔 User ID</td><td><code>' + escapeHtml(user.user_code) + '</code></td></tr>' +
    '<tr><td>📦 OTP ID</td><td><b>' + escapeHtml(order.otp_id || order.order_id) + '</b></td></tr>' +
    '<tr><td>🖥️ Server</td><td>' + escapeHtml(server) + '</td></tr>' +
    '<tr><td>📱 Service</td><td>' + escapeHtml(order.service_name || order.service) + ' · ' + escapeHtml(order.country_name || order.country) + '</td></tr>' +
    '<tr><td>📞 Phone</td><td><code>' + escapeHtml(order.phone_number) + '</code></td></tr>' +
    '<tr><td>🔑 OTP</td><td><b>' + escapeHtml(order.otp_code) + '</b></td></tr>' +
    (order.otp_code_2 ? '<tr><td>🔑 OTP 2</td><td><b>' + escapeHtml(order.otp_code_2) + '</b></td></tr>' : '') +
    '<tr><td>💰 Harga</td><td><b>' + rupiah(order.price) + '</b></td></tr>' +
    '<tr><td>⏰ Waktu</td><td><code>' + new Date().toLocaleString('id-ID', { timeZone:'Asia/Jakarta' }) + '</code></td></tr></table>';
  const result = await sendRichMessage(settings.token, settings.otpChatId, html);
  if (result.sent) await pool.query('UPDATE orders SET notified_at=NOW() WHERE id=$1 AND notified_at IS NULL', [order.id]);
  if (logger) logger.info('otp_success_notification', { orderId:order.order_id, sent:result.sent, messageId:result.message_id || null });
  return result;
}
async function notifyDepositSuccess(pool, config, deposit, logger) {
  if (!deposit || deposit.notified_at || deposit.status !== 'success') return { sent:false, reason:deposit?.notified_at ? 'ALREADY_NOTIFIED' : 'NOT_SUCCESS' };
  const settings = notificationSettings(config);
  if (!settings.token || !settings.depositChatId) return { sent:false, reason:'NO_CHANNEL_OR_TOKEN' };
  const userResult = await pool.query('SELECT username, name, user_code FROM users WHERE id=$1 LIMIT 1', [deposit.user_id]);
  const user = userResult.rows[0] || {};
  const amount = Number(deposit.amount) || 0;
  const total = Number(deposit.total_amount) || amount;
  const fee = Number(deposit.fee) || Math.max(0, total - amount);
  const html = '<b>💰 SUCCESSFUL DEPOSIT</b>\n<table bordered striped>' +
    '<thead><tr><th>Informasi</th><th>Detail</th></tr></thead>' +
    '<tr><td>👤 User</td><td>' + escapeHtml(user.username || user.name) + '</td></tr>' +
    '<tr><td>🆔 User ID</td><td><code>' + escapeHtml(user.user_code) + '</code></td></tr>' +
    '<tr><td>🧾 Deposit ID</td><td><code>' + escapeHtml(deposit.reference_id) + '</code></td></tr>' +
    '<tr><td>💳 Method</td><td>WijayaPay</td></tr>' +
    '<tr><td>📥 Nominal</td><td><b>' + rupiah(amount) + '</b></td></tr>' +
    '<tr><td>💵 Total Bayar</td><td>' + rupiah(total) + '</td></tr>' +
    '<tr><td>🧾 Fee</td><td>' + rupiah(fee) + '</td></tr>' +
    '<tr><td>⏰ Waktu</td><td><code>' + new Date().toLocaleString('id-ID', { timeZone:'Asia/Jakarta' }) + '</code></td></tr></table>';
  const result = await sendRichMessage(settings.token, settings.depositChatId, html);
  if (result.sent) await pool.query('UPDATE deposits SET notified_at=NOW() WHERE id=$1 AND notified_at IS NULL', [deposit.id]);
  if (logger) logger.info('deposit_success_notification', { referenceId:deposit.reference_id, sent:result.sent, messageId:result.message_id || null });
  return result;
}
module.exports = { escapeHtml, notificationSettings, sendRichMessage, notifyOtpSuccess, notifyDepositSuccess };
