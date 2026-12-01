// Art. 24 JBN 4.03: one first, one second and two shared thirds — or first,
// second, third and possibly fourth. A prize needs at least one won contest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDraw, advanceFight } from '../src/server/engine.js';

function draw(n, format) {
  const competitors = Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, club: '' }));
  return generateDraw({ id: 'cat', format }, competitors, () => 0.5);
}

function play(state, fight, winnerId) {
  const side = fight.whiteId === winnerId ? 'white' : 'blue';
  const done = { ...fight, status: 'ended', score: { ...fight.score, winner: side, method: 'ippon' } };
  const fights = state.fights.map(f => (f.id === done.id ? done : f));
  const { updatedFights, updatedPools } = advanceFight(done, fights, state.pools);
  return { fights: updatedFights, pools: updatedPools };
}

// Lower competitor number always wins.
function playAll(state) {
  for (let guard = 0; guard < 200; guard++) {
    const next = state.fights.find(f => f.status === 'pending' && f.whiteId && f.blueId);
    if (!next) break;
    const winner = Number(next.whiteId.slice(1)) < Number(next.blueId.slice(1)) ? next.whiteId : next.blueId;
    state = play(state, next, winner);
  }
  return state;
}

const placesOf = pool => Object.fromEntries((pool.placings || []).map(p => [p.competitorId, p]));

test('double elimination: 1st, 2nd and two shared 3rd places, all with a prize', () => {
  const s = playAll(draw(8, 'doubleelim'));
  const placings = s.pools[0].placings;
  assert.deepEqual(placings.map(p => p.place).sort(), [1, 2, 3, 3]);
  assert.ok(placings.every(p => p.prize));
  assert.equal(placings.find(p => p.place === 1).competitorId, 'c1');
});

test('pool: places in standings order; a competitor with no win gets no prize', () => {
  const s = playAll(draw(3, 'roundrobin'));
  const p = placesOf(s.pools[0]);
  assert.deepEqual([p.c1.place, p.c2.place, p.c3.place], [1, 2, 3]);
  assert.deepEqual([p.c1.prize, p.c2.prize, p.c3.prize], [true, true, false]);
});

test('pool of 5: at most four prizes', () => {
  const s = playAll(draw(5, 'roundrobin'));
  const p = placesOf(s.pools[0]);
  assert.equal(p.c4.prize, true, '4th with a win gets a prize');
  assert.equal(p.c5.prize, false, '5th never gets a prize');
});

test('best of three won 2-0: the loser has no win and gets no prize', () => {
  const s = playAll(draw(2, 'roundrobin'));
  const p = placesOf(s.pools[0]);
  assert.equal(p.c1.place, 1);
  assert.equal(p.c2.prize, false);
});

test('no placings until the category is finished', () => {
  let s = draw(3, 'roundrobin');
  s = play(s, s.fights[0], s.fights[0].whiteId);
  assert.deepEqual(s.pools[0].placings || [], []);
});
