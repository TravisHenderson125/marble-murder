// Marble Murder server: serves the game page and relays online games between phones.
// No dependencies: plain Node.js (18+) with a tiny built-in WebSocket implementation.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PAGE = path.join(__dirname, 'public', 'index.html');
const MAX_DOCS = 5000;                 // safety cap on saved games
const GAME_TTL = 3 * 24 * 3600 * 1000; // forget games after 3 days

// ---------- shared state ----------
const docs = new Map();   // path -> { data, updated }
const subs = new Map();   // path -> Set(conn)
const leases = new Map(); // path -> { holder, exp }
const rooms = new Map();  // room name -> Map(conn -> presence)

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (url === '/' || url === '/index.html') {
    fs.readFile(PAGE, (err, buf) => {
      if (err) { res.writeHead(500); return res.end('Missing public/index.html'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  const STATIC = { '/apple-touch-icon.png': 'image/png', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png',
    '/favicon.png': 'image/png', '/icon.svg': 'image/svg+xml', '/manifest.webmanifest': 'application/manifest+json' };
  if (STATIC[url]) {
    fs.readFile(path.join(__dirname, 'public', url.slice(1)), (err, buf) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': STATIC[url], 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found');
});

// ---------- minimal WebSocket (RFC 6455) ----------
server.on('upgrade', (req, socket) => {
  if (req.url.split('?')[0] !== '/ws' || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const conn = { socket, peer: null, alive: true, buf: Buffer.alloc(0), frags: [], rooms: new Set(), subs: new Set() };
  socket.on('data', d => { conn.buf = Buffer.concat([conn.buf, d]); readFrames(conn); });
  socket.on('close', () => cleanup(conn));
  socket.on('error', () => cleanup(conn));
});

function readFrames(conn) {
  while (true) {
    const b = conn.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    if (len > 1024 * 1024) { conn.socket.destroy(); return; }
    const need = off + (masked ? 4 : 0) + len;
    if (b.length < need) return;
    let payload = b.subarray(off + (masked ? 4 : 0), need);
    if (masked) { const m = b.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
    conn.buf = b.subarray(need);
    if (op === 0x8) { try { conn.socket.end(Buffer.from([0x88, 0])); } catch (e) {} cleanup(conn); return; }
    if (op === 0x9) { sendFrame(conn, payload, 0xA); continue; }
    if (op === 0xA) { conn.alive = true; continue; }
    if (op === 0x1 || op === 0x0) {
      conn.frags.push(payload);
      if (fin) { const text = Buffer.concat(conn.frags).toString('utf8'); conn.frags = []; onMessage(conn, text); }
    }
  }
}
function sendFrame(conn, payload, op = 0x1) {
  const len = payload.length; let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  try { conn.socket.write(Buffer.concat([head, payload])); } catch (e) {}
}
const send = (conn, obj) => sendFrame(conn, Buffer.from(JSON.stringify(obj)));

// keep connections alive through Render's proxy, and drop dead ones
setInterval(() => {
  for (const r of rooms.values()) for (const c of r.keys()) {
    if (!c.alive) { c.socket.destroy(); cleanup(c); continue; }
    c.alive = false; sendFrame(c, Buffer.alloc(0), 0x9);
  }
}, 20000);

// ---------- messages ----------
const okPath = p => typeof p === 'string' && /^[A-Za-z0-9_.~:@+\-]+(\/[A-Za-z0-9_.~:@+\-]+)*$/.test(p) && p.length < 200;
function onMessage(conn, text) {
  let m; try { m = JSON.parse(text); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  const reply = (data, err) => { if (m.id != null) send(conn, err ? { re: m.id, err } : { re: m.id, data }); };
  switch (m.op) {
    case 'hello': conn.peer = String(m.peer || '').slice(0, 40); break;
    case 'get': if (!okPath(m.path)) return reply(null, 'invalid_argument'); reply(docs.has(m.path) ? docs.get(m.path).data : null); break;
    case 'set': {
      if (!okPath(m.path) || !m.data || typeof m.data !== 'object') return reply(null, 'invalid_argument');
      if (JSON.stringify(m.data).length > 256 * 1024) return reply(null, 'invalid_argument');
      if (!docs.has(m.path) && docs.size >= MAX_DOCS) prune(true);
      docs.set(m.path, { data: m.data, updated: Date.now() });
      reply(true);
      for (const c of subs.get(m.path) || []) send(c, { ev: 'doc', path: m.path, data: m.data });
      break;
    }
    case 'acquire': {
      if (!okPath(m.path)) return reply(null, 'invalid_argument');
      const now = Date.now(), l = leases.get(m.path), ttl = Math.min(600000, Math.max(1000, +m.ttl || 30000));
      if (l && l.exp > now && l.holder !== m.holder) return reply({ acquired: false });
      leases.set(m.path, { holder: String(m.holder), exp: now + ttl }); reply({ acquired: true });
      break;
    }
    case 'sub': {
      if (!okPath(m.path)) return;
      if (!subs.has(m.path)) subs.set(m.path, new Set());
      subs.get(m.path).add(conn); conn.subs.add(m.path);
      send(conn, { ev: 'doc', path: m.path, data: docs.has(m.path) ? docs.get(m.path).data : null });
      break;
    }
    case 'unsub': { const s = subs.get(m.path); if (s) s.delete(conn); conn.subs.delete(m.path); break; }
    case 'join': {
      if (typeof m.room !== 'string' || m.room.length > 60) return;
      if (!rooms.has(m.room)) rooms.set(m.room, new Map());
      rooms.get(m.room).set(conn, safePresence(m.presence)); conn.rooms.add(m.room); broadcastPeers(m.room);
      break;
    }
    case 'presence': { const r = rooms.get(m.room); if (r && r.has(conn)) { r.set(conn, safePresence(m.presence)); broadcastPeers(m.room); } break; }
    case 'leave': { const r = rooms.get(m.room); if (r) { r.delete(conn); conn.rooms.delete(m.room); broadcastPeers(m.room); } break; }
  }
}
const safePresence = p => (p && typeof p === 'object' && JSON.stringify(p).length <= 4096) ? p : {};
function broadcastPeers(name) {
  const r = rooms.get(name); if (!r) return;
  if (!r.size) { rooms.delete(name); return; }
  const peers = [...r.entries()].map(([c, presence]) => ({ peer: c.peer, presence }));
  for (const c of r.keys()) send(c, { ev: 'peers', room: name, peers });
}
function cleanup(conn) {
  if (conn.dead) return; conn.dead = true;
  for (const p of conn.subs) { const s = subs.get(p); if (s) { s.delete(conn); if (!s.size) subs.delete(p); } }
  for (const name of conn.rooms) { const r = rooms.get(name); if (r) { r.delete(conn); broadcastPeers(name); } }
}
function prune(force) {
  const now = Date.now();
  for (const [p, d] of docs) if (now - d.updated > GAME_TTL) docs.delete(p);
  if (force && docs.size >= MAX_DOCS) { const old = [...docs.entries()].sort((a, b) => a[1].updated - b[1].updated); for (const [p] of old.slice(0, 500)) docs.delete(p); }
  for (const [p, l] of leases) if (l.exp < now) leases.delete(p);
}
setInterval(prune, 3600 * 1000);

server.listen(PORT, () => console.log('Marble Murder running on port ' + PORT));
