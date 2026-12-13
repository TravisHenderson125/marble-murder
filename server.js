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

// ---------- saved data: Neon (DATABASE_URL) or memory ----------
const { PG } = require('./db');
const DBURL = process.env.DATABASE_URL || '';
const pg = DBURL ? new PG(DBURL) : null;
const mem = { players: new Map(), sessions: new Map(), results: new Map(), docs: new Map() };
let ready = Promise.resolve();
if (pg) {
  ready = (async () => {
    for (const q of [
      `create table if not exists mm_players(key text primary key, name text not null, pin text not null,
         wins int not null default 0, points int not null default 0, games int not null default 0,
         profile jsonb not null default '{}', created timestamptz default now(), updated timestamptz default now())`,
      `create table if not exists mm_sessions(token text primary key, player_key text not null, created timestamptz default now())`,
      `create table if not exists mm_results(game_id text not null, player_key text not null, won boolean not null,
         points int not null, at timestamptz default now(), primary key(game_id, player_key))`,
      `create table if not exists mm_docs(path text primary key, data jsonb not null, updated timestamptz default now())`,
      `alter table mm_results add column if not exists st jsonb not null default '{}'`
    ]) await pg.query(q);
    console.log('Connected to Neon: data is being saved.');
  })().catch(e => { console.error('Could not set up the database:', e.message); });
} else console.log('No DATABASE_URL set: accounts and the leaderboard are kept in memory only.');

const pub = r => r && ({ name: r.name, wins: r.wins | 0, points: r.points | 0, games: r.games | 0, skin: (r.profile && r.profile.skin) || 'classic' });
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function hashPin(pin) { const salt = crypto.randomBytes(12).toString('hex'); return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex'); }
function pinOk(pin, stored) {
  const [salt, h] = String(stored).split(':'); if (!salt || !h) return false;
  const a = crypto.scryptSync(pin, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const data = {
  async player(key) {
    await ready;
    if (!pg) return mem.players.get(key) || null;
    return (await pg.query('select * from mm_players where key=$1', [key]))[0] || null;
  },
  async create(key, name, pin, wins) {
    const row = { key, name, pin: hashPin(pin), wins, points: 0, games: 0, profile: {} };
    if (!pg) { if (mem.players.has(key)) return null; mem.players.set(key, row); return row; }
    return (await pg.query(`insert into mm_players(key,name,pin,wins) values($1,$2,$3,$4::int) on conflict do nothing returning *`,
      [key, name, row.pin, wins]))[0] || null;
  },
  async newSession(key) {
    const token = crypto.randomBytes(24).toString('base64url');
    if (!pg) mem.sessions.set(sha(token), key);
    else await pg.query('insert into mm_sessions(token,player_key) values($1,$2)', [sha(token), key]);
    return token;
  },
  async fromToken(token) {
    if (typeof token !== 'string' || token.length > 100) return null;
    await ready;
    if (!pg) { const k = mem.sessions.get(sha(token)); return k ? mem.players.get(k) : null; }
    return (await pg.query('select p.* from mm_sessions s join mm_players p on p.key=s.player_key where s.token=$1', [sha(token)]))[0] || null;
  },
  async endSession(token) {
    if (!pg) mem.sessions.delete(sha(token)); else await pg.query('delete from mm_sessions where token=$1', [sha(token)]);
  },
  async setSkin(key, skin) {
    if (!pg) { const p = mem.players.get(key); if (p) p.profile = { ...p.profile, skin }; return p; }
    return (await pg.query(`update mm_players set profile=profile||jsonb_build_object('skin',$2::text), updated=now() where key=$1 returning *`, [key, skin]))[0];
  },
  async result(gameId, key, won, points, st) {
    if (!pg) {
      const id = gameId + '|' + key, p = mem.players.get(key);
      if (!p || mem.results.has(id)) return { p, dup: true };
      mem.results.set(id, { key, won, points, st, at: new Date().toISOString() }); p.games++; p.points += points; if (won) p.wins++; return { p, dup: false };
    }
    const r = await pg.query(`with ins as (insert into mm_results(game_id,player_key,won,points,st) values($1,$2,$3::boolean,$4::int,$5::jsonb)
        on conflict do nothing returning 1)
      update mm_players set wins=wins+(case when $3::boolean then 1 else 0 end), points=points+$4::int, games=games+1, updated=now()
      where key=$2 and exists(select 1 from ins) returning *`, [gameId, key, won, points, st || {}]);
    if (r[0]) return { p: r[0], dup: false };
    return { p: await this.player(key), dup: true };
  },
  async history(key) {
    if (!pg) return [...mem.results.values()].filter(r => r.key === key).map(({ won, points, st, at }) => ({ won, points, st, at }));
    return pg.query('select won, points, st, at from mm_results where player_key=$1 order by at limit 3000', [key]);
  },
  async leaderboard() {
    await ready;
    const rows = !pg ? [...mem.players.values()]
      : await pg.query('select name,wins,points,games,profile from mm_players order by points desc, wins desc, name limit 200');
    return rows.map(pub).sort((a, b) => b.points - a.points || b.wins - a.wins || a.name.localeCompare(b.name));
  },
  async loadDoc(path) {
    if (!pg) return null;
    await ready;
    const r = await pg.query(`select data from mm_docs where path=$1 and updated > now() - interval '3 days'`, [path]);
    return r[0] ? r[0].data : null;
  },
  saveDoc(path, d) { if (pg) return pg.query(`insert into mm_docs(path,data,updated) values($1,$2::jsonb,now())
      on conflict(path) do update set data=excluded.data, updated=now()`, [path, d]); },
  prune() { if (pg) return pg.query(`delete from mm_docs where updated < now() - interval '3 days'`).catch(() => {}); }
};

// write game saves to Neon a moment after they change (not on every single move)
const dirty = new Map();
function persist(path, d) {
  if (!pg) return;
  clearTimeout((dirty.get(path) || {}).t);
  dirty.set(path, { d, t: setTimeout(() => flush(path), 1500) });
}
function flush(path) {
  const x = dirty.get(path); if (!x) return Promise.resolve(); dirty.delete(path); clearTimeout(x.t);
  return Promise.resolve(data.saveDoc(path, x.d)).catch(e => console.error('Save failed:', e.message));
}
async function ensureDoc(path) {
  if (docs.has(path) || !pg) return;
  try { const d = await data.loadDoc(path); if (d && !docs.has(path)) docs.set(path, { data: d, updated: Date.now() }); } catch (e) {}
}
process.on('SIGTERM', async () => { await Promise.all([...dirty.keys()].map(flush)); process.exit(0); });

// ---------- accounts and leaderboard API ----------
const fails = new Map(); // name key -> { n, until }
const keyOf = n => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
function readBody(req) {
  return new Promise((res, rej) => {
    let b = ''; req.on('data', d => { b += d; if (b.length > 20000) { rej(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch (e) { rej(e); } }); req.on('error', rej);
  });
}
async function api(req, res, url) {
  const out = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (url === '/api/leaderboard' && req.method === 'GET') return out(200, { players: await data.leaderboard(), saved: !!pg });
    if (req.method !== 'POST') return out(405, { error: 'Method not allowed' });
    const b = await readBody(req);
    if (url === '/api/check') { const p = await data.player(keyOf(b.name)); return out(200, { exists: !!p }); }
    if (url === '/api/login') {
      const name = String(b.name || '').trim().replace(/\s+/g, ' '), key = keyOf(name), pin = String(b.pin || '');
      if (!name || name.length > 14) return out(400, { error: 'Enter a name (up to 14 letters).' });
      if (!/^\d{4}$/.test(pin)) return out(400, { error: 'Your PIN must be 4 digits.' });
      const f = fails.get(key);
      if (f && f.until > Date.now()) return out(429, { error: 'Too many wrong PINs. Try again in a few minutes.' });
      let p = await data.player(key), created = false;
      if (!p) {
        if (!b.create) return out(404, { error: 'No player with that name yet.', missing: true });
        p = await data.create(key, name, pin, Math.max(0, Math.min(100, b.wins | 0)));
        if (!p) return out(409, { error: 'That name was just taken. Try another.' });
        created = true;
      } else if (!pinOk(pin, p.pin)) {
        const n = (f && f.until < Date.now() ? 0 : (f ? f.n : 0)) + 1;
        fails.set(key, { n: n >= 5 ? 0 : n, until: n >= 5 ? Date.now() + 5 * 60000 : 0 });
        return out(401, { error: n >= 5 ? 'Too many wrong PINs. Try again in 5 minutes.' : 'Wrong PIN.' });
      }
      fails.delete(key);
      return out(200, { token: await data.newSession(key), player: pub(p), created });
    }
    const me = await data.fromToken(b.token);
    if (!me) return out(401, { error: 'Please log in again.', relogin: true });
    if (url === '/api/me') return out(200, { player: pub(me) });
    if (url === '/api/logout') { await data.endSession(b.token); return out(200, { ok: true }); }
    if (url === '/api/skin') { if (typeof b.skin !== 'string' || b.skin.length > 20) return out(400, {}); return out(200, { player: pub(await data.setSkin(me.key, b.skin)) }); }
    if (url === '/api/stats') return out(200, { player: pub(me), games: await data.history(me.key) });
    if (url === '/api/result') {
      const gid = String(b.gameId || '');
      if (!/^[A-Za-z0-9_\-]{4,60}$/.test(gid)) return out(400, { error: 'bad game' });
      const won = !!b.won, pts = won ? Math.max(0, Math.min(35, b.points | 0)) : 0;
      const st = {};
      if (b.stats && typeof b.stats === 'object') for (const k of ['k', 'kd', 'b', 'bd', 'jk', 'tr', 't', 'n', 'turns'])
        if (Number.isFinite(+b.stats[k])) st[k] = Math.max(0, Math.min(5000, Math.round(+b.stats[k])));
      if (b.stats && (b.stats.mode === 'online' || b.stats.mode === 'local')) st.mode = b.stats.mode;
      const r = await data.result(gid, me.key, won, pts, st);
      return out(200, { player: pub(r.p), duplicate: r.dup });
    }
    return out(404, { error: 'Not found' });
  } catch (e) {
    console.error('API error:', e.message);
    return out(500, { error: 'Server problem. Try again.' });
  }
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url.startsWith('/api/')) return api(req, res, url);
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
    case 'get': if (!okPath(m.path)) return reply(null, 'invalid_argument');
      ensureDoc(m.path).then(() => reply(docs.has(m.path) ? docs.get(m.path).data : null)); break;
    case 'set': {
      if (!okPath(m.path) || !m.data || typeof m.data !== 'object') return reply(null, 'invalid_argument');
      if (JSON.stringify(m.data).length > 256 * 1024) return reply(null, 'invalid_argument');
      if (!docs.has(m.path) && docs.size >= MAX_DOCS) prune(true);
      docs.set(m.path, { data: m.data, updated: Date.now() });
      reply(true);
      persist(m.path, m.data);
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
      ensureDoc(m.path).then(() => send(conn, { ev: 'doc', path: m.path, data: docs.has(m.path) ? docs.get(m.path).data : null }));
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
setInterval(() => { prune(); data.prune(); }, 3600 * 1000);

server.listen(PORT, () => console.log('Marble Murder running on port ' + PORT));
