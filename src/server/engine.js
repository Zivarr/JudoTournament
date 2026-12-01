import { v4 as uuidv4 } from 'uuid';

export function applyScore(fight, event, now = Date.now()) {
  const f = structuredClone(fight);
  const { type, side } = event;
  const opponent = side === 'white' ? 'blue' : 'white';

  // JBN 4.01 §13.4: golden score is won by the first technical score. Each history
  // event records whether it happened in golden score, so replaying the history
  // (score:undo) applies the rule only to the events it applied to at the time.
  const goldenScore = event.goldenScore ?? Boolean(f.score.clock && f.score.clock.goldenScore);
  const endWith = (winner, method) => {
    f.score.winner = winner;
    f.score.method = method;
    f.status = 'ended';
    f.score.clock.running = false;
  };

  // Record history
  if (!f.scoreHistory) f.scoreHistory = [];
  f.scoreHistory.push({ ...event, goldenScore, timestamp: now });

  switch (type) {
    case 'ippon':
      f.score[side].ippon = true;
      f.score.winner = side;
      f.score.method = 'ippon';
      f.status = 'ended';
      f.score.clock.running = false;
      break;

    case 'wazaari':
      f.score[side].wazaAri = (f.score[side].wazaAri || 0) + 1;
      if (f.score[side].wazaAri >= 2) {
        f.score[side].ippon = true;
        f.score.winner = side;
        f.score.method = 'waza-ari-awasete-ippon';
        f.status = 'ended';
        f.score.clock.running = false;
      } else if (goldenScore) {
        endWith(side, 'waza-ari');
      }
      break;

    case 'yuko':
      f.score[side].yuko = (f.score[side].yuko || 0) + 1;
      if (goldenScore) endWith(side, 'yuko');
      break;

    case 'hikiwake':
      // JBN 4.02: -7/-9 pool contests level at time end in a draw.
      endWith(null, 'hikiwake');
      break;

    case 'fusen-gachi':
      // JBN 4.03 art. 21.4: win against a withdrawn competitor.
      endWith(side, 'fusen-gachi');
      break;

    case 'shido':
      f.score[side].shido = (f.score[side].shido || 0) + 1;
      if (f.score[side].shido >= 3) {
        // 3rd shido = hansoku-make, opponent wins
        f.score[side].hansokuMake = true;
        f.score[opponent].ippon = true;
        f.score.winner = opponent;
        f.score.method = 'shido-hansoku-make';
        f.status = 'ended';
        f.score.clock.running = false;
      }
      break;

    case 'hansoku':
      f.score[side].hansokuMake = true;
      f.score[opponent].ippon = true;
      f.score.winner = opponent;
      f.score.method = 'hansoku-make';
      f.status = 'ended';
      f.score.clock.running = false;
      break;

    case 'retract-yuko':
      // Osaekomi upgrade: the yuko given at 5s is superseded by the waza-ari at 10s.
      f.score[side].yuko = Math.max(0, (f.score[side].yuko || 0) - 1);
      break;

    case 'referee-decision':
      f.score.winner = side;
      f.score.method = 'referee-decision';
      f.status = 'ended';
      f.score.clock.running = false;
      break;

    case 'time-decision':
      // Regulation time ran out with a score difference: the leader wins on that score.
      f.score.winner = side;
      f.score.method = event.method || 'referee-decision';
      f.status = 'ended';
      f.score.clock.running = false;
      break;

    default:
      break;
  }

  return f;
}

// Judo scores do not accumulate across levels: a single waza-ari beats any number
// of yuko. Shido never scores for the opponent, so it is not compared here.
// Returns { side, method } for the leader, or null when the score is level.
export function scoreLeader(score) {
  const w = score.white || {};
  const b = score.blue || {};
  if ((w.wazaAri || 0) !== (b.wazaAri || 0)) {
    return { side: (w.wazaAri || 0) > (b.wazaAri || 0) ? 'white' : 'blue', method: 'waza-ari' };
  }
  if ((w.yuko || 0) !== (b.yuko || 0)) {
    return { side: (w.yuko || 0) > (b.yuko || 0) ? 'white' : 'blue', method: 'yuko' };
  }
  return null;
}

export function replayScore(baseFight, history) {
  let f = structuredClone(baseFight);
  // Reset score
  f.score.white = { ippon: false, wazaAri: 0, yuko: 0, shido: 0, hansokuMake: false };
  f.score.blue = { ippon: false, wazaAri: 0, yuko: 0, shido: 0, hansokuMake: false };
  f.score.winner = null;
  f.score.method = null;
  f.status = 'active';
  f.scoreHistory = [];

  for (const event of history) {
    // Events from before golden score was recorded per event count as regular time.
    f = applyScore(f, { ...event, goldenScore: event.goldenScore ?? false }, event.timestamp);
    if (f.status === 'ended') break;
  }
  return f;
}

// What happens when regulation time runs out (JBN 4.01 §13.3, 4.02):
//   a score difference decides the contest; level in a -7/-9 pool contest is hikiwake;
//   otherwise golden score.
export function timeUpOutcome(fight) {
  const leader = scoreLeader(fight.score);
  if (leader) return { result: 'win', side: leader.side, method: leader.method };
  if (fight.rules && fight.rules.hikiwake) return { result: 'hikiwake' };
  return { result: 'golden-score' };
}

// JBN 4.02: -11/-13 golden score lasts one minute; after that the referee decides (hantei).
export function goldenScoreLimitReached(fight) {
  const limit = fight.rules && fight.rules.goldenScoreLimitMs;
  const clock = fight.score && fight.score.clock;
  return Boolean(limit && clock && clock.goldenScore && (clock.elapsedGs || 0) >= limit);
}

// Staged hold-down score after `elapsedMs`: 5 s yuko, 10 s waza-ari, 20 s ippon.
// A hold started in golden score ends the contest at yuko (JBN 4.01 §13.5.3).
export function osaekomiPendingScore(osa, elapsedMs, goldenScore) {
  let pending = osa.pendingScore || null;
  if (goldenScore) {
    if (elapsedMs >= 5000 && !osa.yukoAwarded && !pending) pending = 'yuko';
    return pending;
  }
  if (elapsedMs >= 20000 && !osa.ipponAwarded) pending = 'ippon';
  else if (elapsedMs >= 10000 && !osa.wazaAriAwarded && pending !== 'ippon') pending = 'wazaAri';
  else if (elapsedMs >= 5000 && !osa.yukoAwarded && !pending) pending = 'yuko';
  return pending;
}

const HIKIWAKE_AGES = new Set(['U7', 'U9']);
const ONE_MINUTE_GS_AGES = new Set(['U11', 'U13']);

// Per-contest rules that depend on the category's age group (JBN 4.02). Hikiwake only
// applies in pools: an elimination contest needs a winner.
function contestRules(category, isPoolFight) {
  return {
    hikiwake: isPoolFight && HIKIWAKE_AGES.has(category.ageCategory),
    goldenScoreLimitMs: ONE_MINUTE_GS_AGES.has(category.ageCategory) ? 60000 : null
  };
}

export function checkFightEnd(fight) {
  const { score } = fight;
  if (!score) return { ended: false };

  if (score.winner) {
    return { ended: true, winnerId: score.winner === 'white' ? fight.whiteId : fight.blueId, method: score.method };
  }
  return { ended: false };
}

export function applyOsaekomiTick(fight, elapsedMs) {
  const f = structuredClone(fight);
  if (!f.score.osaekomi || !f.score.osaekomi.active) return f;

  const side = f.score.osaekomi.side;
  if (elapsedMs >= 20000 && !f.score.osaekomi.ipponAwarded) {
    f.score.osaekomi.ipponAwarded = true;
    f.score[side].ippon = true;
    f.score.winner = side;
    f.score.method = 'ippon';
    f.status = 'ended';
    f.score.clock.running = false;
    f.score.osaekomi.active = false;
  } else if (elapsedMs >= 10000 && !f.score.osaekomi.wazaAriAwarded) {
    f.score.osaekomi.wazaAriAwarded = true;
    // Yuko at 5s upgrades to waza-ari — remove it
    if (f.score.osaekomi.yukoAwarded) {
      f.score[side].yuko = Math.max(0, (f.score[side].yuko || 0) - 1);
    }
    f.score[side].wazaAri = (f.score[side].wazaAri || 0) + 1;
    if (f.score[side].wazaAri >= 2) {
      f.score[side].ippon = true;
      f.score.winner = side;
      f.score.method = 'waza-ari-awasete-ippon';
      f.status = 'ended';
      f.score.clock.running = false;
      f.score.osaekomi.active = false;
    }
  } else if (elapsedMs >= 5000 && !f.score.osaekomi.yukoAwarded) {
    f.score.osaekomi.yukoAwarded = true;
    f.score[side].yuko = (f.score[side].yuko || 0) + 1;
  }
  return f;
}

export function enterGoldenScore(fight) {
  const f = structuredClone(fight);
  f.score.clock.goldenScore = true;
  f.score.clock.remainingMs = 0;
  f.score.clock.storedRemainingMs = 0;
  f.score.clock.storedElapsedGs = 0;
  f.score.clock.elapsedGs = 0;
  f.score.clock.running = false;
  f.score.clock.runningAt = null;
  return f;
}

// Competition systems follow JBN BondsVademecum 4.03 (13.01.2026):
//   art. 22 — pool system for 2 to 5 competitors (2 = best of three),
//   art. 23 — double elimination for more than 5,
//   art. 21 — computer draw; art. 23.5 — club-mates spread across the tree.

function nextPowerOf2(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

function createEmptyFight(categoryId, tatami, round, roundName, matchIndex, fightDurationMs) {
  const durationMs = fightDurationMs || 240000;
  return {
    id: uuidv4(),
    categoryId,
    tatami,
    round,
    roundName,
    matchIndex,
    durationMs,
    whiteId: null,
    blueId: null,
    status: 'pending',
    isBye: false,
    scoreHistory: [],
    score: {
      white: { ippon: false, wazaAri: 0, yuko: 0, shido: 0, hansokuMake: false },
      blue: { ippon: false, wazaAri: 0, yuko: 0, shido: 0, hansokuMake: false },
      winner: null,
      method: null,
      clock: {
        running: false,
        runningAt: null,
        remainingMs: durationMs,
        storedRemainingMs: durationMs,
        goldenScore: false,
        storedElapsedGs: 0,
        elapsedGs: 0
      },
      osaekomi: { active: false, side: null, startedAt: null, yukoAwarded: false, wazaAriAwarded: false, ipponAwarded: false }
    }
  };
}

// `random` is injectable so tests can check many draws reproducibly.
export function generateDraw(category, competitors, random = Math.random) {
  const fightDurationMs = category.fightDurationMs || 240000;
  const tatami  = category.tatami  || 1;
  const tatami2 = category.tatami2 || null;

  const usePool = category.format === 'roundrobin' ||
    (category.format !== 'doubleelim' && competitors.length <= 5);
  const result = usePool
    ? generateRoundRobin(category, competitors, fightDurationMs, tatami, tatami2)
    : generateDoubleElim(category, competitors, fightDurationMs, tatami, random);
  for (const fight of result.fights) fight.rules = contestRules(category, usePool);
  return result;
}

// Circle method: each player fights at most once per round (guarantees ≥1 rest between fights).
// Returns array of rounds; each round: { pairs: [[i,j], ...], restIndex: number|null }
function buildRoundRobinSchedule(n) {
  const rounds = [];
  if (n % 2 === 0) {
    // Fix index 0, rotate indices 1..n-1
    const rotating = Array.from({ length: n - 1 }, (_, i) => i + 1);
    for (let r = 0; r < n - 1; r++) {
      const pairs = [[0, rotating[rotating.length - 1]]];
      for (let i = 0; i < Math.floor((n - 2) / 2); i++) {
        pairs.push([rotating[i], rotating[rotating.length - 2 - i]]);
      }
      rounds.push({ pairs, restIndex: null });
      rotating.unshift(rotating.pop());
    }
  } else {
    // Odd: one player sits out per round
    const rotating = Array.from({ length: n }, (_, i) => i);
    for (let r = 0; r < n; r++) {
      const pairs = [];
      for (let i = 0; i < Math.floor(n / 2); i++) {
        pairs.push([rotating[i], rotating[n - 2 - i]]);
      }
      rounds.push({ pairs, restIndex: rotating[n - 1] });
      rotating.unshift(rotating.pop());
    }
  }
  return rounds;
}

function generateRoundRobin(category, competitors, fightDurationMs, tatami, tatami2) {
  const fights = [];
  const poolId = uuidv4();
  const pool = {
    id: poolId,
    categoryId: category.id,
    format: 'roundrobin',
    competitorIds: competitors.map(c => c.id),
    standings: competitors.map(c => emptyStanding(c.id))
  };

  // Art. 22.2: two competitors fight a best of three. The third contest is only
  // needed at one win each; advanceFight skips it otherwise.
  const schedule = competitors.length === 2
    ? [0, 1, 2].map(() => ({ pairs: [[0, 1]] }))
    : buildRoundRobinSchedule(competitors.length);
  let matchIndex = 0;
  schedule.forEach(({ pairs }, roundIndex) => {
    pairs.forEach(([i, j], pairIndex) => {
      // Alternate between tatami and tatami2 within each round so parallel fights are possible
      const assignedTatami = tatami2 && pairIndex % 2 === 1 ? tatami2 : tatami;
      const fight = createEmptyFight(category.id, assignedTatami, roundIndex + 1, 'Pool', matchIndex, fightDurationMs);
      fight.poolId = poolId;
      fight.whiteId = competitors[i].id;
      fight.blueId = competitors[j].id;
      fights.push(fight);
      matchIndex++;
    });
  });

  return { pools: [pool], fights };
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Bit-reversal order of 0..count-1 (count a power of 2): 0, 4, 2, 6, 1, 5, 3, 7 for 8.
// Consecutive entries land in opposite halves, then opposite quarters, and so on.
function spreadOrder(count) {
  const bits = Math.log2(count);
  return Array.from({ length: count }, (_, i) => {
    let r = 0;
    for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    return r;
  });
}

// Art. 21.1 / 23.5: random draw with club-mates as far apart as possible. Byes are
// spread the same way. Returns one { white, blue } pair per first-round fight.
function drawFirstRound(competitors, bracketSize, random) {
  const fightCount = bracketSize / 2;
  const byeCount = bracketSize - competitors.length; // always < fightCount
  const order = spreadOrder(fightCount);
  const byeFights = new Set(order.slice(0, byeCount));
  const slots = [
    ...order.map(i => [i, 'white']),
    ...order.filter(i => !byeFights.has(i)).map(i => [i, 'blue'])
  ];

  // Largest club first, so it gets the widest spread; competitors without a club
  // are each their own group.
  const groups = new Map();
  for (const c of shuffle(competitors, random)) {
    const key = c.club ? `club:${c.club.trim().toLowerCase()}` : `solo:${c.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  const ordered = [...groups.values()].sort((a, b) => b.length - a.length).flat();

  const pairs = Array.from({ length: fightCount }, () => ({ white: null, blue: null }));
  ordered.forEach((c, k) => {
    const [i, side] = slots[k];
    pairs[i][side] = c;
  });
  return pairs;
}

// Art. 23 (see the diagram there): the winner bracket produces the final for 1st and
// 2nd. Every loser drops into the loser bracket, which fights "for at most third
// place" and ends in two bronze contests — two shared third places (art. 24). The
// semi-final losers cross over to the opposite half, so they do not meet someone
// they already fought.
function generateDoubleElim(category, competitors, fightDurationMs, tatami, random) {
  const fights = [];
  const bracketSize = nextPowerOf2(competitors.length);
  let matchIndex = 0;

  const newFight = (bracketType, round, roundName, slot) => {
    const fight = createEmptyFight(category.id, tatami, round, roundName, matchIndex++, fightDurationMs);
    fight.bracketType = bracketType;
    fight.bracketRound = round;
    fight.bracketSlot = slot;
    fights.push(fight);
    return fight;
  };

  // Winner bracket, first round
  const wbR1Fights = drawFirstRound(competitors, bracketSize, random).map(({ white, blue }, i) => {
    const fight = newFight('winner', 1, 'WB-R1', i);
    fight.whiteId = white ? white.id : null;
    fight.blueId = blue ? blue.id : null;
    if (!white || !blue) {
      fight.isBye = true;
      fight.status = 'bye';
      fight.score.winner = white ? 'white' : 'blue';
      fight.score.method = 'bye';
    }
    return fight;
  });

  // Winner bracket, later rounds
  const wbRounds = [wbR1Fights];
  for (let round = 2; wbRounds[wbRounds.length - 1].length > 1; round++) {
    const prev = wbRounds[wbRounds.length - 1];
    const next = [];
    for (let i = 0; i < prev.length / 2; i++) {
      const fight = newFight('winner', round, `WB-R${round}`, i);
      fight.prevFight1Id = prev[i * 2].id;
      fight.prevFight2Id = prev[i * 2 + 1].id;
      next.push(fight);
    }
    wbRounds.push(next);
  }

  // Loser bracket. Losers of every winner round except the final drop in; the
  // final's loser is second. After the semi-final losers drop in, the two
  // remaining contests are the bronze contests, so there is no reduction after them.
  const lastDropRound = wbRounds.length - 2; // index of the semi-final round
  if (lastDropRound >= 0) {
    let lbRound = 1;
    let lbPrev = [];
    for (let i = 0; i < wbR1Fights.length / 2; i++) {
      const fight = newFight('loser', lbRound, `LB-R${lbRound}`, i);
      fight.loserOf1 = wbR1Fights[i * 2].id;
      fight.loserOf2 = wbR1Fights[i * 2 + 1].id;
      lbPrev.push(fight);
    }
    lbRound++;

    for (let wbIdx = 1; wbIdx <= lastDropRound; wbIdx++) {
      // Combined round: LB survivor vs a loser dropping in from the opposite half.
      const dropIns = wbRounds[wbIdx];
      const combined = lbPrev.map((prevFight, i) => {
        const fight = newFight('loser', lbRound, `LB-R${lbRound}`, i);
        fight.prevLbFightId = prevFight.id;
        fight.loserOf = dropIns[dropIns.length - 1 - i].id;
        return fight;
      });
      lbPrev = combined;
      lbRound++;

      if (wbIdx === lastDropRound) break; // these were the bronze contests

      // Reduced round: combined winners pair off.
      const reduced = [];
      for (let i = 0; i < lbPrev.length / 2; i++) {
        const fight = newFight('loser', lbRound, `LB-R${lbRound}`, i);
        fight.prevFight1Id = lbPrev[i * 2].id;
        fight.prevFight2Id = lbPrev[i * 2 + 1].id;
        reduced.push(fight);
      }
      lbPrev = reduced;
      lbRound++;
    }
  }

  // Move first-round bye winners on, then resolve whatever that leaves unplayable.
  for (const fight of wbR1Fights) {
    if (fight.status === 'bye') {
      fight.winnerId = fight.score.winner === 'white' ? fight.whiteId : fight.blueId;
      placeResult(fight, fights);
    }
  }
  settleBracket(fights);

  const pool = {
    id: uuidv4(),
    categoryId: category.id,
    format: 'doubleelim',
    competitorIds: competitors.map(c => c.id),
    standings: []
  };

  return { pools: [pool], fights };
}

// The fight that feeds each slot of `f`, and whether that slot takes its winner or loser.
function slotSource(f, side) {
  if (side === 'white') {
    if (f.prevFight1Id) return { id: f.prevFight1Id, takes: 'winner' };
    if (f.prevLbFightId) return { id: f.prevLbFightId, takes: 'winner' };
    if (f.loserOf1) return { id: f.loserOf1, takes: 'loser' };
  } else {
    if (f.prevFight2Id) return { id: f.prevFight2Id, takes: 'winner' };
    if (f.loserOf) return { id: f.loserOf, takes: 'loser' };
    if (f.loserOf2) return { id: f.loserOf2, takes: 'loser' };
  }
  return null;
}

// An empty slot is dead when nobody can ever arrive in it: it has no feeding fight,
// or it takes the loser of a bye, or the winner of a fight that was empty on both sides.
function slotIsDead(f, side, byId) {
  if (f[side === 'white' ? 'whiteId' : 'blueId']) return false;
  const src = slotSource(f, side);
  if (!src) return true;
  const from = byId.get(src.id);
  if (!from || from.status !== 'bye') return false;
  return src.takes === 'loser' || !from.score.winner;
}

// Brackets with byes leave fights where one side can never be filled (or neither
// can). Those are byes too: the present competitor goes through, or the fight is
// void. Returns true when anything changed.
function resolveByes(fights, byId, withdrawnOf) {
  let changed = false;
  for (const f of fights) {
    if (f.status !== 'pending' || !f.bracketType) continue;
    const whiteDead = slotIsDead(f, 'white', byId);
    const blueDead = slotIsDead(f, 'blue', byId);
    if (!(whiteDead && (blueDead || f.blueId)) && !(blueDead && f.whiteId)) continue;

    // A withdrawn competitor does not go through on a bye: the fight is void.
    let winner = whiteDead && blueDead ? null : (whiteDead ? 'blue' : 'white');
    if (winner && isWithdrawn(withdrawnOf, f, winner === 'white' ? f.whiteId : f.blueId)) winner = null;

    f.isBye = true;
    f.status = 'bye';
    f.score = { ...f.score, method: 'bye', winner };
    f.winnerId = f.score.winner ? (f.score.winner === 'white' ? f.whiteId : f.blueId) : null;
    if (f.score.winner) placeResult(f, fights);
    changed = true;
  }
  return changed;
}

// Only contests in the same category count: a competitor may also be in, say, an open class.
function haveMet(fights, categoryId, a, b) {
  return fights.some(f => f.status === 'ended' && f.categoryId === categoryId &&
    ((f.whiteId === a && f.blueId === b) || (f.whiteId === b && f.blueId === a)));
}

// Art. 23.3: when a loser-bracket survivor would meet a dropped-in loser they already
// fought, the dropped-in losers of two contests in that round are swapped. Only
// not-yet-started contests are touched, and only when the swap creates no new rematch.
// Returns true when anything changed.
function avoidRematches(fights) {
  let changed = false;
  for (const a of fights) {
    if (a.status !== 'pending' || !a.loserOf || !a.whiteId || !a.blueId) continue;
    if (!haveMet(fights, a.categoryId, a.whiteId, a.blueId)) continue;
    const b = fights.find(f => f !== a && f.status === 'pending' && f.loserOf &&
      f.categoryId === a.categoryId && f.bracketType === 'loser' && f.bracketRound === a.bracketRound &&
      !haveMet(fights, a.categoryId, a.whiteId, f.blueId) &&
      !(f.whiteId && a.blueId && haveMet(fights, a.categoryId, f.whiteId, a.blueId)));
    if (!b) continue;
    [a.blueId, b.blueId] = [b.blueId, a.blueId];
    [a.loserOf, b.loserOf] = [b.loserOf, a.loserOf];
    changed = true;
  }
  return changed;
}

// Map<categoryId, Set<competitorId>> of withdrawn competitors, kept on the pools.
function withdrawnByCategory(pools) {
  const map = new Map();
  for (const p of pools) {
    if (!p.withdrawnIds || !p.withdrawnIds.length) continue;
    if (!map.has(p.categoryId)) map.set(p.categoryId, new Set());
    for (const id of p.withdrawnIds) map.get(p.categoryId).add(id);
  }
  return map;
}

function isWithdrawn(withdrawnOf, fight, competitorId) {
  const set = withdrawnOf && withdrawnOf.get(fight.categoryId);
  return Boolean(set && competitorId && set.has(competitorId));
}

// Art. 21.4: a not-yet-started contest against a withdrawn competitor is won by the
// opponent as fusen-gachi; between two withdrawn competitors it is void.
// Returns true when anything changed.
function applyWithdrawals(fights, withdrawnOf) {
  let changed = false;
  for (const f of fights) {
    if (f.status !== 'pending' || !f.whiteId || !f.blueId) continue;
    const whiteOut = isWithdrawn(withdrawnOf, f, f.whiteId);
    const blueOut = isWithdrawn(withdrawnOf, f, f.blueId);
    if (!whiteOut && !blueOut) continue;
    if (!f.bracketType && bestOfThreeDecided(f.poolId, fights)) {
      f.status = 'skipped';
      f.isBye = true;
    } else if (whiteOut && blueOut) {
      f.isBye = true;
      f.status = f.bracketType ? 'bye' : 'skipped';
      f.score = { ...f.score, winner: null, method: 'bye' };
      f.winnerId = null;
    } else {
      const winner = whiteOut ? 'blue' : 'white';
      f.status = 'ended';
      f.score = { ...f.score, winner, method: 'fusen-gachi' };
      f.winnerId = winner === 'white' ? f.whiteId : f.blueId;
      if (f.bracketType) placeResult(f, fights);
    }
    changed = true;
  }
  return changed;
}

function settleBracket(fights, withdrawnOf = new Map()) {
  const byId = new Map(fights.map(f => [f.id, f]));
  let changed = true;
  while (changed) {
    changed = resolveByes(fights, byId, withdrawnOf) | applyWithdrawals(fights, withdrawnOf) | avoidRematches(fights);
  }
}

export function advanceFight(fight, allFights, allPools) {
  const updatedFights = allFights.map(f => ({ ...f }));
  const updatedPools = allPools.map(p => ({ ...p }));

  if (!fight.score || (!fight.score.winner && fight.score.method !== 'hikiwake')) {
    return { updatedFights, updatedPools };
  }

  if (fight.score.winner) placeResult(fight, updatedFights);
  settleBracket(updatedFights, withdrawnByCategory(updatedPools));
  refreshCategory(fight.categoryId, updatedFights, updatedPools);

  return { updatedFights, updatedPools };
}

// Art. 21.4: withdraw a competitor from a drawn category. The draw is kept; every
// contest they have not fought yet goes to the opponent as fusen-gachi.
export function withdrawCompetitor(competitorId, categoryId, allFights, allPools) {
  const updatedFights = allFights.map(f => ({ ...f }));
  const updatedPools = allPools.map(p => (p.categoryId === categoryId
    ? { ...p, withdrawnIds: [...new Set([...(p.withdrawnIds || []), competitorId])] }
    : { ...p }));
  settleBracket(updatedFights, withdrawnByCategory(updatedPools));
  refreshCategory(categoryId, updatedFights, updatedPools);
  return { updatedFights, updatedPools };
}

// Recomputes what depends on a category's results: the best-of-three skip, pool
// standings and the prize placings. Mutates the arrays (they are fresh copies).
function refreshCategory(categoryId, fights, pools) {
  for (let i = 0; i < pools.length; i++) {
    let pool = pools[i];
    if (pool.categoryId !== categoryId) continue;
    const poolFights = fights.filter(f => f.categoryId === categoryId &&
      (pool.format !== 'roundrobin' || f.poolId === pool.id));
    if (pool.format === 'roundrobin') {
      skipDecidedBestOfThree(pool, fights);
      pool = { ...pool, standings: calculatePoolStandings(pool, poolFights.filter(f => f.status === 'ended')) };
    }
    pools[i] = { ...pool, placings: calculatePlacings(pool, poolFights) };
  }
}

const wonBy = (f, id) => f.status === 'ended' && f.score.winner &&
  (f.score.winner === 'white' ? f.whiteId : f.blueId) === id;

// Art. 24: one first, one second and two shared thirds (elimination), or first,
// second, third and possibly fourth (pool). A prize needs at least one won contest
// (a bye is not a contest). Empty until every contest of the category is decided.
export function calculatePlacings(pool, categoryFights) {
  if (categoryFights.some(f => f.status === 'pending' || f.status === 'active')) return [];
  const hasWin = id => categoryFights.some(f => wonBy(f, id));
  const placing = (competitorId, place, maxPrizePlace) =>
    ({ competitorId, place, prize: place <= maxPrizePlace && hasWin(competitorId) });

  if (pool.format === 'roundrobin') {
    return (pool.standings || []).map((s, i) => placing(s.competitorId, i + 1, 4));
  }

  const decided = f => f.score.winner ? (f.score.winner === 'white' ? f.whiteId : f.blueId) : null;
  const winners = categoryFights.filter(f => f.bracketType === 'winner');
  const losers = categoryFights.filter(f => f.bracketType === 'loser');
  if (!winners.length) return [];
  const final = winners.reduce((a, b) => (b.bracketRound > a.bracketRound ? b : a));
  const result = [];
  const champion = decided(final);
  if (champion) {
    result.push(placing(champion, 1, 3));
    const runnerUp = final.whiteId === champion ? final.blueId : final.whiteId;
    if (runnerUp) result.push(placing(runnerUp, 2, 3));
  }
  if (losers.length) {
    const lastRound = Math.max(...losers.map(f => f.bracketRound));
    for (const bronze of losers.filter(f => f.bracketRound === lastRound)) {
      const third = decided(bronze);
      if (third) result.push(placing(third, 3, 3));
    }
  }
  return result;
}

// Art. 22.2: a pool of two is a best of three; it is decided once someone has two wins.
function bestOfThreeDecided(poolId, fights) {
  const poolFights = fights.filter(f => f.poolId === poolId);
  const pairs = new Set(poolFights.map(f => [f.whiteId, f.blueId].sort().join()));
  if (poolFights.length !== 3 || pairs.size !== 1) return false;
  const wins = {};
  for (const f of poolFights) {
    if (f.status !== 'ended' || !f.score.winner) continue;
    const w = f.score.winner === 'white' ? f.whiteId : f.blueId;
    wins[w] = (wins[w] || 0) + 1;
  }
  return Object.values(wins).some(n => n >= 2);
}

// Art. 22.2: in a pool of two, the third contest is only fought at one win each.
function skipDecidedBestOfThree(pool, fights) {
  if (!bestOfThreeDecided(pool.id, fights)) return;
  for (const f of fights.filter(x => x.poolId === pool.id)) {
    if (f.status === 'pending') {
      f.status = 'skipped';
      f.isBye = true;
    }
  }
}

// Puts the winner and loser of `fight` into the bracket fights it feeds. Mutates `fights`.
function placeResult(fight, fights) {
  const winnerId = fight.score.winner === 'white' ? fight.whiteId : fight.blueId;
  const loserId = fight.score.winner === 'white' ? fight.blueId : fight.whiteId;

  for (const f of fights) {
    if (f.prevFight1Id === fight.id) f.whiteId = winnerId;
    if (f.prevFight2Id === fight.id) f.blueId = winnerId;
    if (f.prevLbFightId === fight.id) f.whiteId = winnerId;
    if (f.loserOf1 === fight.id) f.whiteId = loserId;
    if (f.loserOf2 === fight.id) f.blueId = loserId;
    if (f.loserOf === fight.id) f.blueId = loserId;
  }
}

function emptyStanding(competitorId) {
  return { competitorId, wins: 0, draws: 0, losses: 0, points: 0, winTimeMs: 0 };
}

// Contest time of a fight: regular time used plus any golden score.
function contestTimeMs(fight) {
  const clock = fight.score.clock || {};
  const duration = fight.durationMs;
  if (!duration) return 0; // fights drawn before durationMs was stored
  const regular = Math.max(0, duration - (clock.remainingMs ?? duration));
  return regular + (clock.goldenScore ? (clock.elapsedGs || 0) : 0);
}

// Art. 22.4: wins → hikiwake count (-7/-9) → sum of fight scores (art. 20: the
// winner's deciding score, max 10) → direct comparison between two → shortest total
// time of won contests. A tie left after that needs decision contests (22.4f), which
// the organiser runs by hand.
export function calculatePoolStandings(pool, fights) {
  const standings = {};
  for (const id of pool.competitorIds || []) standings[id] = emptyStanding(id);

  for (const f of fights) {
    if (f.status !== 'ended' || !f.score || f.score.method !== 'hikiwake') continue;
    for (const id of [f.whiteId, f.blueId]) if (standings[id]) standings[id].draws++;
  }

  const ended = fights.filter(f => f.status === 'ended' && f.score && f.score.winner);
  for (const fight of ended) {
    const winnerId = fight.score.winner === 'white' ? fight.whiteId : fight.blueId;
    const loserId = fight.score.winner === 'white' ? fight.blueId : fight.whiteId;
    if (standings[winnerId]) {
      standings[winnerId].wins++;
      standings[winnerId].points += standingsPoints(fight.score.method);
      standings[winnerId].winTimeMs += contestTimeMs(fight);
    }
    if (standings[loserId]) standings[loserId].losses++;
  }

  const sorted = Object.values(standings)
    .sort((a, b) => b.wins - a.wins || b.draws - a.draws || b.points - a.points);
  const level = (a, b) => a.wins === b.wins && a.draws === b.draws && a.points === b.points;

  // Re-order each group level on wins, hikiwake and points.
  const result = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && level(sorted[j], sorted[i])) j++;
    const group = sorted.slice(i, j);
    if (group.length === 2) {
      const [a, b] = group;
      const h2h = ended.find(f =>
        (f.whiteId === a.competitorId && f.blueId === b.competitorId) ||
        (f.whiteId === b.competitorId && f.blueId === a.competitorId));
      const h2hWinner = h2h && (h2h.score.winner === 'white' ? h2h.whiteId : h2h.blueId);
      if (h2hWinner === b.competitorId) group.reverse();
      else if (!h2hWinner) group.sort((x, y) => x.winTimeMs - y.winTimeMs);
    } else if (group.length > 2) {
      group.sort((x, y) => x.winTimeMs - y.winTimeMs);
    }
    result.push(...group);
    i = j;
  }
  return result;
}

export function getWinMethod(fight) {
  if (!fight.score) return null;
  return fight.score.method || null;
}

export function standingsPoints(method) {
  switch (method) {
    case 'ippon':
    case 'waza-ari-awasete-ippon':
    case 'hansoku-make':
    case 'shido-hansoku-make':
    case 'fusen-gachi':
    case 'kiken-gachi':
      return 10;
    case 'hikiwake':
      return 0;
    case 'wazaari':
    case 'waza-ari':
      return 7;
    case 'yuko':
      return 5;
    case 'referee-decision':
      return 1;
    case 'bye':
      return 10;
    default:
      return 1;
  }
}
