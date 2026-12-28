import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { main } from '../src/cli.mjs';
import { identity, laneOverview } from '../src/connections.mjs';
import { planStepText, readJson, Store, writeJson } from '../src/control.mjs';
import { laneNotice, lanesStatus, NO_REPLY_MS, readRecovery, readSessionTail, RECOVERY_FILE, RECOVER_GAP_MS, STOP_WAIT_MS } from '../src/lane-status.mjs';
import { createLaneWatch, createWatchMachine, readNewWatchLines, refundRecovery, stepWatchMachine, validateWatchSettings } from '../src/lane-watch.mjs';
import { loadSetup } from '../src/setup.mjs';
import { laneChildCpu } from '../src/live.mjs';

const quiet = { stdout: () => {}, stderr: () => {}, locate: async () => process.execPath, detect: async () => 'omp/18.7.0' };
const T0 = 1800000000000, MINUTE = 60000, HOUR = 3600000;

// Session rows in the shapes OMP writes (taken from real lanes that stalled).
const iso = ms => new Date(ms).toISOString();
const message = (ms, role, extra = {}) => ({ type: 'message', id: crypto.randomUUID(), timestamp: iso(ms), message: { role, content: [], ...extra } });
const user = ms => message(ms, 'user');
const reply = (ms, stopReason = 'toolUse') => message(ms, 'assistant', { stopReason });
const rateLimited = (ms, over = {}) => message(ms, 'assistant', { stopReason: 'error', errorStatus: 429, completedAt: ms,
  errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error"}} retry-after-ms=3664000', ...over });
const start = (ms, toolName, toolCallId) => ({ type: 'custom', customType: 'tool_execution_start', timestamp: iso(ms), data: { toolCallId, toolName, startedAt: iso(ms), intent: 'x' } });
const result = (ms, toolCallId) => message(ms, 'toolResult', { toolCallId });
const usage = (ms, extra = {}) => ({ type: 'model_usage', timestamp: iso(ms), purpose: 'cache-warm', ...extra });
// What a restore writes into the session before anything else.
const restored = ms => [{ type: 'custom_message', customType: 'eval-state-context', content: 'x', display: false, timestamp: iso(ms) }, { type: 'custom', customType: 'session_activation', timestamp: iso(ms + 30) }];

async function sessionFile(t, rows) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pots-session-tail-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.jsonl');
  await fs.writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return file;
}
const tailOf = async (t, rows) => readSessionTail(await sessionFile(t, rows));

test('the session tail: a model error is found through the rows a restore writes after it, with the retry time the provider gave', async t => {
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1), result(T0 + 2, 'a'), rateLimited(T0 + 3000), ...restored(T0 + 9 * HOUR)]),
    { kind: 'error', at: T0 + 3000, reason: 'rate_limited', retryAt: T0 + 3000 + 3664000 });
  assert.deepEqual(await tailOf(t, [user(T0), rateLimited(T0 + 3000, { errorStatus: 500, errorMessage: 'overloaded' })]), { kind: 'error', at: T0 + 3000, reason: 'model_error' });
  assert.deepEqual(await tailOf(t, [user(T0), rateLimited(T0 + 3000, { errorMessage: '429 try later' })]), { kind: 'error', at: T0 + 3000, reason: 'rate_limited' });
  assert.equal(await tailOf(t, [user(T0), reply(T0 + 5000, 'stop')]), null, 'a normal end says nothing');
  assert.equal(await tailOf(t, [user(T0), reply(T0 + 5000, 'aborted'), usage(T0 + 6000)]), null, 'an interrupted turn says nothing');
});

test('the session tail: a typed message or a tool result with no reply is a wait; a message sent after an error is a wait, not an error', async t => {
  assert.deepEqual(await tailOf(t, [rateLimited(T0), usage(T0 + 1), user(T0 + 2000), usage(T0 + 2100)]), { kind: 'wait', at: T0 + 2000 });
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'bash', 'a'), result(T0 + 9000, 'a'), usage(T0 + 9100, { purpose: 'job-widget' })]), { kind: 'wait', at: T0 + 9000 });
});

test('the session tail: an unanswered ask is found, also after a restore ran it again, and also next to other tools', async t => {
  // A real restore: activation row, the "Previous OMP process exited" reply, then the same ask call runs again.
  const again = [{ type: 'custom', customType: 'session_activation', timestamp: iso(T0 + 8 * HOUR) }, reply(T0 + 8 * HOUR + 500, 'aborted'), start(T0 + 8 * HOUR + 700, 'ask', 'q1')];
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'ask', 'q1'), usage(T0 + HOUR), message(T0 + 2 * HOUR, 'toolResult', { toolCallId: 'q1', isError: true }), ...again]),
    { kind: 'ask', at: T0 + 8 * HOUR + 700 });
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'ask', 'q'), start(T0 + 1101, 'read', 'r'), result(T0 + 1200, 'r')]), { kind: 'ask', at: T0 + 1100 });
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'ask', 'q'), result(T0 + 9000, 'q')]), { kind: 'wait', at: T0 + 9000 }, 'answered');
});

test('the session tail keeps the start time of an open tool even when another tool finished', async t => {
  const opened = { kind: 'tool', at: T0 + 1100, tool: 'bash' };
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'bash', 'a')]), opened);
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'bash', 'a'), start(T0 + 1200, 'read', 'b'), result(T0 + 1300, 'b'), usage(T0 + 1400)]), opened);
});

test('the session tail: a very large bookkeeping row after the ask does not hide it', async t => {
  const big = usage(T0 + HOUR, { purpose: 'compaction:remote', completion: { text: 'x'.repeat(300000) } });
  assert.deepEqual(await tailOf(t, [user(T0), reply(T0 + 1000), start(T0 + 1100, 'ask', 'q'), big, usage(T0 + 2 * HOUR)]), { kind: 'ask', at: T0 + 1100 });
});

test('what a person is told: stopped only when idle, a question or a silent message only when busy and after the timeout', () => {
  const error = { kind: 'error', at: T0, reason: 'rate_limited', retryAt: T0 + HOUR }, ask = { kind: 'ask', at: T0 }, wait = { kind: 'wait', at: T0 };
  assert.deepEqual(laneNotice(false, error, T0 + 1), { kind: 'stopped', since: T0, reason: 'rate_limited', retryAt: T0 + HOUR });
  assert.equal(laneNotice(true, error, T0 + 1), null, 'OMP is still working (it may be retrying): not a stop');
  assert.deepEqual(laneNotice(true, ask, T0 + 1), { kind: 'question', since: T0 });
  assert.equal(laneNotice(false, ask, T0 + 1), null);
  assert.equal(laneNotice(true, wait, T0 + NO_REPLY_MS - 1), null);
  assert.deepEqual(laneNotice(true, wait, T0 + NO_REPLY_MS), { kind: 'silent', since: T0 });
  assert.equal(laneNotice(false, wait, T0 + NO_REPLY_MS), null);
  assert.equal(laneNotice(true, null, T0 + NO_REPLY_MS), null);
});

// One saved lane in a connections folder, with the lock a live OMP holds, the lane events it wrote and the rows of its saved session.
async function lane(t, { events = [], rows = [], running = true } = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-stop-error-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hub = path.join(dir, 'install', 'connections'); await fs.mkdir(hub, { recursive: true });
  const cwd = path.join(dir, 'project'); await fs.mkdir(cwd);
  const session = path.join(dir, 'lane.jsonl');
  await fs.writeFile(session, JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n');
  const state = path.join(dir, 'state');
  assert.equal(await main(['setup', session, state], quiet), 0);
  await fs.appendFile(session, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const loaded = await loadSetup(state), sessionId = loaded.store.config.sessionId;
  if (running) await fs.writeFile(loaded.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  const lines = events.map((row, i) => JSON.stringify({ version: 1, seq: i + 1, time: Date.now() - 10000 + i, pid: process.pid, sessionId, ...row }));
  await fs.writeFile(path.join(state, 'control', 'lane-events.jsonl'), lines.join('\n') + '\n');
  await fs.writeFile(path.join(hub, 'connections.json'), JSON.stringify({ version: 1, connections: [{ name: 'lane-a', root: state, binding: identity(loaded) }] }) + '\n');
  return { dir, hub, state, loaded, session, sessionId, row: { name: 'lane-a', loaded } };
}
const idle = { event: 'idle', reason: 'native_idle' }, busy = { event: 'busy', reason: 'native_busy' };
const listed = async f => (await laneOverview(f.hub)).lanes[0].state;

test('lane list: a lane stopped by a rate limit says so with the local time to try again, then that it is ready to retry', async t => {
  const now = Date.now();
  const waiting = await lane(t, { events: [idle], rows: [user(now - 5 * MINUTE), rateLimited(now - 60000)] });
  assert.match(await listed(waiting), /^stopped by a rate limit; try again after (\w{3} \d{1,2} at )?\d{1,2}:\d\d [ap]m \(the lane's local time\)$/);
  const over = await lane(t, { events: [idle], rows: [user(now - 3 * HOUR), rateLimited(now - 2 * HOUR)] });
  assert.equal(await listed(over), 'stopped by a rate limit; ready to retry: run pots lane retry lane-a');
});

test('lane list: a restored lane whose last reply was a rate limit still says it is stopped (the restore wrote nothing but bookkeeping)', async t => {
  const now = Date.now();
  const f = await lane(t, { events: [idle], rows: [user(now - 12 * HOUR), rateLimited(now - 10 * HOUR), ...restored(now - 5 * MINUTE)] });
  assert.equal(await listed(f), 'stopped by a rate limit; ready to retry: run pots lane retry lane-a');
  const status = (await lanesStatus([f.row])).lanes[0];
  assert.equal(status.status, 'idle', 'the busy/idle status is OMP\'s own and is not changed');
  assert.equal(status.notice.kind, 'stopped'); assert.equal(status.notice.ready, true); assert.equal(status.needsAttention, true);
});

test('lane list: a lane waiting for an answer to a question says so, with when it was asked, instead of busy', async t => {
  const now = Date.now();
  const f = await lane(t, { events: [busy], rows: [user(now - HOUR), reply(now - 30 * MINUTE), start(now - 20 * MINUTE, 'ask', 'q'), usage(now - 10 * MINUTE)] });
  // The words add the date when the time is not today (just after midnight, 20 minutes ago is yesterday), so the date is optional here.
  assert.match(await listed(f), /^waiting for your answer to a question \(asked (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d\d [ap]m, the lane's local time\); answer or cancel it in the lane's window, because restoring the lane would ask it again$/);
  const status = (await lanesStatus([f.row])).lanes[0];
  assert.equal(status.status, 'busy'); assert.equal(status.notice.kind, 'question'); assert.equal(status.needsAttention, true);
});

test('lane list: a message that nothing answered says not responding after the timeout, but a running tool or a recent message does not', async t => {
  const now = Date.now();
  const silent = await lane(t, { events: [busy], rows: [reply(now - HOUR, 'stop'), user(now - 2 * NO_REPLY_MS)] });
  // The words add the date when the time is not today (just after midnight, 10 minutes ago is yesterday), so the date is optional here.
  assert.match(await listed(silent), /^not responding: no reply to a message since (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d\d [ap]m \(the lane's local time\); if it does not recover by itself, close its window \(this stops any tool still running\), then run pots lane restore lane-a$/);
  for (const rows of [[user(now - 20 * MINUTE), reply(now - 19 * MINUTE), start(now - 19 * MINUTE, 'bash', 'a')], [user(now - 60000)], [user(now - 30 * MINUTE), reply(now - 29 * MINUTE, 'stop')]]) {
    assert.equal(await listed(await lane(t, { events: [busy], rows })), 'running');
  }
  assert.equal(await listed(await lane(t, { events: [idle], rows: [reply(now - HOUR, 'stop')] })), 'running', 'a lane that simply finished is not flagged');
});

test('a lane that is not running is never flagged from an old session', async t => {
  const now = Date.now();
  const closed = await lane(t, { events: [idle], running: false, rows: [user(now - 3 * HOUR), rateLimited(now - 2 * HOUR)] });
  assert.equal((await lanesStatus([closed.row])).lanes[0].notice, undefined);
  assert.equal(await listed(closed), 'stopped less than 2 hours ago');
});

test('pots lane retry sends nothing while the limit runs or when the lane waits for a question, and one "continue" once it is over', async t => {
  const now = Date.now(), out = [], err = [];
  const run = async (f, argv = ['lane', 'retry', 'lane-a']) => {
    out.length = 0; err.length = 0;
    return main(argv, { ...quiet, managed: path.join(f.dir, 'install', 'runtime', 'current'), stdout: x => out.push(x), stderr: x => err.push(x) });
  };
  const waiting = await lane(t, { events: [idle], rows: [user(now - 5 * MINUTE), rateLimited(now - 60000)] });
  assert.equal(await run(waiting), 1);
  assert.match(err.join(''), /try again after .* Nothing was sent\./); assert.deepEqual(await waiting.loaded.store.ids(), []);
  const asking = await lane(t, { events: [busy], rows: [user(now - HOUR), reply(now - 30 * MINUTE), start(now - 20 * MINUTE, 'ask', 'q')] });
  assert.equal(await run(asking), 1);
  assert.match(err.join(''), /waiting for your answer to a question.* Nothing was sent\./); assert.deepEqual(await asking.loaded.store.ids(), []);
  const plain = await lane(t, { events: [idle], rows: [reply(now - HOUR, 'stop')] });
  assert.equal(await run(plain), 1);
  assert.match(err.join(''), /did not stop because of an error, so nothing was sent/);
  const closed = await lane(t, { events: [idle], running: false, rows: [user(now - 3 * HOUR), rateLimited(now - 2 * HOUR)] });
  assert.equal(await run(closed), 1);
  assert.match(err.join(''), /is not running, so nothing was sent\. Next: run pots lane restore lane-a/);
  const ready = await lane(t, { events: [idle], rows: [user(now - 12 * HOUR), rateLimited(now - 10 * HOUR), ...restored(now - 5 * MINUTE)] });
  assert.equal(await run(ready), 0);
  const [id] = await ready.loaded.store.ids();
  assert.equal((await readJson(ready.loaded.store.file('plans', id))).steps[0].prompt, 'continue');
  const blocked = await lane(t, { events: [idle], rows: [user(now - 3 * HOUR), rateLimited(now - 2 * HOUR)] });
  await blocked.loaded.store.requestCommand(crypto.randomUUID(), '/model test-model');
  assert.equal(await run(blocked), 1);
  assert.match(err.join(''), /model switch not verified; task not sent/);
  assert.deepEqual(await blocked.loaded.store.ids(), []);
});

test('the watcher says stopped (not idle) after a model error, and says once when a lane waits for an answer or a message got no reply', () => {
  const m = createWatchMachine({ idleMs: 10000 }), idleSignal = { kind: 'idle', time: T0, pid: 7 }, busySignal = { kind: 'busy', time: T0 + 20000, pid: 7 };
  const error = { kind: 'error', at: T0 - 1000, reason: 'rate_limited', retryAt: T0 + 3664000 };
  assert.deepEqual(stepWatchMachine(m, { now: T0, signal: idleSignal, tail: error }), []);
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 10000, signal: idleSignal, tail: error }),
    [{ kind: 'STOPPED', fields: { pid: 7, since: iso(T0), reason: 'rate_limited', retry: iso(T0 + 3664000), src: 'events' } }]);
  assert.equal(m.flag, 'stopped_by_error');
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 20000, signal: busySignal, tail: null }).map(line => line.kind), ['BUSY']);
  assert.equal(m.flag, null);
  // A question: said once, again for the next question; cleared when the lane works again.
  const ask = { kind: 'ask', at: T0 + 21000 };
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 30000, signal: busySignal, tail: ask }), [{ kind: 'QUESTION', fields: { pid: 7, since: iso(T0 + 21000) } }]);
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 35000, signal: busySignal, tail: ask }), []);
  assert.equal(m.flag, 'waiting_for_answer');
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 36000, signal: busySignal, tail: undefined }), [], 'a session that could not be read changes nothing');
  assert.equal(m.flag, 'waiting_for_answer');
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 40000, signal: busySignal, tail: null }), []);
  assert.equal(m.flag, null);
  // A message nobody answered.
  const wait = { kind: 'wait', at: T0 + 41000 };
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 41000 + NO_REPLY_MS - 1, signal: busySignal, tail: wait }), []);
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 41000 + NO_REPLY_MS, signal: busySignal, tail: wait }), [{ kind: 'NOTRESPONDING', fields: { pid: 7, since: iso(T0 + 41000) } }]);
  assert.equal(m.flag, 'not_responding');
  assert.deepEqual(stepWatchMachine(m, { now: T0 + 50000 + NO_REPLY_MS, signal: busySignal, tail: wait }), []);
});

// A lane with the given events and saved session, watched at `now`; returns what the coordinator would be shown (BUSY, IDLE and GONE lines left out).
async function shownFor(t, { signal, rows, now = T0 + HOUR }) {
  const f = await lane(t, { running: false }), clock = { t: now - 10000 };
  await fs.appendFile(f.session, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const watch = createLaneWatch({ root: f.state, sessionId: f.sessionId, sessionFile: f.session, now: () => clock.t, ompLogFolder: path.join(f.dir, 'nologs'),
    settings: validateWatchSettings({ resultFolders: [path.join(f.dir, 'project')], idleMs: 2000 }) });
  // Events older than the watcher do not count, so the lane's state is written just after it started.
  await fs.writeFile(path.join(f.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: clock.t + 1000, pid: 4242, sessionId: f.sessionId, event: signal, reason: 'native_' + signal }) + '\n');
  await watch.start(); clock.t = now; await watch.tick(); await watch.stop();
  return (await readNewWatchLines([f.row], { alive: () => true, now: () => now })).lines.filter(line => !/ (BUSY|IDLE|GONE) /.test(line));
}

test('the watcher shows a rate limit as stopped, in plain words, with the time to try again', async t => {
  const lines = await shownFor(t, { signal: 'idle', rows: [user(T0), rateLimited(T0 + 1000)], now: T0 + 30 * MINUTE });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^lane-a \S+ \d+ STOPPED pid=4242 since=\S+ reason=rate_limited retry=\S+ src=events - stopped by a rate limit; try again after .* \(the lane's local time\)$/);
  const after = await shownFor(t, { signal: 'idle', rows: [user(T0), rateLimited(T0 + 1000), ...restored(T0 + 9 * HOUR)], now: T0 + 9 * HOUR + MINUTE });
  assert.match(after[0], / STOPPED .* - stopped by a rate limit; ready to retry: run pots lane retry lane-a$/);
  assert.deepEqual(await shownFor(t, { signal: 'idle', rows: [user(T0), reply(T0 + 1000, 'stop')] }), [], 'a lane that finished normally is only idle');
});

test('lane list and status: the watcher\'s not responding over an unfinished step is said as waiting, with no restart promise; without an open step the words stay', async t => {
  const now = Date.now(), since = now - 40 * MINUTE;
  const judged = async rows => {
    const f = await lane(t, { events: [busy], rows });
    await writeJson(path.join(f.state, 'control', 'lane-watch-state.json'), { version: 1, updatedAt: Date.now(), state: 'not_responding', since, pid: process.pid,
      source: 'events', watcherPid: process.pid, startedAt: since, lastSeq: 1, pollMs: 5000, idleMs: 8000, lastResult: null, error: null });
    return f;
  };
  const open = await judged([user(since - MINUTE), reply(since - 1000), start(since, 'bash', 'a')]);
  const words = /^waiting since (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d\d [ap]m \(the lane's local time\) on a step that has not finished; close its window only if that step should have ended, because closing stops it \(then run pots lane restore lane-a\)$/;
  assert.match(await listed(open), words);
  const status = (await lanesStatus([open.row])).lanes[0];
  assert.match(status.notice.text, words);
  assert.equal(status.needsAttention, true);
  // The watcher's line said a program was using CPU: the views say the same, also while the step is open.
  await fs.writeFile(path.join(open.state, 'control', 'lane-watch.log'), `${iso(now)} 1 NOTRESPONDING pid=${process.pid} since=${iso(since)} tools=busy\n`);
  assert.match(await listed(open), /^waiting since .*: a program it started was using CPU when this was flagged, so it may still be working; it is not restarted while that goes on$/);
  const unanswered = await judged([reply(since - MINUTE, 'stop'), user(since)]);
  assert.match(await listed(unanswered), /^not responding: no reply to a message since /);
  // The step returned but a program is still using CPU: only the watcher's own line says so.
  await fs.writeFile(path.join(unanswered.state, 'control', 'lane-watch.log'), `${iso(now)} 1 NOTRESPONDING pid=${process.pid} since=${iso(since)} tools=busy\n`);
  assert.match(await listed(unanswered), /^waiting since .*: a program it started was using CPU when this was flagged, so it may still be working; it is not restarted while that goes on$/);
});

test('the watcher says a lane is waiting for a question, and not responding for an unanswered message, in plain words', async t => {
  const asked = await shownFor(t, { signal: 'busy', rows: [user(T0), reply(T0 + 1000), start(T0 + 1100, 'ask', 'q'), usage(T0 + 2000)] });
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^lane-a \S+ \d+ QUESTION pid=4242 since=\d{4}-\S+ - waiting for your answer to a question \(asked .*\)/);
  const silent = await shownFor(t, { signal: 'busy', rows: [reply(T0, 'stop'), user(T0 + 1000), usage(T0 + 2000)] });
  assert.equal(silent.length, 1);
  assert.match(silent[0], /^lane-a \S+ \d+ NOTRESPONDING pid=4242 since=\S+ - not responding: .* run pots lane restore lane-a$/);
  const step = await shownFor(t, { signal: 'busy', rows: [user(T0), reply(T0 + 1000), start(T0 + 1100, 'bash', 'a')] });
  assert.equal(step.length, 1);
  assert.match(step[0], /^lane-a \S+ \d+ NOTRESPONDING pid=4242 since=\S+ tools=open - waiting since .* \(the lane's local time\) on a step that has not finished; close its window only if that step should have ended, because closing stops it \(then run pots lane restore lane-a\); it is not restarted by itself while the step is unfinished$/);
});

test('the watcher stays quiet for a recent message, an answered one, or a tool that is still running', async t => {
  const now = T0 + HOUR;
  assert.deepEqual(await shownFor(t, { signal: 'busy', rows: [user(now - 60000)], now }), [], 'not old enough');
  assert.deepEqual(await shownFor(t, { signal: 'busy', rows: [user(T0), reply(T0 + 5000)], now }), [], 'answered');
  assert.deepEqual(await shownFor(t, { signal: 'busy', rows: [user(now - 6 * MINUTE), reply(now - 6 * MINUTE + 100), start(now - 6 * MINUTE + 200, 'bash', 'a')], now }), [], 'a test run is going');
});

// ---- Automatic recovery ----------------------------------------------------------------
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const busySignal = { kind: 'busy', time: T0, pid: 7 }, idleSignal = { kind: 'idle', time: T0, pid: 7 };
// Steps a lane the watcher may recover and shows each line as KIND or KIND<count>.
const stepper = (m, base) => (now, over = {}) => stepWatchMachine(m, { now, canAct: true, quietSince: T0, ...base, ...over }).map(row => row.kind + (row.fields.count ?? ''));

test('recovery of a lane that does not answer: one try after the timeout, at most 3 tries 10 minutes apart, then only the owner line, once', () => {
  const step = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: { kind: 'wait', at: T0 } });
  assert.deepEqual(step(T0 + NO_REPLY_MS - 1), []);
  assert.deepEqual(step(T0 + NO_REPLY_MS), ['NOTRESPONDING', 'RECOVER1']);
  assert.deepEqual(step(T0 + NO_REPLY_MS + 9 * MINUTE), [], 'too soon after the last try');
  assert.deepEqual(step(T0 + NO_REPLY_MS + 10 * MINUTE), ['RECOVER2']);
  assert.deepEqual(step(T0 + NO_REPLY_MS + 20 * MINUTE), ['RECOVER3']);
  assert.deepEqual(step(T0 + NO_REPLY_MS + 29 * MINUTE), [], 'the owner line also waits for the last try to have had its time');
  assert.deepEqual(step(T0 + NO_REPLY_MS + 30 * MINUTE), ['OWNERNEEDED3']);
  assert.deepEqual(step(T0 + NO_REPLY_MS + 40 * MINUTE), [], 'nothing more, ever, for this stall');
  assert.deepEqual(step(T0 + 10 * HOUR), []);
});

test('an open tool stays quiet past five minutes, is reported when its grace ends and is never restarted', () => {
  const workGraceMs = 30 * MINUTE;
  const step = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: { kind: 'tool', at: T0 }, workGraceMs });
  assert.deepEqual(step(T0 + NO_REPLY_MS), []);
  assert.deepEqual(step(T0 + workGraceMs - 1), []);
  assert.deepEqual(step(T0 + workGraceMs), ['NOTRESPONDING']);
  assert.deepEqual(step(T0 + 3 * workGraceMs), []);
});

// A lane in one long tool call, watched once a minute. The real sampler reads a stand-in Windows process list: the started OMP,
// the OMP it starts (its screen uses CPU all the time) and the tool that one runs.
async function longTool(t, inner = 'omp.exe') {
  const begin = Date.now(), clock = { t: begin }, calls = [], pid = process.pid;
  const run = { minute: 0, toolCpu: 0, toolWorks: false, unmeasured: false, calls };
  const f = await lane(t, { rows: [user(begin), reply(begin + 1), start(begin + 2, 'bash', 'a')] });
  // Under another program name, only the bridge's snapshot says which process is OMP itself.
  if (inner !== 'omp.exe') await writeJson(path.join(f.state, 'control', 'dispatch-diagnostic.json'), { version: 1, observedAt: begin, supervisorClosed: false, supervisorLockHeld: true, pid: pid + 1, parentPid: pid });
  const exec = (file, args, options, respond) => run.unmeasured ? respond(new Error('timed out'), '') : respond(null, JSON.stringify([
    { id: pid, parent: 0, born: 10, name: 'omp.exe', cpu: 0 },
    { id: pid + 1, parent: pid, born: 11, name: inner, cpu: run.minute * 1e7 },
    { id: pid + 2, parent: pid + 1, born: 12, name: 'node.exe', cpu: run.toolCpu }]));
  const watch = createLaneWatch({ root: f.state, sessionId: f.sessionId, sessionFile: f.session, now: () => clock.t,
    readEvents: async () => [{ ...busy, time: begin, pid }], sampleCpu: child => laneChildCpu(child, { exec }),
    // Only the test's own ticks run: the watcher's real 5 s poll would land between two stand-in minutes and date a change early.
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
    settings: validateWatchSettings({ workGraceMs: 30 * MINUTE }), recover: async action => { calls.push(action); return { ok: false }; } });
  watch.setChildPid(pid); await watch.start(); t.after(() => watch.stop());
  run.until = async minute => {
    while (run.minute < minute) {
      run.minute++; if (run.toolWorks) run.toolCpu += 1e7;
      clock.t = begin + run.minute * MINUTE; await watch.tick();
    }
  };
  // The tool's result arrives: from here on the lane waits for the model, not for a tool.
  run.answered = () => fs.appendFile(f.session, JSON.stringify(result(clock.t, 'a')) + '\n');
  run.shown = async () => (await readNewWatchLines([f.row], { alive: () => true, now: () => clock.t })).lines.filter(line => / (NOTRESPONDING|RECOVER) /.test(line));
  return run;
}

test('a lane whose tool has not finished is only reported, never restarted, busy or waiting; a lane stuck after the tool returned is restarted', { skip: process.platform !== 'win32' }, async t => {
  const run = await longTool(t);
  run.toolWorks = true;
  await run.until(90);
  assert.deepEqual(run.calls, []);
  const said = await run.shown();
  assert.equal(said.length, 1);
  assert.match(said[0], / NOTRESPONDING pid=\d+ since=\S+ tools=busy - waiting since .* \(the lane's local time\): a program it started was using CPU when this was flagged, so it may still be working; it is not restarted while that goes on$/);
  run.toolWorks = false;
  await run.until(200);
  assert.deepEqual(run.calls, [], 'a tool that waits without using CPU is not a stuck lane');
  await run.answered();
  // OMP itself keeps using CPU, so the lane gets the full grace again before it is judged stuck.
  await run.until(229);
  assert.deepEqual(run.calls, []);
  await run.until(236);
  assert.deepEqual(run.calls, ['restart']);
});

test('a lane where only OMP itself uses CPU is restarted once no tool is open; one whose processes cannot be measured is not', { skip: process.platform !== 'win32' }, async t => {
  const stuck = await longTool(t);
  await stuck.until(29);
  assert.deepEqual(stuck.calls, []);
  await stuck.until(31); // the call began 2 ms after minute 0
  assert.match((await stuck.shown())[0], / NOTRESPONDING pid=\d+ since=\S+ tools=open - waiting since .*not restarted by itself while the step is unfinished$/);
  await stuck.answered();
  await stuck.until(67);
  assert.deepEqual(stuck.calls, ['restart']);
  const shim = await longTool(t, 'bun.exe');
  await shim.until(31);
  assert.match((await shim.shown())[0], / tools=open /);
  await shim.answered();
  await shim.until(67);
  assert.deepEqual(shim.calls, ['restart']);
  const blind = await longTool(t);
  await blind.until(20);
  blind.unmeasured = true;
  await blind.until(60);
  assert.deepEqual(blind.calls, []);
  const said = await blind.shown();
  assert.equal(said.length, 1);
  assert.match(said[0], / NOTRESPONDING pid=\d+ since=\S+ tools=open - waiting since /);
  await blind.answered();
  blind.unmeasured = true;
  await blind.until(110);
  assert.deepEqual(blind.calls, []);
  blind.unmeasured = false;
  await blind.until(116);
  assert.deepEqual(blind.calls, ['restart']);
});

test('recovery of a stopped lane waits for the provider\'s retry time, or a fixed wait when none was given, and counts its tries the same way', () => {
  const rate = stepper(createWatchMachine({ idleMs: 10000 }), { signal: idleSignal });
  const limited = { kind: 'error', at: T0 - 1000, reason: 'rate_limited', retryAt: T0 + HOUR };
  assert.deepEqual(rate(T0, { tail: limited }), []);
  assert.deepEqual(rate(T0 + 10000, { tail: limited }), ['STOPPED']);
  assert.deepEqual(rate(T0 + HOUR - 1, { tail: undefined }), [], 'the limit still runs');
  assert.deepEqual(rate(T0 + HOUR, { tail: undefined }), ['RECOVER1']);
  assert.deepEqual(rate(T0 + HOUR + MINUTE, { tail: undefined }), []);
  assert.deepEqual(rate(T0 + HOUR + 10 * MINUTE, { tail: undefined }), ['RECOVER2']);
  const plain = stepper(createWatchMachine({ idleMs: 10000 }), { signal: idleSignal });
  const failed = { kind: 'error', at: T0, reason: 'model_error' };
  assert.deepEqual(plain(T0 + 10000, { tail: failed }), ['STOPPED']);
  assert.deepEqual(plain(T0 + STOP_WAIT_MS - 1, { tail: undefined }), []);
  assert.deepEqual(plain(T0 + STOP_WAIT_MS, { tail: undefined }), ['RECOVER1']);
});

test('nothing is recovered while the saved session is still growing, for a question, for a lane that finished normally, or when the watcher may not act', () => {
  const wait = { kind: 'wait', at: T0 }, grown = T0 + NO_REPLY_MS - 1000;
  const growing = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: wait, quietSince: grown });
  assert.deepEqual(growing(T0 + NO_REPLY_MS), ['NOTRESPONDING'], 'said, not acted on: the session grew a second ago');
  assert.deepEqual(growing(grown + NO_REPLY_MS - 1), []);
  assert.deepEqual(growing(grown + NO_REPLY_MS), ['RECOVER1']);
  const asking = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: { kind: 'ask', at: T0 } });
  assert.deepEqual(asking(T0 + HOUR), ['QUESTION']);
  assert.deepEqual(asking(T0 + 10 * HOUR), [], 'a question is only shown: restoring it would ask the same question again');
  const done = stepper(createWatchMachine({ idleMs: 10000 }), { signal: idleSignal, tail: null });
  assert.deepEqual(done(T0 + 10000), ['IDLE']);
  assert.deepEqual(done(T0 + 10 * HOUR), []);
  const bound = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: wait, canAct: false });
  assert.deepEqual(bound(T0 + HOUR), ['NOTRESPONDING'], 'a lane that cannot recover itself is only reported');
  assert.deepEqual(bound(T0 + 5 * HOUR), []);
});

test('the tries of a stall start again only after real progress, not after the idle row a restore writes', () => {
  const m = createWatchMachine({ idleMs: 10000 });
  m.recover.count = 2;
  stepWatchMachine(m, { now: T0, signal: idleSignal, tail: { kind: 'wait', at: T0 } });
  stepWatchMachine(m, { now: T0 + 10000, signal: idleSignal, tail: { kind: 'wait', at: T0 } });
  assert.equal(m.recover.count, 2, 'a restored lane that went idle with its message still unanswered');
  stepWatchMachine(m, { now: T0 + 20000, signal: { kind: 'busy', time: T0 + 15000, pid: 7 }, tail: null });
  assert.equal(m.recover.count, 0, 'a reply');
});

// A lane watched by a real watcher over real files, with a fake recovery. Times follow the real clock, so lane list and status read the same files.
async function recovered(t, { rows, recover, signal = 'idle', before }) {
  const begin = Date.now(), clock = { t: begin }, f = await lane(t, { rows });
  await before?.(f);
  const watch = createLaneWatch({ root: f.state, sessionId: f.sessionId, sessionFile: f.session, now: () => clock.t, ompLogFolder: path.join(f.dir, 'nologs'), recover,
    settings: validateWatchSettings({ resultFolders: [path.join(f.dir, 'project')], idleMs: 2000 }) });
  await fs.writeFile(path.join(f.state, 'control', 'lane-events.jsonl'), JSON.stringify({ version: 1, seq: 1, time: begin + 1000, pid: process.pid, sessionId: f.sessionId, event: signal, reason: 'native_' + signal }) + '\n');
  await watch.start(); clock.t = begin + (signal === 'busy' ? NO_REPLY_MS : 0) + 10000; await watch.tick(); await watch.stop();
  return { f, lines: (await readNewWatchLines([f.row], { alive: () => true, now: () => clock.t })).lines.filter(line => !/ (BUSY|IDLE|GONE) /.test(line)) };
}
const longAgo = () => { const now = Date.now(); return [user(now - 3 * HOUR), rateLimited(now - 2 * HOUR)]; };

test('every automatic action is one plain line in the lane log, and shows in lane list and the status tools', async t => {
  const calls = [];
  const { f, lines } = await recovered(t, { rows: longAgo(), recover: async action => { calls.push(action); return { ok: true }; } });
  assert.deepEqual(calls, ['continue']);
  assert.equal(lines.length, 2);
  assert.match(lines[0], / STOPPED .* - stopped by a rate limit; ready to retry/);
  assert.match(lines[1], /^lane-a \S+ \d+ RECOVER action=continue count=1 since=\S+ - recovering by itself: asking it to continue \(try 1 of 3\)$/);
  assert.match(await listed(f), /^stopped by a rate limit; ready to retry: run pots lane retry lane-a \(last automatic recovery: asked it to continue at \S+ [ap]m \(the lane's local time\), try 1 of 3\)$/);
  const status = (await lanesStatus([f.row])).lanes[0];
  assert.equal(status.recovery.action, 'continue'); assert.equal(status.recovery.count, 1); assert.equal(status.recovery.ok, true);
  assert.match(status.recovery.text, /^last automatic recovery: asked it to continue at /);
});

test('a recovery that throws is said so and still counts as a try; a watcher without the means only reports', async t => {
  const failing = await recovered(t, { rows: longAgo(), recover: async () => { throw new Error('private detail'); } });
  assert.ok(failing.lines.some(line => / ERROR reason=recover step=exception$/.test(line)), failing.lines.join('\n'));
  assert.equal(failing.lines.join('\n').includes('private detail'), false);
  assert.equal((await readRecovery(failing.f.state)).ok, false);
  assert.match(await listed(failing.f), /last automatic recovery: could not ask the lane to continue .*try 1 of 3\)$/);
  const restart = await recovered(t, { rows: [user(Date.now() - HOUR)], signal: 'busy', recover: async () => ({ ok: false }) });
  assert.match((await lanesStatus([restart.f.row])).lanes[0].recovery.text, /could not restart the lane and confirm/);
  const bare = await recovered(t, { rows: longAgo() });
  assert.equal(bare.lines.length, 1); assert.match(bare.lines[0], / STOPPED /);
  assert.equal(await readRecovery(bare.f.state), null);
  assert.equal((await lanesStatus([bare.f.row])).lanes[0].recovery, undefined);
});

test('a recovery held back by a waiting command is given back: no error line and no failed try on record', async t => {
  const calls = [];
  const { f, lines } = await recovered(t, { rows: longAgo(), recover: async action => { calls.push(action); return { ok: false, held: true }; } });
  assert.deepEqual(calls, ['continue'], 'the watcher asked once');
  assert.equal(lines.some(line => / ERROR /.test(line)), false, lines.join('\n'));
  assert.equal(await readRecovery(f.state), null);
  const m = createWatchMachine({ idleMs: 10000 });
  m.recover.count = 2; refundRecovery(m); refundRecovery(m); refundRecovery(m);
  assert.equal(m.recover.count, 0, 'a try is given back, never below none');
});

test('nothing is recovered while the lane works on a command it accepted', async t => {
  const calls = [], id = crypto.randomUUID();
  const accepted = async f => {
    const now = Date.now();
    await writeJson(path.join(f.state, 'control', `command-${id}.json`), { version: 2, id, sessionId: f.sessionId, command: '/compact', createdAt: now, seq: 1, expiresAt: now + HOUR }, true);
    await writeJson(path.join(f.state, 'control', `command-${id}.receipt.json`), { version: 1, id, sessionId: f.sessionId, state: 'dispatching', updatedAt: now }, true);
  };
  const running = await recovered(t, { rows: longAgo(), recover: async action => { calls.push(action); return { ok: true }; }, before: accepted });
  assert.deepEqual(calls, [], 'the lane is busy with a command, not stalled');
  assert.equal(running.lines.some(line => / RECOVER /.test(line)), false);
  const free = await recovered(t, { rows: longAgo(), recover: async action => { calls.push(action); return { ok: true }; } });
  assert.deepEqual(calls, ['continue'], 'a lane with no command running is recovered as before');
  assert.equal(free.lines.some(line => / RECOVER /.test(line)), true);
});

test('when the tries are used up the lane says the owner is needed, and the status gets a new event id', async t => {
  const now = Date.now();
  const f = await lane(t, { events: [busy], rows: [reply(now - HOUR, 'stop'), user(now - 2 * NO_REPLY_MS)] });
  const before = (await lanesStatus([f.row])).lanes[0];
  await writeJson(path.join(f.state, 'control', RECOVERY_FILE), { version: 1, at: now - MINUTE, action: 'restart', count: 3, ok: true, ownerNeeded: true });
  const after = (await lanesStatus([f.row])).lanes[0];
  assert.equal(after.recovery.ownerNeeded, true); assert.notEqual(after.eventId, before.eventId);
  assert.match(await listed(f), /not responding: .*\(automatic recovery stopped after 3 tries, the last at \S+ [ap]m \(the lane's local time\); the owner is needed\)$/);
});

test('an activation-only restore uses the remaining tries and asks the owner even without new busy events', async t => {
  const begin = Date.now() - NO_REPLY_MS - 3 * RECOVER_GAP_MS, clock = { t: begin };
  const f = await lane(t, { rows: [user(begin)], events: [] }), calls = [];
  const append = rows => fs.appendFile(f.session, rows.map(row => JSON.stringify(row) + '\n').join(''));
  const watch = createLaneWatch({ root: f.state, sessionId: f.sessionId, sessionFile: f.session, now: () => clock.t,
    readEvents: async () => [{ ...busy, time: begin, pid: 4242 }, { ...idle, time: begin + NO_REPLY_MS, pid: process.pid }],
    settings: validateWatchSettings(), sampleCpu: async () => new Map(), recover: async action => {
      calls.push(action);
      watch.setChildPid(process.pid, true);
      await append([...restored(clock.t), reply(clock.t + 100, 'aborted')]);
      return { ok: false };
    } });
  watch.setChildPid(4242); await watch.start(); t.after(() => watch.stop());
  clock.t += NO_REPLY_MS;
  await watch.tick();
  clock.t += NO_REPLY_MS; await watch.tick();
  assert.deepEqual(calls, ['restart'], 'the restored lane has the same spacing between tries');
  for (let index = 1; index <= 3; index++) {
    clock.t = begin + NO_REPLY_MS + index * RECOVER_GAP_MS;
    await watch.tick();
  }
  assert.deepEqual(calls, ['restart', 'restart', 'restart']);
  assert.match(await listed(f), /the owner is needed/);
  assert.equal((await lanesStatus([f.row])).lanes[0].needsAttention, true);
  await append([reply(++clock.t, 'stop')]); await watch.tick();
  assert.doesNotMatch(await listed(f), /the owner is needed/);
});

// A lane started through `bridge start` with a fake OMP. `recover` is what the lane's watcher is given; `stops` lists the OMP processes it closed.
async function started(t, { args = [], launch, continueWaitMs = 1000, restartWaitMs = 2000, closeMs = 0, credit } = {}) {
  const f = await lane(t, { running: false }), specs = [], errors = [], run = { recover: undefined, stops: [], endFirst: () => {}, releases: [] };
  // A lane `pots lane new` started on the API credit: its line in the credit log, and the installed launcher.
  if (credit) await fs.writeFile(path.join(f.dir, 'install', 'credit-log.txt'), `2026-12-20 10:00 lane-a | ${credit}\n`);
  const deps = { ...quiet, stderr: text => errors.push(text), recoverPollMs: 10, restartWaitMs, continueWaitMs,
    ...(credit ? { managed: path.join(f.dir, 'install', 'runtime', 'current'), refreshNode: undefined } : {}),
    lease: async () => ({ held: [], unknown: [] }),
    watch: async options => { run.recover = options.recover; return { status: 'running', setChildPid() {}, stop: async () => {} }; },
    launch: spec => {
      specs.push(spec);
      if (launch) return launch(spec, run);
      return new Promise(resolve => {
        if (specs.length === 1) { run.endFirst = () => resolve(0); spec.onSpawn(4242, () => { run.stops.push(4242); resolve(1); return closeMs ? sleep(closeMs).then(() => true) : true; }); }
        else fs.writeFile(f.loaded.lockFile, JSON.stringify({ version: 1, pid: process.pid, sessionId: f.sessionId }))
          .then(() => {
            const close = () => { void fs.unlink(f.loaded.lockFile).then(() => resolve(1)); return true; };
            spec.onSpawn(process.pid, close); run.releases.push(() => resolve(0));
          });
      });
    } };
  const finished = main(['start', f.state, '--confirm-offline', ...(credit ? ['--no-update'] : []), ...args], deps);
  while (!specs.length) await sleep(5);
  return { f, specs, errors, run, finished, end: () => { run.endFirst(); return finished; },
    release: async () => { while (!run.releases.length) await sleep(5); run.releases.at(-1)(); return finished; } };
}

test('a lane that does not answer is closed (only the OMP it started), restored with its own limits, and asked to continue once', async t => {
  const s = await started(t, { args: ['--max-time', '2h', '--max-cost', '5'] });
  assert.match(s.errors.join('\n'), /Automatic recovery on:/);
  const recovery = s.run.recover('restart');
  const id = await queuedContinue(s.f);
  await appendMessage(s.f, 'user', planStepText(id, 0, 'continue'));
  assert.deepEqual(await recovery, { ok: true });
  assert.deepEqual(s.run.stops, [4242], 'the OMP this wrapper started, and nothing else');
  assert.equal(s.specs.length, 2);
  assert.deepEqual(s.specs[1].args.slice(s.specs[1].args.indexOf('--restore')), ['--restore', s.f.session, '--max-time', '2h', '--max-cost', '5']);
  assert.deepEqual(await s.f.loaded.store.ids(), [id]);
  assert.equal((await readJson(s.f.loaded.store.file('plans', id))).steps[0].prompt, 'continue');
  assert.equal(await s.release(), 0);
});

test('while automatic recovery reopens a lane it shows as starting, so nothing restores it a second time', async t => {
  const s = await started(t, { closeMs: 600 });
  await fs.rm(path.join(s.f.state, 'control', 'starting.json'), { force: true }); // as the bridge does once OMP is up
  const recovery = s.run.recover('restart');
  while (!s.run.stops.length) await sleep(5);
  await sleep(200); // OMP has ended; the restart still waits for its programs to close
  assert.match(await listed(s.f), /^starting; check again in a minute/);
  const id = await queuedContinue(s.f);
  await appendMessage(s.f, 'user', planStepText(id, 0, 'continue'));
  assert.deepEqual(await recovery, { ok: true });
  assert.equal(await s.release(), 0);
});

async function queuedContinue(f, exclude) {
  for (let i = 0; i < 200; i++) {
    const id = (await f.loaded.store.ids()).find(id => id !== exclude);
    if (id) return id;
    await sleep(10);
  }
  assert.fail('No new continue task was queued');
}
const appendMessage = (f, role, content) => fs.appendFile(f.session, JSON.stringify(message(Date.now(), role, { content })) + '\n');

test('a restore retries when only an old user turn, the activation and an assistant echo are saved', async t => {
  const s = await started(t, { continueWaitMs: 350 });
  await appendMessage(s.f, 'user', 'continue');
  const first = s.run.recover('restart'), id = await queuedContinue(s.f);
  await fs.appendFile(s.f.session, restored(Date.now()).map(row => JSON.stringify(row) + '\n').join(''));
  await appendMessage(s.f, 'assistant', planStepText(id, 0, 'continue'));
  assert.deepEqual(await first, { ok: false, step: 'not_confirmed' });
  assert.equal(await s.f.loaded.store.cancelled(id), true);
  const second = s.run.recover('restart'), newId = await queuedContinue(s.f, id);
  await appendMessage(s.f, 'user', [{ type: 'text', text: planStepText(newId, 0, 'continue') }]);
  assert.deepEqual(await second, { ok: true });
  assert.equal(s.specs.length, 3);
  assert.equal(await s.release(), 0);
});

test('a restart counts as recovered when the lane answers again, also when a waiting task kept "continue" out or its own turn held it back', async t => {
  const answer = (s, stopReason) => fs.appendFile(s.f.session, JSON.stringify(reply(Date.now(), stopReason)) + '\n');
  const waiting = async () => {
    const s = await started(t), id = crypto.randomUUID();
    await s.f.loaded.store.enqueue({ version: 1, id, sessionId: s.f.sessionId, expiresAt: Date.now() + HOUR, steps: [{ prompt: 'work', continueAfterEnd: false }] });
    const recovery = s.run.recover('restart');
    while (!s.run.releases.length) await sleep(5);
    return { s, id, recovery };
  };
  const back = await waiting();
  await answer(back.s);
  assert.deepEqual(await back.recovery, { ok: true });
  assert.deepEqual(await back.s.f.loaded.store.ids(), [back.id], 'no "continue" on top of the waiting task');
  assert.equal(await back.s.release(), 0);
  const silent = await waiting();
  await answer(silent.s, 'aborted');
  assert.deepEqual(await silent.recovery, { ok: false, step: 'not_ready' });
  assert.equal(await silent.s.release(), 0);
  const own = await started(t, { continueWaitMs: 350 });
  const recovery = own.run.recover('restart'), queued = await queuedContinue(own.f);
  await answer(own);
  assert.deepEqual(await recovery, { ok: true });
  assert.equal(await own.f.loaded.store.cancelled(queued), true, 'the unused "continue" is withdrawn');
  assert.equal(await own.release(), 0);
});

test('automatic recovery restores a lane that runs on the API credit on the normal login; any other lane keeps its environment', async t => {
  const saved = { p: process.env.OMP_PROFILE, k: process.env.ANTHROPIC_API_KEY };
  process.env.OMP_PROFILE = 'api'; process.env.ANTHROPIC_API_KEY = 'shell-value';
  t.after(() => { for (const [name, value] of [['OMP_PROFILE', saved.p], ['ANTHROPIC_API_KEY', saved.k]]) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  for (const [credit, kept] of [['credit available', false], ['plan login (restored)', true]]) {
    const s = await started(t, { credit }), recovery = s.run.recover('restart'), id = await queuedContinue(s.f);
    await appendMessage(s.f, 'user', planStepText(id, 0, 'continue'));
    assert.deepEqual(await recovery, { ok: true });
    assert.equal(s.specs[0].env.ANTHROPIC_API_KEY, 'shell-value', 'the lane itself was started on it');
    assert.equal('ANTHROPIC_API_KEY' in s.specs[1].env, kept, credit);
    assert.equal('OMP_PROFILE' in s.specs[1].env, kept, credit);
    const log = await fs.readFile(path.join(s.f.dir, 'install', 'credit-log.txt'), 'utf8');
    assert.equal(/lane-a \| plan login \(restored\)\n.*plan login/s.test(log), false);
    assert.match(log, /lane-a \| plan login \(restored\)/);
    assert.equal(await s.release(), 0);
  }
});

test('a try held back by a hold that never ends is given back only three times, then the owner is told', () => {
  const m = createWatchMachine({ idleMs: 10000 }), step = stepper(m, { signal: busySignal, tail: { kind: 'wait', at: T0 } }), said = [];
  for (let i = 0; i < 8; i++) {
    const lines = step(T0 + NO_REPLY_MS + i * 10 * MINUTE);
    if (lines.some(line => line.startsWith('RECOVER'))) refundRecovery(m);
    said.push(...lines);
  }
  assert.deepEqual(said, ['NOTRESPONDING', 'RECOVER1', 'RECOVER1', 'RECOVER1', 'RECOVER1', 'RECOVER2', 'RECOVER3', 'OWNERNEEDED3']);
});

test('one of several tools started together ending does not say not responding again', () => {
  const step = stepper(createWatchMachine({ idleMs: 10000 }), { signal: busySignal, tail: { kind: 'tool', at: T0 }, workGraceMs: 30 * MINUTE, canAct: false });
  assert.deepEqual(step(T0 + 30 * MINUTE), ['NOTRESPONDING']);
  assert.deepEqual(step(T0 + 31 * MINUTE, { tail: { kind: 'tool', at: T0 + 2 } }), []);
  assert.deepEqual(step(T0 + 75 * MINUTE, { tail: { kind: 'tool', at: T0 + 40 * MINUTE } }), ['NOTRESPONDING'], 'another tool call is another stall');
});

test('a lane whose close takes longer than the restart wait, as on a busy PC, is still restored', async t => {
  const s = await started(t, { restartWaitMs: 800, closeMs: 1200 });
  const recovery = s.run.recover('restart'), id = await queuedContinue(s.f);
  await appendMessage(s.f, 'user', planStepText(id, 0, 'continue'));
  assert.deepEqual(await recovery, { ok: true });
  assert.equal(s.specs.length, 2);
  assert.equal(await s.release(), 0);
});

test('no restore or continue is started if the closed lane still has tools running', async t => {
  const s = await started(t, { launch: spec => new Promise(resolve => {
    spec.onSpawn(4242, async () => { resolve(1); await sleep(20); return false; });
  }) });
  assert.deepEqual(await s.run.recover('restart'), { ok: false, step: 'close' });
  assert.equal(await s.finished, 1);
  assert.equal(s.specs.length, 1);
  assert.match(s.errors.join('\n'), /Could not confirm that the lane and its tools closed/);
  assert.deepEqual(await s.f.loaded.store.ids(), []);
});

test('an OMP that ends by itself or that the owner closed is never restored, and no restart is claimed when there is no OMP to close', async t => {
  const s = await started(t, { launch: (spec, run) => { spec.onSpawn(4242, () => { run.stops.push(1); return true; }); return Promise.resolve(0); } });
  assert.equal(await s.finished, 0);
  assert.equal(s.specs.length, 1); assert.deepEqual(s.run.stops, []);
  assert.doesNotMatch(s.errors.join('\n'), /Restoring it now/);
  assert.deepEqual(await s.run.recover('restart'), { ok: false, step: 'no_child' });
  assert.deepEqual(s.run.stops, []);
});

test('a lane started where no credential file exists still has automatic recovery on', async t => {
  const s = await started(t);
  assert.equal(typeof s.run.recover, 'function');
  assert.match(s.errors.join('\n'), /Automatic recovery on:/);
  assert.equal(await s.end(), 0);
});

test('a "continue" is queued only for a running lane with nothing queued or running', async t => {
  const s = await started(t);
  assert.deepEqual(await s.run.recover('continue'), { ok: false, step: 'not_running' }, 'the lane is not running');
  assert.deepEqual(await s.f.loaded.store.ids(), []);
  await fs.writeFile(s.f.loaded.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  const id = crypto.randomUUID();
  await s.f.loaded.store.enqueue({ version: 1, id, sessionId: s.f.sessionId, expiresAt: Date.now() + HOUR, steps: [{ prompt: 'work', continueAfterEnd: false }] });
  assert.deepEqual(await s.run.recover('continue'), { ok: false, step: 'queued_task' }, 'a plan is already waiting');
  assert.deepEqual(await s.f.loaded.store.ids(), [id]);
  const free = await started(t);
  await fs.writeFile(free.f.loaded.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  assert.deepEqual(await free.run.recover('continue'), { ok: true });
  const [queued] = await free.f.loaded.store.ids();
  assert.equal((await readJson(free.f.loaded.store.file('plans', queued))).steps[0].prompt, 'continue');
  await fs.rm(s.f.loaded.lockFile); await fs.rm(free.f.loaded.lockFile);
  await s.end(); await free.end();
});

test('a task whose time ran out before it started does not stop the automatic "continue"', async t => {
  const s = await started(t), late = crypto.randomUUID();
  await fs.writeFile(s.f.loaded.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  // Queued, never picked up, and now past its time. Written straight to disk: the queue refuses a time that has passed.
  await writeJson(s.f.loaded.store.file('plans', late), { version: 1, id: late, sessionId: s.f.sessionId, expiresAt: Date.now() - 1000, steps: [{ prompt: 'work', continueAfterEnd: false }] });
  assert.deepEqual(await s.run.recover('continue'), { ok: true });
  assert.equal((await readJson(s.f.loaded.store.file('plans', await queuedContinue(s.f, late)))).steps[0].prompt, 'continue');
  await fs.rm(s.f.loaded.lockFile);
  await s.end();
});

test('a restore keeps the limits the lane was started with; limits typed with the restore replace them; a damaged record refuses', async t => {
  const f = await lane(t, { running: false }), calls = [], errors = [];
  const deps = { ...quiet, stderr: text => errors.push(text), watch: async () => ({ status: 'off', setChildPid() {}, stop: async () => {} }),
    launch: async spec => { calls.push(spec); return 0; }, interactive: () => true, lease: async () => ({ held: [], unknown: [] }) };
  const restore = argv => main(['lane', 'restore', 'lane-a', ...argv], { ...deps, managed: path.join(f.dir, 'install', 'runtime', 'current') });
  const tail = spec => spec.args.slice(spec.args.findIndex(arg => arg === '--resume' || arg === '--restore'));
  assert.equal(await main(['start', f.state, '--confirm-offline', '--max-time', '2h', '--max-cost', '5'], deps), 0);
  assert.deepEqual(tail(calls.at(-1)), ['--resume', f.session, '--max-time', '2h', '--max-cost', '5']);
  assert.equal(await restore([]), 0);
  assert.deepEqual(tail(calls.at(-1)), ['--restore', f.session, '--max-time', '2h', '--max-cost', '5']);
  assert.equal(await restore(['--max-cost', '9']), 0);
  assert.deepEqual(tail(calls.at(-1)), ['--restore', f.session, '--max-cost', '9']);
  assert.equal(await restore([]), 0);
  assert.deepEqual(tail(calls.at(-1)), ['--restore', f.session, '--max-cost', '9'], 'the new limit is the one on record now');
  calls.length = 0; errors.length = 0;
  await fs.writeFile(path.join(f.state, 'control', 'lane-limits.json'), '{"version":1,"limits":["--max-cost","lots"]}\n');
  assert.equal(await restore([]), 1);
  assert.match(errors.join('\n'), /limits were not understood/); assert.equal(calls.length, 0);
  await fs.rm(path.join(f.state, 'control', 'lane-limits.json'));
  assert.equal(await restore([]), 0);
  assert.deepEqual(tail(calls.at(-1)), ['--restore', f.session], 'a lane started before limits were kept has none on record');
});
