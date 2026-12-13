// API Padel pour Cloudflare Workers (appelée seulement pour /api/*).
// Stockage : base D1 (liaison "DB"). Mot de passe admin : variable ADMIN_PASSWORD.
// Version portée de api.mjs (Netlify) : mêmes routes, mêmes formats.

const TABLES = ['tournaments', 'pub'];
const json = (o, status = 200) => new Response(JSON.stringify(o), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
async function sha256Hex(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function tokenFor(pw) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode('padel-admin-v1')));
}
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/* ---- Comptes juges-arbitres : identifiant + mot de passe créés par l'administrateur ---- */
const LOGIN_RE = /^[a-z0-9_-]{2,24}$/;
async function hmacHex(pw, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
async function pbkdf2(password, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map(h => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256));
}
const judgeToken = async (pw, login, hash) => 'j.' + login + '.' + await hmacHex(pw, 'padel-judge-v1:' + login + ':' + hash);
/* Renvoie { role: 'admin' | 'judge', login, name } ou null */
async function auth(req, store, pw) {
  if (!pw) return null;
  const h = req.headers.get('authorization') || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t) return null;
  if (!t.includes('.')) return safeEqual(t, await tokenFor(pw)) ? { role: 'admin', login: 'admin', name: 'Administrateur' } : null;
  const [pfx, login, sig] = t.split('.');
  if (pfx !== 'j' || !LOGIN_RE.test(login || '') || !sig) return null;
  const user = await store.get('users/' + login);
  if (!user) return null;
  return safeEqual(sig, (await judgeToken(pw, login, user.hash)).split('.')[2]) ? { role: 'judge', login, name: user.name } : null;
}
async function isAdmin(req, store, pw) { const a = await auth(req, store, pw); return !!a && a.role === 'admin'; }
/* Propriétaire d'un tournoi : null s'il n'existe pas encore */
async function ownerOf(store, tid) {
  const t = await store.get('tournaments/' + tid).catch(() => null);
  if (t) return t.owner || 'admin';
  const p = await store.get('pub/' + tid).catch(() => null);
  return p ? (p.owner || 'admin') : null;
}
const canManage = async (a, store, tid) => !!a && (a.role === 'admin' || (await ownerOf(store, tid)) === a.login);
function stripContacts(raw) {
  try {
    const o = JSON.parse(raw);
    (o.pairs || []).forEach(p => ['a', 'b'].forEach(k => { if (p && p[k]) { p[k].email = ''; p[k].tel = ''; p[k].naissance = ''; } }));
    return JSON.stringify(o);
  } catch (e) { return ''; }
}

// Petit "magasin" clé/valeur au-dessus de D1 (table kv : key, value)
function makeStore(db) {
  // Crée la table au premier appel si elle n'existe pas encore
  const ready = db.prepare('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  const wrap = (f) => async (...a) => { await ready; return f(...a); };
  const raw = {
    async get(key) {
      const r = await db.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
      return r ? JSON.parse(r.value) : null;
    },
    async setJSON(key, val) {
      await db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .bind(key, JSON.stringify(val)).run();
    },
    async delete(key) { await db.prepare('DELETE FROM kv WHERE key = ?').bind(key).run(); },
    async listJSON(prefix) {
      const { results } = await db.prepare('SELECT value FROM kv WHERE substr(key, 1, ?) = ?').bind(prefix.length, prefix).all();
      return results.map(r => { try { return JSON.parse(r.value); } catch (e) { return null; } }).filter(Boolean);
    }
  };
  return { get: wrap(raw.get), setJSON: wrap(raw.setJSON), delete: wrap(raw.delete), listJSON: wrap(raw.listJSON) };
}

/* ---- Mes Pronos : pronostics publics (un enregistrement par appareil) ---- */
const hashDev = async (dev) => (await sha256Hex('padel-dev:' + dev)).slice(0, 16);
function cleanPicks(src) {
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const k of Object.keys(src).slice(0, 400)) {
    if (!/^[\w.]{1,12}$/.test(k)) continue;
    const p = src[k];
    if (k === 'W' || /^G\d{1,2}$/.test(k)) {
      if (p && typeof p.p === 'string' && /^[\w-]{1,24}$/.test(p.p)) out[k] = { p: p.p };
      continue;
    }
    if (!p || (p.w !== 'a' && p.w !== 'b') || typeof p.a !== 'string' || typeof p.b !== 'string' || p.a.length > 24 || p.b.length > 24) continue;
    let s = null;
    if (Array.isArray(p.s) && p.s.length === 2) {
      const x = Number(p.s[0]), y = Number(p.s[1]);
      if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x <= 99 && y <= 99 && ((p.w === 'a') === (x > y)) && x !== y) s = [x, y];
    }
    out[k] = { w: p.w, a: p.a, b: p.b, s };
  }
  return out;
}
async function lockedIds(store, tid) {
  const locked = new Set();
  try {
    const row = await store.get('pub/' + tid);
    if (row && row.json) {
      const st = JSON.parse(row.json);
      /* les pronos restent ouverts pendant les 10 premières minutes d'un match, puis se ferment */
      const WIN = 10 * 60 * 1000, now = Date.now();
      Object.keys(st.starts || {}).forEach(id => { const t = +st.starts[id]; if (t && now - t > WIN) locked.add(id); });
      Object.keys(st.scores || {}).forEach(id => { const v = st.scores[id], t = +(st.starts || {})[id]; if (v && (v.a !== '' && v.a != null || v.b !== '' && v.b != null) && !(t && now - t <= WIN)) locked.add(id); });
      /* vainqueur du tournoi / de poule : fermés quand le premier match est verrouillé */
      if (locked.size) { locked.add('W'); for (let g = 1; g <= 40; g++) locked.add('G' + g); }
    }
  } catch (e) { /* pas de verrou si le tournoi n'est pas publié */ }
  return locked;
}


let _chReady = null;
function chReady(db) {
  if (!_chReady) _chReady = db.prepare('CREATE TABLE IF NOT EXISTS cheers (tid TEXT NOT NULL, pk TEXT NOT NULL, dev TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (tid, pk, dev))').run()
    .catch(e => { _chReady = null; throw e; });
  return _chReady;
}
const CHEERS_MAX = 3;
const parisDay = (t) => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris' }).format(new Date(t));
let _presReady = null;
function presReady(db) {
  if (!_presReady) _presReady = (async () => {
    await db.prepare('CREATE TABLE IF NOT EXISTS presence (sid TEXT PRIMARY KEY, ts INTEGER NOT NULL, tid TEXT)').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS visitors (day TEXT NOT NULL, sid TEXT NOT NULL, PRIMARY KEY (day, sid))').run();
    await db.prepare('CREATE TABLE IF NOT EXISTS hits (day TEXT PRIMARY KEY, n INTEGER NOT NULL)').run();
  })().catch(e => { _presReady = null; throw e; });
  return _presReady;
}

/* Envoi : Resend si RESEND_API_KEY est défini, sinon liaison Cloudflare Email (EMAIL) */
async function sendMail(env, m) {
  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.RESEND_API_KEY },
      body: JSON.stringify({ from: m.from.name + ' <' + m.from.email + '>', to: m.to, subject: m.subject, text: m.text, ...(m.replyTo ? { reply_to: m.replyTo } : {}) })
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const e = new Error(j.message || ('http ' + r.status)); e.code = j.name || ('http_' + r.status); throw e;
    }
    return r.json();
  }
  return env.EMAIL.send(m);
}

async function handle(req, store, pw, env) {
  const url = new URL(req.url);
  const parts = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);
  try {
    if (req.method === 'POST' && parts[0] === 'login') {
      const body = await req.json().catch(() => ({}));
      if (!pw) return json({ error: 'no_password_configured' }, 500);
      const given = typeof body.password === 'string' ? body.password.trim() : '';
      const login = typeof body.login === 'string' ? body.login.trim().toLowerCase() : '';
      if (!login || login === 'admin') {
        if (safeEqual(given, pw)) return json({ token: await tokenFor(pw), role: 'admin', login: 'admin', name: 'Administrateur' });
        return json({ error: 'bad_password' }, 401);
      }
      const user = LOGIN_RE.test(login) ? await store.get('users/' + login) : null;
      if (user && safeEqual(await pbkdf2(given, user.salt), user.hash)) {
        return json({ token: await judgeToken(pw, login, user.hash), role: 'judge', login, name: user.name });
      }
      return json({ error: 'bad_password' }, 401);
    }
    /* envoi des convocations : un mail par paire depuis l'adresse globale, + un récapitulatif en copie */
    if (req.method === 'POST' && parts[0] === 'send-convocations') {
      const a = await auth(req, store, pw);
      if (!a) return json({ error: 'unauthorized' }, 401);
      if (!env || !(env.RESEND_API_KEY || env.EMAIL)) return json({ error: 'email_not_configured' }, 501);
      const b = await req.json().catch(() => ({}));
      const EM = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
      const msgs = Array.isArray(b.messages) ? b.messages.slice(0, 40) : [];
      const copy = typeof b.copy === 'string' && EM.test(b.copy.trim()) ? b.copy.trim() : '';
      const FROM = { email: 'convocations@tournois-badpad.fr', name: 'Bad Pad – Convocations' };
      const sent = [], failed = [];
      for (const m of msgs) {
        const to = (Array.isArray(m.to) ? m.to : []).map(x => String(x).trim()).filter(x => EM.test(x)).slice(0, 4);
        const subject = String(m.subject || '').replace(/[\r\n]+/g, ' ').slice(0, 200);
        const text = String(m.text || '').slice(0, 8000);
        if (!to.length || !subject || !text) { failed.push({ to, code: 'invalid' }); continue; }
        try {
          const msg = { from: FROM, to, subject, text };
          if (copy) msg.replyTo = copy;
          await sendMail(env, msg);
          sent.push(to);
        } catch (e) { failed.push({ to, code: (e && e.code) || 'error', message: String((e && e.message) || '').slice(0, 160) }); }
      }
      let copySent = false;
      if (copy && b.recap) {
        try {
          await sendMail(env, { from: FROM, to: [copy], subject: String(b.recapSubject || 'Copie des convocations').slice(0, 200), text: String(b.recap).slice(0, 20000) });
          copySent = true;
        } catch (e) { /* la copie ne bloque pas l'envoi */ }
      }
      return json({ sent: sent.length, failed, copySent });
    }
    /* ---- fréquentation : les spectateurs « pingent » ; seul le pro peut lire les chiffres ---- */
    if (parts[0] === 'ping' && req.method === 'POST' && env && env.DB) {
      const b = await req.json().catch(() => ({}));
      const sid = String(b.sid || '');
      if (!/^[\w-]{8,40}$/.test(sid)) return json({ ok: false }, 400);
      const tid = /^[\w-]{1,80}$/.test(b.tid || '') ? b.tid : '';
      await presReady(env.DB);
      const now = Date.now(), day = parisDay(now);
      await env.DB.prepare('INSERT INTO presence (sid, ts, tid) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET ts = excluded.ts, tid = excluded.tid').bind(sid, now, tid).run();
      if (b.first) {
        const ins = await env.DB.prepare('INSERT OR IGNORE INTO visitors (day, sid) VALUES (?, ?)').bind(day, sid).run();
        await env.DB.prepare('INSERT INTO hits (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1').bind(day).run();
      }
      return json({ ok: true });
    }
    if (parts[0] === 'stats' && req.method === 'GET') {
      const a = await auth(req, store, pw);
      if (!a) return json({ error: 'unauthorized' }, 401);
      if (!env || !env.DB) return json({ error: 'no_db' }, 501);
      await presReady(env.DB);
      const now = Date.now(), day = parisDay(now);
      const one = async (q, ...v) => (await env.DB.prepare(q).bind(...v).first()) || {};
      const online = (await one('SELECT COUNT(*) c FROM presence WHERE ts > ?', now - 100000)).c || 0;
      const todayHits = (await one('SELECT n FROM hits WHERE day = ?', day)).n || 0;
      const todayUnique = (await one('SELECT COUNT(*) c FROM visitors WHERE day = ?', day)).c || 0;
      const totalHits = (await one('SELECT COALESCE(SUM(n),0) c FROM hits')).c || 0;
      const totalUnique = (await one('SELECT COUNT(DISTINCT sid) c FROM visitors')).c || 0;
      const peak = (await one('SELECT COUNT(*) c FROM presence WHERE ts > ?', now - 3600000)).c || 0;
      let players = 0, tourn = 0;
      try {
        const vs = await store.listJSON('votes/');
        const names = new Set(), tids = new Set();
        for (const v of vs) { if (v && v.h) { names.add(v.h); } }
        players = names.size; tourn = tids.size;
      } catch (e) {}
      if (Math.random() < 0.05) await env.DB.prepare('DELETE FROM presence WHERE ts < ?').bind(now - 86400000).run();
      return json({ online, lastHour: peak, today: { visits: todayHits, unique: todayUnique }, total: { visits: totalHits, unique: totalUnique }, players });
    }
    if (req.method === 'GET' && parts[0] === 'me') {
      const a = await auth(req, store, pw);
      return a ? json(a) : json({ error: 'unauthorized' }, 401);
    }
    if (req.method === 'GET' && parts[0] === 'pn-import') {
      if (!(await isAdmin(req, store, pw))) return json({ error: 'unauthorized' }, 401);
      try { return json(await pnImport()); } catch (e) { return json({ error: 'padel-now', detail: String(e && e.message || e) }, 502); }
    }
    /* gestion des juges : administrateur seulement */
    if (parts[0] === 'users') {
      if (!(await isAdmin(req, store, pw))) return json({ error: 'unauthorized' }, 401);
      if (req.method === 'GET' && parts.length === 1) {
        const us = await store.listJSON('users/');
        return json(us.map(u => ({ login: u.login, name: u.name, created: u.created })).sort((x, y) => x.name.localeCompare(y.name)));
      }
      if (req.method === 'PUT' && LOGIN_RE.test(parts[1] || '') && parts[1] !== 'admin') {
        const b = await req.json().catch(() => ({}));
        const name = String(b.name || '').replace(/[<>&"\u0000-\u001f]/g, '').trim().slice(0, 40);
        const prev = await store.get('users/' + parts[1]);
        if (!name) return json({ error: 'name_required' }, 400);
        const password = typeof b.password === 'string' ? b.password.trim() : '';
        if (!prev && password.length < 6) return json({ error: 'password_too_short' }, 400);
        if (password && password.length < 6) return json({ error: 'password_too_short' }, 400);
        let salt = prev && prev.salt, hash = prev && prev.hash;
        if (password) {
          salt = hex(crypto.getRandomValues(new Uint8Array(16)));
          hash = await pbkdf2(password, salt);
        }
        await store.setJSON('users/' + parts[1], { login: parts[1], name, salt, hash, created: (prev && prev.created) || Date.now() });
        return json({ ok: true });
      }
      if (req.method === 'DELETE' && LOGIN_RE.test(parts[1] || '')) {
        await store.delete('users/' + parts[1]);
        return json({ ok: true });
      }
      return json({ error: 'not_found' }, 404);
    }
    /* attribuer un tournoi à un juge (ou le reprendre) : administrateur seulement */
    if (req.method === 'POST' && parts[0] === 'owner' && /^[\w-]{1,80}$/.test(parts[1] || '')) {
      if (!(await isAdmin(req, store, pw))) return json({ error: 'unauthorized' }, 401);
      const b = await req.json().catch(() => ({}));
      const owner = String(b.owner || '');
      if (owner !== 'admin' && !(LOGIN_RE.test(owner) && await store.get('users/' + owner))) return json({ error: 'unknown_user' }, 400);
      for (const t of TABLES) {
        const r = await store.get(t + '/' + parts[1]);
        if (r) await store.setJSON(t + '/' + parts[1], { ...r, owner });
      }
      return json({ ok: true });
    }
    /* masquer / afficher un tournoi pour les autres utilisateurs (juges et spectateurs) : administrateur seulement */
    if (req.method === 'POST' && parts[0] === 'hidden' && /^[\w-]{1,80}$/.test(parts[1] || '')) {
      if (!(await isAdmin(req, store, pw))) return json({ error: 'unauthorized' }, 401);
      const b = await req.json().catch(() => ({}));
      const hidden = !!b.hidden;
      for (const t of TABLES) {
        const r0 = await store.get(t + '/' + parts[1]);
        if (r0) await store.setJSON(t + '/' + parts[1], { ...r0, hidden });
      }
      return json({ ok: true, hidden });
    }
    if (req.method === 'GET' && parts[0] === 'list' && TABLES.includes(parts[1])) {
      const rows = await store.listJSON(parts[1] + '/');
      if (parts[1] === 'tournaments') {
        const a = await auth(req, store, pw);
        if (!a) return json({ error: 'unauthorized' }, 401);
        const names = {};
        (await store.listJSON('users/')).forEach(u => { names[u.login] = u.name; });
        return json(rows.map(r => {
          const owner = r.owner || 'admin';
          const mine = a.role === 'admin' || owner === a.login;
          if (r.hidden && a.role !== 'admin') return { id: r.id, up: r.up, deleted: false, hidden: true, json: '', owner, ownerName: '' };
          return { ...r, owner, ownerName: owner === 'admin' ? 'Administrateur' : (names[owner] || owner), json: mine || r.deleted ? r.json : stripContacts(r.json) };
        }));
      }
      return json(rows.map(r => { const { owner, ...rest } = r; return r.hidden ? { id: r.id, up: r.up, deleted: false, hidden: true, json: '' } : rest; }));
    }
    if (req.method === 'PUT' && parts[0] === 'doc' && TABLES.includes(parts[1]) && /^[\w-]{1,80}$/.test(parts[2] || '')) {
      const a = await auth(req, store, pw);
      if (!a) return json({ error: 'unauthorized' }, 401);
      const cur = await ownerOf(store, parts[2]);
      if (a.role !== 'admin' && cur && cur !== a.login) return json({ error: 'forbidden' }, 403);
      const b = await req.json();
      const hid = !!((await store.get('tournaments/' + parts[2]).catch(() => null)) || {}).hidden;
      const row = { id: parts[2], json: typeof b.json === 'string' ? b.json : '', up: Number(b.up) || 0, deleted: !!b.deleted, owner: cur || a.login };
      if (hid) row.hidden = true;
      await store.setJSON(parts[1] + '/' + parts[2], row);
      return json({ ok: true });
    }
    /* ---- Photos du tournoi (finale, vainqueurs) : stockées à part pour ne pas alourdir la synchro ---- */
    if (parts[0] === 'photo' && /^[\w-]{1,80}$/.test(parts[1] || '') && (parts[2] === 'final' || parts[2] === 'winners')) {
      const key = 'photos/' + parts[1] + '/' + parts[2];
      if (req.method === 'GET') {
        const r = await store.get(key).catch(() => null);
        const m = r && typeof r.data === 'string' && /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(r.data);
        if (!m) return new Response('not found', { status: 404 });
        const bin = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
        return new Response(bin, { headers: { 'content-type': m[1], 'cache-control': 'public, max-age=31536000, immutable' } });
      }
      if (!(await canManage(await auth(req, store, pw), store, parts[1]))) return json({ error: 'unauthorized' }, 401);
      if (req.method === 'PUT') {
        const raw = await req.text();
        if (raw.length > 900000) return json({ error: 'too_large' }, 413);
        const b = JSON.parse(raw || '{}');
        if (typeof b.data !== 'string' || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(b.data)) return json({ error: 'bad_image' }, 400);
        await store.setJSON(key, { data: b.data, up: Date.now() });
        return json({ ok: true });
      }
      if (req.method === 'DELETE') { await store.delete(key); return json({ ok: true }); }
    }
    if (parts[0] === 'vote' && /^[\w-]{1,80}$/.test(parts[1] || '') && /^[\w-]{8,64}$/.test(parts[2] || '')) {
      const tid = parts[1];
      if (req.method === 'PUT') {
        const raw = await req.text();
        if (raw.length > 40000) return json({ error: 'too_large' }, 413);
        const b = JSON.parse(raw || '{}');
        const h = await hashDev(parts[2]);
        const key = 'votes/' + tid + '/' + h;
        const name = String(b.name || '').replace(/[<>&"\u0000-\u001f]/g, '').trim().slice(0, 24);
        if (!name) return json({ error: 'name_required' }, 400);
        const prev = await store.get(key).catch(() => null);
        const old = (prev && prev.picks) || {};
        const mine = cleanPicks(b.picks);
        const locked = await lockedIds(store, tid);
        const picks = { ...old };
        for (const id of Object.keys(mine)) {
          const same = old[id] && JSON.stringify(old[id]) === JSON.stringify(mine[id]);
          if (!same && locked.has(id)) continue;
          picks[id] = mine[id];
        }
        for (const id of Object.keys(old)) { if (!(id in mine) && !locked.has(id)) delete picks[id]; }
        await store.setJSON(key, { h, name, picks, up: Date.now() });
        return json({ ok: true, h, picks });
      }
      if (req.method === 'DELETE' && /^[0-9a-f]{16}$/.test(parts[2])) {
        if (!(await canManage(await auth(req, store, pw), store, tid))) return json({ error: 'unauthorized' }, 401);
        await store.delete('votes/' + tid + '/' + parts[2]);
        return json({ ok: true });
      }
    }
    if (req.method === 'GET' && parts[0] === 'votes' && /^[\w-]{1,80}$/.test(parts[1] || '')) {
      const rows = await store.listJSON('votes/' + parts[1] + '/');
      const dev = url.searchParams.get('dev') || '';
      return json({ rows: rows.map(r => ({ h: r.h, name: r.name, picks: r.picks, up: r.up })), me: /^[\w-]{8,64}$/.test(dev) ? await hashDev(dev) : null });
    }
    /* ---- Le Kop : 3 balles de supporter par appareil et par tournoi, vote unique et anonyme ---- */
    if (parts[0] === 'cheers' && /^[\w-]{1,80}$/.test(parts[1] || '') && env && env.DB) {
      const tid = parts[1];
      await chReady(env.DB);
      const state = async (devRaw) => {
        const { results } = await env.DB.prepare('SELECT pk, COUNT(*) AS n FROM cheers WHERE tid = ? GROUP BY pk').bind(tid).all();
        const counts = {}; (results || []).forEach(r => { counts[r.pk] = r.n; });
        let mine = [];
        if (/^[\w-]{8,64}$/.test(devRaw || '')) {
          const h = await hashDev(devRaw);
          const m = await env.DB.prepare('SELECT pk FROM cheers WHERE tid = ? AND dev = ? ORDER BY ts').bind(tid, h).all();
          mine = (m.results || []).map(r => r.pk);
        }
        const vv = await env.DB.prepare('SELECT COUNT(DISTINCT dev) AS n FROM cheers WHERE tid = ?').bind(tid).first();
        return { counts, mine, voters: (vv && vv.n) || 0 };
      };
      if (req.method === 'DELETE') {
        if (!(await isAdmin(req, store, pw))) return json({ error: 'unauthorized' }, 401);
        await env.DB.prepare('DELETE FROM cheers WHERE tid = ?').bind(tid).run();
        return json(await state(''));
      }
      if (req.method === 'GET') return json(await state(url.searchParams.get('dev') || ''));
      if (req.method === 'POST') {
        /* un seul vote par appareil : jusqu'à 3 balles, définitives */
        const b = await req.json().catch(() => ({}));
        const dev = String(b.dev || '');
        if (!/^[\w-]{8,64}$/.test(dev) || !Array.isArray(b.picks)) return json({ error: 'bad_request' }, 400);
        const picks = [...new Set(b.picks.map(x => String(x || '').replace(/[\u0000-\u001f]/g, '').slice(0, 120)).filter(Boolean))].slice(0, CHEERS_MAX);
        if (!picks.length) return json({ error: 'bad_request' }, 400);
        const h = await hashDev(dev);
        const have = await env.DB.prepare('SELECT COUNT(*) AS n FROM cheers WHERE tid = ? AND dev = ?').bind(tid, h).first();
        if (have && have.n > 0) return json({ error: 'done', ...(await state(dev)) });
        const ts = Date.now();
        for (const pk of picks) await env.DB.prepare('INSERT OR IGNORE INTO cheers (tid, pk, dev, ts) VALUES (?, ?, ?, ?)').bind(tid, pk, h, ts).run();
        return json(await state(dev));
      }
    }
    return json({ error: 'not_found' }, 404);
  } catch (e) {
    return json({ error: 'server', message: String(e && e.message || e) }, 500);
  }
}



/* ---- Import des tournois visibles sur Padel Now (administrateur) ---- */
const PN_LIST = 'https://padel-now.co/tournois/club/morangis/badpad';
const PN_MOIS = { janvier: 1, 'février': 2, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, 'août': 8, aout: 8, septembre: 9, octobre: 10, novembre: 11, 'décembre': 12, decembre: 12 };
const pnText = (h) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&euro;/g, '€').replace(/\s+/g, ' ');
const pnMeta = (h, p) => { const m = h.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + p + '["\'][^>]*>', 'i')); if (!m) return ''; const c = m[0].match(/content=["']([^"']*)["']/i); return c ? c[1].replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'") : ''; };
/* Liens des tournois présents sur la page liste du club */
function pnLinks(html) {
  const out = [], seen = new Set();
  const re = /\/tournoi\/([a-z0-9-]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  let m;
  while ((m = re.exec(html))) { const id = m[2].toLowerCase(); if (!seen.has(id)) { seen.add(id); out.push({ id, url: 'https://padel-now.co/tournoi/' + m[1] + '/' + id }); } }
  return out;
}
/* Lit une page de tournoi : catégorie, genre, date (og:description), puis heure, prix, paires, terrains (texte visible) */
function pnParse(html, link) {
  const og = pnMeta(html, 'og:description') || pnMeta(html, 'description');
  const title = pnMeta(html, 'og:title');
  const src = og + ' | ' + title;
  const lv = src.match(/\bP\s?(\d{2,3})\b/i);
  const gd = src.match(/\b(Hommes|Messieurs|Dames|Femmes|Mixte)\b/i);
  const dt = src.match(/le\s+(\d{1,2})(?:er)?\s+([a-zéûè]+)\s+(\d{4})/i);
  if (!lv || !dt || !PN_MOIS[dt[2].toLowerCase()]) return null;
  const g = gd ? gd[1].toLowerCase() : 'hommes';
  const t = pnText(html);
  const date = dt[3] + '-' + String(PN_MOIS[dt[2].toLowerCase()]).padStart(2, '0') + '-' + String(+dt[1]).padStart(2, '0');
  const hm = t.match(/(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\s+\d{1,2}(?:er)?\s+[a-zéûè]+[^0-9]{0,25}?(\d{1,2})\s?h\s?(\d{2})?/i);
  const pr = t.match(/(\d{1,3}(?:[.,]\d{1,2})?)\s?€/);
  const pa = t.match(/(\d{1,3})\s+paires?/i);
  const te = t.match(/(\d{1,2})\s+terrains?/i) || t.match(/terrains?\s*:?\s*(\d{1,2})\b/i);
  return {
    pn: link.id, url: link.url, level: 'P' + lv[1],
    gender: /dames|femmes/.test(g) ? 'Dames' : /mixte/.test(g) ? 'Mixte' : 'Hommes',
    date,
    start: hm ? String(+hm[1]).padStart(2, '0') + ':' + (hm[2] || '00') : '',
    price: pr ? pr[1].replace(',', '.') : '',
    teams: pa ? +pa[1] : 0,
    courts: te ? +te[1] : 0
  };
}
async function pnFetch(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; TournoisBadPad/1.0)', 'accept-language': 'fr-FR,fr;q=0.9' }, cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error('padel-now ' + r.status);
  return r.text();
}
async function pnImport() {
  const links = pnLinks(await pnFetch(PN_LIST)).slice(0, 40);
  const res = await Promise.all(links.map(async (l) => { try { return pnParse(await pnFetch(l.url), l); } catch (e) { return null; } }));
  return { found: links.length, tournaments: res.filter(Boolean).sort((a, b) => a.date.localeCompare(b.date)) };
}

export default {
  async fetch(request, env) {
    if (!env.DB) return json({ error: 'server', message: 'Liaison D1 "DB" manquante' }, 500);
    return handle(request, makeStore(env.DB), (env.ADMIN_PASSWORD || '').trim(), env);
  }
};
