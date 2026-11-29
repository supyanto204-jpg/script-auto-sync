'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const MAGIC = Buffer.from('ASYROF01', 'ascii');
function deriveKey(secret, salt) {
  if (typeof secret !== 'string' || secret.trim().length < 32) throw new Error('backup.encryptionKey must contain at least 32 characters');
  return crypto.scryptSync(secret, salt, 32, { N:1<<15, r:8, p:1, maxmem:64*1024*1024 });
}
function encrypt(data, secret) {
  const compressed = zlib.gzipSync(data, { level:9 });
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = deriveKey(secret, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0);
  return Buffer.concat([MAGIC, salt, iv, tag, encrypted]);
}
async function createBackup(pool, config, logger) {
  const b = config.backup || {};
  if (b.enabled !== true) return { skipped:true };
  const client = await pool.connect();
  let snapshot;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    const data = {};
    let rowCount = 0;
    for (const item of tables.rows) {
      const name = String(item.tablename);
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) continue;
      const result = await client.query('SELECT * FROM public."' + name + '"');
      data[name] = result.rows;
      rowCount += result.rowCount;
    }
    snapshot = { meta:{ app:'AsyrofOTP', format:1, created_at:new Date().toISOString(), tables:Object.keys(data), row_count:rowCount }, data };
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
  const dir = path.resolve(process.cwd(), b.directory || './backups');
  await fs.mkdir(dir, { recursive:true, mode:0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = 'asyrofotp-' + stamp + '.asyrof';
  const output = encrypt(Buffer.from(JSON.stringify(snapshot)), b.encryptionKey);
  await fs.writeFile(path.join(dir, filename), output, { mode:0o600, flag:'wx' });
  const keep = Math.max(1, Number(b.keepLast) || 168);
  const old = (await fs.readdir(dir)).filter(x => /^asyrofotp-.*\.asyrof$/.test(x)).sort().reverse();
  for (const file of old.slice(keep)) await fs.unlink(path.join(dir, file)).catch(() => {});
  logger.info('backup_created', { file:filename, tables:snapshot.meta.tables.length, rows:snapshot.meta.row_count, bytes:output.length });
  return { file:filename, rows:snapshot.meta.row_count };
}
module.exports = { createBackup };
