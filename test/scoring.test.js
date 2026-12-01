// Golden score per JBN 4.01 §13.4/13.5; youth deviations per JBN 4.02 (2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateDraw, applyScore, replayScore, timeUpOutcome, osaekomiPendingScore, goldenScoreLimitReached
} from '../src/server/engine.js';

const competitors = [{ id: 'c1', club: '' }, { id: 'c2', club: '' }, { id: 'c3', club: '' }];

function poolFight(ageCategory = 'Senior') {
  return generateDraw({ id: 'cat', format: 'roundrobin', ageCategory }, competitors).fights[0];
}

function bracketFight(ageCategory = 'Senior') {
  const many = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, club: '' }));
  return generateDraw({ id: 'cat', format: 'doubleelim', ageCategory }, many).fights[0];
}

function inGoldenScore(fight) {
  const f = structuredClone(fight);
  f.status = 'active';
  f.score.clock = { ...f.score.clock, goldenScore: true, remainingMs: 0, storedRemainingMs: 0 };
  return f;
}

test('golden score: the first yuko ends the contest', () => {
  const f = applyScore(inGoldenScore(poolFight()), { type: 'yuko', side: 'blue' });
  assert.equal(f.status, 'ended');
  assert.equal(f.score.winner, 'blue');
  assert.equal(f.score.method, 'yuko');
});

test('golden score: a waza-ari ends the contest', () => {
  const f = applyScore(inGoldenScore(poolFight()), { type: 'wazaari', side: 'white' });
  assert.equal(f.status, 'ended');
  assert.equal(f.score.winner, 'white');
  assert.equal(f.score.method, 'waza-ari');
});

test('golden score: a shido does not decide the contest', () => {
  const f = applyScore(inGoldenScore(poolFight()), { type: 'shido', side: 'white' });
  assert.notEqual(f.status, 'ended');
});

test('regular time: a yuko does not end the contest', () => {
  const f = applyScore({ ...poolFight(), status: 'active' }, { type: 'yuko', side: 'white' });
  assert.notEqual(f.status, 'ended');
});

test('undo/replay: a golden-score yuko still ends the contest when the history is replayed', () => {
  const base = { ...poolFight(), status: 'active' };
  let f = applyScore(base, { type: 'shido', side: 'blue' });   // regular time
  f = inGoldenScore(f);
  f = applyScore(f, { type: 'yuko', side: 'white' });           // golden score
  const replayed = replayScore(f, f.scoreHistory);
  assert.equal(replayed.status, 'ended');
  assert.equal(replayed.score.winner, 'white');
});

test('undo/replay: a regular-time yuko does not end the contest after it went to golden score', () => {
  const base = { ...poolFight(), status: 'active' };
  let f = applyScore(base, { type: 'yuko', side: 'white' });   // regular time
  f = applyScore(f, { type: 'yuko', side: 'blue' });            // regular time, level
  f = inGoldenScore(f);
  const replayed = replayScore(f, f.scoreHistory);
  assert.notEqual(replayed.status, 'ended');
});

test('time up: the leader on score wins', () => {
  const f = applyScore({ ...poolFight(), status: 'active' }, { type: 'yuko', side: 'blue' });
  assert.deepEqual(timeUpOutcome(f), { result: 'win', side: 'blue', method: 'yuko' });
});

test('time up, -7 and -9 pool contest, level score: hikiwake (JBN 4.02)', () => {
  for (const age of ['U7', 'U9']) {
    assert.deepEqual(timeUpOutcome(poolFight(age)), { result: 'hikiwake' }, age);
  }
});

test('time up, level score, from -11 up: golden score', () => {
  for (const age of ['U11', 'U13', 'U15', 'U18', 'Senior']) {
    assert.deepEqual(timeUpOutcome(poolFight(age)), { result: 'golden-score' }, age);
  }
});

test('time up, -9 elimination contest, level score: golden score (a bracket needs a winner)', () => {
  assert.deepEqual(timeUpOutcome(bracketFight('U9')), { result: 'golden-score' });
});

test('hikiwake can be recorded and replayed', () => {
  const f = applyScore({ ...poolFight('U9'), status: 'active' }, { type: 'hikiwake' });
  assert.equal(f.status, 'ended');
  assert.equal(f.score.winner, null);
  assert.equal(f.score.method, 'hikiwake');
  assert.equal(replayScore(f, f.scoreHistory).score.method, 'hikiwake');
});

test('-11 and -13: golden score is limited to one minute, then hantei (JBN 4.02)', () => {
  for (const age of ['U11', 'U13']) {
    const f = inGoldenScore(poolFight(age));
    f.score.clock.elapsedGs = 59000;
    assert.equal(goldenScoreLimitReached(f), false, `${age} at 0:59`);
    f.score.clock.elapsedGs = 60000;
    assert.equal(goldenScoreLimitReached(f), true, `${age} at 1:00`);
  }
  const senior = inGoldenScore(poolFight('Senior'));
  senior.score.clock.elapsedGs = 10 * 60000;
  assert.equal(goldenScoreLimitReached(senior), false, 'seniors have no golden-score limit');
});

test('osaekomi: 5 s yuko, 10 s waza-ari, 20 s ippon in regular time', () => {
  const osa = { active: true, side: 'white', pendingScore: null };
  assert.equal(osaekomiPendingScore(osa, 4000, false), null);
  assert.equal(osaekomiPendingScore(osa, 5000, false), 'yuko');
  assert.equal(osaekomiPendingScore(osa, 10000, false), 'wazaAri');
  assert.equal(osaekomiPendingScore(osa, 20000, false), 'ippon');
});

test('osaekomi in golden score stops at yuko after 5 s (JBN 4.01 §13.5.3)', () => {
  const osa = { active: true, side: 'white', pendingScore: null };
  assert.equal(osaekomiPendingScore(osa, 5000, true), 'yuko');
  assert.equal(osaekomiPendingScore(osa, 15000, true), 'yuko');
  assert.equal(osaekomiPendingScore(osa, 25000, true), 'yuko');
});
