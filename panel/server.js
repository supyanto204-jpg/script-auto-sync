'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const HOST = process.env.OPS_PANEL_HOST || '127.0.0.1';
const PORT = Number(process.env.OPS_PANEL_PORT || 8787);
const TOKEN = process.env.OPS_PANEL_TOKEN || '';
const MAX_LOG_LINES = 150;
const services = new Map();

if (TOKEN.length < 32) {
  console.error('[ops-panel] OPS_PANEL_TOKEN wajib diisi minimal 32 karakter.');
  process.exit(1);
}

const definitions = {
  'auto-sync': {
    cwd: ROOT,
    command: process.execPath,
    args: ['src/index.js'],
    required: ['config.json'],
  },
  'whatsapp-jpm': {
    cwd: path.join(ROOT, 'services/whatsapp-jpm/app'),
    command: process.execPath,
    args: ['index.js'],
    required: ['package.json', 'config.json'],
  },
};

function stateFor(id) {
  if (!services.has(id)) services.set(id, { child: null, status: 'stopped', startedAt: null, logs: [], lastExit: null });
  return services.get(id);
}
function appendLog(id, line, stream = 'out') {
  const s = stateFor(id);
  s.logs.push({ at: new Date().toISOString(), stream, line: String(line).slice(0, 2000) });
  if (s.logs.length > MAX_LOG_LINES) s.logs.splice(0, s.logs.length - MAX_LOG_LINES);
}
function isAuthorized(req) {
  const header = req.headers.authorization || '';
  const candidate = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(candidate);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function send(res, status, payload, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(payload) : payload);
}
function configCheck(id) {
  const def = definitions[id];
  const missing = def.required.filter((file) => !fs.existsSync(path.join(def.cwd, file)));
  if (id === 'whatsapp-jpm' && fs.existsSync(path.join(def.cwd, 'package.json')) && !fs.existsSync(path.join(def.cwd, 'node_modules'))) {
    missing.push('node_modules (jalankan npm install di services/whatsapp-jpm/app)');
  }
  return { valid: missing.length === 0, missing };
}
function snapshot(id) {
  const s = stateFor(id);
  const check = configCheck(id);
  return {
    id,
    status: s.child && s.child.exitCode === null ? 'running' : s.status,
    pid: s.child && s.child.exitCode === null ? s.child.pid : null,
    uptimeSeconds: s.startedAt && s.child && s.child.exitCode === null ? Math.floor((Date.now() - s.startedAt) / 1000) : 0,
    config: check,
    lastExit: s.lastExit,
    recentLogs: s.logs.slice(-30),
  };
}
function startService(id) {
  const def = definitions[id];
  if (!def) throw new Error('Service tidak dikenal.');
  const s = stateFor(id);
  if (s.child && s.child.exitCode === null) return snapshot(id);
  const check = configCheck(id);
  if (!check.valid) throw new Error('Konfigurasi belum siap: ' + check.missing.join(', '));
  const child = spawn(def.command, def.args, {
    cwd: def.cwd,
    env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  });
  s.child = child;
  s.status = 'running';
  s.startedAt = Date.now();
  s.lastExit = null;
  appendLog(id, 'Process started by authenticated operations panel.');
  child.stdout.on('data', (buf) => buf.toString().split(/\r?\n/).filter(Boolean).forEach((line) => appendLog(id, line, 'out')));
  child.stderr.on('data', (buf) => buf.toString().split(/\r?\n/).filter(Boolean).forEach((line) => appendLog(id, line, 'err')));
  child.on('error', (error) => appendLog(id, error.message, 'err'));
  child.on('exit', (code, signal) => {
    s.status = 'stopped';
    s.lastExit = { code, signal, at: new Date().toISOString() };
    s.child = null;
    s.startedAt = null;
    appendLog(id, `Process exited (code=${code}, signal=${signal}).`, 'system');
  });
  return snapshot(id);
}
async function stopService(id) {
  if (!definitions[id]) throw new Error('Service tidak dikenal.');
  const s = stateFor(id);
  const child = s.child;
  if (!child || child.exitCode !== null) return snapshot(id);
  appendLog(id, 'Graceful stop requested by authenticated operations panel.', 'system');
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const done = () => resolve();
    child.once('exit', done);
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 8000).unref();
  });
  return snapshot(id);
}
async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 8192) throw new Error('Request terlalu besar.');
  }
  return body ? JSON.parse(body) : {};
}
function audit(id, action, ok, detail = '') {
  const record = { at: new Date().toISOString(), service: id, action, ok, detail };
  const dir = path.join(ROOT, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'ops-audit.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'), 'text/html; charset=utf-8');
    }
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
    if (!isAuthorized(req)) return send(res, 401, { error: 'Unauthorized' });
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, { services: Object.keys(definitions).map(snapshot), serverTime: new Date().toISOString() });
    }
    const match = url.pathname.match(/^\/api\/services\/([a-z-]+)\/(start|stop|restart)$/);
    if (req.method === 'POST' && match) {
      const [, id, action] = match;
      if (!definitions[id]) return send(res, 404, { error: 'Service tidak dikenal.' });
      const body = await readBody(req);
      if (body.confirm !== true) return send(res, 400, { error: 'Konfirmasi tindakan wajib.' });
      try {
        let result;
        if (action === 'start') result = startService(id);
        if (action === 'stop') result = await stopService(id);
        if (action === 'restart') { await stopService(id); result = startService(id); }
        audit(id, action, true);
        return send(res, 200, { service: result });
      } catch (error) {
        audit(id, action, false, error.message);
        return send(res, 409, { error: error.message });
      }
    }
    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    return send(res, 400, { error: error.message || 'Bad request' });
  }
});

server.listen(PORT, HOST, () => console.log(`[ops-panel] listening on http://${HOST}:${PORT}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await Promise.all(Object.keys(definitions).map(stopService));
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  });
}
