// End-to-end checks of the server's fight handling, over the real WebSocket API.
// A saved tournament is written to a temp data dir with fights already in the
// situation under test, then the server is started on top of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
import { generateDraw } from '../src/server/engine.js';

const PIN = '1111';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'judo-handler-test-'));
process.env.JUDO_DATA_DIR = dataDir;

const competitors = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'].map(id => ({ id, name: id, club: '' }));
const categories = [];
const pools = [];
const fights = [];

// Adds a category with its draw and returns its fights.
function addCategory(id, ageCategory, competitorIds, format = 'roundrobin') {
  const category = { id, name: id, ageCategory, competitorIds, format, tatami: 1, fightDurationMs: 120000, status: 'drawn' };
  const drawn = generateDraw(category, competitors.filter(c => competitorIds.includes(c.id)));
  categories.push(category);
  pools.push(...drawn.pools);
  fights.push(...drawn.fights);
  return drawn.fights;
}

function setClock(fight, clock) {
  fight.status = 'active';
  Object.assign(fight.score.clock, clock);
}

// Senior pool: fight A is in golden score with a hold-down yuko waiting for confirmation.
const [gsHold, seniorLevel] = addCategory('sr', 'Senior', ['c1', 'c2', 'c3']);
setClock(gsHold, { goldenScore: true, remainingMs: 0, storedRemainingMs: 0 });
gsHold.score.osaekomi = { active: false, side: 'white', startedAt: null, pendingScore: 'yuko', yukoAwarded: false, wazaAriAwarded: false, ipponAwarded: false };
// Senior pool: fight B is level with regulation time used up.
setClock(seniorLevel, { remainingMs: 0, storedRemainingMs: 0 });

// -9 pool: level at time.
const [u9Level] = addCategory('u9', 'U9', ['c4', 'c5']);
setClock(u9Level, { remainingMs: 0, storedRemainingMs: 0 });

// -13 pool: one minute of golden score already played.
const [u13Gs] = addCategory('u13', 'U13', ['c6', 'c7']);
setClock(u13Gs, { goldenScore: true, remainingMs: 0, storedRemainingMs: 0, elapsedGs: 60000, storedElapsedGs: 60000 });

// Pool for the withdrawal test.
addCategory('wd', 'Senior', ['c6', 'c7', 'c8']);

fs.writeFileSync(path.join(dataDir, 't1.json'), JSON.stringify({
  tournament: { id: 't1', name: 'Handler Cup', date: '2026-12-01', status: 'running', tatamiCount: 1, fightDurationMs: 120000, adminPin: PIN },
  competitors, categories, pools, fights, activeFightByTatami: {}
}));
fs.writeFileSync(path.join(dataDir, 'active.json'), JSON.stringify({ id: 't1' }));

let server;
let wsUrl;
const origLog = console.log;

before(async () => {
  console.log = () => {};
  const { startServer } = await import('../server.js');
  server = await startServer(0);
  console.log = origLog;
  wsUrl = `ws://127.0.0.1:${server.address().port}/ws`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// Opens an admin connection; resolves with helpers to send and await messages.
async function connect() {
  const ws = new WebSocket(wsUrl);
  const messages = [];
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({ type: 'register', role: 'admin' }));
  const send = msg => ws.send(JSON.stringify({ pin: PIN, ...msg }));
  const waitFor = async (pred, ms = 3000) => {
    const start = Date.now();
    for (;;) {
      const hit = messages.find(pred);
      if (hit) return hit;
      if (Date.now() - start > ms) throw new Error(`timed out; got ${messages.map(m => m.type).join(', ')}`);
      await new Promise(r => setTimeout(r, 20));
    }
  };
  return { ws, send, waitFor };
}

test('osaekomi confirmed in golden score ends the contest with yuko and updates the standings', async () => {
  const c = await connect();
  c.send({ type: 'osaekomi:confirm', fightId: gsHold.id });
  const ended = await c.waitFor(m => m.type === 'fight:ended' && m.fightId === gsHold.id);
  assert.equal(ended.winner, 'white');
  assert.equal(ended.method, 'yuko');
  const bracket = await c.waitFor(m => m.type === 'bracket:updated' && m.categoryId === 'sr');
  const standing = bracket.pools.find(p => p.categoryId === 'sr').standings.find(s => s.competitorId === gsHold.whiteId);
  assert.equal(standing.points, 5);
  c.ws.close();
});

test('golden-score yuko from the score button ends the contest', async () => {
  // seniorLevel goes to golden score first (time is up, score level).
  const c = await connect();
  c.send({ type: 'clock:start', fightId: seniorLevel.id });
  await c.waitFor(m => m.type === 'fight:golden_score' && m.fightId === seniorLevel.id);
  c.send({ type: 'clock:stop', fightId: seniorLevel.id });
  c.send({ type: 'score:yuko', fightId: seniorLevel.id, side: 'blue' });
  const ended = await c.waitFor(m => m.type === 'fight:ended' && m.fightId === seniorLevel.id);
  assert.equal(ended.winner, 'blue');
  assert.equal(ended.method, 'yuko');
  c.ws.close();
});

test('-9 pool contest level at time ends in hikiwake', async () => {
  const c = await connect();
  c.send({ type: 'clock:start', fightId: u9Level.id });
  const ended = await c.waitFor(m => m.type === 'fight:ended' && m.fightId === u9Level.id);
  assert.equal(ended.winner, null);
  assert.equal(ended.method, 'hikiwake');
  const bracket = await c.waitFor(m => m.type === 'bracket:updated' && m.categoryId === 'u9');
  const standings = bracket.pools.find(p => p.categoryId === 'u9').standings;
  assert.deepEqual(standings.map(s => s.draws), [1, 1]);
  c.ws.close();
});

test('-13 golden score stops after one minute and asks for hantei', async () => {
  const c = await connect();
  c.send({ type: 'clock:start', fightId: u13Gs.id });
  await c.waitFor(m => m.type === 'fight:hantei_required' && m.fightId === u13Gs.id);
  c.send({ type: 'fight:referee_decision', fightId: u13Gs.id, side: 'white' });
  const ended = await c.waitFor(m => m.type === 'fight:ended' && m.fightId === u13Gs.id);
  assert.equal(ended.method, 'referee-decision');
  c.ws.close();
});

test('admin:withdraw_competitor decides their remaining contests as fusen-gachi', async () => {
  const c = await connect();
  c.send({ type: 'admin:withdraw_competitor', categoryId: 'wd', competitorId: 'c8' });
  const bracket = await c.waitFor(m => m.type === 'bracket:updated' && m.categoryId === 'wd');
  const vsC8 = bracket.fights.filter(f => f.categoryId === 'wd' && (f.whiteId === 'c8' || f.blueId === 'c8'));
  assert.equal(vsC8.length, 2);
  assert.ok(vsC8.every(f => f.status === 'ended' && f.score.method === 'fusen-gachi'));
  c.ws.close();
});

test('admin:withdraw_competitor needs the admin PIN', async () => {
  const c = await connect();
  c.ws.send(JSON.stringify({ type: 'admin:withdraw_competitor', categoryId: 'wd', competitorId: 'c7', pin: '0000' }));
  const err = await c.waitFor(m => m.type === 'error');
  assert.equal(err.message, 'wrongPin');
  c.ws.close();
});
