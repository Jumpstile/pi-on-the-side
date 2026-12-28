import path from 'node:path';
import { withWriter, CONTROLLER_ERRORS } from './controller.mjs';
import { NAME, CONNECTION_ERRORS, readConnections, loadConnections, loadConnectionsTidy, closedLanes, say as plainSay } from './connections.mjs';
import { ASK_ERRORS, askAnswer, askRead, askReceipt, isStaleLock, MODEL_SELECTOR, isModelSelector, plan, QUEUE_LIMIT_MS, readJson, TERMINAL, UUID } from './control.mjs';
import { CANCEL_NOTE, diagnostic, exists, FIXED, loadSetup, MESSAGES } from './setup.mjs';
import { isOmpVersion } from './host.mjs';
import { lanesStatus, laneBriefs, LANE_ERRORS, requireModelProven, startLaneTask } from './lane-status.mjs';
import { refreshCoordinatorHeartbeat } from './coordinator-heartbeat.mjs';
import { COMMAND_IN_TASK, COMMANDS, parseCommand, say } from './commands.mjs';
import { cancelTicket, sendCommand, ticketRow } from './lane-command.mjs';
import { closeMarked } from './lane-close.mjs';
import { readNewWatchLines, WATCH_ERRORS } from './lane-watch.mjs';

// Optional local stdio MCP adapter over the same validated core. Trust boundary:
// the client (a desktop assistant) may only read explicitly registered setups'
// receipts, add finite one-prompt plans, send OMP commands (the fixed built-in list, and the lane's own skill, prompt and extension commands; never as text for the model) and
// cancel future steps and commands that have not started. It cannot pick
// an unregistered session, path, continuation, deadline, review, recovery or launch. Nothing
// here listens on a network or starts OMP. Any assistant on this PC may
// write; a process inside an OMP lane is refused at the write boundary (withWriter).
const PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = Object.freeze({ name: 'omp-session-bridge', version: '1.0.28' });
const MAX_FRAME = 64 * 1024;
const MAX_PENDING = 16;
const MAX_RETAINED = MAX_PENDING * MAX_FRAME;
const INSTRUCTIONS = 'Pi on the Side! lets your AI assistant control multiple OMP sessions over a local connection. Designed across OMP versions; compatibility problems are bugs to fix, though not every release has been tested. Choose a project, send an approved task, check progress and cancel before OMP accepts it. Work may continue during a temporary assistant disconnection only while OMP and its provider remain available. Receipts are observations, not proof; work that did not complete is never replayed automatically.';
const ENDED = 'That task already ended, so there is nothing to cancel.';
const NOT_FOUND = 'That task could not be found to cancel.';
const ALLOWED = new Set([...FIXED, ...CONNECTION_ERRORS, ...CONTROLLER_ERRORS, ...LANE_ERRORS, ...WATCH_ERRORS, ...ASK_ERRORS, COMMAND_IN_TASK, 'invalid coordinator heartbeat', 'unknown plan id', ENDED, NOT_FOUND, 'plan id already used for different content', 'receipt not recognized', 'plan not recognized']);
const fail = message => { throw new Error(message); };

const ID = { type: 'string', pattern: UUID.source, description: 'Lowercase UUID of the plan.' };
const closed = (properties = {}, required) => ({ type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false });
export const TOOLS = Object.freeze([
  { name: 'bridge_status', title: 'Check progress',
    description: 'Check recorded progress for the selected project, or list named project connections. Prompts and conversation text are not returned.',
    inputSchema: closed(), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_lanes_status', title: 'Check all lane states',
    description: 'Read a compact, content-free status for every registered lane, including recent transitions, queue state, attention flags and whether a visible coordinator wake-up is recommended. Never reviews or replays unknown receipts.',
    inputSchema: closed(), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_lane_state', title: 'Check named lanes briefly',
    description: 'Short answer for only the lanes you name: each lane\'s state, model, last plan result (with the reason when it did not complete) and the time of its last event, in plain words; for a lane that shows busy, also whether a turn is running or has ended, when its session was last written and the tool it waits on; an idle lane (or one whose turn has ended) adds a waiting field when its session shows a background command or helper that OMP is waiting on and that is still running, and a restored lane adds a restored field with the time. Use it instead of bridge_lanes_status when you only need to know about a few lanes. Read-only; no task text.',
    inputSchema: closed({ lanes: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', pattern: NAME.source }, description: 'Exact lane names.' } }, ['lanes']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_lane_watch_lines', title: 'Read new lane watcher lines',
    description: 'Print the lane watcher lines (IDLE, BUSY, STOPPED, QUESTION, NOTRESPONDING, RECOVER, OWNERNEEDED, RESULT, GONE, ERROR, EXPIRED, ADVISOR) that were not shown before, for every registered lane, then mark them as shown. At most 100 lines come back per call: when "more" is true, more lines can be fetched, so call again right away until it is gone. A lane named in "unreadable" never keeps "more" on, because calling again cannot help it. STOPPED, QUESTION and NOTRESPONDING lines are lanes that need a person: call bridge_lanes_status and tell the user; do not retry, requeue or close the lane yourself. A RECOVER line means the watcher is about to recover the lane by itself; an OWNERNEEDED line means it gave up, so tell the user. An ADVISOR line is about advisor notes or a change of advisor model. An ERROR line means the watcher could not read its files or an automatic recovery did not work: check that lane locally. An EXPIRED line means a queued task was not started because its time ran out: tell the user to queue it again. An empty list means nothing changed: stop without further calls. Reads local files only; no model, network or task text. It does not review, replay or change any receipt.',
    inputSchema: closed(), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: 'bridge_coordinator_heartbeat', title: 'Mark coordinator active',
    description: 'Refresh the current directing coordinator marker for this lane. Refresh each active lane every cycle and at least every 120 seconds while processing; suppresses watchdog launches for 180 seconds. Does not change task authority or review receipts.',
    inputSchema: closed(), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_enqueue', title: 'Send one approved task',
    description: 'Send one task you approve to the selected OMP session. It expires after 24 hours (waiting behind a long task counts) and never starts follow-on work automatically. Provider availability and OMP approvals still apply. Provide a fresh plan ID; retrying identical content returns the existing plan.',
    inputSchema: closed({ id: ID, prompt: { type: 'string', minLength: 1, maxLength: 6000,
      description: 'The task instruction you approved. Tabs and newlines are the only control characters allowed.' },
      model: { type: 'string', pattern: MODEL_SELECTOR.source, description: 'Optional. A model name exactly as OMP lists it (for example from `omp models`). The task is queued only after OMP itself reports that model running; otherwise nothing is queued.' } }, ['id', 'prompt']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  { name: 'bridge_receipt', title: 'Check what was recorded',
    description: 'See what the bridge recorded for one task. A receipt is not proof that the task succeeded.',
    inputSchema: closed({ id: ID }, ['id']), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_cancel', title: 'Cancel future work',
    description: "Cancel future bridge steps before they start. This cannot stop work OMP has accepted; use OMP's own controls for that.",
    inputSchema: closed({ id: ID }, ['id']), annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_command', title: 'Send an OMP command to a lane',
    description: 'Send one OMP command that starts with a slash (for example "/compact") to the selected lane, check one by its id, or cancel one that has not started. Accepted are a fixed list of built-in OMP commands and the skill, prompt and extension commands that the lane\'s own OMP lists, those only with no words after them, as also /goal and /loop (OMP would hand such words to the model as instructions); anything else is refused with the reason, and plain text is never sent as a command. A command OMP offers no call for, which includes every skill, prompt and extension command, runs only when the owner has switched typing on for that lane. The command is saved at once even when the lane is busy, runs in the order sent, and the reply carries its status: waiting, running, done, refused, failed, cancelled or timed out, with a plain reason. Provide a fresh id; sending the same id and command again returns the same ticket.',
    inputSchema: closed({ id: ID, command: { type: 'string', minLength: 2, maxLength: 4096, pattern: '^/', description: 'One line, for example "/compact" or "/effort high". No control characters.' },
      cancel: { type: 'boolean', const: true, description: 'Cancel the command with this id if it has not started.' } }, ['id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_ask_read', title: 'Read a lane question',
    description: 'Read the question an OMP lane is waiting on (its Ask box): the id, the form HTML and the named controls with their options. "pending" is null when the lane asks nothing. "receipt" is the lane\'s record of the last question it finished and who answered it.',
    inputSchema: closed(), annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'bridge_ask_answer', title: 'Answer a lane question',
    description: 'Answer the question the lane is waiting on, by control name: a choice is its option value (or your own text), a checkbox group is a list of strings, a text field is a string, a yes/no card is true or false. The lane continues with exactly this answer and the reply carries its receipt. Answering needs no credential and is refused when run from inside an OMP lane.',
    inputSchema: closed({ id: ID, answer: { type: 'object', description: 'Control name mapped to its answer, for example {"color":"blue","notes":"free text"}.', additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array', items: { type: 'string' } }] } } }, ['id', 'answer']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false } },
]);
// What bridge_status says about who may send work. No file is read, so a damaged controller file can never fail a status call.
const OPEN_WRITES = { mode: 'open', note: 'Any assistant on this PC may send work; lanes may not.' };
const SIGNATURES = new Map([['bridge_status', ''], ['bridge_lanes_status', ''], ['bridge_lane_state', 'lanes'], ['bridge_lane_watch_lines', ''], ['bridge_coordinator_heartbeat', ''], ['bridge_enqueue', ['id,prompt', 'id,model,prompt']], ['bridge_receipt', 'id'], ['bridge_cancel', 'id'], ['bridge_command', ['command,id', 'id', 'cancel,id']], ['bridge_ask_read', ''], ['bridge_ask_answer', 'answer,id']]);
const single = (id, sessionId, prompt, expiresAt) => ({ version: 1, id, sessionId, expiresAt, steps: [{ prompt, continueAfterEnd: false }] });

// Schema enforcement happens before any state access; prompt rules are the core's.
function argumentsFor(name, value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![SIGNATURES.get(name)].flat().includes(Object.keys(value).filter(key => key !== 'connection').sort().join())) return null;
  if ('model' in value && !isModelSelector(value.model)) return null;
  if ('connection' in value && (typeof value.connection !== 'string' || !NAME.test(value.connection))) return null;
  if ('lanes' in value && (!Array.isArray(value.lanes) || !value.lanes.length || value.lanes.length > 64 || value.lanes.some(lane => typeof lane !== 'string' || !NAME.test(lane)))) return null;
  if ('command' in value && (typeof value.command !== 'string' || value.command.length < 2 || value.command.length > 4096)) return null;
  if ('cancel' in value && value.cancel !== true) return null;
  if (['bridge_lanes_status', 'bridge_lane_watch_lines', 'bridge_lane_state'].includes(name) && 'connection' in value) return null;
  if ('id' in value && (typeof value.id !== 'string' || !UUID.test(value.id))) return null;
  if ('prompt' in value) {
    try { plan(single(value.id, value.id, value.prompt, Date.now() + QUEUE_LIMIT_MS)); } catch { return null; }
  }
  return value;
}

// Receipts are relayed only in their exact known shape; anything else is refused.
const STATES = new Set(['reserved', 'submitting', 'submitted', 'waiting', 'completed', 'failed', 'aborted', 'expired', 'malformed']);
// Exactly the reason codes the core (control.mjs Supervisor) writes. Any other
// text, however harmless it looks, could be private content and is refused.
const REASONS = new Set(['restart', 'future_steps_cancelled_execution_may_continue', 'execution_may_continue',
  'cancelled_before_submission', 'expired_before_submission', 'invalid_plan', 'plan_identity_mismatch',
  'session_changed_before_submission', 'admission_fence_unavailable', 'context_changed_before_submission', 'submission_exception', 'delivery_unconfirmed',
  'overlapping_or_unexpected_run', 'start_event_missing', 'end_not_matched_to_message', 'cancel_check_failed', 'malformed_end', 'message_not_confirmed_in_transcript',
  'all_planned_submissions_ended_success_unverified', 'continuation_not_authorized', 'supervisor_shutdown']);
const RECEIPT_KEYS = new Set(['version', 'id', 'sessionId', 'state', 'reason', 'resumed', 'continued', 'nextStep', 'updatedAt', 'outcomes', 'taskSuccess', 'automaticReplay']);
const OUTCOME_KEYS = new Set(['step', 'submission', 'admission', 'terminalObservation', 'observedAt',
  'admissionFence', 'admissionProgress', 'admissionProof']);
const step = value => Number.isSafeInteger(value) && value >= 0 && value <= 8;
const optional = (value, test) => value === undefined || test(value);
const fileIdentity = value => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const fileNumber = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function safeAdmissionFence(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join() === 'fileDev,fileIno,offset,prefixHash,start,textHash' &&
    fileIdentity(value.fileDev) && fileIdentity(value.fileIno) && fileNumber(value.start) &&
    fileNumber(value.offset) && value.start <= value.offset && value.offset - value.start <= 32768 &&
    hash(value.prefixHash) && hash(value.textHash);
}
function safeAdmissionProgress(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join() === 'appendHash,fenceOffset,fileDev,fileIno,processedOffset' &&
    fileIdentity(value.fileDev) && fileIdentity(value.fileIno) && fileNumber(value.fenceOffset) &&
    fileNumber(value.processedOffset) && value.processedOffset >= value.fenceOffset && hash(value.appendHash);
}
function safeNativeAdmissionProof(value) {
  const keys = ['kind','host','operationId','ownerEpoch','managerToken','sessionId','planId','step','cwd','file',
    'originalFence','anchorId','prefixCount','prefixDigest','idSetDigest','userId','userParentId','textLength',
    'textHash','userDigest','ancestryDigest','branchDigest','leafId','nativeDigest','headerDigest',
    'fileDev','fileIno','byteLength','contentDigest'];
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join() === keys.sort().join() && value.kind === 'native-lineage-v1' &&
    isOmpVersion(value.host) &&
    ['operationId','managerToken','sessionId','planId'].every(k => typeof value[k] === 'string' && UUID.test(value[k])) &&
    fileNumber(value.ownerEpoch) && step(value.step) &&
    ['cwd','file'].every(k => typeof value[k] === 'string' && value[k].length <= 32768 && path.isAbsolute(value[k])) &&
    safeAdmissionFence(value.originalFence) &&
    ['anchorId','userId','userParentId','leafId'].every(k => typeof value[k] === 'string' && value[k].length > 0 && value[k].length <= 256) &&
    fileNumber(value.prefixCount) && value.prefixCount > 0 && value.prefixCount <= 100000 &&
    fileNumber(value.textLength) && value.textLength <= 65536 &&
    ['prefixDigest','idSetDigest','textHash','userDigest','ancestryDigest','branchDigest','nativeDigest','headerDigest','contentDigest'].every(k => hash(value[k])) &&
    value.textHash === value.originalFence.textHash &&
    fileIdentity(value.fileDev) && fileIdentity(value.fileIno) && fileNumber(value.byteLength) && value.byteLength > 0;
}
function safeAdmissionProof(value) {
  if (value?.kind === 'native-lineage-v1') return safeNativeAdmissionProof(value);
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join() === 'appendHash,endOffset,fenceOffset,fileDev,fileIno' &&
    fileIdentity(value.fileDev) && fileIdentity(value.fileIno) && fileNumber(value.fenceOffset) &&
    fileNumber(value.endOffset) && value.endOffset >= value.fenceOffset && hash(value.appendHash);
}
function safeOutcome(row, receipt) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.keys(row).every(key => OUTCOME_KEYS.has(key)) ||
      !step(row.step) || !['not_seen', 'returned'].includes(row.submission) || !['not_seen', 'run_end_observed'].includes(row.terminalObservation) ||
      !optional(row.admission, value => value === 'exact_user_record_observed') || !optional(row.observedAt, Number.isSafeInteger) ||
      !optional(row.admissionFence, safeAdmissionFence) || !optional(row.admissionProgress, safeAdmissionProgress) ||
      !optional(row.admissionProof, safeAdmissionProof) ||
      (row.admissionProof?.kind === 'native-lineage-v1' && !row.admissionFence) ||
      (row.admissionProgress && row.admissionFence && (row.admissionProgress.fileDev !== row.admissionFence.fileDev ||
        row.admissionProgress.fileIno !== row.admissionFence.fileIno || row.admissionProgress.fenceOffset !== row.admissionFence.offset)) ||
      (row.admissionProof && row.admissionFence && (row.admissionProof.kind === 'native-lineage-v1'
        ? Object.keys(row.admissionFence).some(k => row.admissionProof.originalFence[k] !== row.admissionFence[k]) ||
          row.admissionProof.sessionId !== receipt.sessionId || row.admissionProof.planId !== receipt.id || row.admissionProof.step !== row.step
        : row.admissionProof.fileDev !== row.admissionFence.fileDev ||
          row.admissionProof.fileIno !== row.admissionFence.fileIno || row.admissionProof.fenceOffset !== row.admissionFence.offset)) ||
      (row.admissionProgress && row.admissionProof && (row.admissionProof.kind === 'native-lineage-v1' ||
        row.admissionProof.endOffset < row.admissionProgress.processedOffset)))
    fail('receipt not recognized');
  return { step: row.step, submission: row.submission, terminalObservation: row.terminalObservation,
    ...(row.admission === undefined ? {} : { admission: row.admission }), ...(row.observedAt === undefined ? {} : { observedAt: row.observedAt }) };
}
function safeReceipt(row) {
  if (!Object.keys(row).every(key => RECEIPT_KEYS.has(key)) || row.version !== 1 || !STATES.has(row.state) || !optional(row.resumed, value => value === true) ||
      !optional(row.continued, value => value === true && row.state === 'failed' && row.reason === 'end_not_matched_to_message') ||
      !optional(row.reason, value => REASONS.has(value)) || !step(row.nextStep) ||
      !Number.isSafeInteger(row.updatedAt) || !Array.isArray(row.outcomes) || row.outcomes.length > 8 ||
      row.taskSuccess !== 'unverified' || row.automaticReplay !== false) fail('receipt not recognized');
  return { id: row.id, state: row.state, ...(row.reason === undefined ? {} : { reason: row.reason }), ...(row.resumed === true ? { resumed: true } : {}), ...(row.continued === true ? { continued: true } : {}), nextStep: row.nextStep,
    updatedAt: row.updatedAt, outcomes: row.outcomes.map(outcome => safeOutcome(outcome, row)), taskSuccess: 'unverified', automaticReplay: false };
}
const planFile = (store, id) => store.file('plans', id);
// A plan file is this session's only if it passes the core plan() rules (shape,
// prompts, step count, size) under its own filename. Expiry is checked for type
// only, by validating against an instant just before it: expired plans stay listed.
const ownPlan = (value, id, sessionId) => {
  if (value === null || typeof value !== 'object' || value.id !== id || value.sessionId !== sessionId || !Number.isSafeInteger(value.expiresAt)) return false;
  try { plan(value, value.expiresAt - 1); return true; } catch { return false; }
};
// Without a receipt, only a recognized own-session plan may be reported or cancelled.
async function recognized(store, id) {
  const row = await store.receipt(id);
  if (row) return { row };
  const saved = await readJson(planFile(store, id));
  if (!ownPlan(saved, id, store.config.sessionId)) fail('plan not recognized');
  return { saved };
}
async function view(store, id) {
  const { row } = await recognized(store, id);
  // Without a receipt the task is queued, or expired once its time is up (see Store.expiredUnstarted).
  const base = row ? safeReceipt(row) : { id, ...(await store.expiredUnstarted(id) !== null ? { state: 'expired', reason: 'expired_before_submission' } : { state: 'queued' }), taskSuccess: 'unverified', automaticReplay: false };
  return { ...base, cancelRequested: await store.cancelled(id) };
}

const OPERATIONS = {
  async bridge_coordinator_heartbeat({ store }, args, now) {
    return refreshCoordinatorHeartbeat(store, now());
  },
  async bridge_status({ store, lockFile }) {
    const plans = [];
    // One unusable receipt or plan file is reported by itself; the others stay visible.
    for (const id of await store.ids()) {
      try { plans.push(await view(store, id)); }
      catch { plans.push({ id, state: 'unreadable', problem: 'This plan or its receipt file could not be read. The other plans are shown normally.', taskSuccess: 'unverified', automaticReplay: false }); }
    }
    return { supervisorLock: !await exists(lockFile) ? 'absent' : await isStaleLock(lockFile) ? 'left over' : 'present', plans,
      note: 'A lock does not prove OMP is running; one said to be left over is held by no running bridge. Receipts are observations; taskSuccess is always unverified. A failed plan with resumed: true was unfinished when its lane was restored: whether OMP went on with it is not confirmed, and the plan is not replayed. A submitted plan with reason delivery_unconfirmed may or may not have reached OMP, so check the lane before sending it again. A failed plan with continued: true ended a turn in which OMP said it would go on by itself; the bridge could not match what followed, so it cannot confirm the result. Check the lane\'s files before running it again.' };
  },
  async bridge_enqueue({ store }, { id, prompt }, now) {
    const value = single(id, store.config.sessionId, prompt, now() + QUEUE_LIMIT_MS);
    const result = (duplicate, expiresAt, state) => ({ id, state, duplicate, expiresAt, steps: 1, continueAfterEnd: false,
      note: 'Queued work starts only while OMP runs with this bridge; taskSuccess stays unverified.' });
    if (!await exists(planFile(store, id))) {
      try { await requireModelProven(store); await store.enqueue(value); return result(false, value.expiresAt, 'queued'); }
      catch (e) { if (e.message !== 'plan id already used') throw e; }
    }
    // Retry of the identical request is reported, never queued twice.
    const prior = await readJson(planFile(store, id)).catch(e => { if (e.code !== 'ENOENT') throw e; return null; }); // gone: retired after it ended
    const sameRequest = ownPlan(prior, id, store.config.sessionId) && prior.steps.length === 1 &&
      prior.steps[0].prompt === prompt && prior.steps[0].continueAfterEnd === false;
    if (!prior) fail('plan id already used'); // its plan was retired after the task ended: the id is spent, the content cannot be compared
    if (!sameRequest) fail('plan id already used for different content');
    return result(true, prior.expiresAt, (await view(store, id)).state);
  },
  // A finished task's plan may be retired to make room (Store.retire); its receipt stays, so a receipt alone answers.
  async bridge_receipt({ store }, { id }) {
    if (!await exists(planFile(store, id)) && !await store.receipt(id)) fail('unknown plan id');
    return view(store, id);
  },
  async bridge_cancel({ store }, { id }) {
    const row = await store.receipt(id), planned = await exists(planFile(store, id));
    if (!planned) {
      if (!row) fail('unknown plan id');
      safeReceipt(row);
    }
    if (row && TERMINAL.has(row.state)) fail(ENDED); // an ended task has nothing to cancel, so no cancel record is written
    if (!planned) fail(NOT_FOUND);
    await recognized(store, id);
    let alreadyRequested = false;
    try { await store.abort(id); }
    catch (e) { if (e.code !== 'EEXIST' || !await store.cancelled(id)) throw e; alreadyRequested = true; }
    return { id, cancelRequested: true, alreadyRequested, note: CANCEL_NOTE };
  },
  async bridge_ask_read({ store }) { return askRead(store.config.root); },
  async bridge_ask_answer({ store }, { id, answer }) { await askAnswer(store.config.root, id, answer); },
};

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value, isError) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });
const validId = id => (typeof id === 'string' && id.length <= 128) || Number.isSafeInteger(id);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const initializeParams = params => typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0 &&
  params.protocolVersion.length <= 64 && record(params.capabilities) && record(params.clientInfo) &&
  typeof params.clientInfo.name === 'string' && typeof params.clientInfo.version === 'string';

// Shape for a chat client: just the lines. Empty means "nothing new, stop".
const watchLines = async (rows, now) => {
  const { lines, more, unreadable, unsaved } = await readNewWatchLines(rows, { now });
  const problems = [...unreadable.map(lane => ({ lane, problem: 'This lane\'s log could not be read. The other lanes are shown normally.' })),
    ...unsaved.map(lane => ({ lane, problem: 'This lane\'s place could not be saved, so the lines not shown here were held back and will come again on the next call. The other lanes are shown normally.' }))];
  return { lines, ...(more ? { more: true } : {}), ...(problems.length ? { unreadable: problems } : {}) };
};
// `modelTiming` (tries, retry delay, wait) exists for tests; production uses the defaults.
export function createServer({ stateRoot, env = process.env, now = Date.now, modelTiming = {}, sync } = {}) {
  // Lifecycle: 'new' -> 'initializing' (initialize answered) -> 'ready'
  // (notifications/initialized received). Tools are served only when ready.
  let phase = 'new';
  let tail = Promise.resolve();
  let pinned = null;
  // A lane that is closing because it had finished: a command is refused before it is saved, a task is saved and the sender is told.
  const operate = async (name, loaded, args) => {
    const root = loaded.store.config.root;
    if (name === 'bridge_command' && args.command !== undefined && !args.cancel && await closeMarked(root)) throw plainSay('This lane was closed because it had finished, so the command was not saved. Next: run pots lane restore with the lane name, then send it again.');
    const result = await perform(name, loaded, args);
    return name === 'bridge_enqueue' && await closeMarked(root) ? { ...result, note: 'This lane was closed because it had finished. The task is saved and waits up to 24 hours. Next: run pots lane list; if the lane is not running there, run pots lane restore with its name and it starts the task.' } : result;
  };
  const perform = async (name, loaded, args) => {
    if (name === 'bridge_enqueue' && args.model && !await exists(planFile(loaded.store, args.id)) && !await loaded.store.receipt(args.id)) {
      // Verify-then-send: the switch (several controller writes) happens first and the task is stored only after
      // OMP proves the model. A retry of an existing plan id skips the switch and reports the existing plan.
      let queued;
      const started = await startLaneTask({ store: loaded.store, model: args.model, env, ...modelTiming,
        enqueue: async () => { queued = await withWriter(loaded.store, () => OPERATIONS.bridge_enqueue(loaded, { id: args.id, prompt: args.prompt }, now), { env }); return args.id; } });
      if (!started.started) fail('model switch not verified; task not sent');
      return { ...queued, model: { requested: started.model.requested, resolved: started.model.resolved ?? null, actual: started.model.actual ?? null, state: 'verified' } };
    }
    if (name === 'bridge_command') {
      const { id, command, cancel } = args, lane = args.connection ?? 'default', store = loaded.store;
      const words = row => ({ id: row.id, command: row.command, status: row.status, reason: say(row.reason, { cmd: row.command, lane }), details: { state: row.state, ...(row.observation ? { observation: row.observation } : {}) } });
      const unknown = { id, status: 'unknown', reason: say('no-command', { lane }) };
      if (cancel) {
        const result = await cancelTicket(store, id, { env });
        return result.found ? { ...words(result.row), reason: say(result.cancelled ? 'cancelled' : 'cancel-too-late', { cmd: result.row.command, lane }) } : unknown;
      }
      if (command === undefined) { const row = await ticketRow(store, id); return row ? words(row) : unknown; }
      // Words after a skill, prompt, extension, /goal or /loop command reach the model as instructions, which is task authority: this tool sends such a command alone.
      const asked = parseCommand(command);
      if (asked.ok && asked.args && (!Object.hasOwn(COMMANDS, asked.name) || asked.name === 'goal' || asked.name === 'loop')) return { id, command: asked.cmd, status: 'refused', reason: say('refused-custom-args', { cmd: asked.cmd, lane }) };
      const sent = await sendCommand(store, command, { env, id });
      if (!sent.sent) return { id, ...(sent.cmd ? { command: sent.cmd } : {}), status: 'refused', reason: say(sent.key, { cmd: sent.cmd, lane }) };
      const row = await ticketRow(store, id);
      return { ...words(row), ...(sent.duplicate ? { duplicate: true } : { reason: say(sent.busy ? 'saved-busy' : 'saved', { cmd: sent.cmd, lane }) }) };
    }
    if (name === 'bridge_ask_answer') {
      await withWriter(loaded.store, () => OPERATIONS[name](loaded, args, now), { env });
      const receipt = await askReceipt(loaded.store.config.root, args.id, modelTiming.askWaitMs ?? 3000);
      // A person can answer or cancel at the window before the lane takes this answer: the receipt says which happened.
      const note = !receipt ? 'No receipt yet, so it is not known whether the lane used the answer: read bridge_ask_read again shortly. A lane that is not running never uses the answer.'
        : receipt.state === 'answered_by_bridge' ? 'The lane used your answer.'
          : receipt.state === 'answered_by_user' ? 'The question was answered at the lane window first, so your answer was not used.'
            : 'The question was cancelled at the lane window, so your answer was not used.';
      return { id: args.id, answerQueued: true, receipt, note };
    }
    if (name === 'bridge_enqueue' || name === 'bridge_cancel' || name === 'bridge_coordinator_heartbeat') {
      return withWriter(loaded.store, () => OPERATIONS[name](loaded, args, now), { env });
    }
    const result = await OPERATIONS[name](loaded, args, now);
    return name === 'bridge_status' ? { ...result, controller: OPEN_WRITES } : result;
  };
  // The pinned root is revalidated on every call. The first valid setup's
  // session and launch identity is pinned for this process: a later, even
  // coherent, replacement of config and launch metadata is refused.
  const configured = async () => {
    if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot) || stateRoot !== path.resolve(stateRoot) ||
        !await exists(stateRoot)) fail(MESSAGES.notConfigured);
    const loaded = await loadSetup(stateRoot, now);
    const identity = JSON.stringify([loaded.settings.sessionId, loaded.settings.cwd, loaded.launch.sessionFile, loaded.launch.executable]);
    pinned ??= identity;
    if (identity !== pinned) fail(MESSAGES.mismatch);
    return loaded;
  };
  // One bridge for every OMP session on this PC: a session saved after setup is bound automatically (only by an adapter that
  // holds the install's controller credential, kept so a 1.0.16 rollback still finds an owner record), and the list of connections is read fresh on every call.
  const refresh = async () => { try { await sync?.(); } catch { /* the sessions already bound keep working */ } };
  const listedTools = async () => {
    await refresh();
    if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot) || !await exists(path.join(stateRoot, 'connections.json'))) return TOOLS;
    if (pinned !== null) fail('connections changed; restart the adapter');
    await readConnections(stateRoot); // the lane names are not listed: an assistant keeps this list all session, and a lane made later would be refused; every call checks the live list
    return TOOLS.map(tool => ({ ...tool, inputSchema: { ...tool.inputSchema,
      properties: ['bridge_lanes_status', 'bridge_lane_watch_lines', 'bridge_lane_state'].includes(tool.name) ? tool.inputSchema.properties :
        { ...tool.inputSchema.properties, connection: { type: 'string', description: 'Exact lane name from bridge_lanes_status; checked against the live lane list on every call, so a lane created after this session started works.' } },
      ...(['bridge_status','bridge_lanes_status','bridge_lane_watch_lines','bridge_lane_state'].includes(tool.name) ? {} : { required: [...(tool.inputSchema.required ?? []), 'connection'] }) } }));
  };
  async function call(id, params) {
    if (!Object.keys(params).every(key => ['name', 'arguments', '_meta'].includes(key))) return error(id, -32602, 'Invalid params');
    if (typeof params.name !== 'string' || !SIGNATURES.has(params.name)) return error(id, -32602, 'Unknown tool');
    const args = argumentsFor(params.name, params.arguments);
    if (!args) return error(id, -32602, 'Invalid params');
    try {
      await refresh();
      if (typeof stateRoot === 'string' && path.isAbsolute(stateRoot) && await exists(path.join(stateRoot, 'connections.json'))) {
        if (pinned !== null) fail('connections changed; restart the adapter');
        const registry = await readConnections(stateRoot);
        if (params.name === 'bridge_status' && args.connection === undefined) {
          const { rows, unavailable } = await loadConnectionsTidy(stateRoot, registry, now), connections = [];
          for (const row of rows) connections.push({ name: row.name, ...await operate('bridge_status', row.loaded, {}) });
          return reply(id, text({ connections: [...connections, ...unavailable.map(row => ({ name: row.name, unavailable: row.problem }))] }));
        }
        if (params.name === 'bridge_lanes_status' || params.name === 'bridge_lane_watch_lines') {
          const { rows, unavailable } = await loadConnectionsTidy(stateRoot, registry, now);
          const shown = params.name === 'bridge_lanes_status' ? await lanesStatus(rows) : await watchLines(rows, now);
          return reply(id, text(unavailable.length ? { ...shown, unavailable: unavailable.map(({ name, problem }) => ({ name, problem })) } : shown));
        }
        if (params.name === 'bridge_lane_state') return reply(id, text({ lanes: await laneBriefs((await loadConnectionsTidy(stateRoot, registry, now)).rows, args.lanes, await closedLanes(stateRoot).catch(() => [])) }));
        if (!args.connection) fail('explicit connection required');
        // A lane that closed by itself can still be read; only a new task or command is refused.
        const listed = registry.connections.find(row => row.name === args.connection), row = listed ?? (await closedLanes(stateRoot).catch(() => [])).find(item => item.name === args.connection);
        if (!listed && row && (params.name === 'bridge_enqueue' || args.command !== undefined)) throw plainSay(`Lane ${args.connection} was closed because it had finished. Nothing was sent. Next: run pots lane restore ${args.connection}, then send it again.`);
        if (!row) throw plainSay(`There is no lane called ${args.connection.slice(0, 40)}. Lanes now: ${registry.connections.map(item => item.name).join(', ')}. Nothing was changed.`);
        const { rows: [found], unavailable } = await loadConnections({ connections: [row] }, now);
        if (!found) return reply(id, text({ error: unavailable[0].problem }, true));
        return reply(id, text({ connection: row.name, ...await operate(params.name, found.loaded, args) }));
      }
      if (args.connection !== undefined) fail('unknown connection');
      if (params.name === 'bridge_lane_state') return reply(id, text({ lanes: await laneBriefs([{ name: 'default', loaded: await configured() }], args.lanes) }));
      if (params.name === 'bridge_lanes_status') return reply(id, text(await lanesStatus([{ name: 'default', loaded: await configured() }])));
      if (params.name === 'bridge_lane_watch_lines') return reply(id, text(await watchLines([{ name: 'default', loaded: await configured() }], now)));
      return reply(id, text(await operate(params.name, await configured(), args)));
    }
    catch (e) { return reply(id, text({ error: diagnostic(e, ALLOWED) }, true)); }
  }
  async function dispatch(line) {
    let message;
    try { message = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
    if (message === null || typeof message !== 'object' || Array.isArray(message)) return error(null, -32600, 'Invalid Request');
    const hasId = Object.hasOwn(message, 'id');
    const id = hasId && validId(message.id) ? message.id : null;
    // Responses to requests this server never sends carry no authority.
    if (typeof message.method !== 'string') return hasId && ('result' in message || 'error' in message) ? undefined : error(id, -32600, 'Invalid Request');
    if (!hasId) {
      // Notifications never act and never get a reply. Only the initialized
      // notification changes lifecycle state, and only after initialize.
      if (message.method === 'notifications/initialized' && message.jsonrpc === '2.0' && phase === 'initializing') phase = 'ready';
      return undefined;
    }
    if (message.jsonrpc !== '2.0' || id === null) return error(id, -32600, 'Invalid Request');
    const params = message.params ?? {};
    if (params === null || typeof params !== 'object' || Array.isArray(params)) return error(id, -32602, 'Invalid params');
    switch (message.method) {
      case 'ping': return reply(id, {});
      case 'initialize':
        if (phase !== 'new') return error(id, -32600, 'Already initialized');
        if (!initializeParams(params)) return error(id, -32602, 'Invalid params');
        phase = 'initializing';
        return reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
      case 'tools/list':
        if (phase !== 'ready') return error(id, -32600, 'Server not initialized');
        try { return reply(id, { tools: await listedTools() }); }
        catch (e) { return error(id, -32603, diagnostic(e, ALLOWED)); }
      case 'tools/call': return phase === 'ready' ? call(id, params) : error(id, -32600, 'Server not initialized');
      default: return error(id, -32601, 'Method not found');
    }
  }
  // One operation at a time, in arrival order.
  const serial = operation => {
    const run = tail.then(operation).catch(() => error(null, -32603, 'Internal error'));
    tail = run;
    return run;
  };
  return { handle: line => serial(() => dispatch(line)), after: value => serial(() => value) };
}

// Newline-delimited JSON-RPC on stdin/stdout. stdout carries protocol only;
// stderr carries fixed diagnostics only, each at most once per process.
// Flow control: an operation (oversized-frame errors included) stays pending
// until its reply has been handed to stdout, and replies are written only while
// stdout is not backed up. Lines are consumed only while fewer than MAX_PENDING
// operations are pending; otherwise input is paused and the unconsumed rest of
// the current read is kept. Retained input above MAX_RETAINED stops reading
// without acting on it. A client that stops reading therefore cannot make the
// server act or buffer without bound, and nothing it sent is skipped silently.
export function serve({ input = process.stdin, output = process.stdout, errors = process.stderr, env = process.env, sessionSync } = {}) {
  const said = new Set();
  const say = message => { if (!said.has(message)) { said.add(message); errors.write('omp-session-bridge mcp: ' + message + '\n'); } };
  const stateRoot = env.OMP_BRIDGE_STATE;
  if (typeof stateRoot !== 'string' || !path.isAbsolute(stateRoot) || stateRoot !== path.resolve(stateRoot)) say(MESSAGES.notConfigured);
  const server = createServer({ stateRoot, env, sync: sessionSync });
  let parts = [], size = 0, discarding = false, pending = 0, blocked = false, backlog = null, stopped = false;
  const outbox = [];
  const flush = () => {
    while (outbox.length && !blocked) {
      pending--;
      if (!output.write(outbox.shift())) {
        blocked = true;
        output.once('drain', () => { blocked = false; flush(); pump(); });
      }
    }
  };
  const queue = work => {
    pending++;
    work().then(value => {
      if (value === undefined) pending--; else outbox.push(JSON.stringify(value) + '\n');
      flush(); pump();
    });
  };
  const line = buffer => {
    const text = buffer.toString('utf8').replace(/\r$/, '');
    if (text.trim()) queue(() => server.handle(text));
  };
  const tooLarge = () => { say('request too large; discarded'); queue(() => server.after(error(null, -32600, 'Request too large'))); };
  function pump() {
    while (backlog && !blocked && pending < MAX_PENDING) {
      const end = backlog.indexOf(10);
      if (end < 0) {
        // Partial frame: keep at most MAX_FRAME bytes, then discard to the next newline.
        if (!discarding && size + backlog.length > MAX_FRAME) { discarding = true; parts = []; size = 0; }
        else if (!discarding) { parts.push(backlog); size += backlog.length; }
        backlog = null;
        break;
      }
      const piece = backlog.subarray(0, end);
      backlog = end + 1 < backlog.length ? backlog.subarray(end + 1) : null;
      if (discarding || size + piece.length > MAX_FRAME) tooLarge();
      else line(Buffer.concat([...parts, piece]));
      parts = []; size = 0; discarding = false;
    }
    if (stopped) return;
    if (backlog || blocked || pending >= MAX_PENDING) input.pause(); else input.resume();
  }
  input.on('data', chunk => {
    if (stopped) return;
    if ((backlog?.length ?? 0) + chunk.length > MAX_RETAINED) {
      // Unconsumed input this large is never acted on: stop reading entirely.
      stopped = true; backlog = null; parts = [];
      say('input too large; stopping');
      input.destroy();
      return;
    }
    backlog = backlog ? Buffer.concat([backlog, chunk]) : chunk;
    pump();
  });
}
