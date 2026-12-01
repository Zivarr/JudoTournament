import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';

const PIN = '97531';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'judo-pin-test-'));
process.env.JUDO_DATA_DIR = dataDir;

let server;
let base;

// The server prints its URLs on start; keep test output clean.
const origLog = console.log;

before(async () => {
  console.log = () => {};
  const { startServer } = await import('../server.js');
  server = await startServer(0);
  console.log = origLog;
  base = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${base}/api/tournament`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Cup', adminPin: PIN })
  });
  assert.equal(res.status, 200);
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function openSocket() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  const messages = [];
  ws.on('message', raw => messages.push(raw.toString()));
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { ws, messages, opened };
}

async function waitFor(predicate, ms = 2000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise(r => setTimeout(r, 20));
  }
}

test('GET /api/tournament does not return the admin PIN', async () => {
  const body = await (await fetch(`${base}/api/tournament`)).text();
  assert.ok(body.includes('Test Cup'), 'sanity: response holds the tournament');
  assert.ok(!body.includes(PIN), 'admin PIN leaked in /api/tournament');
});

test('the state sent to a new WebSocket viewer does not contain the admin PIN', async () => {
  const { ws, messages, opened } = openSocket();
  await opened;
  await waitFor(() => messages.length > 0);
  ws.close();
  assert.ok(messages[0].includes('state:full'));
  assert.ok(!messages[0].includes(PIN), 'admin PIN leaked in state:full');
});

test('broadcasts after creating a tournament over WebSocket do not contain the new PIN', async () => {
  const NEW_PIN = '24680';
  const viewer = openSocket();
  const admin = openSocket();
  await Promise.all([viewer.opened, admin.opened]);
  admin.ws.send(JSON.stringify({ type: 'admin:create_tournament', name: 'Second Cup', adminPin: NEW_PIN, pin: PIN }));
  await waitFor(() => viewer.messages.some(m => m.includes('Second Cup')));
  viewer.ws.close();
  admin.ws.close();
  assert.ok(!viewer.messages.join('\n').includes(NEW_PIN), 'new admin PIN leaked to viewers');
});

test('POST /api/login accepts the right PIN and rejects a wrong one', async () => {
  // The previous test switched the active tournament to the new PIN.
  const login = pin => fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin })
  });
  assert.equal((await login('24680')).status, 200);
  assert.equal((await login('00000')).status, 403);
});
