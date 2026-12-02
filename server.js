// Servidor del Mezzanine MZ para Render (v2: tiempo real).
// - Sirve la página (public/index.html).
// - Recibe del agente on-premise (agent/sync-agent.ps1):
//     POST /api/full   foto completa (31 días de acciones, ZP, picks 90 días, usuarios)
//     POST /api/delta  cada segundo: acciones nuevas o modificadas, anuladas y, si cambió, la ZP
// - Entrega al navegador: GET /api/snapshot (estado completo) y GET /api/stream (SSE con cada cambio, al instante).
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
const STALE_SEC = +process.env.STALE_SEC || 15; // sin noticias del agente por más de esto = "sin conexión"
const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 80 * 1024 * 1024;

if (!INGEST_TOKEN) console.warn('[mz] OJO: INGEST_TOKEN no está definido; el agente no podrá enviar datos.');

// ---- Estado ----
// rows: id de acción -> fila [id, tipo, situación, usuario, creación, atención, finalización, ubic. origen, ubic. destino,
//                             artículo, unid. origen, unid. destino, expedición, confirmación]
const S = { baseId: null, gen: null, src: null, days: null, zp: null, pk: null, users: null, rows: new Map(), seq: 0, agentSeen: null, snapCache: null };
const clients = new Set();

function status() {
  const age = S.agentSeen ? (Date.now() - S.agentSeen) / 1000 : null;
  return { ok: !!S.baseId, live: age != null && age <= STALE_SEC, agentAgeSec: age == null ? null : Math.round(age), seq: S.seq, gen: S.gen, src: S.src, days: S.days,
           n: S.baseId ? { rows: S.rows.size, zp: S.zp.length, pk: S.pk.length, users: S.users.length } : null };
}
function broadcast(ev, data) {
  const msg = 'event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const res of clients) { try { res.write(msg); } catch (e) { clients.delete(res); } }
}
function snapshotGz() {
  if (S.snapCache && S.snapCache.seq === S.seq) return S.snapCache;
  const body = JSON.stringify({ seq: S.seq, baseId: S.baseId, gen: S.gen, src: S.src, days: S.days, zp: S.zp, pk: S.pk, users: S.users, rows: [...S.rows.values()] });
  S.snapCache = { seq: S.seq, gz: zlib.gzipSync(Buffer.from(body), { level: 6 }), etag: '"' + S.baseId + '-' + S.seq + '"' };
  return S.snapCache;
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
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try {
        let buf = Buffer.concat(chunks);
        if ((req.headers['content-encoding'] || '').includes('gzip') || (buf[0] === 0x1f && buf[1] === 0x8b)) buf = zlib.gunzipSync(buf);
        resolve(JSON.parse(buf.toString('utf8')));
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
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
  const p = new URL(req.url, 'http://x').pathname;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true });

    // ---- Agente ----
    if (p === '/api/full' && req.method === 'POST') {
      if (!bearerOk(req)) return json(res, 401, { error: 'unauthorized' });
      const o = await readJson(req);
      if (!o.baseId || !Array.isArray(o.rows) || !Array.isArray(o.zp) || !Array.isArray(o.pk) || !Array.isArray(o.users)) return json(res, 400, { error: 'formato inválido' });
      S.baseId = o.baseId; S.gen = o.gen; S.src = o.src || 'WMS'; S.days = o.days;
      S.zp = o.zp; S.pk = o.pk; S.users = o.users;
      S.rows = new Map(o.rows.map(r => [String(r[0]), r]));
      S.seq++; S.agentSeen = Date.now(); S.snapCache = null;
      console.log('[mz] Foto completa', S.gen, 'acciones', S.rows.size, 'zp', S.zp.length);
      broadcast('reload', status());
      return json(res, 200, { ok: true, seq: S.seq });
    }
    if (p === '/api/delta' && req.method === 'POST') {
      if (!bearerOk(req)) return json(res, 401, { error: 'unauthorized' });
      const o = await readJson(req);
      if (!S.baseId || o.baseId !== S.baseId) return json(res, 200, { ok: false, need: 'full' });
      S.agentSeen = Date.now(); S.gen = o.gen;
      const up = Array.isArray(o.up) ? o.up : [], rm = Array.isArray(o.rm) ? o.rm.map(String) : [];
      const zp = Array.isArray(o.zp) ? o.zp : null, pk = Array.isArray(o.pk) ? o.pk : null, users = Array.isArray(o.users) ? o.users : null;
      if (up.length || rm.length || zp || pk || users) {
        up.forEach(r => S.rows.set(String(r[0]), r));
        rm.forEach(id => S.rows.delete(id));
        if (zp) S.zp = zp;
        if (pk) S.pk = pk;
        if (users) S.users = users;
        S.seq++;
        broadcast('delta', { seq: S.seq, gen: S.gen, up, rm, zp, pk, users });
      } else {
        broadcast('tick', { seq: S.seq, gen: S.gen });   // lectura sin cambios: la página muestra la hora de la última lectura
      }
      return json(res, 200, { ok: true, seq: S.seq });
    }

    // ---- Lectura (navegador) ----
    if (!viewerOk(req)) return send(res, 401, 'Autenticación requerida', { 'WWW-Authenticate': 'Basic realm="Mezzanine MZ", charset="UTF-8"' });
    if (p === '/api/status') return json(res, 200, status());
    if (p === '/api/snapshot') {
      if (!S.baseId) return json(res, 503, { error: 'Todavía no hay datos del WMS: el agente de sincronización no ha enviado la primera foto.' });
      const c = snapshotGz();
      if (req.headers['if-none-match'] === c.etag) return send(res, 304, '', { ETag: c.etag });
      if (/\bgzip\b/.test(req.headers['accept-encoding'] || ''))
        return send(res, 200, c.gz, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', ETag: c.etag });
      return send(res, 200, zlib.gunzipSync(c.gz), { 'Content-Type': 'application/json; charset=utf-8', ETag: c.etag });
    }
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('retry: 3000\n');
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

// Latido SSE y estado (para que la página detecte si el agente dejó de reportar)
setInterval(() => { for (const res of clients) { try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); } } }, 20000);
setInterval(() => broadcast('status', status()), 5000);

server.listen(PORT, () => console.log('[mz] Escuchando en el puerto', PORT));
