import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import net from 'node:net';
import WebSocket from 'ws';
import { bucket, points, nextBall, computeScorecard } from '../src/match.js';
import { inningsSummary, validCommentary, commentary, template, ask } from '../src/ai.js';
import { createHubBus } from '../src/redis.js';

const PORT = '3999';
const H = `localhost:${PORT}`;
const M = '/api/matches/demo/';

let srv;
let fanToken;
let adminToken;

const req = (path, body, token, method = body ? 'POST' : 'GET') =>
  fetch(`http://${H}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

before(async () => {
  srv = spawn('node', ['src/server.js'], {
    env: {
      ...process.env,
      PORT,
      DB_FILE: ':memory:',
      BALL_MS: '250',
      LLM_API_KEY: '',
      ADMIN_EMAIL: 'admin@krikbuzz.test',
      ADMIN_PASSWORD: 'admin-password-123',
      SECRET: 'test-secret-key',
    },
  });

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Server boot timeout')), 5000);
    srv.stdout.once('data', () => {
      clearTimeout(t);
      resolve();
    });
    srv.stderr.on('data', (d) => process.stderr.write(d));
  });

  const signup = await req('/api/auth/signup', {
    email: 'fan@krikbuzz.test',
    password: 'secret1',
    name: 'ArjunFan',
  });
  assert.equal(signup.status, 201);
  fanToken = (await signup.json()).token;

  const adminLogin = await req('/api/auth/login', {
    email: 'admin@krikbuzz.test',
    password: 'admin-password-123',
  });
  assert.equal(adminLogin.status, 200);
  adminToken = (await adminLogin.json()).token;
});

after(() => srv?.kill());

test('unit: scoring buckets, prediction points, and scorecard math', () => {
  assert.equal(bucket(0), '0-5');
  assert.equal(bucket(5), '0-5');
  assert.equal(bucket(6), '6-10');
  assert.equal(bucket(10), '6-10');
  assert.equal(bucket(11), '11+');

  assert.equal(points('6-10', '6-10'), 10);
  assert.equal(points('0-5', '6-10'), 3);
  assert.equal(points('11+', '6-10'), 3);
  assert.equal(points('0-5', '11+'), 0);

  let prev = null;
  const balls = [];
  for (let i = 0; i < 6; i++) {
    prev = nextBall(prev, () => 0.5);
    balls.push(prev);
  }
  assert.equal(prev.overs, '1.0');
  assert.equal(prev.legalBalls, 6);
  const sc = computeScorecard(balls);
  assert.equal(sc.overs, '1.0');
  assert.ok(sc.batters.length >= 2);
  assert.equal(sc.bowlers.length, 1);
});

test('unit (1): full-innings scorecard invariant holds across many overs, wides, and wickets', () => {
  const sequence = [0.02, 0.5, 0.85, 0.96, 0.07, 0.3, 0.02, 0.72, 0.95, 0.45, 0.08, 0.88];
  let idx = 0;
  let prev = null;
  const balls = [];
  for (let i = 0; i < 45; i++) {
    prev = nextBall(prev, () => sequence[idx++ % sequence.length]);
    balls.push(prev);
  }

  const sc = computeScorecard(balls);
  const sumBatterRuns = sc.batters.reduce((n, b) => n + b.runs, 0);
  const sumBowlerRuns = sc.bowlers.reduce((n, bw) => n + bw.runs, 0);
  const sumBowlerLegalBalls = sc.bowlers.reduce((n, bw) => n + bw.legalBalls, 0);

  assert.equal(sumBatterRuns + sc.extras, sc.runs);
  assert.equal(sumBowlerRuns, sc.runs);
  assert.equal(sumBowlerLegalBalls, sc.legalBalls);
  assert.equal(`${Math.floor(sumBowlerLegalBalls / 6)}.${sumBowlerLegalBalls % 6}`, sc.overs);
});

test('unit (2): single source for striker/non-striker names, figures, and * including after wicket', async () => {
  const b1 = nextBall(null, () => 0.4); // 1 run -> strike rotates
  const b2 = nextBall(b1, () => 0.07); // wicket on ball 2 -> incoming batter at crease with 0(0)
  b2.wicketKind = 'caught';
  const balls = [b1, b2];
  const sc = computeScorecard(balls);

  const onStrikeBatters = sc.batters.filter((b) => b.onStrike);
  assert.equal(onStrikeBatters.length, 1);
  assert.deepEqual(sc.striker, onStrikeBatters[0]);
  assert.equal(sc.striker.atCrease, true);
  assert.equal(sc.striker.runs, 0);
  assert.equal(sc.striker.balls, 0);
  assert.deepEqual(sc.nonStriker, sc.batters.find((b) => b.atCrease && !b.onStrike));

  const ans = await ask('who is batting?', balls);
  assert.ok(ans.includes(`${sc.striker.name}* ${sc.striker.runs} (${sc.striker.balls})`));
  assert.ok(ans.includes(`${sc.nonStriker.name} ${sc.nonStriker.runs} (${sc.nonStriker.balls})`));
});

test('unit (3): run outs are NOT credited to the bowler in scorecard or most wickets', async () => {
  const b1 = {
    type: 'ball', seq: 1, innings: 1, over: 1, ball: 1, team: 'Mumbai', bowlingTeam: 'Delhi',
    batter: 'Arjun', nonStriker: 'Dev', bowler: 'Zaid', runs_off_bat: 0, extras: 0, extraType: null,
    wicket: true, wicketKind: 'run out', legal: true, runs: 0, wickets: 1, legalBalls: 1,
    next: { striker: 2, other: 1 }, overs: '0.1', runRate: 0,
  };
  const scRunOutOnly = computeScorecard([b1]);
  assert.equal(scRunOutOnly.wickets, 1);
  assert.equal(scRunOutOnly.batters[0].dismissal, 'run out');
  assert.equal(scRunOutOnly.bowlers[0].wickets, 0);
  assert.match(await ask('who has the most wickets?', [b1]), /No bowler wickets/);

  const b2 = {
    type: 'ball', seq: 2, innings: 1, over: 1, ball: 2, team: 'Mumbai', bowlingTeam: 'Delhi',
    batter: 'Kabir', nonStriker: 'Dev', bowler: 'Varun', runs_off_bat: 0, extras: 0, extraType: null,
    wicket: true, wicketKind: 'bowled', legal: true, runs: 0, wickets: 2, legalBalls: 2,
    next: { striker: 3, other: 1 }, overs: '0.2', runRate: 0,
  };
  const scMixed = computeScorecard([b1, b2]);
  assert.equal(scMixed.wickets, 2);
  assert.equal(scMixed.bowlers.find((bw) => bw.name === 'Zaid').wickets, 0);
  assert.equal(scMixed.bowlers.find((bw) => bw.name === 'Varun').wickets, 1);
  assert.equal(await ask('who has the most wickets?', [b1, b2]), 'Most wickets this innings: Varun with 1.');
});

test('unit (4): commentary validator rejects contradictions and falls back to template', async () => {
  const fourBall = { bowler: 'Zaid', batter: 'Arjun', runs_off_bat: 4, extras: 0, wicket: false, wicketKind: null };
  const dotBall = { bowler: 'Zaid', batter: 'Arjun', runs_off_bat: 0, extras: 0, wicket: false, wicketKind: null };
  const caughtBall = { bowler: 'Zaid', batter: 'Arjun', runs_off_bat: 0, extras: 0, wicket: true, wicketKind: 'caught' };
  const lbwBall = { bowler: 'Zaid', batter: 'Arjun', runs_off_bat: 0, extras: 0, wicket: true, wicketKind: 'lbw' };

  assert.equal(validCommentary('Zaid bowls short and Arjun cracks a crisp four!', fourBall), true);
  assert.equal(validCommentary('Zaid fires it in, massive six over mid-wicket!', fourBall), false);
  assert.equal(validCommentary('Arjun swings and it is a dot ball.', fourBall), false);
  assert.equal(validCommentary('Arjun is clean bowled!', fourBall), false);
  assert.equal(validCommentary('Zaid hits 4 runs.', fourBall), false);

  assert.equal(validCommentary('Tight line from Zaid, dot ball.', dotBall), true);
  assert.equal(validCommentary('Arjun pushes it for a quick single.', dotBall), false);

  assert.equal(validCommentary('Arjun edges it and is caught at slip!', caughtBall), true);
  assert.equal(validCommentary('Zaid knocks him over, clean bowled!', caughtBall), false);

  assert.equal(validCommentary('Trapped in front, plumb lbw!', lbwBall), true);
  assert.equal(validCommentary('Caught at deep mid-wicket!', lbwBall), false);

  // Verify commentary() falls back to template when LLM returns contradictory text
  const origFetch = globalThis.fetch;
  const origKey = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = 'test-key';
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'Clean bowled by Zaid!' } }] }),
  });
  try {
    const out = await commentary(caughtBall);
    assert.equal(out, template(caughtBall));
  } finally {
    globalThis.fetch = origFetch;
    process.env.LLM_API_KEY = origKey;
  }
});

test('unit: inningsSummary produces 3 grounded highlights without LLM', async () => {
  let prev = null;
  const balls = [];
  for (let i = 0; i < 12; i++) {
    prev = nextBall(prev, () => (i % 4 === 0 ? 0.85 : 0.4));
    balls.push(prev);
  }
  const summary = await inningsSummary(1, balls);
  assert.equal(summary.innings, 1);
  assert.equal(summary.highlights.length, 3);
});

test('unit: Redis RESP pub/sub bus works across two clients', async () => {
  const subscribers = new Set();
  const sockets = new Set();
  let subCount = 0;
  let resolveSubs;
  const bothSubscribed = new Promise((r) => {
    resolveSubs = r;
  });

  const mockRedis = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      if (str.includes('SUBSCRIBE')) {
        subscribers.add(socket);
        socket.write('*3\r\n$9\r\nsubscribe\r\n$13\r\nkrikbuzz:test\r\n:1\r\n');
        subCount += 1;
        if (subCount >= 2) resolveSubs();
      } else if (str.includes('PUBLISH')) {
        const lines = str.split('\r\n');
        const payload = lines[6];
        for (const sub of subscribers) {
          sub.write(`*3\r\n$7\r\nmessage\r\n$13\r\nkrikbuzz:test\r\n$${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
        }
        socket.write(':1\r\n');
      }
    });
    socket.on('close', () => {
      subscribers.delete(socket);
      sockets.delete(socket);
    });
  });

  await new Promise((r) => mockRedis.listen(0, '127.0.0.1', r));
  const { port } = mockRedis.address();

  const received = [];
  let resolveEvent;
  const gotEvent = new Promise((r) => {
    resolveEvent = r;
  });

  const busA = createHubBus({
    redisUrl: `redis://127.0.0.1:${port}`,
    channel: 'krikbuzz:test',
    onEvent: () => {},
  });
  const busB = createHubBus({
    redisUrl: `redis://127.0.0.1:${port}`,
    channel: 'krikbuzz:test',
    onEvent: (ev) => {
      received.push(ev);
      resolveEvent();
    },
  });

  await bothSubscribed;
  busA.publish({ type: 'ball', seq: 99 });
  await gotEvent;

  assert.deepEqual(received, [{ type: 'ball', seq: 99 }]);
  busA.close();
  busB.close();
  for (const s of sockets) s.destroy();
  await new Promise((r) => mockRedis.close(r));
});

test('contract: health, auth, roles, and admin simulation', async () => {
  const health = await req('/api/health');
  assert.deepEqual(await health.json(), { status: 'ok' });

  const me = await req('/api/auth/me', null, fanToken);
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.role, 'fan');

  assert.equal((await req(M + 'simulate', {}, fanToken)).status, 403);
  assert.equal((await req(M + 'chat', { text: 'hi' })).status, 401);

  const sim = await req(M + 'simulate', {}, adminToken);
  assert.equal(sim.status, 200);
  const simData = await sim.json();
  assert.equal(simData.ball.type, 'ball');
  assert.ok(simData.ball.seq >= 1);
});

test('contract: predictions single-entry, lock after start, and REST balls replay', async () => {
  const p = { innings: 1, over: 18, bucket: '6-10' };
  assert.equal((await req(M + 'predictions', p, fanToken)).status, 201);
  assert.equal((await req(M + 'predictions', p, fanToken)).status, 409);

  const myP = await req(M + 'predictions', null, fanToken);
  assert.equal(myP.status, 200);
  assert.equal((await myP.json()).predictions[0].over, 18);

  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await req(M + 'predictions', { ...p, over: 1 }, fanToken)).status, 409);

  const replay = await req(M + 'balls?since=1');
  assert.equal(replay.status, 200);
  const { balls } = await replay.json();
  assert.ok(balls.length >= 1);
  assert.ok(balls.every((b) => b.seq > 1));
});

test('contract: chat moderation 422, rate limit 429, and grounded ask', async () => {
  assert.equal((await req(M + 'chat', { text: 'you idiot' }, fanToken)).status, 422);

  const codes = [];
  for (let i = 0; i < 5; i++) {
    codes.push((await req(M + 'chat', { text: 'great shot!' }, fanToken)).status);
  }
  assert.equal(codes.at(-1), 429);

  const refuse = await (await req(M + 'ask', { question: 'who will win?' }, fanToken)).json();
  assert.match(refuse.answer, /can’t answer/);

  const unknownPlayer = await (await req(M + 'ask', { question: 'how many runs did Kohli score?' }, fanToken)).json();
  assert.match(unknownPlayer.answer, /can’t answer/);

  const topScorer = await (await req(M + 'ask', { question: 'who is the top scorer?' }, fanToken)).json();
  assert.match(topScorer.answer, /Top scorer/);
});

test('realtime: 50 clients receive replay + live within 1s, and reconnect catches up gaplessly', async () => {
  const all = await Promise.all(
    Array.from({ length: 50 }, () =>
      new Promise((done, fail) => {
        const ws = new WebSocket(`ws://${H}/ws?matchId=demo&since=0`);
        const seqs = [];
        ws.on('error', fail);
        ws.on('message', (d) => {
          const m = JSON.parse(d);
          if (m.type === 'ball') seqs.push(m.seq);
        });
        ws.on('open', () => {
          setTimeout(() => {
            ws.close();
            done(seqs);
          }, 900);
        });
      })
    )
  );

  for (const s of all) {
    assert.ok(s.length >= 3, `Expected >=3 balls, got ${s.length}`);
    s.forEach((v, i) => assert.equal(v, i + 1));
  }

  // Reconnect replay test: disconnect at lastSeen, wait for new balls, reconnect with since=lastSeen
  const lastSeen = all[0].at(-1);
  await new Promise((r) => setTimeout(r, 600));

  const missed = await new Promise((done, fail) => {
    const ws = new WebSocket(`ws://${H}/ws?matchId=demo&since=${lastSeen}`);
    const seqs = [];
    ws.on('error', fail);
    ws.on('message', (d) => {
      const m = JSON.parse(d);
      if (m.type === 'ball') seqs.push(m.seq);
    });
    ws.on('open', () => {
      setTimeout(() => {
        ws.close();
        done(seqs);
      }, 450);
    });
  });

  assert.ok(missed.length >= 2);
  assert.equal(missed[0], lastSeen + 1);
  missed.forEach((v, i) => assert.equal(v, lastSeen + 1 + i));
});
