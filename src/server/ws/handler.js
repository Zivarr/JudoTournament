import { v4 as uuidv4 } from 'uuid';
import { getState, setState, save, startClock, stopClock, startOsaekomi, stopOsaekomi } from '../state.js';
import * as engine from '../engine.js';
import { toWire } from '../redact.js';
import { register, unregister, updateConnection, broadcastAll, broadcastToTatami, broadcast } from './broadcast.js';

function safeSend(ws, obj) {
  try {
    if (ws.readyState === 1) {
      ws.send(toWire(obj));
    }
  } catch (e) { /* ignore */ }
}

function validatePin(pin) {
  const state = getState();
  if (!state.tournament) return false;
  return state.tournament.adminPin === String(pin);
}

// Updates arrive as raw WS messages, so only known fields may be copied onto a
// record. Spreading the message wholesale used to persist `type` and `pin`,
// leaking the admin PIN to every client through state broadcasts.
const COMPETITOR_FIELDS = ['name', 'club', 'gender', 'weightKg', 'birthYear', 'actualWeightKg'];
const CATEGORY_FIELDS = ['name', 'gender', 'ageCategory', 'maxWeight', 'competitorIds',
                         'tatami', 'tatami2', 'format', 'status', 'fightDurationMs'];

function pickFields(source, allowed) {
  const out = {};
  for (const key of allowed) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

// Shared end-of-fight bookkeeping: propagate the winner into the bracket and
// recompute pool standings. Every path that sets `status = 'ended'` must call this,
// otherwise the result never leaves the fight it happened on.
function finishFight(fight) {
  const state = getState();
  const { updatedFights, updatedPools } = engine.advanceFight(fight, state.fights, state.pools);
  setState({ fights: updatedFights, pools: updatedPools });
  broadcastAll('bracket:updated', { categoryId: fight.categoryId, pools: updatedPools, fights: updatedFights });
}

// Applies a score event through the engine (which knows golden score, hikiwake etc.)
// and, when that ends the contest, stops the clock and hold, tells the mat and moves
// the result on. Returns the updated fight.
function applyEvent(fightId, event) {
  const state = getState();
  const idx = state.fights.findIndex(f => f.id === fightId);
  if (idx === -1) return null;
  const before = state.fights[idx];
  const wasEnded = before.status === 'ended';
  const after = engine.applyScore(before, event);
  if (after.status === 'ended' && !wasEnded) {
    // Snapshot the clock on the live object first, so the used time is stored.
    after.score.clock.running = before.score.clock.running;
    state.fights[idx] = after;
    stopClock(fightId);
    stopOsaekomi(fightId);
  } else {
    state.fights[idx] = after;
  }
  const fight = state.fights[idx];
  broadcastToTatami(fight.tatami, 'fight:score', { fightId, score: fight.score });
  if (fight.status === 'ended' && !wasEnded) {
    broadcastToTatami(fight.tatami, 'fight:ended', {
      fightId,
      winner: fight.score.winner,
      winnerId: fight.score.winner ? (fight.score.winner === 'white' ? fight.whiteId : fight.blueId) : null,
      method: fight.score.method,
      score: fight.score
    });
    finishFight(fight);
  }
  return fight;
}

// Called by the clock when regulation time hits zero (JBN 4.01 §13.3, 4.02): a score
// difference decides the contest, a level -7/-9 pool contest is hikiwake, anything
// else goes to golden score. Returns true when the fight was ended.
function endFightOnTime(fightId) {
  const fight = getState().fights.find(f => f.id === fightId);
  if (!fight) return false;
  if (fight.status === 'ended') return true;

  const outcome = engine.timeUpOutcome(fight);
  if (outcome.result === 'golden-score') return false;
  applyEvent(fightId, outcome.result === 'win'
    ? { type: 'time-decision', side: outcome.side, method: outcome.method }
    : { type: 'hikiwake' });
  save();
  return true;
}

// Called by the clock when a limited golden score (-11/-13) runs out: the clock has
// stopped and the referee decides (hantei) via fight:referee_decision.
function requireHantei(fightId) {
  const fight = getState().fights.find(f => f.id === fightId);
  if (!fight) return;
  fight.score.clock.hanteiRequired = true;
  broadcastToTatami(fight.tatami, 'fight:hantei_required', { fightId, clock: fight.score.clock });
  save();
}

function makeClockBroadcaster(tatami) {
  return function(event, data) {
    broadcastToTatami(tatami, event, data);
  };
}

export function handleConnection(ws, req) {
  register(ws, 'viewer', null);

  // Send full state on connect
  const state = getState();
  safeSend(ws, { type: 'state:full', state });

  ws.on('message', (rawMsg) => {
    let msg;
    try {
      msg = JSON.parse(rawMsg.toString());
    } catch (e) {
      safeSend(ws, { type: 'error', message: 'Invalid JSON' });
      return;
    }

    const { type, pin } = msg;
    const state = getState();

    switch (type) {
      case 'register': {
        const { role, tatami } = msg;
        updateConnection(ws, role, tatami !== undefined ? tatami : null);
        safeSend(ws, { type: 'registered', role, tatami });
        break;
      }

      case 'clock:start': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight) { safeSend(ws, { type: 'error', message: 'Fight not found' }); return; }
        if (fight.status === 'ended') return;
        fight.status = 'active';
        if (engine.goldenScoreLimitReached(fight)) { requireHantei(fightId); return; }
        startClock(fightId, (event, data) => {
          broadcastToTatami(fight.tatami, event, data);
        }, endFightOnTime, requireHantei);
        broadcastToTatami(fight.tatami, 'clock:started', { fightId, clock: fight.score.clock });
        save();
        break;
      }

      case 'clock:stop': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight) return;
        stopClock(fightId);
        broadcastToTatami(fight.tatami, 'clock:stopped', { fightId, clock: fight.score.clock });
        save();
        break;
      }

      case 'score:ippon':
      case 'score:wazaari':
      case 'score:yuko':
      case 'score:shido':
      case 'score:hansoku': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId, side } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight || fight.status === 'ended') return;
        applyEvent(fightId, { type: type.split(':')[1], side });
        save();
        break;
      }

      case 'score:undo': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fightIdx = state.fights.findIndex(f => f.id === fightId);
        if (fightIdx === -1) return;
        const fight = state.fights[fightIdx];
        if (!fight.scoreHistory || fight.scoreHistory.length === 0) return;

        const newHistory = fight.scoreHistory.slice(0, -1);
        const replayedFight = engine.replayScore(fight, newHistory);
        state.fights[fightIdx] = replayedFight;

        broadcastToTatami(replayedFight.tatami, 'fight:score', { fightId, score: replayedFight.score });
        save();
        break;
      }

      case 'osaekomi:start': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId, side } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight || fight.status === 'ended') return;
        startOsaekomi(fightId, side);
        broadcastToTatami(fight.tatami, 'fight:osaekomi', { fightId, osaekomi: fight.score.osaekomi });
        save();
        break;
      }

      case 'osaekomi:break': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight) return;
        stopOsaekomi(fightId);
        broadcastToTatami(fight.tatami, 'fight:osaekomi', { fightId, osaekomi: fight.score.osaekomi });
        save();
        break;
      }

      case 'osaekomi:confirm': {
        // Commits the pendingScore staged by the clock tick into the official fight score.
        // The operator confirms (or cancels) after the hold is broken, so scores are never
        // applied automatically — a human always verifies the osaekomi was valid.
        // The score goes through the engine like any other, so golden score (a hold
        // there ends at yuko) and bracket advancement work the same way.
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight || fight.status === 'ended') return;
        const osa = fight.score.osaekomi;
        if (!osa || !osa.pendingScore) return;

        const { side } = osa;
        const pending = osa.pendingScore;
        osa.pendingScore = null;
        if (pending === 'yuko') {
          osa.yukoAwarded = true;
          applyEvent(fightId, { type: 'yuko', side, source: 'osaekomi' });
        } else if (pending === 'wazaAri') {
          // Waza-ari supersedes the earlier yuko from the same hold — retract it first.
          // The retraction is recorded too, so replaying the history reproduces it.
          if (osa.yukoAwarded) {
            osa.yukoAwarded = false;
            applyEvent(fightId, { type: 'retract-yuko', side, source: 'osaekomi' });
          }
          osa.wazaAriAwarded = true;
          applyEvent(fightId, { type: 'wazaari', side, source: 'osaekomi' });
        } else if (pending === 'ippon') {
          osa.ipponAwarded = true;
          applyEvent(fightId, { type: 'ippon', side, source: 'osaekomi' });
        }

        const updated = getState().fights.find(f => f.id === fightId);
        if (updated.status !== 'ended') {
          broadcastToTatami(updated.tatami, 'fight:osaekomi', { fightId, osaekomi: updated.score.osaekomi });
        }

        save();
        break;
      }

      case 'fight:next': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { tatami } = msg;
        const tatamiNum = Number(tatami);

        // Find next pending fight for this tatami
        // tatami may be stored as a number or string depending on how the fight was created;
        // check both types to avoid missing fights after a category reassignment.
        const nextFight = state.fights.find(f =>
          (f.tatami === tatamiNum || f.tatami === String(tatamiNum)) &&
          f.status === 'pending' &&
          f.whiteId && f.blueId
        );

        if (!nextFight) {
          safeSend(ws, { type: 'info', message: 'No next fight available' });
          return;
        }

        state.activeFightByTatami[String(tatamiNum)] = nextFight.id;
        nextFight.status = 'active';

        const currentState = getState();
        const white = currentState.competitors.find(c => c.id === nextFight.whiteId);
        const blue = currentState.competitors.find(c => c.id === nextFight.blueId);
        const category = currentState.categories.find(c => c.id === nextFight.categoryId);

        broadcastToTatami(tatamiNum, 'fight:started', {
          fightId: nextFight.id,
          fight: nextFight,
          white: white || null,
          blue: blue || null,
          category: category || null
        });
        save();
        break;
      }

      case 'fight:start': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight) return;
        const tatamiNum = Number(fight.tatami);
        state.activeFightByTatami[String(tatamiNum)] = fight.id;
        fight.status = 'active';

        const currentState = getState();
        const white = currentState.competitors.find(c => c.id === fight.whiteId);
        const blue = currentState.competitors.find(c => c.id === fight.blueId);
        const category = currentState.categories.find(c => c.id === fight.categoryId);

        broadcastToTatami(tatamiNum, 'fight:started', {
          fightId: fight.id,
          fight,
          white: white || null,
          blue: blue || null,
          category: category || null
        });
        save();
        break;
      }

      case 'fight:referee_decision': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { fightId, side } = msg;
        const fight = state.fights.find(f => f.id === fightId);
        if (!fight || fight.status === 'ended') return;
        // Recorded in the history, so score:undo can replay past it.
        applyEvent(fightId, { type: 'referee-decision', side });
        save();
        break;
      }

      case 'admin:withdraw_competitor': {
        // JBN 4.03 art. 21.4: the draw stays; every contest the competitor has not
        // fought yet is won by the opponent as fusen-gachi.
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { categoryId, competitorId } = msg;
        const category = state.categories.find(c => c.id === categoryId);
        if (!category || !(category.competitorIds || []).includes(competitorId)) {
          safeSend(ws, { type: 'error', message: 'Competitor not in category' });
          return;
        }
        const { updatedFights, updatedPools } =
          engine.withdrawCompetitor(competitorId, categoryId, state.fights, state.pools);
        setState({ fights: updatedFights, pools: updatedPools });
        broadcastAll('bracket:updated', { categoryId, pools: updatedPools, fights: updatedFights });
        save();
        break;
      }

      case 'admin:create_tournament': {
        // Creating a tournament replaces the active one, so it needs the current
        // admin PIN. Only the very first run, with nothing loaded, is open.
        if (state.tournament && !validatePin(pin)) {
          safeSend(ws, { type: 'error', message: 'wrongPin' });
          return;
        }
        const { name, date, tatamiCount, fightDurationMs, adminPin } = msg;
        const tournament = {
          id: uuidv4(),
          name: name || 'Judo Tournament',
          date: date || new Date().toISOString().split('T')[0],
          status: 'setup',
          tatamiCount: Number(tatamiCount) || 2,
          fightDurationMs: Number(fightDurationMs) || 240000,
          adminPin: String(adminPin || '1234')
        };
        setState({
          tournament,
          activeFightByTatami: {}
        });
        broadcastAll('tournament:updated', { tournament });
        save();
        break;
      }

      case 'admin:add_competitor': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const competitor = {
          id: uuidv4(),
          name: msg.name || '',
          club: msg.club || '',
          gender: msg.gender || 'M',
          weightKg: Number(msg.weightKg) || 0,
          birthYear: Number(msg.birthYear) || 0,
          actualWeightKg: null
        };
        state.competitors.push(competitor);
        broadcastAll('competitor:added', { competitor });
        save();
        break;
      }

      case 'admin:update_competitor': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const idx = state.competitors.findIndex(c => c.id === msg.id);
        if (idx === -1) return;
        state.competitors[idx] = { ...state.competitors[idx], ...pickFields(msg, COMPETITOR_FIELDS) };
        broadcastAll('competitor:updated', { competitor: state.competitors[idx] });
        save();
        break;
      }

      case 'admin:weigh_competitor': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const idx = state.competitors.findIndex(c => c.id === msg.id);
        if (idx === -1) return;
        const actualKg = msg.actualWeightKg != null ? Number(msg.actualWeightKg) : null;
        state.competitors[idx] = { ...state.competitors[idx], actualWeightKg: actualKg };
        broadcastAll('competitor:updated', { competitor: state.competitors[idx] });
        save();
        break;
      }

      case 'admin:delete_competitor': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const idx = state.competitors.findIndex(c => c.id === msg.id);
        if (idx !== -1) {
          state.competitors.splice(idx, 1);
          broadcastAll('competitor:deleted', { id: msg.id });
          save();
        }
        break;
      }

      case 'admin:add_category': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const defaultDuration = state.tournament ? state.tournament.fightDurationMs : 240000;
        const category = {
          id: uuidv4(),
          name: msg.name || '',
          gender: msg.gender || 'M',
          ageCategory: msg.ageCategory || null,
          maxWeight: Number(msg.maxWeight) || 0,
          competitorIds: msg.competitorIds || [],
          tatami: Number(msg.tatami) || 1,
          tatami2: msg.tatami2 ? Number(msg.tatami2) : null,
          format: msg.format || 'roundrobin',
          status: 'pending',
          fightDurationMs: msg.fightDurationMs ? Number(msg.fightDurationMs) : defaultDuration
        };
        state.categories.push(category);
        broadcastAll('category:added', { category });
        save();
        break;
      }

      case 'admin:update_category': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const idx = state.categories.findIndex(c => c.id === msg.id);
        if (idx === -1) return;
        state.categories[idx] = { ...state.categories[idx], ...pickFields(msg, CATEGORY_FIELDS) };
        broadcastAll('category:updated', { category: state.categories[idx] });
        save();
        break;
      }

      case 'admin:generate_draw': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { categoryId } = msg;
        const category = state.categories.find(c => c.id === categoryId);
        if (!category) { safeSend(ws, { type: 'error', message: 'Category not found' }); return; }

        const competitors = state.competitors.filter(c => category.competitorIds.includes(c.id));
        if (competitors.length < 2) {
          safeSend(ws, { type: 'error', message: 'Need at least 2 competitors' });
          return;
        }

        // Remove old pools and fights for this category
        const filteredPools = state.pools.filter(p => p.categoryId !== categoryId);
        const filteredFights = state.fights.filter(f => f.categoryId !== categoryId);

        const { pools: newPools, fights: newFights } = engine.generateDraw(category, competitors);
        setState({
          pools: [...filteredPools, ...newPools],
          fights: [...filteredFights, ...newFights]
        });

        category.status = 'drawn';
        broadcastAll('bracket:updated', { categoryId, pools: getState().pools, fights: getState().fights });
        save();
        break;
      }

      case 'admin:assign_tatami': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const { categoryId, tatami, tatami2 } = msg;
        const cat = state.categories.find(c => c.id === categoryId);
        if (cat) {
          const fromTatami = cat.tatami;
          cat.tatami  = Number(tatami);
          cat.tatami2 = tatami2 ? Number(tatami2) : null;
          // Re-distribute fight tatamis: alternate between tatami and tatami2
          let fightCount = 0;
          const catFights = state.fights.filter(f => f.categoryId === categoryId && !f.isBye);
          if (cat.tatami2) {
            catFights.forEach((f, i) => { f.tatami = i % 2 === 0 ? cat.tatami : cat.tatami2; fightCount++; });
          } else {
            catFights.forEach(f => { f.tatami = cat.tatami; fightCount++; });
          }
          broadcastAll('category:updated', { category: cat });
          broadcastAll('category:reassigned', {
            fromTatami, toTatami: cat.tatami, category: { name: cat.name }, fightCount
          });
          broadcastAll('bracket:updated', { pools: state.pools, fights: state.fights });
          save();
        }
        break;
      }

      case 'admin:reassign_fight': {
        if (!validatePin(pin)) { safeSend(ws, { type: 'error', message: 'wrongPin' }); return; }
        const fight = state.fights.find(f => f.id === msg.fightId);
        if (fight && fight.status === 'pending') {
          const fromTatami = fight.tatami;
          fight.tatami = Number(msg.tatami);
          const white = state.competitors.find(c => c.id === fight.whiteId);
          const blue  = state.competitors.find(c => c.id === fight.blueId);
          const cat   = state.categories.find(c => c.id === fight.categoryId);
          broadcastAll('fight:reassigned', {
            fightId: fight.id,
            fromTatami,
            toTatami: fight.tatami,
            category: cat   ? { name: cat.name }   : null,
            white:    white ? { name: white.name }  : null,
            blue:     blue  ? { name: blue.name }   : null
          });
          broadcastAll('bracket:updated', { pools: state.pools, fights: state.fights });
          save();
        }
        break;
      }

      default:
        safeSend(ws, { type: 'error', message: `Unknown message type: ${type}` });
    }
  });

  ws.on('close', () => {
    unregister(ws);
  });

  ws.on('error', (err) => {
    console.error('WS error:', err.message);
    unregister(ws);
  });
}
