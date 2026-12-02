// Servidor del Mezzanine MZ para Render.
// - Sirve la página (public/index.html).
// - Recibe del agente on-premise (agent/sync-agent.ps1) la foto del WMS (POST /api/ingest).
// - La entrega al navegador (GET /api/snapshot) y avisa de cambios en vivo (GET /api/stream, SSE).
// Sin dependencias externas: solo módulos de Node.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const PORT = +process.env.PORT || 10000;
const INGEST_TOKEN = process.env.INGEST_TOKEN || '';
const APP_USER = process.env.APP_USER || '';
const APP_PASS = process.env.APP_PASS || '';
const STALE_SEC = +process.env.STALE_SEC || 300; // sin noticias del agente por más de esto = "desconectado"
const CACHE_FILE = process.env.CACHE_FILE || path.join(require('os').tmpdir(), 'mz-snapshot.json.gz');
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 60 * 1024 * 1024;

if (!INGEST_TOKEN) console.warn('[mz] OJO: INGEST_TOKEN no está definido; el agente no podrá enviar datos.');

// ---- Estado en memoria ----
const S = { gz: null, hash: null, meta: null, agentSeen: null };
const clients = new Set();

function loadCache() {
  try {
    const gz = fs.readFileSync(CACHE_FILE);
    const obj = JSON.parse(zlib.gunzipSync(gz).toString('utf8'));
    setSnapshot(obj, gz, false);
    console.log('[mz] Foto recuperada del caché local:', S.meta.v);
  } catch (e) { /* sin caché: se espera al agente */ }
}

function summarize(o) {
  return {
    v: o.v, gen: o.gen, src: o.src || 'WMS', days: o.days,
    n: { zp: (o.zp || []).length, pk: (o.pk || []).length, users: (o.users || []).length, acc: (o.acc || []).length },
  };
}

function setSnapshot(obj, gz, persist) {
  S.gz = gz || zlib.gzipSync(Buffer.from(JSON.stringify(obj)));
  S.hash = obj.hash || crypto.createHash('sha256').update(S.gz).digest('hex');
  S.meta = summarize(obj);
  if (persist) fs.writeFile(CACHE_FILE, S.gz, () => {});
}

function status() {
  const now = Date.now();
  const age = S.agentSeen ? Math.round((now - S.agentSeen) / 1000) : null;
  return { ok: !!S.gz, live: age != null && age <= STALE_SEC, agentAgeSec: age, hash: S.hash, ...(S.meta || {}) };
}

function broadcast(ev, data) {
  const msg = 'event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) { try { res.write(msg); } catch (e) { clients.delete(res); } }
}

// ---- Utilidades HTTP ----
function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({ 'Cache-Control': 'no-store' }, headers || {}));
  res.end(body);
}
const json = (res, code, obj) => send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8' });

function safeEq(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}
function bearerOk(req) {
  const h = req.headers.authorization || '';
  return INGEST_TOKEN && h.startsWith('Bearer ') && safeEq(h.slice(7), INGEST_TOKEN);
}
function viewerOk(req) {
  if (!APP_USER || !APP_PASS) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
  return safeEq(u, APP_USER) && safeEq(p.join(':'), APP_PASS);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validSnapshot(o) {
  return o && typeof o === 'object' && Array.isArray(o.zp) && Array.isArray(o.pk) && Array.isArray(o.users) && Array.isArray(o.acc) && o.v;
}

// ---- Archivos estáticos ----
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const staticCache = new Map();
function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'No encontrado');
    let c = staticCache.get(file);
    if (!c || c.mtime !== st.mtimeMs) {
      const raw = fs.readFileSync(file);
      c = { mtime: st.mtimeMs, raw, gz: zlib.gzipSync(raw), etag: '"' + crypto.createHash('md5').update(raw).digest('hex') + '"' };
      staticCache.set(file, c);
    }
    if (req.headers['if-none-match'] === c.etag) return send(res, 304, '', { ETag: c.etag });
    const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    send(res, 200, gz ? c.gz : c.raw, Object.assign({ 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', ETag: c.etag, 'Cache-Control': 'no-cache' }, gz ? { 'Content-Encoding': 'gzip' } : {}));
  });
}

// ---- Rutas ----
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    // Salud para Render (sin autenticación)
    if (p === '/healthz') return json(res, 200, { ok: true });

    // ---- Agente ----
    if (p === '/api/ping' && req.method === 'POST') {
      if (!bearerOk(req)) return json(res, 401, { error: 'unauthorized' });
      S.agentSeen = Date.now();
      let h = null; try { h = JSON.parse((await readBody(req)).toString('utf8')).hash; } catch (e) {}
      const need = !S.gz || !h || h !== S.hash;
      if (!need) broadcast('status', status());
      return json(res, 200, { need });
    }
    if (p === '/api/ingest' && req.method === 'POST') {
      if (!bearerOk(req)) return json(res, 401, { error: 'unauthorized' });
      let buf = await readBody(req);
      const isGz = (req.headers['content-encoding'] || '').includes('gzip') || (buf[0] === 0x1f && buf[1] === 0x8b);
      const raw = isGz ? zlib.gunzipSync(buf) : buf;
      const obj = JSON.parse(raw.toString('utf8'));
      if (!validSnapshot(obj)) return json(res, 400, { error: 'formato inválido' });
      setSnapshot(obj, isGz ? buf : null, true);
      S.agentSeen = Date.now();
      console.log('[mz] Foto recibida', S.meta.v, JSON.stringify(S.meta.n));
      broadcast('update', status());
      return json(res, 200, { ok: true, hash: S.hash });
    }

    // ---- Lectura (navegador) ----
    if (!viewerOk(req)) return send(res, 401, 'Autenticación requerida', { 'WWW-Authenticate': 'Basic realm="Mezzanine MZ", charset="UTF-8"' });

    if (p === '/api/status') return json(res, 200, status());
    if (p === '/api/snapshot') {
      if (!S.gz) return json(res, 503, { error: 'Todavía no hay datos del WMS: el agente de sincronización no ha enviado la primera foto.' });
      const etag = '"' + S.hash + '"';
      if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag });
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || ''))
        return send(res, 200, S.gz, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', ETag: etag });
      return send(res, 200, zlib.gunzipSync(S.gz), { 'Content-Type': 'application/json; charset=utf-8', ETag: etag });
    }
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 5000\n');
      res.write('event: status\ndata: ' + JSON.stringify(status()) + '\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Método no permitido');
    return serveStatic(req, res, p);
  } catch (e) {
    console.error('[mz] Error', p, e && e.message);
    return json(res, 500, { error: 'error interno' });
  }
});

// Latido SSE (evita que proxies corten la conexión) y estado del agente
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); } } }, 25000);
setInterval(() => broadcast('status', status()), 60000);

loadCache();
server.listen(PORT, () => console.log('[mz] Escuchando en el puerto', PORT));
