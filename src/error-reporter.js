'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function redact(value, key = '') {
  if (/password|secret|token|api.?key|authorization|signature|connection.?string|database.?url|cookie/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map(item => redact(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  if (typeof value === 'string') {
    return value
      .replace(/(Bearer\s+)[^\s"'&,]+/gi, '$1[REDACTED]')
      .replace(/(postgres(?:ql)?:\/\/[^:/\s]+:)[^@/\s]+(@)/gi, '$1[REDACTED]$2')
      .replace(/([?&](?:apikey|api_key|token|secret|password)=)[^&\s]+/gi, '$1[REDACTED]');
  }
  return value;
}

function createErrorReporter(directory = 'logs/errors') {
  const outputDir = path.resolve(process.cwd(), directory);
  function report(error, context = {}) {
    const now = new Date();
    const id = now.toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
    const err = error instanceof Error ? error : new Error(String(error));
    const report = {
      reportId: id,
      timestamp: now.toISOString(),
      name: err.name,
      message: err.message,
      stack: err.stack || null,
      providerContext: redact(err.providerContext || null),
      cause: err.cause ? { name:err.cause.name, message:err.cause.message, stack:err.cause.stack || null } : null,
      context: redact(context),
      runtime: { node:process.version, platform:process.platform, arch:process.arch, pid:process.pid }
    };
    try {
      fs.mkdirSync(outputDir, { recursive:true });
      const serialized = JSON.stringify(report, null, 2) + '\n';
      fs.writeFileSync(path.join(outputDir, 'error-' + id + '.json'), serialized, { flag:'wx', mode:0o600 });
      fs.appendFileSync(path.join(outputDir, 'errors.jsonl'), JSON.stringify(report) + '\n', { mode:0o600 });
      return { reportId:id, file:path.join(outputDir, 'error-' + id + '.json') };
    } catch (writeError) {
      console.error(JSON.stringify({ level:'error', event:'error_report_write_failed', message:writeError.message, originalError:err.message }));
      return null;
    }
  }
  return { report };
}

module.exports = { createErrorReporter, redact };
