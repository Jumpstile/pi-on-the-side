import crypto from 'node:crypto';
import { withWriter } from './controller.mjs';
import { isFinishedView, parseCommand, say, INFLIGHT_MS } from './commands.mjs';
import { UUID, isModelSelector } from './control.mjs';
import { laneIsBusy, laneSessionRunning, planBusy, readDiagnostic } from './lane-status.mjs';

// What the command line and the assistant tools share for sending OMP commands to a lane (the rules and the sentences are in commands.mjs).
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Saves one command as a ticket, whatever the lane is doing. A refusal (or a full list) writes nothing. The same id sent again with the
// same command is the same ticket (`duplicate`), so a retry never makes two.
export async function sendCommand(store, line, { env, id = crypto.randomUUID(), proofId } = {}) {
  const parsed = parseCommand(line);
  if (!parsed.ok) return { sent: false, key: parsed.key, cmd: parsed.cmd };
  let duplicate;
  try {
    duplicate = await withWriter(store, async () => {
      const prior = await store.commandRequest(id).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (!prior) { await store.requestCommand(id, line, proofId); return false; }
      if (prior.command !== line || prior.proofId !== proofId) return 'id-used';
      return await store.commandReceipt(id) ? true : 'incomplete-ticket';
    }, { env });
  } catch (error) {
    if (error?.message === 'command queue full') return { sent: false, key: 'queue-full', cmd: parsed.cmd };
    throw error;
  }
  if (typeof duplicate === 'string') return { sent: false, key: duplicate, cmd: parsed.cmd };
  return { sent: true, id, cmd: parsed.cmd, duplicate, busy: !duplicate && parsed.entry.when === 'idle' && await laneIsBusy(store) };
}
// Cancels a ticket that has not started. `row` is how it reads afterwards.
export async function cancelTicket(store, id, { env } = {}) {
  if (!UUID.test(id)) return { found: false };
  let result;
  try { result = await withWriter(store, () => store.cancelCommand(id), { env }); }
  catch (error) { if (error?.message === 'unknown command id') return { found: false }; throw error; }
  return { found: true, cancelled: result.cancelled, row: await ticketRow(store, id) };
}
export async function ticketRow(store, id) { return (await store.commandList()).find(row => row.id === id); }
// One line a person reads: the status, the command, the sentence, and the id.
export const statusLine = (row, lane) => `${row.status}  ${row.command}  ${say(row.reason, { cmd: row.command, lane })}  (id ${row.id})`;
// Waits for a ticket to finish. A ticket still waiting when the time is up is left as it is.
export async function waitForTicket(store, id, { waitMs = 60000, pollMs = 250, until = row => isFinishedView(row.status) } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const row = await ticketRow(store, id);
    if (row && until(row)) return row;
    if (Date.now() >= deadline) return row;
    await sleep(pollMs);
  }
}

// The typing check, run on one lane (a scratch lane the owner chose). Typing is switched on for the lane only while this runs, every
// step goes through the real typed route with all its guards, and each must be confirmed by OMP itself. It never runs on its own and is
// never retried (a failed model step only sends one command to switch the lane back). Returns { ok: true } or { ok: false, text } (plain
// words, with the next step); typing goes back to how it was found.
// The switch-on record carries an end time, so if this process is killed in the middle the lane stops typing by itself.
const STAYS_OFF = ' Next: look at the lane window, then run the check again.';
export async function proveTyping({ store, env, otherModel, version, queueTask, pollMs = 500, waitMs = {} }) {
  const wait = { fresh: 40000, model: 60000, task: 300000, compact: INFLIGHT_MS + 60000, clear: 60000, window: 10000, draft: 4000, ...waitMs };
  const problem = text => ({ ok: false, text });
  if (!isModelSelector(otherModel)) return problem('The check needs a second model. Next: run pots lane command-typing <lane name> prove --other-model <a model name different from the one the lane runs>.');
  if (!await laneSessionRunning(store)) return problem('The lane is not running. Next: start or restore it, then run the check again.');
  if (await laneIsBusy(store) || await planBusy(store)) return problem('The lane is busy. Next: wait until it is idle and has no queued tasks, then run the check again.');
  if ((await store.commandList()).some(row => !isFinishedView(row.status))) return problem('The lane has commands waiting. Next: let them finish or cancel them, then run the check again.');
  const current = (await readDiagnostic(store).catch(() => null))?.model;
  if (!isModelSelector(current)) return problem('The lane did not report which model it runs. Next: wait a few seconds and run the check again.');
  if (otherModel === current) return problem('That model is the one the lane already runs, so a model change would prove nothing. Next: give a different model name with --other-model.');
  const proofId = crypto.randomUUID(), sent = [], steps = [];
  const send = async line => {
    const result = await sendCommand(store, line, { env, proofId });
    if (!result.sent) return null;
    sent.push(result.id);
    return result.id;
  };
  const typed = async (id, ms, confirmed = true) => {
    const row = id && await waitForTicket(store, id, { waitMs: ms, pollMs });
    if (row?.status !== 'done' || (confirmed && row.confirmed !== true)) return null;
    const receipt = await store.commandReceipt(id);
    return receipt?.route === 'typed' ? receipt : null;
  };
  // True only when OMP reports the lane's own model running again.
  const switchedBack = async () => {
    if ((await typed(await send('/switch ' + current), wait.model))?.actual === current) return true;
    // Not confirmed (a switch to the model already running is refused too): go by what the lane reports from now on.
    for (const asked = Date.now(), end = asked + wait.window; ; await sleep(pollMs)) {
      const row = await readDiagnostic(store).catch(() => null);
      if (row?.observedAt > asked) return row.model === current;
      if (Date.now() >= end) return false;
    }
  };
  const until = Date.now() + 2 * Object.values(wait).reduce((sum, ms) => sum + ms, 0);
  const before = await withWriter(store, async () => {
    const state = await store.typedCommands();
    if (state.enabled && state.reason === 'proving') return null;
    await store.setTypedCommands(true, version, 'proving', until, proofId);
    return state;
  }, { env });
  if (!before) return problem('A typing check is already running on this lane.');
  try {
    // 1. A draft in the input box: the command must wait, then run once the box is clear.
    await store.setProofDraft(true);
    await sleep(wait.draft);
    const fresh = await send('/fresh');
    if (!fresh) return problem('The first test command was not saved.' + STAYS_OFF);
    const first = await waitForTicket(store, fresh, { waitMs: wait.fresh, pollMs, until: row => row.reason === 'waiting-window' || row.status !== 'waiting' });
    const guardFailure = row => ['running', 'done'].includes(row?.status)
      ? problem('The lane typed a command while text was in its input box.' + STAYS_OFF)
      : problem('The lane did not report that it was still waiting for the input box.' + STAYS_OFF);
    if (first?.reason !== 'waiting-window') return guardFailure(first);
    for (const end = Date.now() + wait.window; Date.now() < end; ) {
      await sleep(Math.min(pollMs, Math.max(0, end - Date.now())));
      const row = await ticketRow(store, fresh);
      if (row?.reason !== 'waiting-window') return guardFailure(row);
    }
    await store.setProofDraft(false);
    if (!await typed(fresh, wait.fresh, false)) return problem('The lane did not take the typed command once its input box was clear.' + STAYS_OFF);
    steps.push('guard');
    // 2. The model, there and back: OMP must report each one running.
    let previous = current;
    for (const model of [otherModel, current]) {
      const receipt = await typed(await send('/switch ' + model), wait.model);
      const actual = receipt?.actual;
      if (!actual || actual === previous || actual.split('/')[0] !== current.split('/')[0] || (model === current && actual !== current)) {
        const where = await switchedBack().catch(() => false)
          ? ` The lane is on its own model, ${current}.` + STAYS_OFF
          : ` Pi on the Side also could not confirm a switch back to ${current}, so the lane may still be on another model. Next: in the lane window, type /switch ${current}, then run the check again.`;
        return problem('OMP did not confirm a change to a different model from the same provider and back.' + where);
      }
      previous = actual;
    }
    steps.push('model');
    // 3. A compaction after two short turns.
    for (let turn = 0; turn < 2; turn++) {
      const id = await queueTask('Reply with the single word OK.');
      for (const end = Date.now() + wait.task; ; await sleep(pollMs)) {
        const receipt = await store.receipt(id);
        if (receipt?.state === 'completed') break;
        if (['failed', 'aborted', 'expired', 'malformed'].includes(receipt?.state) || Date.now() >= end) return problem('The short test task did not finish.' + STAYS_OFF);
      }
    }
    const compact = await send('/compact');
    if (!await typed(compact, wait.compact)) return problem('OMP did not confirm the typed compaction.' + STAYS_OFF);
    steps.push('compact');
    // 4. Clearing the conversation keeps the lane's session: the lane must still be bound to it.
    const clear = await send('/clear'), clearedAt = Date.now();
    if (!await typed(clear, wait.clear)) return problem('OMP did not confirm the typed clear.' + STAYS_OFF);
    for (const end = Date.now() + 10000; ; await sleep(pollMs)) {
      const row = await readDiagnostic(store).catch(() => null);
      if (row && row.observedAt > clearedAt) {
        if (row.sessionMatches === true && row.sessionFileMatches === true && row.supervisorClosed === false) break;
        return problem('After the clear the lane no longer matches its saved session.' + STAYS_OFF);
      }
      if (Date.now() >= end) return problem('The lane did not report its state after the clear.' + STAYS_OFF);
    }
    steps.push('clear');
    return { ok: true, steps };
  } finally {
    await store.setProofDraft(false).catch(() => {});
    await withWriter(store, async () => {
      if ((await store.typedCommands()).proofId === proofId) await store.setTypedCommands(before.enabled && before.ompVersion === version, version, 'owner');
      for (const id of sent) await store.cancelCommand(id);
    }, { env });
  }
}
