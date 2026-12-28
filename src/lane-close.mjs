// Closing finished lanes by itself (`pots lane auto-close`). Off unless the owner turns it on.
// The rule everywhere: a lane is closed only when every check below reads clearly "nothing left"; anything unreadable, missing or
// unexpected keeps it open. The lane's wrapper runs the checks that look from outside; the bridge extension inside OMP repeats what
// only OMP can see (work, background jobs, questions, typed text, key presses) and closes OMP the normal way.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { plain, readJson, unlinkRetry, writeJson } from './control.mjs';
import { endsFinished, textOf } from './lane-advisor.mjs';
import { planBusy, readBackgroundJobs, readDiagnostic, readRecovery } from './lane-status.mjs';
import { readNewWatchLines, WATCH_FILES } from './lane-watch.mjs';

export const AUTO_CLOSE_FILE = 'lane-auto-close.json';
export const AUTO_CLOSE_REQUEST = 'auto-close-request.json';
export const AUTO_CLOSE_MARK = 'auto-closed.json';
export const AUTO_CLOSE_STATE = 'auto-close-state.json';
export const DEFAULT_CLOSE_MINUTES = 60;
export const MIN_CLOSE_MINUTES = 15; // an advisor may answer minutes after a lane finishes
export const MAX_CLOSE_MINUTES = 7 * 1440;
const CONSOLE_HOST = /^(conhost|openconsole)\.exe$/i;
const SNAPSHOT_FRESH_MS = 10000, SESSION_MAX = 256 * 1024 * 1024;

const control = (root, name) => path.join(root, 'control', name);

// ---- The setting, kept in the install folder ---------------------------------
export async function readAutoClose(home) {
  let value;
  try { value = await readJson(path.join(home, AUTO_CLOSE_FILE)); }
  catch (error) { return { enabled: false, minutes: DEFAULT_CLOSE_MINUTES, ...(error.code === 'ENOENT' ? {} : { unreadable: true }) }; }
  const ok = value?.version === 1 && typeof value.enabled === 'boolean' && Number.isSafeInteger(value.minutes) && value.minutes >= MIN_CLOSE_MINUTES && value.minutes <= MAX_CLOSE_MINUTES;
  return ok ? { enabled: value.enabled, minutes: value.minutes } : { enabled: false, minutes: DEFAULT_CLOSE_MINUTES, unreadable: true };
}
export const writeAutoClose = (home, { enabled, minutes }) => writeJson(path.join(home, AUTO_CLOSE_FILE), { version: 1, enabled, minutes });

export const readCloseMark = root => readJson(control(root, AUTO_CLOSE_MARK)).catch(() => null);
export const closeMarked = root => fs.lstat(control(root, AUTO_CLOSE_MARK)).then(() => true, () => false);
export async function clearCloseFiles(root) {
  for (const name of [AUTO_CLOSE_MARK, AUTO_CLOSE_REQUEST, AUTO_CLOSE_STATE]) await unlinkRetry(control(root, name));
}

// ---- Every program this OMP starts ---------------------------------------------
// A Windows job object: whatever OMP starts from now on stays in it, also after the program that started it has ended, so an orphaned
// server or build is still seen. It sets no limit and ends nothing; a program that asks to leave the job may (OMP's shared daemon).
// Only inside OMP (Bun). `list` gives the ids in the job other than this process, or null when they cannot all be read.
export async function createProcessJob() {
  if (process.platform !== 'win32') return null;
  const { dlopen } = await import('bun:ffi');
  const { symbols: k } = dlopen('kernel32.dll', {
    GetConsoleProcessList: { args: ['ptr', 'u32'], returns: 'u32' }, OpenProcess: { args: ['u32', 'i32', 'u32'], returns: 'ptr' }, CloseHandle: { args: ['ptr'], returns: 'i32' },
    QueryProcessCycleTime: { args: ['ptr', 'ptr'], returns: 'i32' }, CreateJobObjectW: { args: ['ptr', 'ptr'], returns: 'ptr' }, SetInformationJobObject: { args: ['ptr', 'i32', 'ptr', 'u32'], returns: 'i32' },
    AssignProcessToJobObject: { args: ['ptr', 'ptr'], returns: 'i32' }, GetCurrentProcess: { args: [], returns: 'ptr' },
    QueryInformationJobObject: { args: ['ptr', 'i32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
  });
  const job = k.CreateJobObjectW(null, null);
  if (!job) return null;
  const limits = new Uint8Array(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION; only LimitFlags (offset 16) is set: BREAKAWAY_OK
  new DataView(limits.buffer).setUint32(16, 0x800, true);
  if (!k.SetInformationJobObject(job, 9, limits, limits.length) || !k.AssignProcessToJobObject(job, k.GetCurrentProcess())) return null;
  const buffer = new Uint8Array(8 + 8 * 1024), view = new DataView(buffer.buffer);
  return {
    // Every program on this lane's window, also one whose parent has ended. null = could not be read.
    console() {
      const ids = new Uint32Array(1024), count = k.GetConsoleProcessList(ids, ids.length);
      return count && count <= ids.length ? [...ids.subarray(0, count)].sort((a, b) => a - b) : null;
    },
    // Processor cycles each program has used so far: the same text twice = the same programs and none of their threads ran. null = could not be read.
    cycles(ids) {
      const used = new BigUint64Array(1), all = [];
      for (const id of ids) {
        const handle = k.OpenProcess(0x1000, 0, id); // PROCESS_QUERY_LIMITED_INFORMATION
        if (!handle) return null;
        const read = k.QueryProcessCycleTime(handle, used);
        k.CloseHandle(handle);
        if (!read) return null;
        all.push(`${id}:${used[0]}`);
      }
      return all.join(' ');
    },
    list() {
      if (!k.QueryInformationJobObject(job, 3, buffer, buffer.length, null)) return null;
      const assigned = view.getUint32(0, true), listed = view.getUint32(4, true);
      if (assigned !== listed) return null;
      const ids = [];
      for (let i = 0; i < listed; i++) ids.push(Number(view.getBigUint64(8 + 8 * i, true)));
      return ids.includes(process.pid) ? ids.filter(id => id !== process.pid) : null;
    },
  };
}

// ---- Checks. Each answers null (nothing left) or a short reason to stay open. ---
// The newest thing in the saved session must be a reply that ended normally, with no tool call left without its result and no open to-do.
export async function sessionBlocker(file) {
  const stat = await plain(file);
  if (stat.size > SESSION_MAX) return 'session_too_large';
  const lines = (await fs.readFile(file, 'utf8')).split('\n');
  if (lines.pop() !== '') return 'session_being_written';
  const calls = new Set(), answered = new Set();
  let last = null, todos = null, scheduled = null;
  for (const line of lines) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { return 'session_unreadable'; }
    if (row?.type === 'custom_message') { last = { role: 'other' }; continue; }
    if (row?.type === 'custom' && row.customType === 'scheduled_prompts') scheduled = row.data ?? {}; // the newest row wins, as in OMP
    if (row?.type !== 'message') continue;
    const message = row.message;
    last = message;
    if (message?.role === 'assistant') { for (const part of Array.isArray(message.content) ? message.content : []) if (part?.type === 'toolCall') calls.add(part.id); }
    else if (message?.role === 'toolResult') {
      answered.add(message.toolCallId);
      if (message.toolName === 'todo' && message.isError !== true) todos = message.details?.phases ?? 'unknown';
    }
  }
  if (last?.role !== 'assistant' || last.stopReason !== 'stop') return 'last_turn_not_finished_normally';
  if ([...calls].some(id => !answered.has(id))) return 'tool_call_open';
  if (todos !== null && (!Array.isArray(todos) || todos.some(phase => !Array.isArray(phase?.tasks) || phase.tasks.some(task => !['completed', 'abandoned', 'dropped'].includes(task?.status))))) return 'todo_items_open';
  // A turn that ended normally may still wait for an answer: the reply itself has to say the lane is done.
  if (!endsFinished(textOf(last.content))) return 'no_finish_line';
  if (scheduled && !(Array.isArray(scheduled.prompts) && scheduled.prompts.length === 0)) return 'prompt_scheduled';
  return null;
}

// Helper agents and the advisor write their own files next to the session; OMP's job list shows only the main agent's.
export async function newestHelperChange(sessionFile) {
  const folder = sessionFile.replace(/\.jsonl$/i, '');
  let newest = 0;
  for (const name of await fs.readdir(folder, { recursive: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) {
    if (name.endsWith('.jsonl')) newest = Math.max(newest, (await fs.lstat(path.join(folder, name))).mtimeMs);
  }
  return newest;
}

// Nothing queued or running, and the newest task the bridge ran completed. A lane that never ran one is never closed.
export async function storeBlocker(store) {
  if (await planBusy(store)) return { reason: 'task_queued_or_running' };
  if ((await store.commandTickets()).length) return { reason: 'command_waiting' };
  let newest = null;
  for (const id of await store.ids()) {
    const receipt = await store.receipt(id);
    const at = receipt ? receipt.updatedAt : await store.expiredUnstarted(id);
    if (at === null && !receipt) continue; // cancelled before it started
    if (!Number.isSafeInteger(at)) return { reason: 'receipt_unreadable' };
    if (!newest || at >= newest.at) newest = { at, state: receipt?.state ?? 'expired' };
  }
  if (!newest) return { reason: 'never_ran_a_task' };
  if (newest.state !== 'completed') return { reason: `last_task_${newest.state}`.slice(0, 40) };
  return { reason: null, at: newest.at };
}

// News about this lane (`watch-lines`) is read only for lanes on the list, so a lane someone follows stays until its news is read.
// A lane nobody has ever read news of has no saved place, and is not held for this.
export async function newsUnread(root) {
  try { await fs.lstat(control(root, WATCH_FILES.cursor)); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const { lines, unreadable } = await readNewWatchLines([{ name: 'lane', loaded: { settings: { root } } }], { peek: true });
  if (unreadable.length) throw new Error('the lane news could not be read');
  return lines.length > 0;
}

// OMP's named services run under its shared daemon, not under the lane, and end when the session that started them leaves.
// Any live one that this session owns, or that runs for this project folder, keeps the lane open.
export async function serviceBlocker(sessionId, cwd, { folder = path.join(os.homedir(), '.omp', 'run', 'daemon') } = {}) {
  const file = path.join(folder, 'daemon.db');
  try { await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const key = `project:${path.resolve(cwd)}`.toLowerCase();
    const live = db.prepare('select owner, scope_key, pid from units where pid is not null').all()
      .some(row => alive(row.pid) && (row.owner === sessionId || String(row.scope_key).toLowerCase() === key));
    return live ? 'service_running' : null;
  } finally { db.close(); }
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } }

// Listed by a hidden helper that never touches the lane's window; ports only when the job holds one program (perhaps idle Python).
const LIST_SCRIPT = `$ErrorActionPreference='Stop'
$rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine | ForEach-Object { @{ id = [int]$_.ProcessId; parent = [int]$_.ParentProcessId; name = $_.Name; born = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }; command = [string]$_.CommandLine } })
@{ self = $PID; processes = $rows; tcp = $tcp; udp = $udp } | ConvertTo-Json -Depth 4 -Compress`;
const PORTS = `
$tcp = @(Get-NetTCPConnection | ForEach-Object { @{ id = [int]$_.OwningProcess; state = [int]$_.State; local = [int]$_.LocalPort; remote = [int]$_.RemotePort } })
$udp = @(Get-NetUDPEndpoint | ForEach-Object { [int]$_.OwningProcess })`;
export const listPrograms = (ports = false) => new Promise((resolve, reject) => {
  const system = process.env.SystemRoot || process.env.SYSTEMROOT;
  execFile(path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ports ? LIST_SCRIPT.replace('$rows = ', () => `${PORTS.slice(1)}\n$rows = `) : LIST_SCRIPT, 'utf16le').toString('base64')],
    // A busy PC with hundreds of processes can take over half a minute to answer; OMP repeats its own checks before closing anyway.
    { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => { if (error) reject(error); else try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); } });
});

// Allowed: the lane's own processes, console hosts, and an idle Python helper. `console` and `programs` come from OMP's own snapshot.
export function programBlocker({ self, processes, tcp, udp }, { wrapper, child, omp, cwd, since, console: window, programs = [], still, waitMs, now }) {
  if (!Array.isArray(processes) || !Array.isArray(window) || !window.includes(wrapper)) return 'window_programs_unreadable';
  const attached = [...window, ...programs];
  const rows = new Map(processes.map(row => [row.id, row]));
  if (!rows.has(wrapper) || !rows.has(child) || !rows.has(omp)) return 'window_programs_unreadable';
  // The programs that started the wrapper (the shell of the window) are not the lane's.
  const above = new Set();
  for (let row = rows.get(rows.get(wrapper).parent), child_ = rows.get(wrapper), n = 0; row && row.born <= child_.born && n < 32; child_ = row, row = rows.get(row.parent), n++) above.add(row.id);
  const under = row => {
    for (let at = row, n = 0; n < 32; n++) {
      if (at.id === wrapper) return true;
      const parent = rows.get(at.parent);
      if (!parent || at.born < parent.born) return false;
      at = parent;
    }
    return false;
  };
  // OMP's shared daemon outlives the lane that happened to start it, so it and the services under it are not counted here: the services
  // that end with this lane are found in the daemon's own records (serviceBlocker). A daemon on the lane's window would end with it.
  const daemons = new Set(processes.filter(row => String(row.command).includes('__omp_worker_daemon')).map(row => row.id));
  const served = row => {
    for (let at = row, n = 0; at && n < 32; at = rows.get(at.parent), n++) if (daemons.has(at.id)) return !attached.includes(row.id);
    return false;
  };
  const idlePython = row => {
    if (programs.length !== 1 || row.id !== programs[0] || row.parent !== omp || row.born < rows.get(omp).born) return false;
    if (!/^python[\d.]*\.exe$/i.test(row.name) || !String(row.command).includes('omp-python-runner')) return false;
    if (!Array.isArray(tcp) || !Array.isArray(udp) || udp.includes(row.id) || !Number.isSafeInteger(still) || now - still < waitMs) return false;
    if (processes.some(other => other.parent === row.id && other.born >= row.born)) return false;
    // Ignored: only the one bound row and two connections to itself that Python's own event loop keeps.
    const mine = tcp.filter(item => item.id === row.id), links = mine.filter(item => item.state !== 100);
    return mine.length - links.length <= 1 && links.length <= 2 && links.every(item => item.state === 5 && links.some(other => other.local === item.remote && other.remote === item.local));
  };
  const folder = String(cwd).toLowerCase().replaceAll('\\', '/');
  const own = new Set([wrapper, child, omp, self]);
  for (const row of processes) {
    if (own.has(row.id) || above.has(row.id) || row.parent === self || served(row) || CONSOLE_HOST.test(row.name) || idlePython(row)) continue;
    if (under(row) || attached.includes(row.id) || row.born >= since && String(row.command).toLowerCase().replaceAll('\\', '/').includes(folder)) return `program_running ${row.name}`;
  }
  return null;
}

// ---- The wrapper's side -------------------------------------------------------
// `lane` answers { name, others } for this lane on the list, or null. `child` and `since` change when OMP is restored.
export function createAutoCloser({ home, root, sessionId, sessionFile, cwd, store, child, since, lane, now = Date.now,
  programs = listPrograms, services = serviceBlocker, diagnostic = readDiagnostic, wrapper = process.pid, minuteMs = 60000 }) {
  let shown = '', refused = null, refusedAt = -Infinity, turnOf = null;
  // The numbers of the last requests. OMP can take longer to close than one poll, and its mark then carries an earlier one.
  const asked = [];
  // The saved session can be large: it is read again only when it changed.
  const turnBlocker = async stat => {
    const key = `${stat.size}:${stat.mtimeMs}`;
    if (turnOf?.key !== key) turnOf = { key, reason: await sessionBlocker(sessionFile) };
    return turnOf.reason;
  };
  // With the option off nothing is written, so a lane leaves no file that an earlier version does not know.
  const note = async (reason, detail) => {
    if (reason === shown) return reason;
    shown = reason;
    if (reason === 'off') { for (const name of [AUTO_CLOSE_STATE, AUTO_CLOSE_REQUEST]) await unlinkRetry(control(root, name)); return reason; }
    await writeJson(control(root, AUTO_CLOSE_STATE), { version: 1, at: now(), reason, ...(detail ? { detail } : {}) }).catch(() => {});
    return reason;
  };
  async function check() {
    const setting = await readAutoClose(home);
    if (!setting.enabled) return 'off';
    const waitMs = setting.minutes * minuteMs, pid = child(), started = since();
    if (!pid || now() - started < waitMs) return 'not_quiet_long_enough';
    const listed = await lane();
    if (!listed) return 'not_on_the_lane_list';
    if (!listed.others) return 'only_lane_on_the_list';
    const snap = await diagnostic({ config: { root } });
    if (!snap || now() - snap.observedAt > SNAPSHOT_FRESH_MS || snap.parentPid !== pid || !Number.isSafeInteger(snap.pid)) return 'lane_state_not_current';
    if (snap.autoClose !== 1) return 'lane_omp_cannot_close_itself';
    if (snap.idle !== true || snap.pendingMessages !== false || snap.activeState !== null || snap.supervisorClosed !== false) return 'busy';
    if (!Array.isArray(snap.programs)) return 'lane_programs_unreadable';
    const tasks = await storeBlocker(store);
    if (tasks.reason) return tasks.reason;
    // A lane restored, or only looked at, has finished nothing since.
    if (tasks.at <= started) return 'no_task_since_it_was_opened';
    if (await newsUnread(root)) return 'news_not_read';
    const stat = await plain(sessionFile);
    if (now() - Math.max(stat.mtimeMs, tasks.at, await newestHelperChange(sessionFile)) < waitMs) return 'not_quiet_long_enough';
    if (await readRecovery(root, now())) return 'recovery_pending';
    const turn = await turnBlocker(stat);
    if (turn) return turn;
    if ((await readBackgroundJobs(sessionFile, started, now())).length) return 'background_job';
    const service = await services(sessionId, cwd);
    if (service) return service;
    // Listing every program on a busy PC takes a while, so after a refusal it is not asked again for five minutes.
    if (now() - refusedAt < 5 * minuteMs) return refused;
    try {
      refused = programBlocker(await programs(snap.programs.length === 1),
        { wrapper, child: pid, omp: snap.pid, cwd, since: started, console: snap.console, programs: snap.programs, still: snap.programsStillSince, waitMs, now: now() });
    }
    catch (error) { refused = 'could_not_list_programs'; refusedAt = now(); throw error; }
    refusedAt = refused ? now() : -Infinity;
    if (refused) return refused;
    const nonce = crypto.randomUUID();
    if (asked.push(nonce) > 20) asked.shift();
    await writeJson(control(root, AUTO_CLOSE_REQUEST), { version: 1, nonce, at: now(), waitMs, size: stat.size, console: snap.console, helper: snap.programs[0] ?? null });
    return 'asked_omp_to_close';
  }
  return {
    async tick() {
      try { return await note(await check()); }
      catch (error) { return note('could_not_check', String(error?.message ?? error).slice(0, 200)); }
    },
    // True once, after OMP ended because it accepted a request of this wrapper.
    async closedByUs() { const mark = await readCloseMark(root); return asked.includes(mark?.nonce); },
  };
}
