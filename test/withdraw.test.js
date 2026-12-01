// Art. 21.4 JBN 4.03: a competitor excluded from a category keeps the original
// draw; contests against them are decided as fusen-gachi for the opponent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDraw, advanceFight, withdrawCompetitor } from '../src/server/engine.js';

function draw(n, format) {
  const competitors = Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, club: '' }));
  const { fights, pools } = generateDraw({ id: 'cat', format }, competitors, () => 0.5);
  return { fights, pools };
}

function play(state, fight, side) {
  const done = { ...fight, status: 'ended', score: { ...fight.score, winner: side, method: 'ippon' } };
  const fights = state.fights.map(f => (f.id === done.id ? done : f));
  const { updatedFights, updatedPools } = advanceFight(done, fights, state.pools);
  return { fights: updatedFights, pools: updatedPools };
}

function withdraw(state, id) {
  const { updatedFights, updatedPools } = withdrawCompetitor(id, 'cat', state.fights, state.pools);
  return { fights: updatedFights, pools: updatedPools };
}

test('pool: every remaining contest against the withdrawn competitor is fusen-gachi for the opponent', () => {
  let s = draw(3, 'roundrobin');
  s = withdraw(s, 'c3');
  const vsC3 = s.fights.filter(f => f.whiteId === 'c3' || f.blueId === 'c3');
  assert.equal(vsC3.length, 2);
  for (const f of vsC3) {
    assert.equal(f.status, 'ended');
    assert.equal(f.score.method, 'fusen-gachi');
    assert.notEqual(f.score.winner === 'white' ? f.whiteId : f.blueId, 'c3');
  }
  const pts = Object.fromEntries(s.pools[0].standings.map(x => [x.competitorId, x.points]));
  assert.equal(pts.c1, 10, 'fusen-gachi counts as ippon');
  assert.equal(pts.c3, 0);
});

test('pool: contests the withdrawn competitor already fought keep their result', () => {
  let s = draw(3, 'roundrobin');
  const first = s.fights.find(f => (f.whiteId === 'c3' || f.blueId === 'c3'));
  s = play(s, first, first.whiteId === 'c3' ? 'white' : 'blue'); // c3 won it
  s = withdraw(s, 'c3');
  const kept = s.fights.find(f => f.id === first.id);
  assert.equal(kept.score.method, 'ippon');
  assert.equal(kept.score.winner === 'white' ? kept.whiteId : kept.blueId, 'c3');
});

test('best of three: withdrawing one competitor gives the other two fusen-gachi wins and skips the third', () => {
  let s = draw(2, 'roundrobin');
  s = withdraw(s, 'c2');
  assert.equal(s.fights.filter(f => f.score.method === 'fusen-gachi').length, 2);
  assert.equal(s.fights.filter(f => f.status === 'pending').length, 0);
});

test('double elimination: the withdrawn competitor loses every later contest and the bracket still completes', () => {
  let s = draw(8, 'doubleelim');
  const firstFight = s.fights.find(f => f.bracketType === 'winner' && f.bracketRound === 1 && f.whiteId && f.blueId);
  const quitter = firstFight.whiteId;
  s = withdraw(s, quitter);
  for (let guard = 0; guard < 100; guard++) {
    const next = s.fights.find(f => f.status === 'pending' && f.whiteId && f.blueId);
    if (!next) break;
    s = play(s, next, 'white');
  }
  assert.deepEqual(s.fights.filter(f => f.status === 'pending' || f.status === 'active').map(f => f.roundName), []);
  const won = s.fights.filter(f => f.score.winner && (f.score.winner === 'white' ? f.whiteId : f.blueId) === quitter);
  assert.equal(won.length, 0, 'withdrawn competitor still won a contest');
  const theirs = s.fights.filter(f => f.whiteId === quitter || f.blueId === quitter);
  assert.ok(theirs.every(f => f.score.method === 'fusen-gachi'), 'a contest against the withdrawn competitor was not fusen-gachi');
});
