'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { pollOtpOrder, pollWijayaDeposit, getProviderCooldown, closeProviderAgents } = require('./providers');
const { reconcile } = require('./reconcile');
const { createBackup } = require('./backup');
const { createErrorReporter } = require('./error-reporter');

const configFile = path.resolve(process.cwd(), 'config.json');
if (!fs.existsSync(configFile)) throw new Error('config.json not found. Copy config.example.json to config.json and fill credentials.');
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const log = (level, event, fields={}) => console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](JSON.stringify({ time:new Date().toISOString(), level, event, ...fields }));
const logger = { info:(e,f)=>log('info',e,f), warn:(e,f)=>log('warn',e,f), error:(e,f)=>log('error',e,f) };
const errorReporter = createErrorReporter(config?.logging?.errorDirectory || 'logs/errors');
function reportError(error, context = {}) {
  const saved = errorReporter.report(error, context);
  logger.error('error_report_created', { reportId:saved?.reportId || null, file:saved?.file || null, context });
}
const db = config.database || {};
if (!db.connectionString || db.connectionString.includes('USER:PASSWORD')) throw new Error('database.connectionString must be configured');
const pool = new Pool({ connectionString:db.connectionString, ssl:db.ssl === false ? false : { rejectUnauthorized:false }, max:Math.max(1, Number(db.poolMax)||4), connectionTimeoutMillis:10000, idleTimeoutMillis:30000, statement_timeout:20000 });
pool.on('error', e => logger.error('postgres_pool_error', { message:e.message }));
const intervals = config.intervals || {};
const POLL_MS = Math.max(1000, Number(intervals.pendingPollMs)||5000);
const RECON_MS = Math.max(60000, Number(intervals.reconciliationMs)||300000);
const TIMEOUT = Math.max(3000, Number(intervals.providerTimeoutMs)||9000);
const BATCH = Math.min(100, Math.max(1, Number(intervals.batchSize)||20));
const ORDER_POLL_INTERVAL_MS = Math.max(POLL_MS, Number(intervals.orderPollIntervalMs)||15000);
let stopping = false, polling = false, reconciling = false, backupTimer = null, lockClient = null;

async function acquireLock() {
  lockClient = await pool.connect();
  const result = await lockClient.query("SELECT pg_try_advisory_lock(hashtext('asyrofotp-pterodactyl-auto-sync')) AS locked");
  if (!result.rows[0].locked) throw new Error('Another worker already holds the PostgreSQL advisory lock');
}
async function pollOrder(order) {
  logger.info('otp_poll_started', { orderId:order.order_id, server:order.server, currentStatus:order.status });
  const provider = await pollOtpOrder(order, config, TIMEOUT, logger);
  logger.info('otp_poll_normalized', { orderId:order.order_id, providerResult:provider });
  if (!provider) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [order.id]);
    if (!locked.rowCount) { await client.query('COMMIT'); return; }
    const current = locked.rows[0];
    const allowed = ['pending','received','success','cancelled','expired'];
    if (!allowed.includes(provider.status)) { await client.query('COMMIT'); return; }
    if (['success','cancelled','expired'].includes(current.status) && current.status !== provider.status) { await client.query('COMMIT'); return; }
    if (current.status === 'received' && ['pending','cancelled','expired'].includes(provider.status)) { await client.query('COMMIT'); return; }
    await client.query(`UPDATE orders SET status=$1, otp_code=COALESCE($2,otp_code), otp_code_2=COALESCE($3,otp_code_2), full_sms=COALESCE($4,full_sms), can_resend=COALESCE($5,can_resend), can_reactivate=COALESCE($6,can_reactivate), last_checked_at=NOW(), last_synced_at=NOW(), sync_attempt_count=COALESCE(sync_attempt_count,0)+1, received_at=CASE WHEN $1 IN ('received','success') THEN COALESCE(received_at,NOW()) ELSE received_at END, updated_at=NOW() WHERE id=$7`, [provider.status, provider.otp_code, provider.otp_code_2, provider.full_sms, provider.can_resend, provider.can_reactivate, current.id]);
    if (['received','success'].includes(provider.status)) {
      await client.query("UPDATE transactions SET status='success', otp_code=COALESCE($1,otp_code), updated_at=NOW() WHERE order_id=$2", [provider.otp_code, String(current.order_id)]);
    } else if (['cancelled','expired'].includes(provider.status)) {
      await client.query("UPDATE transactions SET status='failed', updated_at=NOW() WHERE order_id=$1", [String(current.order_id)]);
      if ((!current.refunded_at || Number(current.refunded_at) === 0) && Number(current.price) > 0) {
        const refund = await client.query("UPDATE orders SET refunded_at=$1, refunded_amount=$2, refund_reason=$3 WHERE id=$4 AND (refunded_at IS NULL OR refunded_at=0) RETURNING user_id", [Date.now(), Number(current.price), 'provider_' + provider.status, current.id]);
        if (refund.rowCount) await client.query('UPDATE users SET balance=balance+$1, updated_at=NOW() WHERE id=$2', [Number(current.price), refund.rows[0].user_id]);
      }
    }
    if (current.status !== provider.status) {
      await client.query('INSERT INTO status_logs (entity_type,entity_id,user_id,old_status,new_status,reason,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7)', ['order', String(current.order_id), current.user_id, current.status, provider.status, 'pterodactyl_auto_sync', JSON.stringify({})]);
    }
    await client.query('COMMIT');
    if (current.status !== provider.status) logger.info('order_status_updated', { orderId:current.order_id, from:current.status, to:provider.status });
  } catch (error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
  finally { client.release(); }
}
function validatePaidAmount(deposit, received) {
  const principal = Number(deposit.amount), paid = Number(received);
  if (!Number.isSafeInteger(principal) || principal <= 0 || !Number.isSafeInteger(paid) || paid < principal) throw new Error('Payment amount invalid or below deposit principal');
  return { principal, paid };
}
async function settleDeposit(deposit, payment) {
  if (payment.paymentReference && payment.paymentReference !== String(deposit.payment_reference || deposit.reference_id)) throw new Error('Payment reference mismatch');
  if (payment.qrisId && deposit.qris_id && payment.qrisId !== String(deposit.qris_id)) throw new Error('Payment transaction reference mismatch');
  if (payment.status === 'success') {
    const { principal, paid } = validatePaidAmount(deposit, payment.amount);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM deposits WHERE id=$1 FOR UPDATE', [deposit.id]);
      if (!result.rowCount) { await client.query('COMMIT'); return; }
      const current = result.rows[0];
      if (current.status === 'success') { await client.query('COMMIT'); return; }
      if (!['pending','expired','cancelled','failed'].includes(current.status)) { await client.query('COMMIT'); return; }
      await client.query("UPDATE deposits SET status='success', qris_id=COALESCE(qris_id,$1), paid_at=COALESCE($2,NOW()), last_synced_at=NOW(), updated_at=NOW() WHERE id=$3", [payment.qrisId, payment.paidAt ? new Date(payment.paidAt) : null, current.id]);
      const credited = await client.query('UPDATE users SET balance=balance+$1, updated_at=NOW() WHERE id=$2 RETURNING id', [principal, current.user_id]);
      if (!credited.rowCount) throw new Error('Deposit user not found');
      await client.query("INSERT INTO transactions (user_id,order_id,service_name,status,price) VALUES ($1,$2,'Deposit QRIS','success',$3)", [current.user_id, current.reference_id, principal]);
      await client.query("INSERT INTO status_logs (entity_type,entity_id,user_id,old_status,new_status,reason,metadata) VALUES ('deposit',$1,$2,$3,'success','pterodactyl_auto_sync',$4)", [current.reference_id, current.user_id, current.status, JSON.stringify({ paid_amount:paid, credited_amount:principal })]);
      await client.query('COMMIT');
      logger.info('deposit_credited', { referenceId:current.reference_id, credited:principal, received:paid });
    } catch (error) { await client.query('ROLLBACK').catch(()=>{}); throw error; }
    finally { client.release(); }
  } else if (['cancelled','expired','failed'].includes(payment.status)) {
    await pool.query('UPDATE deposits SET status=$1, last_synced_at=NOW(), updated_at=NOW() WHERE id=$2 AND status=\'pending\'', [payment.status, deposit.id]);
  } else {
    await pool.query('UPDATE deposits SET last_synced_at=NOW(), sync_attempt_count=COALESCE(sync_attempt_count,0)+1, updated_at=NOW() WHERE id=$1', [deposit.id]);
  }
}
async function pollCycle() {
  if (polling || stopping) return;
  polling = true;
  try {
    const orders = await pool.query("SELECT * FROM orders WHERE status = 'pending' AND created_at > NOW() - INTERVAL '30 minutes' AND server IN ('premium','ekonomi6') AND COALESCE(last_checked_at,last_synced_at,created_at) <= NOW() - ($2::bigint * INTERVAL '1 millisecond') ORDER BY COALESCE(last_checked_at,last_synced_at,created_at) ASC LIMIT $1", [BATCH, ORDER_POLL_INTERVAL_MS]);
    logger.info('otp_poll_batch_selected', { count:orders.rowCount, orderIds:orders.rows.map(row=>row.order_id), statuses:['pending'], perOrderIntervalMs:ORDER_POLL_INTERVAL_MS, batchSize:BATCH });
    for (const order of orders.rows) {
      if (stopping) break;
      const providerName = order.server === 'premium' ? 'PREMIUM' : 'EKONOMI';
      const cooldownUntil = getProviderCooldown(providerName);
      if (cooldownUntil) { logger.info('provider_poll_skipped_cooldown', { provider:providerName, orderId:order.order_id, retryAt:new Date(cooldownUntil).toISOString() }); continue; }
      try { await pollOrder(order); }
      catch (error) {
        await pool.query("UPDATE orders SET last_checked_at=NOW(), sync_attempt_count=COALESCE(sync_attempt_count,0)+1 WHERE id=$1 AND status = 'pending'", [order.id]).catch(dbError => logger.error('otp_poll_failure_timestamp_failed', { orderId:order.order_id, message:dbError.message }));
        const report = errorReporter.report(error, { event:'otp_poll_failed', orderId:order.order_id, server:order.server, status:order.status });
        logger.warn('otp_poll_failed', { orderId:order.order_id, server:order.server, message:error.message, stack:error.stack, errorReport:report?.file || null, reportId:report?.reportId || null });
      }
    }
    const deposits = await pool.query("SELECT * FROM deposits WHERE status='pending' ORDER BY COALESCE(last_synced_at,created_at) ASC LIMIT $1", [BATCH]);
    for (const deposit of deposits.rows) {
      if (stopping) break;
      const cooldownUntil = getProviderCooldown('WIJAYAPAY');
      if (cooldownUntil) { logger.info('provider_poll_skipped_cooldown', { provider:'WIJAYAPAY', referenceId:deposit.reference_id, retryAt:new Date(cooldownUntil).toISOString() }); continue; }
      try {
        const payment = await pollWijayaDeposit(deposit, config, TIMEOUT, logger);
        if (payment.status) await settleDeposit(deposit, payment);
      } catch (error) {
        const report = errorReporter.report(error, { event:'deposit_poll_failed', referenceId:deposit.reference_id });
        logger.warn('deposit_poll_failed', { referenceId:deposit.reference_id, message:error.message, stack:error.stack, errorReport:report?.file || null, reportId:report?.reportId || null });
      }
    }
  } catch (error) { reportError(error, { event:'poll_cycle_failed' }); }
  finally { polling = false; }
}
async function reconciliationCycle() {
  if (reconciling || stopping) return;
  reconciling = true;
  try { logger.info('reconciliation_finished', await reconcile(pool, config, logger)); }
  catch (error) { reportError(error, { event:'reconciliation_failed' }); }
  finally { reconciling = false; }
}
function localParts(date, timezone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone:timezone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23' }).formatToParts(date).reduce((a,p)=>(a[p.type]=p.value,a), {});
}
function scheduleHourlyBackup() {
  if (stopping || config.backup?.enabled !== true) return;
  const timezone = config.backup.timezone || 'Asia/Jakarta';
  const now = new Date(), p = localParts(now, timezone);
  const utcAtLocalHour = Date.UTC(Number(p.year), Number(p.month)-1, Number(p.day), Number(p.hour));
  const offset = utcAtLocalHour - now.getTime();
  const nextHour = Date.UTC(Number(p.year), Number(p.month)-1, Number(p.day), Number(p.hour)+1) - offset;
  backupTimer = setTimeout(async () => {
    if (stopping) return;
    try { await createBackup(pool, config, logger); }
    catch (error) { reportError(error, { event:'hourly_backup_failed' }); }
    scheduleHourlyBackup();
  }, Math.max(1000, nextHour - Date.now()));
}
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (backupTimer) clearTimeout(backupTimer);
  logger.info('worker_stopping', { signal });
  if (lockClient) {
    await lockClient.query("SELECT pg_advisory_unlock(hashtext('asyrofotp-pterodactyl-auto-sync'))").catch(()=>{});
    lockClient.release();
  }
  await pool.end().catch(()=>{});
  await closeProviderAgents().catch(()=>{});
  process.exit(0);
}
process.on('uncaughtException', error => {
  reportError(error, { event:'uncaughtException' });
  process.exit(1);
});
process.on('unhandledRejection', reason => {
  reportError(reason instanceof Error ? reason : new Error(String(reason)), { event:'unhandledRejection' });
  process.exit(1);
});
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
async function main() {
  await pool.query('SELECT 1');
  await acquireLock();
  logger.info('worker_started', { pendingPollMs:POLL_MS, orderPollIntervalMs:ORDER_POLL_INTERVAL_MS, batchSize:BATCH, reconciliationMs:RECON_MS, backupTimezone:config.backup?.timezone || 'Asia/Jakarta' });
  await pollCycle();
  await reconciliationCycle();
  setInterval(pollCycle, POLL_MS);
  setInterval(reconciliationCycle, RECON_MS);
  scheduleHourlyBackup();
}
main().catch(error => { reportError(error, { event:'worker_fatal' }); process.exit(1); });
