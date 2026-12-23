import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { initialize, Store, writeJson } from '../src/control.mjs';
import { laneBriefs, lanesStatus, readLaneEvents } from '../src/lane-status.mjs';
import { createBridge } from '../extension/bridge.ts';

// A lane restored with `pots lane restore`: OMP goes on with the turn the last process left open. The bridge did not start that turn, so it cannot match it
// to a plan and holds queued tasks. Fake OMP only; nothing outside the temporary folder is touched.
const sessionId = '00000000-0000-4000-8000-000000000031';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (check, what, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(10)) { const value = await check(); if (value) return value; }
  assert.fail('timed out waiting for ' + what);
};
async function lane(t, { restored, quietMs = 200, prepare, hooks } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pots-restore-hold-'));
  const cwd = path.join(base, 'work'); await fs.mkdir(cwd);
  const root = path.join(base, 'state'); await initialize(root);
  const sessionFile = path.join(base, 'session.jsonl');
  await fs.writeFile(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n');
  const configFile = path.join(base, 'config.json'), settings = { sessionId, cwd, root };
  await writeJson(configFile, settings);
  const savedConfig = process.env.OMP_BRIDGE_CONFIG, savedRestored = process.env.OMP_BRIDGE_RESTORED;
  process.env.OMP_BRIDGE_CONFIG = configFile;
  if (restored) process.env.OMP_BRIDGE_RESTORED = '1'; else delete process.env.OMP_BRIDGE_RESTORED;
  const store = new Store(settings);
  await prepare?.(store);
  const handlers = new Map(), commands = new Map(), notes = [], sent = []; let timer, idle = true, pending = false;
  const pi = { on: (name, fn) => handlers.set(name, fn), registerCommand: (name, spec) => commands.set(name, spec),
    sendUserMessage: async text => { sent.push(text); await fs.appendFile(sessionFile, JSON.stringify({ type: 'message', message: { role: 'user', content: text } }) + '\n'); } };
  const ctx = { agent: { kind: 'main' }, cwd, ui: { notify: text => notes.push(text) }, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
    isIdle: () => idle, hasPendingMessages: () => pending, setInterval: fn => (timer = fn, 1), clearTimer: () => { timer = undefined; } };
  createBridge(async () => 'omp/18.13.1', { restoredQuietMs: quietMs, ...hooks })(pi);
  await handlers.get('session_start')({}, ctx);
  t.after(async () => {
    try { await handlers.get('session_shutdown')?.(); } finally {
      for (const [name, value] of [['OMP_BRIDGE_CONFIG', savedConfig], ['OMP_BRIDGE_RESTORED', savedRestored]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
      await fs.rm(base, { recursive: true, force: true });
    }
  });
  return { store, handlers, sent, notes, status: () => commands.get('bridge').handler('status', ctx), setPending: value => { pending = value; }, root, sessionFile, tick: () => timer?.(), setIdle: value => { idle = value; },
    rows: async () => (await readLaneEvents(root, sessionId)).filter(row => row.event === 'idle' || row.event === 'busy').map(row => row.event) };
}
const plan = () => ({ version: 1, id: crypto.randomUUID(), sessionId, expiresAt: Date.now() + 60000, steps: [{ prompt: 'Disposable restored-lane fixture task.', continueAfterEnd: false }] });

// OMP's own continuation turn after a restore: a turn starts that no plan started, runs, and (here) ends or is simply seen idle again.
const continuedTurn = async (h, ending) => {
  h.setIdle(false); h.handlers.get('agent_start')({}); h.tick();
  await until(async () => (await h.rows()).at(-1) === 'busy', 'the lane to show busy');
  if (ending === 'ended') {
    const message = { role: 'assistant', timestamp: 1700001000000, provider: 'synthetic', model: 'fixture', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] };
    // No message_end was seen for it, so the END cannot be validated and the hold stays (the real case: the history holds the old plan's own user message).
    h.handlers.get('agent_end')({ messages: [{ role: 'user', content: 'old task text' }, message], willContinue: false });
  }
  h.setIdle(true);
};

for (const ending of ['open', 'ended']) {
  test(`a restored lane shows idle and starts a queued task once OMP has been quiet after its continued turn (${ending} run)`, async t => {
    const h = await lane(t, { restored: true });
    await continuedTurn(h, ending);
    const queued = plan(); await h.store.enqueue(queued);
    h.tick(); await wait(50); h.tick();
    assert.equal(h.sent.length, 0, 'the hold stays while OMP has only just gone idle');
    assert.equal((await h.rows()).at(-1), 'busy');
    await wait(250);
    await until(async () => { h.tick(); return h.sent.length === 1; }, 'the queued task to start');
    await until(async () => (await h.rows()).at(-1) !== 'idle' || (await h.store.receipt(queued.id))?.state === 'submitted', 'the queued task to be taken');
    assert.ok((await h.rows()).includes('idle'), 'the lane wrote an idle row once the hold was let go');
  });
}

test('a restored lane that OMP keeps busy is never let go: the quiet time starts over each time a turn runs', async t => {
  const h = await lane(t, { restored: true, quietMs: 300 });
  await continuedTurn(h, 'open');
  await wait(150); h.tick();
  h.setIdle(false); h.tick(); await wait(50); h.setIdle(true); h.tick();
  await wait(200); h.tick();
  assert.equal((await h.rows()).at(-1), 'busy', 'less than the quiet time has passed since OMP last went idle');
  const queued = plan(); await h.store.enqueue(queued); h.tick();
  assert.equal(h.sent.length, 0);
});

// The real stuck case: a turn that ends on the Claude usage limit matches no plan, so the bridge holds queued tasks; once OMP is idle again nothing but the quiet time may free them.
const usageLimitTurn = async h => {
  h.setIdle(false); h.handlers.get('agent_start')({}); h.tick();
  await until(async () => (await h.rows()).at(-1) === 'busy', 'the lane to show busy');
  const message = { role: 'assistant', timestamp: 1700001000000, provider: 'synthetic', model: 'fixture', stopReason: 'error', errorMessage: 'usage limit reached', content: [] };
  h.handlers.get('agent_end')({ messages: [{ role: 'user', content: 'old task text' }, message], willContinue: false });
  h.setIdle(true);
};
test('a lane that was not restored and whose turn ended on a usage limit frees its queued tasks by itself once OMP has been idle, says so, and replays nothing', async t => {
  const old = plan(), saved = { version: 1, id: old.id, sessionId, state: 'submitted', nextStep: 0, updatedAt: Date.now(), outcomes: [], taskSuccess: 'unverified', automaticReplay: false };
  const h = await lane(t, { restored: false, quietMs: 800, prepare: async store => { await store.enqueue(old); await store.save(saved); } });
  await usageLimitTurn(h);
  const queued = plan(); queued.steps[0].prompt = 'Disposable fresh queued task.'; await h.store.enqueue(queued);
  h.tick(); await wait(50); h.tick();
  assert.equal(h.sent.length, 0, 'held while OMP has only just gone idle');
  await h.status(); assert.match(h.notes.at(-1), /on hold after an OMP turn.*start by themselves once OMP has been idle/);
  assert.doesNotMatch(h.notes.at(-1), /freed them by itself/);
  await wait(850);
  await until(async () => { h.tick(); return h.sent.length === 1; }, 'the queued task to start', 12000); // a plan that did not complete settles for 5 s first
  assert.match(h.sent[0], /Disposable fresh queued task\./, 'only the new task is sent');
  assert.equal((await h.store.receipt(old.id)).state, 'failed', 'the task that did not complete stays failed');
  await wait(300); h.tick();
  assert.equal(h.sent.length, 1, 'nothing is sent again');
  await h.status(); assert.match(h.notes.at(-1), /the bridge freed them by itself at .* after OMP stayed idle/);
  const rows = [{ name: 'alpha', loaded: { store: h.store, lockFile: path.join(h.root, `supervisor-${sessionId}.lock`), launch: { sessionFile: h.sessionFile }, settings: { root: h.root } } }];
  const [brief] = await laneBriefs(rows, ['alpha']);
  assert.match(brief.released ?? '', /^queued tasks were held after a turn the bridge could not match; it freed them itself at /,
    JSON.stringify({ brief, events: await readLaneEvents(h.root, sessionId) }));
});

test('a hold is not let go while OMP runs a turn or has pending messages, however long the lane waits; the quiet time starts over', async t => {
  const h = await lane(t, { restored: false, quietMs: 300 });
  await usageLimitTurn(h);
  const queued = plan(); await h.store.enqueue(queued);
  h.setPending(true); h.tick(); await wait(400); h.tick();
  assert.equal(h.sent.length, 0, 'pending messages keep the hold');
  h.setPending(false); h.setIdle(false); h.tick(); await wait(400); h.tick();
  assert.equal(h.sent.length, 0, 'a running turn keeps the hold');
  h.setIdle(true); h.tick(); await wait(150); h.tick();
  assert.equal(h.sent.length, 0, 'the quiet time counts from when OMP last went idle');
  assert.equal((await h.rows()).at(-1), 'busy');
  await wait(250);
  await until(async () => { h.tick(); return h.sent.length === 1; }, 'the queued task to start after the quiet time');
});

test('a plan that was running when the restored bridge opened is failed (restart) and says it was resumed; without a restore it carries no such note', async t => {
  for (const restored of [true, false]) {
    const queued = plan(), saved = { version: 1, id: queued.id, sessionId, state: 'submitted', nextStep: 0, updatedAt: Date.now(), outcomes: [], taskSuccess: 'unverified', automaticReplay: false };
    const h = await lane(t, { restored, prepare: async store => { await store.enqueue(queued); await store.save(saved); } });
    const receipt = await h.store.receipt(queued.id);
    assert.deepEqual([receipt.state, receipt.reason, receipt.resumed, receipt.automaticReplay], ['failed', 'restart', restored ? true : undefined, false]);
    assert.equal(h.sent.length, 0, 'a plan that did not complete is never replayed');
    await h.handlers.get('session_shutdown')?.();
  }
});

// What `pots lane state` reads for a lane restored with no task running: the real bridge opens (so the lock it writes is the real one) and the lane's own files are read back.
// One test per case, so that each lane()'s environment restore runs on its own (two lanes in one test would leave the first one's value behind).
for (const restored of [true, false]) {
  test(restored ? 'a lane restored with no task running says restored at <time>, the time its bridge opened' : 'a lane that was not restored says nothing about a restore', async t => {
    const before = Date.now(), h = await lane(t, { restored });
    const rows = [{ name: 'alpha', loaded: { store: h.store, lockFile: path.join(h.root, `supervisor-${sessionId}.lock`), launch: { sessionFile: h.sessionFile }, settings: { root: h.root } } }];
    const [brief] = await laneBriefs(rows, ['alpha']), [status] = (await lanesStatus(rows)).lanes;
    assert.equal(brief.state, 'idle', 'the lane reads normally, so a missing note is not an unreadable lane');
    if (restored) {
      assert.match(brief.restored, /^restored at (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d{2} [ap]m$/);
      assert.ok(status.restoredAt >= before && status.restoredAt <= Date.now(), 'the time is when the restored OMP opened its bridge');
    } else assert.deepEqual([brief.restored, status.restoredAt], [undefined, undefined]);
  });
}
test('a hold is not let go while a bridge task is still in flight, even after OMP is idle for longer than the quiet time; it is let go after the task has ended, and nothing is sent', async t => {
  let open; const gate = new Promise(resolve => { open = resolve; }); let reached = false;
  const h = await lane(t, { restored: false, quietMs: 300, hooks: { beforeSubmissionFence: async () => { reached = true; await gate; } } });
  t.after(() => open());
  const queued = plan(); await h.store.enqueue(queued);
  await until(async () => { h.tick(); return reached; }, 'the task to be in flight');
  // OMP starts a turn before the bridge has submitted its own: the bridge cannot match it, so it holds.
  h.setIdle(false); h.handlers.get('agent_start')({}); h.tick(); h.setIdle(true); h.tick();
  await h.status(); assert.match(h.notes.at(-1), /on hold after an OMP turn/);
  await wait(700); h.tick();
  await h.status(); assert.match(h.notes.at(-1), /on hold after an OMP turn/, 'still held: more than twice the quiet time has passed, but the task is in flight');
  assert.doesNotMatch(h.notes.at(-1), /freed them by itself/);
  await until(async () => { h.tick(); return (await h.rows()).at(-1) === 'idle'; }, 'the hold to be let go once nothing is in flight', 8000);
  await h.status(); assert.match(h.notes.at(-1), /freed them by itself/);
  assert.equal(h.sent.length, 0, 'nothing was sent or replayed');
});
