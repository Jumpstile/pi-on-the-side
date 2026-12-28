import { askFinish, askPublish, askWait, unlinkRetry, config, isModelSelector, proveModel, readJson, same, Store, Supervisor, writeJson, LocalTrace, LaneEvents } from '../src/control.mjs';
import { COMMAND_HOLD_MS, INFLIGHT_MS, parseCommand } from '../src/commands.mjs';
import { AUTO_CLOSE_MARK, AUTO_CLOSE_REQUEST, createProcessJob } from '../src/lane-close.mjs';
import { planBusy } from '../src/lane-status.mjs';
import { statSync } from 'node:fs';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import { validateSavedSession, fence, reconcileAdmission, captureNativeAdmission, invokeNativeAdmission,
  observeNativeAdmission, reconcileNativeAdmission, commitNativeAdmission, nativeAssistantStamp, nativeCompactionEnd } from '../src/transcript.mjs';
import { detectHost, terminalSignal, isOmpVersion, COPY_CLAIM, copyShouldStayOff, isCatalogCopy } from '../src/host.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import path from 'node:path';

// OMP detaches message_end from agent_end. responseId is the native
// message identity when present; local fingerprints are bounded-work, bounded-memory replay evidence.
const MAX_IDENTITY_DEPTH = 128, MAX_IDENTITY_CHARACTERS = 65536, MAX_IDENTITY_NODES = 8192;
// A reply that writes a large file in one go is past that budget. As END evidence it is still fingerprinted, under this one.
const MAX_EVIDENCE_CHARACTERS = 1 << 22;
type IdentityBudget = { characters: number; nodes: number };
const identityBudget = (): IdentityBudget => ({ characters: MAX_IDENTITY_CHARACTERS, nodes: MAX_IDENTITY_NODES });
const consumeIdentityNode = (budget: IdentityBudget) => {
  if (budget.nodes <= 0) return false;
  budget.nodes--;
  return true;
};
function hashJsonString(hash: any, value: string, budget: IdentityBudget): boolean {
  if (value.length > budget.characters) return false;
  budget.characters -= value.length;
  hash.update('"');
  let chunk = '';
  const flush = () => { if (chunk) { hash.update(chunk); chunk = ''; } };
  const append = (part: string) => { if (chunk.length + part.length > 4096) flush(); chunk += part; };
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22) append('\\"');
    else if (code === 0x5c) append('\\\\');
    else if (code === 0x08) append('\\b');
    else if (code === 0x0c) append('\\f');
    else if (code === 0x0a) append('\\n');
    else if (code === 0x0d) append('\\r');
    else if (code === 0x09) append('\\t');
    else if (code < 0x20) append(`\\u00${code.toString(16).padStart(2, '0')}`);
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) append(value.slice(index, ++index + 1));
      else append(`\\u${code.toString(16).padStart(4, '0')}`);
    } else if (code >= 0xdc00 && code <= 0xdfff) append(`\\u${code.toString(16).padStart(4, '0')}`);
    else append(value[index]);
  }
  flush(); hash.update('"');
  return true;
}

function hashJsonValue(hash: any, value: any, depth: number, active: WeakSet<object>, budget: IdentityBudget, inArray = false): boolean {
  if (!consumeIdentityNode(budget)) return false;
  if (value === null) { hash.update('null'); return true; }
  if (typeof value === 'string') return hashJsonString(hash, value, budget);
  if (typeof value === 'boolean') { hash.update(value ? 'true' : 'false'); return true; }
  if (typeof value === 'number') { hash.update(Number.isFinite(value) ? JSON.stringify(value) : 'null'); return true; }
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
    if (inArray) { hash.update('null'); return true; }
    return false;
  }
  if (typeof value !== 'object' || depth >= MAX_IDENTITY_DEPTH || active.has(value)) return false;
  const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return false;
  for (const descriptor of [Object.getOwnPropertyDescriptor(value, 'toJSON'),
    prototype && Object.getOwnPropertyDescriptor(prototype, 'toJSON')]) {
    if (descriptor && (descriptor.get || descriptor.set || typeof descriptor.value === 'function')) return false;
  }
  active.add(value);
  try {
    if (array) {
      hash.update('[');
      for (let index = 0; index < value.length; index++) {
        if (index) hash.update(',');
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor) {
          if (String(index) in value || !hashJsonValue(hash, null, depth + 1, active, budget, true)) return false;
          continue;
        }
        if (descriptor.get || descriptor.set || !hashJsonValue(hash, descriptor.value, depth + 1, active, budget, true)) return false;
      }
      hash.update(']'); return true;
    }
    hash.update('{');
    let first = true;
    for (const key in value) {
      if (!consumeIdentityNode(budget)) return false;
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable) continue;
      if (descriptor.get || descriptor.set || !hashJsonString(hash, key, budget)) return false;
      const child = descriptor.value;
      if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
      if (!first) hash.update(',');
      hash.update(':');
      if (!hashJsonValue(hash, child, depth + 1, active, budget)) return false;
      first = false;
    }
    hash.update('}'); return true;
  } finally { active.delete(value); }
}

function nativeResponseKey(message: any): string | null | undefined {
  const responseId = message?.responseId;
  if (responseId === undefined) return undefined;
  if (typeof responseId !== 'string' || !responseId) return null;
  const hash = createHash('sha256');
  if (!hashJsonString(hash, responseId, identityBudget())) return null;
  return hash.digest('hex');
}

function messageKey(message: any, budget = identityBudget()): string | undefined {
  if (message?.role !== 'assistant' ||
      !Number.isSafeInteger(message.timestamp) || message.timestamp <= 0 ||
      typeof message.provider !== 'string' || !message.provider || typeof message.model !== 'string' || !message.model ||
      typeof message.stopReason !== 'string' || !message.stopReason || !Array.isArray(message.content)) return;
  try {
    const hash = createHash('sha256'), active = new WeakSet<object>();
    hash.update('[');
    if (!hashJsonValue(hash, message.timestamp, 0, active, budget)) return;
    hash.update(',');
    if (!hashJsonString(hash, message.provider, budget)) return;
    hash.update(',');
    if (!hashJsonString(hash, message.model, budget)) return;
    hash.update(',');
    if (!hashJsonString(hash, message.stopReason, budget)) return;
    hash.update(',');
    if (!hashJsonValue(hash, message.content, 0, active, budget)) return;
    hash.update(']');
    return `fingerprint:${hash.digest('hex')}`;
  } catch { return; }
}

const evidencePrint = (message: any) => messageKey(message, {characters: MAX_EVIDENCE_CHARACTERS, nodes: MAX_IDENTITY_NODES});

function verifiedTerminalStepReceipt(receipt: any, sessionId: string, planId: string, step: number): boolean {
  if (!receipt || receipt.id !== planId || receipt.sessionId !== sessionId ||
      !['waiting', 'completed'].includes(receipt.state) || receipt.automaticReplay !== false ||
      receipt.taskSuccess !== 'unverified' || !Number.isSafeInteger(step) || step < 0 ||
      !Number.isSafeInteger(receipt.nextStep) || receipt.nextStep !== step + 1 ||
      !Array.isArray(receipt.outcomes) || receipt.outcomes.length !== receipt.nextStep) return false;
  return receipt.outcomes.every((outcome: any, index: number) =>
    outcome?.step === index && outcome.admission === 'exact_user_record_observed' &&
    outcome.terminalObservation === 'run_end_observed');
}



type BridgeBinding = { sessionId: string; cwd: string; root: string };
const processUptimeMs = () => Math.floor(process.uptime() * 1000);



type PiModel = Parameters<ExtensionAPI['setModel']>[0];
type OmpModels = { list(): Promise<unknown>; resolve(name: string, listed: unknown): Promise<unknown>; current(): Promise<unknown> };
const field = (value: unknown, key: string): unknown => typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const call = (value: unknown, key: string, ...args: unknown[]): unknown => {
  const member = field(value, key);
  return typeof member === 'function' ? Reflect.apply(member, value, args) : undefined;
};
const selectorOf = (model: unknown): string | null => {
  const provider = field(model, 'provider'), id = field(model, 'id');
  const value = typeof provider === 'string' && typeof id === 'string' ? `${provider}/${id}` : null;
  return value !== null && isModelSelector(value) ? value : null;
};
// What OMP reports as the running model right now (live `ctx.models.current()`, else `ctx.model`).
const currentModel = (ctx: unknown): unknown => {
  const facade = field(ctx, 'models');
  return typeof field(facade, 'current') === 'function' ? call(facade, 'current') : field(ctx, 'model');
};
// The running model selector for status output; never throws.
const runningModel = (ctx: unknown): string | null => { try { return selectorOf(currentModel(ctx)); } catch { return null; } };
// OMP's own `ctx.models` lists and resolves names exactly as `--model` does (a full id, provider/id, a unique partial name). A host
// without it still exposes its registry: an exact selector, or one partial name that only one listed model contains. POTS keeps no model
// list or alias: every name is confirmed by OMP at the moment of use.
function ompModels(ctx: unknown): OmpModels | undefined {
  const facade = field(ctx, 'models'), registry = field(ctx, 'modelRegistry');
  if (typeof field(facade, 'list') === 'function' && typeof field(facade, 'resolve') === 'function') {
    return { list: async () => call(facade, 'list'), resolve: async name => call(facade, 'resolve', name), current: async () => currentModel(ctx) };
  }
  if (typeof field(registry, 'getAvailable') === 'function') {
    return { list: async () => call(registry, 'getAvailable'), current: async () => currentModel(ctx),
      resolve: async (name, listed) => {
        if (!Array.isArray(listed)) return undefined;
        const exact = listed.find(entry => selectorOf(entry) === name);
        if (exact) return exact;
        const partial = listed.filter(entry => selectorOf(entry)?.toLowerCase().includes(name.toLowerCase()));
        return partial.length === 1 ? partial[0] : undefined;
      } };
  }
  return undefined;
}
const reportedText = (reported: string[]): string => {
  const names = [...new Set(reported)].sort();
  let text = '';
  for (const [index, entry] of names.entries()) {
    if (text.length + entry.length > 1500) return `${text} (+${names.length - index} more)`;
    text += (text ? ', ' : '') + entry;
  }
  return text || 'no available models';
};

// ---- Commands for OMP itself (the allow-list, the rules and every sentence are in src/commands.mjs) ---------------------------------
// What the lane has seen of OMP while commands wait or run. Event handlers only set these; none of them waits for anything.
type CompactionId = string | null | undefined;
type CommandRuntime = {
  inFlight?: { id: string; base: number; before: CompactionId; until: number; call?: 'done' | 'rejected'; doneAt?: number };
  expect?: { line: string; matched: boolean };
  compacting: number; compactions: number; clears: number; modes: number; agentStarts: number;
  dialogs: number; viewChanged: boolean; placedDraft: boolean; typingFault?: boolean;
  host: () => string | null; stdin: { emit(event: string, data: string): unknown } | undefined;
  modelProof?: { attempts?: number; delayMs?: number };
};
const newCommandRuntime = (host: CommandRuntime['host'], stdin: CommandRuntime['stdin'], modelProof: CommandRuntime['modelProof']): CommandRuntime => ({
  compacting: 0, compactions: 0, clears: 0, modes: 0, agentStarts: 0, dialogs: 0, viewChanged: false, placedDraft: false, host, stdin, modelProof });
const sleep = (ms: number) => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, ms); return promise; };
const until = async (test: () => boolean, ms: number) => { for (const end = Date.now() + ms; !test(); await sleep(50)) if (Date.now() >= end) return false; return true; };
// A question this OMP is showing now (its ask tool). A file left by an OMP that is gone is not a question, so only this process's own counts;
// a file that cannot be read this moment counts as open (fail closed).
const questionOpen = (root: string) => {
  try {
    const pid = JSON.parse(readFileSync(path.join(root, 'control', 'ask-pending.json'), 'utf8'))?.pid;
    return !Number.isSafeInteger(pid) || pid === process.pid;
  }
  catch (error: any) { return error?.code !== 'ENOENT'; }
};

// What OMP says its skill, prompt and extension commands are; nothing when it cannot say (such a name is then refused as unknown).
const listedCommands = (pi: ExtensionAPI): { name: string; source: string }[] => {
  try { const list = typeof pi.getCommands === 'function' ? pi.getCommands() : undefined; return Array.isArray(list) ? list : []; } catch { return []; }
};
// Typing commands into the window is on only while the lane's file says so for the OMP version the lane runs; an OMP update switches it off.
async function typedRouteOn(store: Store, run: CommandRuntime, proofId: string | undefined): Promise<boolean> {
  const state = await store.typedCommands();
  if (run.typingFault || !state.enabled || (proofId ? state.reason !== 'proving' || state.proofId !== proofId : state.reason === 'proving')) return false;
  const host = run.host();
  if (!host || state.ompVersion !== host) { await store.setTypedCommands(false, host ?? '', 'version-changed').catch(() => {}); return false; }
  return true;
}
// While the typing check runs, the lane puts "draft" in its input box (and takes it out again), so the check can see the guard hold.
async function showProofDraft(store: Store, ctx: ExtensionContext, run: CommandRuntime) {
  const ui: any = (ctx as any).ui;
  if (typeof ui?.getEditorText !== 'function' || typeof ui.setEditorText !== 'function') return;
  const wanted = await store.proofDraft(), text = ui.getEditorText();
  if (wanted && text === '') { ui.setEditorText('draft'); run.placedDraft = true; }
  else if (!wanted && run.placedDraft) { if (text === 'draft') ui.setEditorText(''); run.placedDraft = false; }
}
// Busy: OMP is working, has messages waiting, or a task of the bridge is active. A throw here is the lane failing to read OMP, and is reported.
const isBusy = (ctx: ExtensionContext, supervisor: Supervisor) => !ctx.isIdle() || ctx.hasPendingMessages() || Boolean(supervisor.active);
const stillBound = (ctx: ExtensionContext, bound: BridgeBinding, file: string, supervisor: Supervisor, idle: boolean) =>
  !supervisor.closed && !supervisor.admissionInterrupted && ctx.sessionManager.getSessionId() === bound.sessionId &&
  same(ctx.sessionManager.getSessionFile?.() ?? '', file) && same(ctx.cwd, bound.cwd) && (!idle || !isBusy(ctx, supervisor));
// The first reason this command cannot run yet, or null. Nothing here waits. Typed commands also wait while anything could take the
// Enter key: a question, an approval or review, a compaction, text in the input box, or another view open in the window.
function waitReason(ctx: ExtensionContext, bound: BridgeBinding, run: CommandRuntime, parsed: any, typed: boolean, busy: boolean): string | null {
  if (parsed.entry.when === 'idle' && busy) return 'waiting-busy';
  const now = Date.now(), any: any = ctx;
  if (typed || parsed.entry.when === 'idle') {
    let review = false;
    try { review = typeof any.getPendingPlanReview === 'function' && Boolean(any.getPendingPlanReview()); } catch { review = true; }
    if (questionOpen(bound.root) || review || run.dialogs > 0) return 'waiting-question';
  }
  if (run.compacting && (typed || now - run.compacting < INFLIGHT_MS)) return 'waiting-compaction';
  if (typed) {
    let draft = true;
    try { draft = String(any.ui.getEditorText() ?? '') !== ''; } catch { draft = true; }
    if (run.viewChanged || draft) return 'waiting-window';
  }
  return null;
}

type Resolved = { kind: 'ok'; omp: OmpModels; resolved: unknown; wanted: string } | { kind: 'refuse'; observation: string; reason: string } | { kind: 'stop' };
// OMP's own list says whether a model exists; a bare name that several providers carry is ambiguous (OMP would rank them silently, a lane must not).
async function resolveModel(pi: ExtensionAPI, ctx: ExtensionContext, requested: string, supervisor: Supervisor, needSetModel: boolean): Promise<Resolved> {
  const omp = ompModels(ctx);
  if ((needSetModel && typeof pi.setModel !== 'function') || !omp) return { kind: 'refuse', observation: 'OMP setModel or model registry capability unavailable', reason: 'unavailable' };
  if (supervisor.closed || supervisor.admissionInterrupted) return { kind: 'stop' };
  let listed: unknown;
  try { listed = await omp.list(); }
  catch { return { kind: 'refuse', observation: 'OMP could not list its available models; nothing was switched', reason: 'refused-model' }; }
  if (supervisor.closed || supervisor.admissionInterrupted) return { kind: 'stop' };
  const reported = Array.isArray(listed) ? listed.map(selectorOf).filter((entry): entry is string => entry !== null) : [];
  const carriers = requested.includes('/') || requested.startsWith('@') ? [] : reported.filter(entry => entry.slice(entry.indexOf('/') + 1).toLowerCase() === requested.toLowerCase());
  if (carriers.length > 1) return { kind: 'refuse', observation: `model name "${requested}" is ambiguous; use the exact provider/id. OMP reports: ${carriers.join(', ')}`, reason: 'refused-model' };
  let resolved: unknown;
  try { resolved = await omp.resolve(requested, listed); } catch { resolved = undefined; }
  const wanted = selectorOf(resolved);
  if (!wanted || !reported.includes(wanted)) return { kind: 'refuse', observation: `OMP does not recognize model "${requested}" as an available model. OMP reports: ${reportedText(reported)}`, reason: 'refused-model' };
  return { kind: 'ok', omp, resolved, wanted };
}

// A command nobody picked up in 5 minutes, or that waited past its limit, is finished here as timed out and is never sent.
async function expireIfLate(store: Store, ticket: { id: string; request: any; receipt: any }): Promise<boolean> {
  const now = store.now();
  const reason = !ticket.receipt.seenAt && now - ticket.request.createdAt > COMMAND_HOLD_MS ? 'not-seen' : now > ticket.request.expiresAt ? 'expired' : undefined;
  if (!reason) return false;
  await store.updateCommandReceipt(ticket.id, 'expired', reason === 'expired' ? 'waited too long; not sent' : 'not picked up in time; not sent', { reason });
  return true;
}

// Runs the command at the head of the line. Called on every wake, busy or not, before any task is admitted. Strictly first in, first out:
// a command that has to wait holds back everything behind it; one that is refused or timed out is finished and the next is looked at.
// Never more than one command at a time, and no command is ever sent twice (its receipt moves to `dispatching` before OMP is called).
// Nothing here sends text to the model.
async function processCommand(store: Store, pi: ExtensionAPI, ctx: ExtensionContext, bound: BridgeBinding,
  file: string, supervisor: Supervisor, laneEvents: InstanceType<typeof LaneEvents> | undefined, run: CommandRuntime) {
  if (supervisor.closed || supervisor.admissionInterrupted || ctx.sessionManager.getSessionId() !== bound.sessionId) return;
  const busy = isBusy(ctx, supervisor);
  await showProofDraft(store, ctx, run).catch(() => {});
  let tickets: { id: string; request: any; receipt: any }[];
  try { tickets = await store.commandTickets(); } catch { return; } // unreadable files: a model request still holds plans (Store.modelHold)
  // The lane has seen every command that waits behind the first one (or behind a command in flight), so the 5-minute unseen limit never
  // runs against a lane that is alive; one that was already past a limit is finished here, never run late.
  const queued = tickets.filter(ticket => ticket.receipt?.state === 'queued');
  for (const ticket of run.inFlight ? queued : queued.slice(1)) {
    if (await expireIfLate(store, ticket)) continue;
    if (!ticket.receipt.seenAt || ticket.receipt.reason !== 'waiting-queue') await store.markCommandSeen(ticket.id, 'waiting-queue').catch(() => {});
  }
  if (run.inFlight) { await settleCompaction(store, ctx, run); return; }
  for (const { id, request, receipt } of tickets) {
    if (receipt?.state === 'dispatching') return; // one command at a time
    if (receipt?.state !== 'queued') continue;
    if (await expireIfLate(store, { id, request, receipt })) continue;
    const parsed = parseCommand(request.command, { listed: listedCommands(pi) });
    if (!parsed.ok) { await store.updateCommandReceipt(id, 'unsupported', 'command refused: ' + parsed.key, { reason: parsed.key }); continue; }
    // A command the lane takes through an OMP call has a proof of its own; any other form is typed, and only when typing is on.
    const typedOn = await typedRouteOn(store, run, request.proofId);
    const typed = Boolean(request.proofId) || !parsed.mapped || (typedOn && (parsed.name === 'compact' || parsed.name === 'handoff'));
    const any: any = ctx;
    if (typed && !typedOn) { await store.updateCommandReceipt(id, 'unsupported', 'typed route is off', { reason: 'typing-off' }); continue; }
    if (typed && (typeof any.ui?.setEditorText !== 'function' || typeof any.ui?.getEditorText !== 'function' || typeof run.stdin?.emit !== 'function')) {
      await store.updateCommandReceipt(id, 'unsupported', 'typed route is unavailable in this OMP', { reason: 'typing-unavailable' }); continue;
    }
    if (!typed && ((parsed.name === 'effort' && typeof pi.setThinkingLevel !== 'function') || ((parsed.name === 'compact' || parsed.name === 'handoff') && typeof any.compact !== 'function'))) {
      await store.updateCommandReceipt(id, 'unsupported', 'OMP does not offer this command to extensions', { reason: 'unavailable' }); continue;
    }
    const wait = waitReason(ctx, bound, run, parsed, typed, busy);
    if (wait) { await store.markCommandSeen(id, wait).catch(() => {}); return; }
    if (!stillBound(ctx, bound, file, supervisor, parsed.entry.when === 'idle')) return; // the lane changed while this was being read: it stays queued
    if (typed) await typedRoute(store, pi, ctx, bound, file, supervisor, run, id, parsed, request.proofId);
    else if (parsed.name === 'model') await mappedModel(store, pi, ctx, bound, file, supervisor, laneEvents, run, id, parsed.model);
    else await mappedCall(store, pi, ctx, bound, file, supervisor, run, id, parsed);
    return;
  }
}

// `/model <name>`: OMP's own model call (the default role), proven by OMP's report of the running model.
async function mappedModel(store: Store, pi: ExtensionAPI, ctx: ExtensionContext, bound: BridgeBinding, file: string, supervisor: Supervisor,
  laneEvents: InstanceType<typeof LaneEvents> | undefined, run: CommandRuntime, id: string, requested: string) {
  const found = await resolveModel(pi, ctx, requested, supervisor, true);
  if (found.kind === 'stop') return;
  if (found.kind === 'refuse') { await store.updateCommandReceipt(id, 'unsupported', found.observation, { requested, reason: found.reason }); return; }
  const { omp, resolved, wanted } = found;
  if (!stillBound(ctx, bound, file, supervisor, true)) return;
  const started = await store.updateCommandReceipt(id, 'dispatching', 'native model selection admitted', { route: 'mapped' });
  if (started?.state !== 'dispatching') return;
  const lifecycleInterrupted = supervisor.closed || supervisor.admissionInterrupted;
  if (!stillBound(ctx, bound, file, supervisor, true)) {
    await store.updateCommandReceipt(id, 'failed', lifecycleInterrupted
      ? 'bridge lifecycle interrupted after admission; request will not replay'
      : 'native session changed after admission; request will not replay', { reason: 'failed' });
    return;
  }
  const asked = { requested, resolved: wanted };
  try {
    // Nothing to switch when OMP already reports the requested model; the proof below still runs.
    let already = false;
    try { already = selectorOf(await omp.current()) === wanted; } catch { already = false; }
    if (!stillBound(ctx, bound, file, supervisor, true)) {
      await store.updateCommandReceipt(id, 'failed', 'native session changed before the model switch; request will not replay', { ...asked, reason: 'failed' });
      return;
    }
    // The resolved value is a Model object OMP itself returned; selectorOf confirmed its identity above.
    const changed = already ? true : await pi.setModel(resolved as PiModel);
    if (changed === true) {
      // setModel's return value is not evidence. Only OMP's own report of the running model proves the switch.
      const proof = await proveModel(async () => selectorOf(await omp.current()), wanted, run.modelProof);
      const seen = { ...asked, ...(proof.actual ? { actual: proof.actual } : {}) };
      if (proof.proven) {
        await store.updateCommandReceipt(id, 'verified', 'OMP reports the requested model is running', seen);
        laneEvents?.record('model_switched', { requested, model: proof.actual });
      } else {
        await store.updateCommandReceipt(id, proof.actual ? 'mismatch' : 'returned-unverified', proof.actual
          ? `setModel returned true but OMP reports ${proof.actual} running, not ${wanted}; switch not proven, send no task`
          : 'setModel returned true but OMP did not report the running model; switch not proven, send no task', seen);
        laneEvents?.record('model_mismatch', { requested, model: proof.actual });
      }
    }
    else if (changed === false) await store.updateCommandReceipt(id, 'unsupported', 'setModel returned false; requested model was not selected', asked);
    else await store.updateCommandReceipt(id, 'failed', 'setModel returned an unrecognized result; request will not replay', asked);
  } catch {
    await store.updateCommandReceipt(id, 'failed', 'setModel outcome could not be observed; request will not replay', asked);
  }
}

// `/effort <level>`, `/compact` and `/handoff` in their simple form: OMP's own calls. A thinking level is read back when OMP can say it;
// a compaction ends when OMP reports it (settleCompaction), never by the call returning.
async function mappedCall(store: Store, pi: ExtensionAPI, ctx: ExtensionContext, bound: BridgeBinding, file: string, supervisor: Supervisor,
  run: CommandRuntime, id: string, parsed: any) {
  const started = await store.updateCommandReceipt(id, 'dispatching', `native ${parsed.name} admitted`, { route: 'mapped' });
  if (started?.state !== 'dispatching') return;
  if (!stillBound(ctx, bound, file, supervisor, parsed.entry.when === 'idle')) {
    await store.updateCommandReceipt(id, 'failed', 'native session changed after admission; request will not replay', { reason: 'failed' });
    return;
  }
  try {
    if (parsed.name === 'effort') {
      await pi.setThinkingLevel(parsed.level);
      const level = typeof (pi as any).getThinkingLevel === 'function' ? (pi as any).getThinkingLevel() : field(ctx, 'thinkingLevel');
      if (typeof level !== 'string') await store.updateCommandReceipt(id, 'returned-unverified', 'OMP took the thinking level but gives no way to read it back');
      else await store.updateCommandReceipt(id, level === parsed.level ? 'verified' : 'mismatch', level === parsed.level ? 'OMP reports the requested thinking level' : 'OMP reports a different thinking level');
      return;
    }
    const flight: NonNullable<CommandRuntime['inFlight']> = { id, base: run.compactions, before: compactionId(ctx), until: Date.now() + INFLIGHT_MS };
    run.inFlight = flight;
    const result = parsed.name === 'handoff' ? (ctx as any).compact({ mode: 'handoff' }) : (ctx as any).compact();
    Promise.resolve(result).then(() => { flight.call = 'done'; flight.doneAt = Date.now(); }, () => { flight.call = 'rejected'; });
  } catch {
    run.inFlight = undefined;
    await store.updateCommandReceipt(id, 'failed', parsed.name === 'effort' ? 'thinking level outcome could not be observed; request will not replay'
      : 'OMP did not accept the compaction; request will not replay', { reason: 'failed' });
  }
}
// The native session branch gives a second source of proof when the event-context call does not emit session_compact.
function compactionId(ctx: ExtensionContext): CompactionId {
  try {
    const branch = call(ctx.sessionManager, 'getBranch') as { type?: string; id?: string }[] | undefined;
    return Array.isArray(branch) ? branch.findLast(row => row.type === 'compaction' && typeof row.id === 'string')?.id ?? null : undefined;
  } catch { return undefined; }
}
const compactionChanged = (ctx: ExtensionContext, before: CompactionId) => {
  const after = before === undefined ? undefined : compactionId(ctx);
  return typeof after === 'string' && after !== before;
};
async function settleCompaction(store: Store, ctx: ExtensionContext, run: CommandRuntime) {
  const flight = run.inFlight!, now = Date.now();
  let outcome: [string, string, Record<string, string>?] | undefined;
  if (flight.call === 'rejected') outcome = ['failed', 'OMP did not finish the compaction; request will not replay', { reason: 'failed' }];
  else if (run.compactions > flight.base || compactionChanged(ctx, flight.before)) outcome = ['verified', 'OMP reported the compaction finished'];
  else if (now > flight.until && flight.call !== 'done') outcome = ['failed', 'OMP did not report finishing the compaction; request will not replay', { reason: 'failed' }];
  else if ((flight.call === 'done' && now - flight.doneAt! > 10000) || now > flight.until) outcome = ['returned-unverified', 'OMP took the compaction but did not report it finished'];
  if (outcome && (await store.updateCommandReceipt(flight.id, outcome[0], outcome[1], outcome[2]))?.state !== 'dispatching') run.inFlight = undefined;
}

// The command typed into the lane window exactly as a person would: the line is placed in the input box and one Enter is sent to OMP's own
// keyboard input. Unsupported by OMP, so it runs only when switched on after the check, with every guard of waitReason (re-checked just
// before the Enter), and only the line POTS built from the allow-list. The line must come back as OMP's own input event; if it does not, typing is
// switched off for good and the command is never tried again.
async function typedRoute(store: Store, pi: ExtensionAPI, ctx: ExtensionContext, bound: BridgeBinding, file: string, supervisor: Supervisor,
  run: CommandRuntime, id: string, parsed: any, proofId: string | undefined) {
  const entry = parsed.entry, ui: any = (ctx as any).ui;
  const line: string = parsed.line;
  let target: Extract<Resolved, { kind: 'ok' }> | undefined;
  if (entry.name === 'switch') {
    const found = await resolveModel(pi, ctx, parsed.model, supervisor, false);
    if (found.kind === 'stop') return;
    if (found.kind === 'refuse') { await store.updateCommandReceipt(id, 'unsupported', found.observation, { requested: parsed.model, reason: found.reason }); return; }
    target = found;
    // A proof must move between distinct models from the same provider, not just read back what was already running.
    if (proofId) {
      const before = selectorOf(await found.omp.current());
      if (!before || before === found.wanted || before.split('/')[0] !== found.wanted.split('/')[0]) {
        await store.updateCommandReceipt(id, 'unsupported', 'proof requires a different model from the same provider', { reason: 'refused-model' });
        return;
      }
    }
  }
  const omp = ompModels(ctx);
  let beforeModel: string | null = null;
  if (entry.proof === 'model') { try { beforeModel = selectorOf(await omp?.current()); } catch { beforeModel = null; } }
  const started = await store.updateCommandReceipt(id, 'dispatching', 'typed command admitted', { route: 'typed' });
  if (started?.state !== 'dispatching') return;
  const ask: Record<string, unknown> = entry.holds === 'model' ? { requested: parsed.model ?? null, ...(target ? { resolved: target.wanted } : {}) } : {};
  const end = (state: string, text: string, extra: Record<string, unknown> = {}) => store.updateCommandReceipt(id, state, text, { ...ask, ...extra });
  // The last look before the Enter key: nothing is awaited between this check and the typing.
  if (!await typedRouteOn(store, run, proofId) || !stillBound(ctx, bound, file, supervisor, false) || waitReason(ctx, bound, run, parsed, true, isBusy(ctx, supervisor))) {
    await end('failed', 'native state changed after admission; request will not replay', { reason: 'failed' });
    return;
  }
  const base = { clears: run.clears, agentStarts: run.agentStarts, modes: run.modes, compactions: run.compactions };
  run.expect = { line, matched: false };
  try {
    ui.setEditorText(line);
    if (ui.getEditorText() !== line) { run.expect = undefined; await end('failed', 'command could not be placed in the input box; request will not replay', { reason: 'failed' }); return; }
    if (entry.proof === 'compact') run.inFlight = { id, base: run.compactions, before: compactionId(ctx), until: Date.now() + INFLIGHT_MS };
    run.stdin!.emit('data', '\r');
  } catch {
    run.expect = undefined; run.inFlight = undefined;
    try { if (ui.getEditorText() === line) ui.setEditorText(''); } catch { /* nothing more can be cleared safely */ }
    await end('failed', 'command could not be typed; request will not replay', { reason: 'failed' });
    return;
  }
  const taken = await until(() => run.expect?.matched === true, 3000);
  run.expect = undefined;
  if (!taken) {
    run.inFlight = undefined;
    try { if (ui.getEditorText() === line) ui.setEditorText(''); } catch { /* nothing to clear */ }
    try { await store.setTypedCommands(false, run.host() ?? '', 'not-taken'); } catch { run.typingFault = true; }
    await end('failed', 'no matching input event; the outcome is unknown and the command will not replay', { reason: 'not-taken' });
    return;
  }
  if (entry.proof === 'compact') {
    // OMP may take the line and still not compact (nothing to compact): with no start within 10 seconds the command ends unproven instead of holding the line.
    const flight = run.inFlight;
    if (await until(() => run.compacting !== 0 || run.compactions > base.compactions || Boolean(flight && compactionChanged(ctx, flight.before)), 10000)) return;
    run.inFlight = undefined;
    await end('returned-unverified', 'OMP took the typed command but no compaction started');
    return;
  }
  let proven: boolean | null = null, actual: string | null = null;
  if (entry.proof === 'clear') proven = await until(() => run.clears > base.clears, 5000) && stillBound(ctx, bound, file, supervisor, false);
  else if (entry.proof === 'turn') proven = await until(() => run.agentStarts > base.agentStarts, 10000);
  else if (entry.proof === 'mode') proven = await until(() => run.modes > base.modes, 5000);
  else if (entry.proof === 'model' && omp && (target || beforeModel !== null)) {
    // /switch: the running model must be the one asked for. A saved preset names its model itself, so any change counts.
    const seen = async () => { try { return selectorOf(await omp.current()); } catch { return null; } };
    if (target) { const result = await proveModel(seen, target.wanted, run.modelProof); proven = result.proven; actual = result.actual; }
    else { proven = false; for (let attempt = 1; attempt <= (run.modelProof?.attempts ?? 5) && !proven; attempt++) { if (attempt > 1) await sleep(run.modelProof?.delayMs ?? 200); actual = await seen(); proven = actual !== null && actual !== beforeModel; } }
  }
  const seenModel = actual ? { actual } : {};
  if (proven) await end('verified', 'OMP reported that the typed command took effect', seenModel);
  else if (entry.required) await end('failed', 'OMP did not confirm the typed command; request will not replay', { reason: 'failed', ...seenModel });
  else await end('returned-unverified', proven === null ? 'OMP took the typed command but gives no way to check the result' : 'OMP took the typed command but did not report that it took effect', seenModel);
}
export default createBridge(detectHost);

const SELF_FILE = fileURLToPath(import.meta.url);
const copyClaim = globalThis as unknown as Record<symbol, string | undefined>;

// An OMP turn the bridge cannot match to a plan (the turn a restored lane goes on with, or one that ended on a usage limit or other error) holds queued tasks.
// OMP's own continuation turns have been seen to start 25 s after the previous one ended, so the hold is let go only after OMP has stayed idle for more than twice that.
const RESTORED_QUIET_MS = 60000;
// `detect` is injectable so offline tests can model the supported host without
// an OMP binary; production always uses detectHost on the running executable.
// The optional hook is a test-only barrier for deterministic persistence-race fixtures.
export function createBridge(detect: () => Promise<string | null>, testHooks?: {
  afterEmptyAdmissionProbe?: () => void | Promise<void>;
  beforeSubmissionFence?: (text: string) => void | Promise<void>;
  modelProof?: { attempts?: number; delayMs?: number };
  restoredQuietMs?: number;
  stdin?: { emit(event: string, data: string): unknown };
  closeWaitMs?: number;
  processJob?: () => Promise<{ list(): number[] | null; console(): number[] | null; cycles(ids: number[]): string | null } | null>;
  beforeCloseCheck?: () => void | Promise<void>;
}) {
  return function bridge(pi: ExtensionAPI) {
  let supervisor: Supervisor | undefined, timer: any, bound: any, sessionContext: any, activeSessionFile: string | undefined, host: string | null = null;
  let lane = Promise.resolve();
  // Set when a stop failed and left this session's own lock file behind: the next enable may take that one file over.
  let ownLockLeft = false;
  let trace: any, laneEvents: InstanceType<typeof LaneEvents> | undefined, lastLaneIdle: boolean | undefined;
  // A hold left by an unmatched turn is released once OMP has been quiet (see observeLane); `heldReleasedAt` is when that last happened, for /bridge status.
  let quietSince: number | undefined, heldReleasedAt: number | undefined;
  // What the lane has seen while commands wait or run (see CommandRuntime). `stdin` is OMP's own keyboard input, the one place a typed command enters.
  const run = newCommandRuntime(() => host, testHooks?.stdin ?? process.stdin, testHooks?.modelProof);
  // Local runtime observations contain only fixed metadata, never task/error text.
  // Its independent persistence lane never changes supervisor admission or receipts.
  let diagnosticLane = Promise.resolve(), diagnosticWriting = false, pendingDiagnostic: any;
  // Closing a finished lane by itself (src/lane-close.mjs): the wrapper asks, and only this process can see the last things that matter.
  let closing = false, inputWatched = false, lastInputAt = Date.now(), closeNonce: string | undefined;
  let programs: { list(): number[] | null; console(): number[] | null; cycles(ids: number[]): string | null } | null = null;
  const lanePrograms = () => { try { return programs?.list() ?? null; } catch { return null; } };
  const laneWindow = () => { try { return programs?.console() ?? null; } catch { return null; } };
  // Since when the same programs have been there without using the processor; null = could not be read.
  let still = { text: '', at: Date.now() };
  const programsStill = () => {
    let text: string | null = null;
    try { const ids = lanePrograms(); if (ids) text = programs!.cycles(ids.sort((a, b) => a - b)); } catch { /* stays null */ }
    if (text !== still.text) still = { text: text ?? 'unreadable', at: Date.now() };
    return text === null ? null : still.at;
  };
  // Nothing still running, or only the one helper the wrapper saw, unused for the whole wait.
  const onlyIdlePython = (helper: unknown, waitMs: number) => {
    const ids = lanePrograms(), since = programsStill();
    return Boolean(ids) && (ids!.length === 0 || ids!.length === 1 && ids![0] === helper && since !== null && Date.now() - since >= waitMs);
  };
  let tickCount = 0, lastTickAt: number | null = null;
  let lastTickFinishedAt: number | null = null, lastSupervisorError: string | null = null;
  let terminalConflictPending = false, terminalMessagePending: any, terminalPendingTicket: any, recentTerminal: any;
  let ownerEpoch = 0, fenceOwnerEpoch = 0, nativeAdmission: any;
  const invalidateOwnership = () => {
    ownerEpoch++;
    if (nativeAdmission) nativeAdmission.valid = false;
    if (currentRunToken) currentRunToken.valid = false;
    if (stagedStart?.token) stagedStart.token.valid = false;
    awaitingStart = undefined; // a "late START" is only read for the ownership it was announced under
    if (terminalPendingTicket?.token) terminalPendingTicket.token.valid = false;
    supervisor?.active?.admissionAbort?.abort();
  };
  const observeAdmission = (phase: string, event: any) => {
    const wasValid = nativeAdmission?.valid;
    const ownedPhaseToken = currentRunExpected?.owner === supervisor?.active && !stagedStart ? currentRunToken : undefined;
    observeNativeAdmission(nativeAdmission, phase, event, ownedPhaseToken);
    if (wasValid && !nativeAdmission.valid) {
      trace?.record('admission_failure', {failure:nativeAdmission.failure});
      invalidateOwnership();
    }
  };
  const snapshot = (phase: string) => {
    if (!bound) return Promise.resolve();
    const flag = (read: () => boolean) => { try { const value = read(); return typeof value === 'boolean' ? value : null; } catch { return null; } };
    const record = { version: 1, bridgeVersion: '1.0.28', pid: process.pid, parentPid: process.ppid,
      processUptimeMs: processUptimeMs(), observedAt: Date.now(), phase, timerPresent: timer !== undefined, tickCount, lastTickAt,
      lastTickFinishedAt, idle: flag(() => sessionContext.isIdle()),
      pendingMessages: flag(() => sessionContext.hasPendingMessages()),
      sessionMatches: flag(() => sessionContext.sessionManager.getSessionId() === bound.sessionId),
      cwdMatches: flag(() => same(sessionContext.cwd, bound.cwd)),
      sessionFileMatches: flag(() => activeSessionFile !== undefined &&
        same(sessionContext.sessionManager.getSessionFile(), activeSessionFile)),
      supervisorPresent: Boolean(supervisor), supervisorClosed: supervisor?.closed ?? null,
      supervisorLockHeld: Boolean(supervisor?.lock), activeState: supervisor?.active?.row.state ?? null,
      // Since when OMP has not confirmed it took the running task (lane-status.mjs tells the person), else null.
      unconfirmedSince: supervisor?.active?.row.reason === 'delivery_unconfirmed' ? supervisor.active.row.updatedAt : null,
      runPresent: supervisor?.run !== null && supervisor?.run !== undefined, lastSupervisorError, model: runningModel(sessionContext),
      autoClose: inputWatched && programs ? 1 : 0, programs: lanePrograms(), console: laneWindow(), programsStillSince: programsStill() };
    trace?.record('heartbeat', {idle:record.idle,pending:record.pendingMessages,sessionMatches:record.sessionMatches,cwdMatches:record.cwdMatches,sessionFileMatches:record.sessionFileMatches,closed:record.supervisorClosed,active:Boolean(record.activeState),ticks:tickCount});
    const file = path.join(bound.root, 'control', 'dispatch-diagnostic.json');
    // One writer and one latest snapshot: a slow filesystem cannot accumulate
    // an unbounded telemetry queue or delay the supervisor's serial lane.
    pendingDiagnostic = { file, record };
    if (!diagnosticWriting) {
      diagnosticWriting = true;
      diagnosticLane = (async () => {
        while (pendingDiagnostic) {
          const next = pendingDiagnostic; pendingDiagnostic = undefined;
          try { await writeJson(next.file, next.record); } catch { /* Status is best effort; admission is unchanged. */ }
        }
        diagnosticWriting = false;
      })();
    }
    return diagnosticLane;
  };
  // Coordinator-visible idle/busy edge, sampled on the 2 s timer (and once at
  // enable), independent of the serialized supervisor lane so a slow admission
  // cannot delay it. Idle means ready for the next plan: native idle, nothing
  // pending, and no active bridge plan. Reasons are a fixed vocabulary.
  const observeLane = () => {
    const owned = supervisor, ctx = sessionContext;
    if (!laneEvents || !owned || owned.closed || !ctx) return;
    let idle: unknown, pending: unknown;
    try { idle = ctx.isIdle(); pending = ctx.hasPendingMessages(); } catch { return; }
    if (typeof idle !== 'boolean' || typeof pending !== 'boolean') return;
    const activeId = owned.active?.row.id;
    // Once OMP has stayed idle with nothing of the bridge's in flight for RESTORED_QUIET_MS, the hold is let go, as /bridge enable does by hand, and queued tasks wake.
    let released = false;
    if (unownedBlocked) {
      const quiet = idle && !pending && !activeId && !owned.run && !owned.continuationPending && !terminalConflictPending && !terminalMessagePending;
      quietSince = quiet ? quietSince ?? Date.now() : undefined;
      if (quietSince !== undefined && Date.now() - quietSince >= (testHooks?.restoredQuietMs ?? RESTORED_QUIET_MS)) {
        released = true; heldReleasedAt = Date.now(); quietSince = undefined; lastLaneIdle = undefined; resetRunState(); unownedBlocked = false; unownedRelease = undefined; wake();
      }
    } else quietSince = undefined;
    // An OMP turn the bridge could not match holds queued tasks (unless its release is already waiting for the next wake), so the lane is not ready then either.
    const ready = idle && !pending && !activeId && (!unownedBlocked || Boolean(unownedRelease));
    if (ready === lastLaneIdle) return;
    lastLaneIdle = ready;
    laneEvents.record(ready ? 'idle' : 'busy', { planId: ready ? undefined : activeId,
      reason: ready ? (released ? 'hold_released' : 'native_idle') : !idle ? 'native_busy' : pending ? 'pending_messages' : activeId ? 'plan_active' : 'native_busy' });
  };
  const bindingMatches = (ctx: any, settings: any, file = activeSessionFile) => {
    try {
      return Boolean(file) && sessionContext === ctx && ctx.agent.kind === 'main' &&
        bound?.sessionId === settings.sessionId && same(bound.cwd, settings.cwd) && same(bound.root, settings.root) &&
        settings.sessionId === ctx.sessionManager.getSessionId() && same(settings.cwd, ctx.cwd) &&
        activeSessionFile !== undefined && same(activeSessionFile, file) &&
        same(ctx.sessionManager.getSessionFile(), file);
    } catch { return false; }
  };
  const wakeVerifiedTerminal = async (ticket: any) => {
    const owned = ticket?.owned, settings = ticket?.settings, ctx = ticket?.ctx;
    if (!owned || !settings || !ctx || ticket.token?.valid === false ||
        terminalConflictPending || terminalMessagePending === ticket.token ||
        supervisor !== owned || owned.closed || sessionContext !== ctx || bound !== settings ||
        !bindingMatches(ctx, settings)) return;
    try {
      const receipt = await new Store(settings).receipt(ticket.planId);
      if (!verifiedTerminalStepReceipt(receipt, settings.sessionId, ticket.planId, ticket.step) ||
          ticket.token.valid === false || terminalConflictPending || terminalMessagePending === ticket.token ||
          supervisor !== owned || owned.closed || sessionContext !== ctx || bound !== settings ||
          !bindingMatches(ctx, settings)) return;
      wake(true);
    } catch { /* No durable terminal receipt, no event-driven handoff. */ }
  };

  const notify = (ctx: any, text: string, type: 'info' | 'warning' = 'info') => ctx.ui.notify(text, type);

  // The lane's own `ask` tool, shadowed so its open question is visible to the coordinator and answerable through the
  // bridge. The native dialog still runs (the user may answer it); whichever answer comes first is used, the other is closed.
  const ask = pi.zod;
  if (ask && typeof pi.registerTool === 'function') pi.registerTool({
    name: 'ask', label: 'Ask',
    description: 'Ask the user to fill in one HTML <form> and return the submitted form data. Plain semantic HTML: <input type="radio|checkbox|text|number|...">, <select>, <textarea>, <p> and <pre> for context, <fieldset>/<legend> for groups, and a <booldeck> of <card name="..."> for yes/no questions. Every control needs a name; radio and checkbox groups get a free-text "Other" answer automatically. Ask only when the choice really matters. The answer may come from the user or from the directing assistant through the Pi on the Side bridge.',
    parameters: ask.object({ html: ask.string().describe('One HTML <form>.') }),
    async execute(_id: string, params: any, signal: AbortSignal | undefined, _update: unknown, ctx: any) {
      const native = ctx.invokeTool;
      if (typeof native !== 'function') throw new Error('The ask tool is not available in this session.');
      const root = bound?.root;
      let id: string | undefined;
      if (root) try { id = await askPublish(root, params.html); } catch { id = undefined; }
      if (!root || !id) return native(params, { signal });
      const own = new AbortController(), stop = () => own.abort();
      signal?.addEventListener('abort', stop, { once: true });
      const human = native(params, { signal: own.signal }).then((result: any) => ({ result }), (error: any) => ({ error }));
      const bridged = askWait(root, id, own.signal).then(answer => answer ? { answer } : new Promise<never>(() => {}));
      const first: any = await Promise.race([human, bridged]);
      own.abort(); signal?.removeEventListener('abort', stop);
      if (first.answer) {
        await Promise.race([human, new Promise(resolve => setTimeout(resolve, 2000))]); // never let a dialog that ignores the abort hold the answer back
        const text = 'User answers:\n' + JSON.stringify(first.answer, null, 2);
        await askFinish(root, id, 'answered_by_bridge', text).catch(() => {});
        return { content: [{ type: 'text', text }], details: {} };
      }
      await askFinish(root, id, first.error ? 'cancelled' : 'answered_by_user').catch(() => {});
      if (first.error) throw first.error;
      return first.result;
    },
  });

  // The last lane edge the watcher read may be `busy`. Once the bridge stops (disabled or faulted) nothing samples the lane any more,
  // so a closing `idle` edge says the bridge no longer holds the lane; otherwise the watcher would report `busy` until OMP exits.
  const endLaneFeed = () => {
    if (laneEvents && lastLaneIdle === false) { lastLaneIdle = true; laneEvents.record('idle', { reason: 'bridge_stopped' }); }
  };
  const stop = async () => {
    invalidateOwnership();
    supervisor?.interruptAdmission();
    if (timer !== undefined) { sessionContext.clearTimer(timer); timer = undefined; }
    clearTimeout(idleRetry); idleRetry = undefined; wakePending = false; idleRetryCount = 0;
    const pending = terminalPendingTicket;
    if (terminalMessagePending && pending && supervisor === pending.owned) {
      terminalConflictPending = true;
      let quarantined = false;
      try { quarantined = await pending.owned.invalidateRun(pending.token, pending.planId, pending.step); } catch { /* reported below */ }
      // Not stopped: leave the supervisor faulted (no more polls) so /bridge status says so and /bridge enable stops it again first.
      if (!quarantined) { pending.owned.beginClose(); endLaneFeed(); throw new Error('Bridge could not stop yet: a finished task is not matched to its receipt. Run /bridge enable to try again; if it keeps failing, inspect local receipts and offline recovery.'); }
      terminalMessagePending = undefined; terminalPendingTicket = undefined; terminalConflictPending = false;
    }
    endLaneFeed();
    const owned = supervisor; supervisor = undefined;
    // Even when the close fails (its lock stays; the next enable takes over this session's own leftover lock) nothing is running here any more: forget this run's state.
    try { if (owned) { owned.beginClose(); await owned.close(); } }
    catch (error) { ownLockLeft = true; throw error; }
    finally {
      activeSessionFile = undefined; resetRunState(); recentTerminal = undefined; run.expect = undefined;
      // A command that was running when the bridge stopped is not watched any more: it ends here as failed and is never replayed.
      const flight = run.inFlight; run.inFlight = undefined;
      if (flight && bound) await new Store(bound).updateCommandReceipt(flight.id, 'failed', 'the bridge stopped while the command ran; request will not replay', { reason: 'restarted' }).catch(() => {});
    }
  };
  const start = async (ctx: any, automatic = false) => {
    if (!bound || ctx.agent.kind !== 'main') throw new Error('Run setup and launch this saved session with OMP_BRIDGE_CONFIG first.');
    const settings = config(await readJson(process.env.OMP_BRIDGE_CONFIG!).catch(() => { throw new Error('Saved bridge settings could not be read. Run setup again and launch this saved session with OMP_BRIDGE_CONFIG.'); }));
    if (JSON.stringify(settings) !== JSON.stringify(bound) || settings.sessionId !== ctx.sessionManager.getSessionId() ||
        !same(settings.cwd, ctx.cwd)) throw new Error('Saved bridge binding does not match this OMP session.');
    const file = ctx.sessionManager.getSessionFile?.();
    if (!file) throw new Error('Saved session file is unavailable.');
    await validateSavedSession(file, settings);
    // A supervisor that closed itself after an error is not running: stop it so this enable starts a fresh one.
    if (supervisor?.closed) await stop();
    if (supervisor) {
      // A hold left by an OMP turn the bridge could not match: with OMP idle and nothing of the bridge's in flight, queued tasks may start.
      const owned = supervisor;
      const quiet = !runOpen && !owned.active && !owned.run && !owned.continuationPending && !terminalConflictPending &&
        !terminalMessagePending && ctx.isIdle() === true && ctx.hasPendingMessages() === false;
      if (unownedBlocked && quiet) {
        unownedBlocked = false; unownedRelease = undefined;
        notify(ctx, 'Bridge was holding queued tasks after an OMP turn it could not match. It will start them now.'); wake(); return;
      }
      notify(ctx, unownedBlocked ? 'Bridge is holding queued tasks until OMP is idle and its current turn has ended. Run /bridge enable again then.'
        : 'Bridge already running for session ' + settings.sessionId + '.');
      return;
    }
    // No supervisor runs now, so a gate or pending terminal left by an earlier failed disable guards nothing: clear it so queued work can start.
    terminalConflictPending = false; terminalMessagePending = undefined; terminalPendingTicket = undefined; recentTerminal = undefined;
    await new Store(settings).recoverCommands();
    if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Wait for native OMP work to finish before /bridge enable.');
    // /bridge disable then /bridge enable is a lifecycle boundary: no supervisor ran in between and native OMP is idle now,
    // so a hold left by an ordinary OMP turn cannot hide any bridge work.
    unownedBlocked = false;
    unownedRelease = undefined;
    // Automatic startup has the same host gate as a manual enable. Probe again
    // on manual enable so correlation uses the host that admitted this supervisor.
    if (!automatic) host = await detect().catch(() => null);
    if (!isOmpVersion(host)) throw new Error('Bridge requires a recognized OMP executable.');
    // A frequent version bump is not incompatibility. Refuse missing APIs before
    // any supervisor lock or submission; unknown event shapes still stop unknown.
    if (typeof pi.sendUserMessage !== 'function' || typeof ctx.isIdle !== 'function' ||
        typeof ctx.hasPendingMessages !== 'function' || typeof ctx.setInterval !== 'function' ||
        typeof ctx.clearTimer !== 'function' || typeof ctx.sessionManager?.getSessionId !== 'function' ||
        typeof ctx.sessionManager?.getSessionFile !== 'function')
      throw new Error('Bridge requires saved-session, message, idle and timer capabilities.');
    const exactTarget = () => !unownedBlocked && !terminalConflictPending && !terminalMessagePending && !runOpen && bindingMatches(ctx, settings, file);
    const nativeIdle = () => {
      try { return exactTarget() && ctx.isIdle() && !ctx.hasPendingMessages(); } catch { return false; }
    };
    const next = new Supervisor(new Store(settings), {
      // Started by `pots lane restore`: an unfinished plan is marked failed (never replayed) and flagged `resumed`; whether OMP went on with it is not known.
      restored: process.env.OMP_BRIDGE_RESTORED === '1',
      isIdle: nativeIdle,
      // Same gate, sampled synchronously before the durable reservation.
      canReserve: nativeIdle,
      send: (text: string) => {
        invokeNativeAdmission(nativeAdmission);
        const marker = markerLine(text);
        if (marker && !knownSubmissionMarkers.has(marker)) {
          if (knownSubmissionMarkers.size >= MAX_TRACKED_SUBMISSIONS) throw new Error('submission correlation capacity reached');
          knownSubmissionMarkers.set(marker, textHash(text)!);
        }
        return pi.sendUserMessage(text);
      },
      fence: async (text: string) => {
        await testHooks?.beforeSubmissionFence?.(text);
        const proof = await fence(file, settings, text);
        const owner = next.active, capturedEpoch = ownerEpoch, manager = ctx.sessionManager;
        fenceOwnerEpoch = capturedEpoch;
        nativeAdmission = captureNativeAdmission(manager,
          {...settings,planId:owner?.row.id,step:owner?.row.nextStep}, proof, text, host, capturedEpoch,
          () => ownerEpoch === capturedEpoch && supervisor === next && next.active === owner &&
            owner?.submittedStep === owner?.row.nextStep && !next.closed && !next.admissionInterrupted &&
            sessionContext === ctx && ctx.sessionManager === manager && bindingMatches(ctx, settings, file));
        return proof;
      },
      receiptFence: (proof: any) => {
        if (!proof || typeof proof.dev !== 'string' || !/^(0|[1-9][0-9]*)$/.test(proof.dev) ||
            typeof proof.ino !== 'string' || !/^(0|[1-9][0-9]*)$/.test(proof.ino) ||
            !Number.isSafeInteger(proof.start) || !Number.isSafeInteger(proof.offset) ||
            proof.start < 0 || proof.start > proof.offset || proof.offset - proof.start > 32768 ||
            !/^[a-f0-9]{64}$/.test(proof.prefix) || !/^[a-f0-9]{64}$/.test(proof.textHash))
          throw new Error('invalid admission fence');
        return { fileDev: proof.dev, fileIno: proof.ino, start: proof.start, offset: proof.offset,
          prefixHash: proof.prefix, textHash: proof.textHash };
      },
      admitted: async (proof: object, admissionOptions: any) => {
        // Compaction ownership requires its authenticated terminal endpoint on
        // current disk, even when the ordinary raw scan could admit one cut.
        if (nativeAdmission?.rawFence === proof && nativeAdmission.compactionEnd)
          return reconcileNativeAdmission(nativeAdmission, {
            ...admissionOptions, onFailure: (fields: object) => trace?.record('admission_failure', fields),
          });
        let failure: string | undefined;
        const admitted = await reconcileAdmission(proof, {
          ...admissionOptions,
          onFailure: (fields: any) => { failure = fields.failure; trace?.record('admission_failure', fields); },
          ...(testHooks?.afterEmptyAdmissionProbe ? { testHooks: {
            ...admissionOptions?.testHooks, afterEmptyAdmissionProbe: testHooks.afterEmptyAdmissionProbe,
          } } : {}),
        });
        if (admitted) return true;
        // Raw-file proof stays strict. Only live native authority plus a fresh
        // complete persisted-lineage scan can supply a distinct alternate proof.
        return ['file_identity_mismatch','fence_changed','file_truncated','transcript_changed','append_integrity_mismatch'].includes(failure ?? '') &&
          nativeAdmission?.rawFence === proof && await reconcileNativeAdmission(nativeAdmission, {
            ...admissionOptions, onFailure: (fields: object) => trace?.record('admission_failure', fields),
          });
      },
      finalizeAdmission: (proof: object, evidence: any, admissionOptions: any) =>
        nativeAdmission?.rawFence === proof && reconcileNativeAdmission(nativeAdmission, {
          ...admissionOptions, previousProof: evidence,
          onFailure: (fields: object) => trace?.record('admission_failure', fields),
        }),
      commitAdmission: (proof: object, evidence: any, token: any) => {
        if (fenceOwnerEpoch !== ownerEpoch || supervisor !== next || next.active?.fence !== proof ||
            next.closed || next.admissionInterrupted || token?.valid === false || !bindingMatches(ctx, settings, file)) return false;
        return evidence?.kind === 'native-lineage-v1'
          ? nativeAdmission?.rawFence === proof && commitNativeAdmission(nativeAdmission, evidence,
            (fields: object) => trace?.record('admission_failure', fields)) : true;
      },
      retired: (owner: any) => {
        if (nativeAdmission?.binding.planId === owner.row.id) { nativeAdmission.valid = false; nativeAdmission = undefined; }
        // Durable failure/cancellation retires its adapter-only phase gate,
        // even if native work never sends a matching END. Native idle/pending
        // checks still gate all subsequent submissions.
        if (currentRunExpected?.owner === owner || stagedStart?.expected?.owner === owner) resetRunState();
        if (owner.row.state !== 'completed' && terminalPendingTicket?.owned === next &&
            terminalPendingTicket.planId === owner.row.id) {
          terminalMessagePending = undefined; terminalPendingTicket = undefined; terminalConflictPending = false;
        }
      },
      laneEvent: (event: string, fields: Record<string, unknown>) => laneEvents?.record(event, fields),
      trace: (event: string, fields: any) => trace?.record(event, fields),
    });
    try { await next.open(ownLockLeft); ownLockLeft = false; }
    catch { ownLockLeft ||= next.lockLeft; throw new Error('Bridge lock unavailable; /bridge status and inspect offline recovery. No lock was reclaimed.'); }
    supervisor = next; sessionContext = ctx; activeSessionFile = file;
    tickCount = 0; lastTickAt = null; lastTickFinishedAt = null; lastSupervisorError = null; lastLaneIdle = undefined;
    // Event wakes handle verified terminal transitions; the bounded timer
    // also discovers queue updates with no native lifecycle event.
    timer = ctx.setInterval(() => { observeLane(); void considerClose(); wake(); }, 2000);
    if (!automatic) notify(ctx, 'Bridge enabled for session ' + settings.sessionId + '. Local queue ready; desktop/provider availability is not verified.');
    observeLane();
    wake();
  };
  // What /bridge enable and /bridge disable show for a failure. Messages that already name the cause and the next step are shown as they are,
  // the internal ones below get a plain sentence, and any other error stays the generic line (it may quote private text).
  const SHOWN_ERRORS = /^(Run setup|Saved bridge|Saved session|Wait for native|Bridge requires|Bridge lock|Bridge could not stop)/;
  const PLAIN_ERRORS: Record<string, string> = {
    'shutdown receipt failed; lock retained': 'Bridge could not save the receipt of the task that was running, so it kept its lock file. Make sure the receipts folder can be written, then run /bridge enable.',
    'transcript changed': 'The saved OMP session file changed while the bridge was checking it, so the bridge did not start. Run /bridge enable again.',
    'transcript header invalid': 'The saved OMP session file has no valid header, so the bridge did not start. Run setup again and launch this saved session.',
    'transcript identity mismatch': 'The saved OMP session file belongs to a different session or folder, so the bridge did not start. Run setup again and launch this saved session.',
    'invalid config': 'The saved bridge settings are not valid, so the bridge did not start. Run setup again and launch this saved session.',
    'config paths must be canonical': 'The saved bridge settings name a folder that is not a full, clean path, so the bridge did not start. Run setup again and launch this saved session.',
  };
  // Commands share one lifecycle lane; repeated or overlapping start/stop cannot
  // create a second timer or acquire another lock. Errors are fixed diagnostics.
  pi.registerCommand('bridge', { description: 'Bridge enable, disable, status for this saved session', handler: async (args, ctx) => {
    if (args.trim() === 'disable') { terminalConflictPending = true; supervisor?.interruptAdmission(); }
    const operation = lane.then(async () => {
      const action = args.trim();
      if (action === 'disable') {
        await stop(); terminalConflictPending = false; terminalMessagePending = undefined; terminalPendingTicket = undefined; recentTerminal = undefined;
        notify(ctx, 'Bridge stopped. Native OMP work is not interrupted; queued plans remain.');
      }
      else if (action === 'enable') await start(ctx);
      else if (action === 'status' || !action) {
        // The sentence about a leftover lock file only shows while the file is still there (the person may have deleted it since).
        if (ownLockLeft && bound) ownLockLeft = await readJson(path.join(bound.root, 'supervisor-' + bound.sessionId + '.lock')).then(() => true, (error: { code?: string } | undefined) => error?.code !== 'ENOENT');
        notify(ctx, bound
          ? 'Bridge ' + (supervisor ? (supervisor.closed ? 'faulted; stop and inspect receipts' : 'running') : 'stopped') + ' for session ' + bound.sessionId +
            '. Runtime polls: ' + tickCount + '; idle: ' + String(ctx.isIdle()) + '; pending messages: ' + String(ctx.hasPendingMessages()) +
            '. Queue is local; lock ownership is ' + (supervisor?.lock ? 'held here' : ownLockLeft ? 'not held here, and this session left its lock file behind; run /bridge enable to take it over' : 'not held here') +
            (supervisor && !supervisor.closed && unownedBlocked && ctx.isIdle() ? '. Queued tasks are on hold after an OMP turn the bridge could not match; they start by themselves once OMP has been idle for a minute, or run /bridge enable while OMP is idle' : '') +
            (heldReleasedAt !== undefined ? '. Queued tasks were held after an OMP turn the bridge could not match; the bridge freed them by itself at ' + new Date(heldReleasedAt).toLocaleTimeString('en-US') + ' after OMP stayed idle' : '') +
            '. Desktop/provider connectivity is not verified.'
          : 'Bridge not configured for this session. Run setup and launch with the saved binding.');
      }
      else notify(ctx, 'Use /bridge enable, /bridge disable, or /bridge status.', 'warning');
    });
    lane = operation.catch(() => {});
    try { await operation; } catch (error) {
      const message = error instanceof Error ? error.message : '';
      notify(ctx, Object.hasOwn(PLAIN_ERRORS, message) ? PLAIN_ERRORS[message] : SHOWN_ERRORS.test(message) ? message : 'Bridge operation failed; inspect local receipts and offline recovery.', 'warning');
    }
  } });
  let transientShown = false;
  const report = (error?: any) => {
    const code = error?.code;
    const fixed = ['supervisor stopped', 'supervisor not opened', 'file changed', 'file too large', 'linked or non-plain path', 'linked ancestor', 'receipt identity mismatch', 'queue capacity exceeded'];
    if (lastSupervisorError === null || error?.message !== 'supervisor stopped') lastSupervisorError = ['EPERM','EACCES','EBUSY','ENOENT','EIO'].includes(code) ? code
      : fixed.includes(error?.message) ? error.message : 'other-fixed-category';
    void snapshot('supervisor-error');
    // Only a supervisor that closed itself is stopped; any other failure is retried by the next 2 s tick.
    if (!supervisor || supervisor.closed) { endLaneFeed(); sessionContext?.ui.notify('OMP bridge stopped on uncertain state; inspect local receipts.', 'warning'); }
    else if (!transientShown) { transientShown = true; sessionContext?.ui.notify('OMP bridge could not read its files just now and will try again. Nothing was lost.', 'info'); }
  };
  let wakePending = false, wakeQueued = false, idleRetry: NodeJS.Timeout | undefined, idleRetryCount = 0;
  const wake = (retryWhenBusy = false) => {
    const owned = supervisor, ctx = sessionContext;
    if (!owned || !ctx || owned.closed || closing) return;
    if (wakeQueued) { wakePending ||= retryWhenBusy; return; }
    wakeQueued = true;
    const work = lane.then(async () => {
      if (supervisor !== owned || owned.closed || sessionContext !== ctx) return;
      // Only a validated unowned terminal observation can release its evidence
      // hold. Idle alone, a changed lifecycle, or an in-flight bridge run cannot.
      const release = unownedRelease;
      if (unownedBlocked === 'evidence' && release && release.owned === owned && release.settings === bound &&
          release.ctx === ctx && release.ownerEpoch === ownerEpoch && !runOpen && !owned.active && !owned.run &&
          !owned.continuationPending && !terminalConflictPending && !terminalMessagePending &&
          bindingMatches(ctx, release.settings) && ctx.isIdle() === true && ctx.hasPendingMessages() === false) {
        unownedBlocked = false; unownedRelease = undefined;
      }
      wakePending = false;
      tickCount++; lastTickAt = Date.now(); void snapshot('before-event');
      // A pending model switch is attempted before any plan is admitted in the same wake.
      if (bound && activeSessionFile && sessionContext === ctx) await processCommand(new Store(bound), pi, ctx, bound, activeSessionFile, owned, laneEvents, run).catch(report);
      await owned.tick(); void snapshot('after-tick'); await owned.continue();
      lastTickFinishedAt = Date.now(); transientShown = false; void snapshot('after-event');
      if (retryWhenBusy && (!ctx.isIdle() || ctx.hasPendingMessages())) wakePending = true;
    });
    lane = work.catch(report).finally(() => {
      wakeQueued = false;
      if (wakePending && supervisor === owned && !owned.closed && idleRetryCount < 20) {
        wakePending = false;
        idleRetryCount++;
        clearTimeout(idleRetry);
        idleRetry = setTimeout(() => { idleRetry = undefined; wake(true); }, 250);
      } else if (!wakePending) idleRetryCount = 0;
    });
  };
  // Every reason to stay open that can be read without waiting. Anything that cannot be read counts as a reason.
  const nothingLeft = (ctx: any, settings: any, owned: Supervisor, request: any) => {
    try {
      return supervisor === owned && !owned.closed && sessionContext === ctx && bound === settings && !owned.active && !owned.run && !owned.continuationPending &&
        ctx.isIdle() === true && ctx.hasPendingMessages() === false && typeof ctx.shutdown === 'function' &&
        typeof ctx.getAsyncJobSnapshot === 'function' && (ctx.getAsyncJobSnapshot()?.running?.length ?? 0) === 0 &&
        ctx.ui.getEditorText() === '' && inputWatched && Date.now() - lastInputAt >= (testHooks?.closeWaitMs ?? request.waitMs) &&
        onlyIdlePython(request.helper, testHooks?.closeWaitMs ?? request.waitMs) &&
        Array.isArray(request.console) && laneWindow()?.join() === request.console.join() &&
        ['goal', 'loop', 'plan'].every(mode => ctx.sessionModes.getState()[mode].status === 'inactive') &&
        run.dialogs === 0 && !run.inFlight && !run.viewChanged && !run.compacting && !questionOpen(settings.root) &&
        ctx.getPendingPlanReview() === undefined && ctx.getPendingToolApprovals().length === 0 &&
        activeSessionFile !== undefined && statSync(activeSessionFile).size === request.size;
    } catch { return false; }
  };
  const closeIfDone = async (ctx: any, settings: any, owned: Supervisor, request: any) => {
    if (!nothingLeft(ctx, settings, owned, request)) return;
    closing = true; // no task is taken from here on; once OMP was asked to close this is never taken back, because OMP keeps the request
    const mark = path.join(settings.root, 'control', AUTO_CLOSE_MARK);
    const stayOpen = async () => { closing = false; await unlinkRetry(mark); };
    try {
      await writeJson(mark, { version: 1, nonce: request.nonce, at: Date.now() });
      await testHooks?.beforeCloseCheck?.();
      // Looked at after the mark is written: a task sent meanwhile is seen here, or its sender sees the mark.
      const store = new Store(settings);
      if (!await planBusy(store) && !(await store.commandTickets()).length && nothingLeft(ctx, settings, owned, request)) {
        ctx.shutdown();
        return;
      }
    } catch { /* not certain: the lane stays open */ }
    await stayOpen();
  };
  const considerClose = async () => {
    const ctx = sessionContext, settings = bound, owned = supervisor;
    if (closing || !ctx || !settings || !owned) return;
    let request: any;
    try { request = await readJson(path.join(settings.root, 'control', AUTO_CLOSE_REQUEST)); } catch { return; }
    if (request?.version !== 1 || typeof request.nonce !== 'string' || request.nonce === closeNonce || !(Date.now() - request.at < 30000) ||
        !(Number.isSafeInteger(request.waitMs) && request.waitMs > 0) || !Number.isSafeInteger(request.size)) return;
    closeNonce = request.nonce;
    lane = lane.then(() => closeIfDone(ctx, settings, owned, request)).catch(report);
  };
  pi.on('session_start', async (_event, ctx) => {
    // Only the main session owns a bridge: another kind of context must not tear down a running one.
    if (ctx.agent.kind !== 'main') return;
    invalidateOwnership();
    // Key presses and pastes in the lane's window: someone using it keeps the lane open.
    lastInputAt = Date.now();
    // One job per OMP process, made before the lane starts anything; kept across a reload of this extension.
    // Only a lane opened with the option on gets the job object.
    if (process.env.OMP_BRIDGE_CONFIG && process.env.OMP_BRIDGE_AUTO_CLOSE === '1') programs ??= await ((globalThis as any)[Symbol.for('pots.lane-programs')] ??= (testHooks?.processJob ?? createProcessJob)().catch(() => null));
    const ui: any = (ctx as any).ui;
    if (!inputWatched && (ctx as any).hasUI === true && typeof ui?.onTerminalInput === 'function') { ui.onTerminalInput(() => { lastInputAt = Date.now(); return undefined; }); inputWatched = true; }
    terminalConflictPending = true; supervisor?.interruptAdmission();
    // Stopping, binding and the automatic start run on the lane like /bridge enable and disable, so neither command can slip in between and be undone.
    const startup = lane.then(async () => {
      let stopFailed = false;
      try { await stop(); } catch { stopFailed = true; }
      bound = undefined; sessionContext = ctx;
      terminalConflictPending = false; terminalMessagePending = undefined; terminalPendingTicket = undefined; recentTerminal = undefined;
      unownedBlocked = false; unownedRelease = undefined;
      // After a failed stop the binding is still kept, so /bridge enable can try the stop again and then start.
      if (stopFailed) notify(ctx, 'Bridge did not start. Use /bridge enable for the reason; inspect setup and lock recovery.', 'warning');
      if (!process.env.OMP_BRIDGE_CONFIG) return;
      try {
        const settings = config(await readJson(process.env.OMP_BRIDGE_CONFIG));
        if (settings.sessionId !== ctx.sessionManager.getSessionId() || !same(settings.cwd, ctx.cwd)) {
          notify(ctx, 'Saved bridge binding does not match this OMP session.', 'warning'); return;
        }
        if (copyShouldStayOff({ held: copyClaim[COPY_CLAIM], self: SELF_FILE, catalogCopy: isCatalogCopy(SELF_FILE),
          fullInstall: Boolean(process.env.LOCALAPPDATA) && existsSync(path.join(process.env.LOCALAPPDATA!, 'OMP Session Bridge Local')) })) {
          notify(ctx, 'Another copy of Pi on the Side is already set up here, so this copy stays off.', 'info'); return;
        }
        copyClaim[COPY_CLAIM] = SELF_FILE;
        bound = settings; trace = new LocalTrace(settings.root); laneEvents = new LaneEvents(settings.root, settings.sessionId);
        trace.record('connection_bound', {sessionMatches:true}); trace.record('session_start', {}); host = await detect().catch(() => null);
        if (!stopFailed) await start(ctx, true);
      } catch { notify(ctx, 'Bridge did not start. Use /bridge enable for the reason; inspect setup and lock recovery.', 'warning'); }
    });
    lane = startup.catch(() => {});
    await startup;
  });
    let nextEpoch = 0, epoch = 0, eventOrder = 0, startOrder = 0, runOpen = false;
    let currentRunToken: any, currentRunExpected: any, stagedStart: any, awaitingStart: any;
    // Evidence gaps may settle within the same unowned run, and a later turn that starts clear of any other run is checked on its own;
    // an ambiguous hold otherwise stays until a new session lifecycle or /bridge enable. Neither changes past receipts.
    type UnownedEndObservation = {
      userTextHash: string | undefined; userMultiplicity: number; assistantEvidence: string;
      willContinue: boolean | undefined; assistantStop: boolean; messageKey: string | undefined;
      nativeKey: string | null | undefined; assistantCount: number; evidenceValid?: boolean;
    };
    type UnownedRelease = {
      owned: Supervisor | undefined; settings: BridgeBinding | undefined; ctx: ExtensionContext | undefined;
      ownerEpoch: number; key: string; nativeKey: string | undefined;
    };
    let unownedBlocked: false | 'evidence' | 'ambiguous' = false;
    let unownedPhase: UnownedEndObservation | undefined, unownedUnknownEnd: UnownedEndObservation | undefined;
    let unownedRelease: UnownedRelease | undefined;
    const resetRunState = () => {
      runOpen = false; currentRunToken = undefined; currentRunExpected = undefined;
      stagedStart = undefined; awaitingStart = undefined; observed = undefined; ambiguous = false; invalidNativeIdentity = false;
      unownedPhase = undefined; unownedUnknownEnd = undefined;
    };
    // Direct END ownership binds exact user text. An elided user additionally
    // needs authenticated native compaction and a persisted assistant endpoint.
    let observed: {key: string | undefined; print: string | undefined; nativeKey: string | undefined; order: number} | undefined;
    const seen = new Map<string, number>();
    const knownSubmissionMarkers = new Map<string, string>();
    const claimedEndMarkers = new Map<string, any>();
    // Multiple nonterminal phases belong to one submission, not one final claim.
    const phaseEndMarkers = new Map<string, any[]>();
    const compactionEndClaims = new Map<string, any>();
    const completedUnownedEnds = new Set<string>();
    let phaseClaimCount = 0;
    const MAX_TRACKED_SUBMISSIONS = 100000;
    const userText = (message: any): string | undefined => {
      if (message?.role !== 'user') return undefined;
      if (typeof message.content === 'string') return message.content;
      return Array.isArray(message.content) && message.content.length === 1 &&
        message.content[0]?.type === 'text' && typeof message.content[0].text === 'string'
        ? message.content[0].text : undefined;
    };
    const markerLine = (text: string | undefined): string | undefined => {
      if (typeof text !== 'string') return undefined;
      const end = text.indexOf('\n'), line = end < 0 ? text : text.slice(0, end);
      return line.length > 13 && line.startsWith('[OMP bridge ') && line.endsWith(']') && !line.slice(12, -1).includes(']')
        ? line : undefined;
    };
    const textHash = (text: string | undefined): string | undefined => typeof text === 'string'
      ? createHash('sha256').update(text, 'utf16le').digest('hex') : undefined;
    const sameEndObservation = (a: any, b: any) => a.userTextHash === b.userTextHash &&
      a.userMultiplicity === b.userMultiplicity && a.assistantEvidence === b.assistantEvidence &&
      a.willContinue === b.willContinue && a.assistantStop === b.assistantStop &&
      a.messageKey === b.messageKey && a.nativeKey === b.nativeKey && a.assistantCount === b.assistantCount;
    const invalidateEndClaim = (claim: any) => {
      if (claim.quarantined || claim.invalidationPending || !claim.owned) return;
      claim.invalidationPending = true;
      const sameOwner = claim.owned === supervisor && claim.settings === bound && claim.ctx === sessionContext;
      if (!sameOwner) { claim.quarantined = true; return; } // A retired owner no longer holds the controller lock.
      const holdsActivePlan = supervisor?.active?.row.id === claim.planId;
      if (holdsActivePlan) terminalConflictPending = true;
      if (holdsActivePlan) resetRunState();
      if (claim.token && typeof claim.token === 'object') claim.token.valid = false;
      void claim.owned.invalidateRun(claim.token, claim.planId, claim.step).then(invalidated => {
        if (!invalidated) return;
        claim.invalidationPending = false; claim.quarantined = true;
        const stillOwner = claim.owned === supervisor && claim.settings === bound && claim.ctx === sessionContext;
        if (holdsActivePlan && stillOwner) terminalConflictPending = false;
        if (stillOwner && claim.token && terminalMessagePending === claim.token) {
          terminalMessagePending = undefined; terminalPendingTicket = undefined;
        }
      }).catch(report);
    };
    const MAX_SEEN_KEYS = MAX_TRACKED_SUBMISSIONS;
    let saturated = false, ambiguous = false, invalidNativeIdentity = false;
    const markSeen = (keys: (string | undefined)[]) => {
      let replayed = false;
      for (const key of keys) {
        if (key === undefined) continue;
        const prior = seen.get(key);
        if (prior !== undefined && prior !== epoch) replayed = true;
        if (prior === undefined) {
          if (seen.size >= MAX_SEEN_KEYS) saturated = true;
          else seen.set(key, epoch);
        }
      }
      if (replayed) ambiguous = true;
      return replayed;
    };
    const recordCorrelation = (fields: any) => { try { trace?.record('run_correlation', fields); } catch { /* Diagnostics never authorize work. */ } };
    // A run of a subagent is never the plan's run. A context without an agent kind (older hosts) is not judged here.
    const fromSubagent = (ctx?: ExtensionContext) => ctx?.agent !== undefined && ctx.agent.kind !== 'main';
    pi.on('agent_start', (_event, ctx) => {
      if (fromSubagent(ctx)) return;
      run.agentStarts++;
      const owner = supervisor?.active;
      // Capture eligibility at native callback time; a START during fence
      // persistence cannot retroactively claim a later submitted step.
      const eligible = owner && owner.submissionInvoked === true && owner.submittedStep === owner.row.nextStep &&
        typeof owner.submittedText === 'string' && typeof owner.row.id === 'string' &&
        typeof owner.row.sessionId === 'string';
      const expected = eligible ? {owner,sessionId:owner.row.sessionId,planId:owner.row.id,
        step:owner.row.nextStep,text:owner.submittedText} : undefined;
      if (owner && !eligible) owner.prematureStart = true;
      const token = {epoch:++nextEpoch,valid:Boolean(eligible),ownerEpoch};
      eventOrder++; awaitingStart = undefined; // a START now explains the next run itself
      unownedRelease = undefined;
      // A turn that starts clear of any other run is checked on its own: an earlier turn the bridge could not match no longer holds queued tasks for ever,
      // but this one still needs a validated END before they run. A turn that overlaps another keeps the hold it had.
      if (!expected) unownedBlocked = runOpen || terminalMessagePending !== undefined ? unownedBlocked || 'evidence' : 'evidence';
      if (runOpen && !currentRunExpected) {
        if (expected) unownedBlocked = 'ambiguous';
        if (!currentRunToken && !stagedStart) {
          epoch = token.epoch; startOrder = eventOrder; currentRunToken = token;
        } else if (!stagedStart) stagedStart = {token,startOrder:eventOrder};
        else unownedBlocked = 'ambiguous';
        return;
      }
      const sameSubmission = expected && currentRunExpected &&
        expected.owner === currentRunExpected.owner && expected.step === currentRunExpected.step &&
        expected.sessionId === currentRunExpected.sessionId && expected.planId === currentRunExpected.planId &&
        expected.text === currentRunExpected.text;
      if (runOpen && sameSubmission && !stagedStart && !terminalMessagePending) {
        // START is eager; predecessor END notification is detached. Do not
        // replace its token, observation, or replay epoch before classification.
        stagedStart = {token,expected,startOrder:eventOrder};
        return;
      }
      const overlap = runOpen || terminalMessagePending !== undefined;
      if (overlap && runOpen) {
        const priorExpected = currentRunExpected;
        resetRunState();
        if (supervisor && priorExpected)
          void supervisor.ended(undefined, undefined, priorExpected).catch(report);
        return;
      }
      epoch = token.epoch; startOrder = eventOrder; runOpen = true;
      observed = undefined; ambiguous = overlap; invalidNativeIdentity = false;
      currentRunToken = token; currentRunExpected = expected;
      if (!terminalMessagePending) recentTerminal = undefined;
      recordCorrelation({phase:'agent_start',runEpoch:epoch,eventOrder,startOrder,runPresent:overlap,startObserved:true,
        tokenRejection:overlap ? 'overlap' : 'none'});
      const pending = terminalPendingTicket;
      if (terminalMessagePending && pending && pending.owned === supervisor &&
          pending.settings === bound && pending.ctx === sessionContext) {
        pending.token.valid = false;
        terminalConflictPending = true;
        void pending.owned.invalidateRun(pending.token, pending.planId, pending.step).then(invalidated => {
          if (invalidated) {
            terminalMessagePending = undefined; terminalPendingTicket = undefined; terminalConflictPending = false;
          }
        }).catch(report);
      }
      if (supervisor) void supervisor.started(currentRunToken, expected).catch(report);
    });
    pi.on('input', (event, ctx) => {
      if (fromSubagent(ctx)) return;
      // The line a typed command put in the window, coming back as OMP's own input event: the proof that the window took it. It is not
      // a task being admitted, so a task that is running is not told about it. The event itself is never changed.
      if (run.expect && event?.source === 'interactive' && typeof event.text === 'string' && event.text.trim() === run.expect.line) { run.expect.matched = true; return; }
      observeAdmission('input', event);
    });
    // What OMP reports about its own state, for the guards and proofs of commands. Event handlers only set numbers and flags; none of them waits.
    // An event that never fires leaves its guard open or its proof unproven, never the other way round.
    const seeing: Record<string, (event: any) => void> = {
      session_before_compact: () => { run.compacting = Date.now(); }, auto_compaction_start: () => { run.compacting = Date.now(); },
      session_compact: () => { run.compacting = 0; run.compactions++; }, auto_compaction_end: () => { run.compacting = 0; },
      session_clear: () => { run.clears++; }, mode_changed: () => { run.modes++; },
      tool_approval_requested: () => { run.dialogs++; }, plan_review_requested: () => { run.dialogs++; },
      tool_approval_resolved: () => { run.dialogs = Math.max(0, run.dialogs - 1); }, plan_review_resolved: () => { run.dialogs = Math.max(0, run.dialogs - 1); },
      agent_view_changed: event => { run.viewChanged = event?.agentId !== undefined; }, // the main session has no agent id
    };
    const onCommandEvent = pi.on.bind(pi) as (name: string, handler: (event: unknown, ctx?: ExtensionContext) => void) => void;
    for (const [name, handler] of Object.entries(seeing)) onCommandEvent(name, (event, ctx) => {
      if (!ctx || !fromSubagent(ctx)) handler(event);
    });
    pi.on('before_agent_start', (event, ctx) => { if (!fromSubagent(ctx)) observeAdmission('before_agent_start', event); });
    pi.on('message_start', (event, ctx) => { if (!fromSubagent(ctx)) observeAdmission('message_start', event); });
    pi.on('message_end', (event, ctx) => {
      if (fromSubagent(ctx)) return;
      observeAdmission('message_end', event);
      if (event?.message?.role !== 'assistant') return;
      eventOrder++;
      // No native phase ID disambiguates assistant events between staged
      // START and predecessor END. Never guess which phase produced them.
      if (stagedStart) {
        ambiguous = true;
        if (!currentRunExpected) unownedBlocked = 'ambiguous';
      }
      const key = messageKey(event.message), nativeKey = nativeResponseKey(event.message);
      const invalidNative = nativeKey === null, replayed = markSeen([
        typeof nativeKey === 'string' ? `native:${nativeKey}` : undefined, key]);
      if (invalidNative) { ambiguous = true; invalidNativeIdentity = true; }
      // Only a reply past the small budget is hashed again, as at agent_end.
      observed = {key,print:key ?? evidencePrint(event.message),nativeKey:typeof nativeKey === 'string' ? nativeKey : undefined,order:eventOrder};
      if (unownedRelease && (invalidNative || replayed || key !== unownedRelease.key || nativeKey !== unownedRelease.nativeKey)) {
        unownedBlocked = 'ambiguous'; unownedRelease = undefined;
      }
      const late = !runOpen ? (terminalMessagePending ? terminalPendingTicket : recentTerminal) : undefined;
      const contradictsEnd = Boolean(late && (invalidNative || replayed ||
        (typeof nativeKey === 'string' && late.nativeKeys.size > 0 && !late.nativeKeys.has(nativeKey))));
      recordCorrelation({phase:'message_end',runEpoch:epoch,eventOrder,startOrder,runPresent:runOpen,startObserved:runOpen,
        messageEndObserved:true,messageKeyAvailable:key !== undefined,assistantStop:event.message.stopReason === 'stop',
        tokenRejection:invalidNative ? 'identity_invalid' : replayed ? 'replayed_identity' : contradictsEnd ? 'native_identifier_mismatch' : 'none',
        lineage:nativeKey ? 'native_response_id' : key !== undefined ? 'same_run_message_end' : 'unavailable'});
      if (late && late.owned === supervisor && late.settings === bound && late.ctx === sessionContext) {
        if (contradictsEnd && late.token.valid !== false) {
          late.token.valid = false;
          terminalConflictPending = true;
          void late.owned.invalidateRun(late.token, late.planId, late.step).then(invalidated => {
            if (invalidated) {
              terminalConflictPending = false;
              if (terminalMessagePending === late.token) {
                terminalMessagePending = undefined; terminalPendingTicket = undefined;
              }
            }
          }).catch(report);
        } else if (!contradictsEnd && terminalMessagePending === late.token) {
          terminalMessagePending = undefined; terminalPendingTicket = undefined;
          void wakeVerifiedTerminal(late);
        }
      }
    });
    pi.on('agent_end', (event, agentContext) => {
      if (fromSubagent(agentContext)) return;
      eventOrder++;
      const owned = supervisor, settings = bound, ctx = sessionContext;
      const active = owned?.active, row = active?.row;
      const step = Number.isSafeInteger(row?.nextStep) ? row.nextStep : undefined;
      const expected = (row?.state === 'submitted' || row?.state === 'submitting') && typeof row.id === 'string' &&
        typeof row.sessionId === 'string' && step !== undefined &&
        active.submittedStep === step && typeof active.submittedText === 'string'
        ? {sessionId:row.sessionId,planId:row.id,step,text:active.submittedText,
          textHash:textHash(active.submittedText),marker:markerLine(active.submittedText)} : undefined;
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      let lastUserIndex = -1, lastUserText: string | undefined;
      const userTexts: (string | undefined)[] = [];
      for (let i = 0; i < messages.length; i++) if (messages[i]?.role === 'user') {
        lastUserIndex = i; lastUserText = userText(messages[i]); userTexts.push(lastUserText);
      }
      const eventMarker = markerLine(lastUserText);
      const currentAssistantMessages = messages.filter((message, index) => index > lastUserIndex && message?.role === 'assistant');
      const last = currentAssistantMessages.at(-1);
      const currentSubmissionHash = expected?.marker ? knownSubmissionMarkers.get(expected.marker) : undefined;
      const claimMarker = eventMarker ?? (userTexts.length === 0 && currentSubmissionHash === expected?.textHash ? expected?.marker : undefined);
      const phases = claimMarker ? phaseEndMarkers.get(claimMarker) : undefined;
      const predecessor = runOpen && !currentRunExpected ? unownedPhase : phases?.at(-1)?.signature;
      const nativeKeys = new Set<string>(), assistantEvidenceHash = createHash('sha256');
      let prefixEvidence: string | undefined, evidenceValid = true;
      let key: string | undefined, nativeKey: string | null | undefined, lastPrint: string | undefined;
      for (let index = 0; index < currentAssistantMessages.length; index++) {
        const message = currentAssistantMessages[index];
        nativeKey = nativeResponseKey(message); key = messageKey(message);
        if (typeof nativeKey === 'string') nativeKeys.add(nativeKey);
        const print = lastPrint = key ?? evidencePrint(message);
        if (nativeKey === null || print === undefined) evidenceValid = false;
        // IDs alone cannot prove an unchanged predecessor. Include the bounded
        // UTF16-preserving content/identity fingerprint even when IDs survive.
        assistantEvidenceHash.update(nativeKey === null ? 'n;' : typeof nativeKey === 'string' ? `s${nativeKey};` : 'u;');
        assistantEvidenceHash.update(print === undefined ? 'u;' : `${print};`);
        if (index + 1 === predecessor?.assistantCount && evidenceValid)
          prefixEvidence = assistantEvidenceHash.copy().digest('hex');
      }
      const assistantEvidence = assistantEvidenceHash.digest('hex');
      const assistantStop = last?.stopReason === 'stop';
      const willContinue = terminalSignal(event);
      if (willContinue === undefined) recordCorrelation({phase:'agent_end',runEpoch:epoch,eventOrder,startOrder,continuation:'unreadable',
        terminalSignalReason:'non_boolean_field'});
      const userMultiplicity = userTexts.filter(text => text === lastUserText).length;
      const signature = {userTextHash:textHash(lastUserText),userMultiplicity,assistantEvidence,
        willContinue,assistantStop,messageKey:key,nativeKey,assistantCount:currentAssistantMessages.length};
      const extendsPredecessor = !predecessor || (predecessor.evidenceValid && evidenceValid &&
        signature.userTextHash === predecessor.userTextHash && userMultiplicity === predecessor.userMultiplicity &&
        currentAssistantMessages.length > predecessor.assistantCount &&
        prefixEvidence === predecessor.assistantEvidence);
      Object.assign(signature, {evidenceValid});
      const ownsCurrent = Boolean(expected?.marker && currentSubmissionHash === expected.textHash &&
        lastUserText === expected.text && userMultiplicity === 1);
      const endpointStamp = expected && nativeAdmission?.valid &&
        lastPrint !== undefined && typeof nativeKey === 'string' ? nativeAssistantStamp(last) : undefined;
      let compactionRefusal: string | undefined; // For the trace only: a fixed code, never text.
      const elision = !ownsCurrent && expected?.marker && currentSubmissionHash === expected.textHash && userTexts.length === 0 &&
        runOpen && !ambiguous && !saturated && evidenceValid && currentRunToken?.valid === true &&
        currentRunExpected?.owner === active && currentRunExpected?.sessionId === expected.sessionId &&
        currentRunExpected?.planId === expected.planId && currentRunExpected?.step === expected.step &&
        currentRunExpected?.text === expected.text && nativeAdmission?.binding.planId === expected.planId &&
        nativeAdmission?.binding.step === expected.step
        ? nativeCompactionEnd(nativeAdmission, endpointStamp, predecessor?.endpointStamp, willContinue,
          (code: string) => { compactionRefusal = code; }) : undefined;
      const owns = ownsCurrent || Boolean(elision);
      const priorSubmissionHash = eventMarker ? knownSubmissionMarkers.get(eventMarker) : undefined;
      const exactPriorSubmission = Boolean(eventMarker && eventMarker !== expected?.marker &&
        priorSubmissionHash !== undefined && priorSubmissionHash === textHash(lastUserText) && userMultiplicity === 1);
      const unownedEndKey = createHash('sha256').update(JSON.stringify(signature)).digest('hex');
      if (completedUnownedEnds.has(unownedEndKey)) return;
      // A validated unowned END leaves one pending release. Any different END
      // before the next wake contradicts it; this precedes historical claims so
      // the contradiction latches the hold without rewriting a prior receipt.
      if (unownedRelease && !runOpen) {
        unownedBlocked = 'ambiguous'; unownedRelease = undefined;
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,runPresent:false,
          continuation:typeof willContinue === 'boolean' ? String(willContinue) : 'unreadable',tokenRejection:'overlap'});
        return;
      }
      // Native response IDs identify previous elided END claims even though
      // their callback contains no user marker. Conflicts still quarantine.
      const compactionClaim = userTexts.length === 0 && typeof nativeKey === 'string' ? compactionEndClaims.get(nativeKey) : undefined;
      if (compactionClaim) {
        if (!sameEndObservation(compactionClaim.signature, signature)) invalidateEndClaim(compactionClaim);
        return;
      }
      // Retire unowned phases before consulting owned historical claims. Full
      // history retaining an old bridge user does not transfer START ownership.
      if (runOpen && !currentRunExpected) {
        if (unownedPhase && sameEndObservation(unownedPhase, signature)) return;
        if (!currentRunToken || currentRunToken.ownerEpoch !== ownerEpoch || ambiguous || saturated || !evidenceValid || !extendsPredecessor ||
            (stagedStart && willContinue !== true) ||
            (unownedUnknownEnd && !sameEndObservation(unownedUnknownEnd, {...signature,willContinue:undefined}))) {
          unownedBlocked = 'ambiguous'; if (willContinue === false) resetRunState(); return;
        }
        if (typeof willContinue !== 'boolean') {
          unownedBlocked ||= 'evidence'; unownedUnknownEnd = signature; return;
        }
        if (unownedBlocked === 'ambiguous') { if (!willContinue) resetRunState(); return; }
        if (!willContinue) {
          if (!assistantStop || key === undefined || !observed || observed.order <= startOrder ||
              observed.order >= eventOrder || observed.key !== key || observed.nativeKey !== nativeKey ||
              completedUnownedEnds.size >= MAX_TRACKED_SUBMISSIONS ||
              markSeen([typeof nativeKey === 'string' ? `native:${nativeKey}` : undefined,key])) {
            unownedBlocked = 'ambiguous'; resetRunState(); return;
          }
          completedUnownedEnds.add(unownedEndKey);
          unownedRelease = {owned,settings,ctx,ownerEpoch,key,nativeKey};
        }
        const successor = stagedStart;
        resetRunState();
        if (willContinue) {
          runOpen = true; unownedPhase = signature;
          currentRunToken = successor?.token;
          if (successor) { epoch = successor.token.epoch; startOrder = successor.startOrder; }
        }
        return;
      }
      if (phases?.some(claim => sameEndObservation(claim.signature, signature))) return;
      const priorClaim = claimMarker ? claimedEndMarkers.get(claimMarker) : undefined;
      if (priorClaim) {
        const same = sameEndObservation(priorClaim.signature, signature);
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,
          tokenRejection:same ? 'claimed_submission' : 'conflicting_claimed_submission',lineage:'claimed_submission'});
        if (!same) invalidateEndClaim(priorClaim);
        return;
      }
      if (exactPriorSubmission) {
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,tokenRejection:'prior_submission',lineage:'prior_submission'});
        return;
      }
      if (!expected) {
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,runPresent:runOpen,
          tokenRejection:'no_submitted_target',continuation:typeof willContinue === 'boolean' ? String(willContinue) : 'unreadable'});
        resetRunState();
        return;
      }
      // After a new compaction the history cannot extend the earlier END. The session file then has to show that END's reply
      // summarized away, or kept, and a kept one still has to be in this END.
      if (owns && predecessor && !extendsPredecessor &&
          !(elision && predecessor.compactionId !== elision.compactionId &&
            (elision.rebasesPrevious || (elision.keepsPrevious && nativeKeys.has(predecessor.nativeKey!))))) {
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,
          tokenRejection:'replayed_identity',lineage:'unavailable'});
        invalidateEndClaim(phases!.at(-1));
        return;
      }
      // While delivery is unconfirmed, a run that holds none of the task's message was started by something else (a turn typed in
      // the window, say). It claims nothing of this submission, and the supervisor lets only that run go.
      if (!owns && active.unconfirmed && expected.marker && userTexts.length &&
          !messages.some(message => message?.role === 'user' && JSON.stringify(message.content)?.includes(expected.marker!))) {
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,runPresent:runOpen,tokenRejection:'other_run',lineage:'unavailable'});
        if (currentRunToken && typeof currentRunToken === 'object') currentRunToken.valid = false;
        const successor = stagedStart; // the task's own START, when it came ahead of this END
        resetRunState();
        void owned!.ended(undefined, willContinue, {sessionId:expected.sessionId,planId:expected.planId,step:expected.step,otherRun:true}).catch(report);
        if (successor?.expected) {
          epoch = successor.token.epoch; startOrder = successor.startOrder; runOpen = true;
          currentRunToken = successor.token; currentRunExpected = successor.expected;
          void owned!.started(successor.token, successor.expected).catch(report);
        }
        return;
      }
      Object.assign(signature, {endpointStamp,compactionId:elision?.compactionId});
      const claim = {signature,sessionId:expected.sessionId,planId:expected.planId,step:expected.step,
        owned,settings,ctx,token:currentRunToken,quarantined:!owns};
      if (expected.marker) {
        if (willContinue === true) {
          if (phaseClaimCount >= MAX_TRACKED_SUBMISSIONS) saturated = true;
          else {
            const claims = phaseEndMarkers.get(expected.marker) ?? [];
            claims.push(claim); phaseEndMarkers.set(expected.marker, claims); phaseClaimCount++;
          }
        } else claimedEndMarkers.set(expected.marker, claim);
      }
      if (!owns) {
        if (currentRunToken && typeof currentRunToken === 'object') currentRunToken.valid = false;
        recordCorrelation({phase:'agent_end',eventOrder,startOrder,runEpoch:epoch,runPresent:runOpen,
          messageEndObserved:observed !== undefined,tokenRejection:'submission_marker_unconfirmed',
          submissionMarkerPresent:Boolean(expected.marker),submissionMarkerMatches:currentSubmissionHash === expected.textHash,
          submissionUserMatches:lastUserText === expected.text,submissionUserUnique:userMultiplicity === 1,
          userCount:userTexts.length,messageKeyAvailable:key !== undefined,failure:compactionRefusal,
          continuation:typeof willContinue === 'boolean' ? String(willContinue) : 'unreadable',lineage:'unavailable'});
        resetRunState();
        void owned!.ended(undefined, willContinue,
          {sessionId:expected.sessionId,planId:expected.planId,step:expected.step}).catch(report);
        return;
      }
      const replayed = markSeen([typeof nativeKey === 'string' ? `native:${nativeKey}` : undefined, key]);
      const prior = observed; observed = undefined;
      const messageEndBeforeEnd = prior !== undefined && prior.order < eventOrder;
      const messageKeyMatches = prior?.key !== undefined && key === prior.key;
      const nativeIdCompared = prior?.nativeKey !== undefined && nativeKeys.size > 0;
      const nativeIdMatches = nativeIdCompared && nativeKeys.has(prior!.nativeKey!);
      const nativeMismatch = nativeIdCompared && !nativeIdMatches;
      let wasOpen = runOpen; runOpen = false;
      // The continuing END before this one said another run follows, and no START was seen for it: OMP may send the START late or not at all.
      // The same submission, a history that extends the earlier END and a message_end after it still have to match below, so this END
      // is read as the end of that next run, on a fresh token. A START that arrives instead is handled as a new run (END-before-START).
      if (!wasOpen && awaitingStart && active && awaitingStart.owner === active && expected && !stagedStart && !terminalMessagePending &&
          awaitingStart.sessionId === expected.sessionId && awaitingStart.planId === expected.planId && awaitingStart.step === expected.step && awaitingStart.text === expected.text) {
        wasOpen = true; currentRunToken = {epoch:++nextEpoch,valid:true,ownerEpoch}; epoch = currentRunToken.epoch; startOrder = awaitingStart.order;
        currentRunExpected = {owner:active,sessionId:expected.sessionId,planId:expected.planId,step:expected.step,text:expected.text};
        void owned!.started(currentRunToken, currentRunExpected).catch(report);
      }
      awaitingStart = undefined;
      const invalidNative = nativeKey === null || invalidNativeIdentity;
      if (invalidNative) ambiguous = true;
      // A continuing END ends a phase, not the plan: willContinue is OMP's own "another run follows" (after a tool call, a retried model call, an
      // advisor note, a length continuation). Whatever the last stop reason, it only retires the phase; the plan still ends only on a true END with a stop.
      const phaseStop = assistantStop || (willContinue === true && typeof last?.stopReason === 'string');
      const tokenRejection = !wasOpen ? 'run_missing' : !phaseStop ? 'terminal_stop_missing'
        : (stagedStart || nativeAdmission?.pendingPreparation) && willContinue !== true ? 'overlap'
        : elision && (!prior || prior.order >= eventOrder || prior.print !== lastPrint || prior.nativeKey !== nativeKey)
          ? 'native_identifier_mismatch'
        : invalidNative || (key === undefined && nativeKey === undefined) ? 'identity_invalid' : nativeMismatch ? 'native_identifier_mismatch'
        : saturated || ambiguous || replayed ? 'replayed_identity' : 'none';
      const token = tokenRejection === 'none' ? currentRunToken : undefined;
      claim.token = token; claim.quarantined = token === undefined;
      if (token && nativeAdmission) nativeAdmission.compactionEnd = elision;
      if (token && elision && typeof nativeKey === 'string') compactionEndClaims.set(nativeKey, claim);
      // Callback-time classification, not Supervisor FIFO progress, authorizes
      // the next native preparation hook for this same submitted user.
      if (token && willContinue === true) observeAdmission('phase_continuation', {token, awaitsJob: 'awaitingAsyncWork' in event && event.awaitingAsyncWork === true});
      const successor = token && willContinue === true ? stagedStart : undefined;
      resetRunState();
      const lineage = token === undefined ? 'unavailable'
        : elision ? 'compaction_elided'
        : nativeIdCompared ? 'native_response_id' : messageKeyMatches ? 'same_run_message_end' : 'run_local_fenced';
      recordCorrelation({phase:'agent_end',runEpoch:epoch,eventOrder,startOrder,runPresent:wasOpen,startObserved:wasOpen,
        messageEndObserved:prior !== undefined,messageEndOrder:prior?.order ?? 0,messageEndBeforeEnd,
        messageKeyAvailable:key !== undefined,messageKeyMatches,nativeIdCompared,nativeIdMatches,assistantStop,
        continuation:typeof willContinue === 'boolean' ? String(willContinue) : 'unreadable',tokenPresent:token !== undefined,
        tokenMatches:token?.epoch === epoch,tokenRejection,lineage});
      // Only a true END (willContinue false) gets a terminal ticket: it holds dispatch until its message_end is matched, then the plan advances and a wake follows.
      // A continuing END only retires the phase: no ticket, no receipt advance, no wake.
      const ticket = token && owned && willContinue === false
        ? {token,nativeKeys,planId:expected.planId,step:expected.step,owned,settings,ctx} : undefined;
      if (ticket) recentTerminal = ticket;
      if (ticket && prior === undefined) { terminalMessagePending = token; terminalPendingTicket = ticket; }
      if (owned) {
        void owned.ended(token, willContinue,
          {sessionId:expected.sessionId,planId:expected.planId,step:expected.step})
          .then(() => { if (ticket) return wakeVerifiedTerminal(ticket); }).catch(report);
        if (successor) {
          epoch = successor.token.epoch; startOrder = successor.startOrder; runOpen = true;
          currentRunToken = successor.token; currentRunExpected = successor.expected;
          // Queue immediately behind predecessor END, preserving callback-time owner.
          void owned.started(successor.token, successor.expected).catch(report);
        } else if (token && token.valid !== false && willContinue === true && active) awaitingStart = {owner:active,sessionId:expected.sessionId,planId:expected.planId,step:expected.step,text:expected.text,order:eventOrder};
      }
    });
    // Teardown retires the snapshot source, then drains both telemetry writers with a bound so no temp or lock file outlives shutdown.
    const drained = (work: Promise<unknown>, ms = 5000) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const timer = setTimeout(() => reject(new Error('telemetry drain timeout')), ms); timer.unref?.();
      work.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
      return promise;
    };
    const retire = async () => {
      invalidateOwnership();
      terminalConflictPending = true; supervisor?.interruptAdmission();
      await lane;
      try { await stop(); } catch { report(); }
      bound = undefined;
      try { await drained(diagnosticLane); await drained(trace?.flush() ?? Promise.resolve()); await drained(laneEvents?.flush() ?? Promise.resolve()); }
      catch { report(); }
      trace = undefined; laneEvents = undefined;
      if (copyClaim[COPY_CLAIM] === SELF_FILE) delete copyClaim[COPY_CLAIM];
    };
    pi.on('session_before_switch', retire);
    pi.on('session_shutdown', retire);
    // Verified OMP lifecycle names: tree navigation includes resetLeaf/branch,
    // including switch-away-and-back. Endpoint snapshots alone cannot see it.
    pi.on('session_before_branch', invalidateOwnership);
    pi.on('session_branch', invalidateOwnership);
    pi.on('session_before_tree', invalidateOwnership);
    pi.on('session_tree', invalidateOwnership);
    pi.on('session_switch', invalidateOwnership);
  };
}
