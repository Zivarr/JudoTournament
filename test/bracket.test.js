// Double elimination per JBN BondsVademecum 4.03 (13.01.2026), art. 17, 21, 23 and 24.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDraw, advanceFight } from '../src/server/engine.js';

// Small seeded PRNG so every run checks the same spread of random draws.
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function makeCompetitors(n, clubOf = () => '') {
  return Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, club: clubOf(i) }));
}

function draw(n, { seed = 1, clubOf } = {}) {
  const competitors = makeCompetitors(n, clubOf);
  const { fights, pools } = generateDraw({ id: 'cat', format: 'doubleelim' }, competitors, seededRandom(seed));
  return { competitors, fights, pools };
}

// Plays every fight that has both competitors, the way the handler's finishFight
// does: mark it ended, then advance. `pickWinner` returns 'white' or 'blue'.
function playAll(fights, pools, pickWinner) {
  for (let guard = 0; guard < 1000; guard++) {
    const next = fights.find(f => f.status === 'pending' && f.whiteId && f.blueId);
    if (!next) break;
    const side = pickWinner(next);
    const done = { ...next, status: 'ended', score: { ...next.score, winner: side, method: 'ippon' } };
    fights = fights.map(f => (f.id === done.id ? done : f));
    ({ updatedFights: fights, updatedPools: pools } = advanceFight(done, fights, pools));
  }
  return fights;
}

const realFights = fights => fights.filter(f => f.status === 'ended' && f.whiteId && f.blueId);
const winnerOf = f => (f.score.winner === 'white' ? f.whiteId : f.blueId);
const loserOf = f => (f.score.winner === 'white' ? f.blueId : f.whiteId);

const strategies = {
  'white always wins': () => 'white',
  'blue always wins': () => 'blue',
  'lower number wins': f => (Number(f.whiteId.slice(1)) < Number(f.blueId.slice(1)) ? 'white' : 'blue'),
};

// Runs `check` for every bracket size the JBN uses double elimination for, over
// several random draws and winner patterns.
function forEachPlayedBracket(check, sizes = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
  for (const n of sizes) {
    for (const seed of [1, 2, 3, 4, 5]) {
      for (const [name, pick] of Object.entries(strategies)) {
        const { competitors, fights, pools } = draw(n, { seed });
        check({ n, label: `n=${n}, seed=${seed}, ${name}`, competitors, played: playAll(fights, pools, pick) });
      }
    }
  }
}

test('double-elim brackets of every size can be played to completion', () => {
  forEachPlayedBracket(({ label, played }) => {
    const stuck = played.filter(f => f.status === 'pending' || f.status === 'active');
    assert.deepEqual(stuck.map(f => `${f.roundName}(${f.whiteId || '-'} v ${f.blueId || '-'})`), [], `${label}: fights left unplayable`);
  }, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
});

test('no first-round fight is empty on both sides', () => {
  for (let n = 2; n <= 16; n++) {
    const { fights } = draw(n);
    const empty = fights.filter(f => f.bracketType === 'winner' && f.bracketRound === 1 && !f.whiteId && !f.blueId);
    assert.equal(empty.length, 0, `n=${n}: first-round fight with no competitors`);
  }
});

test('art. 23: an 8-person bracket matches the JBN diagram — 11 fights, no grand final', () => {
  const { fights } = draw(8);
  assert.equal(fights.length, 11);
  assert.equal(fights.filter(f => f.bracketType === 'grand-final').length, 0);
  assert.equal(fights.filter(f => f.bracketType === 'winner').length, 7);
  assert.equal(fights.filter(f => f.bracketType === 'loser').length, 4);
});

test('art. 23/24: the winner-bracket final decides 1st and 2nd; the loser bracket ends in two bronze fights', () => {
  forEachPlayedBracket(({ label, played }) => {
    const wbFinal = played.filter(f => f.bracketType === 'winner').sort((a, b) => b.bracketRound - a.bracketRound)[0];
    assert.equal(wbFinal.status, 'ended', `${label}: final not played`);
    const lbLast = Math.max(...played.filter(f => f.bracketType === 'loser').map(f => f.bracketRound));
    const bronze = played.filter(f => f.bracketType === 'loser' && f.bracketRound === lbLast);
    assert.equal(bronze.length, 2, `${label}: expected two bronze fights`);
    // Nobody from the final may turn up in a bronze fight.
    for (const b of bronze) {
      for (const id of [b.whiteId, b.blueId]) {
        assert.ok(id !== wbFinal.whiteId && id !== wbFinal.blueId, `${label}: finalist ${id} in a bronze fight`);
      }
    }
  });
});

test('art. 23.4: everyone without a prize is out after exactly two losses', () => {
  forEachPlayedBracket(({ label, competitors, played }) => {
    const wbFinal = played.filter(f => f.bracketType === 'winner').sort((a, b) => b.bracketRound - a.bracketRound)[0];
    const lbLast = Math.max(...played.filter(f => f.bracketType === 'loser').map(f => f.bracketRound));
    const bronzeWinners = played
      .filter(f => f.bracketType === 'loser' && f.bracketRound === lbLast && f.score.winner)
      .map(winnerOf);
    const prizeWinners = new Set([wbFinal.whiteId, wbFinal.blueId, ...bronzeWinners]);
    const losses = Object.fromEntries(competitors.map(c => [c.id, 0]));
    for (const f of realFights(played)) losses[loserOf(f)]++;
    for (const c of competitors) {
      if (prizeWinners.has(c.id)) assert.ok(losses[c.id] <= 1, `${label}: prize winner ${c.id} lost ${losses[c.id]} times`);
      else assert.equal(losses[c.id], 2, `${label}: ${c.id} went out after ${losses[c.id]} loss(es)`);
    }
  });
});

test('art. 17: every competitor gets at least two fights', () => {
  forEachPlayedBracket(({ label, competitors, played }) => {
    const count = Object.fromEntries(competitors.map(c => [c.id, 0]));
    for (const f of realFights(played)) { count[f.whiteId]++; count[f.blueId]++; }
    for (const c of competitors) assert.ok(count[c.id] >= 2, `${label}: ${c.id} fought only ${count[c.id]} time(s)`);
  });
});

test('art. 23.3: no avoidable rematch when losers drop into the loser bracket', () => {
  // A rematch is only acceptable when swapping the dropped-in loser with that of
  // any other contest in the round would also give a rematch — e.g. when one
  // semi-finalist beat both loser-bracket survivors on the way.
  forEachPlayedBracket(({ label, played }) => {
    const metBefore = (f, a, b) => played.some(x => x !== f && x.status === 'ended' && x.matchIndex < f.matchIndex &&
      [x.whiteId, x.blueId].sort().join() === [a, b].sort().join());
    const dropIn = played.filter(f => f.bracketType === 'loser' && f.loserOf && f.status === 'ended' && f.whiteId && f.blueId);
    for (const f of dropIn) {
      if (!metBefore(f, f.whiteId, f.blueId)) continue;
      const fixable = dropIn.some(g => g !== f && g.bracketRound === f.bracketRound &&
        !metBefore(f, f.whiteId, g.blueId) && !metBefore(g, g.whiteId, f.blueId));
      assert.ok(!fixable, `${label}: avoidable rematch ${f.whiteId} v ${f.blueId} in ${f.roundName}`);
    }
  });
});

test('art. 23 diagram: each bronze contest takes the semi-final loser from the opposite half', () => {
  const { fights } = draw(8);
  const byId = new Map(fights.map(f => [f.id, f]));
  // The first-round fights a fight's competitors can come from.
  const roots = f => {
    if (f.bracketType === 'winner' && f.bracketRound === 1) return [f.bracketSlot];
    return [f.prevFight1Id, f.prevFight2Id, f.prevLbFightId, f.loserOf, f.loserOf1, f.loserOf2]
      .filter(Boolean).flatMap(id => roots(byId.get(id)));
  };
  const lbLast = Math.max(...fights.filter(f => f.bracketType === 'loser').map(f => f.bracketRound));
  for (const bronze of fights.filter(f => f.bracketType === 'loser' && f.bracketRound === lbLast)) {
    const survivorHalf = new Set(roots(byId.get(bronze.prevLbFightId)).map(s => s < 2 ? 'top' : 'bottom'));
    const semiHalf = new Set(roots(byId.get(bronze.loserOf)).map(s => s < 2 ? 'top' : 'bottom'));
    assert.equal(survivorHalf.size, 1);
    assert.notDeepEqual([...survivorHalf], [...semiHalf], 'semi-final loser not crossed to the opposite half');
  }
});

test('art. 23.3: only contests in the same category count as having met', () => {
  // The bronze opponents have already fought each other in another category (e.g.
  // an open class). That must not trigger a rematch swap: the crossover stays.
  for (const seed of [1, 2, 3]) {
    const pick = strategies['lower number wins'];
    const first = draw(8, { seed });
    const lbLastOf = fs => Math.max(...fs.filter(f => f.bracketType === 'loser').map(f => f.bracketRound));
    const plain = playAll(first.fights, first.pools, pick);
    const other = plain.filter(f => f.bracketType === 'loser' && f.bracketRound === lbLastOf(plain))
      .map((f, i) => ({ id: `x${i}`, categoryId: 'other', status: 'ended', whiteId: f.whiteId, blueId: f.blueId, score: { winner: 'white' } }));
    const { fights, pools } = draw(8, { seed });
    const played = playAll([...fights, ...other], pools, pick).filter(f => f.categoryId === 'cat');
    const semis = played.filter(f => f.bracketType === 'winner').sort((a, b) => b.bracketRound - a.bracketRound)
      .filter((f, _, all) => f.bracketRound === all[0].bracketRound - 1).sort((a, b) => a.bracketSlot - b.bracketSlot);
    const lbLast = Math.max(...played.filter(f => f.bracketType === 'loser').map(f => f.bracketRound));
    const bronze = played.filter(f => f.bracketType === 'loser' && f.bracketRound === lbLast).sort((a, b) => a.bracketSlot - b.bracketSlot);
    bronze.forEach((b, i) => assert.equal(b.loserOf, semis[semis.length - 1 - i].id, `seed=${seed}: bronze ${i} swapped because of another category`));
  }
});

test('art. 23.3: semi-final losers cross over, so a full 8-person bracket has no rematches', () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    for (const [name, pick] of Object.entries(strategies)) {
      const { fights, pools } = draw(8, { seed });
      const met = new Set();
      for (const f of realFights(playAll(fights, pools, pick))) {
        const key = [f.whiteId, f.blueId].sort().join('|');
        assert.ok(!met.has(key), `seed=${seed}, ${name}: rematch ${key} in ${f.roundName}`);
        met.add(key);
      }
    }
  }
});

test('art. 23.5: competitors from the same club are spread across the tree', () => {
  // 8 competitors, 4 from club A: each must start in a different quarter, so two of
  // them can meet at the earliest in the semi-final.
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { fights } = draw(8, { seed, clubOf: i => (i < 4 ? 'A' : `other${i}`) });
    const firstRound = fights.filter(f => f.bracketType === 'winner' && f.bracketRound === 1);
    for (const f of firstRound) {
      const clubA = [f.whiteId, f.blueId].filter(id => id && Number(id.slice(1)) <= 4);
      assert.ok(clubA.length <= 1, `seed=${seed}: club-mates drawn against each other in round 1`);
    }
    // 2 club-mates in a bracket of 8 belong in opposite halves.
    const { fights: f2 } = draw(8, { seed, clubOf: i => (i < 2 ? 'B' : `other${i}`) });
    const half = id => Math.floor(f2.find(f => f.bracketRound === 1 && f.bracketType === 'winner' && (f.whiteId === id || f.blueId === id)).bracketSlot / 2);
    assert.notEqual(half('c1'), half('c2'), `seed=${seed}: club-mates in the same half`);
  }
});

test('art. 21.1: the draw is random, not registration order', () => {
  const orders = new Set();
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { fights } = draw(8, { seed });
    orders.add(fights.filter(f => f.bracketRound === 1 && f.bracketType === 'winner').map(f => `${f.whiteId}-${f.blueId}`).join(','));
  }
  assert.ok(orders.size > 1, 'every seed produced the same draw');
});
