'use strict';
const crypto = require('node:crypto');

async function jsonRequest(url, options = {}, timeoutMs = 9000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options, signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'AsyrofOTP-Pterodactyl-Worker/1.0', ...(options.headers || {}) }
    });
    const body = await response.text();
    let parsed;
    try { parsed = body ? JSON.parse(body) : {}; }
    catch { throw new Error('Provider returned non-JSON response (HTTP ' + response.status + ')'); }
    if (!response.ok) throw new Error('Provider HTTP ' + response.status + ': ' + String(parsed.message || parsed.error || 'request failed').slice(0, 180));
    return parsed;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Provider request timeout');
    throw error;
  } finally { clearTimeout(timer); }
}
function urlFor(base, path) {
  if (!base) throw new Error('Provider baseUrl is not configured');
  return new URL(String(path || '').replace(/^\/+/, ''), String(base).replace(/\/?$/, '/'));
}
function normalizePremium(raw) {
  const status = ({ OTP_RECEIVED:'received', COMPLETED:'success', CANCELED:'cancelled', EXPIRED:'expired', ACTIVE:'pending' })[String(raw.status || '').toUpperCase()] || 'pending';
  return { status, otp_code:raw.otp_code || null, otp_code_2:null, full_sms:raw.otp_message || raw.full_sms || null, can_resend:raw.can_resend === true, can_reactivate:raw.can_reactivate === true, resend_available_at:raw.resend_available_at || null };
}
function normalizeEkonomi(raw) {
  const otp = raw.otp && String(raw.otp).toLowerCase() !== 'waiting' ? String(raw.otp) : null;
  return { status:otp ? 'received' : 'pending', otp_code:otp, otp_code_2:null, full_sms:raw.full_sms || raw.sms || null, can_resend:false, can_reactivate:false };
}
function normalizePayment(payload) {
  const root = payload && typeof payload === 'object' ? payload : {};
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const raw = String(data.status || root.status || data.payment_status || root.payment_status || '').trim().toLowerCase();
  const aliases = { paid:'success', success:'success', completed:'success', complete:'success', waiting:'pending', unpaid:'pending', pending:'pending', cancel:'cancelled', canceled:'cancelled', cancelled:'cancelled', expired:'expired', failed:'failed' };
  const amount = data.total_dibayar ?? data.total_bayar ?? data.amount ?? root.total_dibayar ?? root.total_bayar ?? root.amount;
  return { status:aliases[raw] || null, amount:amount == null ? null : Number(amount), paymentReference:data.ref_id == null ? (root.ref_id == null ? null : String(root.ref_id)) : String(data.ref_id), qrisId:data.trx_reference == null ? (root.trx_reference == null ? null : String(root.trx_reference)) : String(data.trx_reference), paidAt:data.updated_at || data.paid_at || root.updated_at || root.paid_at || null };
}
async function pollOtpOrder(order, config, timeoutMs) {
  if (order.server === 'premium') {
    const p = config.providers.premium;
    if (!p.apiKey || String(p.apiKey).startsWith('YOUR_')) throw new Error('Premium API key not configured');
    const url = urlFor(p.baseUrl, '/orders/' + encodeURIComponent(order.order_id));
    const raw = await jsonRequest(url, { headers:{ Authorization:'Bearer ' + p.apiKey } }, timeoutMs);
    return normalizePremium(raw.data && typeof raw.data === 'object' ? raw.data : raw);
  }
  if (order.server === 'ekonomi6') {
    const p = config.providers.ekonomi;
    if (!p.apiKey || String(p.apiKey).startsWith('YOUR_')) throw new Error('EKONOMI API key not configured');
    const url = urlFor(p.baseUrl, p.statusPath || 'status');
    url.searchParams.set('apikey', p.apiKey);
    url.searchParams.set('id', String(order.order_id));
    url.searchParams.set('server', String(p.server || 6));
    const raw = await jsonRequest(url, {}, timeoutMs);
    if (raw.success === false) throw new Error('EKONOMI status request failed');
    return normalizeEkonomi(raw.data && typeof raw.data === 'object' ? raw.data : raw);
  }
  return null;
}
function wijayaSignature(merchant, apiKey, reference) {
  return crypto.createHash('md5').update(String(merchant) + String(apiKey) + String(reference)).digest('hex');
}
async function pollWijayaDeposit(deposit, config, timeoutMs) {
  const p = config.providers.wijayaPay;
  if (!p.statusPath || String(p.statusPath).startsWith('SET_')) throw new Error('WijayaPay official status endpoint has not been configured');
  if (!p.apiKey || !p.merchantCode || String(p.apiKey).startsWith('YOUR_') || String(p.merchantCode).startsWith('YOUR_')) throw new Error('WijayaPay credentials not configured');
  const reference = String(deposit.payment_reference || deposit.reference_id || '');
  if (!reference) throw new Error('Deposit payment reference missing');
  const method = String(p.method || 'GET').toUpperCase();
  const url = urlFor(p.baseUrl, p.statusPath);
  const headers = { 'X-Signature':wijayaSignature(p.merchantCode, p.apiKey, reference) };
  let body;
  if (method === 'GET') {
    url.searchParams.set('code_merchant', p.merchantCode);
    url.searchParams.set(p.referenceParameter || 'ref_id', reference);
  } else {
    body = JSON.stringify({ code_merchant:p.merchantCode, [p.referenceParameter || 'ref_id']:reference });
  }
  const raw = await jsonRequest(url, { method, headers, body }, timeoutMs);
  if (raw.success === false) throw new Error('WijayaPay status request failed');
  return normalizePayment(raw);
}
module.exports = { pollOtpOrder, pollWijayaDeposit, normalizePremium, normalizeEkonomi, normalizePayment, wijayaSignature };
