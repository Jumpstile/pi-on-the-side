import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { initialize, Store, writeJson } from '../src/control.mjs';
import { COMMAND_HOLD_MS, COMMAND_IN_TASK, parseCommand, say, ticketView } from '../src/commands.mjs';

const sessionId = '00000000-0000-4000-8000-000000000007';
async function folder(t, now = Date.now) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-commands-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'work'); await fs.mkdir(cwd);
  const root = path.join(base, 'state'); await initialize(root);
  const store = new Store({ sessionId, cwd, root }, now);
  const control = path.join(root, 'control');
  return { store, control, files: async () => (await fs.readdir(control)).filter(name => name.startsWith('command-')) };
}
const NEXT = /Next:/;

test('free text never runs as a command and nothing is written for it', async t => {
  const f = await folder(t);
  for (const text of ['please compact', 'compact', ' /compact', '/compact\u001b[2~', '/compact\nx', '/compact\rx', '/Compact', '/compact\tx', '/compact\u009b2~', '/', '']) {
    assert.equal(parseCommand(text).ok, false, JSON.stringify(text));
    await assert.rejects(f.store.requestCommand(crypto.randomUUID(), text), { message: 'invalid command request' });
  }
  assert.equal(say(parseCommand('please compact').key).includes('pots queue'), true);
  assert.deepEqual(await f.files(), []);
});

test('menus, session changes, dialogs, display-only and unlisted commands are refused with a reason and a next step', async t => {
  const f = await folder(t);
  const refused = [['/model', 'picker'], ['/effort', 'picker'], ['/switch', 'picker'], ['/resume', 'picker'], ['/settings', 'picker'],
    ['/new', 'session'], ['/resume x', 'session'], ['/exit', 'session'], ['/quit', 'session'], ['/restart', 'session'], ['/fork', 'session'], ['/delete', 'session'],
    ['/bridge disable', 'bridge'], ['/omfg x', 'dialog'], ['/btw x', 'dialog'], ['/usage', 'window-only'], ['/todo', 'window-only'],
    ['/export', 'not-allowed'], ['/force:bash run it', 'not-allowed'], ['/commit', 'not-allowed'],
    ['/clear now', 'args'], ['/fresh now', 'args'], ['/retry now', 'args'], ['/model:x', 'args'], ['/modelpreset save mine', 'args'], ['/model a b', 'args'],
    ['/effort high now', 'args'], ['/effort  ', 'picker'], ['/plan review the code', 'args'], ['/vibe review the code', 'args'],
    ['/fast now', 'args'], ['/slow now', 'args'], ['/ultrafast now', 'args'], ['/modelpreset switch name extra', 'args'], ['/shake unknown', 'args']];
  for (const [text, key] of refused) {
    const parsed = parseCommand(text);
    assert.equal(parsed.key, 'refused-' + key, text);
    if (key !== 'bridge') assert.match(say(parsed.key, { cmd: parsed.cmd }), NEXT, text);
    await assert.rejects(f.store.requestCommand(crypto.randomUUID(), text), { message: 'invalid command request' });
  }
  assert.deepEqual(await f.files(), []);
});

test('every allow-listed command takes the forms OMP accepts, as one plain line', () => {
  const same = line => { const p = parseCommand(line); assert.equal(p.ok, true, line); return p; };
  for (const line of ['/compact', '/compact keep the plan', '/handoff', '/handoff focus on tests', '/clear', '/fresh', '/retry', '/shake images', '/plan',
    '/vibe', '/goal ship it', '/loop run the tests', '/fast', '/slow', '/ultrafast', '/rename Nightly run', '/modelpreset switch fast', '/skill:review the diff', '/some-extension arg']) assert.equal(same(line).line, line);
  assert.deepEqual([same('/model gpt-5').mapped, same('/model gpt-5').model], [true, 'gpt-5']);
  assert.deepEqual([same('/model openai/gpt-5:high').model, same('/model @fast').model, same('/switch @fast').model], ['openai/gpt-5:high', '@fast', '@fast']);
  const session = same('/model gpt-5 --session');
  assert.deepEqual([session.line, session.mapped, session.entry.name], ['/switch gpt-5', false, 'switch']);
  assert.equal(same('/model --session gpt-5').line, '/switch gpt-5');
  assert.equal(parseCommand('/switch gpt-5 --session').key, 'refused-args');
  assert.deepEqual([same('/effort high').mapped, same('/effort high').level], [true, 'high']);
  assert.deepEqual([same('/compact').mapped, same('/compact keep it').mapped], [true, false]);
  assert.equal(parseCommand('/goal ' + 'x'.repeat(4000)).ok, true);
  assert.equal(parseCommand('/goal ' + 'x'.repeat(4001)).ok, false);
  assert.equal(parseCommand('/goal two  spaces and \u00e9 are fine').ok, true);
  // A name OMP lists is accepted by the lane; one it does not list is refused there.
  assert.equal(parseCommand('/prompt-review now', { listed: [{ name: 'prompt-review', source: 'prompt' }] }).entry.name, 'prompt');
  assert.equal(parseCommand('/skill:review now', { listed: [{ name: 'skill:review', source: 'skill' }] }).entry.name, 'skill');
  assert.equal(parseCommand('/prompt-review', { listed: [] }).key, 'refused-unknown');
  assert.equal(parseCommand('/skill', { listed: [] }).key, 'refused-unknown');
  assert.equal(parseCommand('/constructor', { listed: [] }).key, 'refused-unknown');
});

test('commands run first in, first out; an old ticket without a number comes first; a full line refuses the next command', async t => {
  const f = await folder(t);
  // Ids that sort the opposite way round to the order they are sent in.
  const ids = ['ffffffff', 'eeeeeeee', 'dddddddd'].map(head => `${head}-0000-4000-8000-000000000001`);
  for (const id of ids) await f.store.requestCommand(id, '/fresh');
  assert.deepEqual((await f.store.commandTickets()).map(ticket => ticket.id), ids);
  const old = '00000000-0000-4000-8000-0000000000aa';
  await writeJson(f.store.commandFile(old), { version: 1, id: old, sessionId, command: '/fresh', createdAt: Date.now() }, true);
  await writeJson(f.store.commandFile(old, true), { version: 1, id: old, sessionId, state: 'queued', updatedAt: Date.now() }, true);
  assert.deepEqual((await f.store.commandTickets()).map(ticket => ticket.id), [old, ...ids]);
  assert.equal((await f.store.commandTickets())[0].request.seq, 0);
  // The line holds 64: a hand-written full set, then one more is refused and writes nothing.
  const full = await folder(t);
  for (let n = 0; n < 64; n++) {
    const id = crypto.randomUUID(), now = Date.now();
    await writeJson(full.store.commandFile(id), { version: 2, id, sessionId, command: '/fresh', createdAt: now, seq: n + 1, expiresAt: now + 3600000 }, true);
    await writeJson(full.store.commandFile(id, true), { version: 1, id, sessionId, state: 'queued', updatedAt: now }, true);
  }
  const before = (await full.files()).length;
  await assert.rejects(full.store.requestCommand(crypto.randomUUID(), '/fresh'), { message: 'command queue full' });
  assert.equal((await full.files()).length, before);
  // Finished tickets are not waiting: one that ended frees its place, and is removed a week later.
  const [first] = await full.store.commandTickets();
  await full.store.updateCommandReceipt(first.id, 'cancelled', 'cancelled before native dispatch');
  const next = crypto.randomUUID();
  await full.store.requestCommand(next, '/fresh');
  assert.equal((await full.store.commandTickets()).at(-1).request.seq, 65);
});

test('finished tickets are removed a week after they ended once the folder holds many, and nothing that is still waiting is', async t => {
  const f = await folder(t);
  const week = 8 * 24 * 3600000, old = Date.now() - week, ended = [];
  for (let n = 0; n < 66; n++) {
    const id = crypto.randomUUID(); ended.push(id);
    await writeJson(f.store.commandFile(id), { version: 2, id, sessionId, command: '/fresh', createdAt: old, seq: n + 1, expiresAt: old + 3600000 }, true);
    await writeJson(f.store.commandFile(id, true), { version: 1, id, sessionId, state: 'cancelled', updatedAt: old }, true);
  }
  const waiting = crypto.randomUUID();
  await f.store.requestCommand(waiting, '/fresh');
  await f.store.requestCommand(crypto.randomUUID(), '/fresh');
  const names = await f.files();
  assert.equal(ended.some(id => names.some(name => name.includes(id))), false, 'a week-old finished ticket is gone, with its receipt');
  assert.equal(names.some(name => name.includes(waiting)), true);
  assert.equal(names.length, 4, 'the two new tickets and their receipts are all that is left');
});

test('the status a person reads matches the receipt, the request and the clock', () => {
  const now = 1_800_000_000_000, request = (command, over = {}) => ({ command, createdAt: now - 1000, expiresAt: now + 3600000, ...over });
  const view = (receipt, command = '/fresh', over = {}, ahead = false) => ticketView({ request: request(command, over), receipt, now, ahead });
  const fields = ({ status, reason, confirmed }) => [status, reason, confirmed];
  assert.deepEqual(fields(view(null)), ['waiting', 'waiting-pickup', undefined]);
  assert.deepEqual(fields(view(null, '/fresh', { createdAt: now - COMMAND_HOLD_MS - 1 })), ['timed out', 'not-seen', undefined]);
  assert.deepEqual(fields(view({ state: 'queued' }, '/fresh', { createdAt: now - COMMAND_HOLD_MS - 1 })), ['timed out', 'not-seen', undefined]);
  assert.deepEqual(fields(view({ state: 'queued', seenAt: now - 1, reason: 'waiting-busy' }, '/fresh', { createdAt: now - COMMAND_HOLD_MS - 1 })), ['waiting', 'waiting-busy', undefined], 'a lane that has seen it keeps it');
  assert.deepEqual(fields(view({ state: 'queued', seenAt: now - 1, reason: 'waiting-busy' }, '/fresh', {}, true)), ['waiting', 'waiting-queue', undefined]);
  assert.deepEqual(fields(view({ state: 'queued', seenAt: now - 5 }, '/fresh', { expiresAt: now - 1 })), ['timed out', 'expired', undefined]);
  assert.deepEqual(fields(view({ state: 'dispatching' })), ['running', 'running', undefined]);
  assert.deepEqual(fields(view({ state: 'verified' })), ['done', 'done', true]);
  assert.deepEqual(fields(view({ state: 'returned-unverified' })), ['done', 'received-only', false]);
  assert.deepEqual(fields(view({ state: 'returned-unverified' }, '/clear')), ['failed', 'failed', undefined], 'a command whose result must be proven is not done without proof');
  assert.deepEqual(fields(view({ state: 'mismatch' }, '/model x')), ['failed', 'failed', undefined]);
  assert.deepEqual(fields(view({ state: 'failed', reason: 'restarted' })), ['failed', 'restarted', undefined]);
  assert.deepEqual(fields(view({ state: 'unsupported', reason: 'typing-off' })), ['refused', 'typing-off', undefined]);
  assert.deepEqual(fields(view({ state: 'cancelled' })), ['cancelled', 'cancelled', undefined]);
  assert.deepEqual(fields(view({ state: 'expired', reason: 'not-seen' })), ['timed out', 'not-seen', undefined]);
  for (const key of ['saved', 'saved-busy', 'waiting-busy', 'not-taken', 'restarted', 'typing-off', 'queue-full', 'refused-model']) assert.doesNotMatch(say(key, { cmd: '/compact', lane: 'a' }), /<(cmd|lane)>/);
});

test('a command that changes the conversation holds queued tasks; a small setting or a finished or timed-out command does not', async t => {
  const clock = { t: Date.now() }, f = await folder(t, () => clock.t);
  assert.equal(await f.store.commandHold(), null);
  const effort = crypto.randomUUID(), compact = crypto.randomUUID();
  await f.store.requestCommand(effort, '/effort high');
  assert.equal(await f.store.commandHold(), null, 'a setting never holds tasks');
  await f.store.requestCommand(compact, '/compact');
  assert.deepEqual(await f.store.commandHold(), { id: compact, command: '/compact' });
  clock.t += COMMAND_HOLD_MS + 1; // nobody picked it up: it is timed out and stops holding
  assert.equal(await f.store.commandHold(), null);
  clock.t -= COMMAND_HOLD_MS + 1;
  await f.store.updateCommandReceipt(compact, 'cancelled', 'cancelled before native dispatch');
  assert.equal(await f.store.commandHold(), null);
});

test('a task that starts with an OMP command is refused as a task, and ordinary tasks and paths are not', async t => {
  const f = await folder(t);
  const plan = prompt => ({ version: 1, id: crypto.randomUUID(), sessionId, expiresAt: Date.now() + 3600000, steps: [{ prompt, continueAfterEnd: false }] });
  for (const prompt of ['/compact', '/model gpt-5', '/skill:review now', '/clear and start over', ' /review this diff']) await assert.rejects(f.store.enqueue(plan(prompt)), { message: COMMAND_IN_TASK }, prompt);
  assert.match(COMMAND_IN_TASK, /pots lane command/);
  for (const prompt of ['continue', '/etc/hosts needs a look', 'please run /compact']) await f.store.enqueue(plan(prompt));
});

test('typing is off unless switched on; a switch-on made for the typing check ends by itself if the check is killed', async t => {
  const clock = { t: Date.now() }, f = await folder(t, () => clock.t);
  assert.equal((await f.store.typedCommands()).enabled, false, 'no file means off');
  await f.store.setTypedCommands(true, 'omp/1.0.0', 'owner');
  assert.equal((await f.store.typedCommands()).enabled, true);
  await f.store.setTypedCommands(true, 'omp/1.0.0', 'proving', clock.t + 60000);
  assert.equal((await f.store.typedCommands()).enabled, true, 'while the check runs');
  clock.t += 60001;
  assert.deepEqual(await f.store.typedCommands().then(state => [state.enabled, state.reason]), [false, 'proving'], 'the check never finished: it reads as off');
  await f.store.setTypedCommands(true, 'omp/1.0.0', 'proving');
  assert.equal((await f.store.typedCommands()).enabled, false, 'a check switch-on without an end time is never on');
  await fs.writeFile(path.join(f.control, 'typed-commands.json'), '{"enabled": tr');
  assert.equal((await f.store.typedCommands()).enabled, false, 'a damaged file means off');
});
