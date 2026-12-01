// Pool system per JBN BondsVademecum 4.03 (13.01.2026), art. 20 and 22.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDraw, advanceFight, calculatePoolStandings } from '../src/server/engine.js';

function pool(n) {
  const competitors = Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, club: '' }));
  return generateDraw({ id: 'cat', format: 'roundrobin', fightDurationMs: 240000 }, competitors);
}

// Ends `fight` with `winnerId` winning by `method`, after `usedMs` of contest time.
function finish(fight, winnerId, method = 'ippon', usedMs = 60000) {
  const side = fight.whiteId === winnerId ? 'white' : 'blue';
  return {
    ...fight,
    status: 'ended',
    score: {
      ...fight.score,
      winner: side,
      method,
      clock: { ...fight.score.clock, remainingMs: 240000 - usedMs, storedRemainingMs: 240000 - usedMs }
    }
  };
}

function play(state, a, b, winnerId, method, usedMs) {
  const fight = state.fights.find(f =>
    f.status === 'pending' && [f.whiteId, f.blueId].sort().join() === [a, b].sort().join());
  assert.ok(fight, `no pending fight ${a} v ${b}`);
  const done = finish(fight, winnerId, method, usedMs);
  const fights = state.fights.map(f => (f.id === done.id ? done : f));
  const { updatedFights, updatedPools } = advanceFight(done, fights, state.pools);
  return { fights: updatedFights, pools: updatedPools };
}

test('art. 22.2: two competitors fight a best of three', () => {
  const { fights } = pool(2);
  assert.equal(fights.length, 3);
});

test('art. 22.2: the third fight is skipped when one competitor wins the first two', () => {
  let s = pool(2);
  s = play(s, 'c1', 'c2', 'c1');
  s = play(s, 'c1', 'c2', 'c1');
  assert.equal(s.fights.filter(f => f.status === 'pending').length, 0, 'third fight still pending');
  assert.equal(s.pools[0].standings[0].competitorId, 'c1');
});

test('art. 22.2: at one win each the third fight decides', () => {
  let s = pool(2);
  s = play(s, 'c1', 'c2', 'c1');
  s = play(s, 'c1', 'c2', 'c2');
  assert.equal(s.fights.filter(f => f.status === 'pending').length, 1, 'deciding fight missing');
  s = play(s, 'c1', 'c2', 'c2');
  assert.equal(s.pools[0].standings[0].competitorId, 'c2');
});

test('art. 22.4c: equal wins are ranked by the winner\'s fight score (ippon 10, waza-ari 7, yuko 5, hantei 1)', () => {
  // c1 and c2 both win once; c1 by waza-ari (7), c2 by ippon (10).
  let s = pool(3);
  s = play(s, 'c1', 'c3', 'c1', 'waza-ari');
  s = play(s, 'c2', 'c3', 'c2', 'ippon');
  s = play(s, 'c1', 'c2', 'c1', 'referee-decision'); // c1: 2 wins
  const order = s.pools[0].standings.map(x => x.competitorId);
  assert.deepEqual(order, ['c1', 'c2', 'c3']);
  const pts = Object.fromEntries(s.pools[0].standings.map(x => [x.competitorId, x.points]));
  assert.deepEqual(pts, { c1: 8, c2: 10, c3: 0 });
});

test('art. 22.4d: two athletes level on wins and points are ranked by their direct contest', () => {
  // c1 beats c2; c2 beats c3; c3 beats c1, all by ippon — but c4 beats c2 and c3 and loses to c1,
  // leaving c1 and c4 level on 2 wins / 20 points with c1 winning their contest.
  let s = pool(4);
  s = play(s, 'c1', 'c2', 'c1');
  s = play(s, 'c3', 'c1', 'c3');
  s = play(s, 'c4', 'c2', 'c4');
  s = play(s, 'c4', 'c3', 'c4');
  s = play(s, 'c1', 'c4', 'c1');
  s = play(s, 'c2', 'c3', 'c2');
  const order = s.pools[0].standings.map(x => x.competitorId);
  assert.deepEqual(order.slice(0, 2), ['c1', 'c4']);
});

test('art. 22.4e: when no direct comparison decides, the shortest total time of won fights ranks higher', () => {
  // Cycle: c1 > c2 > c3 > c1, all by ippon. Equal wins, equal points, no usable
  // direct comparison between three. c3 won fastest, then c1, then c2.
  let s = pool(3);
  s = play(s, 'c1', 'c2', 'c1', 'ippon', 90000);
  s = play(s, 'c2', 'c3', 'c2', 'ippon', 120000);
  s = play(s, 'c3', 'c1', 'c3', 'ippon', 30000);
  assert.deepEqual(s.pools[0].standings.map(x => x.competitorId), ['c3', 'c1', 'c2']);
});

test('art. 22.4e: golden-score time counts toward the total time', () => {
  // Same cycle; c2's win took 4:00 regular time plus 1:00 golden score.
  let s = pool(3);
  s = play(s, 'c1', 'c2', 'c1', 'ippon', 200000);
  const gsFight = s.fights.find(f => f.status === 'pending' && [f.whiteId, f.blueId].sort().join() === 'c2,c3');
  const done = finish(gsFight, 'c2', 'ippon', 240000);
  done.score.clock = { ...done.score.clock, goldenScore: true, elapsedGs: 60000, storedElapsedGs: 60000 };
  const fights = s.fights.map(f => (f.id === done.id ? done : f));
  s = (({ updatedFights, updatedPools }) => ({ fights: updatedFights, pools: updatedPools }))(advanceFight(done, fights, s.pools));
  s = play(s, 'c3', 'c1', 'c3', 'ippon', 250000);
  // totals: c1 200s, c3 250s, c2 300s
  assert.deepEqual(s.pools[0].standings.map(x => x.competitorId), ['c1', 'c3', 'c2']);
});

test('art. 22.4b: hikiwake count ranks right after wins (-7/-9)', () => {
  // Everyone has one win. c1 has two hikiwake but only 7 points; c2 and c3 one
  // hikiwake and 10 points (c2 beat c3); c4 none.
  const competitors = ['c1', 'c2', 'c3', 'c4'].map(id => ({ id, club: '' }));
  let s = generateDraw({ id: 'cat', format: 'roundrobin', ageCategory: 'U9' }, competitors);
  const hikiwake = (state, a, b) => {
    const fight = state.fights.find(f => f.status === 'pending' && [f.whiteId, f.blueId].sort().join() === [a, b].sort().join());
    const done = { ...fight, status: 'ended', score: { ...fight.score, winner: null, method: 'hikiwake' } };
    const fights = state.fights.map(f => (f.id === done.id ? done : f));
    const { updatedFights, updatedPools } = advanceFight(done, fights, state.pools);
    return { fights: updatedFights, pools: updatedPools };
  };
  s = hikiwake(s, 'c1', 'c2');
  s = hikiwake(s, 'c1', 'c3');
  s = play(s, 'c1', 'c4', 'c1', 'waza-ari');
  s = play(s, 'c2', 'c3', 'c2', 'ippon');
  s = play(s, 'c2', 'c4', 'c4', 'ippon');
  s = play(s, 'c3', 'c4', 'c3', 'ippon');
  // c3 has no hikiwake win... c3: W(c4), L(c2), HW(c1) → 1 win, 1 HW, 10 pts
  assert.deepEqual(s.pools[0].standings.map(x => x.competitorId), ['c1', 'c2', 'c3', 'c4']);
  assert.equal(s.pools[0].standings[0].draws, 2);
});

test('calculatePoolStandings ignores fights that are not ended', () => {
  const { pools, fights } = pool(3);
  const standings = calculatePoolStandings(pools[0], fights);
  assert.ok(standings.every(x => x.wins === 0 && x.points === 0));
});
