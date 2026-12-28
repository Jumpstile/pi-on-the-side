import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { main } from '../src/cli.mjs';
import { closedLanes, laneOverview, readConnections, registerConnection } from '../src/connections.mjs';
import { initialize, Store, writeJson } from '../src/control.mjs';
import { AUTO_CLOSE_MARK, AUTO_CLOSE_REQUEST, AUTO_CLOSE_STATE, createAutoCloser, newestHelperChange, programBlocker, readAutoClose, serviceBlocker, sessionBlocker, storeBlocker, writeAutoClose } from '../src/lane-close.mjs';
import { loadSetup } from '../src/setup.mjs';
import { formatWatchLine } from '../src/lane-watch.mjs';
import { createBridge } from '../extension/bridge.ts';
import { createServer } from '../src/mcp.mjs';

// Fake lanes and a fake OMP only; nothing outside the temporary folder is touched. Every rule here is a reason to leave a lane open.
const temp = async t => { const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-close-'))); t.after(() => fs.rm(base, { recursive: true, force: true })); return base; };
const user = text => ({ type: 'message', message: { role: 'user', content: text } });
const reply = (stopReason = 'stop', content = [{ type: 'text', text: 'All done.\nLANE-FINISHED' }]) => ({ type: 'message', message: { role: 'assistant', stopReason, content } });
const saveRows = (file, rows) => fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const FINISHED = [user('task'), reply()];
const plan = (sessionId, id = crypto.randomUUID()) => ({ version: 1, id, sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt: 'x', continueAfterEnd: false }] });
const receipt = (sessionId, id, state, updatedAt = Date.now()) => ({ version: 1, id, sessionId, state, nextStep: 1, updatedAt });
async function ran(store, state = 'completed', updatedAt) { const item = plan(store.config.sessionId); await store.enqueue(item); await store.save(receipt(store.config.sessionId, item.id, state, updatedAt)); return item.id; }

test('the option is off unless turned on, keeps the wait time, and anything unreadable means off', async t => {
  const home = await temp(t);
  assert.deepEqual(await readAutoClose(home), { enabled: false, minutes: 60 });
  await writeAutoClose(home, { enabled: true, minutes: 15 });
  assert.deepEqual(await readAutoClose(home), { enabled: true, minutes: 15 });
  await writeAutoClose(home, { enabled: true, minutes: 14 });
  assert.equal((await readAutoClose(home)).enabled, false, 'under 15 minutes is not accepted');
  await fs.writeFile(path.join(home, 'lane-auto-close.json'), '{"version":1,"enabled":true,"minutes":0}');
  assert.equal((await readAutoClose(home)).enabled, false);
  await fs.writeFile(path.join(home, 'lane-auto-close.json'), '{broken');
  assert.equal((await readAutoClose(home)).enabled, false);
});

test('a saved session counts as finished only after a reply that ended normally with nothing left open', async t => {
  const file = path.join(await temp(t), 's.jsonl'), check = async rows => { await saveRows(file, rows); return sessionBlocker(file); };
  assert.equal(await check(FINISHED), null);
  const todo = status => ({ type: 'message', message: { role: 'toolResult', toolName: 'todo', toolCallId: 't', details: { phases: [{ tasks: [{ status }] }] } } });
  const call = reply('toolUse', [{ type: 'toolCall', id: 't' }]);
  assert.equal(await check([user('task'), call, todo('completed'), reply()]), null);
  assert.equal(await check([user('task'), call, todo('pending'), reply()]), 'todo_items_open');
  for (const stopReason of ['error', 'aborted', 'toolUse', 'length', undefined]) assert.equal(await check([user('task'), reply(stopReason ?? null)]), 'last_turn_not_finished_normally', String(stopReason));
  assert.equal(await check([...FINISHED, user('one more thing')]), 'last_turn_not_finished_normally');
  assert.equal(await check([...FINISHED, { type: 'custom_message', customType: 'async-result' }]), 'last_turn_not_finished_normally');
  assert.equal(await check([user('task'), reply('toolUse', [{ type: 'toolCall', id: 'x' }]), reply()]), 'tool_call_open');
  // A turn that ended normally is not a finished lane: the last line has to say so.
  const says = text => check([user('task'), reply('stop', [{ type: 'text', text }])]);
  assert.equal(await says('READY FOR ADVISOR REVIEW'), 'no_finish_line');
  assert.equal(await says('Should I go ahead?'), 'no_finish_line');
  assert.equal(await says('LANE-FINISHED\nShould I go ahead?'), 'no_finish_line');
  assert.equal(await says('Done.\n**LANE-FINISHED**'), null);
  // A scheduled prompt keeps the lane open; a cancelled one does not.
  const scheduled = data => ({ type: 'custom', customType: 'scheduled_prompts', data });
  assert.equal(await check([...FINISHED, scheduled({ prompts: [{ id: 'a' }] })]), 'prompt_scheduled');
  assert.equal(await check([...FINISHED, scheduled({ prompts: [{ id: 'a' }] }), scheduled({ prompts: [] })]), null);
  assert.equal(await check([...FINISHED, scheduled({ later: true })]), 'prompt_scheduled');
  await fs.writeFile(file, JSON.stringify(user('task')) + '\n{"type":"mess');
  assert.equal(await sessionBlocker(file), 'session_being_written');
  await fs.writeFile(file, 'not json\n');
  assert.equal(await sessionBlocker(file), 'session_unreadable');
  await assert.rejects(sessionBlocker(path.join(path.dirname(file), 'missing.jsonl')));
});

test('a lane that never ran a task, failed, was stopped, or has queued work or a waiting command stays open', async t => {
  const root = path.join(await temp(t), 'state'), sessionId = crypto.randomUUID(); await initialize(root);
  const store = new Store({ sessionId, cwd: path.dirname(root), root });
  assert.equal((await storeBlocker(store)).reason, 'never_ran_a_task');
  await ran(store, 'completed', 1000);
  assert.equal((await storeBlocker(store)).reason, null);
  for (const [i, state] of ['failed', 'aborted', 'expired', 'malformed'].entries()) {
    await ran(store, state, 2000 + i);
    assert.equal((await storeBlocker(store)).reason, 'last_task_' + state);
  }
  await ran(store, 'completed', 3000);
  assert.equal((await storeBlocker(store)).reason, null);
  const waiting = plan(sessionId); await store.enqueue(waiting);
  assert.equal((await storeBlocker(store)).reason, 'task_queued_or_running');
  await store.save(receipt(sessionId, waiting.id, 'completed', 4000));
  await store.requestCommand(crypto.randomUUID(), '/compact');
  assert.equal((await storeBlocker(store)).reason, 'command_waiting');
});

test('a live OMP service of this session or project keeps the lane open', async t => {
  const folder = await temp(t), cwd = path.join(folder, 'project'), sessionId = crypto.randomUUID();
  assert.equal(await serviceBlocker(sessionId, cwd, { folder }), null);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(folder, 'daemon.db'));
  db.exec('create table units (owner text, scope_key text, pid integer)');
  const add = (owner, scope, pid) => db.prepare('insert into units values (?,?,?)').run(owner, scope, pid);
  add('someone-else', 'project:' + path.join(folder, 'other'), process.pid);
  add(sessionId, 'project:' + cwd, null);
  assert.equal(await serviceBlocker(sessionId, cwd, { folder }), null);
  add(sessionId, 'project:elsewhere', process.pid);
  assert.equal(await serviceBlocker(sessionId, cwd, { folder }), 'service_running');
  db.exec('delete from units'); add('someone-else', 'project:' + cwd, process.pid);
  assert.equal(await serviceBlocker(sessionId, cwd, { folder }), 'service_running');
  db.close();
  await fs.writeFile(path.join(folder, 'daemon.db'), 'not a database');
  await assert.rejects(serviceBlocker(sessionId, cwd, { folder }));
});

// shell(10) -> wrapper(20) -> omp(30) -> omp(31); 99 is the helper that lists them.
const row = (id, parent, name, born = id * 10, command = '') => ({ id, parent, name, born, command });
const lanePrograms = (extra, ports = { tcp: [], udp: [] }) => ({ self: 99, ...ports,
  processes: [row(10, 1, 'powershell.exe'), row(20, 10, 'node.exe'), row(30, 20, 'omp.exe'), row(31, 30, 'omp.exe'), row(32, 30, 'conhost.exe'), row(99, 20, 'powershell.exe'), ...extra] });
const onConsole = (...extra) => [10, 20, 30, 31, ...extra];
const ids = { wrapper: 20, child: 30, omp: 31, cwd: 'C:\\work\\lane', since: 200, console: onConsole(), programs: [], still: null, waitMs: 1000, now: 100000 };

test('any other program under the lane window keeps it open, and a list that cannot be trusted does too', () => {
  assert.equal(programBlocker(lanePrograms([]), ids), null);
  assert.match(programBlocker(lanePrograms([row(40, 31, 'python.exe')]), ids), /^program_running python/);
  assert.match(programBlocker(lanePrograms([row(40, 31, 'bash.exe'), row(41, 40, 'node.exe')]), ids), /^program_running/);
  // Its parent has ended, so only the window's own process list still shows it.
  assert.match(programBlocker(lanePrograms([row(50, 4444, 'server.exe')]), { ...ids, console: onConsole(50) }), /server\.exe/);
  // Without the list of programs on the lane's window nothing is certain.
  assert.equal(programBlocker(lanePrograms([]), { ...ids, console: null }), 'window_programs_unreadable');
  // A program only OMP's job still knows is named.
  assert.equal(programBlocker(lanePrograms([row(50, 4444, 'server.exe')]), { ...ids, programs: [50] }), 'program_running server.exe');
  // Started apart from the window, but it works in this lane's folder and began after the lane did.
  assert.match(programBlocker(lanePrograms([row(50, 4444, 'node.exe', 500, 'node C:/work/lane/serve.js')]), ids), /node\.exe/);
  assert.equal(programBlocker(lanePrograms([row(50, 4444, 'editor.exe', 100, 'editor C:/work/lane')]), ids), null);
  assert.equal(programBlocker(lanePrograms([row(50, 4444, 'other.exe', 500, 'other C:/elsewhere')]), ids), null);
  // OMP's shared daemon and its services are not the lane's own, unless the daemon sits on the lane's window.
  const daemon = row(60, 31, 'omp.exe', 600, 'omp.exe __omp_worker_daemon'), service = row(61, 60, 'omp.exe', 610, 'omp.exe __omp_worker_shell_process');
  assert.equal(programBlocker(lanePrograms([daemon, service]), ids), null);
  assert.match(programBlocker(lanePrograms([daemon]), { ...ids, console: onConsole(60) }), /omp\.exe/);
  assert.equal(programBlocker(lanePrograms([]), { ...ids, console: [] }), 'window_programs_unreadable');
  assert.equal(programBlocker(lanePrograms([]), { ...ids, omp: 77 }), 'window_programs_unreadable');
});

// The one program that may still be there is OMP's own Python helper, idle for the whole wait.
test('only an idle Python helper of this OMP may still run when a lane closes', () => {
  const helper = row(40, 31, 'python.exe', 400, 'python.exe C:/t/omp-python-runner.py');
  // What Windows shows for every idle helper: one bound row and two connections to itself.
  const own = { tcp: [{ id: 40, state: 100, local: 5000, remote: 0 }, { id: 40, state: 5, local: 6001, remote: 6002 }, { id: 40, state: 5, local: 6002, remote: 6001 }], udp: [] };
  const check = (change = {}, extra = [helper], ports = own) => programBlocker(lanePrograms(extra, ports), { ...ids, programs: [40], still: 0, ...change });
  assert.equal(check(), null);
  assert.equal(check({}, [{ ...helper, name: 'python3.12.exe' }]), null);
  const stays = (why, ...args) => assert.match(String(check(...args)), /^program_running/, why);
  stays('another parent', {}, [{ ...helper, parent: 30 }]);
  stays('not the runner', {}, [{ ...helper, command: 'python.exe serve.py' }]);
  stays('not python', {}, [{ ...helper, name: 'node.exe' }]);
  stays('it has a child', {}, [helper, row(41, 40, 'cmd.exe', 410)]);
  stays('listening', {}, [helper], { tcp: [{ id: 40, state: 2, local: 8000, remote: 0 }], udp: [] });
  stays('udp', {}, [helper], { ...own, udp: [40] });
  stays('connected elsewhere', {}, [helper], { tcp: [{ id: 40, state: 5, local: 6001, remote: 443 }], udp: [] });
  stays('older than this OMP, so a reused process id', {}, [{ ...helper, born: 100 }]);
  stays('a second bound port, such as a socket not yet listening', {}, [helper], { ...own, tcp: [...own.tcp, { id: 40, state: 100, local: 5100, remote: 0 }] });
  stays('a second pair of connections to itself', {}, [helper], { ...own, tcp: [...own.tcp, { id: 40, state: 5, local: 7001, remote: 7002 }, { id: 40, state: 5, local: 7002, remote: 7001 }] });
  // Console hosts are not counted as programs elsewhere, but the helper may have no child and no company at all.
  stays('a console host as its child', {}, [helper, row(41, 40, 'conhost.exe', 410)]);
  stays('a console host beside it in the job', { programs: [40, 41] }, [helper, row(41, 31, 'conhost.exe', 410)]);
  stays('a second program in the job', { programs: [40, 41] }, [helper, row(41, 31, 'node.exe', 410)]);
  stays('ports unreadable', {}, [helper], {});
  stays('udp unreadable', {}, [helper], { ...own, udp: null });
  stays('processor use unreadable', { still: null });
  stays('it used the processor a short while ago', { still: 99500 });
  const js = row(45, 31, 'omp.exe', 450, 'omp.exe __omp_worker_js_eval_process');
  assert.match(check({ programs: [45] }, [js]), /^program_running/);
  assert.match(check({ programs: [40, 45] }, [helper, js]), /^program_running/);
});
test('the newest change of a helper agent or advisor file is seen', async t => {
  const session = path.join(await temp(t), 's.jsonl'), folder = session.replace('.jsonl', '');
  assert.equal(await newestHelperChange(session), 0);
  await fs.mkdir(path.join(folder, 'deep'), { recursive: true });
  await fs.writeFile(path.join(folder, 'deep', 'agent.jsonl'), 'x');
  assert.ok(await newestHelperChange(session) > 0);
});

async function closerWorld(t) {
  const base = await temp(t), home = path.join(base, 'install'), root = path.join(base, 'state'), cwd = path.join(base, 'project');
  await fs.mkdir(home); await fs.mkdir(cwd); await initialize(root);
  const sessionId = crypto.randomUUID(), sessionFile = path.join(base, 's.jsonl'), store = new Store({ sessionId, cwd, root });
  await saveRows(sessionFile, FINISHED); await ran(store, 'completed', Date.now());
  await writeAutoClose(home, { enabled: true, minutes: 15 });
  const world = { later: 3600000, pid: 30, snap: {}, listed: { name: 'alpha', others: true }, services: null, extra: [] };
  const closer = createAutoCloser({ home, root, sessionId, sessionFile, cwd, store, wrapper: 20, child: () => world.pid, since: () => 200,
    now: () => Date.now() + world.later, lane: async () => world.listed, services: async () => world.services,
    programs: async () => lanePrograms(world.extra),
    diagnostic: async () => ({ observedAt: Date.now() + world.later, parentPid: 30, pid: 31, autoClose: 1, programs: [], console: [10, 20, 30, 31], idle: true, pendingMessages: false, activeState: null, supervisorClosed: false, ...world.snap }) });
  const asked = async () => fs.stat(path.join(root, 'control', AUTO_CLOSE_REQUEST)).then(() => true, () => false);
  return { home, root, store, sessionFile, sessionId, world, closer, asked, cwd };
}

test('the wrapper asks OMP to close only when every check is clear', async t => {
  const w = await closerWorld(t);
  const blocked = async (change, reason) => {
    const before = structuredClone(w.world); change(w.world);
    assert.equal(await w.closer.tick(), reason); assert.equal(await w.asked(), false, reason);
    Object.assign(w.world, before);
  };
  await blocked(x => { x.later = 0; }, 'not_quiet_long_enough');
  await blocked(x => { x.pid = undefined; }, 'not_quiet_long_enough');
  await blocked(x => { x.listed = null; }, 'not_on_the_lane_list');
  await blocked(x => { x.listed = { name: 'alpha', others: false }; }, 'only_lane_on_the_list');
  await blocked(x => { x.snap = { observedAt: 0 }; }, 'lane_state_not_current');
  await blocked(x => { x.snap = { autoClose: undefined }; }, 'lane_omp_cannot_close_itself');
  await blocked(x => { x.snap = { idle: false }; }, 'busy');
  await blocked(x => { x.snap = { idle: null }; }, 'busy');
  await blocked(x => { x.snap = { pendingMessages: true }; }, 'busy');
  await blocked(x => { x.snap = { activeState: 'waiting' }; }, 'busy');
  await blocked(x => { x.services = 'service_running'; }, 'service_running');
  await blocked(x => { x.snap = { programs: [40] }; x.extra = [row(40, 31, 'node.exe')]; }, 'program_running node.exe');
  w.world.later += 300000;
  await blocked(x => { x.snap = { console: null }; }, 'window_programs_unreadable');
  w.world.later += 300000;
  // A helper agent or the advisor still writing counts as activity.
  const helper = w.sessionFile.replace('.jsonl', ''); await fs.mkdir(helper);
  await fs.writeFile(path.join(helper, 'a.jsonl'), 'x');
  const then = new Date(Date.now() + w.world.later); await fs.utimes(path.join(helper, 'a.jsonl'), then, then);
  assert.equal(await w.closer.tick(), 'not_quiet_long_enough'); assert.equal(await w.asked(), false);
  await fs.rm(helper, { recursive: true });
  await blocked(x => { x.snap = { programs: null }; }, 'lane_programs_unreadable');
  await writeJson(path.join(w.root, 'control', 'lane-watch-recovery.json'), { version: 1, at: Date.now() + w.world.later, action: 'continue', count: 1, ok: false, ownerNeeded: true });
  assert.equal(await w.closer.tick(), 'recovery_pending');
  await fs.unlink(path.join(w.root, 'control', 'lane-watch-recovery.json'));
  await saveRows(w.sessionFile, [...FINISHED, user('one more thing')]);
  assert.equal(await w.closer.tick(), 'last_turn_not_finished_normally');
  assert.equal(await w.asked(), false);
  await saveRows(w.sessionFile, [...FINISHED, { type: 'message', timestamp: new Date(Date.now()).toISOString(), message: { role: 'toolResult', toolCallId: 'j', toolName: 'bash', details: { async: { state: 'running', jobId: 'bg1', type: 'bash' } } } }, reply()]);
  assert.equal(await w.closer.tick(), 'background_job');
  await saveRows(w.sessionFile, FINISHED);
  await writeAutoClose(w.home, { enabled: false, minutes: 15 });
  assert.equal(await w.closer.tick(), 'off');
  await writeAutoClose(w.home, { enabled: true, minutes: 15 });
  await fs.unlink(w.sessionFile);
  assert.equal(await w.closer.tick(), 'could_not_check');
  assert.equal(await w.asked(), false);
  await saveRows(w.sessionFile, FINISHED);
  // Somebody follows this lane's news and has not seen the newest line yet: closing would take it away.
  const control = path.join(w.root, 'control'), line = formatWatchLine({ time: Date.now(), seq: 2, kind: 'IDLE', fields: { pid: 31 } });
  await fs.writeFile(path.join(control, 'lane-watch.log'), line + '\n');
  await writeJson(path.join(control, 'lane-watch-cursor.json'), { version: 1, seq: 1 });
  assert.equal(await w.closer.tick(), 'news_not_read');
  assert.equal(await w.asked(), false);
  await writeJson(path.join(control, 'lane-watch-cursor.json'), { version: 1, seq: 2 });
  // A refusal from the program list is kept for five minutes, so a busy PC is not listed every half minute.
  w.world.extra = [row(40, 31, 'python.exe')];
  assert.equal(await w.closer.tick(), 'program_running python.exe');
  w.world.extra = [];
  assert.equal(await w.closer.tick(), 'program_running python.exe');
  w.world.later += 300000;
  assert.equal(await w.closer.tick(), 'asked_omp_to_close');
  assert.equal(await w.asked(), true);
});

// A lane that was restored, or only looked at, has finished nothing since it was opened.
test('a lane that finished no task since it was opened stays open', async t => {
  const w = await closerWorld(t), later = () => Date.now() + 3600000;
  const closer = createAutoCloser({ home: w.home, root: w.root, sessionId: w.sessionId, sessionFile: w.sessionFile, cwd: w.cwd, store: w.store, wrapper: 20,
    child: () => 30, since: () => Date.now() + 1000, now: later, lane: async () => ({ name: 'alpha', others: true }), services: async () => null,
    programs: async () => lanePrograms([]), diagnostic: async () => ({ observedAt: later(), parentPid: 30, pid: 31, autoClose: 1, programs: [], console: onConsole(), idle: true, pendingMessages: false, activeState: null, supervisorClosed: false }) });
  assert.equal(await closer.tick(), 'no_task_since_it_was_opened');
});

// The part inside OMP: it has the last word, and a task sent in the meantime is never taken by a lane that is closing.
async function ompLane(t, on = true) {
  const base = await temp(t), cwd = path.join(base, 'work'), root = path.join(base, 'state'); await fs.mkdir(cwd); await initialize(root);
  const sessionId = crypto.randomUUID(), sessionFile = path.join(base, 'session.jsonl'), configFile = path.join(base, 'config.json');
  await saveRows(sessionFile, [{ type: 'session', version: 3, id: sessionId, cwd }, ...FINISHED]);
  await writeJson(configFile, { sessionId, cwd, root });
  const saved = process.env.OMP_BRIDGE_CONFIG; process.env.OMP_BRIDGE_CONFIG = configFile;
  const handlers = new Map(), state = { editor: '', jobs: [], idle: true, shutdowns: 0, key: null, approvals: [], programs: [], console: [1, 2], cycles: 'a', review: undefined, modes: {} }; let timer;
  const modes = () => Object.fromEntries(['goal', 'loop', 'plan'].map(mode => [mode, { status: state.modes[mode] ?? 'inactive' }]));
  const pi = { on: (name, fn) => handlers.set(name, fn), registerCommand: () => {}, sendUserMessage: async () => {} };
  const ctx = { agent: { kind: 'main' }, cwd, hasUI: true, ui: { notify: () => {}, getEditorText: () => state.editor, onTerminalInput: fn => { state.key = fn; return () => {}; } },
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile }, isIdle: () => state.idle, hasPendingMessages: () => false,
    shutdown: () => { state.shutdowns++; }, getAsyncJobSnapshot: () => ({ running: state.jobs }), getPendingToolApprovals: () => state.approvals,
    getPendingPlanReview: () => state.review, sessionModes: { getState: modes },
    setInterval: fn => (timer = fn, 1), clearTimer: () => { timer = undefined; } };
  delete globalThis[Symbol.for('pots.lane-programs')];
  const savedOn = process.env.OMP_BRIDGE_AUTO_CLOSE; if (on) process.env.OMP_BRIDGE_AUTO_CLOSE = '1'; else delete process.env.OMP_BRIDGE_AUTO_CLOSE;
  t.after(() => { if (savedOn === undefined) delete process.env.OMP_BRIDGE_AUTO_CLOSE; else process.env.OMP_BRIDGE_AUTO_CLOSE = savedOn; });
  createBridge(async () => 'omp/19.8.14', { closeWaitMs: 3000, processJob: async () => ({ list: () => state.programs, console: () => state.console, cycles: () => state.cycles }), beforeCloseCheck: () => state.meanwhile?.() })(pi);
  await handlers.get('session_start')({}, ctx);
  t.after(async () => { try { await handlers.get('session_shutdown')?.(); } finally { if (saved === undefined) delete process.env.OMP_BRIDGE_CONFIG; else process.env.OMP_BRIDGE_CONFIG = saved; } });
  const ask = async (extra = {}) => {
    const nonce = crypto.randomUUID();
    await writeJson(path.join(root, 'control', AUTO_CLOSE_REQUEST), { version: 1, nonce, at: Date.now(), waitMs: 60000, size: (await fs.stat(sessionFile)).size, console: [1, 2], helper: null, ...extra });
    const before = state.shutdowns;
    timer();
    // The check runs after whatever the lane is doing just then.
    for (let i = 0; i < 100 && state.shutdowns === before; i++) await new Promise(resolve => setTimeout(resolve, 20));
    return nonce;
  };
  const mark = () => fs.readFile(path.join(root, 'control', AUTO_CLOSE_MARK), 'utf8').then(JSON.parse, () => null);
  return { state, ask, mark, store: new Store({ sessionId, cwd, root }), sessionId, handlers, ctx, tick: () => timer() };
}

test('OMP closes itself only when it has nothing left and nobody has used the window', async t => {
  const h = await ompLane(t);
  const stays = async (why, extra) => { await h.ask(extra); assert.equal(h.state.shutdowns, 0, why); assert.equal(await h.mark(), null, why); };
  await new Promise(resolve => setTimeout(resolve, 3100));
  h.state.key('a'); await stays('a key was just pressed');
  await new Promise(resolve => setTimeout(resolve, 3100));
  h.state.editor = 'half a sentence'; await stays('text typed and not sent'); h.state.editor = '';
  h.state.jobs = [{ id: 'bg1' }]; await stays('a background job runs'); h.state.jobs = [];
  h.state.idle = false; await stays('OMP is working'); h.state.idle = true;
  h.state.approvals = [{}]; await stays('an approval is waiting'); h.state.approvals = [];
  h.state.programs = [4040]; await stays('a program it started still runs'); h.state.programs = null; await stays('its programs cannot be read'); h.state.programs = [];
  for (const mode of ['goal', 'loop', 'plan']) { h.state.modes = { [mode]: 'active' }; await stays(mode + ' mode'); } h.state.modes = {};
  h.state.review = {}; await stays('a plan review is waiting'); h.state.review = undefined;
  for (const gone of ['sessionModes', 'getPendingPlanReview', 'getPendingToolApprovals']) { const kept = h.ctx[gone]; delete h.ctx[gone]; await stays(gone + ' is not offered'); h.ctx[gone] = kept; }
  h.state.console = null; await stays('the window list cannot be read'); h.state.console = [1, 2, 3]; await stays('another program is on the window now'); h.state.console = [1, 2];
  // The Python helper was replaced, or has not been still for the whole wait.
  h.state.programs = [40]; await stays('a helper that was not in the request'); h.state.cycles = 'new'; await stays('a helper that only just became still', { helper: 40 });
  await new Promise(resolve => setTimeout(resolve, 3100));
  h.state.cycles = 'b'; await stays('the helper used the processor', { helper: 40 }); h.state.programs = [];
  // With nothing in the way the same lane does close, so each refusal above was the rule and not the harness.
  await h.ask();
  assert.equal(h.state.shutdowns, 1);
});

test('a task sent while the lane is closing stops the close, so it is not lost', async t => {
  const h = await ompLane(t);
  await new Promise(resolve => setTimeout(resolve, 3100));
  const sent = plan(h.sessionId); let arrived = false;
  h.state.meanwhile = async () => { arrived = true; await h.store.enqueue(sent); };
  await h.ask();
  for (let i = 0; i < 100 && !arrived; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(arrived, true);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(h.state.shutdowns, 0);
  assert.equal(await h.mark(), null);
});

test('an idle Python helper that was still for the whole wait does not keep OMP open', async t => {
  const h = await ompLane(t);
  h.state.programs = [40];
  await h.ask({ helper: 40 }); // the first look starts the count
  await new Promise(resolve => setTimeout(resolve, 3200));
  await h.ask({ helper: 40 });
  assert.equal(h.state.shutdowns, 1);
});
test('with the option off as the lane opened there is no job object and the lane never closes', async t => {
  const h = await ompLane(t, false);
  await new Promise(resolve => setTimeout(resolve, 3100));
  await h.ask();
  assert.equal(h.state.shutdowns, 0);
});
test('looking at a helper agent and back does not block closing for good', async t => {
  const h = await ompLane(t);
  const view = event => h.handlers.get('agent_view_changed')(event, h.ctx);
  view({ agentId: 'helper-1' });
  await new Promise(resolve => setTimeout(resolve, 3100));
  await h.ask(); assert.equal(h.state.shutdowns, 0, 'another view is open');
  view({ agentId: undefined });
  await h.ask(); assert.equal(h.state.shutdowns, 1);
});

// OMP keeps the close request, so the lane may not take work again.
test('a lane asked to close takes no task again, even when OMP has not ended after a minute', async t => {
  const h = await ompLane(t);
  await new Promise(resolve => setTimeout(resolve, 3100));
  await h.ask(); assert.equal(h.state.shutdowns, 1);
  await new Promise(resolve => setTimeout(resolve, 61000));
  const late = plan(h.sessionId); await h.store.enqueue(late); h.tick();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(await h.store.receipt(late.id), null);
  assert.ok(await h.mark());
});

test('OMP closes itself and leaves a mark when all is clear', async t => {
  const h = await ompLane(t);
  await new Promise(resolve => setTimeout(resolve, 3100));
  const nonce = await h.ask();
  assert.equal(h.state.shutdowns, 1);
  assert.equal((await h.mark()).nonce, nonce);
  // A task sent now is saved and not taken: the lane is closing.
  const late = plan(h.sessionId); await h.store.enqueue(late);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await h.store.receipt(late.id), null);
});

async function cliWorld(t) {
  const base = await temp(t), cwd = path.join(base, 'project'); await fs.mkdir(cwd);
  const root = path.join(base, 'install'); await fs.mkdir(root);
  const registry = path.join(root, 'connections'), lanes = {};
  const quiet = { stdout: () => {}, stderr: () => {}, locate: async () => process.execPath, detect: async () => 'omp/18.8.6' };
  for (const name of ['alpha', 'beta']) {
    const session = path.join(base, name + '.jsonl'), sessionId = crypto.randomUUID(), state = path.join(base, name + '-state');
    await saveRows(session, [{ type: 'session', version: 3, id: sessionId, cwd }]);
    assert.equal(await main(['setup', session, state], quiet), 0);
    await registerConnection(registry, name, state);
    lanes[name] = { session, sessionId, state };
  }
  const out = [], err = [];
  const deps = { ...quiet, stdout: text => out.push(text), stderr: text => err.push(text), managed: path.join(root, 'runtime', 'current'),
    watch: async () => ({ status: 'off', setChildPid() {}, stop: async () => {} }), launch: async () => 0, interactive: () => true, lease: async () => ({ held: [], unknown: [] }) };
  const run = async (args, over = {}) => { out.length = err.length = 0; const code = await main(args, { ...deps, ...over }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  return { base, root, registry, lanes, run };
}

test('pots lane auto-close turns the option on and off and sets the wait', async t => {
  const w = await cliWorld(t);
  assert.match((await w.run(['lane', 'auto-close'])).out, /is off/);
  assert.match((await w.run(['lane', 'auto-close', 'on'])).out, /for 60 minutes/);
  assert.match((await w.run(['lane', 'auto-close', 'on', '15'])).out, /for 15 minutes/);
  for (const bad of [['on', '14'], ['on', '0'], ['on', 'soon'], ['off', '5'], ['maybe']]) assert.equal((await w.run(['lane', 'auto-close', ...bad])).code, 2, bad.join(' '));
  assert.deepEqual(await readAutoClose(w.root), { enabled: true, minutes: 15 });
  assert.match((await w.run(['lane', 'auto-close', 'off'])).out, /is off/);
});

// The stand-in OMP takes the wrapper's request as the bridge does: its supervisor closes and it writes the mark. The wrapper asks
// again under a new number on every poll until a poll sees OMP closing, so the mark is written only after that. Without this the
// 20 ms test polls race the mark (the product polls every 30 seconds).
const closingOmp = () => {
  let leaving = false, seen = false;
  return {
    supervisorClosed() { seen ||= leaving; return leaving; },
    async take(root) {
      for (let i = 0; i < 500; i++) {
        const settled = seen, asked = await fs.readFile(path.join(root, 'control', AUTO_CLOSE_REQUEST), 'utf8').then(JSON.parse, () => null);
        if (asked && settled) { await writeJson(path.join(root, 'control', AUTO_CLOSE_MARK), { version: 1, nonce: asked.nonce, at: Date.now() }); return true; }
        leaving ||= Boolean(asked);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return false;
    },
  };
};

test('a lane closed by itself leaves the list, says how to come back, keeps a task sent to it, and is restored', async t => {
  const w = await cliWorld(t), lane = w.lanes.alpha, { store } = await loadSetup(lane.state);
  await saveRows(lane.session, [{ type: 'session', version: 3, id: lane.sessionId, cwd: path.join(w.base, 'project') }, ...FINISHED]);
  const old = new Date(Date.now() - 7200000);
  await writeAutoClose(w.root, { enabled: true, minutes: 15 });
  const omp = closingOmp();
  // Reading tools of an assistant answer the same before and after the close.
  const reader = createServer({ stateRoot: w.registry }), ask = (method, params, id) => reader.handle(JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }));
  await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }, 1); await ask('notifications/initialized');
  const read = async (name, args) => JSON.parse((await ask('tools/call', { name, arguments: { ...args, connection: 'alpha' } }, 2)).result.content[0].text);
  let done, listed;
  // The fake OMP accepts the wrapper's request and ends.
  const launch = async ({ onSpawn }) => {
    onSpawn(30, async () => false);
    await new Promise(resolve => setTimeout(resolve, 20));
    done = await ran(store, 'completed'); await fs.utimes(lane.session, old, old);
    await store.save({ ...await store.receipt(done), outcomes: [], taskSuccess: 'unverified', automaticReplay: false }); // as OMP writes it
    listed = await read('bridge_receipt', { id: done });
    later = 3600000; // an hour with nothing to do
    return await omp.take(lane.state) ? 0 : 1;
  };
  let later = 0;
  const clock = () => Date.now() + later;
  const closed = await w.run(['start', lane.state, '--confirm-offline', '--no-update'], { launch, closePollMs: 20, now: clock,
    closeChecks: { wrapper: 20, services: async () => null, programs: async () => lanePrograms([]),
      diagnostic: async () => ({ observedAt: clock(), parentPid: 30, pid: 31, autoClose: 1, programs: [], console: [10, 20, 30, 31], idle: true, pendingMessages: false, activeState: null, supervisorClosed: omp.supervisorClosed() }) } });
  assert.equal(closed.code, 0, closed.err);
  assert.match(closed.err, /Lane alpha had finished.*OMP was closed.*pots lane restore alpha/);
  // An automatic close does not push out the kept copies of the list.
  await assert.rejects(fs.access(path.join(w.registry, 'connections.json.bak1')), { code: 'ENOENT' });
  assert.deepEqual((await readConnections(w.registry)).connections.map(item => item.name), ['beta']);
  assert.deepEqual((await closedLanes(w.registry)).map(item => item.name), ['alpha']);
  assert.equal(listed.state, 'completed');
  assert.deepEqual(await read('bridge_receipt', { id: done }), listed, 'the result is still readable after the close');
  assert.equal((await read('bridge_status', {})).error, undefined);
  assert.match((await w.run(['lane', 'list'])).out, /Closed automatically[^\n]*pots lane restore[^\n]*\n  alpha: closed/);
  assert.match((await w.run(['lane', 'state', 'alpha'])).out, /alpha: closed because it had finished.*pots lane restore alpha/);
  // Every way of sending says so after saving the task; a command is refused before it is saved.
  const told = /was closed because it had finished\..*saved.*pots lane restore/, planFile = path.join(w.base, 'plan.json');
  await fs.writeFile(planFile, JSON.stringify(plan(lane.sessionId)));
  const before = (await store.ids()).length;
  for (const args of [['lane', 'send', 'alpha', 'next task'], ['queue', lane.state, 'x'], ['enqueue', path.join(lane.state, 'config.json'), planFile]]) { const r = await w.run(args); assert.equal(r.code, 3, args[0] + r.out + r.err); assert.match(r.err, told, args[0]); }
  assert.equal((await store.ids()).length, before + 3, 'the tasks are kept');
  for (const args of [['lane', 'command', 'alpha', '/compact'], ['command', lane.state, crypto.randomUUID(), '/compact']]) { const r = await w.run(args); assert.notEqual(r.code, 0, args.join(' ')); assert.match(r.err, /was closed because it had finished/, args.join(' ')); }
  assert.equal((await store.commandTickets()).length, 0);
  // An assistant's send is refused in the same words, not as a lane that does not exist.
  const server = createServer({ stateRoot: w.registry }), rpc = (method, params, id) => server.handle(JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }));
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } }, 1); await rpc('notifications/initialized');
  const refusedSend = await rpc('tools/call', { name: 'bridge_enqueue', arguments: { id: crypto.randomUUID(), prompt: 'x', connection: 'alpha' } }, 2);
  assert.match(JSON.parse(refusedSend.result.content[0].text).error, /Lane alpha was closed because it had finished.*pots lane restore alpha/);
  assert.equal((await store.ids()).length, before + 3);
  const restored = await w.run(['lane', 'restore', 'alpha']);
  assert.equal(restored.code, 0, restored.err);
  assert.deepEqual((await readConnections(w.registry)).connections.map(item => item.name), ['alpha', 'beta']);
  assert.deepEqual(await closedLanes(w.registry), []);
  assert.equal((await laneOverview(w.registry)).closed.length, 0);
  // Nothing is left that an earlier version's uninstall would not know.
  await assert.rejects(fs.access(path.join(w.root, 'auto-closed')), { code: 'ENOENT' });
});

// A task saved while OMP was closing is found once OMP has ended, and the lane opens again in the same window.
test('a task that arrives while the lane closes opens the lane again and keeps it on the list', async t => {
  const w = await cliWorld(t), lane = w.lanes.alpha, { store } = await loadSetup(lane.state);
  await saveRows(lane.session, [{ type: 'session', version: 3, id: lane.sessionId, cwd: path.join(w.base, 'project') }, ...FINISHED]);
  await writeAutoClose(w.root, { enabled: true, minutes: 15 });
  const old = new Date(Date.now() - 7200000), omp = closingOmp(), launches = [];
  let later = 0; const clock = () => Date.now() + later;
  const launch = async ({ onSpawn, args, env }) => {
    launches.push({ args, env });
    onSpawn(30, async () => false);
    if (launches.length > 1) return 0;
    await new Promise(resolve => setTimeout(resolve, 20));
    await ran(store, 'completed'); await fs.utimes(lane.session, old, old); later = 3600000;
    if (!await omp.take(lane.state)) return 1;
    await store.enqueue({ ...plan(lane.sessionId), expiresAt: clock() + 3600000 });
    return 0;
  };
  const done = await w.run(['start', lane.state, '--confirm-offline', '--no-update'], { launch, closePollMs: 20, now: clock,
    closeChecks: { wrapper: 20, services: async () => null, programs: async () => lanePrograms([]),
      diagnostic: async () => ({ observedAt: clock(), parentPid: 30, pid: 31, autoClose: 1, programs: [], console: onConsole(), idle: true, pendingMessages: false, activeState: null, supervisorClosed: omp.supervisorClosed() }) } });
  assert.equal(launches.length, 2, done.err);
  assert.ok(launches[0].args.includes('--resume') && launches[1].args.includes('--restore'));
  assert.equal(launches[0].env.OMP_BRIDGE_AUTO_CLOSE, '1');
  assert.match(done.err, /A task arrived while lane alpha was closing/);
  assert.deepEqual((await readConnections(w.registry)).connections.map(item => item.name), ['alpha', 'beta']);
  assert.deepEqual(await closedLanes(w.registry), []);
});

test('a lane whose window was simply closed by the owner is not taken off the list', async t => {
  const w = await cliWorld(t), lane = w.lanes.alpha;
  await writeAutoClose(w.root, { enabled: true, minutes: 15 });
  const done = await w.run(['start', lane.state, '--confirm-offline', '--no-update'], { launch: async () => 0 });
  assert.equal(done.code, 0, done.err);
  assert.equal((await readConnections(w.registry)).connections.length, 2);
  assert.doesNotMatch(done.err, /OMP was closed/);
});

test('turning the option off leaves no note of it behind, also for lanes that have ended', async t => {
  const w = await cliWorld(t), control = path.join(w.root, 'sessions', crypto.randomUUID(), 'control');
  await fs.mkdir(control, { recursive: true });
  for (const name of [AUTO_CLOSE_STATE, AUTO_CLOSE_REQUEST, AUTO_CLOSE_MARK, 'lane-watch.log']) await fs.writeFile(path.join(control, name), '{}');
  await writeAutoClose(w.root, { enabled: true, minutes: 15 });
  assert.equal((await w.run(['lane', 'auto-close', 'off'])).code, 0);
  // The closing mark stays: senders need it, and restoring the lane removes it.
  assert.deepEqual((await fs.readdir(control)).sort(), [AUTO_CLOSE_MARK, 'lane-watch.log'].sort());
  // A running lane also removes a request OMP once refused.
  const running = await closerWorld(t);
  await writeAutoClose(running.home, { enabled: false, minutes: 60 });
  for (const name of [AUTO_CLOSE_STATE, AUTO_CLOSE_REQUEST]) await fs.writeFile(path.join(running.root, 'control', name), '{}');
  assert.equal(await running.closer.tick(), 'off');
  for (const name of [AUTO_CLOSE_STATE, AUTO_CLOSE_REQUEST]) await assert.rejects(fs.access(path.join(running.root, 'control', name)), { code: 'ENOENT' }, name);
});
