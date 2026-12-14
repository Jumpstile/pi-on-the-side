import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { registerConnection, loadConnections, readConnections } from '../src/connections.mjs';
import { withoutControllerSecret } from '../src/controller.mjs';
import { lanesStatus } from '../src/lane-status.mjs';
import { loadSetup } from '../src/setup.mjs';

// A fake lane folder and a fake OMP: no real OMP is started and nothing outside the temporary folder is touched.
async function world(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-restore-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'project'); await fs.mkdir(cwd);
  const session = path.join(base, 'saved.jsonl'), sessionId = crypto.randomUUID(), state = path.join(base, 'state');
  await fs.writeFile(session, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n');
  const calls = [], quiet = { stdout: () => {}, stderr: () => {}, locate: async () => process.execPath, detect: async () => 'omp/18.8.6' };
  assert.equal(await main(['setup', session, state], quiet), 0);
  const root = path.join(base, 'install'); await fs.mkdir(root);
  await registerConnection(path.join(root, 'connections'), 'alpha', state);
  const out = [], err = [];
  const deps = { ...quiet, stdout: text => out.push(text), stderr: text => err.push(text), managed: path.join(root, 'runtime', 'current'),
    watch: async () => ({ status: 'off', setChildPid() {}, stop: async () => {} }),
    launch: async call => { calls.push(call); return 0; }, interactive: () => true, lease: async () => ({ held: [], unknown: [] }) };
  const run = async (args, over = {}) => { out.length = err.length = 0; calls.length = 0; const code = await main(args, { ...deps, ...over }); return { code, out: out.join('\n'), err: err.join('\n'), calls: [...calls] }; };
  const lock = path.join(state, `supervisor-${sessionId}.lock`);
  return { base, session, sessionId, state, root, lock, run };
}
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
const writeLock = (w, pid) => fs.writeFile(w.lock, JSON.stringify({ version: 1, pid, up: os.uptime(), startedAt: Date.now(), sessionId: w.sessionId }));

test('a lane that was running when OMP stopped is reported as stopped and needs attention; it clears when the step is no longer running', async t => {
  const w = await world(t), { store } = await loadSetup(w.state), id = crypto.randomUUID();
  await store.enqueue({ version: 1, id, sessionId: w.sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt: 'x', continueAfterEnd: false }] });
  const receipt = { version: 1, id, sessionId: w.sessionId, state: 'submitted', nextStep: 0, updatedAt: Date.now() };
  await store.save(receipt);
  const status = async () => (await lanesStatus((await loadConnections(await readConnections(path.join(w.root, 'connections')))).rows)).lanes[0];
  const stopped = await status();
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.needsAttention, true);
  assert.match(stopped.next, /no bridge is running it any more.*pots lane restore alpha/i);
  await store.save({ ...receipt, state: 'failed', reason: 'restart' });
  assert.equal((await status()).stopped, undefined);
});

test('pots lane restore on a stopped lane whose OMP window is still open says what to do, not only that it is running', async t => {
  const w = await world(t), { store } = await loadSetup(w.state), id = crypto.randomUUID();
  await store.enqueue({ version: 1, id, sessionId: w.sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt: 'x', continueAfterEnd: false }] });
  await store.save({ version: 1, id, sessionId: w.sessionId, state: 'submitted', nextStep: 0, updatedAt: Date.now() });
  const held = await w.run(['lane', 'restore', 'alpha'], { lease: async () => ({ held: [w.sessionId], unknown: [] }) });
  assert.equal(held.code, 1); assert.equal(held.calls.length, 0);
  assert.match(held.err, /still running in an OMP window.*\/bridge status.*\/bridge enable/);
});

test('lane start passes the optional limits to OMP, and sets none by default', async t => {
  const w = await world(t);
  const plain = await w.run(['start', w.state, '--confirm-offline']);
  assert.equal(plain.code, 0, plain.err);
  assert.ok(!plain.calls[0].args.some(arg => /^--(warn-cost|max-cost|max-time)$/.test(arg)));
  const limited = await w.run(['start', w.state, '--confirm-offline', '--warn-cost', '1.5', '--max-cost', '5', '--max-time', '2h']);
  assert.equal(limited.code, 0, limited.err);
  const args = limited.calls[0].args, at = args.indexOf('--warn-cost');
  assert.deepEqual(args.slice(at), ['--warn-cost', '1.5', '--max-cost', '5', '--max-time', '2h']);
  const bad = await w.run(['start', w.state, '--confirm-offline', '--max-cost', 'lots']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /limits were not understood/);
  assert.equal(bad.calls.length, 0);
});

test('a lane\'s OMP never receives the controller credential path, however it was set, at start or at restore; every other setting still passes', async t => {
  const w = await world(t), saved = process.env.OMP_BRIDGE_CONTROLLER, secret = 'C:\\private\\controller-credential.json';
  process.env.OMP_BRIDGE_CONTROLLER = secret; process.env.POTS_TEST_SETTING = 'kept';
  t.after(() => { if (saved === undefined) delete process.env.OMP_BRIDGE_CONTROLLER; else process.env.OMP_BRIDGE_CONTROLLER = saved; delete process.env.POTS_TEST_SETTING; });
  const started = await w.run(['start', w.state, '--confirm-offline'], { controllerFile: secret });
  await writeLock(w, deadPid());
  const restored = await w.run(['lane', 'restore', 'alpha'], { controllerFile: secret });
  for (const result of [started, restored]) {
    assert.equal(result.code, 0, result.err);
    const env = result.calls[0].env;
    assert.deepEqual(Object.keys(env).filter(key => key.toUpperCase() === 'OMP_BRIDGE_CONTROLLER'), [], 'no spelling of the credential setting reaches OMP');
    assert.equal(Object.values(env).some(value => String(value).includes('controller-credential')), false, 'nor its value, under any name');
    assert.equal(env.OMP_BRIDGE_CONFIG, path.join(w.state, 'config.json'));
    assert.equal(env.POTS_TEST_SETTING, 'kept');
  }
  assert.deepEqual(withoutControllerSecret({ Omp_Bridge_Controller: secret, omp_bridge_controller: secret, PATH: 'p', OMP_BRIDGE_CONFIG: 'c' }), { PATH: 'p', OMP_BRIDGE_CONFIG: 'c' });
});

test('pots lane restore continues a stopped lane with --restore, the same extension and the limits, and removes only its own dead lock', async t => {
  const w = await world(t);
  await writeLock(w, deadPid());
  const done = await w.run(['lane', 'restore', 'alpha', '--max-cost', '5']);
  assert.equal(done.code, 0, done.err);
  const args = done.calls[0].args;
  assert.deepEqual(args.slice(args.indexOf('--restore')), ['--restore', w.session, '--max-cost', '5']);
  assert.ok(args.includes('--extension') && args.includes('--no-extensions') && !args.includes('--resume'));
  await assert.rejects(fs.lstat(w.lock), e => e.code === 'ENOENT');
});

test('pots lane restore refuses, in plain words and without starting OMP, when a running OMP owns the lane, the lock is alive or foreign, the session is gone or the name is unknown', async t => {
  const w = await world(t);
  const held = await w.run(['lane', 'restore', 'alpha'], { lease: async () => ({ held: [w.sessionId], unknown: [] }) });
  assert.equal(held.code, 1); assert.match(held.err, /still running in an OMP window/); assert.equal(held.calls.length, 0);
  const unsure = await w.run(['lane', 'restore', 'alpha'], { lease: async () => { throw new Error('old omp'); } });
  assert.equal(unsure.code, 1); assert.match(unsure.err, /start a new lane/); assert.equal(unsure.calls.length, 0);
  await writeLock(w, process.pid);
  const alive = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(alive.code, 1); assert.equal(alive.calls.length, 0); await fs.lstat(w.lock);
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: deadPid(), up: os.uptime(), sessionId: crypto.randomUUID() }));
  assert.equal((await w.run(['lane', 'restore', 'alpha'])).code, 1); await fs.lstat(w.lock);
  await fs.rm(w.lock);
  const unknown = await w.run(['lane', 'restore', 'nobody']);
  assert.equal(unknown.code, 1); assert.match(unknown.err, /no lane called nobody/);
  await fs.rm(w.session);
  const gone = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(gone.code, 1); assert.match(gone.err, /start a new lane/); assert.equal(gone.calls.length, 0);
});

test('pots lane restore refuses an unsupported Node like start does, before it touches anything', async t => {
  const w = await world(t);
  await writeLock(w, deadPid());
  const old = await w.run(['lane', 'restore', 'alpha'], { nodeVersion: '20.0.0' });
  assert.equal(old.code, 1); assert.match(old.err, /unsupported Node\.js/); assert.equal(old.calls.length, 0);
  await fs.lstat(w.lock);
});

test('pots lane restore waits out a lock another program holds for a moment; a lock that stays held is refused in plain words, and one already gone is fine', async t => {
  const w = await world(t), unlink = fs.unlink;
  t.after(() => { fs.unlink = unlink; });
  await writeLock(w, deadPid());
  fs.unlink = async (file, ...rest) => { if (String(file) === w.lock) throw Object.assign(new Error('held'), { code: 'EBUSY' }); return unlink.call(fs, file, ...rest); };
  const held = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(held.code, 1); assert.match(held.err, /bridge lock present/); assert.equal(held.calls.length, 0);
  await fs.lstat(w.lock);
  // Someone else removed the lock between the check and the removal.
  fs.unlink = async (file, ...rest) => { if (String(file) === w.lock) { await unlink.call(fs, file); throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } return unlink.call(fs, file, ...rest); };
  const gone = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(gone.code, 0, gone.err); assert.equal(gone.calls.length, 1);
});

test('pots lane restore started without a console (hidden or redirected) refuses in plain words and starts nothing, because OMP would wait for ever on the pipe', async t => {
  const w = await world(t);
  await writeLock(w, deadPid());
  const refused = await w.run(['lane', 'restore', 'alpha'], { interactive: () => false });
  assert.equal(refused.code, 1); assert.equal(refused.calls.length, 0);
  assert.match(refused.err, /needs a visible terminal window.*nothing was started\. Next: open a PowerShell window yourself and run pots lane restore alpha there\./);
  await fs.lstat(w.lock); // not even the dead lock was cleaned up
  assert.equal((await w.run(['lane', 'restore', 'alpha'])).code, 0, 'from a console it works');
});

test('pots lane restore --window from a shell without a console opens one new window that restores the lane, and starts no OMP in that shell; without the flag it still refuses', async t => {
  const w = await world(t), opened = [], noConsole = { interactive: () => false, laneOpen: async o => { opened.push(o); return true; } };
  const plain = await w.run(['lane', 'restore', 'alpha'], noConsole);
  assert.equal(plain.code, 1); assert.match(plain.err, /needs a visible terminal window.*nothing was started/); assert.equal(opened.length, 0);
  const win = await w.run(['lane', 'restore', 'alpha', '--max-time', '2h', '--window'], noConsole);
  assert.equal(win.code, 0, win.err); assert.equal(win.calls.length, 0, 'OMP is not started in this shell');
  assert.equal(opened.length, 1); assert.equal(opened[0].restore, 'alpha'); assert.deepEqual(opened[0].limits, ['--max-time', '2h']);
  assert.equal(path.basename(opened[0].cli), 'bridge.mjs');
  assert.match(win.out, /new window was opened to continue lane alpha.*not confirmed running yet.*pots lane list/);
});

test('pots lane restore --window still refuses a lane that is running or unknown, and opens no window', async t => {
  const w = await world(t), opened = [], noConsole = { interactive: () => false, laneOpen: async o => { opened.push(o); return true; } };
  const held = await w.run(['lane', 'restore', 'alpha', '--window'], { ...noConsole, lease: async () => ({ held: [w.sessionId], unknown: [] }) });
  assert.equal(held.code, 1); assert.match(held.err, /still running in an OMP window/);
  const unknown = await w.run(['lane', 'restore', 'nobody', '--window'], noConsole);
  assert.equal(unknown.code, 1); assert.match(unknown.err, /no lane called nobody/);
  assert.equal(opened.length, 0);
});

test('pots lane restore --help shows the --window flag, also without a console, and starts nothing', async t => {
  const w = await world(t), help = await w.run(['lane', 'restore', '--help'], { interactive: () => false });
  assert.equal(help.code, 0); assert.equal(help.calls.length, 0); assert.match(help.out, /pots lane restore <name>.*--window opens it in a new window/);
});

test('pots lane restore --window says so, and exits 1 without a success message, when the new window could not be opened; the stale lock is left for the window to remove', async t => {
  const w = await world(t);
  await writeLock(w, deadPid());
  const failed = await w.run(['lane', 'restore', 'alpha', '--window'], { interactive: () => false, laneOpen: async () => false });
  assert.equal(failed.code, 1); assert.equal(failed.calls.length, 0);
  await fs.lstat(w.lock);
  assert.match(failed.err, /new window could not be opened, so nothing was started.*run pots lane restore alpha there/); assert.doesNotMatch(failed.out, /was opened/);
});

test('pots lane restore rejects a flag it does not know, with --window or without, and starts and opens nothing', async t => {
  const w = await world(t), opened = [], noConsole = { interactive: () => false, laneOpen: async o => { opened.push(o); return true; } };
  for (const [args, over] of [[['--window', '--bogus'], noConsole], [['--max-time', '2h', '--window', '--wait'], noConsole], [['--bogus'], { laneOpen: noConsole.laneOpen }]]) {
    const bad = await w.run(['lane', 'restore', 'alpha', ...args], over);
    assert.equal(bad.code, 1); assert.match(bad.err, /limits were not understood.*nothing was started/); assert.equal(bad.calls.length, 0);
  }
  assert.equal(opened.length, 0);
});

test('a restored OMP is told it was restored, so its bridge can let go of the hold that the turn OMP continues leaves; a plain start is not', async t => {
  const w = await world(t);
  const started = await w.run(['start', w.state, '--confirm-offline']);
  assert.equal(started.calls[0].env.OMP_BRIDGE_RESTORED, undefined);
  await writeLock(w, deadPid());
  assert.equal((await w.run(['lane', 'restore', 'alpha'])).calls[0].env.OMP_BRIDGE_RESTORED, '1');
});

// A lane that is running now (its lock names this process) and shows busy.
async function busyLane(w, { snapshot, session = [] }) {
  await writeLock(w, process.pid);
  const control = path.join(w.state, 'control'), now = Date.now();
  await fs.writeFile(path.join(control, 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: now, pid: process.pid, sessionId: w.sessionId, event: 'busy', reason: 'native_busy' }) + '\n');
  await fs.writeFile(path.join(control, 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, observedAt: now, supervisorClosed: false, supervisorLockHeld: true, pendingMessages: false, activeState: null, ...snapshot }));
  if (session.length) await fs.appendFile(w.session, session.map(row => JSON.stringify(row)).join('\n') + '\n');
}
const at = ms => new Date(ms).toISOString();

test('pots lane state for a busy lane says whether OMP is working or has ended its turn while the bridge still shows busy, when the session was last written, and the tool it waits on', async t => {
  const w = await world(t), now = Date.now();
  await busyLane(w, { snapshot: { idle: false }, session: [{ type: 'message', timestamp: at(now - 5000), message: { role: 'user', content: 'go' } },
    { type: 'custom', customType: 'tool_execution_start', timestamp: at(now - 4000), data: { toolCallId: 't1', toolName: 'bash', startedAt: now - 4000 } }] });
  const working = (await w.run(['lane', 'state', 'alpha'])).out;
  assert.match(working, /^alpha: busy; model unknown; last plan busy; last event \S+; turn running, session file last written .*, waiting on tool bash$/);
  await busyLane(w, { snapshot: { idle: true } });
  const ended = (await w.run(['lane', 'state', 'alpha'])).out;
  assert.match(ended, /; turn ended: OMP is idle but the bridge still shows busy \(session file last written .*\); if this lasts, type \/bridge enable in the lane's window$/);
  await fs.writeFile(path.join(w.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 2, time: Date.now(), pid: process.pid, sessionId: w.sessionId, event: 'idle', reason: 'native_idle' }) + '\n');
  assert.equal((await w.run(['lane', 'state', 'alpha'])).out.includes('turn '), false, 'an idle lane needs no turn words');
});

test('pots lane send says in plain words that a busy lane keeps the task waiting', async t => {
  const w = await world(t);
  await busyLane(w, { snapshot: { idle: false } });
  const sent = await w.run(['lane', 'send', 'alpha', 'next step']);
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, /^Queued task [0-9a-f-]{36} for lane alpha\.\nLane alpha is busy now, so this task waits until its current work ends\. Next: run pots lane state alpha to see what it is doing\.$/);
  await fs.writeFile(path.join(w.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 2, time: Date.now(), pid: process.pid, sessionId: w.sessionId, event: 'idle', reason: 'native_idle' }) + '\n');
  assert.doesNotMatch((await w.run(['lane', 'send', 'alpha', 'again'])).out, /busy now/);
});

test('a restored lane watches which advisor answers: a change is reported once, with the usage limit as the reason when the record shows it', async t => {
  const w = await world(t), folder = w.session.slice(0, -6), record = path.join(folder, '__advisor.test.jsonl');
  await fs.mkdir(folder);
  const row = (provider, model, stopReason = 'stop', errorMessage) => JSON.stringify({ type: 'message', message: { role: 'assistant', provider, model, stopReason, content: [], ...(errorMessage ? { errorMessage } : {}) } }) + '\n';
  await fs.writeFile(record, row('openai-codex', 'gpt-6.2-sol'));
  let clock = 1000000, change;
  await w.run(['lane', 'restore', 'alpha'], { now: () => clock, watch: async options => { change = options.advisorChange; return { status: 'off', setChildPid() {}, stop: async () => {} }; } });
  assert.equal(await change(), undefined, 'the first look only remembers the advisor');
  await fs.appendFile(record, row('openai-codex', 'gpt-6.2-sol', 'error', 'Codex error event: The usage limit has been reached (code=usage_limit_reached)'));
  clock += 31000;
  assert.equal(await change(), undefined, 'a failed try of the usual advisor is not an answer, so it is not a change');
  await fs.appendFile(record, row('anthropic', 'claude-haiku-5-5'));
  assert.equal(await change(), undefined, 'looks are at least 30 seconds apart');
  clock += 31000;
  assert.deepEqual(await change(), { from: 'openai-codex/gpt-6.2-sol', to: 'anthropic/claude-haiku-5-5', why: 'usage_limit' });
  clock += 31000;
  assert.equal(await change(), undefined, 'one change is reported once');
});
