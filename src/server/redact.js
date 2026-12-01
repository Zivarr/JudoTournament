// The admin PIN lives on state.tournament so the server can check it, but it must
// never reach a client: every viewer, scoreboard and phone on the venue network
// gets the state. All outgoing JSON (WebSocket sends and Express res.json) goes
// through this replacer, so no individual broadcast can forget to strip it.
const SECRET_KEYS = new Set(['adminPin']);

export function redactSecrets(key, value) {
  return SECRET_KEYS.has(key) ? undefined : value;
}

export function toWire(obj) {
  return JSON.stringify(obj, redactSecrets);
}
