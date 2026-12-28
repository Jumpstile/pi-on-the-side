import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { registerConnection, loadConnections, readConnections } from '../src/connections.mjs';
import { withoutControllerSecret } from '../src/controller.mjs';
import { laneBriefs, lanesStatus } from '../src/lane-status.mjs';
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

// A second `pots lane restore` in a process of its own, as a second window is. It reports what it did.
function otherRestore(w) {
  const script = `import { main } from ${JSON.stringify(new URL('../src/cli.mjs', import.meta.url).href)};
    const err = []; let launched = 0;
    const code = await main(['lane', 'restore', 'alpha'], { stdout: () => {}, stderr: text => err.push(text), locate: async () => process.execPath, detect: async () => 'omp/18.8.6',
      managed: ${JSON.stringify(path.join(w.root, 'runtime', 'current'))}, watch: async () => ({ status: 'off', setChildPid() {}, stop: async () => {} }),
      launch: async () => { launched++; return 0; }, interactive: () => true, lease: async () => ({ held: [], unknown: [] }) });
    process.stdout.write(JSON.stringify({ code, launched, err: err.join('\\n') }));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    child.on('close', () => { try { resolve(JSON.parse(out)); } catch { reject(new Error(err || out)); } });
  });
}

test('two restores of one lane at the same moment start OMP only once', async t => {
  const w = await world(t);
  let second;
  // The second one begins while the first is still asking OMP whether the session is free.
  const first = await w.run(['lane', 'restore', 'alpha'], { lease: async () => { second ??= await otherRestore(w); return { held: [], unknown: [] }; } });
  assert.equal(first.code, 0, first.err); assert.equal(first.calls.length, 1);
  assert.deepEqual([second.code, second.launched], [1, 0], second.err);
  assert.match(second.err, /being opened right now/);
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

test('a lane whose OMP is gone and whose process number another program now has is not running: list and state say so, and restore starts it', { skip: process.platform !== 'win32' }, async t => {
  const w = await world(t), { store } = await loadSetup(w.state), id = crypto.randomUUID(), hourAgo = Date.now() - 3600000, control = path.join(w.state, 'control');
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => other.kill());
  // What an OMP that ended an hour ago left behind: its lock, its last event and its last status snapshot, naming a number another program has now.
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: other.pid, up: Math.max(0, os.uptime() - 3600), startedAt: hourAgo, sessionId: w.sessionId }));
  await fs.utimes(w.lock, new Date(hourAgo), new Date(hourAgo));
  await fs.writeFile(path.join(control, 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: hourAgo, pid: other.pid, sessionId: w.sessionId, event: 'busy', reason: 'native_busy' }) + '\n');
  await fs.writeFile(path.join(control, 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, pid: other.pid, observedAt: hourAgo, supervisorClosed: false }));
  await store.enqueue({ version: 1, id, sessionId: w.sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt: 'x', continueAfterEnd: false }] });
  await store.save({ version: 1, id, sessionId: w.sessionId, state: 'submitted', nextStep: 0, updatedAt: hourAgo });

  assert.match((await w.run(['lane', 'list'])).out, /\n  alpha: stopped less than 2 hours ago/);
  assert.match((await w.run(['lane', 'state', 'alpha'])).out, /^alpha: stopped: a task was running and no bridge is running it;/);
  const restored = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(restored.code, 0, restored.err);
  assert.equal(restored.calls.length, 1);
});

test('a restore that comes while another is removing the left-over lock does not remove the new lock of that one\'s OMP', { skip: process.platform !== 'win32' }, async t => {
  const w = await world(t), unlink = fs.unlink;
  await writeLock(w, deadPid());
  // A restored OMP opens its bridge: it makes the lane's lock, and cannot while another one holds it.
  let opened = 0, other;
  const launch = async () => { await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: process.pid, up: os.uptime(), startedAt: Date.now(), sessionId: w.sessionId }), { flag: 'wx' }); opened++; return 0; };
  fs.unlink = async file => {
    // The first restore has judged the lock and is about to remove it: now the second one comes.
    if (file === w.lock && !other) { other = w.run(['lane', 'restore', 'alpha'], { launch }); await Promise.race([other, new Promise(resolve => setTimeout(resolve, 2000))]); }
    return unlink.call(fs, file);
  };
  t.after(() => { fs.unlink = unlink; });
  await w.run(['lane', 'restore', 'alpha'], { launch });
  await other;
  assert.equal(opened, 1, 'one OMP holds the lane');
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

// What the views say about lane alpha: `pots lane state`, `pots lane list` and the status behind bridge_lanes_status.
async function views(w) {
  const [row] = (await lanesStatus((await loadConnections(await readConnections(path.join(w.root, 'connections')))).rows)).lanes;
  return [(await w.run(['lane', 'state', 'alpha'])).out.split(';')[0], (await w.run(['lane', 'list'])).out.split('\n')[1].trim(), row.status];
}
const idleRow = (w, pid) => fs.writeFile(path.join(w.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: Date.now() - 3600000, pid, sessionId: w.sessionId, event: 'idle', reason: 'native_idle' }) + '\n');
const NOT_RUNNING_VIEWS = ['alpha: not running (to bring it back: pots lane restore alpha)', 'alpha: stopped less than 2 hours ago', 'not_running'];

test('an idle lane whose OMP was closed or crashed, or whose process number another program has, is not running in any view', async t => {
  const w = await world(t);
  await idleRow(w, process.pid);
  assert.deepEqual(await views(w), NOT_RUNNING_VIEWS, 'closed: no lock');
  const dead = deadPid();
  await writeLock(w, dead); await idleRow(w, dead);
  assert.deepEqual(await views(w), NOT_RUNNING_VIEWS, 'crashed: the lock names a program that has ended');
  if (process.platform !== 'win32') return;
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true }), hourAgo = new Date(Date.now() - 3600000);
  t.after(() => other.kill());
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: other.pid, up: Math.max(0, os.uptime() - 3600), startedAt: +hourAgo, sessionId: w.sessionId }));
  await fs.utimes(w.lock, hourAgo, hourAgo); await idleRow(w, other.pid);
  assert.deepEqual(await views(w), NOT_RUNNING_VIEWS, 'the number now belongs to another program');
});

test('a running idle lane is idle in every view, also while its lock cannot be understood or is older than the program that holds its number', async t => {
  const w = await world(t), running = ['alpha: idle', 'alpha: running', 'idle'];
  await runningLane(w, []);
  assert.deepEqual(await views(w), running);
  await fs.writeFile(w.lock, ''); // being written
  assert.deepEqual(await views(w), running, 'a lock with nothing readable in it');
  // A lock time from before this program started (a corrected clock), while the bridge reports from the same number.
  const hourAgo = new Date(Date.now() - 3600000);
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: process.pid, up: Math.max(0, os.uptime() - 3600), startedAt: +hourAgo, sessionId: w.sessionId }));
  await fs.utimes(w.lock, hourAgo, hourAgo);
  await fs.writeFile(path.join(w.state, 'control', 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, pid: process.pid, observedAt: Date.now(), supervisorClosed: false, supervisorLockHeld: true }));
  assert.deepEqual(await views(w), running, 'the bridge reports from that number');
});

test('pots lane state for a busy lane says whether OMP is working or has ended its turn while the bridge still shows busy, when the session was last written, and the tool it waits on', async t => {
  const w = await world(t), now = Date.now();
  await busyLane(w, { snapshot: { idle: false }, session: [{ type: 'message', timestamp: at(now - 5000), message: { role: 'user', content: 'go' } },
    { type: 'custom', customType: 'tool_execution_start', timestamp: at(now - 4000), data: { toolCallId: 't1', toolName: 'bash', startedAt: now - 4000 } }] });
  const working = (await w.run(['lane', 'state', 'alpha'])).out;
  assert.match(working, /^alpha: busy; model unknown; last plan busy; last event \S+; turn running, session file last written .*, waiting on tool bash$/);
  await busyLane(w, { snapshot: { idle: true } });
  const ended = (await w.run(['lane', 'state', 'alpha'])).out;
  assert.match(ended, /; turn ended: OMP is idle but the bridge still shows busy \(session file last written .*\); the bridge frees it by itself after about a minute, and if this lasts longer, type \/bridge enable in the lane's window$/);
  await fs.writeFile(path.join(w.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 2, time: Date.now(), pid: process.pid, sessionId: w.sessionId, event: 'idle', reason: 'native_idle' }) + '\n');
  assert.equal((await w.run(['lane', 'state', 'alpha'])).out.includes('turn '), false, 'an idle lane needs no turn words');
});

// ---- What an idle lane waits on, and when a lane was restored -----------------------------------------
// Session rows in the shapes OMP 19.5.1 writes for background work (read from a real lane's saved session).
const callStart = (ms, toolName, toolCallId) => ({ type: 'custom', customType: 'tool_execution_start', timestamp: at(ms), data: { toolCallId, toolName, startedAt: at(ms) } });
const toolResult = (ms, toolName, toolCallId, details) => ({ type: 'message', timestamp: at(ms), message: { role: 'toolResult', toolCallId, toolName, content: [], details } });
// `cmd &`: the command's own result lists the job it left running.
const leftRunning = (ms, id, deadlineAt) => [callStart(ms - 20, 'bash', `c-${id}`), toolResult(ms, 'bash', `c-${id}`, { backgroundJobs: [{ id, token: 1, label: 'x', deadlineAt, observeOnly: false, streams: true }] })];
// A bash call OMP moved to the background, or helpers (the task tool; one call that starts several lists them all in jobIds).
const wentBackground = (ms, id, type, extra = {}, jobIds) => [callStart(ms - 20, type, `c-${id}`), toolResult(ms, type, `c-${id}`, { async: { state: 'running', jobId: id, ...(jobIds ? { jobIds } : {}), type }, ...extra })];
const delivered = (ms, id) => ({ type: 'custom_message', customType: 'async-result', timestamp: at(ms), details: { jobs: [{ jobId: id, type: 'bash', status: 'completed' }] } });
const waitedFor = (ms, id) => toolResult(ms, 'wait', `w-${id}`, { op: 'wait', jobs: [{ id, type: 'bash', status: 'completed' }] });
// One job_result row per call: `async.jobId` is the first helper, `progress` has the status of every helper of the call.
const finished = (ms, id, type, progress) => ({ type: 'custom', customType: 'job_result', timestamp: at(ms), data: { toolCallId: `c-${id}`, toolName: type, result: { details: { async: { state: 'completed', jobId: id, type }, ...(progress ? { progress } : {}) } } } });
// The result of killing a job: OMP lists it as cancelled (and still running in its own snapshot) before it writes the end row.
const killed = (ms, id) => toolResult(ms, 'write', `k-${id}`, { proc: { op: 'cancel', jobs: [{ id, type: 'bash', status: 'running' }], cancelled: [{ id, status: 'cancelled' }] } });
const turnEnd = ms => ({ type: 'message', timestamp: at(ms), message: { role: 'assistant', stopReason: 'stop', content: [] } });
const CLOCK = '(?:[A-Z][a-z]{2} \\d{1,2} at )?\\d{1,2}:\\d{2} [ap]m';

// A lane whose OMP runs now (the lock names this process; its bridge opened 10 minutes ago) with the given saved session rows. Returns the time of its last lane event.
// `restored`: the lock carries the mark that a restored OMP's bridge writes (an older lock, and the lock of a lane never restored, has none).
async function runningLane(w, rows, { event = 'idle', snapshot, restored } = {}) {
  const now = Date.now(), control = path.join(w.state, 'control');
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: process.pid, up: os.uptime(), startedAt: now - 600000, sessionId: w.sessionId, ...(restored ? { restored: true } : {}) }));
  await fs.writeFile(path.join(control, 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: now - 1000, pid: process.pid, sessionId: w.sessionId, event, reason: event === 'idle' ? 'native_idle' : 'native_busy' }) + '\n');
  const file = path.join(control, 'dispatch-diagnostic.json');
  if (snapshot) await fs.writeFile(file, JSON.stringify({ version: 1, pid: process.pid, observedAt: now, supervisorClosed: false, supervisorLockHeld: true, pendingMessages: false, activeState: null, ...snapshot }));
  else await fs.rm(file, { force: true });
  const [header] = (await fs.readFile(w.session, 'utf8')).split('\n');
  await fs.writeFile(w.session, [header, ...rows.map(row => JSON.stringify(row))].join('\n') + '\n');
  return now - 1000;
}
const briefsOf = async w => laneBriefs((await loadConnections(await readConnections(path.join(w.root, 'connections')))).rows, ['alpha']);

test('pots lane state for an idle lane says what OMP is waiting on when its session shows a background command or helper still running, and says nothing once the job ended', async t => {
  const w = await world(t), ago = ms => Date.now() - ms, later = () => Date.now() + 600000;
  const words = (what, count = '') => new RegExp(`^alpha: idle; OMP is waiting on ${what} that ${count ? 'are' : 'is'} still running \\(${count ? 'the first ' : ''}started ${CLOCK}\\); model unknown; last plan none; last event \\S+$`);
  const cases = [
    ['a command left running with &', [...leftRunning(ago(120000), 'sleep-1', later()), turnEnd(ago(60000))], words('a background command')],
    ['a bash call OMP moved to the background (deadline from its timeout)', [...wentBackground(ago(120000), 'sleep-2', 'bash', { timeoutSeconds: 3600 }), turnEnd(ago(60000))], words('a background command')],
    ['two commands', [...leftRunning(ago(120000), 'sleep-1', later()), ...wentBackground(ago(90000), 'sleep-2', 'bash'), turnEnd(ago(60000))], words('2 background commands', 'plural')],
    ['a helper', [...wentBackground(ago(120000), 'Scout', 'task'), turnEnd(ago(60000))], words('a helper')],
    ['a command and a helper', [...leftRunning(ago(120000), 'sleep-1', later()), ...wentBackground(ago(90000), 'Scout', 'task'), turnEnd(ago(60000))], words('2 background jobs', 'plural')],
    ['two helpers started by one call', [...wentBackground(ago(120000), 'A', 'task', {}, ['A', 'B']), turnEnd(ago(60000))], words('2 helpers', 'plural')],
    ['two helpers started by one call, the first one ended', [...wentBackground(ago(120000), 'A', 'task', {}, ['A', 'B']), delivered(ago(100000), 'A'), turnEnd(ago(60000))], words('a helper')],
    ['the job ended and OMP delivered the result', [...leftRunning(ago(120000), 'sleep-1', later()), delivered(ago(100000), 'sleep-1'), turnEnd(ago(60000))], null],
    ['the job result was taken by wait (no delivery row is written then)', [...leftRunning(ago(120000), 'sleep-1', later()), waitedFor(ago(100000), 'sleep-1'), turnEnd(ago(60000))], null],
    ['a helper that finished before OMP delivered its result', [...wentBackground(ago(120000), 'Scout', 'task'), finished(ago(100000), 'Scout', 'task'), turnEnd(ago(60000))], null],
    ['two helpers that finished together before OMP delivered either result (job_result lists both as completed)', [...wentBackground(ago(120000), 'A', 'task', {}, ['A', 'B']), finished(ago(100000), 'A', 'task', [{ id: 'A', status: 'completed' }, { id: 'B', status: 'completed' }]), turnEnd(ago(60000))], null],
    ['job_result says only the first of two helpers is completed', [...wentBackground(ago(120000), 'A', 'task', {}, ['A', 'B']), finished(ago(100000), 'A', 'task', [{ id: 'A', status: 'completed' }, { id: 'B', status: 'running' }]), turnEnd(ago(60000))], words('a helper')],
    ['a job killed, before OMP wrote its end row', [...leftRunning(ago(120000), 'sleep-1', later()), killed(ago(100000), 'sleep-1'), turnEnd(ago(60000))], null],
    ['a job from before this OMP opened its bridge (it died with the old OMP)', [...leftRunning(ago(700000), 'sleep-1', later()), turnEnd(ago(650000))], null],
    ['a job past its deadline', [...leftRunning(ago(120000), 'sleep-1', ago(1000)), turnEnd(ago(60000))], null],
    ['no job at all', [turnEnd(ago(60000))], null],
  ];
  for (const [what, rows, expected] of cases) {
    const lastEvent = await runningLane(w, rows), out = (await w.run(['lane', 'state', 'alpha'])).out;
    if (expected) assert.match(out, expected, what);
    else assert.equal(out, `alpha: idle; model unknown; last plan none; last event ${new Date(lastEvent).toISOString()}`, `${what}: reads exactly as before`);
  }
  await runningLane(w, [...leftRunning(ago(120000), 'sleep-1', later()), turnEnd(ago(60000))]);
  const [brief] = await briefsOf(w);
  assert.equal(brief.state, 'idle', 'the state name does not change');
  assert.match(brief.waiting, /^OMP is waiting on a background command that is still running \(started /);
  assert.equal(JSON.stringify(brief).includes('sleep-1'), false, 'no job id or command is given to the assistant');
});

test('pots lane state says what OMP waits on also when the bridge still shows busy after OMP ended its turn, and not while a turn is running', async t => {
  const w = await world(t), rows = () => [...leftRunning(Date.now() - 120000, 'sleep-1', Date.now() + 600000), turnEnd(Date.now() - 60000)];
  await runningLane(w, rows(), { event: 'busy', snapshot: { idle: true } });
  assert.match((await w.run(['lane', 'state', 'alpha'])).out, new RegExp(`^alpha: busy; OMP is waiting on a background command that is still running \\(started ${CLOCK}\\); model unknown; last plan busy; last event \\S+; turn ended: OMP is idle but the bridge still shows busy \\(`));
  await runningLane(w, rows(), { event: 'busy', snapshot: { idle: false } });
  assert.doesNotMatch((await w.run(['lane', 'state', 'alpha'])).out, /waiting on a background/, 'a turn that is running is not waiting');
});

test('pots lane state says when a lane was restored while a task was running: restored at <time>, working again only while a turn runs, and only for the OMP that is running now', async t => {
  const w = await world(t), { store } = await loadSetup(w.state), id = crypto.randomUUID();
  await store.enqueue({ version: 1, id, sessionId: w.sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt: 'x', continueAfterEnd: false }] });
  // What the restored OMP's bridge writes for a task that was running: failed, restart, resumed, stamped after that bridge opened (runningLane opens it 10 minutes ago; the stamp is 5 minutes ago).
  const stamp = updatedAt => store.save({ version: 1, id, sessionId: w.sessionId, state: 'failed', reason: 'restart', resumed: true, nextStep: 0, updatedAt });
  const line = async () => (await w.run(['lane', 'state', 'alpha'])).out;
  await stamp(Date.now() - 300000);
  await runningLane(w, [turnEnd(Date.now() - 60000)]);
  assert.match(await line(), new RegExp(`^alpha: idle; model unknown; last plan failed \\(OMP was restored before the task finished; whether it went on with it is not confirmed, and the plan is not replayed, so check the lane before sending it again\\); restored at ${CLOCK}; last event \\S+$`));
  await runningLane(w, [turnEnd(Date.now() - 60000)], { event: 'busy', snapshot: { idle: false } });
  assert.match(await line(), new RegExp(`^alpha: busy; model unknown; last plan busy; restored at ${CLOCK}, working again; last event \\S+; turn running`));
  // "turn running" is also what a lane without proof reads (nothing in the snapshot says OMP works): then only "restored at" is said.
  for (const [what, snapshot] of [['no snapshot', undefined], ['a snapshot older than 30 seconds', { idle: false, observedAt: Date.now() - 120000 }], ['a snapshot written by another process', { idle: false, pid: process.pid + 1 }]]) {
    await runningLane(w, [turnEnd(Date.now() - 60000)], { event: 'busy', snapshot });
    const out = await line();
    assert.match(out, new RegExp(`^alpha: busy; model unknown; last plan busy; restored at ${CLOCK}; last event \\S+; turn running`), what);
    assert.doesNotMatch(out, /working again/, what);
  }
  await runningLane(w, [turnEnd(Date.now() - 60000)], { event: 'busy', snapshot: { idle: true } });
  assert.match(await line(), new RegExp(`; restored at ${CLOCK}; last event \\S+; turn ended: OMP is idle`), 'busy only because the bridge holds the lane: not "working again"');
  const [brief] = await briefsOf(w);
  assert.match(brief.restored, new RegExp(`^restored at ${CLOCK}$`));
  assert.equal((await lanesStatus((await loadConnections(await readConnections(path.join(w.root, 'connections')))).rows)).lanes[0].restoredAt > 0, true);
  // A task stamped before this OMP's bridge opened belongs to an older OMP: nothing is said. Nor is anything said when no OMP is running.
  await stamp(Date.now() - 700000);
  await runningLane(w, [turnEnd(Date.now() - 60000)]);
  assert.doesNotMatch(await line(), /; restored at /);
  await stamp(Date.now() - 300000);
  await fs.rm(w.lock);
  assert.doesNotMatch(await line(), /; restored at /);
});

test('pots lane state says restored at <time> for a lane restored with no task running, also while OMP works again; a lock without the mark, or an OMP that is gone, says nothing', async t => {
  const w = await world(t), line = async () => (await w.run(['lane', 'state', 'alpha'])).out, session = () => [turnEnd(Date.now() - 60000)];
  const plainLine = lastEvent => `alpha: idle; model unknown; last plan none; last event ${new Date(lastEvent).toISOString()}`;
  const never = await runningLane(w, session());
  assert.equal(await line(), plainLine(never), 'a lane never restored, or an older lock with no mark: reads exactly as before');
  assert.equal((await briefsOf(w))[0].restored, undefined);
  await runningLane(w, session(), { restored: true });
  assert.match(await line(), new RegExp(`^alpha: idle; model unknown; last plan none; restored at ${CLOCK}; last event \\S+$`));
  assert.match((await briefsOf(w))[0].restored, new RegExp(`^restored at ${CLOCK}$`));
  await runningLane(w, session(), { event: 'busy', snapshot: { idle: false }, restored: true });
  assert.match(await line(), new RegExp(`^alpha: busy; model unknown; last plan busy; restored at ${CLOCK}, working again; last event \\S+; turn running`));
  // Only the OMP running now counts: a marked lock whose OMP is gone says nothing, and the lane is not running.
  const lastEvent = await runningLane(w, session(), { restored: true });
  await fs.writeFile(w.lock, JSON.stringify({ version: 1, pid: deadPid(), up: os.uptime(), startedAt: Date.now() - 600000, sessionId: w.sessionId, restored: true }));
  assert.equal(await line(), plainLine(lastEvent).replace('idle', 'not running (to bring it back: pots lane restore alpha)'));
});

test('pots lane state for an ordinary idle lane (OMP running, a finished background job, never restored) reads exactly as before', async t => {
  const w = await world(t), now = Date.now();
  const lastEvent = await runningLane(w, [{ type: 'message', timestamp: at(now - 300000), message: { role: 'user', content: 'go' } }, ...leftRunning(now - 280000, 'sleep-1', now + 600000), delivered(now - 200000, 'sleep-1'), turnEnd(now - 60000)]);
  assert.equal((await w.run(['lane', 'state', 'alpha'])).out, `alpha: idle; model unknown; last plan none; last event ${new Date(lastEvent).toISOString()}`);
  const [brief] = await briefsOf(w);
  assert.deepEqual(Object.keys(brief), ['lane', 'state', 'model', 'lastPlan', 'lastEvent'], 'no new field appears');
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

test('restoring a lane whose last credit-log line says credit available uses the normal login and logs it once; a lane without a credit line is untouched', async t => {
  const w = await world(t), file = path.join(w.root, 'credit-log.txt'), saved = { p: process.env.OMP_PROFILE, k: process.env.ANTHROPIC_API_KEY };
  process.env.OMP_PROFILE = 'api'; process.env.ANTHROPIC_API_KEY = 'shell-value';
  t.after(() => { for (const [name, value] of [['OMP_PROFILE', saved.p], ['ANTHROPIC_API_KEY', saved.k]]) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const none = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(none.code, 0, none.err); assert.equal(none.calls[0].env.ANTHROPIC_API_KEY, 'shell-value'); await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  await fs.writeFile(file, '2026-12-20 10:00 alpha | credit available\n2026-12-20 10:01 beta | credit available\n');
  const restored = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(restored.code, 0, restored.err);
  assert.ok(!('OMP_PROFILE' in restored.calls[0].env) && !('ANTHROPIC_API_KEY' in restored.calls[0].env));
  assert.match(restored.err, /Lane alpha was set up to use your API credit; it is restored on your normal login\./);
  const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
  assert.deepEqual(lines.map(line => line.replace(/^\S+ \S+ /, '')), ['alpha | credit available', 'beta | credit available', 'alpha | plan login (restored)']);
  await w.run(['lane', 'restore', 'alpha']);
  assert.equal((await fs.readFile(file, 'utf8')).trimEnd().split('\n').length, 3, 'a second restore adds no line');
});
