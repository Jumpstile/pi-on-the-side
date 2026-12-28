import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isModelSelector, isStaleLock, LaneEvents, ownerRunning, plain, readJson, startingPid, UUID } from './control.mjs';
import { COMMANDS, isFinishedView, say } from './commands.mjs';
import { withWriter } from './controller.mjs';
import { exists } from './setup.mjs';
import { readWatchState, stallToolsBusy } from './lane-watch.mjs';
import { advisorBrief } from './lane-advisor.mjs';

const fail = message => { throw new Error(message); };
export const LANE_ERRORS = ['invalid model id', 'model switch not verified; task not sent', 'prompt delivery not confirmed; lane start failed',
  'prompt delivery not confirmed; the task may have been queued, so check pots status before queueing it again'];
// Model and failed-start rows describe an attempt the bridge made; they never change idle/busy state.
const MODEL_EVENTS = ['model_switched', 'model_mismatch'];
const SIDE_EVENTS = [...MODEL_EVENTS, 'start_failed'];
// The writer rotates at 32768 bytes, but two writers can each pass that check on the same size; a few extra lines are normal.
const LANE_FILE_MAX = 32768 + 4096;
// Validated lane rows for one lane (control/lane-events.jsonl.1, then the current file), oldest first.
// Fixed fields and vocabularies only; malformed or foreign rows are skipped, never trusted.
// `events` are the idle/busy/plan transitions; `sideEvents` are model and failed-start rows.
async function readLaneRows(root, sessionId) {
  const directory = path.join(root, 'control');
  const events = [], sideEvents = [];
  for (const name of ['lane-events.jsonl.1', 'lane-events.jsonl']) {
    const file = path.join(directory, name);
    try {
      const stat = await plain(file);
      if (stat.size > LANE_FILE_MAX) fail('file too large');
      const content = await fs.readFile(file, 'utf8');
      for (const line of content.split('\n')) {
        if (!line) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || Object.keys(row).some(key => !['version','seq','time','pid','sessionId','event','planId','state','reason','dropped','requested','model'].includes(key)) ||
            row.version !== 1 || !Number.isSafeInteger(row.seq) || row.seq < 1 || !Number.isSafeInteger(row.time) ||
            !Number.isSafeInteger(row.pid) || row.pid < 1 || row.sessionId !== sessionId ||
            !['idle','busy','plan_done','plan_unknown',...SIDE_EVENTS].includes(row.event) ||
            (row.planId !== undefined && !UUID.test(row.planId)) ||
            (row.requested !== undefined && !isModelSelector(row.requested)) || (row.model !== undefined && !isModelSelector(row.model)) ||
            (row.state !== undefined && !['completed','exhausted','unknown','failed','aborted','expired','malformed'].includes(row.state))) continue;
        // Rows written by older versions: "unknown" reads as failed and "exhausted" as completed.
        if (row.event === 'plan_unknown') row.event = 'plan_done';
        if (row.state === 'unknown') row.state = 'failed';
        if (row.state === 'exhausted') row.state = 'completed';
        (SIDE_EVENTS.includes(row.event) ? sideEvents : events).push(row);
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const order = (a, b) => a.time - b.time || a.seq - b.seq;
  return { events: events.sort(order), sideEvents: sideEvents.sort(order) };
}
export const readLaneEvents = async (root, sessionId) => (await readLaneRows(root, sessionId)).events;

// What a lane's saved OMP session says a person must know. Only assistant, user and tool messages and tool starts say anything about the current turn;
// usage, activation, reminder, context-note and title rows are bookkeeping and never count. A finished tool leaves no row except its result message.
// { kind: 'error', at, reason, retryAt? }: the last model reply ended in an error. { kind: 'ask', at }: OMP's ask tool, which waits for a person as long as it takes, has no answer.
// { kind: 'wait', at }: a message or tool result has no model reply yet. { kind: 'tool', at }: an open tool call.
export const NO_REPLY_MS = 300000;
// Automatic recovery (see lane-watch.mjs): at most MAX_RECOVERIES per stall, at least RECOVER_GAP_MS apart; a stop with no retry time from the provider is tried again after STOP_WAIT_MS.
export const MAX_RECOVERIES = 3, RECOVER_GAP_MS = 600000, STOP_WAIT_MS = 300000;
const TAIL_START = 65536, TAIL_MAX = 4 * 1024 * 1024; // the window grows 64 KiB, 256 KiB, 1 MiB, 4 MiB
function stopOf(message, at) {
  if (message.stopReason !== 'error') return null;
  const rate = message.errorStatus === 429, wait = /retry-after-ms=(\d{1,12})\b/.exec(typeof message.errorMessage === 'string' ? message.errorMessage.slice(0, 2000) : '');
  const done = Number.isSafeInteger(message.completedAt) && message.completedAt > 0 ? message.completedAt : at;
  return { kind: 'error', at: done, reason: rate ? 'rate_limited' : 'model_error', ...(rate && wait ? { retryAt: done + Number(wait[1]) } : {}) };
}
// Rows are read newest first up to the message that opened the current turn. undefined: the rows given end before that message, so more must be read.
function sessionTurn(lines, since) {
  const answered = new Set();
  let last = null, ask = null, running = null, aborted = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const at = Date.parse(row?.timestamp);
    if (since !== undefined && Number.isFinite(at) && at < since) return ask ?? running ?? last ?? { kind: 'inactive', at: since };
    if (row?.type === 'custom' && row.customType === 'tool_execution_start') {
      const { toolCallId, toolName, startedAt } = row.data ?? {};
      if (typeof toolCallId !== 'string' || !toolCallId || answered.has(toolCallId) || !Number.isFinite(at)) continue;
      const start = typeof startedAt === 'number' ? startedAt : Date.parse(startedAt);
      const opened = Number.isFinite(start) ? start : at;
      if (toolName === 'ask') ask ??= { kind: 'ask', at: opened };
      else if (!running || opened < running.at) running = { kind: 'tool', at: opened, ...(typeof toolName === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(toolName) ? { tool: toolName } : {}) };
      continue;
    }
    if (row?.type !== 'message') continue;
    const message = row.message;
    if (message?.role === 'toolResult') { answered.add(message.toolCallId); last ??= { kind: 'wait', at }; continue; }
    // Startup can write an aborted reply for the old process. An abort after a new user turn is real.
    if (since !== undefined && message?.role === 'assistant' && message.stopReason === 'aborted') { aborted = true; continue; }
    if (since !== undefined && message?.role === 'assistant' && typeof message.stopReason !== 'string') continue;
    if (aborted && message?.role === 'user') return ask ?? running ?? last;
    if (message?.role !== 'assistant') last ??= { kind: 'wait', at };
    return ask ?? running ?? last ?? stopOf(message, at);
  }
  return undefined;
}
// Reads only the end of the file (it can be very large), in growing steps, and never follows a link.
export async function scanSessionTail(file, inspect, max = TAIL_MAX) {
  if (typeof file !== 'string' || !file) return;
  await plain(file);
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    for (let length = TAIL_START; ; length *= 4) {
      const start = Math.max(0, size - length), buffer = Buffer.alloc(size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      lines.pop(); // Do not count a row that has not been fully saved yet.
      if (start > 0) lines.shift(); // the window starts inside a row
      const turn = inspect(lines);
      if (turn !== undefined) return turn;
      if (start === 0 || length >= max) return;
    }
  } finally { await handle.close(); }
}

export async function readSessionTail(file, { since } = {}) {
  const turn = await scanSessionTail(file, lines => sessionTurn(lines, since));
  return turn !== undefined ? turn : since === undefined ? null : { kind: 'inactive', at: since };
}

export async function hasSavedUserTurn(file, text, since) {
  return (await scanSessionTail(file, lines => {
    for (let i = lines.length - 1; i >= 0; i--) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row?.type !== 'message' || row.message?.role !== 'user') continue;
      const at = Date.parse(row.timestamp);
      if (Number.isFinite(at) && at < since) return false;
      const { content } = row.message;
      if (content === text || (Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' && content[0].text === text)) return true;
    }
  })) === true;
}

// Did the model answer since `since`? After a restart that is the proof the lane took up its work again, whether it went on
// by itself or a waiting task was started: an aborted or failed reply, a tool result and startup rows are not.
export async function hasReplySince(file, since) {
  return (await scanSessionTail(file, lines => {
    for (let i = lines.length - 1; i >= 0; i--) {
      let row;
      try { row = JSON.parse(lines[i]); } catch { continue; }
      if (row?.type !== 'message') continue;
      if (Date.parse(row.timestamp) < since) return false;
      const { role, stopReason } = row.message ?? {};
      if (role === 'assistant' && typeof stopReason === 'string' && stopReason !== 'error' && stopReason !== 'aborted') return true;
    }
  })) === true;
}

// What a person must be told about a lane that is running, from OMP's own state (busy: working or waiting; idle: ready for a message) and the session's newest turn.
// stopped: idle after a model error. question: busy on a question nobody answered. silent: busy, but a message or tool result has had no reply for NO_REPLY_MS.
export function laneNotice(busy, tail, now, toolGraceMs = Infinity) {
  if (!tail) return null;
  if (tail.kind === 'error') return busy ? null : { kind: 'stopped', since: tail.at, reason: tail.reason, ...(tail.retryAt ? { retryAt: tail.retryAt } : {}) };
  if (!busy) return null;
  if (tail.kind === 'ask') return { kind: 'question', since: tail.at };
  return now - tail.at >= (tail.kind === 'tool' ? toolGraceMs : NO_REPLY_MS) ? { kind: 'silent', since: tail.at } : null;
}
// Local time of day (American English, 12-hour); the date too when it is not today.
const clockWords = (ms, now) => {
  const at = new Date(ms), time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s+/g, ' ').toLowerCase();
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} at ${time}`;
};
export function noticeWords(notice, now, lane) {
  const named = lane && lane !== 'default';
  if (notice.kind === 'unconfirmed') return `delivery not confirmed: OMP has not confirmed it took the last task (sent ${clockWords(notice.since, now)}, the lane's local time) and may still run it; it is not sent again. Look at the lane's window before you send it again; to give up on it, cancel the task`;
  if (notice.kind === 'question') return `waiting for your answer to a question (asked ${clockWords(notice.since, now)}, the lane's local time); answer or cancel it in the lane's window, because restoring the lane would ask it again`;
  if (notice.toolsBusy) return `waiting since ${clockWords(notice.since, now)} (the lane's local time): a program it started was using CPU when this was flagged, so it may still be working; it is not restarted while that goes on`;
  if (notice.openStep) return `waiting since ${clockWords(notice.since, now)} (the lane's local time) on a step that has not finished; close its window only if that step should have ended, because closing stops it` + (named ? ` (then run pots lane restore ${lane})` : '');
  if (notice.kind === 'silent') return `not responding: no reply to a message since ${clockWords(notice.since, now)} (the lane's local time)` + (named ? `; if it does not recover by itself, close its window (this stops any tool still running), then run pots lane restore ${lane}` : '');
  if (notice.retryAt > now) return `stopped by a rate limit; try again after ${clockWords(notice.retryAt, now)} (the lane's local time)`;
  return `stopped by ${notice.reason === 'rate_limited' ? 'a rate limit' : 'an error'}; ready to retry` + (named ? `: run pots lane retry ${lane}` : '');
}
// The notice for a lane that is running now, with its words (and, for a stop, whether the wait is over); null when there is nothing to tell. A session that cannot be read says nothing.
export async function runningLaneNotice(events, sessionFile, now, lane, root) {
  const last = events.filter(row => row.event === 'idle' || row.event === 'busy').at(-1);
  const watch = root && await readWatchState(root).catch(() => null);
  const tail = await readSessionTail(sessionFile).catch(() => null);
  let notice = last && laneNotice(last.event === 'busy', tail, now);
  if (watch?.pid && now - watch.updatedAt <= 2 * Math.max(watch.pollMs, 15000) &&
      (!last || watch.updatedAt >= last.time && watch.pid === last.pid)) {
    // The watcher's state says neither that a program is using CPU (its log line does) nor that a step is still running (the session does). Either way the lane is waiting, not silent.
    // CPU first, so that these words and the watcher's line say the same about one stall.
    if (watch.state === 'not_responding' && watch.since !== null) notice = { kind: 'silent', since: watch.since,
      ...(await stallToolsBusy(root, watch.since).catch(() => false) ? { toolsBusy: true } : tail?.kind === 'tool' ? { openStep: true } : {}) };
    else if (watch.state === 'busy' && notice?.kind === 'silent') notice = null;
  }
  // A task OMP has not confirmed it took says so first: the session cannot show a message that may never arrive.
  const snapshot = root && await readDiagnostic({ config: { root } }).catch(() => null);
  if (Number.isSafeInteger(snapshot?.unconfirmedSince) && now - snapshot.observedAt < SNAPSHOT_FRESH_MS) notice = { kind: 'unconfirmed', since: snapshot.unconfirmedSince };
  return notice && { ...notice, ...(notice.kind === 'stopped' ? { ready: !(notice.retryAt > now) } : {}), text: noticeWords(notice, now, lane) };
}

// The newest automatic recovery of a lane, written by its watcher (lane-watch.mjs) next to its log; null when there is none or it cannot be read.
// { at, action: 'continue' | 'restart', count, ok, ownerNeeded }: what was done, when, how many tries this stall has used, whether it worked, and whether the tries ran out.
export const RECOVERY_FILE = 'lane-watch-recovery.json';
const RECOVERY_SHOWN_MS = 24 * 3600000;
export async function readRecovery(root, now = Date.now()) {
  try {
    const v = await readJson(path.join(root, 'control', RECOVERY_FILE));
    const ok = v && Object.keys(v).sort().join() === 'action,at,count,ok,ownerNeeded,version' && v.version === 1 && ['continue', 'restart'].includes(v.action) &&
      Number.isSafeInteger(v.at) && Number.isSafeInteger(v.count) && v.count >= 1 && typeof v.ok === 'boolean' && typeof v.ownerNeeded === 'boolean';
    return ok && now - v.at < RECOVERY_SHOWN_MS ? v : null;
  } catch { return null; }
}
export function recoveryWords(rec, now) {
  const when = `${clockWords(rec.at, now)} (the lane's local time)`;
  if (rec.ownerNeeded) return `automatic recovery stopped after ${rec.count} tries, the last at ${when}; the owner is needed`;
  const what = rec.ok ? (rec.action === 'restart' ? "closed the lane's OMP process and restored it, and it took up its work again" : 'asked it to continue')
    : (rec.action === 'restart' ? 'could not restart the lane and confirm it took up its work again' : 'could not ask the lane to continue');
  return `last automatic recovery: ${what} at ${when}, try ${rec.count} of ${MAX_RECOVERIES}`;
}
// A lane's state text with its newest automatic recovery, for `pots lane list`.
export const withRecovery = (text, rec, now) => rec ? `${text} (${recoveryWords(rec, now)})` : text;

// Asks the running lane to switch models and waits for OMP's own report of the running model.
// Only `verified` is success. Every other outcome (unknown or ambiguous name, mismatch, nothing
// observed, no reply in time) is a failure and the caller must not send a task.
export async function switchModel(store, requested, { env, modelWaitMs = 60000, modelPollMs = 250 } = {}) {
  if (!isModelSelector(requested)) return { verified: false, state: 'invalid', requested: String(requested), observation: 'Give one model name or provider/id exactly as OMP lists it (no spaces).' };
  const id = crypto.randomUUID();
  await withWriter(store, () => store.requestCommand(id, `/model ${requested}`), { env });
  const deadline = Date.now() + modelWaitMs;
  let receipt = await store.commandReceipt(id);
  while (['queued', 'dispatching'].includes(receipt?.state) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, modelPollMs));
    receipt = await store.commandReceipt(id);
  }
  let note;
  if (receipt?.state === 'queued') {
    // Never leave a switch pending that could fire after the caller has given up.
    await withWriter(store, () => store.cancelCommand(id), { env });
    receipt = await store.commandReceipt(id);
    if (receipt?.state === 'cancelled') note = 'No reply from the lane in time (not running, busy or bridge disabled); the request was cancelled.';
    else if (receipt?.state === 'queued') note = 'No reply from the lane in time, and the cancel could not be recorded, so the request may still be sent. Check the lane status.';
  } else if (receipt?.state === 'dispatching') note = 'The lane did not finish the switch in time; its outcome was not seen. Check the lane status.';
  return { verified: receipt?.state === 'verified', id, state: receipt?.state ?? 'not_found', requested,
    ...(receipt?.resolved ? { resolved: receipt.resolved } : {}), ...(receipt?.actual ? { actual: receipt.actual } : {}),
    observation: note ?? receipt?.observation };
}

// A queued task is refused while the newest model switch is unproven (the same condition that
// stops the supervisor admitting plans), so nothing is silently parked behind a bad switch.
// An unreadable receipt fails closed. A later verified switch clears it.
export async function requireModelProven(store) {
  let hold;
  try { hold = await store.modelHold(); } catch { fail('model switch not verified; task not sent'); }
  if (hold) fail('model switch not verified; task not sent');
}

// A lane is running only while its supervisor lock names the live process that wrote it. A task queued for a lane that is not running waits until the lane is restored.
// The lock row of a running lane ({ pid, startedAt, ... }: startedAt is when this OMP process's bridge opened), or null.
export async function laneSessionLock(store, expectedPid) {
  const file = path.join(store.config.root, 'supervisor-' + store.config.sessionId + '.lock');
  let lock;
  try { lock = await readJson(file); } catch { return null; }
  if (!Number.isSafeInteger(lock?.pid) || lock.pid < 1) return null;
  if (expectedPid !== undefined) {
    if (lock.sessionId !== store.config.sessionId) return null;
    // The launched OMP starts a second OMP that holds the session; its own snapshot names the launched one as its parent.
    if (lock.pid !== expectedPid) { const snap = await readDiagnostic(store).catch(() => null); if (snap?.pid !== lock.pid || snap.parentPid !== expectedPid) return null; }
  }
  return await isStaleLock(file) ? null : lock;
}
export async function laneSessionRunning(store, expectedPid) { return await laneSessionLock(store, expectedPid) !== null; }
// Any queued task, or one that is running: nothing more may be queued for the lane then. A task that was cancelled or ran out of time before it started is neither.
export async function planBusy(store) {
  for (const id of await store.ids()) {
    const receipt = await store.receipt(id);
    if (!receipt && (await store.cancelled(id).catch(() => false) || await store.expiredUnstarted(id) !== null)) continue;
    if (!receipt || ['reserved', 'submitting', 'submitted', 'waiting'].includes(receipt.state)) return true;
  }
  return false;
}

// The newest snapshot the lane wrote about itself (every 2 seconds), or null when there is none yet. Anything else that goes wrong is thrown.
// A running lane replaces this file atomically every few seconds; a read that lands on the swap ("file changed") is simply read again.
export async function readDiagnostic(store) {
  const file = path.join(store.config.root, 'control', 'dispatch-diagnostic.json');
  for (let attempt = 0; ; attempt++) {
    try {
      const stat = await plain(file);
      if (stat.size <= 65536) {
        const value = await readJson(file);
        if (value?.version === 1 && Number.isSafeInteger(value.observedAt) && typeof value.supervisorClosed === 'boolean' && typeof value.supervisorLockHeld === 'boolean') return value;
      }
      return null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error?.message === 'file changed' && attempt < 4) continue;
      throw error;
    }
  }
}
// Busy by the lane's own last snapshot; a lane that has written none is not called busy.
export async function laneIsBusy(store) {
  const row = await readDiagnostic(store).catch(() => null);
  return Boolean(row) && (row.idle === false || row.pendingMessages === true || Boolean(row.activeState));
}
// What the commands sent to a lane are doing, for the status tool and `pots lane list`; null when there is nothing to say.
// A problem (failed, refused or timed out) counts for one hour.
const PROBLEM_SHOWN_MS = 3600000;
export async function commandSummary(store, now = Date.now()) {
  const rows = await store.commandList({ sinceMs: PROBLEM_SHOWN_MS });
  const open = rows.filter(row => !isFinishedView(row.status)), running = open.find(row => row.status === 'running');
  const problem = rows.filter(row => ['failed', 'refused', 'timed out'].includes(row.status) && now - row.updatedAt < PROBLEM_SHOWN_MS).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!open.length && !problem) return null;
  const shown = row => ({ id: row.id, command: row.command, status: row.status, reason: say(row.reason, { cmd: row.command }) });
  return { waiting: open.filter(row => row.status === 'waiting').length, running: open.filter(row => row.status === 'running').length,
    next: open.length ? shown(running ?? open[0]) : null, lastProblem: problem ? { ...shown(problem), at: problem.updatedAt } : null };
}
// One short clause for `pots lane list`: the command running, else the one waiting first and how many follow, else a recent problem.
export const commandClause = summary => !summary ? '' : summary.running ? `command ${summary.next.command} running`
  : summary.next ? `command ${summary.next.command} waiting (${summary.next.reason})${summary.waiting > 1 ? `, ${summary.waiting - 1} more after it` : ''}`
    : `last command ${summary.lastProblem.command} ${summary.lastProblem.status}: ${summary.lastProblem.reason}`;
export const NOT_RUNNING_NOTE = 'queued, session not running';
export const NOT_RUNNING_WARNING = 'Warning: this lane\'s session is not running, so nothing will pick this task up yet. Next: restore the lane with pots lane restore (the task waits for it), or cancel the task with pots cancel if you no longer want it.';

// Start a lane task: switch to the requested model (retrying a switch OMP reports as not matching),
// send the task only after OMP proves it, then confirm the task was stored. Every failure leaves a `start_failed` lane row, except the queue's
// own refusals (full, text not accepted): those are the reason itself and nothing was lost. `enqueue` stores the task and returns its plan id.
const RETRY_STATES = new Set(['mismatch', 'returned-unverified']);
export async function startLaneTask({ store, model, enqueue, env, tries = 6, retryDelayMs = 1000, ...timing }) {
  let result, attempts = 0;
  const events = new LaneEvents(store.config.root, store.config.sessionId);
  const failed = async reason => { events.record('start_failed', { reason }); await events.flush(); };
  do {
    if (attempts) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    result = await switchModel(store, model, { env, ...timing });
  } while (!result.verified && RETRY_STATES.has(result.state) && ++attempts < tries);
  if (!result.verified) {
    if (result.state !== 'invalid') await failed('model_unverified');
    return { started: false, model: result };
  }
  // The queue's own refusals pass through unchanged. A failure of the disk or folder (it carries an OS error code, e.g. disk full) leaves a row.
  let planId;
  try { planId = await enqueue(); } catch (e) { if (typeof e?.code === 'string') await failed('prompt_not_delivered'); throw e; }
  // The task is stored now. One failed read of the plan list must not make it look undelivered (the coordinator would queue it a second time):
  // a passing error (a scanner or indexer holding the folder) is retried briefly, as Store.cancelled does.
  let stored = [], listed = false;
  for (const deadline = Date.now() + 500; ;) {
    try { stored = await store.ids(); listed = true; break; }
    catch { if (Date.now() >= deadline) break; await new Promise(resolve => setTimeout(resolve, 10)); }
  }
  // A list that never could be read does not show the task is missing: it may well be queued.
  if (!stored.includes(planId)) { await failed('prompt_not_delivered'); fail(LANE_ERRORS[listed ? 2 : 3]); }
  return { started: true, planId, model: result };
}

// Plain words for why a plan did not complete. Only the reasons a person meets after closing or restarting a lane are spelled out; any other reason is shown as its own words.
const PLAN_REASONS = { supervisor_shutdown: 'the lane was closed before OMP reported the task finished', restart: 'OMP was closed or restarted before the task finished',
  end_not_matched_to_message: "OMP's end of turn could not be matched to the task" };
// A restore marks every unfinished task, also one saved but never sent, so it cannot say OMP went on with it.
const RESUMED_WORDS = 'OMP was restored before the task finished; whether it went on with it is not confirmed, and the plan is not replayed, so check the lane before sending it again';
const CONTINUED_WORDS = "OMP said it would go on by itself after its turn, and the bridge could not match what followed, so it cannot confirm the result; check the lane's files before running it again";
// A receipt for an end that could not be matched after OMP's last matched turn end said it would go on by itself (control.mjs sets `continued`).
const continuedEnd = row => row?.reason === 'end_not_matched_to_message' && row.continued === true;
const planReasonWords = (reason, resumed, continued) => reason === 'restart' && resumed ? RESUMED_WORDS : continued ? CONTINUED_WORDS : typeof reason === 'string' && reason ? PLAN_REASONS[reason] ?? reason.replace(/_/g, ' ') : null;

async function laneSummary({ store, lockFile, launch }, connection) {
  const directory = path.join(store.config.root, 'control');
  const { events, sideEvents } = await readLaneRows(store.config.root, store.config.sessionId);
  const lastEvent = events.at(-1);
  const receipts = [], unreadable = [], ids = await store.ids();
  let queuedCount = 0, lastQueuedId = null;
  // One unusable plan or receipt is reported by itself (like bridge_status); the other plans are still counted.
  for (const id of ids) {
    try {
      if (!UUID.test(id)) fail('invalid plan identity');
      const receipt = await store.receipt(id);
      if (receipt && (receipt.id !== id || receipt.sessionId !== store.config.sessionId ||
          !['reserved','submitting','submitted','waiting','completed','failed','aborted','expired','malformed'].includes(receipt.state))) fail('invalid receipt identity');
      if (receipt) { receipts.push(receipt); continue; }
      const expiredAt = await store.expiredUnstarted(id);
      // A task cancelled before it was sent never runs, so it is not queued (the lane records it as cancelled).
      if (expiredAt !== null) receipts.push({ id, state: 'expired', reason: 'expired_before_submission', updatedAt: expiredAt });
      else if (!await store.cancelled(id)) { queuedCount++; lastQueuedId ||= id; }
    } catch { unreadable.push({ id, state: 'unreadable', problem: 'This plan or its receipt file could not be read. The other plans are shown normally.' }); }
  }
  // An unproven model switch holds queued plans (Store.modelHold); a read failure here only hides the flag.
  let hold = null;
  try { hold = await store.modelHold(); } catch { hold = null; }
  const modelBlocked = queuedCount > 0 && hold !== null;
  const diagnosticRow = await readDiagnostic(store);
  // Busy or idle comes only from the last idle/busy row: a finished or cancelled plan says nothing about whether OMP itself stopped.
  // A busy lane whose OMP process no longer exists (killed, crashed) is gone.
  const lastState = events.filter(row => row.event === 'idle' || row.event === 'busy').at(-1);
  const lock = await laneSessionLock(store), alive = lock !== null;
  // Whether a bridge runs this lane now, by the rule `pots lane list` uses: its lock is there and not left over (also when it cannot be read).
  const laneUp = alive || await exists(lockFile) && !await isStaleLock(lockFile);
  // A lane a command is opening now is neither running nor stopped: nothing is to be restored or recovered.
  const starting = !laneUp && await startingPid(store.config.root) !== null;
  // The OMP that wrote a row is gone when no program has its process number, or another program has it now.
  const pidGone = async row => row.pid !== lock?.pid && !await ownerRunning(row.pid, row.time, { now: store.now });
  const goneUnexpectedly = !starting && lastState?.event === 'busy' && (!laneUp || await pidGone(lastState) ||
    (diagnosticRow?.supervisorClosed === true && diagnosticRow.observedAt >= lastState.time));
  const status = goneUnexpectedly ? 'gone' : lastState?.event === 'busy' && !starting ? 'busy' : 'idle';
  // A plan that was running when its bridge stopped (OMP restarted, crashed or was closed, or only the bridge was switched off) and never finished: no bridge runs the lane, or the OMP process that wrote the last state is gone.
  const running = receipts.find(row => ['reserved','submitting','submitted','waiting'].includes(row.state));
  const eventReceipt = lastEvent?.planId && receipts.find(row => row.id === lastEvent.planId);
  const lastReceipt = receipts.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  const lastPlanId = lastEvent?.planId || lastReceipt?.id || lastQueuedId || null;
  const lastPlanState = eventReceipt?.state || lastEvent?.state ||
    (lastEvent?.event === 'busy' ? 'busy' : lastReceipt?.state || (lastQueuedId ? 'queued' : null));
  // The reason a plan did not complete, from the same source as its state. A lane whose last plan completed is never called stopped (it has nothing to continue).
  const reasonSource = eventReceipt || (lastEvent?.state ? lastEvent : lastEvent?.event === 'busy' ? null : lastReceipt);
  const lastPlanContinued = lastPlanState === 'failed' && continuedEnd(reasonSource);
  const lastPlanReason = ['failed','malformed','aborted','expired'].includes(lastPlanState) ? planReasonWords(reasonSource?.reason, reasonSource?.resumed === true, lastPlanContinued) : null;
  const stopped = !starting && Boolean(running) && lastPlanState !== 'completed' && (!laneUp || (lastState !== undefined && await pidGone(lastState)));
  const finishedIdle = status === 'idle' && ['completed','failed','aborted','expired','malformed'].includes(lastPlanState);
  // `actual` is OMP's own live report written by the adapter each sample; the last
  // switch row supplies what was requested and whether OMP proved it.
  const lastModel = sideEvents.filter(row => MODEL_EVENTS.includes(row.event)).at(-1);
  const actual = diagnosticRow ? (isModelSelector(diagnosticRow.model) ? diagnosticRow.model : null) : lastModel?.model ?? null;
  // A proven switch stays `verified` only while OMP still reports that model.
  const model = { actual, requested: lastModel?.requested ?? null,
    state: !lastModel ? null : lastModel.event === 'model_mismatch' ? 'mismatch' : actual === lastModel.model ? 'verified' : 'changed-since',
    holdingPlans: Boolean(hold) };
  // A failed start stays actionable until the lane reports anything newer, or the model is switched (the documented recovery).
  const lastStart = sideEvents.filter(row => row.event === 'start_failed').at(-1);
  const lastSwitch = sideEvents.filter(row => row.event === 'model_switched').at(-1);
  const startFailed = Boolean(lastStart) && ![lastEvent, lastSwitch].some(row => row && row.time > lastStart.time);
  // What a person must be told about a lane that is running now (see laneNotice); it never changes the busy/idle status or how finished lanes are reported.
  const notice = alive && status !== 'gone' ? await runningLaneNotice(events, launch?.sessionFile, Date.now(), connection, store.config.root) : null;
  // When the OMP running now was restored: its own lock says so (`restored`, written when its bridge opened: control.mjs, Supervisor.open), whether or not a task was running then. A plan that was running then also carries `resumed`, stamped just after; the later time wins.
  // Only the OMP running now counts: its lock, or a receipt stamped at or after that lock. A lock without `restored` (an older version, or a lane that was never restored) says nothing.
  const restoredAt = alive ? Math.max(0, lock.restored === true ? lock.startedAt : 0, ...receipts.filter(row => row.resumed === true && row.updatedAt >= lock.startedAt).map(row => row.updatedAt)) : 0;
  // When this bridge freed held queued tasks by itself (an idle row with reason hold_released since the OMP running now opened its bridge).
  const releasedAt = alive ? events.filter(row => row.event === 'idle' && row.reason === 'hold_released' && row.time >= lock.startedAt).at(-1)?.time : undefined;
  const found = alive ? await readRecovery(store.config.root) : null, recovery = found && { ...found, text: recoveryWords(found, Date.now()) }, ownerNeeded = Boolean(found?.ownerNeeded);
  // Commands sent to the lane (see commands.mjs). A failed or timed-out one that is newer than the lane's last idle row needs attention.
  // A model change has its own rule above (model.state and the failed-start row), so it is not counted twice.
  const commands = await commandSummary(store).catch(() => null);
  const commandProblem = Boolean(commands?.lastProblem) && ['failed', 'timed out'].includes(commands.lastProblem.status) && commands.lastProblem.at > (lastState?.time ?? 0) &&
    COMMANDS[commands.lastProblem.command.slice(1)]?.holds !== 'model';
  const needsAttention = finishedIdle || goneUnexpectedly || stopped || Boolean(notice) || ownerNeeded || modelBlocked || model.state === 'mismatch' || startFailed || unreadable.length > 0 || commandProblem;
  // Identity describes durable actionable facts, never observedAt/updatedAt or
  // periodic idle samples. A supervisor restart must not re-emit an old result.
  const facts = [];
  if (finishedIdle) {
    if (!UUID.test(lastPlanId)) fail('missing finished plan identity');
    const finished = receipts.filter(row => ['completed','failed','aborted','expired','malformed'].includes(row.state))
      .map(row => [row.id, row.state]);
    if (!finished.some(([id]) => id === lastPlanId)) finished.push([lastPlanId, lastPlanState]);
    facts.push(['finished', finished.sort(([a], [b]) => a.localeCompare(b))]);
  }
  if (goneUnexpectedly) facts.push(['gone', lastState.pid, lastState.seq, lastState.time, lastState.planId ?? null]);
  if (stopped) facts.push(['stopped', running.id, running.state]);
  if (modelBlocked) facts.push(['model-hold', hold.id]);
  if (model.state === 'mismatch') facts.push(['model', lastModel.requested ?? null, lastModel.model ?? null, lastModel.seq, lastModel.time]);
  if (startFailed) facts.push(['start_failed', lastStart.seq, lastStart.time]);
  if (unreadable.length) facts.push(['unreadable', unreadable.map(row => row.id).sort()]);
  if (notice) facts.push(['notice', notice.kind, notice.since]);
  if (ownerNeeded) facts.push(['owner', found.at]);
  if (commandProblem) facts.push(['command', commands.lastProblem.id, commands.lastProblem.status]);
  const eventId = needsAttention && UUID.test(store.config.sessionId) && facts.length
    ? crypto.createHash('sha256').update(JSON.stringify([1, store.config.sessionId, facts])).digest('hex') : null;
  // An idle lane with no bridge running it is said to be not running. The facts above keep `status`: a result of a lane that was closed afterwards is still news.
  return { connection, lane: store.config.sessionId, status: starting ? 'starting' : status === 'idle' && !laneUp ? 'not_running' : status, lastEventTime: lastEvent?.time ?? null,
    lastPlanId, lastPlanState, ...(lastPlanContinued ? { lastPlanContinued } : {}), ...(lastPlanReason ? { lastPlanReason } : {}), queuedCount, ...(queuedCount > 0 && !alive && !starting ? { queuedNote: NOT_RUNNING_NOTE } : {}),
    needsAttention, eventId, model, ...(commands ? { commands } : {}), ...(notice ? { notice } : {}), ...(recovery ? { recovery } : {}), ...(restoredAt ? { restoredAt } : {}), ...(releasedAt ? { releasedAt } : {}), ...(stopped ? { stopped: true, next: connection === 'default' ? 'Stopped: a task was running and no bridge is running it any more. Next: this lane is not a named connection, so run pots install, then pots status to see its name.' : `Stopped: a task was running and no bridge is running it any more. Next: run pots lane restore ${connection} to continue it.` } : {}), ...(unreadable.length ? { unreadable } : {}) };
}
// The one event id of a lane whose files cannot be read. The watchdog forgets it once the lane reads normally, so a later failure wakes the coordinator again.
export const unreadableEventId = lane => UUID.test(lane) ? crypto.createHash('sha256').update(JSON.stringify([1, lane, [['lane-unreadable']]])).digest('hex') : null;
// The session id (`lane`) is only for the wake-up watchdog on this PC (`internal`); the assistant never receives it.
// One lane whose files cannot be read is marked by itself; the other lanes are still reported.
function unreadableLane({ store }, connection) {
  const lane = store.config.sessionId;
  return { connection, lane, status: 'unknown', lastEventTime: null, lastPlanId: null, lastPlanState: null, queuedCount: 0, needsAttention: true,
    eventId: unreadableEventId(lane),
    model: { actual: null, requested: null, state: null, holdingPlans: false },
    unreadable: [{ id: 'lane', state: 'unreadable', problem: 'This lane\'s status files could not be read. The other lanes are shown normally.' }] };
}
export async function lanesStatus(connections, { internal = false } = {}) {
  const lanes = [];
  for (const row of connections) {
    let summary;
    try { summary = await laneSummary(row.loaded, row.name); } catch { summary = unreadableLane(row.loaded, row.name); }
    const { lane, ...visible } = summary; lanes.push(internal ? { lane, ...visible } : visible);
  }
  const anyRunning = lanes.some(row => row.status === 'busy' || row.status === 'starting');
  return { lanes, anyRunning, nextWakeUpSeconds: anyRunning ? 120 : null,
    note: 'Read-only state summary. Every finished plan has a definite state (completed, failed, malformed, aborted or expired) with a plain reason; none is ever replayed, and a plan that did not complete holds queued plans for only a few seconds. Schedule any wake-up at the shortest interval your client allows; nextWakeUpSeconds is only a ceiling.' };
}
// A lane that shows busy, in words: is a turn running or has it ended, when the saved session was last written, and the tool the turn waits on. From the lane's own snapshot (written every 2 seconds) and its session file; it never changes the state.
// The words say "turn ended" only when OMP itself says it is idle (fresh snapshot, nothing pending, no plan active): the bridge is then holding the lane busy (see docs/operations.md), and the one way out by hand is /bridge enable in the lane's window.
// Returns { text, ended, working }: `ended` is true when the words say "turn ended"; `working` only when OMP itself says it is not idle (a fresh snapshot written by the OMP process `pid`).
// "turn running" below is only the absence of "turn ended" (it is also said when there is no snapshot), so it is not proof that OMP is working.
const SNAPSHOT_FRESH_MS = 30000;
export async function turnWords(store, sessionFile, now, pid) {
  const snapshot = await readDiagnostic(store).catch(() => null);
  const tail = await readSessionTail(sessionFile).catch(() => null);
  const written = typeof sessionFile === 'string' ? await fs.stat(sessionFile).then(stat => stat.mtimeMs, () => null) : null;
  const wrote = written === null ? '' : `session file last written ${clockWords(written, now)}`;
  const fresh = Boolean(snapshot) && now - snapshot.observedAt < SNAPSHOT_FRESH_MS;
  if (fresh && snapshot.idle === true && snapshot.pendingMessages === false && !snapshot.activeState)
    return { ended: true, working: false, text: `turn ended: OMP is idle but the bridge still shows busy${wrote ? ` (${wrote})` : ''}; the bridge frees it by itself after about a minute, and if this lasts longer, type /bridge enable in the lane's window` };
  const waiting = tail?.kind === 'ask' ? 'waiting for your answer to a question' : tail?.kind === 'tool' && tail.tool ? `waiting on tool ${tail.tool}` : '';
  return { ended: false, working: fresh && snapshot.idle === false && Number.isSafeInteger(pid) && snapshot.pid === pid, text: ['turn running', wrote, waiting].filter(Boolean).join(', ') };
}
// What an idle OMP is waiting on: background jobs that OMP tracks and its session does not show as ended. Row shapes seen in OMP 19.5.1 (see docs/operations.md):
// a job starts in a toolResult, in message.details.backgroundJobs[] ({ id, deadlineAt, observeOnly }) for `cmd &`, or in message.details.async ({ state: 'running', jobId, jobIds, type }) for a call OMP moved to the background and for helpers;
// it ends in any row that lists it with a status other than running (details.jobs[]: the async-result message, or the result of wait), in its job_result row (which also says in progress[] which helpers of the call are finished),
// or in the result of a kill (details.proc.cancelled[]), which OMP writes before the async-result row.
// Only rows since `since` (when this OMP's bridge opened) count, because jobs end with their OMP process; a job past its deadline is not counted. A process a command starts by itself is not a job and leaves no row.
// Rows are read newest first. `reached`: the rows given go back to `since`, so nothing older matters.
function openJobs(lines, since, now) {
  const ended = new Set(), began = new Map(), started = new Map();
  let reached = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const at = Date.parse(row?.timestamp);
    if (Number.isFinite(at) && at < since) { reached = true; break; }
    if (row?.type === 'custom') {
      if (row.customType === 'tool_execution_start') began.set(row.data?.toolCallId, typeof row.data?.startedAt === 'number' ? row.data.startedAt : Date.parse(row.data?.startedAt));
      else if (row.customType === 'job_result') {
        const { async: call, progress } = row.data?.result?.details ?? {};
        ended.add(call?.jobId);
        for (const helper of Array.isArray(progress) ? progress : []) if (typeof helper?.status === 'string' && helper.status !== 'pending' && helper.status !== 'running') ended.add(helper.id);
      }
      continue;
    }
    const details = (row?.type === 'custom_message' ? row : row?.message)?.details;
    for (const job of Array.isArray(details?.jobs) ? details.jobs : []) if (job?.status !== 'running') ended.add(job?.jobId ?? job?.id);
    for (const job of Array.isArray(details?.proc?.cancelled) ? details.proc.cancelled : []) if (job?.status === 'cancelled') ended.add(job.id);
    if (row?.message?.role !== 'toolResult' || !Number.isFinite(at)) continue;
    const call = row.message.toolCallId;
    for (const job of Array.isArray(details?.backgroundJobs) ? details.backgroundJobs : [])
      if (typeof job?.id === 'string' && job.observeOnly !== true) started.set(job.id, { call, at, type: row.message.toolName === 'bash' ? 'bash' : 'other', deadline: job.deadlineAt });
    // A call that started several helpers lists them all in jobIds (jobId is the first); each one ends on its own row.
    const { state, jobId, jobIds, type } = details?.async ?? {};
    if (state === 'running') for (const id of Array.isArray(jobIds) && jobIds.length ? jobIds : [jobId]) if (typeof id === 'string') started.set(id, { call, at, type: type === 'bash' || type === 'task' ? type : 'other', seconds: details.timeoutSeconds });
  }
  const jobs = [];
  for (const [id, job] of started) {
    const begun = began.get(job.call), from = Number.isFinite(begun) ? begun : job.at;
    const deadline = Number.isFinite(job.deadline) ? job.deadline : job.seconds > 0 ? from + job.seconds * 1000 : Infinity;
    if (!ended.has(id) && deadline > now) jobs.push({ type: job.type, at: from });
  }
  return { reached, jobs };
}
// [{ type: 'bash' | 'task' | 'other', at }] for the jobs openJobs finds. The window grows (as for the session tail) until it reaches `since`; a job that starts before the biggest window is not seen.
export async function readBackgroundJobs(file, since, now) {
  let jobs = [];
  await scanSessionTail(file, lines => { const pass = openJobs(lines, since, now); jobs = pass.jobs; return pass.reached ? true : undefined; });
  return jobs;
}
// One clause for an idle lane, undefined when its session shows no job still running. Only the kind, the count and the first start time are said, never a command or an id.
async function waitingWords(sessionFile, since, now) {
  if (!Number.isSafeInteger(since)) return undefined;
  const jobs = await readBackgroundJobs(sessionFile, since, now);
  if (!jobs.length) return undefined;
  const types = new Set(jobs.map(job => job.type)), kind = types.size === 1 && types.has('bash') ? 'background command' : types.size === 1 && types.has('task') ? 'helper' : 'background job';
  const first = clockWords(Math.min(...jobs.map(job => job.at)), now);
  return jobs.length === 1 ? `OMP is waiting on a ${kind} that is still running (started ${first})` : `OMP is waiting on ${jobs.length} ${kind}s that are still running (the first started ${first})`;
}
// The short answer for the named lanes only: state, model, last plan result and when the lane last changed. Same numbers as lanesStatus, nothing more.
export async function laneBriefs(connections, names, closed = []) {
  const { lanes } = await lanesStatus(connections.filter(row => names.includes(row.name)));
  const found = new Map(lanes.map(row => [row.connection, row]));
  const sessions = new Map(connections.map(row => [row.name, row.loaded?.launch?.sessionFile])), roots = new Map(connections.map(row => [row.name, row.loaded?.settings?.root])), stores = new Map(connections.map(row => [row.name, row.loaded?.store]));
  return Promise.all(names.map(async name => {
    const row = found.get(name);
    if (!row) return { lane: name, state: closed.some(item => item.name === name) ? `closed because it had finished; bring it back with pots lane restore ${name}` : 'not on the lane list' };
    const advisor = await advisorBrief({ root: roots.get(name), sessionFile: sessions.get(name) }).catch(() => undefined);
    const state = row.status === 'unknown' ? 'unreadable' : row.stopped ? 'stopped: a task was running and no bridge is running it' : row.status === 'gone' ? 'lost: OMP ended while working'
      : row.status === 'starting' ? 'starting: OMP is being opened; check again in a minute'
        : row.status === 'not_running' ? `not running${name === 'default' ? '' : ` (to bring it back: pots lane restore ${name})`}` : row.notice?.text ?? row.status;
    const now = Date.now(), store = stores.get(name), sessionFile = sessions.get(name);
    const lock = row.status === 'idle' || row.status === 'busy' ? await laneSessionLock(store).catch(() => null) : null; // the OMP running now
    const turn = row.status === 'busy' && !row.stopped && row.notice?.kind !== 'unconfirmed' ? await turnWords(store, sessionFile, now, lock?.pid).catch(() => undefined) : undefined;
    // OMP is idle when the lane shows idle, or shows busy while its turn has ended (the bridge is holding it). A lane with a notice of its own (stopped, question, not responding) keeps its words.
    const waiting = lock && !row.notice && (row.status === 'idle' || turn?.ended) ? await waitingWords(sessionFile, lock.startedAt, now).catch(() => undefined) : undefined;
    const restored = row.restoredAt ? `restored at ${clockWords(row.restoredAt, now)}${turn?.working ? ', working again' : ''}` : undefined;
    const released = row.releasedAt ? `queued tasks were held after a turn the bridge could not match; it freed them itself at ${clockWords(row.releasedAt, now)}` : undefined;
    return { lane: name, state, model: row.model.actual, lastPlan: row.lastPlanState ? (row.lastPlanContinued ? 'not confirmed' : row.lastPlanState) + (row.lastPlanReason ? ` (${row.lastPlanReason})` : '') : 'none',
      lastEvent: row.lastEventTime ? new Date(row.lastEventTime).toISOString() : null,
      ...(waiting ? { waiting } : {}),
      ...(restored ? { restored } : {}),
      ...(released ? { released } : {}),
      ...(turn ? { turn: turn.text } : {}),
      ...(advisor ? { advisor } : {}) };
  }));
}

// Queued tasks that never started because their time ran out, in the last 7 days: recorded by the lane (receipt: expired, expired_before_submission),
// or with no receipt because no lane has looked at them since. A task someone cancelled is not one of those.
export const UNSTARTED_TEXT = 'A queued task was not started because its time limit ran out before the lane could take it. Queue it again when the lane is free.';
export async function unstartedPlans(rows, now = Date.now()) {
  const found = [];
  for (const { name, loaded } of rows) {
    try {
      for (const id of await loaded.store.ids()) {
        const receipt = await loaded.store.receipt(id);
        const since = !receipt ? await loaded.store.expiredUnstarted(id)
          : receipt.state === 'expired' && receipt.reason === 'expired_before_submission' ? receipt.updatedAt : null;
        if (since !== null && now - since < 7 * 86400000 && (receipt || !await loaded.store.cancelled(id))) found.push({ name, id });
      }
    } catch { /* an unreadable lane is shown by the other checks */ }
  }
  return found;
}
