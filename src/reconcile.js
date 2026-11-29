'use strict';
async function reconcile(pool, config, logger) {
  const settings = config.reconciliation || {};
  if (settings.enabled !== true) return { skipped:true };
  const mode = settings.mode === 'apply' ? 'apply' : 'audit';
  const users = await pool.query('SELECT id, balance FROM users ORDER BY id');
  const client = await pool.connect();
  let checked = 0, mismatches = 0, changed = 0;
  try {
    await client.query('BEGIN');
    for (const user of users.rows) {
      const opening = Number((settings.openingBalanceByUserId || {})[user.id] || 0);
      const deposits = await client.query("SELECT COALESCE(SUM(amount),0)::bigint AS total FROM deposits WHERE user_id=$1 AND status='success'", [user.id]);
      const purchases = await client.query("SELECT COALESCE(SUM(price),0)::bigint AS total FROM orders WHERE user_id=$1 AND (refunded_at IS NULL OR refunded_at=0)", [user.id]);
      const expected = opening + Number(deposits.rows[0].total || 0) - Number(purchases.rows[0].total || 0);
      const actual = Number(user.balance || 0);
      checked++;
      if (!Number.isSafeInteger(expected) || expected < 0) {
        logger.warn('reconcile_invalid_expected_balance', { userId:user.id, expected });
        continue;
      }
      if (expected === actual) continue;
      mismatches++;
      logger.warn('balance_mismatch', { userId:user.id, actual, expected, delta:expected-actual, mode });
      if (mode === 'apply') {
        await client.query('UPDATE users SET balance=$1, updated_at=NOW() WHERE id=$2', [expected, user.id]);
        changed++;
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  return { checked, mismatches, changed, mode };
}
module.exports = { reconcile };
