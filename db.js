// Tiny Postgres client for Neon (no npm packages needed).
// Speaks the Postgres wire protocol over TLS with SCRAM-SHA-256 login, one connection, queries run in order.
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

class PG {
  constructor(url) {
    const u = new URL(url);
    this.cfg = {
      host: u.hostname, port: +u.port || 5432,
      user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.slice(1)) || 'postgres',
      ssl: (u.searchParams.get('sslmode') || 'require') !== 'disable',
      options: u.searchParams.get('options') || ''
    };
    this.chain = Promise.resolve();
    this.c = null;
    this.idle = null;
  }

  // Run one SQL statement with $1, $2… parameters. Returns an array of row objects.
  query(text, params = []) {
    const run = () => this._withRetry(text, params);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async _withRetry(text, params) {
    try { return await this._query(text, params); }
    catch (e) {
      if (e.pg) throw e;            // a real SQL error: don't retry
      this._drop();
      return this._query(text, params); // connection problem (e.g. Neon went to sleep): reconnect once
    }
  }

  async _query(text, params) {
    clearTimeout(this.idle);
    if (!this.c) this.c = await this._connect();
    const c = this.c;
    const res = await new Promise((resolve, reject) => {
      c.pending = { resolve, reject, fields: [], rows: [], err: null };
      const vals = params.map(v => v == null ? null : Buffer.from(typeof v === 'object' ? JSON.stringify(v) : String(v), 'utf8'));
      let bind = Buffer.concat([cstr(''), cstr(''), i16(0), i16(vals.length)]);
      for (const v of vals) bind = Buffer.concat([bind, v == null ? i32(-1) : Buffer.concat([i32(v.length), v])]);
      bind = Buffer.concat([bind, i16(0)]);
      c.sock.write(Buffer.concat([
        msg('P', Buffer.concat([cstr(''), cstr(text), i16(0)])),
        msg('B', bind),
        msg('D', Buffer.concat([Buffer.from('P'), cstr('')])),
        msg('E', Buffer.concat([cstr(''), i32(0)])),
        msg('S', Buffer.alloc(0))
      ]));
    });
    this.idle = setTimeout(() => this._drop(true), 60000); // let Neon sleep when the app is quiet
    return res;
  }

  _drop(polite) {
    const c = this.c; this.c = null;
    if (!c) return;
    try { if (polite) c.sock.write(msg('X', Buffer.alloc(0))); c.sock.end(); c.sock.destroy(); } catch (e) {}
  }

  _connect() {
    const cfg = this.cfg;
    return new Promise((resolve, reject) => {
      let done = false;
      const fail = e => { if (!done) { done = true; reject(e); } else if (c.pending) { const p = c.pending; c.pending = null; p.reject(e); } if (this.c === c) this.c = null; };
      const c = { sock: null, buf: Buffer.alloc(0), pending: null };
      const raw = net.connect(cfg.port, cfg.host);
      raw.setTimeout(20000, () => raw.destroy(new Error('Database connection timed out')));
      raw.on('error', fail);
      const start = sock => {
        c.sock = sock;
        sock.on('error', fail);
        sock.on('close', () => fail(new Error('Database connection closed')));
        const p = [['user', cfg.user], ['database', cfg.database], ['client_encoding', 'UTF8'], ['application_name', 'marble-murder']];
        if (cfg.options) p.push(['options', cfg.options]);
        const body = Buffer.concat([i32(196608), ...p.map(([k, v]) => Buffer.concat([cstr(k), cstr(v)])), Buffer.from([0])]);
        sock.write(Buffer.concat([i32(body.length + 4), body]));
        let scram = null;
        sock.on('data', d => {
          c.buf = Buffer.concat([c.buf, d]);
          while (c.buf.length >= 5) {
            const len = c.buf.readInt32BE(1);
            if (c.buf.length < len + 1) break;
            const type = String.fromCharCode(c.buf[0]), b = c.buf.subarray(5, len + 1);
            c.buf = c.buf.subarray(len + 1);
            try { handle(type, b); } catch (e) { fail(e); }
          }
        });
        const handle = (type, b) => {
          if (type === 'R') {
            const code = b.readInt32BE(0);
            if (code === 0) return;
            if (code === 3) return sock.write(msg('p', cstr(cfg.password)));
            if (code === 5) {
              const h = md5(md5(cfg.password + cfg.user) + b.subarray(4, 8).toString('binary'));
              return sock.write(msg('p', cstr('md5' + h)));
            }
            if (code === 10) {
              const mechs = b.subarray(4).toString('utf8').split('\0');
              if (!mechs.includes('SCRAM-SHA-256')) throw new Error('Unsupported database login method');
              const nonce = crypto.randomBytes(18).toString('base64');
              scram = { nonce, first: 'n=*,r=' + nonce };
              const data = Buffer.from('n,,' + scram.first);
              return sock.write(msg('p', Buffer.concat([cstr('SCRAM-SHA-256'), i32(data.length), data])));
            }
            if (code === 11) {
              const sf = b.subarray(4).toString('utf8'), a = Object.fromEntries(sf.split(',').map(x => [x[0], x.slice(2)]));
              if (!a.r || !a.r.startsWith(scram.nonce)) throw new Error('Database login failed (bad nonce)');
              const salted = crypto.pbkdf2Sync(cfg.password.normalize('NFKC'), Buffer.from(a.s, 'base64'), +a.i, 32, 'sha256');
              const clientKey = hmac(salted, 'Client Key'), stored = crypto.createHash('sha256').update(clientKey).digest();
              const noProof = 'c=biws,r=' + a.r, auth = scram.first + ',' + sf + ',' + noProof;
              const sig = hmac(stored, auth), proof = Buffer.alloc(32);
              for (let i = 0; i < 32; i++) proof[i] = clientKey[i] ^ sig[i];
              scram.serverSig = hmac(hmac(salted, 'Server Key'), auth).toString('base64');
              return sock.write(msg('p', Buffer.from(noProof + ',p=' + proof.toString('base64'))));
            }
            if (code === 12) {
              const v = b.subarray(4).toString('utf8').replace(/^v=/, '').split(',')[0];
              if (v !== scram.serverSig) throw new Error('Database server signature did not match');
              return;
            }
            throw new Error('Unsupported database login request ' + code);
          }
          if (type === 'E') {
            const e = pgError(b);
            if (!done) { done = true; sock.destroy(); return reject(e); }
            if (c.pending) c.pending.err = e;
            return;
          }
          if (type === 'Z') {
            if (!done) { done = true; raw.setTimeout(0); return resolve(c); }
            const p = c.pending; c.pending = null;
            if (p) p.err ? p.reject(p.err) : p.resolve(p.rows);
            return;
          }
          if (!c.pending) return;
          if (type === 'T') {
            const n = b.readInt16BE(0); let o = 2; const f = [];
            for (let i = 0; i < n; i++) { const z = b.indexOf(0, o); const name = b.toString('utf8', o, z); o = z + 1; const oid = b.readInt32BE(o + 6); o += 18; f.push({ name, oid }); }
            c.pending.fields = f;
          } else if (type === 'D') {
            const n = b.readInt16BE(0); let o = 2; const row = {};
            for (let i = 0; i < n; i++) {
              const l = b.readInt32BE(o); o += 4; const f = c.pending.fields[i] || { name: 'c' + i, oid: 25 };
              if (l < 0) { row[f.name] = null; continue; }
              row[f.name] = parse(b.toString('utf8', o, o + l), f.oid); o += l;
            }
            c.pending.rows.push(row);
          }
        };
      };
      raw.on('connect', () => {
        if (!cfg.ssl) return start(raw);
        raw.write(Buffer.concat([i32(8), i32(80877103)]));
        raw.once('data', d => {
          if (d[0] !== 0x53) return fail(new Error('Database does not support SSL'));
          const s = tls.connect({ socket: raw, servername: cfg.host });
          s.once('secureConnect', () => start(s));
          s.on('error', fail);
        });
      });
    });
  }
}

function parse(s, oid) {
  if (oid === 16) return s === 't';
  if (oid === 20 || oid === 21 || oid === 23 || oid === 700 || oid === 701 || oid === 1700) return Number(s);
  if (oid === 114 || oid === 3802) return JSON.parse(s);
  return s;
}
function pgError(b) {
  const f = {}; let o = 0;
  while (o < b.length && b[o]) { const k = String.fromCharCode(b[o]); const z = b.indexOf(0, o + 1); f[k] = b.toString('utf8', o + 1, z); o = z + 1; }
  const e = new Error(f.M || 'Database error'); e.pg = true; e.code = f.C; return e;
}
const i16 = n => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const cstr = s => Buffer.from(s + '\0', 'utf8');
const msg = (t, body) => Buffer.concat([Buffer.from(t), i32(body.length + 4), body]);
const md5 = s => crypto.createHash('md5').update(s, 'binary').digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();

module.exports = { PG };
