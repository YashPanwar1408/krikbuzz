import { db, q, run } from './db.js';

export const TEAMS = [
  [
    'Mumbai',
    ['Arjun', 'Dev', 'Kabir', 'Ishan', 'Rohan', 'Vivaan', 'Aditya', 'Neil', 'Sameer', 'Yuvan', 'Tanish'],
  ],
  [
    'Delhi',
    ['Aarav', 'Reyansh', 'Karan', 'Manav', 'Nikhil', 'Parth', 'Rahul', 'Shaan', 'Uday', 'Varun', 'Zaid'],
  ],
];

const WICKET_KINDS = ['caught', 'bowled', 'lbw', 'caught behind', 'run out'];
const BUCKET_ORDER = ['0-5', '6-10', '11+'];

function parseBallRow(row) {
  const b = JSON.parse(row.data);
  if (row.commentary) b.commentary = row.commentary;
  return b;
}

export const since = (s) =>
  q('SELECT data, commentary FROM balls WHERE seq > ? ORDER BY seq', s).map(parseBallRow);

export const inningsBalls = (innings) =>
  q('SELECT data, commentary FROM balls WHERE innings = ? ORDER BY seq', innings).map(parseBallRow);

export const last = () =>
  q('SELECT data, commentary FROM balls ORDER BY seq DESC LIMIT 1').map(parseBallRow)[0];

export const ended = (b) => b.wickets >= 10 || b.legalBalls >= 120;
export const isBowlerWicket = (b) => Boolean(b.wicket && b.wicketKind !== 'run out');
export const bucket = (r) => (r <= 5 ? '0-5' : r <= 10 ? '6-10' : '11+');
export const points = (pick, actual) =>
  pick === actual ? 10 : Math.abs(BUCKET_ORDER.indexOf(pick) - BUCKET_ORDER.indexOf(actual)) === 1 ? 3 : 0;

export function nextBall(prev, rand = Math.random) {
  const fresh = !prev || ended(prev);
  const innings = fresh ? (prev?.innings ?? 0) + 1 : prev.innings;
  const s = fresh
    ? { runs: 0, wickets: 0, legalBalls: 0, striker: 0, other: 1 }
    : { ...prev, ...prev.next };

  const [team, bat] = TEAMS[(innings - 1) % 2];
  const [bowlingTeam, field] = TEAMS[innings % 2];
  const over = Math.floor(s.legalBalls / 6) + 1;

  const x = rand();
  const kind = x < 0.04 ? 'wide' : x < 0.095 ? 'wicket' : 'run';
  const r = rand();
  const off =
    kind === 'run'
      ? r < 0.30
        ? 0
        : r < 0.65
          ? 1
          : r < 0.76
            ? 2
            : r < 0.78
              ? 3
              : r < 0.92
                ? 4
                : 6
      : 0;

  const extras = kind === 'wide' ? 1 : 0;
  const extraType = kind === 'wide' ? 'wide' : null;
  const legal = kind !== 'wide';
  const wicket = kind === 'wicket';
  const wicketKind = wicket ? WICKET_KINDS[Math.floor(rand() * WICKET_KINDS.length)] : null;

  const b = {
    type: 'ball',
    seq: (prev?.seq ?? 0) + 1,
    innings,
    over,
    ball: (s.legalBalls % 6) + 1,
    team,
    bowlingTeam,
    batter: bat[s.striker],
    nonStriker: bat[s.other],
    bowler: field[10 - ((over - 1) % 5)],
    runs_off_bat: off,
    extras,
    extraType,
    wicket,
    wicketKind,
    legal,
    runs: s.runs + off + extras,
    wickets: s.wickets + (wicket ? 1 : 0),
    legalBalls: s.legalBalls + (legal ? 1 : 0),
  };

  let { striker, other } = s;
  if (wicket) striker = Math.min(Math.max(striker, other) + 1, 10);
  if (off % 2) [striker, other] = [other, striker];
  if (legal && b.legalBalls % 6 === 0) [striker, other] = [other, striker];

  b.next = { striker, other };
  b.overs = `${Math.floor(b.legalBalls / 6)}.${b.legalBalls % 6}`;
  b.runRate = b.legalBalls ? +(b.runs * 6 / b.legalBalls).toFixed(2) : 0;
  b.at = Date.now();
  return b;
}

/**
 * Generates and persists the next ball and scores any completed over atomically.
 * Returns the stored ball along with over-completion and innings-end metadata.
 */
export function bowlWithMeta() {
  const b = nextBall(last());
  let overScored = null;
  const isInningsEnd = ended(b);

  db.exec('BEGIN');
  try {
    run(
      'INSERT INTO balls(seq, innings, over, data, commentary) VALUES(?,?,?,?,NULL)',
      b.seq,
      b.innings,
      b.over,
      JSON.stringify(b)
    );
    if ((b.legal && b.legalBalls % 6 === 0) || isInningsEnd) {
      const total = inningsBalls(b.innings)
        .filter((x) => x.over === b.over)
        .reduce((n, x) => n + x.runs_off_bat + x.extras, 0);
      const actualBucket = bucket(total);
      for (const p of q(
        'SELECT * FROM preds WHERE innings = ? AND over = ? AND points IS NULL',
        b.innings,
        b.over
      )) {
        run(
          'UPDATE preds SET points = ? WHERE user = ? AND innings = ? AND over = ?',
          points(p.bucket, actualBucket),
          p.user,
          p.innings,
          p.over
        );
      }
      overScored = { innings: b.innings, over: b.over, runs: total, bucket: actualBucket };
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return { ball: b, overScored, inningsEnded: isInningsEnd };
}

export const bowl = () => bowlWithMeta().ball;

export function saveCommentary(seq, text) {
  run('UPDATE balls SET commentary = ? WHERE seq = ?', text, seq);
}

/**
 * An over is locked once its first delivery has been bowled, or the innings has ended.
 */
export function locked(innings, over) {
  const b = last();
  if (!b) return false;
  return innings < b.innings || (innings === b.innings && (over <= b.over || ended(b)));
}

export function leaderboard() {
  return q(`
    SELECT
      u.name,
      SUM(p.points) AS points,
      SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS exact,
      COUNT(*) AS predictions
    FROM preds p
    JOIN users u ON u.id = p.user
    WHERE p.points IS NOT NULL
    GROUP BY u.id
    ORDER BY points DESC, exact DESC, u.id ASC
    LIMIT 20
  `);
}

export function userPredictions(userId) {
  return q(
    `SELECT innings, over, bucket, points, created_at
     FROM preds
     WHERE user = ?
     ORDER BY innings DESC, over DESC
     LIMIT 30`,
    userId
  );
}

/**
 * Computes full batting, bowling, and chase scorecard from stored balls of an innings.
 */
export function computeScorecard(balls, previousInningsBalls = []) {
  if (!balls.length) return null;
  const latest = balls.at(-1);
  const battersMap = new Map();
  const bowlersMap = new Map();

  const ensureBatter = (name) => {
    if (!battersMap.has(name)) {
      battersMap.set(name, { name, runs: 0, balls: 0, fours: 0, sixes: 0, out: false, dismissal: 'not out' });
    }
    return battersMap.get(name);
  };

  const ensureBowler = (name) => {
    if (!bowlersMap.has(name)) {
      bowlersMap.set(name, { name, legalBalls: 0, runs: 0, wickets: 0, wides: 0 });
    }
    return bowlersMap.get(name);
  };

  let fours = 0;
  let sixes = 0;
  let wides = 0;

  for (const b of balls) {
    const bat = ensureBatter(b.batter);
    ensureBatter(b.nonStriker);
    const bowlStats = ensureBowler(b.bowler);

    bat.runs += b.runs_off_bat;
    if (b.legal) bat.balls += 1;
    if (b.runs_off_bat === 4) {
      bat.fours += 1;
      fours += 1;
    }
    if (b.runs_off_bat === 6) {
      bat.sixes += 1;
      sixes += 1;
    }
    if (b.wicket) {
      bat.out = true;
      bat.dismissal = b.wicketKind === 'run out' ? 'run out' : `${b.wicketKind || 'out'} b ${b.bowler}`;
    }

    bowlStats.runs += b.runs_off_bat + b.extras;
    if (b.legal) bowlStats.legalBalls += 1;
    if (b.extras) {
      bowlStats.wides += b.extras;
      wides += b.extras;
    }
    if (isBowlerWicket(b)) bowlStats.wickets += 1;
  }

  const isEnded = ended(latest);
  const battingLineup = TEAMS[(latest.innings - 1) % 2][1];
  const strikerName = isEnded ? null : battingLineup[latest.next.striker];
  const nonStrikerName = isEnded ? null : battingLineup[latest.next.other];

  if (!isEnded) {
    ensureBatter(strikerName);
    if (nonStrikerName && nonStrikerName !== strikerName) ensureBatter(nonStrikerName);
  }

  const batters = [...battersMap.values()].map((bat) => {
    const atCrease =
      !isEnded && !bat.out && (bat.name === strikerName || bat.name === nonStrikerName);
    const onStrike = atCrease && bat.name === strikerName;
    return {
      ...bat,
      sr: bat.balls ? +((bat.runs * 100) / bat.balls).toFixed(1) : 0,
      onStrike,
      atCrease,
    };
  });

  const bowlers = [...bowlersMap.values()].map((bw) => ({
    name: bw.name,
    legalBalls: bw.legalBalls,
    overs: `${Math.floor(bw.legalBalls / 6)}.${bw.legalBalls % 6}`,
    runs: bw.runs,
    wickets: bw.wickets,
    wides: bw.wides,
    econ: bw.legalBalls ? +((bw.runs * 6) / bw.legalBalls).toFixed(2) : 0,
    bowlingNow: !isEnded && bw.name === latest.bowler,
  }));

  const striker = batters.find((x) => x.atCrease && x.onStrike) || null;
  const nonStriker = batters.find((x) => x.atCrease && !x.onStrike) || null;
  const currentBowler = bowlers.find((x) => x.bowlingNow) || bowlers.at(-1) || null;

  const currentOverBalls = balls
    .filter((b) => b.over === latest.over)
    .map((b) => ({
      seq: b.seq,
      label: b.wicket ? 'W' : b.extras ? 'wd' : String(b.runs_off_bat),
      wicket: b.wicket,
      boundary: b.runs_off_bat === 4 || b.runs_off_bat === 6,
      runs: b.runs_off_bat + b.extras,
    }));

  // In a 2-innings T20 cycle, even innings chase the previous odd innings total + 1
  let chase = null;
  if (latest.innings % 2 === 0 && previousInningsBalls.length) {
    const firstTotal = previousInningsBalls.at(-1).runs;
    const target = firstTotal + 1;
    const needed = Math.max(0, target - latest.runs);
    const ballsLeft = Math.max(0, 120 - latest.legalBalls);
    const reqRate = ballsLeft > 0 ? +((needed * 6) / ballsLeft).toFixed(2) : 0;
    chase = {
      target,
      needed,
      ballsLeft,
      reqRate,
      result:
        needed === 0
          ? `${latest.team} won by ${10 - latest.wickets} wicket(s)`
          : isEnded
            ? needed === 1
              ? 'Match tied!'
              : `${latest.bowlingTeam} won by ${needed - 1} run(s)`
            : null,
    };
  }

  return {
    innings: latest.innings,
    team: latest.team,
    bowlingTeam: latest.bowlingTeam,
    runs: latest.runs,
    wickets: latest.wickets,
    overs: latest.overs,
    legalBalls: latest.legalBalls,
    runRate: latest.runRate,
    fours,
    sixes,
    wides,
    extras: wides,
    ended: isEnded,
    chase,
    striker,
    nonStriker,
    currentBowler,
    currentOverBalls,
    batters,
    bowlers,
  };
}

export function saveInningsSummary(innings, summary) {
  run(
    'INSERT OR REPLACE INTO summaries(innings, data, created_at) VALUES(?,?,?)',
    innings,
    JSON.stringify(summary),
    Date.now()
  );
}

export function getSummaries(limit = 5) {
  return q('SELECT data FROM summaries ORDER BY innings DESC LIMIT ?', limit).map((r) => JSON.parse(r.data));
}
