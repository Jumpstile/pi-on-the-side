import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { main } from '../src/cli.mjs';
import { registerConnection } from '../src/connections.mjs';
import { acquireController, createCredential } from '../src/controller.mjs';
import { writeJson } from '../src/control.mjs';
import { loadSetup } from '../src/setup.mjs';

// A fake lane folder and a fake OMP: no real OMP is started and nothing outside the temporary folder is touched.
async function world(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-lane-command-')));
  const stopLanes = [];
  t.after(async () => {
    for (const stop of stopLanes) await stop();
    await fs.rm(base, { recursive: true, force: true });
  });
  const cwd = path.join(base, 'project'); await fs.mkdir(cwd);
  const session = path.join(base, 'saved.jsonl'), sessionId = crypto.randomUUID(), state = path.join(base, 'state');
  await fs.writeFile(session, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n');
  const quiet = { stdout: () => {}, stderr: () => {}, locate: async () => process.execPath, detect: async () => 'omp/18.8.6' };
  assert.equal(await main(['setup', session, state], quiet), 0);
  const root = path.join(base, 'install'); await fs.mkdir(root);
  await registerConnection(path.join(root, 'connections'), 'alpha', state);
  const { store, lockFile } = await loadSetup(state);
  const credential = path.join(base, 'controller.json');
  await createCredential(credential); await acquireController(store, credential);
  const out = [], err = [];
  const deps = { ...quiet, stdout: text => out.push(text), stderr: text => err.push(text), managed: path.join(root, 'runtime', 'current'), controllerFile: credential,
    modelWaitMs: 400, modelPollMs: 20, now: Date.now };
  const run = async (args, over = {}) => { out.length = err.length = 0; const code = await main(args, { ...deps, ...over }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  const diagnostic = idle => writeJson(path.join(state, 'control', 'dispatch-diagnostic.json'), { version: 1, observedAt: Date.now(), supervisorClosed: false, supervisorLockHeld: true,
    idle, pendingMessages: false, activeState: null, model: 'fixture/start-1', sessionMatches: true, sessionFileMatches: true });
  return { base, root, state, store, sessionId, lockFile, run, diagnostic, credential, stopLanes };
}
const ID = /Command id: ([0-9a-f-]{36})/;

test('pots lane command saves the command at once, says so in plain words, and says when it waits for the task', async t => {
  const w = await world(t);
  const idle = await w.run(['lane', 'command', 'alpha', '/compact']);
  assert.equal(idle.code, 0, idle.err);
  assert.match(idle.out, /^Lane alpha: \/compact was saved and will run in order\.\nCommand id: [0-9a-f-]{36}$/);
  await w.diagnostic(false);
  const busy = await w.run(['lane', 'command', 'alpha', '/effort high']);
  assert.match(busy.out, /^Lane alpha: \/effort was saved and will run in order\./);
  const status = await w.run(['lane', 'command-status', 'alpha']);
  assert.match(status.out, /^waiting {2}\/compact {2}Waiting for the lane to pick it up\. {2}\(id [0-9a-f-]{36}\)\nwaiting {2}\/effort {2}Waiting for an earlier command to finish first\. {2}\(id /);
  const one = await w.run(['lane', 'command-status', 'alpha', ID.exec(idle.out)[1]]);
  assert.match(one.out, /\nDetails: state=queued$/);
  assert.equal((await w.run(['lane', 'command-status', 'alpha', crypto.randomUUID()])).err, 'There is no command with that id for lane alpha.');
  assert.match((await w.run(['lane', 'list'])).out, /alpha: .*; command \/compact waiting \(Waiting for the lane to pick it up\.\), 1 more after it/);
  assert.match((await w.run(['lane', 'command', 'alpha', '/handoff'])).out, /\/handoff was saved\. It runs when the lane finishes its current task\./);
  assert.equal((await w.store.commandTickets()).length, 3);
});

test('a refused command prints why and what to do next, and saves nothing; an unknown lane and a wrong shape are said plainly', async t => {
  const w = await world(t);
  for (const [line, pattern] of [['/model', /opens a menu.*Next: send it with a value/], ['please compact', /plain text is never sent as a command.*pots queue/], ['/new', /start or switch the OMP session.*start a new lane/],
    ['/clear now', /words after \/clear are not allowed/], ['/export', /not on the list of commands that may be sent/]]) {
    const result = await w.run(['lane', 'command', 'alpha', line]);
    assert.equal(result.code, 2, line); assert.match(result.err, pattern, line); assert.equal(result.out, '', line);
  }
  assert.deepEqual(await w.store.commandTickets(), []);
  const nobody = await w.run(['lane', 'command', 'nobody', '/compact']);
  assert.equal(nobody.code, 1); assert.equal(nobody.err, 'There is no lane called nobody. Next: run pots lane list to see the lane names.');
  const shape = await w.run(['lane', 'command', 'alpha', '/compact', 'now']);
  assert.equal(shape.code, 2); assert.match(shape.err, /^Use: pots lane command <lane name> "<command>" \[--wait\]/);
});

test('pots lane command --wait shows how the command ended, and leaves one that is still waiting alone', async t => {
  const w = await world(t);
  const waiting = await w.run(['lane', 'command', 'alpha', '/compact', '--wait']);
  assert.equal(waiting.code, 0);
  assert.match(waiting.out, /\nwaiting {2}\/compact {2}Waiting for the lane to pick it up\./);
  const [{ id }] = await w.store.commandTickets();
  assert.equal((await w.store.commandReceipt(id)).state, 'queued', 'a command that is still waiting is not cancelled');
  await w.store.updateCommandReceipt(id, 'cancelled', 'cancelled before native dispatch');
  const answered = w.run(['lane', 'command', 'alpha', '/fresh', '--wait'], { modelWaitMs: 4000 });
  const finish = async () => {
    for (const end = Date.now() + 4000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20))) {
      const ticket = (await w.store.commandTickets()).find(row => row.id !== id); // not the command that was already cancelled
      if (!ticket?.receipt) continue; // the request file is saved before its receipt
      await w.store.updateCommandReceipt(ticket.id, 'dispatching', 'synthetic');
      await w.store.updateCommandReceipt(ticket.id, 'returned-unverified', 'synthetic');
      return;
    }
    assert.fail('the command did not reach the lane');
  };
  const [reply, completion] = await Promise.allSettled([answered, finish()]);
  if (completion.status === 'rejected') throw completion.reason;
  if (reply.status === 'rejected') throw reply.reason;
  const result = reply.value;
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /\ndone {2}\/fresh {2}Done\. OMP took the command, but it gives no way to check the result\./);
});

test('a waiting command can be cancelled; one the lane has taken is too late, and an unknown id is said plainly', async t => {
  const w = await world(t);
  const sent = await w.run(['lane', 'command', 'alpha', '/compact']), id = ID.exec(sent.out)[1];
  const cancelled = await w.run(['lane', 'command-cancel', 'alpha', id]);
  assert.equal(cancelled.code, 0); assert.equal(cancelled.out, 'Cancelled. It will not run.');
  assert.match((await w.run(['lane', 'command-status', 'alpha'])).out, /^cancelled {2}\/compact /);
  const second = ID.exec((await w.run(['lane', 'command', 'alpha', '/fresh'])).out)[1];
  await w.store.updateCommandReceipt(second, 'dispatching', 'synthetic');
  const late = await w.run(['lane', 'command-cancel', 'alpha', second]);
  assert.equal(late.code, 1); assert.equal(late.err, 'Too late to cancel: /fresh is already running or finished.');
  assert.equal((await w.run(['lane', 'command-cancel', 'alpha', crypto.randomUUID()])).err, 'There is no command with that id for lane alpha.');
});

// A stand-in for the running lane: the way the real lane answers, which is what the typing check watches. `ignoresDraft` is a lane that types
// into a window that has text in it.
function standIn(w, { ignoresDraft = false, stuckOn, mappedCompact = false } = {}) {
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      try {
        for (const id of await w.store.ids()) if (!await w.store.receipt(id)) await w.store.save({ version: 1, id, sessionId: w.sessionId, state: 'completed', nextStep: 1, updatedAt: Date.now() });
        const typing = await w.store.typedCommands();
        for (const { id, request, receipt } of await w.store.commandTickets()) {
          if (receipt?.state !== 'queued') continue;
          if (!typing.enabled) { await w.store.updateCommandReceipt(id, 'unsupported', 'typed route is off', { reason: 'typing-off' }); continue; }
          if (!ignoresDraft && await w.store.proofDraft()) { await w.store.markCommandSeen(id, 'waiting-window'); break; }
          const route = mappedCompact && request.command === '/compact' ? 'mapped' : 'typed';
          await w.store.updateCommandReceipt(id, 'dispatching', 'command admitted', { route });
          const verified = !request.command.startsWith('/fresh') && request.command !== stuckOn;
          const details = request.command.startsWith('/switch ') ? { actual: request.command.slice(8) } : request.command === stuckOn ? { reason: 'failed' } : {};
          await w.store.updateCommandReceipt(id, verified ? 'verified' : request.command === stuckOn ? 'failed' : 'returned-unverified', 'synthetic', details);
          if (verified && request.command === '/clear') await w.diagnostic(true);
          break;
        }
      } catch { /* the next look tries again */ }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  })();
  const stop = async () => { stopped = true; await loop; };
  w.stopLanes.push(stop);
  return { stop };
}
const quick = { proofTiming: { pollMs: 20, waitMs: { draft: 100, window: 300, fresh: 4000, model: 4000, task: 4000, compact: 4000, clear: 4000 } } };

test('typing stays off until the check has passed on a lane for this OMP version; then it can be switched on and off', async t => {
  const w = await world(t);
  assert.equal((await w.run(['lane', 'command-typing', 'alpha', 'off'])).code, 0);
  const refused = await w.run(['lane', 'command-typing', 'alpha', 'on']);
  assert.equal(refused.code, 1);
  assert.equal(refused.err, 'Typing stays off: the check has not passed for this OMP version. Next: run pots lane command-typing alpha prove --other-model <model name> on a scratch lane.');
  assert.equal((await w.store.typedCommands()).enabled, false);
  // A lane that is busy, or the check without a second model, is refused before anything is typed.
  await fs.writeFile(w.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  await w.diagnostic(false);
  assert.match((await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/other-2'], quick)).err, /The lane is busy\./);
  await w.diagnostic(true);
  assert.match((await w.run(['lane', 'command-typing', 'alpha', 'prove'], quick)).err, /The check needs a second model\. Next: run pots lane command-typing/);
  assert.match((await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/start-1'], quick)).err, /already runs, so a model change would prove nothing/);
  assert.deepEqual(await w.store.commandTickets(), [], 'nothing was sent');
  standIn(w);
  const proved = await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/other-2'], quick);
  assert.equal(proved.code, 0, proved.err);
  assert.match(proved.out, /^The typing check passed for omp\/18\.8\.6\. The check did not change whether typing is on\. Next: run pots lane command-typing alpha on/);
  assert.equal((await w.store.typedCommands()).enabled, false, 'the check leaves typing as it found it');
  assert.deepEqual((await w.store.commandList()).map(row => [row.command, row.status]),
    [['/fresh', 'done'], ['/switch', 'done'], ['/switch', 'done'], ['/compact', 'done'], ['/clear', 'done']]);
  const proof = JSON.parse(await fs.readFile(path.join(w.root, 'typed-commands-proof.json'), 'utf8'));
  assert.deepEqual([proof.version, proof.ompVersion], [1, 'omp/18.8.6']);
  assert.equal((await w.run(['lane', 'command-typing', 'alpha', 'on'])).code, 0);
  assert.deepEqual(await w.store.typedCommands().then(state => [state.enabled, state.ompVersion, state.reason]), [true, 'omp/18.8.6', 'owner']);
  assert.equal((await w.run(['lane', 'command-typing', 'alpha', 'off'])).code, 0);
  assert.equal((await w.store.typedCommands()).enabled, false);
  // The proof was for this OMP version only: after an update it has to be done again.
  assert.equal((await w.run(['lane', 'command-typing', 'alpha', 'on'], { detect: async () => 'omp/19.0.0' })).code, 1);
});

test('the typing check fails and writes no proof when the lane types into a window that has text in it, or does not confirm a step', async t => {
  const w = await world(t);
  await fs.writeFile(w.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  await w.diagnostic(true);
  const careless = standIn(w, { ignoresDraft: true });
  const guard = await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/other-2'], quick);
  await careless.stop();
  assert.equal(guard.code, 1); assert.match(guard.err, /^The typing check did not pass\. The lane typed a command while text was in its input box\. Next: /);
  await assert.rejects(fs.stat(path.join(w.root, 'typed-commands-proof.json')), { code: 'ENOENT' });
  assert.equal(await w.store.proofDraft(), false, 'the draft is taken away again');
  assert.equal((await w.store.typedCommands()).enabled, false);
  assert.deepEqual((await w.store.commandList()).map(row => [row.command, row.status]), [['/fresh', 'done']], 'the careless lane took the first test command and nothing else was sent');
  const stuck = standIn(w, { stuckOn: '/clear' });
  const clear = await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/other-2'], quick);
  await stuck.stop();
  assert.equal(clear.code, 1); assert.match(clear.err, /^The typing check did not pass\. OMP did not confirm the typed clear\. Next: /);
  await assert.rejects(fs.stat(path.join(w.root, 'typed-commands-proof.json')), { code: 'ENOENT' });
  assert.equal((await w.store.typedCommands()).enabled, false, 'typing is put back as it was found');
});

test('a verified mapped compaction cannot pass the typing check', async t => {
  const w = await world(t);
  await fs.writeFile(w.lockFile, JSON.stringify({ version: 1, pid: process.pid }));
  await w.diagnostic(true);
  standIn(w, { mappedCompact: true });
  const result = await w.run(['lane', 'command-typing', 'alpha', 'prove', '--other-model', 'fixture/other-2'], quick);
  assert.equal(result.code, 1);
  assert.match(result.err, /did not confirm the typed compaction/);
  await assert.rejects(fs.stat(path.join(w.root, 'typed-commands-proof.json')), { code: 'ENOENT' });
});

test('pots queue refuses a task that is an OMP command and points to the command forms, while an ordinary task is queued', async t => {
  const w = await world(t);
  const refused = await w.run(['queue', w.state, '/compact now']);
  assert.equal(refused.code, 1);
  assert.equal(refused.err, 'This task starts with an OMP command, so it was not queued as a task. Next: send it as a command instead, with pots lane command or the bridge_command tool.');
  assert.deepEqual(await w.store.ids(), []);
  assert.equal((await w.run(['queue', w.state, 'please compact the notes'])).code, 3);
  assert.equal((await w.store.ids()).length, 1);
});
