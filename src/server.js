import './env.js';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes, scryptSync, createHmac, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { q, run } from './db.js';
import * as M from './match.js';
import * as AI from './ai.js';
import { createHubBus } from './redis.js';

const {
  PORT = 3000,
  SECRET = randomBytes(32).toString('hex'),
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  BALL_MS = '2500',
  REDIS_URL = '',
  SIMULATOR = 'true',
} = process.env;

const STATIC_FILES = {
  '/': { file: '../public/index.html', type: 'text/html; charset=utf-8' },
  '/manifest.webmanifest': { file: '../public/manifest.webmanifest', type: 'application/manifest+json' },
  '/sw.js': { file: '../public/sw.js', type: 'application/javascript; charset=utf-8' },
  '/icon.svg': { file: '../public/icon.svg', type: 'image/svg+xml' },
};

const hash = (p, salt = randomBytes(16).toString('hex')) =>
  `${salt}:${scryptSync(p, salt, 32).toString('hex')}`;

const same = (a, b) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const sign = (p) => createHmac('sha256', SECRET).update(p).digest('base64url');

const makeToken = (u) => {
  const payload = Buffer.from(JSON.stringify({ id: u.id, exp: Date.now() + 864e5 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
};

function auth(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) throw [401, 'Log in first'];
  const parts = header.slice(7).split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !same(parts[1], sign(parts[0]))) {
    throw [401, 'Log in first'];
  }
  let data;
  try {
    data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw [401, 'Invalid token'];
  }
  const u = data?.exp > Date.now() && q('SELECT id, email, name, role FROM users WHERE id = ?', data.id)[0];
  if (!u) throw [401, 'Log in again'];
  return u;
}

if (ADMIN_EMAIL && ADMIN_PASSWORD) {
  run(
    `INSERT INTO users(email, name, hash, role) VALUES(?,?,?,'admin')
     ON CONFLICT(email) DO UPDATE SET role='admin', hash=excluded.hash`,
    ADMIN_EMAIL.toLowerCase(),
    'Admin',
    hash(ADMIN_PASSWORD)
  );
}

async function body(req) {
  let s = '';
  for await (const c of req) {
    s += c;
    if (s.length > 1e4) throw [413, 'Payload too large'];
  }
  try {
    return JSON.parse(s || '{}') || {};
  } catch {
    throw [400, 'Invalid JSON'];
  }
}

const text = (v, max, name) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw [400, `Invalid ${name}`];
  return v.trim();
};

const hits = new Map();
function limit(key, n, windowMs = 1e4) {
  const now = Date.now();
  const a = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= n) throw [429, 'Slow down and try again in a few seconds'];
  a.push(now);
  hits.set(key, a);
}

setInterval(() => {
  const cutoff = Date.now() - 1e4;
  for (const [k, arr] of hits) {
    const fresh = arr.filter((t) => t > cutoff);
    if (fresh.length) hits.set(k, fresh);
    else hits.delete(k);
  }
}, 30000).unref();

const clients = new Set();
function broadcastLocal(msg) {
  const s = JSON.stringify(msg);
  for (const c of clients) {
    if (c.bufferedAmount > 1e6) {
      c.terminate();
    } else if (c.readyState === 1) {
      c.send(s);
    }
  }
}

const bus = createHubBus({
  redisUrl: REDIS_URL,
  channel: 'krikbuzz:match:demo',
  onEvent: broadcastLocal,
});

function getCurrentScorecard() {
  const latest = M.last();
  if (!latest) return null;
  const curBalls = M.inningsBalls(latest.innings);
  const prevBalls = latest.innings > 1 ? M.inningsBalls(latest.innings - 1) : [];
  return M.computeScorecard(curBalls, prevBalls);
}

function tick() {
  const { ball: b, overScored, inningsEnded } = M.bowlWithMeta();
  bus.publish(b);
  const scorecard = getCurrentScorecard();
  if (scorecard) {
    bus.publish({ type: 'scorecard', seq: b.seq, scorecard });
  }

  if (overScored) {
    bus.publish({
      type: 'over_scored',
      ...overScored,
      leaderboard: M.leaderboard(),
    });
  }

  // Never block the live feed waiting for LLM commentary.
  AI.commentary(b).then((t) => {
    M.saveCommentary(b.seq, t);
    bus.publish({ type: 'commentary', seq: b.seq, text: t });
  });

  if (inningsEnded) {
    const curBalls = M.inningsBalls(b.innings);
    const prevBalls = b.innings > 1 ? M.inningsBalls(b.innings - 1) : [];
    AI.inningsSummary(b.innings, curBalls, prevBalls).then((summary) => {
      if (!summary) return;
      M.saveInningsSummary(b.innings, summary);
      bus.publish({ type: 'innings_summary', summary });
    });
  }

  return b;
}

const intervalMs = Math.max(100, Math.min(Number(BALL_MS) || 2500, 3000));

function ensureServerlessTick() {
  if (!process.env.VERCEL) return;
  const b = M.last();
  if (!b || Date.now() - (b.at || 0) >= intervalMs) {
    tick();
  }
}

async function route(req, res) {
  const u = new URL(req.url, 'http://x');
  const path = u.pathname;
  const m = req.method;

  const send = (code, d) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(d));
  };

  if (m === 'GET' && Object.hasOwn(STATIC_FILES, path)) {
    const asset = STATIC_FILES[path];
    res.writeHead(200, { 'content-type': asset.type });
    return res.end(readFileSync(new URL(asset.file, import.meta.url)));
  }

  if (m === 'GET' && path === '/api/health') return send(200, { status: 'ok' });
  if (path === '/ws') return send(426, { error: 'Upgrade to WebSocket required (use a container host like Render/Railway/Fly for live WS)' });

  if (m === 'GET' && path === '/api/auth/me') {
    return send(200, { user: auth(req) });
  }

  if (m === 'POST' && /^\/api\/auth\/(signup|login)$/.test(path)) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    limit('auth:' + ip, 100);
    const d = await body(req);
    const email = text(d.email, 100, 'email').toLowerCase();
    const pw = text(d.password, 100, 'password');

    if (path.endsWith('signup')) {
      if (!/^\S+@\S+\.\S+$/.test(email) || pw.length < 6) {
        throw [400, 'Use a valid email and at least 6 characters'];
      }
      try {
        run("INSERT INTO users(email, name, hash, role) VALUES(?,?,?,'fan')", email, text(d.name, 40, 'name'), hash(pw));
      } catch (e) {
        if (/UNIQUE/.test(e.message)) throw [409, 'Email already registered'];
        throw e;
      }
    }

    const r = q('SELECT * FROM users WHERE email = ?', email)[0];
    if (!r || !same(hash(pw, r.hash.split(':')[0]), r.hash)) {
      throw [401, 'Wrong email or password'];
    }
    return send(path.endsWith('signup') ? 201 : 200, {
      token: makeToken(r),
      user: { id: r.id, email, name: r.name, role: r.role },
    });
  }

  if (m === 'GET' && path === '/api/matches') {
    ensureServerlessTick();
    const b = M.last();
    return send(200, {
      matches: [
        {
          id: 'demo',
          title: 'Mumbai v Delhi',
          status: 'live',
          score: b || null,
          scorecard: getCurrentScorecard(),
          summaries: M.getSummaries(3),
        },
      ],
    });
  }

  const [, id, action] = path.match(/^\/api\/matches\/([^/]+)\/(\w+)$/) || [];
  if (id !== 'demo') throw [404, 'Not found'];

  if (m === 'GET' && action === 'balls') {
    ensureServerlessTick();
    const seq = Number(u.searchParams.get('since')) || 0;
    return send(200, {
      balls: M.since(seq).map((b) => ({ ...b, commentary: b.commentary || AI.template(b) })),
    });
  }

  if (m === 'GET' && action === 'leaderboard') {
    return send(200, { leaderboard: M.leaderboard() });
  }

  if (m === 'GET' && action === 'summaries') {
    return send(200, { summaries: M.getSummaries(5) });
  }

  if (m === 'GET' && action === 'predictions') {
    const user = auth(req);
    return send(200, { predictions: M.userPredictions(user.id) });
  }

  if (m !== 'POST') throw [404, 'Not found'];

  const user = auth(req);
  const d = await body(req);

  if (action === 'simulate') {
    if (user.role !== 'admin') throw [403, 'Admins only'];
    return send(200, { ball: tick() });
  }

  if (action === 'predictions') {
    const { innings, over, bucket } = d;
    const cur = M.last()?.innings || 1;
    if (
      !Number.isInteger(innings) ||
      !Number.isInteger(over) ||
      over < 1 ||
      over > 20 ||
      innings < 1 ||
      innings > cur + 1 ||
      !['0-5', '6-10', '11+'].includes(bucket)
    ) {
      throw [400, 'Invalid prediction'];
    }
    if (M.locked(innings, over)) throw [409, 'That over has started'];
    try {
      run('INSERT INTO preds(user, innings, over, bucket, points, created_at) VALUES(?,?,?,?,NULL,?)', user.id, innings, over, bucket, Date.now());
    } catch {
      throw [409, 'You already predicted this over'];
    }
    return send(201, { innings, over, bucket });
  }

  if (action === 'chat') {
    limit('chat:' + user.id, 5);
    const t = text(d.text, 200, 'message');
    if (await AI.abusive(t)) throw [422, 'Message blocked by moderation'];
    const msg = { type: 'chat', name: user.name, text: t, at: Date.now() };
    run('INSERT INTO chat(user, name, text, at) VALUES(?,?,?,?)', user.id, msg.name, t, msg.at);
    bus.publish(msg);
    return send(201, msg);
  }

  if (action === 'ask') {
    limit('ask:' + user.id, 10);
    const curInnings = M.last()?.innings || 1;
    const curBalls = M.inningsBalls(curInnings);
    const prevBalls = curInnings > 1 ? M.inningsBalls(curInnings - 1) : [];
    const answer = await AI.ask(text(d.question, 200, 'question'), curBalls, prevBalls);
    return send(200, { answer });
  }

  throw [404, 'Not found'];
}

export function handleRequest(req, res) {
  return route(req, res).catch((e) => {
    const [code, error] = Array.isArray(e) ? e : [500, 'Server error'];
    if (code === 500) console.error(e);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error }));
  });
}

const server = http.createServer(handleRequest);

if (!process.env.VERCEL) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 });

  wss.on('connection', (ws, req) => {
    const p = new URL(req.url, 'http://x').searchParams;
    if (p.get('matchId') !== 'demo') return ws.close(1008, 'Unknown match');

    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    ws.on('error', () => {});
    ws.on('close', () => clients.delete(ws));

    // Replay and subscribe run in one synchronous turn so no live ball can slip between them.
    if (p.has('since')) {
      const sinceSeq = Number(p.get('since')) || 0;
      for (const b of M.since(sinceSeq)) {
        ws.send(JSON.stringify(b));
      }
    }

    for (const c of q('SELECT name, text, at FROM chat ORDER BY id DESC LIMIT 30').reverse()) {
      ws.send(JSON.stringify({ type: 'chat', ...c }));
    }

    const scorecard = getCurrentScorecard();
    if (scorecard) {
      ws.send(JSON.stringify({ type: 'scorecard', seq: M.last()?.seq || 0, scorecard }));
    }

    clients.add(ws);
  });

  const heartbeat = setInterval(() => {
    for (const c of clients) {
      if (!c.alive) {
        c.terminate();
        continue;
      }
      c.alive = false;
      c.ping();
    }
  }, 15000);

  const simTimer = SIMULATOR !== 'false' ? setInterval(tick, intervalMs) : null;

  function shutdown() {
    clearInterval(heartbeat);
    if (simTimer) clearInterval(simTimer);
    bus.close();
    wss.close(() => server.close(() => process.exit(0)));
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(PORT, () => console.log(`Krikbuzz Live listening on http://localhost:${PORT} (hub=${bus.mode})`));
}
