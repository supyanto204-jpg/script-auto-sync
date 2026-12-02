'use strict';
const crypto = require('node:crypto');
const { Agent } = require('undici');

const providerAgents = new Map();
const providerCooldowns = new Map();
const providerFailures = new Map();
function getAgent(context = {}) {
  const key = context.provider || 'default';
  if (!providerAgents.has(key)) {
    const net = context.networking || {};
    const connect = { timeout:10000, ...(net.localAddress ? { localAddress:net.localAddress } : {}) };
    providerAgents.set(key, new Agent({ connections:2, pipelining:1, keepAliveTimeout:30000, keepAliveMaxTimeout:60000, connect }));
  }
  return providerAgents.get(key);
}
function cooldownError(provider, until) {
  const error = new Error('Provider cooldown active until ' + new Date(until).toISOString());
  error.code = 'PROVIDER_COOLDOWN'; error.retryAt = new Date(until).toISOString(); error.provider = provider;
  return error;
}
function setProviderCooldown(provider, response) {
  const status = response.status;
  if (![403, 429, 502, 503, 504].includes(status)) { if (status < 500) providerFailures.delete(provider); return; }
  const failures = (providerFailures.get(provider) || 0) + 1;
  providerFailures.set(provider, failures);
  const retryAfter = Number(response.headers.get('retry-after'));
  const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 15 * 60 * 1000) : Math.min(1000 * (2 ** Math.min(failures, 9)), 15 * 60 * 1000);
  const until = Date.now() + delay;
  providerCooldowns.set(provider, until);
}

function redactValue(value, key = '') {
  if (/authorization|api.?key|token|secret|password|signature|cookie/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => redactValue(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, k)]));
  return value;
}
function safeUrl(input) {
  const url = new URL(String(input));
  for (const key of url.searchParams.keys()) {
    if (/authorization|api.?key|token|secret|password|signature|key/i.test(key)) url.searchParams.set(key, '[REDACTED]');
  }
  return url.toString();
}
function safeHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, redactValue(value, key)]));
}
function secretFingerprint(value) {
  const text = String(value == null ? '' : value);
  return { redacted:true, length:text.length, fingerprint:crypto.createHash('sha256').update(text).digest('hex').slice(0, 12) };
}
function requestDiagnostics(inputUrl, method, headers, body) {
  const url = new URL(String(inputUrl));
  const query = {};
  for (const [key, value] of url.searchParams.entries()) {
    query[key] = /authorization|api.?key|token|secret|password|signature|cookie/i.test(key)
      ? secretFingerprint(value) : value;
  }
  let safeBody = body;
  if (typeof safeBody === 'string') {
    try { safeBody = redactValue(JSON.parse(safeBody)); }
    catch { safeBody = '[non-JSON body omitted]'; }
  } else if (safeBody && typeof safeBody === 'object') safeBody = redactValue(safeBody);
  return {
    method,
    url:safeUrl(url),
    queryParameters:query,
    headers:safeHeaders(headers),
    body:safeBody == null ? null : safeBody,
  };
}
function emit(logger, level, event, fields) {
  if (logger && typeof logger[level] === 'function') logger[level](event, fields);
}
async function jsonRequest(url, options = {}, timeoutMs = 9000, logger = null, context = {}) {
  const requestId = crypto.randomUUID();
  const providerKey = context.provider || 'unknown';
  const cooldownUntil = providerCooldowns.get(providerKey) || 0;
  if (cooldownUntil > Date.now()) throw cooldownError(providerKey, cooldownUntil);
  const method = String(options.method || 'GET').toUpperCase();
  const startedAt = Date.now();
  const requestHeaders = context.backendCompatible
    ? { Authorization: options.headers?.Authorization, 'Content-Type': 'application/json' }
    : { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'AsyrofOTP-AutoSync/1.1 (+https://asyrofotp.my.id)', ...(options.headers || {}) };
  const requestDiagnostic = requestDiagnostics(url, method, requestHeaders, options.body);
  emit(logger, 'info', 'provider_request', {
    requestId, provider: context.provider || 'unknown', operation: context.operation || 'request',
    request:requestDiagnostic, timeoutMs
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let responseDiagnostic = null;
  try {
    const response = await fetch(url, {
      ...options, signal: controller.signal,
      dispatcher:getAgent({ ...context, networking:context.networking }),
      headers: requestHeaders
    });
    setProviderCooldown(providerKey, response);
    const body = await response.text();
    const durationMs = Date.now() - startedAt;
    let parsed = null;
    let parseError = null;
    try { parsed = body ? JSON.parse(body) : {}; }
    catch (error) { parseError = error.message; }
    const responseHeaders = Object.fromEntries([...response.headers.entries()].map(([key, value]) => [key, redactValue(value, key)]));
    responseDiagnostic = { requestId, provider:context.provider || 'unknown', operation:context.operation || 'request', request:requestDiagnostic, method, url:safeUrl(url), status:response.status, statusText:response.statusText, durationMs, responseHeaders, responseBody:parsed === null ? body : parsed, rawBody:body };
    emit(logger, response.ok && !parseError ? 'info' : 'warn', 'provider_response', {
      requestId, provider: context.provider || 'unknown', operation: context.operation || 'request',
      status: response.status, statusText: response.statusText, ok: response.ok,
      durationMs, headers: responseHeaders,
      body: parsed === null ? body : parsed,
      rawBody: body
    });
    if (parseError) throw new Error(context.backendCompatible ? 'Provider error: ' + response.status : 'Provider returned non-JSON response (HTTP ' + response.status + '): ' + body);
    if (context.backendCompatible && (!response.ok || parsed.success === false)) {
      throw new Error(parsed?.error?.message || parsed?.message || 'Provider error');
    }
    if (!response.ok) {
      const error = new Error('Provider HTTP ' + response.status + ': ' + body);
      error.code = 'PROVIDER_HTTP_' + response.status;
      error.retryAt = providerCooldowns.get(providerKey) ? new Date(providerCooldowns.get(providerKey)).toISOString() : null;
      throw error;
    }
    return parsed;
  } catch (error) {
    const normalized = error.name === 'AbortError' ? new Error('Provider request timeout after ' + timeoutMs + 'ms') : error;
    normalized.providerContext = responseDiagnostic || {
      requestId, provider:context.provider || 'unknown', operation:context.operation || 'request',
      request:requestDiagnostic, durationMs:Date.now() - startedAt,
      transportError:{ name:normalized.name, message:normalized.message }
    };
    emit(logger, 'error', 'provider_request_error', {
      requestId, provider: context.provider || 'unknown', operation: context.operation || 'request',
      request:requestDiagnostic, durationMs: Date.now() - startedAt,
      message: normalized.message, stack: normalized.stack
    });
    throw normalized;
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
async function pollOtpOrder(order, config, timeoutMs, logger = null) {
  if (order.server === 'premium') {
    const p = config.providers.premium;
    if (!p.apiKey || String(p.apiKey).startsWith('YOUR_')) throw new Error('Premium API key not configured');
    // SMSCode website host serves HTML pages; API requests must target api.smscode.gg/v1.
    let premiumBase;
    try { premiumBase = new URL(String(p.baseUrl || '')); } catch { throw new Error('PREMIUM baseUrl is invalid'); }
    while (premiumBase.pathname.length > 1 && premiumBase.pathname.endsWith('/')) premiumBase.pathname = premiumBase.pathname.slice(0, -1);
    if (premiumBase.protocol !== 'https:' || premiumBase.hostname !== 'api.smscode.gg' || premiumBase.pathname !== '/v1') {
      throw new Error('PREMIUM baseUrl must be https://api.smscode.gg/v1 (SMSCode API, not website host)');
    }
    const url = urlFor('https://api.smscode.gg/v1', 'orders/' + encodeURIComponent(order.order_id));
    const raw = await jsonRequest(url, { headers:{ Authorization:'Bearer ' + p.apiKey } }, timeoutMs, logger, { provider:'PREMIUM', operation:'otp_status', orderId:order.order_id, backendCompatible:true, networking:config.networking });
    // Match api/index.js: premiumFetch() returns response.data, then providerOrderStatus maps that object.
    if (!raw || raw.success !== true || !raw.data || typeof raw.data !== 'object') {
      throw new Error('PREMIUM API returned an unexpected response envelope');
    }
    return normalizePremium(raw.data);
  }
  if (order.server === 'ekonomi6') {
    const p = config.providers.ekonomi;
    if (!p.apiKey || String(p.apiKey).startsWith('YOUR_')) throw new Error('EKONOMI API key not configured');
    const url = urlFor(p.baseUrl, p.statusPath || 'status');
    url.searchParams.set('apikey', p.apiKey);
    url.searchParams.set('id', String(order.order_id));
    url.searchParams.set('server', String(p.server || 6));
    const raw = await jsonRequest(url, {}, timeoutMs, logger, { provider:'EKONOMI', operation:'otp_status', orderId:order.order_id, networking:config.networking });
    if (raw.success === false) throw new Error('EKONOMI status request failed: ' + JSON.stringify(raw));
    return normalizeEkonomi(raw.data && typeof raw.data === 'object' ? raw.data : raw);
  }
  return null;
}
function wijayaSignature(merchant, apiKey, reference) {
  return crypto.createHash('md5').update(String(merchant) + String(apiKey) + String(reference)).digest('hex');
}
async function pollWijayaDeposit(deposit, config, timeoutMs, logger = null) {
  const p = config.providers.wijayaPay;
  if (!p.statusPath || String(p.statusPath).startsWith('SET_')) throw new Error('WijayaPay official status endpoint has not been configured');
  if (!p.apiKey || !p.merchantCode || String(p.apiKey).startsWith('YOUR_') || String(p.merchantCode).startsWith('YOUR_')) throw new Error('WijayaPay credentials not configured');
  const reference = String(deposit.reference_id || '');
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
  const raw = await jsonRequest(url, { method, headers, body }, timeoutMs, logger, { provider:'WIJAYAPAY', operation:'deposit_status', referenceId:reference, networking:config.networking });
  if (raw.success === false) throw new Error('WijayaPay status request failed: ' + JSON.stringify(raw));
  return normalizePayment(raw);
}
async function closeProviderAgents() { await Promise.all([...providerAgents.values()].map(agent => agent.close().catch(() => {}))); providerAgents.clear(); }
function getProviderCooldown(provider) { const until = providerCooldowns.get(provider) || 0; return until > Date.now() ? until : 0; }
module.exports = { pollOtpOrder, pollWijayaDeposit, normalizePremium, normalizeEkonomi, normalizePayment, wijayaSignature, jsonRequest, safeUrl, closeProviderAgents, getProviderCooldown };
