import {uninstall,uninstallDefaults,personalDeps,extraFlags,EXTRA_FLAGS,askExtrasInTerminal,savedSettings,chooseSettings,askLine,uninstallNotes,UNINSTALL_ERRORS,REVIEW,reviewText} from './uninstall.mjs';
import { registerConnection, closeConnection, closeFinishedConnections, laneOverview, savedLaneState, closedLanes, recordClosedLane, forgetClosedLane, readConnections, loadConnections, loadConnectionsTidy, CONNECTION_ERRORS, MAX_CONNECTIONS } from './connections.mjs';
import { createCredential, acquireController, handoffController, withWriter, withoutControllerSecret, controllerText, insideLane, CONTROLLER_ERRORS } from './controller.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { claimStarting, clearStarting, config, initialize, isStaleLock, markStarting, planStepText, readJson, removeStaleLock, startingPid, Store, plain, unlinkRetry, writeJson, QUEUE_LIMIT_MS } from './control.mjs';
import { hasReplySince, hasSavedUserTurn, LANE_ERRORS, laneBriefs, laneSessionRunning, lanesStatus, NOT_RUNNING_NOTE, NOT_RUNNING_WARNING, planBusy, readDiagnostic, requireModelProven, startLaneTask, switchModel, unstartedPlans, UNSTARTED_TEXT } from './lane-status.mjs';
import { ADVISOR_LOOK_MS, advisorNext, advisorStateFor, advisorStep, readAdvisorModel, readAdvisorState, readAdvisorView, readStarterRecord, writeAdvisorState } from './lane-advisor.mjs';
import { followUpText, newLane, openLaneWindow, starterArgs, defaultRun } from './lane-new.mjs';
import { appendCreditLog, CREDIT_PROFILE, lastCreditNote, planEnv, startedOnKey } from './credit.mjs';
import { advisorRows, applyFix, checkAdvisor, previewText, ROSTER_MESSAGES } from './advisor-roster.mjs';
import { validateSavedSession } from './transcript.mjs';
import { detectHost } from './host.mjs';
import { CANCEL_NOTE, CHECKOUT, defaultRootBase, defaultRootStates, diagnostic, exists, FIXED, loadSetup, locateOmp, MESSAGES, nodeSupported, OWNER_ONLY,
  PROVIDER_AUTH, requireHost, setup } from './setup.mjs';
import { applyUpdate, checkUpdate, installUpdate, MESSAGES as UPDATE_MESSAGES, noteOf, NOTES, REASONS, rollbackUpdate, runGh, startCheck, SUCCESS } from './update.mjs';
import { autoSetup, autoDefaults, discoverSessions, inside, scratchFolder, resultDetails, resultMessage, NOTHING_LEFT, AUTO_ERRORS, INSTALL_STOPPED } from './autosetup.mjs';
import { followUpgrades, startLaneWatch, readNewWatchLines, readWatchStates, WATCH_DEFAULTS, WATCH_ERRORS } from './lane-watch.mjs';
import { resumeHealth, healthText, logProblem, WAKEUPS_ON_AGAIN } from './coordinator-resume-setup.mjs';
import { appProcesses, laneChildCpu, runningClaudeDataDirs, stopLaneTree } from './live.mjs';
import { clientLines, CHATGPT_INSTRUCTIONS_CHANGED } from './client-state.mjs';
import { COMMAND_IN_TASK, isFinishedView, say } from './commands.mjs';
import { cancelTicket, proveTyping, sendCommand, statusLine, waitForTicket } from './lane-command.mjs';
import { execFile } from 'node:child_process';
import { creditCommand } from './credit-setup.mjs';
import { AUTO_CLOSE_FILE, AUTO_CLOSE_REQUEST, AUTO_CLOSE_STATE, clearCloseFiles, closeMarked, createAutoCloser, DEFAULT_CLOSE_MINUTES, MAX_CLOSE_MINUTES, MIN_CLOSE_MINUTES, readAutoClose, readCloseMark, writeAutoClose } from './lane-close.mjs';

// The usage line of `lane restore`: part of the usage text, and all that `pots lane restore --help` prints.
const RESTORE_LINE = 'pots lane restore <name>  continue a lane that a restart or crash stopped, or put a closed lane back and continue it (it keeps the limits the lane was started with; limits typed here replace them; --window opens it in a new window when this shell cannot show OMP itself, such as a hidden or remote one)';
// What bare `pots` prints, and the top of the usage text for a command that is not known.
const COMMANDS = 'Pi on the Side! commands:\n' +
  '  pots install     install or repair it; the first install connects your saved OMP sessions (--no-coordinator-wakeups turns wake-ups off, --coordinator-wakeups on again; --use-saved-settings or --skip-saved-settings says whether to use settings an uninstall kept)\n' +
  '  pots upgrade     get the newest version\n' +
  '  pots doctor      check wake-ups and OMP\'s advisor list (--fix-advisor shows the fix, --fix-advisor --yes makes it)\n' +
  '  pots status      show what is installed and connected\n' +
  '  pots lane new <name> --task <file>  start a new lane on a task in its own folder, with your writer model, advisor and lane rules (see docs/lane-starter.md; --dry-run shows what it would do; --credit-first or --no-credit-first picks whether it uses your API credit first, Windows only)\n' +
  `  ${RESTORE_LINE}\n` +
  '  pots lane close <name>    take a lane that is not running off the list to free a place (its saved session is not touched)\n' +
  '  pots lane close --finished  take every finished lane off the list at once (one lane always stays)\n' +
  `  pots lane auto-close on [minutes] | off  close a finished lane's OMP by itself after that long with nothing left to do, and take it off the list (off unless you turn it on; ${DEFAULT_CLOSE_MINUTES} minutes unless you say otherwise; pots lane auto-close shows the setting)\n` +
  '  pots lane list   show each lane on the list as running, starting, stopped recently, finished, or stopped by an error (such as a rate limit) with when to try again, what automatic recovery did, and the lanes you can bring back; tell a stopped lane to continue with pots lane retry <name>\n' +
  '  pots credit setup  guided setup so new lanes can use your API credit first and your normal login when it is empty (also: pots credit status, on, off; see docs/credit-first.md)\n' +
  '  pots lane command <name> "<command>"  send an OMP command such as "/compact" to a lane; it is saved at once and runs in order (--wait shows the result); pots lane command-status <name> [<id>], command-cancel <name> <id> and command-typing <name> on|off|prove --other-model <model> go with it\n' +
  '  pots lane send <name> "<task>"  queue one task into a lane by its name\n' +
  '  pots lane state <name> [<more names>]  show only those lanes: state, model, last plan result, last event time and the advisor (every model it used in the whole lane and whether its notes were answered, once there is a record)\n' +
  '  pots instructions  print the text to paste into ChatGPT\n' +
  '  pots --version   show the version\n' +
  '  pots uninstall   remove it; it asks whether to keep your settings (--keep-settings or --remove-settings answers that; --remove-api-key deletes a saved API key; --keep-changed-files or --remove-changed-files says what to do with files you changed; --restore-advisor-line puts back the line pots doctor --fix-advisor removed; --remove-edited removes changed program files, settings entries and a changed wake-up task after saving copies; pots uninstall --all lists every install that Windows lists and removes them only when --confirm-offline is added)';
const USAGE = COMMANDS + '\n\n' +
  'Pi on the Side! lets your AI assistant control multiple Oh My Pi (OMP) sessions through a reliable local connection.\n' +
  'It is designed to work across OMP versions; compatibility problems are bugs to fix, though not every past or future release has been tested. Choose a named project, send one approved task, check recorded progress, and cancel before OMP accepts it. Queued work may continue through a temporary assistant-connection interruption only while OMP and its provider remain available; this is not guaranteed. Receipts are observations, not proof of success; work that did not complete is never replayed automatically.\n' +
  'Uninstall: uninstall <installation-root> [--all] [--confirm-offline] [--keep-settings | --remove-settings] [--remove-api-key] [--keep-changed-files | --remove-changed-files] [--restore-advisor-line] [--remove-edited]\n' +
  'Usage: bridge.mjs setup-auto (the first run connects your saved sessions; --session <saved-file> connects only that one) [--root <private-folder>] [--name <connection>] [--session-dir <sessions-folder>] [--clients claude|chatgpt|both] [--coordinator-wakeups | --no-coordinator-wakeups] | connect <connections-folder> <name> <saved-state-folder> | setup <saved-session.jsonl> <new-state-folder> | start <state-folder> [--confirm-offline [--no-update]] | ' +
  'Resume opt-in: --resume-cli none|claude|chatgpt|both --resume-cloud none|claude|chatgpt|both --handoff-file <absolute-file> [--claude-executable <absolute-exe>] [--codex-executable <absolute-exe>] [--claude-session <id> | --claude-continue] [--resume-dry-run] [--resume-poll-ms 1000..15000]. Cloud text is manual best-effort; fresh sessions lack memory/local access and may stall on permissions. CLI resume is the reliable path.\n' +
  'controller-create <new-credential-file> | controller-acquire <state-folder> <credential-file> | controller-handoff <state-folder> <current-credential-file> <next-credential-file> | ' +
  'command <state-folder> <command-id> <slash-command> | command-status <state-folder> <command-id> | command-cancel <state-folder> <command-id> | ' +
  'model <state-folder> <model-name-as-OMP-lists-it> | lane-task <state-folder> <model-name> <prompt> | queue <state-folder> <prompt> [--model <model-name>] | status <state-folder> | cancel <state-folder> <plan-id>\n' +
  'Lane limits (optional, none by default): start <state-folder> [--confirm-offline] [--warn-cost <dollars>] [--max-cost <dollars>] [--max-time <time such as 30m or 2h>]\n' +
  'Update: update check [--prerelease] | update install <new-install-folder> [--prerelease] | ' +
  'update migrate <existing-install-folder> <state-folder> [--confirm-offline] [--prerelease] | update apply <state-folder> [--confirm-offline] [--prerelease] | update rollback <state-folder> [--confirm-offline]\n' +
  'Advanced: init <new-state-dir> | enqueue <config> <plan> | status <config> | abort <config> <plan-id> | ' +
  'launch-plan <config> <saved-session>\n' +
  'Lane watcher (reads local files only): watch-lines <connections-or-state-folder> [--peek] prints only the lane lines not shown before | watch-state <connections-or-state-folder> prints each lane\'s latest state';
export const ALLOWED = new Set([...UNINSTALL_ERRORS, ...FIXED, ...CONNECTION_ERRORS, ...CONTROLLER_ERRORS, ...LANE_ERRORS, ...AUTO_ERRORS, ...WATCH_ERRORS, ...Object.values(UPDATE_MESSAGES), USAGE]);
const EXTENSION = path.join(CHECKOUT, 'extension', 'bridge.ts');
// Extra OMP extensions the owner chose (for example a memory hook). They are listed in one small file in OMP's own
// agent folder, not in Setup's folder, so uninstall never meets a file it did not record. Nothing here can stop a
// lane from starting: a file that is missing, unreadable or listed wrongly is skipped with a plain note.
const EXTRA_LIST = 'omp-session-bridge-extensions.json';
const EXTRA_MAX = 8;
export async function extraExtensions(deps) {
  const listFile = path.join(deps.env?.PI_CODING_AGENT_DIR || path.join(deps.home, '.omp/agent'), EXTRA_LIST), files = [], notes = [];
  let list;
  try { list = await readJson(listFile); }
  catch (error) {
    if (error?.code !== 'ENOENT') notes.push(`The list of extra OMP extensions (${listFile}) could not be read, so this lane starts without them. Next: fix that file or delete it.`);
    return { files, notes };
  }
  if (!Array.isArray(list?.extensions)) {
    notes.push(`The list of extra OMP extensions (${listFile}) must look like {"extensions": ["full path of the extension file"]}, so this lane starts without them. Next: fix that file or delete it.`);
    return { files, notes };
  }
  const seen = new Set([EXTENSION.toLowerCase()]);
  for (const entry of list.extensions) {
    if (files.length >= EXTRA_MAX) { notes.push(`Only the first ${EXTRA_MAX} extra extensions are used.`); break; }
    if (typeof entry !== 'string' || !path.isAbsolute(entry)) { notes.push(`An entry in ${listFile} is not the full path of a file, so it was left out. Next: use the full path.`); continue; }
    const file = path.resolve(entry);
    if (seen.has(file.toLowerCase())) continue;
    seen.add(file.toLowerCase());
    if (!await fs.stat(file).then(stat => stat.isFile(), () => false)) { notes.push(`The extra extension ${file} was not found, so it was left out. Next: fix its path in ${listFile}, or remove it from the list.`); continue; }
    files.push(file);
  }
  return { files, notes };
}
const NOT_INSTALLED = 'This command works from the installed copy. Install Pi on the Side first (the quickstart has the one line), then use the pots command.';
const BOTH_WAKEUP_FLAGS = 'Use either --coordinator-wakeups or --no-coordinator-wakeups, not both. Nothing was changed.';
const OFF_WITH_RESUME = 'Use --no-coordinator-wakeups without the resume options (--resume-cli, --resume-cloud, --handoff-file and the others), or leave it out. Nothing was changed.';
const CANCEL_RECORDED_NOTE = 'cancel recorded; the task will not run and is marked cancelled when the lane is next running';
const NO_SUCH_TASK = 'There is no queued task with that id. Next: run pots status <state-folder> to see the ids of the queued tasks, then try again.';
// The two ways the queue itself refuses a task, in plain words (the task was not stored, so nothing was started).
export const QUEUE_REFUSED = { 'queue capacity reached': 'The queue for this project is full, so the task was not queued. Next: wait for queued tasks to finish or cancel some with pots cancel, then try again.',
  'invalid step': 'The task text was not accepted, so the task was not queued. Next: use 1 to 6000 characters and no control characters other than tabs and new lines, then try again.' };
const ALREADY_CANCELLED = 'Cancelling this task was already recorded earlier, so nothing more was needed. ' + CANCEL_NOTE;
// One fresh ID, one prompt, no continuation.
// Every write: any assistant or window may send; a process inside an OMP lane is refused (see withWriter).
const writeOf = deps => deps.env ?? process.env;
const write = (store, deps, operation) => withWriter(store, operation, { env: writeOf(deps) });
const queuePrompt = (store, prompt, deps, expiresInMs = QUEUE_LIMIT_MS) => write(store, deps, () => store.enqueue({ version: 1, id: crypto.randomUUID(), sessionId: store.config.sessionId,
  expiresAt: deps.now() + expiresInMs, steps: [{ prompt, continueAfterEnd: false }] })).catch(e => { throw e?.constructor === Error && Object.hasOwn(QUEUE_REFUSED, e.message) ? new Error(QUEUE_REFUSED[e.message]) : e; });
// A lane that cannot be continued, and the limits that were not understood, in plain words.
const LANE_STILL_RUNNING = 'This lane is still running in an OMP window, so nothing was changed. Next: if the assistant says the lane is stopped, run /bridge status in that window; if the bridge is not running there, fix what it says and run /bridge enable. Otherwise let it finish or close that window, then run this command again.';
const LANE_NOT_PROVEN = 'OMP could not say whether this lane is still running, or this OMP is too old to continue a stopped lane, so nothing was started. Next: update OMP, or start a new lane for the project.';
const LANE_NO_SESSION = 'This lane\'s saved OMP session could not be found or read, so it cannot be continued. Next: start a new lane for the project.';
const BAD_LIMITS = 'The limits were not understood, so nothing was started. Use --warn-cost <dollars>, --max-cost <dollars> and --max-time <time such as 30m or 2h>, each at most once.';
const LANE_STARTING = 'This lane is being opened right now, so nothing was changed. Next: wait a minute, then run pots lane list to see it.';
const STARTING_NOTE = 'This lane is being opened now; the task is saved and the lane picks it up once OMP is ready.';
const PLAIN = new Set([NOT_INSTALLED, BOTH_WAKEUP_FLAGS, OFF_WITH_RESUME, NO_SUCH_TASK, LANE_STILL_RUNNING, LANE_NOT_PROVEN, LANE_NO_SESSION, LANE_STARTING, BAD_LIMITS, COMMAND_IN_TASK, ...Object.values(QUEUE_REFUSED)]);
// Optional limits go to OMP as they are; none is set unless the person asks.
const LIMIT_FLAGS = { '--warn-cost': /^\d+(\.\d+)?$/, '--max-cost': /^\d+(\.\d+)?$/, '--max-time': /^\d+[smh]?$/ };
function laneLimits(flags) {
  const given = [];
  for (let i = 0; i < flags.length; i += 2) {
    if (!Object.hasOwn(LIMIT_FLAGS, flags[i]) || given.includes(flags[i]) || !LIMIT_FLAGS[flags[i]].test(flags[i + 1] ?? '')) throw new Error(BAD_LIMITS);
    given.push(flags[i]);
  }
  return flags;
}
// The limits a lane was started with are kept, so that a restore (by hand or by the lane's watcher) has the same ones. A lane started before they were kept has none on record.
const LIMITS_FILE = 'lane-limits.json';
const limitsFile = settings => path.join(settings.root, 'control', LIMITS_FILE);
const LIMITS_NOT_SAVED = 'The limits of this lane could not be saved, so a later pots lane restore needs them typed again.';
async function savedLimits(settings) {
  let value;
  try { value = await readJson(limitsFile(settings)); } catch (e) { if (e.code === 'ENOENT') return []; throw new Error(BAD_LIMITS); }
  if (value?.version !== 1 || !Array.isArray(value.limits) || !value.limits.every(item => typeof item === 'string')) throw new Error(BAD_LIMITS);
  return laneLimits(value.limits);
}
// Asks OMP which of these sessions a running OMP owns (it takes no ownership).
const askLease = (executable, sessionId) => new Promise((resolve, reject) => execFile(executable, ['session', 'lease', '--json', '--', sessionId], { windowsHide: true, timeout: 20000, maxBuffer: 1 << 16, env: withoutControllerSecret(process.env) },
  (error, stdout) => { try { const value = JSON.parse(stdout); if (error || !Array.isArray(value.held) || !Array.isArray(value.unknown)) throw error ?? new Error('lease'); resolve(value); } catch (e) { reject(e); } }));

// The exact text the terminal shows for a failure of `pots install`. A bare internal sentence means nothing to a person:
// say what it means first and keep the technical text under Details.
export function shownText(error) {
  const text = diagnostic(error, new Set([...ALLOWED, ...PLAIN]));
  const left = Array.isArray(error?.left) ? error.left.filter(row => typeof row === 'string') : [];
  if (text === MESSAGES.incomplete) return `Setup found a folder of an earlier install that it could not read completely, so it stopped and changed nothing. Nothing is lost. Run pots install again; if this message comes back, send the Details to support.\nDetails: ${text}`;
  if (text === MESSAGES.noOmp) return `pots install could not find OMP on this PC. Next: install OMP (the releases are at https://github.com/can1357/oh-my-pi/releases) so that omp.exe is in a folder on your PATH, then run pots install again.\nDetails: ${text}`;
  const shown = text === REVIEW ? reviewText('pots install') : text;
  return left.length ? `${shown}\nSetup could not undo all of its changes: ${left.join(' ')} Close all OMP windows and try again. If this message comes back, tell support.` : shown;
}

// `pots` is bridge.mjs run from the fixed launcher, so the install folder is two levels above it.
const installRoot = deps => { if (!deps.managed) throw new Error(NOT_INSTALLED); return path.dirname(path.dirname(path.resolve(deps.managed))); };
const packageVersion = async () => (await readJson(path.join(CHECKOUT, 'package.json'))).version;
// What `pots upgrade` says when it could not upgrade: the plain note, then the one thing the person can do (or that there is none).
const UPGRADE_NEXT = { 'gh-missing': 'Next: install the GitHub CLI (gh), then run pots upgrade again.', 'auth-missing': 'Next: run gh auth login, then run pots upgrade again.',
  'no-access': 'Next: log in to GitHub with an account that can read the releases (gh auth login), then run pots upgrade again.',
  unavailable: 'Next: check your internet connection, then run pots upgrade again.', 'download-failed': 'Next: check your internet connection, then run pots upgrade again.' };
// The same recovery steps for a pointer that could not be put back and for the lock an earlier upgrade kept because of it.
const recoverPointer = managed => `Next: in ${managed}, check that current.json names a folder that exists inside versions (fix the name if it does not), then delete only the file activate.lock there and run pots upgrade again. The steps are in docs/update.md under Rollback and recovery.`;
const deferredNext = (reason, managed) => reason === REASONS.changed ? 'Next: run pots upgrade again.' : reason === REASONS.kept ? recoverPointer(managed) : 'Next: wait until the other upgrade has finished, then run pots upgrade again.';
async function upgrade(flags, deps) {
  const root = installRoot(deps), open = await (deps.openSessions?.() ?? 0).catch(() => 1);
  // The pasted ChatGPT text is not readable by Pi on the Side, so a changed text is told once, from the file's own before and after.
  const instructionsFile = path.join(root, 'coordinator-instructions', 'chatgpt-custom-instructions.txt'), instructionsBefore = await fs.readFile(instructionsFile, 'utf8').catch(() => null);
  // The same rule as managed Start and the updater: the newest published release, prereleases included.
  const result = await applyUpdate(undefined, { gh: deps.gh, managed: deps.managed, prerelease: true, confirm: true, io: deps.io, now: deps.now, probe: deps.startCheck ?? startCheck });
  let sentence, finished = true;
  if (result.status === 'activated') sentence = `Upgraded to ${result.current}.${open > 0 ? ' A session is open, so the new version starts with the next session.' : ''}${result.lockLeft ? ` The upgrade worked, but Windows would not let go of the file activate.lock in ${deps.managed}. It is harmless; delete it if a later upgrade says another update is running.` : ''}`;
  else if (result.status === 'up-to-date') sentence = `Pi on the Side ${result.current} is already the newest version.`;
  else if (result.status === 'activation-failed-unrestored') sentence = `The upgrade failed, and Pi on the Side could not put the old version back, so it is not sure which version is active. ${result.unmarked ? 'It left a lock file but could not mark it, so a later upgrade may start without stopping for it;' : 'It left a lock file so no other upgrade can start until you have checked;'} OMP still starts whichever version current.json names. ${recoverPointer(deps.managed)}`;
  else { sentence = `Nothing was changed. ${noteOf(result) ?? NOTES.failed} ${(result.status === 'deferred' ? deferredNext(result.reason, deps.managed) : UPGRADE_NEXT[result.status]) ?? 'Nothing else to do: the version you have keeps working.'}`; finished = false; }
  // The new version (or the one already there) finishes its own setup, so nothing is left to do by hand.
  if (['activated', 'up-to-date'].includes(result.status) && deps.reinstall) {
    const again = await deps.reinstall(deps.managed);
    if (again.ok) sentence += again.text ? `\n${again.text}` : ` ${NOTHING_LEFT}`;
    else { sentence += ` Finishing the setup failed, so some parts may be out of date. Next: run pots install.${again.text ? ' ' + again.text : ''}`; finished = false; }
  } else if (SUCCESS.has(result.status)) sentence += ` ${NOTHING_LEFT}`;
  deps.stdout(sentence);
  if (['activated', 'up-to-date'].includes(result.status)) {
    const lines = (await appLines(deps, root)).map(row => row.text), instructionsAfter = await fs.readFile(instructionsFile, 'utf8').catch(() => null);
    if (instructionsBefore !== null && instructionsAfter !== null && instructionsBefore !== instructionsAfter) lines.push(CHATGPT_INSTRUCTIONS_CHANGED);
    if (lines.length) deps.stdout(lines.join('\n'));
  }
  if (flags.includes('--details')) deps.stdout(`\nWhat happened\n  Status: ${result.status}\n  Before: ${result.previous ?? result.current}\n  Latest published: ${result.latest ?? 'unknown'}\n  Install folder: ${root}`);
  return SUCCESS.has(result.status) && finished ? 0 : 1;
}
const readRecord = root => readJson(path.join(root, 'uninstall-record.json'), 1048576).catch(() => ({}));
// One line per assistant app that is set up, in plain words: up to date, needs a restart, old copy, or not connected (see client-state.mjs).
async function appLines(deps, root, record) {
  const pointer = await readJson(path.join(deps.managed, 'current.json')).catch(() => ({}));
  return clientLines({ deps, root, version: pointer.current ?? 'unknown', record: record ?? await readRecord(root) });
}
async function status(flags, deps) {
  const root = installRoot(deps), pointer = await readJson(path.join(deps.managed, 'current.json')), registry = path.join(root, 'connections');
  const listed = (await exists(path.join(registry, 'connections.json'))) ? (await readConnections(registry)).connections : [];
  const { rows: loadedRows, unavailable, dropped } = await loadConnectionsTidy(registry, { connections: listed }, deps.now);
  const saved = listed.filter(row => !dropped.includes(row.name)), connected = saved.filter(row => !unavailable.some(bad => bad.name === row.name));
  const agent = deps.env.PI_CODING_AGENT_DIR || path.join(deps.home, '.omp/agent');
  // Every saved session in the default folders that install would connect (a project folder inside the install folder is never connected), plus every connection (a session saved elsewhere, e.g. with --session-dir, is still counted).
  const found = new Set([...(await discoverSessions([path.join(agent, 'sessions'), path.join(agent, 'custom-session-files')]).catch(() => [])).filter(row => !inside(root, row.cwd) && !scratchFolder(row.cwd, deps.env)).map(row => row.sessionId), ...connected.map(row => row.binding.sessionId)]).size;
  const record = await readRecord(root);
  const NAMES = { 'claude-desktop': 'Claude Desktop', codex: 'Codex', 'claude-skill': 'Claude skill' };
  const assistants = [...new Set([...(record.claudeCode ? ['Claude Code'] : []), ...(record.assistants ?? []).filter(row => NAMES[row.kind]).map(row => NAMES[row.kind])])];
  const open = await (deps.openSessions?.() ?? 0).catch(() => 0);
  // Sessions that are not on the list are no fault: an install over an existing list adds none, so there is no next step for them.
  const capped = connected.length >= MAX_CONNECTIONS && found > connected.length;
  const lost = unavailable.filter(row => !row.kept), folderRows = unavailable.filter(row => row.kept);
  const gone = (dropped.length ? ` Removed ${dropped.length === 1 ? 'one connection' : `${dropped.length} connections`} whose saved OMP session was deleted (${dropped.join(', ')}); nothing else was touched.` : '') + (lost.length ? ` ${lost.length === 1 ? 'One more connection' : `${lost.length} more connections`} cannot be used any more because the saved OMP session was deleted or changed (${lost.map(row => row.name).join(', ')}).` : '') + folderRows.map(row => ` ${row.name}: ${row.problem}`).join('');
  const health = deps.tasks ? await resumeHealth({ root, tasks: deps.tasks, env: deps.env }).catch(() => [{ ok: false, text: 'It could not be checked.' }]) : [], wake = health.filter(row => !row.ok), wakeOff = health.some(row => row.key === 'off'), wakeOld = health.find(row => row.key === 'off-old' || row.key === 'cloud-only');
  const unstarted = await unstartedPlans(loadedRows, deps.now()), unstartedText = unstarted.length ? ` ${UNSTARTED_TEXT} (${unstarted.map(row => row.id).join(', ')})` : '';
  const stopped = (await lanesStatus(loadedRows).catch(() => ({ lanes: [] }))).lanes.filter(row => row.stopped);
  const lines = await appLines(deps, root, record);
  // A closed Claude app is only a note for the next time it is opened, so it does not stop the "nothing else to do" endings; a restart note or a problem does.
  const next = stopped.length ? stopped.map(row => `${row.connection}: ${row.next}`).join(' ') : lost.length ? 'Next: run pots install to remove the connections that cannot be used.' : folderRows.length ? 'Next: fix the folder or link named above, then run pots status again.' : lines.some(row => row.action) ? '' : capped ? `Nothing else to do for the ${MAX_CONNECTIONS} that are connected.` : NOTHING_LEFT;
  deps.stdout(`Pi on the Side ${pointer.current} is installed in ${root}. ${connected.length} of ${found} saved OMP sessions are connected${capped ? ` (${MAX_CONNECTIONS} is the most it connects at once, so the rest are left out)` : ''}.${gone}${unstartedText} Assistants set up: ${assistants.length ? assistants.join(', ') : 'none'}.${deps.tasks ? (wake.length ? ` Wake-ups: NOT WORKING. ${wake[0].text} Run pots doctor for the whole list.` : wakeOld ? ` ${wakeOld.text}` : wakeOff ? ` Wake-ups: off by your choice.${health.some(row => row.text.endsWith(WAKEUPS_ON_AGAIN)) ? ' ' + WAKEUPS_ON_AGAIN : ''}` : ' Wake-ups: working.') : ''}${next ? ' ' + next : ''}`);
  if (lines.length) deps.stdout(lines.map(row => row.text).join('\n'));
  if (flags.includes('--details')) {
    deps.stdout(['', 'Version', `  Now: ${pointer.current}`, `  Before: ${pointer.previous ?? 'none kept'}`, '', 'Where', `  Install folder: ${root}`, `  Program folder: ${path.join(deps.managed, 'versions', pointer.current)}`,
      `  Assistant folder: ${registry}`, '', `Connected sessions (${open} OMP window(s) open now)`, ...connected.map(row => `  ${row.name}: ${row.binding.cwd}`)].join('\n'));
  }
  return 0;
}

// `pots install`: the one code path behind the one-line installer and a repeat run.
async function install(flags, deps) {
  if (flags.includes('--use-saved-settings') && flags.includes('--skip-saved-settings')) throw new Error(USAGE);
  // Run from an installed copy, it repeats the install of THAT folder (a custom --root included), never a second one in the default folder.
  if (flags.includes('--coordinator-wakeups') && flags.includes('--no-coordinator-wakeups')) throw new Error(BOTH_WAKEUP_FLAGS);
  const options = { ...(deps.managed ? { root: installRoot(deps) } : {}), ...(flags.includes('--no-coordinator-wakeups') ? { coordinatorWakeups: false } : {}), ...(flags.includes('--coordinator-wakeups') ? { coordinatorWakeups: true } : {}) };
  // Settings an earlier uninstall kept: only a first install uses them, and it asks once; over an existing install they could put older choices over current ones.
  // POTS_SAVED_SETTINGS answers for the one-line install, which takes no options.
  let unused = '';
  if (deps.platform === 'win32') {
    const rows = deps.managed ? [] : await defaultRootStates(defaultRootBase(deps)), root = deps.managed ? installRoot(deps) : (rows.find(row => row.state === 'ours') ?? rows.find(row => row.state === 'free') ?? rows[0]).root;
    const saved = (await savedSettings(path.dirname(root)))[0];
    let use = flags.includes('--use-saved-settings') ? 'use' : flags.includes('--skip-saved-settings') ? 'skip' : deps.env.POTS_SAVED_SETTINGS;
    const usable = saved && !await exists(path.join(root, 'uninstall-record.json'));
    if (usable && !['use', 'skip'].includes(use)) {
      if (!deps.interactive()) { deps.stdout(`Settings saved by an earlier uninstall are in ${saved.folder}, so nothing was changed: ask the person, then run the same install again with --use-saved-settings or --skip-saved-settings (for the one-line install, first type $env:POTS_SAVED_SETTINGS='use' or 'skip').`); return 1; }
      use = /^n/.test(await deps.ask(`Settings saved by an earlier uninstall are in ${saved.folder}. Use them for this install? [Y/n]`)) ? 'skip' : 'use';
    }
    if (usable && use === 'use') options.saved = saved;
    else if (use === 'use') unused = ` ${flags.includes('--use-saved-settings') ? '--use-saved-settings' : "POTS_SAVED_SETTINGS='use'"} was ignored because ${saved ? `Pi on the Side is already installed here; your saved settings are still in ${saved.folder}` : 'there are no saved settings to use'}.`;
    else if (saved && use === 'skip') unused = ` Your saved settings were not used; they are still in ${saved.folder}.`;
  }
  const result = await autoSetup(options, deps), message = resultMessage(result) + unused, details = resultDetails(result);
  deps.stdout(message);
  if (flags.includes('--details')) deps.stdout('\n' + details);
  // The install itself is done, but a failed wake-up self-test means the wake-up path is not proven: the exit code says so (the reason is in the message above).
  return result.selfTest && !result.selfTest.pass ? 1 : 0;
}
// `pots instructions`: the text to paste into ChatGPT. The guidance goes to stderr and the text alone to stdout,
// so `pots instructions | clip` copies just the text.
async function instructions(deps) {
  const file = path.join(installRoot(deps), 'coordinator-instructions', 'chatgpt-custom-instructions.txt');
  const text = await fs.readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (text === null) { deps.stderr('There are no ChatGPT instructions to paste because ChatGPT is not set up. Next: install the ChatGPT desktop app, then run pots install.'); return 1; }
  deps.stderr(`Paste the text below once into ChatGPT Settings > Personalization > Custom instructions. It is also saved in ${file}. To copy it, run: pots instructions | clip`);
  deps.stdout(text.trimEnd());
  return 0;
}
// OMP's advisor list (docs/lane-advisor.md): what the check and the fix need. The check never changes the exit code of pots doctor.
const rosterDeps = async deps => ({ env: deps.env ?? process.env, home: deps.home, run: deps.ompRun, executable: await Promise.resolve().then(() => deps.locate()).catch(() => null), now: deps.now });
async function advisorRowsSafe(deps, root) {
  try { return advisorRows(await checkAdvisor(await rosterDeps(deps))); }
  catch (error) { await logProblem(root, 'The advisor list check failed: ' + (error?.message ?? error), deps.now); return []; }
}
// `pots doctor --fix-advisor` (also with --dry-run) shows the change and writes nothing; with --yes it makes it. Exit 1 when the file cannot be checked or changed safely.
async function fixAdvisor(deps, apply) {
  if (apply && insideLane(writeOf(deps))) { deps.stderr(ROSTER_MESSAGES.INSIDE_LANE); return 1; }
  const found = await checkAdvisor(await rosterDeps(deps));
  if (!apply) { deps.stdout(previewText(found)); return found.state === 'none' || found.state === 'no-pin' || found.fixable ? 0 : 1; }
  const done = await applyFix(await rosterDeps(deps), found);
  deps.stdout(done.text);
  return done.code;
}
// `pots doctor`: every part of the wake-up path in plain words, then the throwaway-lane self-test. Exit 1 when anything is not working.
async function doctor(deps) {
  const root = installRoot(deps), rows = await resumeHealth({ root, tasks: deps.tasks, env: deps.env });
  // The assistant apps are listed with the wake-up rows. An old copy or a missing connection is a problem; a restart note is not (it never changes the exit code).
  const lines = await appLines(deps, root);
  const advisor = await advisorRowsSafe(deps, root);
  deps.stdout(healthText([...rows, ...lines.map(row => ({ ok: !row.action, text: row.text + (row.why ? ` Why: ${row.why}.` : '') })), ...advisor]).join('\n'));
  const problem = lines.some(row => row.problem);
  if (rows.some(row => row.key === 'off' || row.key === 'off-old' || row.key === 'cloud-only')) return rows.every(row => row.ok) && !problem ? 0 : 1; // switched off on purpose: nothing to test
  const result = await deps.selfTest({ installRoot: root, laneWatch: { pollSeconds: WATCH_DEFAULTS.pollMs / 1000, idleSeconds: WATCH_DEFAULTS.idleMs / 1000 } });
  deps.stdout(result.text);
  if (!result.pass) await logProblem(root, result.text, deps.now);
  return result.pass && !problem ? 0 : 1;
}
// One plain sentence and one next step for every reason uninstall can stop. The raw reason only appears with --details. Files that stop it are named by the result's own note.
const WHY = {
  'host-registration-changed': 'A Pi on the Side entry in one of your assistant settings files was changed after Setup made it, so it was left alone and nothing was removed. Next: delete the "omp-session-bridge" entry from that file yourself (keep the rest of the file), then run pots uninstall again.',
  'unresolved-external-copies': 'Another copy of Pi on the Side was found outside the install folder. Next: remove that copy the way you installed it, then run pots uninstall again.',
  'unverified-recovery-containers': 'The recovery folder next to the install holds something Pi on the Side did not make. Next: look at it (pots uninstall --details names it), keep what you need, then run pots uninstall again.',
  'registry-remains': 'Windows still lists Pi on the Side under Installed apps. Next: run pots uninstall again; if it comes back, remove the entry in Settings > Apps.',
  'registry-removal-failed': 'Windows would not remove the Pi on the Side entry under Installed apps. Next: run pots uninstall again.',
  'locked-or-removal-failed': 'Some files could not be removed because something is using them: your assistant apps (Claude, Codex, ChatGPT) or OMP still have Pi on the Side running. Nothing was removed and the pots command still works. Next: quit your assistant apps and OMP completely, then run pots uninstall again.',
  'removal-failed': 'Pi on the Side could not be removed, so it was left as it was and the pots command still works. Next: run pots uninstall again; if it comes back, send the Details to support.',
  'permissions-review': 'A file or folder in the install folder is not private to you, or it is a link, and Pi on the Side does not follow links. Nothing in the install folder was removed. Next: if you made a link inside the install folder, delete the link itself (not the folder it points to), then run pots uninstall again. If you did not, send the Details to support.',
  'recovery-kept': 'The install folder was moved to a private recovery folder, but Pi on the Side could not check it there, so it stopped and kept the files. Next: do not delete the recovery folder; send the Details to support.',
  'installation-changed': 'The install folder changed while uninstall was checking it, so nothing was removed. Next: close OMP and your assistants, then run pots uninstall again.',
  'foreign-registry-entry': 'The Installed apps entry for Pi on the Side belongs to another folder, so nothing was removed. Next: remove it in Settings > Apps if you no longer want it.',
  'recovery-container-remains': 'The recovery folder could not be cleaned up. Next: close OMP and your assistants, then run pots uninstall again.',
  'recovery-parent-remains': 'The recovery folder could not be cleaned up. Next: close OMP and your assistants, then run pots uninstall again.',
};
async function removeAll(deps, flags = []) {
  // Besides this install, plain `pots uninstall` cleans up an Installed-apps entry whose folder is gone (only one Setup wrote). `--all` takes every listed install (or only this one when Windows lists none), so it only shows the list until `--confirm-offline` is added.
  const all = flags.includes('--all'), root = installRoot(deps), confirmOffline = !all || flags.includes('--confirm-offline');
  let choice = flags.includes('--keep-settings') ? 'keep' : flags.includes('--remove-settings') ? 'remove' : undefined;
  let extras = extraFlags(flags);
  if (confirmOffline && !choice) {
    const asked = await askSettings(root, all, deps);
    if (!asked.choice) { deps.stdout(asked.say); return asked.code; }
    choice = asked.choice;
    const listed = all ? await deps.uninstallDeps.registry.list().catch(() => []) : [];
    extras = await askExtrasInTerminal([...new Set([root, ...listed.filter(Boolean)])], extras, deps.uninstallDeps, deps.ask);
  }
  // The list is made as if every question were answered yes: what the person has not allowed stops the real removal, which says how to allow it.
  const result = await uninstall(root, { orphans: true, all, confirmOffline, ...(confirmOffline ? { settings: choice, ...extras } : { leftovers: 'keep', edited: 'remove' }) }, deps.uninstallDeps);
  const parts = result.installations ?? [];
  if (result.status === 'preview') {
    const lines = parts.filter(part => part.status === 'ready' || part.orphan).map(part => `${part.root} (${part.status === 'ready' ? 'the whole install' : 'the folder is already gone, so only its Installed apps entry is removed'})`);
    const again = ['pots uninstall --all --confirm-offline', ...flags.filter(flag => !['--all', '--confirm-offline', '--details'].includes(flag))].join(' ');
    deps.stdout(`Nothing was removed. pots uninstall --all would remove ${lines.length === 1 ? 'this install' : 'these installs'}: ${lines.join('; ')}. Next: to go ahead, run ${again}${choice ? '' : ', which asks whether to keep your settings'}.`);
    return 0;
  }
  if (['uninstalled', 'already-absent'].includes(result.status)) {
    // The files the person changed are in each installation's own result.
    const commandGone = parts.some(part => part.commandRemoved), cameBack = parts.filter(part => part.cameBack).map(part => ` The folder ${part.root} came back while this ran, so it was left alone.`).join('');
    deps.stdout(`Pi on the Side was removed${commandGone ? ', including the pots command' : ''}. Your projects and OMP sessions were not touched.${parts.some(part => part.linkRemoved) ? ' A link named disabled in the wake-up folder was removed (only the link, not what it pointed to).' : ''}${cameBack}\n${uninstallNotes(result, choice)}`);
    return 0;
  }
  // An earlier install may already be gone (and the pots command with it) when a later one fails: say what was removed and where its files went.
  const done = parts.filter(part => part.status === 'uninstalled' || part.leftovers), shimGone = done.some(part => part.commandRemoved);
  // A left-over folder is the lesser news when another install could not be removed at all.
  const failed = parts.filter(row => !['uninstalled', 'ready', 'already-absent'].includes(row.status)), why = failed.find(row => !row.leftovers) ?? failed[0] ?? result;
  const reason = why.reason ?? why.status, items = [...(why.items ?? []), ...(why.pids ?? []).map(pid => `process ${pid}`)];
  const lead = why.leftovers ? 'Pi on the Side was removed, except for one thing.' : done.length ? `Pi on the Side was only partly removed. Removed: ${done.map(part => part.root + (part.savedTo ? ` (its settings are saved in ${part.savedTo})` : '')).join('; ')}.${why.root ? ` Not removed: ${why.root}.` : ''}${shimGone ? ' The pots command went with the removed install.' : ''}` : 'Pi on the Side was not removed.';
  const next = [why.note ?? WHY[reason] ?? 'Close OMP and your assistants, then run pots uninstall again.', ...failed.filter(row => row !== why && row.note).map(row => row.note)].join(' ');
  deps.stdout(`${lead} ${shimGone ? next.replaceAll('run pots uninstall again', 'uninstall again from Settings > Apps > Installed apps (Pi on the Side!)') : next}${typeof why.recovery === 'string' ? ` The files are in ${why.recovery}.` : ''}${result.extras ? `\n${uninstallNotes(result, choice)}` : ''}${flags.includes('--details') ? `\nDetails: ${reason}${items.length ? ` (${items.join(', ')})` : ''}${typeof why.detail === 'string' ? `; ${why.detail}` : ''}` : ''}`);
  return 1;
}
// The keep-or-remove question speaks of one install. With `--all`, and for the leftover entry of an install whose folder is
// gone, Remove also deletes what belongs to those others, so they and their saved settings are named too.
async function askSettings(root, all, deps) {
  const others = [];
  for (const other of await deps.uninstallDeps.registry.list().catch(() => []))
    if (other && path.isAbsolute(other) && path.relative(other, root) !== '' && (all || !await exists(other))) others.push(other);
  const folders = [];
  for (const parent of new Set(others.map(other => path.dirname(other))))
    for (const saved of await savedSettings(parent)) if (typeof saved.root === 'string' && others.some(other => path.relative(other, saved.root) === '')) folders.push(saved.folder);
  const also = said => {
    const unnamed = folders.filter(folder => !said.includes(folder));
    const theirs = unnamed.length ? `what earlier uninstalls saved for ${all ? 'them' : 'removed installs'} (${unnamed.join(', ')})` : '';
    if (all && others.length) return ` With --all, the installs in ${others.join(', ')} are removed too, with either answer. Remove also deletes their settings and handoff notes${theirs ? `, and ${theirs}` : ''}.`;
    return theirs ? ` Remove also deletes ${theirs}.` : '';
  };
  const asked = await chooseSettings(root, { ...deps, ask: question => deps.ask(question.replace(' Type keep or remove', () => `${also(question)} Type keep or remove`)) });
  return asked.code ? { ...asked, say: asked.say + also(asked.say) } : asked;
}
const usage = () => { throw new Error(USAGE); };
const UPDATE_FLAGS = { check: [0, ['--prerelease']], install: [1, ['--prerelease']], apply: [1, ['--confirm-offline', '--prerelease']],
  rollback: [1, ['--confirm-offline']], migrate: [2, ['--confirm-offline', '--prerelease']] };
// Fixed text only (never paths or settings values).
const WATCH_NOTES = { running: 'Lane watcher on: idle, busy, result-file and process-gone changes are logged locally. Zero network, zero model calls.',
  off: 'Lane watcher off.', disabled: 'Lane watcher is turned off in lane-watch.json.',
  invalid: 'Lane watcher off: lane-watch.json is invalid. OMP starts without it.', failed: 'Lane watcher could not start. OMP starts without it.',
  recover: 'Automatic recovery on: a lane stopped by a rate limit or another model error is asked to continue once the wait is over, and a lane that stops answering is closed, restored and asked to continue (at most 3 times per stall, 10 minutes apart).',
};
// A connections folder (several lanes) or one saved-state folder (one lane).
async function watchRows(target, deps) {
  const folder = path.resolve(target);
  if (await exists(path.join(folder, 'connections.json'))) return (await loadConnections(await readConnections(folder), deps.now)).rows;
  return [{ name: 'default', loaded: await loadSetup(folder, deps.now) }];
}

// OMP owns the terminal while it runs. Ctrl+C/Ctrl+Break reach every process
// on the console; this wrapper ignores them so it never exits and orphans OMP.
// OMP's own handling of those keys is unchanged.
function launchForeground({ executable, args, cwd, env, onSpawn }) {
  return new Promise((resolve, reject) => {
    const ignore = () => {};
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGBREAK'] : ['SIGINT', 'SIGQUIT'];
    for (const signal of signals) process.on(signal, ignore);
    const done = () => { for (const signal of signals) process.off(signal, ignore); };
    let child;
    try {
      child = spawn(executable, args, { cwd, env, stdio: 'inherit', shell: false });
      const current = () => child.exitCode === null && child.signalCode === null;
      onSpawn?.(child.pid, () => current() && stopLaneTree(child.pid, current));
    }
    catch (error) { done(); reject(error); return; }
    child.once('error', error => { done(); reject(error); });
    child.once('exit', code => { done(); resolve(code ?? 1); });
  });
}

const DEFAULTS = {
  ...autoDefaults,
  stdout: text => process.stdout.write(text + '\n'),
  stderr: text => process.stderr.write(text + '\n'),
  locate: () => locateOmp(process.env),
  ompRun: defaultRun,
  detect: executable => detectHost(executable),
  launch: launchForeground,
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask: askLine,
  watch: startLaneWatch,
  lease: askLease,
  now: Date.now,
  // The assistant apps running now (read-only), and the folders a running Claude app keeps its data in.
  appProcesses: () => appProcesses(),
  claudeDataDirs: () => runningClaudeDataDirs(process.env),
  nodeVersion: process.versions.node,
  gh: (args, limits) => runGh(args, limits),
  io: fs,
  // Set only by a managed install's launcher (never by argv or environment).
  managed: undefined,
  // After an upgrade the new version finishes its own setup (scheduled task, assistant connections, self-test): the same install command, on the new code.
  // The new version's progress lines are passed on as they come, so a long upgrade does not look frozen.
  reinstall: managed => new Promise(resolve => {
    const shown = process.stderr.isTTY;
    const child = execFile(process.execPath, [path.join(managed, 'bridge.mjs'), 'install'], { windowsHide: true, timeout: 3600000, maxBuffer: 1 << 20, env: Object.assign({}, process.env, shown ? { POTS_PROGRESS: '1' } : {}) },
      (error, stdout, stderr) => resolve({ ok: !error, text: String(stdout).trim() || (shown ? '' : String(stderr).trim()) }));
    if (shown) child.stderr.pipe(process.stderr, { end: false });
  }),
  modelWaitMs: 60000,
  modelTries: 6,
  modelRetryMs: 1000,
  modelPollMs: 250,
  // How long the typing check waits for each step, and how often it looks (the defaults are in lane-command.mjs).
  proofTiming: {},
  recoverPollMs: 2000,
  closePollMs: 30000,
  restartWaitMs: 60000,
  continueWaitMs: 60000,
};

// A setup folder (directory) gets full revalidation; a file is the advanced
// hand-written 3-key config, unchanged from earlier releases.
async function storeFor(target, now) {
  const file = path.resolve(target);
  let directory = false;
  try { directory = (await fs.lstat(file)).isDirectory(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (directory) return (await loadSetup(file, now)).store;
  const store = new Store(config(await readJson(file)), now);
  await store.ready();
  return store;
}

// Target and lock checks; refuses any lock from a running or crashed
// supervisor and never steals or recovers it.
async function checkTarget(root, now) {
  const current = await loadSetup(root, now);
  await plain(current.settings.cwd, true);
  if (await exists(current.lockFile)) throw new Error(MESSAGES.locked);
  return current;
}

// `restore` continues a stopped lane with OMP's --restore. It first proves nothing owns the session any more: OMP's own lease check, then a supervisor lock that is this lane's own and whose process is gone.
async function freeForRestore(root, deps, readOnly = false) {
  const { settings, launch, lockFile } = await loadSetup(root, deps.now).catch(() => { throw new Error(LANE_NO_SESSION); });
  // Another command is opening the lane now: its OMP may not hold the session yet, so a second one must not start. A restore takes the
  // note before OMP is asked, so of two at the same moment only one goes on; a refused one gives back a note it took itself.
  const noted = await startingPid(settings.root);
  if (![null, process.pid].includes(noted) || (!readOnly && !await claimStarting(settings.root))) throw new Error(LANE_STARTING);
  try {
    const state = await deps.lease(launch.executable, settings.sessionId).catch(() => { throw new Error(LANE_NOT_PROVEN); });
    if (state.held.includes(settings.sessionId)) throw new Error(LANE_STILL_RUNNING);
    if (state.unknown.includes(settings.sessionId)) throw new Error(LANE_NOT_PROVEN);
    if (!await exists(lockFile)) return;
    const own = await readJson(lockFile).then(lock => lock?.sessionId === settings.sessionId, () => false);
    if (!own || !await isStaleLock(lockFile)) throw new Error(MESSAGES.locked);
    if (readOnly) return;
    if (!await removeStaleLock(lockFile)) throw new Error(MESSAGES.locked);
  } catch (error) {
    if (!readOnly && noted === null) await clearStarting(settings.root).catch(() => {});
    throw error;
  }
}

// Before Pi on the Side starts a lane it looks for a newer Node of the same major version (at most once an hour; offline is skipped silently).
// A newer one is downloaded and checked first; then the install repeats itself to move the assistant entries to it. Any failure goes on with the current copy.
async function refreshNode(deps) {
  if (!deps.managed || !deps.refreshNode) return;
  let fresh = false;
  try { fresh = await deps.refreshNode(installRoot(deps), deps.stderr); } catch { return; }
  if (!fresh) return;
  const again = await deps.reinstall(deps.managed);
  deps.stderr(again.ok ? (again.text || 'Done.') : `Refreshing it failed, so this start goes on with the current copy. Next: run pots install.${again.text ? ' ' + again.text : ''}`);
}

async function start(target, confirm, deps, { restore = false, limits: given = [], relist, noUpdate = false, laneName } = {}) {
  const root = path.resolve(target);
  if (confirm) await refreshNode(deps);
  // The restore has noted the lane as being opened before it goes back on the list, so nothing takes it for stopped meanwhile.
  if (restore) { await freeForRestore(root, deps); await relist?.(); }
  const current = await checkTarget(root, deps.now);
  const { settings, launch } = current;
  // A restore without limits of its own keeps the ones the lane was started with.
  const limits = restore && !given.length ? await savedLimits(settings) : given;
  // Normal Start includes published stable and prerelease versions, never drafts.
  // Managed launcher only: check at start, stage on preview, and on a
  // confirmed start activate inside the lock boundary. This process has the
  // old code loaded, so after activating it exits without launching OMP.
  // A failed or deferred update keeps and launches the current version.
  // --no-update skips all of this: the window of `pots lane new` passes it, because that window has to bring OMP up.
  let update;
  if (deps.managed && !restore && !noUpdate) {
    try { update = await applyUpdate(root, { gh: deps.gh, managed: deps.managed, prerelease: true, confirm, io: deps.io, now: deps.now, probe: deps.startCheck ?? startCheck }); }
    catch { update = { status: 'failed' }; }
    update = { ...update, note: noteOf(update) };
    if (update.status === 'activated') {
      deps.stdout(JSON.stringify({ started: false, update,
        next: 'Rerun this start command with --confirm-offline to launch the activated version.' }, null, 2));
      return 0;
    }
  }
  const host = await requireHost(deps.detect, launch.executable);
  // The probe can take seconds. Validate target and lock again immediately
  // before acting; anything that changed in between refuses without launching.
  const recheck = await checkTarget(root, deps.now);
  if (JSON.stringify([recheck.settings, recheck.launch]) !== JSON.stringify([settings, launch])) throw new Error(MESSAGES.changed);
  // --no-extensions stops automatic discovery from loading a second copy of the
  // bridge; the explicit --extension paths still load: the bridge's own first, then any
  // extra extensions the owner listed (extraExtensions). No settings change.
  const extra = await extraExtensions(deps).catch(() => ({ files: [], notes: ['The list of extra OMP extensions could not be used, so this lane starts without them.'] }));
  // A lane started with `pots lane new` also gets its rules and advisor choice at every start and restore; any other lane gets nothing more.
  const record = await readStarterRecord(settings.root), starter = await starterArgs(settings.root);
  const argsFor = restoring => ['--no-extensions', '--extension', EXTENSION, ...extra.files.flatMap(file => ['--extension', file]), ...starter, restoring ? '--restore' : '--resume', launch.sessionFile, ...limits];
  const args = argsFor(restore);
  // Only a lane opened with auto-close on can be closed by it (its OMP then keeps track of the programs it starts).
  const autoClose = Boolean(deps.managed) && (await readAutoClose(installRoot(deps))).enabled;
  const environment = { OMP_BRIDGE_CONFIG: current.configFile, ...(restore ? { OMP_BRIDGE_RESTORED: '1' } : {}), OMP_BRIDGE_AUTO_CLOSE: autoClose ? '1' : undefined };
  // A lane that was set up for the API credit is restored on the normal login: no api profile and no key (docs/lane-starter.md, "Use your API credit first").
  const onCredit = Boolean(restore && laneName && startedOnKey(await lastCreditNote(installRoot(deps), laneName)));
  if (!confirm) {
    deps.stdout(JSON.stringify({ started: false, foreground: true, sessionId: settings.sessionId, sessionFile: launch.sessionFile,
      cwd: settings.cwd, executable: launch.executable, extension: EXTENSION, args, environment, host,
      ...(extra.files.length || extra.notes.length ? { extraExtensions: extra.files, extraExtensionNotes: extra.notes } : {}),
      providerAuth: PROVIDER_AUTH, ownerOnlyPermissions: OWNER_ONLY,
      offlineOwnership: 'Not checked automatically. Confirm that no OMP window or process is using this saved session, ' +
        'then rerun this command with --confirm-offline to resume it in this terminal.',
      limits: [
        'The bridge lock cannot detect OMP instances started without this bridge or with another state folder.',
        'Automatically discovered OMP extensions are not loaded in this run. Only the extra extensions you list in omp-session-bridge-extensions.json (in the OMP agent folder) are added.',
        "Cancel stops future bridge steps only; interrupt active work with OMP's own controls.",
        'A plan that did not complete is never retried; inspect it in OMP. A restart turns in-flight work into failed (reason restart).',
      ], update }, null, 2));
    return 0;
  }
  await markStarting(settings.root).catch(() => {});
  if (update) deps.stderr(`Update ${update.status}${update.reason ? ` (${update.reason})` : ''}: ${update.note}`);
  if (extra.files.length) deps.stderr(`Extra OMP extensions added to this lane: ${extra.files.join(', ')}.`);
  for (const note of extra.notes) deps.stderr(note);
  if (!restore || given.length) await writeJson(limitsFile(settings), { version: 1, limits }).catch(() => deps.stderr(LIMITS_NOT_SAVED));
  const home = deps.managed ? installRoot(deps) : null, registry = home && path.join(home, 'connections');
  const thisLane = row => path.relative(row.root, settings.root) === '';
  await clearCloseFiles(settings.root);
  if (registry) {
    // A lane closed by itself and now started again by its own script goes back on the list (restore has done that already).
    const closed = (await closedLanes(registry).catch(() => [])).find(thisLane);
    if (closed) await registerConnection(registry, closed.name, settings.root).catch(() => {});
  }
  if (onCredit) { deps.stderr(`Lane ${laneName} was set up to use your API credit; it is restored on your normal login.`); await appendCreditLog(installRoot(deps), laneName, 'plan login (restored)'); }
  deps.stderr(restore ? "Continuing the stopped lane in this terminal. Use OMP's own controls to interrupt or exit." : "Starting OMP in this terminal. Use OMP's own controls to interrupt or exit; queue from another terminal.");
  // Automatic recovery queues "continue" the same way `pots queue` does, from this wrapper (never from the lane's OMP, which is refused).
  // The one process that is ever closed is the one started just below, with this lane's session file in its arguments.
  const store = current.store, pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  let stopChild = null, pendingRestart = null, followUp = null, currentPid;
  const recoveryHold = async () => {
    const model = await store.modelHold().catch(() => ({ state: 'unreadable' }));
    if (model?.state === 'pending' || await store.commandHold().catch(() => true)) return { ok: false, held: true };
    return model ? { ok: false, step: 'model_hold' } : null;
  };
  // The window `pots lane new` opens on the API credit has the api profile and the key in its environment. Automatic recovery
  // restores such a lane on the normal login, as `pots lane restore` does. An empty name: it could not be told, so the key is not used.
  let planLogin = onCredit;
  const creditLane = async () => {
    if (planLogin || !deps.managed || !process.env.ANTHROPIC_API_KEY || process.env.OMP_PROFILE !== CREDIT_PROFILE) return null;
    try {
      const home = installRoot(deps), { connections } = await readConnections(path.join(home, 'connections'));
      const name = connections.find(row => path.relative(row.root, settings.root) === '')?.name;
      return name && startedOnKey(await lastCreditNote(home, name)) ? name : null;
    } catch { return ''; }
  };
  const creditName = await creditLane();
  // Queues one task and, for a lane this wrapper runs (pid given), waits until OMP has saved it as a user turn.
  // `working` (after a restart): a lane that is answering again has recovered even when the queued message was not needed.
  const queueAndConfirm = async (prompt, pid, active, working) => {
    const verify = pid !== undefined, queuedAt = Date.now();
    const id = await queuePrompt(store, prompt, deps, verify ? deps.continueWaitMs : undefined);
    if (!verify) return { ok: true };
    const text = planStepText(id, 0, prompt), deadline = performance.now() + deps.continueWaitMs;
    while (active()) {
      if (await hasSavedUserTurn(launch.sessionFile, text, queuedAt).catch(() => false)) return { ok: true };
      const left = deadline - performance.now();
      if (left <= 0) break;
      await pause(Math.min(left, deps.recoverPollMs));
    }
    // Retire only this launcher's own task. An active receipt still blocks another queue attempt.
    await write(store, deps, () => store.abort(id));
    return Boolean(working) && active() && await working() ? { ok: true } : { ok: false, step: 'not_confirmed' };
  };
  const sendContinue = async (pid, active = () => true, working) => {
    if (!active() || !await laneSessionRunning(store, pid)) return { ok: false, step: 'not_running' };
    if (await planBusy(store)) return { ok: false, step: 'queued_task' };
    const hold = await recoveryHold();
    if (hold || !active()) return hold ?? { ok: false, step: 'not_running' };
    return queueAndConfirm('continue', pid, active, working);
  };
  // The advisor follow-up: the same guards as continue, for the one OMP this wrapper runs. `beforeQueue` runs once they have passed and before anything is queued.
  const sendFollowUp = async (text, beforeQueue) => {
    if (!currentPid || pendingRestart || !await laneSessionRunning(store, currentPid) || await planBusy(store)) return { ok: false, skipped: true };
    const hold = await recoveryHold();
    if (hold) return { ...hold, skipped: true };
    await beforeQueue();
    return queueAndConfirm(text, currentPid, () => true);
  };
  const continueWhenReady = async (pid, active) => {
    const since = Date.now(), deadline = performance.now() + deps.restartWaitMs;
    const working = () => hasReplySince(launch.sessionFile, since).catch(() => false);
    while (active()) {
      if (await laneSessionRunning(store, pid) && !await planBusy(store)) {
        const result = await sendContinue(pid, active, working);
        if (!result.held) return result;
      }
      const left = deadline - performance.now();
      if (left <= 0) break;
      await pause(Math.min(left, deps.recoverPollMs));
    }
    // A waiting task keeps "continue" from being queued; the lane may still be at work again.
    return active() && await working() ? { ok: true } : { ok: false, step: 'not_ready' };
  };
  const recover = async action => {
    if (action === 'continue') return sendContinue();
    const stop = stopChild;
    if (!stop) return { ok: false, step: 'no_child' };
    const hold = await recoveryHold();
    if (hold || stop !== stopChild) return hold ?? { ok: false, step: 'no_child' };
    const attempt = { active: true };
    const done = new Promise(resolve => { attempt.resolve = resolve; });
    let timer, left = false;
    attempt.exited = () => { left = true; clearTimeout(timer); };
    pendingRestart = attempt;
    try {
      attempt.stopped = Promise.resolve(stop()).catch(() => false);
      if (!await attempt.stopped) return { ok: false, step: 'close' };
      // The wait for the closed OMP to end starts only now: on a busy PC the close and its check alone can take longer.
      if (!left) timer = setTimeout(() => attempt.resolve({ ok: false, step: 'no_exit' }), deps.restartWaitMs);
      return await done;
    } finally {
      attempt.exited();
      attempt.active = false;
      if (pendingRestart === attempt) pendingRestart = null;
    }
  };
  // Lanes started with `pots lane new`: when the writer has ended with the finish line and an advisor note came after it, ask it to answer the notes.
  // At most record.followUps per task. A follow-up is counted before it is queued and the count is never given back, so an unknown delivery (a timeout, a crash) still counts.
  // When the current task or the saved count cannot be read, nothing is sent.
  const advise = !record ? undefined : async () => {
    const view = await readAdvisorView(launch.sessionFile, record.finishLine), saved = await readAdvisorState(settings.root);
    if (!view?.taskAt || !saved || saved.sent > record.followUps) return undefined;
    const diagnostic = await readDiagnostic(store).catch(() => null);
    const idle = diagnostic?.idle === true && diagnostic.sessionMatches === true;
    const state = advisorStateFor(saved, view), step = advisorStep({ view, idle, now: deps.now(), state, record });
    const finishAt = view?.lastAssistant ? new Date(view.lastAssistant.at).toISOString() : '';
    const done = async (act, fields) => { await writeAdvisorState(settings.root, { ...state, ...fields, reportedFinishAt: finishAt, lastAct: act }); return { act, max: record.followUps, notes: step.notes ?? 0, n: fields.sent ?? state.sent }; };
    if (state.reportedFinishAt === finishAt && ['quiet', 'limit', 'failed'].includes(state.lastAct)) return undefined;
    if (step.act === 'quiet' || step.act === 'limit') return done(step.act, {});
    if (step.act !== 'send') return undefined;
    const result = await sendFollowUp(followUpText(step.notes), () => writeAdvisorState(settings.root, { ...state, sent: state.sent + 1 }));
    if (result.skipped || result.held) return undefined;
    return done(result.ok ? 'sent' : 'failed', { sent: state.sent + 1 });
  };
  // The advisor model that answered, looked at no more than every ADVISOR_LOOK_MS. A change from one model to another is one watch line (ADVISOR act=changed), with the usage limit as the reason when the record shows it.
  // A look that only finds a model whose newest answer is its own usage-limit error is not an answer, so a failed try of the usual advisor does not show as a change.
  let seenAdvisor, lookedAt = 0;
  const advisorChange = async () => {
    const at = deps.now();
    if (at - lookedAt < ADVISOR_LOOK_MS) return undefined;
    lookedAt = at;
    const found = await readAdvisorModel(launch.sessionFile, record?.advisor.chosen);
    if (!found || found.limited?.includes(found.model)) return undefined;
    const before = seenAdvisor;
    seenAdvisor = found.model;
    return before && before !== found.model ? { from: before, to: found.model, ...(found.limited?.includes(before) ? { why: 'usage_limit' } : {}) } : undefined;
  };
  // The lane watcher lives inside this wrapper for exactly as long as OMP runs: no extra process,
  // window or Startup entry. It can never block or fail the launch.
  const watchOptions = { root: settings.root, sessionId: settings.sessionId, sessionFile: launch.sessionFile, cwd: settings.cwd, recover, sampleCpu: laneChildCpu, advise, advisorChange };
  const watch = followUpgrades(await deps.watch(watchOptions).catch(() => ({ status: 'failed', setChildPid() {}, stop: async () => {} })),
    { managed: deps.managed, version: deps.managed && await readJson(path.join(CHECKOUT, 'package.json')).then(value => value.version, () => null), options: watchOptions });
  deps.stderr(WATCH_NOTES[watch.status] ?? WATCH_NOTES.failed);
  if (watch.status === 'running') deps.stderr(WATCH_NOTES.recover);
  let code, attempt = null, again = false, childSince = 0, closing = null;
  // Closing by itself when finished (off unless `pots lane auto-close on`): looked at every half minute, one look at a time.
  const closer = !home ? null : createAutoCloser({ home, root: settings.root, sessionId: settings.sessionId, sessionFile: launch.sessionFile, cwd: settings.cwd, store, now: deps.now,
    child: () => currentPid, since: () => childSince, ...deps.closeChecks,
    lane: async () => {
      const { connections } = await readConnections(registry), row = connections.find(thisLane);
      return row ? { name: row.name, others: connections.length > 1 } : null;
    } });
  const closeTimer = closer && setInterval(() => { closing ??= closer.tick().finally(() => { closing = null; }); }, deps.closePollMs);
  closeTimer?.unref?.();
  // OMP ended because it accepted the close. True = closed and off the list; false = work arrived meanwhile, so open the lane again.
  // The closing mark stays until the next start: a sender saves its task and then looks for it.
  const finishClose = async () => {
    const row = (await readConnections(registry)).connections.find(thisLane);
    if (!row) return true;
    await recordClosedLane(registry, row);
    await clearStarting(settings.root).catch(() => {}); // its OMP has ended: a note of this command's own must not stop the removal
    try { await closeConnection(registry, row.name, { remember: false }); }
    catch { await forgetClosedLane(registry, row.name); deps.stderr(`Lane ${row.name} was closed because it had finished, but it could not be taken off the list.`); return true; }
    if (await planBusy(store).catch(() => true) || (await store.commandTickets().catch(() => [1])).length) {
      await registerConnection(registry, row.name, settings.root);
      deps.stderr(`A task arrived while lane ${row.name} was closing, so the lane is opening again to run it.`);
      return false;
    }
    deps.stderr(`Lane ${row.name} had finished and had nothing left to do for ${(await readAutoClose(home)).minutes} minutes, so OMP was closed and the lane was taken off the list. Its conversation, folder and results are untouched. Bring it back with: pots lane restore ${row.name}`);
    return true;
  };
  // While OMP is being opened again the lane shows starting, so nothing restores it a second time. Another command's note is left alone.
  const noteOpening = () => claimStarting(settings.root).catch(() => {});
  try {
    for (;;) {
      code = await deps.launch({ executable: launch.executable, args: attempt || again ? argsFor(true) : args, cwd: settings.cwd,
        env: { ...withoutControllerSecret(planLogin ? planEnv(process.env) : process.env), ...environment, ...(attempt || again ? { OMP_BRIDGE_RESTORED: '1' } : {}) }, onSpawn: (pid, stop) => {
          watch.setChildPid(pid, Boolean(attempt || again)); stopChild = stop; currentPid = Number.isSafeInteger(pid) ? pid : undefined; childSince = deps.now();
          if (attempt && Number.isSafeInteger(pid)) {
            const currentAttempt = attempt;
            followUp = continueWhenReady(pid, () => currentAttempt.active).catch(() => ({ ok: false, step: 'exception' })).then(currentAttempt.resolve);
          }
        } });
      stopChild = null; currentPid = undefined;
      if (attempt) { attempt.active = false; await followUp; attempt.resolve({ ok: false, step: 'exited' }); }
      // Only the child the watcher asked to close is put back.
      attempt = pendingRestart;
      pendingRestart = null;
      if (!attempt?.active) {
        if (!closer || !await closer.closedByUs() || await finishClose().catch(() => { deps.stderr('This lane was closed because it had finished, but the lane list could not be updated.'); return true; })) return code;
        again = true;
        await noteOpening();
        await clearCloseFiles(settings.root);
        try { await freeForRestore(root, deps); await checkTarget(root, deps.now); }
        catch { deps.stderr('A task arrived while the lane was closing, and the lane could not be opened again. The task is saved. Next: run pots lane restore with the lane name.'); return code; }
        continue;
      }
      await noteOpening();
      if (!await attempt.stopped || !attempt.active) {
        deps.stderr('Could not confirm that the lane and its tools closed. The lane was not restored.');
        return code;
      }
      attempt.exited();
      deps.stderr('The lane did not answer, so its OMP process was closed. Restoring it now (automatic recovery).');
      try { for (let tries = 0; ; tries++) { try { await freeForRestore(root, deps); await checkTarget(root, deps.now); break; } catch (e) { if (tries >= 4 || !attempt.active) throw e; await pause(deps.recoverPollMs); } } }
      catch { return code; }
      if (!attempt.active) return code;
      if (creditName !== null && !planLogin) {
        planLogin = true;
        if (creditName) { deps.stderr(`Lane ${creditName} was set up to use your API credit; it is restored on your normal login.`); await appendCreditLog(installRoot(deps), creditName, 'plan login (restored)'); }
      }
    }
  } finally {
    if (attempt) attempt.active = false;
    if (closeTimer) clearInterval(closeTimer);
    await followUp;
    attempt?.resolve({ ok: false, step: 'restore' }); pendingRestart?.resolve({ ok: false, step: 'restore' });
    await clearStarting(settings.root).catch(() => {});
    await watch.stop({ exitCode: code }).catch(() => {});
  }
}

async function update(action, rest, deps) {
  const flags = rest.filter(arg => arg.startsWith('--')), args = rest.filter(arg => !arg.startsWith('--'));
  const shape = Object.hasOwn(UPDATE_FLAGS, action) ? UPDATE_FLAGS[action] : usage();
  if (args.length !== shape[0] || new Set(flags).size !== flags.length || flags.some(flag => !shape[1].includes(flag))) usage();
  if (!nodeSupported(deps.nodeVersion)) throw new Error(MESSAGES.node);
  const prerelease = flags.includes('--prerelease'), confirm = flags.includes('--confirm-offline');
  const options = { gh: deps.gh, managed: deps.managed, prerelease, confirm, io: deps.io, now: deps.now };
  let result;
  if (action === 'check') result = { ...await checkUpdate(options), channel: prerelease ? 'prerelease' : 'stable', managed: Boolean(deps.managed) };
  else if (action === 'install') result = await installUpdate(args[0], options);
  else if (action === 'apply') result = await applyUpdate(args[0], options);
  // Explicit manual migration uses this verified release's canonical transport.
  // Existing install validation, lock/receipt gates, rollback and no-launch
  // behavior remain in applyUpdate; the old runtime is never edited in place.
  else if (action === 'migrate') result = await applyUpdate(args[1], { ...options, managed: path.resolve(args[0]) });
  else result = await rollbackUpdate(args[0], options);
  // Versions before 1.0.26 do not know the files of auto-close.
  const older = action === 'rollback' && result.status === 'rolled-back' && result.current?.localeCompare('1.0.26', 'en', { numeric: true }) < 0;
  deps.stdout(JSON.stringify({ ...result, note: noteOf(result) + (older ? ' If you used pots lane auto-close: run pots upgrade, turn it off, restore any lane it closed, then roll back again, or this version\'s uninstall stops at files it does not know.' : '') }, null, 2));
  return SUCCESS.has(result.status) ? 0 : 1;
}

// A command is refused while the closing mark is there (an unseen one would time out); a task is saved and its sender is told.
const closedNoCommand = name => `${name ? `Lane ${name}` : 'This lane'} was closed because it had finished, so the command was not saved. Next: run pots lane restore ${name ?? '<lane-name>'}, then send it again.`;
// Looked at after the task is saved: the closing lane marks itself first and then looks for tasks, so one of the two sees the other.
async function toldClosed(store, deps, name) {
  if (!await closeMarked(store.config.root)) return false;
  deps.stderr(`${name ? `Lane ${name}` : 'This lane'} was closed because it had finished. The task is saved and waits up to 24 hours. Next: run pots lane list. If ${name ?? 'the lane'} is not running there, run pots lane restore ${name ?? '<lane-name>'} and it starts the task.`);
  return true;
}

// After a task was queued for a lane no bridge runs yet: one being opened takes it by itself; any other waits for a restore (exit 3).
async function notRunning(store, deps) {
  if (await startingPid(store.config.root) !== null) { deps.stderr(STARTING_NOTE); return 0; }
  deps.stderr(NOT_RUNNING_WARNING);
  return 3;
}

// A lane on the list, loaded, by its name; undefined when there is no lane of that name or it cannot be read.
async function findLane(name, deps) {
  const registry = path.join(installRoot(deps), 'connections');
  const saved = (await exists(path.join(registry, 'connections.json'))) ? (await readConnections(registry)).connections : [];
  const row = saved.find(item => item.name === name) ?? (await closedLanes(registry)).find(item => item.name === name);
  return row ? (await loadConnections({ connections: [row] }, deps.now)).rows[0] : undefined;
}

async function dispatch(argv, deps) {
  const [command, target, ...rest] = argv;
  // Exit 1 with the list on stderr on purpose: the start check of every installed version runs a bare `bridge.mjs` and wants exactly that.
  if (!command) { deps.stderr(COMMANDS); return 1; }
  // The pots commands: one word each, no folders to name.
  const flags = argv.slice(1), only = allowed => flags.every(flag => allowed.includes(flag)) && new Set(flags).size === flags.length;
  const requireNode = () => { if (!nodeSupported(deps.nodeVersion)) throw new Error(MESSAGES.node); };
  if (['--version', 'version'].includes(command) && !flags.length) { deps.stdout(`Pi on the Side ${await packageVersion()}`); return 0; }
  if (command === 'install' && only(['--details', '--coordinator-wakeups', '--no-coordinator-wakeups', '--use-saved-settings', '--skip-saved-settings'])) return install(flags, deps);
  if (command === 'instructions' && !flags.length) return instructions(deps);
  if (command === 'upgrade' && only(['--details'])) return upgrade(flags, deps);
  if (command === 'doctor') {
    if (!flags.length) return doctor(deps);
    if (flags.includes('--fix-advisor') && only(['--fix-advisor', '--dry-run', '--yes']) && !(flags.includes('--dry-run') && flags.includes('--yes'))) return fixAdvisor(deps, flags.includes('--yes'));
    deps.stderr(ROSTER_MESSAGES.USAGE); return 2;
  }
  if (command === 'status' && !flags.filter(flag => flag !== '--details').length && flags.length <= 1) return status(flags, deps);
  if (command === 'uninstall' && only(['--details', '--all', '--confirm-offline', '--keep-settings', '--remove-settings', ...EXTRA_FLAGS]) && (flags.includes('--all') || !flags.includes('--confirm-offline')) && !(flags.includes('--keep-settings') && flags.includes('--remove-settings')) && !(flags.includes('--keep-changed-files') && flags.includes('--remove-changed-files'))) return removeAll(deps, flags);
  if (command === 'lane' && target === 'list' && argv.length === 2) {
    const registry = path.join(installRoot(deps), 'connections');
    if (!(await exists(path.join(registry, 'connections.json')))) { deps.stdout('No lanes are on the list yet.'); return 0; }
    const { lanes, closed, offTheList } = await laneOverview(registry);
    deps.stdout([`Lanes on the list (${lanes.length} of ${MAX_CONNECTIONS}):`, ...lanes.map(lane => `  ${lane.name}: ${lane.state}`),
      ...(closed.length ? ['Closed automatically because they had finished (bring one back with pots lane restore <lane-name>):', ...[...closed].sort((a, b) => b.at - a.at).slice(0, 10).map(lane => `  ${lane.name}: closed ${new Date(lane.at).toLocaleString()}`), ...(closed.length > 10 ? [`  and ${closed.length - 10} more`] : [])] : []),
      ...(offTheList.length ? ['Off the list, can be brought back with pots lane restore <lane-name>:', `  ${offTheList.join(', ')}`] : [])].join('\n'));
    return 0;
  }
  if (command === 'lane' && target === 'auto-close') {
    requireNode();
    const [action, minutesText, extra] = argv.slice(2), home = installRoot(deps), current = await readAutoClose(home);
    const minutes = minutesText === undefined ? current.minutes : /^\d{1,5}$/.test(minutesText) ? Number(minutesText) : NaN;
    if (extra !== undefined || ![undefined, 'on', 'off'].includes(action) || (action !== 'on' && minutesText !== undefined) || action === 'on' && !(minutes >= MIN_CLOSE_MINUTES && minutes <= MAX_CLOSE_MINUTES)) {
      deps.stderr(`Use: pots lane auto-close on [minutes from ${MIN_CLOSE_MINUTES} to ${MAX_CLOSE_MINUTES}] | off, or pots lane auto-close to see the setting. Nothing was changed.`);
      return 2;
    }
    // Off removes the saved setting: nothing of the feature is left behind for an earlier version to trip over.
    if (action === 'on') await writeAutoClose(home, { enabled: true, minutes });
    else if (action === 'off') {
      await unlinkRetry(path.join(home, AUTO_CLOSE_FILE));
      // A lane that has ended cannot remove its own notes. The closing mark stays: senders need it.
      for (const id of await fs.readdir(path.join(home, 'sessions')).catch(() => [])) for (const name of [AUTO_CLOSE_STATE, AUTO_CLOSE_REQUEST]) await unlinkRetry(path.join(home, 'sessions', id, 'control', name));
    }
    const on = action ? action === 'on' : current.enabled;
    deps.stdout(on ? `Closing finished lanes is on: a lane that completed its last task and has had nothing left to do for ${minutes} minutes is closed and taken off the list. Any doubt keeps it open. Bring one back with: pots lane restore <lane-name>. A lane that is already open, or was opened before this version, is closed by this only after you close and restore it once.`
      : `Closing finished lanes is off.${current.unreadable && !action ? ' The saved setting could not be read, so nothing is closed.' : ''}`);
    return 0;
  }
  // The credit-first helper: `pots credit setup | status | on | off`.
  if (command === 'credit') return creditCommand(argv.slice(1), deps, () => installRoot(deps));
  // Starts a new lane on a task: a folder, a session, the writer model, the advisor, the rules and the first message.
  if (command === 'lane' && target === 'new') {
    requireNode();
    return newLane(argv.slice(2), deps, { root: installRoot(deps), cli: path.join(deps.managed, 'bridge.mjs'), storeFor: folder => storeFor(folder, deps.now), queue: (store, prompt) => queuePrompt(store, prompt, deps), writeEnv: writeOf(deps), laneLimits, insideLane: () => insideLane(writeOf(deps)), describe: error => controllerText(diagnostic(error, new Set([...ALLOWED, ...PLAIN]))) });
  }
  // A short answer for the lanes named: state, model, last plan result and last event time (the same numbers as bridge_lane_state).
  if (command === 'lane' && target === 'state' && argv.length >= 3) {
    requireNode();
    const registry = path.join(installRoot(deps), 'connections'), names = [...new Set(argv.slice(2))];
    const saved = (await exists(path.join(registry, 'connections.json'))) ? (await readConnections(registry)).connections : [];
    const { rows } = await loadConnections({ connections: saved.filter(row => names.includes(row.name)) }, deps.now);
    for (const lane of await laneBriefs(rows, names, await closedLanes(registry))) deps.stdout(lane.model === undefined ? `${lane.lane}: ${lane.state}` : `${lane.lane}: ${lane.state}${lane.waiting ? `; ${lane.waiting}` : ''}; model ${lane.model ?? 'unknown'}; last plan ${lane.lastPlan}${lane.restored ? `; ${lane.restored}` : ''}${lane.released ? `; ${lane.released}` : ''}; last event ${lane.lastEvent ?? 'none'}${lane.turn ? `; ${lane.turn}` : ''}${lane.advisor ? `; ${lane.advisor}${advisorNext(lane.advisor)}` : ''}`);
    return 0;
  }
  // Queues one task into a running lane by its name.
  if (command === 'lane' && target === 'send' && argv.length === 4) {
    requireNode();
    const name = argv[2], loaded = await findLane(name, deps);
    if (!loaded) { deps.stderr(say('no-lane', { lane: name.slice(0, 40) })); return 1; }
    const store = loaded.loaded.store;
    await requireModelProven(store);
    deps.stdout(`Queued task ${await queuePrompt(store, argv[3], deps)} for lane ${name}.`);
    if (await toldClosed(store, deps, name)) return 3;
    if (!await laneSessionRunning(store)) return notRunning(store, deps);
    if ((await lanesStatus([loaded])).lanes[0]?.status === 'busy') deps.stdout(`Lane ${name} is busy now, so this task waits until its current work ends. Next: run pots lane state ${name} to see what it is doing.`);
    return 0;
  }
  // The safe retry: one "continue" task queued the normal way (same as pots queue), only for a running lane that stopped by an error and whose wait is over. Nothing is ever sent by itself.
  if (command === 'lane' && target === 'retry' && argv.length === 3) {
    requireNode();
    const name = argv[2], loaded = await findLane(name, deps);
    if (!loaded) { deps.stderr(`There is no lane called ${name.slice(0, 40)} that can be read. Next: run pots lane list to see the lane names.`); return 1; }
    if (!await laneSessionRunning(loaded.loaded.store)) {
      deps.stderr(await startingPid(loaded.loaded.store.config.root) !== null ? `Lane ${name} is being opened now, so nothing was sent. Next: wait a minute, then run this again.`
        : `Lane ${name} is not running, so nothing was sent. Next: run pots lane restore ${name}, then run this again if it says ready to retry.`);
      return 1;
    }
    const notice = (await lanesStatus([loaded])).lanes[0].notice;
    if (notice?.kind !== 'stopped' || !notice.ready) {
      deps.stderr(notice ? `Lane ${name}: ${notice.text}. Nothing was sent.` : `Lane ${name} did not stop because of an error, so nothing was sent. Next: run pots lane list to see what it is doing.`);
      return 1;
    }
    await requireModelProven(loaded.loaded.store);
    deps.stdout(`Lane ${name}: asked it to continue (task ${await queuePrompt(loaded.loaded.store, 'continue', deps)}).`);
    return 0;
  }
  // An OMP command ("/compact" and so on) for a lane: saved at once as a ticket, run in order by the lane, never sent to the model as text.
  if (command === 'lane' && ['command', 'command-status', 'command-cancel', 'command-typing'].includes(target)) {
    requireNode();
    const name = rest[0] ?? '', options = rest.slice(1);
    const shapes = { command: options.length === 1 || (options.length === 2 && options[1] === '--wait'), 'command-status': options.length <= 1, 'command-cancel': options.length === 1,
      'command-typing': (options.length === 1 && ['on', 'off'].includes(options[0])) || (options[0] === 'prove' && (options.length === 1 || (options.length === 3 && options[1] === '--other-model'))) };
    if (!name || !shapes[target]) { deps.stderr(`Use: pots lane ${target} <lane name> ${{ command: '"<command>" [--wait]', 'command-status': '[<command id>]', 'command-cancel': '<command id>', 'command-typing': 'on | off | prove --other-model <model name>' }[target]}`); return 2; }
    const loaded = await findLane(name, deps);
    if (!loaded) { deps.stderr(say('no-lane', { lane: name.slice(0, 40) })); return 1; }
    const store = loaded.loaded.store, env = writeOf(deps);
    if (target === 'command') {
      if (await closeMarked(store.config.root)) { deps.stderr(closedNoCommand(name)); return 1; }
      const sent = await sendCommand(store, options[0], { env });
      if (!sent.sent) { deps.stderr(say(sent.key, { cmd: sent.cmd, lane: name })); return sent.key === 'queue-full' ? 1 : 2; }
      deps.stdout(`${say(sent.busy ? 'saved-busy' : 'saved', { cmd: sent.cmd, lane: name })}\nCommand id: ${sent.id}`);
      if (options[1] !== '--wait') return 0;
      const row = await waitForTicket(store, sent.id, { waitMs: deps.modelWaitMs, pollMs: deps.modelPollMs });
      if (row) deps.stdout(statusLine(row, name));
      return row && ['failed', 'refused', 'timed out', 'cancelled'].includes(row.status) ? 1 : 0;
    }
    if (target === 'command-status') {
      const rows = await store.commandList();
      if (options[0] === undefined) {
        const shown = [...rows.filter(row => !isFinishedView(row.status)), ...rows.filter(row => isFinishedView(row.status)).sort((a, b) => a.updatedAt - b.updatedAt).slice(-5)];
        deps.stdout(shown.length ? shown.map(row => statusLine(row, name)).join('\n') : `Lane ${name} has no commands.`);
        return 0;
      }
      const row = rows.find(item => item.id === options[0]);
      if (!row) { deps.stderr(say('no-command', { lane: name })); return 1; }
      deps.stdout(`${statusLine(row, name)}\nDetails: state=${row.state}${row.observation ? `; ${row.observation}` : ''}`);
      return 0;
    }
    if (target === 'command-cancel') {
      const result = await cancelTicket(store, options[0], { env });
      if (!result.found) { deps.stderr(say('no-command', { lane: name })); return 1; }
      if (result.cancelled) { deps.stdout(say('cancelled')); return 0; }
      deps.stderr(say('cancel-too-late', { cmd: result.row?.command ?? '' }));
      return 1;
    }
    // command-typing: typing commands into the lane window is off until the check below has passed for this OMP version.
    const version = await deps.detect(loaded.loaded.launch.executable).catch(() => null), proofFile = path.join(installRoot(deps), 'typed-commands-proof.json');
    const record = await store.typedCommands(), setTyping = (enabled, reason) => write(store, deps, () => store.setTypedCommands(enabled, version ?? record.ompVersion ?? '', reason));
    if (options[0] === 'off') { await setTyping(false, 'owner'); deps.stdout(`Typing is off for lane ${name}.`); return 0; }
    const proof = await readJson(proofFile).catch(() => null), proven = Boolean(version) && proof?.version === 1 && proof.ompVersion === version &&
      ['guard', 'model', 'compact', 'clear'].every(step => Array.isArray(proof.steps) && proof.steps.includes(step));
    if (options[0] === 'on') {
      if (!proven) { deps.stderr(`Typing stays off: the check has not passed for this OMP version. Next: run pots lane command-typing ${name} prove --other-model <model name> on a scratch lane.`); return 1; }
      await setTyping(true, 'owner');
      deps.stdout(`Typing is on for lane ${name}. It switches itself off if OMP is updated or a command is not taken.`);
      return 0;
    }
    if (!version) { deps.stderr('This lane\'s OMP could not be identified, so the check was not run. Next: check that OMP starts, then run it again.'); return 1; }
    const result = await proveTyping({ store, env, otherModel: options[2], version, queueTask: prompt => queuePrompt(store, prompt, deps), ...deps.proofTiming });
    if (!result.ok) { deps.stderr(`The typing check did not pass. ${result.text}`); return 1; }
    await writeJson(proofFile, { version: 1, ompVersion: version, at: deps.now(), steps: result.steps });
    deps.stdout(`The typing check passed for ${version}. The check did not change whether typing is on. Next: run pots lane command-typing ${name} on to switch it on for a lane.`);
    return 0;
  }
  if (command === 'lane' && target === 'close' && argv[2] === '--finished' && argv.length === 3) {
    requireNode();
    deps.stdout((await closeFinishedConnections(path.join(installRoot(deps), 'connections'))).note);
    return 0;
  }
  if (command === 'lane' && target === 'restore' && argv[2] === '--help' && argv.length === 3) { deps.stdout(RESTORE_LINE); return 0; }
  if (command === 'lane' && ['close', 'restore'].includes(target) && argv.length >= 3 && (target === 'restore' || argv.length === 3)) {
    requireNode();
    const registry = path.join(installRoot(deps), 'connections'), name = argv[2];
    if (target === 'close') { deps.stdout((await closeConnection(registry, name)).note); return 0; }
    const given = argv.slice(3), window = given.includes('--window'), flags = given.filter(flag => flag !== '--window');
    // OMP needs a real console: started from a hidden or redirected process it reads the lane's prompt from that pipe and waits for ever. --window gives OMP its own console window instead.
    if (!window && !deps.interactive()) { deps.stderr(`Lane restore needs a visible terminal window, and this command was started without one (hidden, or with its input or output redirected), so nothing was started. Next: open a PowerShell window yourself and run pots lane restore ${name.slice(0, 40)} there.`); return 1; }
    const saved = (await exists(path.join(registry, 'connections.json'))) ? (await readConnections(registry)).connections : [];
    const row = saved.find(item => item.name === name), state = row?.root ?? await savedLaneState(registry, name);
    if (!state) { deps.stderr(`There is no lane called ${name.slice(0, 40)}. Next: run pots lane list to see the lane names.`); return 1; }
    // A lane that is not on the list (closed, or taken off because the list was full) is put back first; a full list makes room the same way a new lane does.
    const relist = row ? undefined : async () => {
      const added = await registerConnection(registry, name, state);
      deps.stderr(`Lane ${name} was not on the list, so it was put back.` + (added.retiredFinishedLanes ? ` The list was full, so these idle lanes were taken off it: ${added.retiredFinishedLanes.join(', ')}. Their saved sessions were not touched. Bring one back with: pots lane restore <lane-name>` : ''));
    };
    const limits = laneLimits(flags);
    if (window) {
      // Same proof as the restore itself, so a lane that is still running is refused here, in the caller's words, not in a window that closes at once. Read only: the window repeats it and is the one that removes a stale lock.
      await freeForRestore(path.resolve(state), deps, true);
      if (!await (deps.laneOpen ?? openLaneWindow)({ node: process.execPath, cli: path.join(deps.managed, 'bridge.mjs'), restore: name, limits, env: process.env })) {
        deps.stderr(`The new window could not be opened, so nothing was started. Next: open a PowerShell window yourself and run pots lane restore ${name.slice(0, 40)} there.`);
        return 1;
      }
      deps.stdout(`A new window was opened to continue lane ${name.slice(0, 40)}. Pi on the Side cannot see inside it, so OMP is not confirmed running yet. Next: run pots lane list to check.`);
      return 0;
    }
    return start(state, true, deps, { restore: true, limits, relist, laneName: name });
  }
  if (command === 'uninstall') {
    const [root,...flags]=argv.slice(1);if(!root||root.startsWith('--')||flags.some(f=>!['--all','--confirm-offline','--keep-settings','--remove-settings',...EXTRA_FLAGS].includes(f))||new Set(flags).size!==flags.length||flags.includes('--keep-settings')&&flags.includes('--remove-settings')||flags.includes('--keep-changed-files')&&flags.includes('--remove-changed-files'))usage();
    let settings=flags.includes('--keep-settings')?'keep':flags.includes('--remove-settings')?'remove':undefined;const confirmOffline=flags.includes('--confirm-offline');
    let extras=extraFlags(flags);
    if(confirmOffline&&!settings){const asked=await askSettings(path.resolve(root),flags.includes('--all'),deps);if(!asked.choice){deps.stdout(asked.say);return asked.code;}settings=asked.choice;extras=await askExtrasInTerminal([path.resolve(root)],extras,deps.uninstallDeps,deps.ask);}
    const result=await uninstall(path.resolve(root),{all:flags.includes('--all'),confirmOffline,settings,...extras},deps.uninstallDeps);deps.stdout(JSON.stringify(result,null,2));return ['preview','uninstalled'].includes(result.status)?0:1;
  }
  if (command === 'setup-auto') {
    const options = {}, names = { '--session': 'session', '--root': 'root', '--name': 'name', '--session-dir': 'sessionDir', '--clients': 'clients' };
    const resumeNames = { '--resume-cli': 'cliClients', '--resume-cloud': 'cloudClients', '--handoff-file': 'handoffFile',
      '--claude-executable': 'claudeExecutable', '--codex-executable': 'codexExecutable', '--claude-session': 'claudeSession',
      '--resume-poll-ms': 'pollMs' };
    const args = argv.slice(1);
    for (let i = 0; i < args.length; i++) {
      if (Object.hasOwn(resumeNames, args[i]) || ['--resume-dry-run','--claude-continue'].includes(args[i])) {
        options.coordinatorResume ||= {};
        const key = resumeNames[args[i]] || (args[i] === '--resume-dry-run' ? 'dryRun' : 'claudeContinue');
        if (Object.hasOwn(options.coordinatorResume, key)) throw new Error('invalid automatic setup options');
        if (['dryRun','claudeContinue'].includes(key)) options.coordinatorResume[key] = true;
        else {
          if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid automatic setup options');
          const value = args[++i];
          if (key === 'pollMs' && !/^\d+$/.test(value)) throw new Error('invalid automatic setup options');
          options.coordinatorResume[key] = key === 'pollMs' ? Number(value) : value;
        }
        continue;
      }
      if (['--coordinator-wakeups', '--no-coordinator-wakeups'].includes(args[i])) {
        if (Object.hasOwn(options, 'coordinatorWakeups')) throw new Error('invalid automatic setup options');
        options.coordinatorWakeups = args[i] === '--coordinator-wakeups';
        continue;
      }
      const key = Object.hasOwn(names, args[i]) ? names[args[i]] : undefined;
      if (!key || Object.hasOwn(options, key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('invalid automatic setup options');
      options[key] = args[++i];
    }
    // Off means off: wake-ups switched off together with settings for the watchdog is a contradiction, refused like the two wake-up flags.
    if (options.coordinatorWakeups === false && options.coordinatorResume) throw new Error(OFF_WITH_RESUME);
    deps.stdout(JSON.stringify(await autoSetup(options, deps), null, 2)); return 0;
  }
  if (typeof target !== 'string' || !target) usage();
  const arity = count => { if (rest.length !== count) usage(); };
  switch (command) {
    case 'controller-create':
      arity(0); requireNode();
      await createCredential(path.resolve(target));
      deps.stdout('Controller credential created locally. Keep it private; do not paste it into chats.');
      return 0;
    case 'controller-acquire': {
      arity(1); requireNode();
      deps.stdout(JSON.stringify(await acquireController(await storeFor(target, deps.now), path.resolve(rest[0]))));
      return 0;
    }
    case 'controller-handoff': {
      arity(2); requireNode();
      deps.stdout(JSON.stringify(await handoffController(await storeFor(target, deps.now), path.resolve(rest[0]), path.resolve(rest[1]))));
      return 0;
    }
    case 'connect':
      arity(2); requireNode();
      deps.stdout(JSON.stringify(await registerConnection(target, rest[0], rest[1]), null, 2));
      return 0;
    case 'setup': {
      arity(1); requireNode();
      const report = await setup(target, rest[0], deps);
      deps.stdout(JSON.stringify({ ...report, next: 'node bin/bridge.mjs start "<state-folder>"' }, null, 2));
      return 0;
    }
    case 'start': {
      const confirmed = rest[0] === '--confirm-offline', noUpdate = confirmed && rest[1] === '--no-update';
      requireNode();
      return start(target, confirmed, deps, { limits: laneLimits(confirmed ? rest.slice(noUpdate ? 2 : 1) : rest), noUpdate });
    }
    case 'watch-lines': {
      if (!(rest.length === 0 || (rest.length === 1 && rest[0] === '--peek'))) usage();
      requireNode();
      // Prints only the new lines, or nothing at all.
      const { lines, more, unreadable, unsaved } = await readNewWatchLines(await watchRows(target, deps), { peek: rest.length === 1, now: deps.now });
      for (const line of lines) deps.stdout(line);
      for (const lane of unreadable) deps.stdout(`${lane} could not be read.`);
      for (const lane of unsaved) deps.stdout(`${lane} could not save its place, so the lines not shown here will come again next time.`);
      if (more) deps.stdout(rest.length === 1 ? 'Only the first 100 new lines are shown. Run it without --peek to move past them.' : 'More lines are waiting. Run this again.');
      return 0;
    }
    case 'watch-state':
      arity(0); requireNode();
      deps.stdout(JSON.stringify(await readWatchStates(await watchRows(target, deps)), null, 2));
      return 0;
    case 'update':
      return update(target, rest, deps);
    case 'command': {
      if (rest.length < 2) usage();
      const store = await storeFor(target, deps.now), id = rest[0], commandText = rest.slice(1).join(' ');
      if (await closeMarked(store.config.root)) { deps.stderr(closedNoCommand()); return 1; }
      deps.stdout(await write(store, deps, () => store.requestCommand(id, commandText)));
      return 0;
    }
    case 'command-status': {
      arity(1);
      const store = await storeFor(target, deps.now);
      deps.stdout(JSON.stringify(await store.commandReceipt(rest[0]) ?? { id: rest[0], state: 'not_found' }, null, 2));
      return 0;
    }
    case 'command-cancel': {
      arity(1);
      const store = await storeFor(target, deps.now);
      deps.stdout(JSON.stringify(await write(store, deps, () => store.cancelCommand(rest[0])), null, 2));
      return 0;
    }
    case 'model': {
      arity(1);
      const store = await storeFor(target, deps.now);
      const result = await switchModel(store, rest[0], deps);
      deps.stdout(JSON.stringify(result, null, 2));
      return result.verified ? 0 : 1;
    }
    case 'queue': case 'lane-task': {
      const laneTask = rest.length === 2 && command === 'lane-task', queueModel = rest.length === 3 && rest[1] === '--model';
      if (!(laneTask || queueModel || (rest.length === 1 && command === 'queue'))) usage();
      const store = await storeFor(target, deps.now), prompt = laneTask ? rest[1] : rest[0];
      const enqueue = () => queuePrompt(store, prompt, deps);
      if (!laneTask && !queueModel) {
        await requireModelProven(store); deps.stdout(await enqueue());
        if (await toldClosed(store, deps)) return 3;
        // Queued, but no running session will take it: say so, with a different exit code (3) from a plain success.
        if (!await laneSessionRunning(store)) return notRunning(store, deps);
        return 0;
      }
      // With a model the task is queued only after OMP has proven the switch (retried up to modelTries times);
      // any other outcome queues nothing.
      const started = await startLaneTask({ store, model: laneTask ? rest[0] : rest[2], enqueue, env: writeOf(deps),
        tries: deps.modelTries, retryDelayMs: deps.modelRetryMs, modelWaitMs: deps.modelWaitMs, modelPollMs: deps.modelPollMs });
      if (laneTask) {
        if (!started.started) throw new Error(started.model.state === 'invalid' ? 'invalid model id' : 'model switch not verified; task not sent');
        deps.stdout(JSON.stringify({ started: true, model: rest[0], planId: started.planId, proof: started.model }, null, 2));
        return await toldClosed(store, deps) ? 3 : 0;
      }
      deps.stdout(JSON.stringify(started.started ? { queued: true, planId: started.planId, model: started.model }
        : { queued: false, note: 'The model switch was not proven by OMP, so no task was queued.', model: started.model }, null, 2));
      return !started.started ? 1 : await toldClosed(store, deps) ? 3 : 0;
    }
    case 'status': {
      arity(0);
      const store = await storeFor(target, deps.now);
      const rows = [];
      const up = await laneSessionRunning(store) || await startingPid(store.config.root) !== null;
      for (const id of await store.ids()) {
        const receipt = await store.receipt(id);
        if (receipt) { rows.push(receipt); continue; }
        if (await store.expiredUnstarted(id) !== null) { rows.push({ id, state: 'expired', reason: 'expired_before_submission', taskSuccess: 'unverified' }); continue; }
        // A cancel is recorded at once, but the task only ends when a running lane reads it: say so instead of a bare queued.
        const cancelled = await store.cancelled(id), note = cancelled ? CANCEL_RECORDED_NOTE : up ? null : NOT_RUNNING_NOTE;
        rows.push({ id, state: cancelled ? 'cancel_recorded' : 'queued', taskSuccess: 'unverified', ...(note ? { note } : {}) });
      }
      deps.stdout(JSON.stringify(rows, null, 2));
      return 0;
    }
    case 'cancel': case 'abort': {
      arity(1);
      const store = await storeFor(target, deps.now);
      // A mistyped id (no such plan) and a second cancel (already recorded) are said so in plain words.
      const done = await write(store, deps, () => store.abort(rest[0]).then(() => false, async e => {
        if (e.code === 'ENOENT' || e.message === 'invalid record identity') throw new Error(NO_SUCH_TASK);
        if (e.code === 'EEXIST' && await store.cancelled(rest[0])) return true;
        throw e;
      }));
      if (done) { deps.stdout(ALREADY_CANCELLED); return 0; }
      deps.stdout(CANCEL_NOTE);
      return 0;
    }
    case 'init':
      arity(0);
      await initialize(path.resolve(target));
      deps.stdout('Private state initialized. Verify owner-only ACL before use.');
      return 0;
    case 'enqueue': {
      arity(1);
      const store = new Store(config(await readJson(path.resolve(target))), deps.now);
      await store.ready();
      const input = await readJson(path.resolve(rest[0]));
      deps.stdout(await write(store, deps, () => store.enqueue(input)));
      if (await toldClosed(store, deps)) return 3;
      if (!await laneSessionRunning(store)) return notRunning(store, deps);
      return 0;
    }
    case 'launch-plan': {
      arity(1);
      const configFile = path.resolve(target);
      const settings = config(await readJson(configFile));
      await new Store(settings).ready();
      await plain(settings.cwd, true);
      await validateSavedSession(path.resolve(rest[0]), settings);
      deps.stdout(JSON.stringify({ executable: 'omp', cwd: settings.cwd,
        args: ['--resume', path.resolve(rest[0]), '--extension', EXTENSION],
        environment: { OMP_BRIDGE_CONFIG: configFile }, started: false, requiresOfflineReview: true }, null, 2));
      return 0;
    }
    default: usage();
  }
}

export async function main(argv, overrides = {}) {
  const deps = { ...DEFAULTS, uninstallDeps: { ...uninstallDefaults, ...personalDeps() }, ...overrides };
  try { return await dispatch(argv, deps); }
  catch (error) {
    if (error?.constructor === Error && error.message === INSTALL_STOPPED) return 1;
    const text = controllerText(diagnostic(error, new Set([...ALLOWED, ...PLAIN]))); deps.stderr(argv[0] === 'install' ? shownText(error) : argv[0] === 'uninstall' && text === REVIEW ? reviewText('pots uninstall') : text); return 1;
  }
}
