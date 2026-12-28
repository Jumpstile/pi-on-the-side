import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { acquireLock, clearStarting, plain, readJson, same, unlinkRetry, writeJson } from './control.mjs';
import { withoutControllerSecret, LANE_WRITE_REFUSED } from './controller.mjs';
import { NAME, BAD_LANE_NAME, closeConnection, readConnections, savedLaneState } from './connections.mjs';
import { connectNewSession, discoverSessions, inside } from './autosetup.mjs';
import { exists, locateOmp } from './setup.mjs';
import { readDiagnostic, startLaneTask } from './lane-status.mjs';
import { ADVISOR_FINISH_LINE, MAX_FOLLOW_UPS, readStarterRecord, starterFolder } from './lane-advisor.mjs';
import { findAgentFolder, pinnedAdvisor } from './advisor-roster.mjs';
import { appendCreditLog, cheapestAnthropic, checkCredit, creditPlan, CREDIT_PROFILE, keyScript, logCredit, NOT_STARTED, planEnv, readCreditFirst } from './credit.mjs';
import { powerShellExe } from './uninstall.mjs';

// `pots lane new` (docs/lane-starter.md): checks everything, makes the lane's folder, creates and binds an OMP session, saves the lane's
// starter record, opens the lane's window and sends the first task. Nothing is written until every check has passed, and nothing is ever deleted recursively: a failed copy leaves its private staging folder in place and names it, and only an empty folder this run just made is removed (with a plain rmdir).
export const LANE_NEW_MESSAGES = Object.freeze({
  USAGE_NEW: 'Usage: pots lane new <name> --task <file> [--folder <lanes folder>] [--source <folder>] [--writer <model>] [--advisor <model> | --no-advisor] [--credit-first | --no-credit-first] [--warn-cost <dollars>] [--max-cost <dollars>] [--max-time <time>] [--dry-run] [--details]. See docs/lane-starter.md.',
  NAME_TAKEN: 'There is already a lane called <name>. Next: pick another name, or take the old one off the list with pots lane close <name>.',
  NO_LANES_FOLDER: "No lanes folder is set, so no lane was started. Next: add --folder <a folder for this project's lanes>. It is remembered for next time.",
  FOLDER_EXISTS: 'The folder <work folder> already exists, so no lane was started and nothing in it was touched. Next: pick another lane name, or move that folder yourself.',
  TASK_UNREADABLE: 'The task file <file> could not be read (it must be a text file of at most 64 KB). No lane was started.',
  MODELS_UNREADABLE: "Pi on the Side could not read OMP's model list, so no lane was started. Next: run omp models in a terminal to see why, then try again.",
  MODEL_MISSING: "OMP does not list the <writer|advisor> model <model>, so no lane was started. Models OMP lists that look close: <up to 3, or \"none\">. Next: pick one from omp models, or leave it out to use OMP's own <default|advisor> model.",
  NO_DEFAULT_MODEL: 'OMP has no <default|advisor> model set and none was given, so no lane was started. Next: add --writer <model> (or --advisor <model>, or --no-advisor).',
  SETUP_BUSY_NEW: 'Another Pi on the Side setup is running right now, so no lane was started. Next: wait a minute and run the same command again.',
  SESSION_NOT_FOUND: 'OMP did not save a new session for the lane, so no lane was started.<OMP result> <cleanup sentence> Next: run omp in a terminal to see what OMP says, then start again.',
  SESSION_NOT_USED: 'The lane could not start: OMP saved a session, but it was not used.<OMP result> <cleanup sentence> Next: run omp in a terminal to see what OMP says, then start again.',
  NOT_READY: 'Lane <name> was set up and its window was started. Pi on the Side could not confirm within a minute that OMP is ready, so the task was not sent. Run pots lane list to see if the lane is running. Next: when the window shows OMP waiting, send it with: pots lane send <name> "<first message>"',
  WINDOW_FAILED: 'Lane <name> was set up, but its window could not be opened, so it is not running and the task was not sent.<credit> Next: open a PowerShell window yourself and run pots lane restore <name> there, then send the task with: pots lane send <name> "<first message>"',
  ROMS: 'Pi on the Side does not create lanes in or copy from a folder named ROMS, so no lane was started.',
  ROMS_INSIDE: 'The folder <source> holds a folder named ROMS, and Pi on the Side never copies one, so no lane was started. Next: pick a --source that has no folder named ROMS in it.',
  TOO_BIG: 'The folder <source> is too big to copy for a lane (more than 50,000 files or 20 GB). No lane was started.',
});

// ---- Texts -------------------------------------------------------------------------------------------------------------
export const DEFAULT_RULES = `# Lane rules

These rules come from Pi on the Side. Your owner can change them.

- Work only inside your working folder, unless the task names another place.
- Do the whole task without stopping to ask questions. Never use a tool or form that waits for a person to answer. If something is unclear, choose the safer option and say in your report what you chose.
- Never claim that a test passed unless you ran it and saw it pass.
- When you are done, write a short report: what you changed, what you checked, what you did not do, and anything your owner must decide.
`;
const FIXED_ADVISOR_BULLET = '- An advisor may review your turns and add notes to this session. You cannot ask the advisor anything; its notes simply arrive. When a note reaches you, answer it in your work: fix what it points out, or say in one or two sentences why no change is needed.\n';
const fixedRules = (advisorOn, credit) => `# How to finish (added by Pi on the Side)\n\n${advisorOn ? FIXED_ADVISOR_BULLET : ''}${credit ? '- Never print or save environment variables; they can hold secrets.\n' : ''}- When the whole task is done and your report is written, end your final reply with this line on its own, exactly as written: ${ADVISOR_FINISH_LINE}\n- Only write that line when you are really finished.${advisorOn ? ' If notes arrive after it, Pi on the Side will ask you to answer them; then end with LANE-FINISHED again.' : ''}\n`;
export const firstMessage = (name, state) => `Pi on the Side task for lane ${name}. Read the task file ${path.join(starterFolder(state), 'task.md')} and carry it out. That file is your task; you may read it even though it is outside your working folder. Your lane rules were given to you when the lane started. When everything is done and your report is written, end your final reply with the line ${ADVISOR_FINISH_LINE} on its own.`;
export const followUpText = count => `Pi on the Side follow-up: the advisor added ${count} note(s) to this session after your last reply. Read every advisor note that came after your last ${ADVISOR_FINISH_LINE} line. For each one, either fix what it points out or say in one or two sentences why no change is needed. Then update your report so it lists each note and what you did about it. When you are done, end your final reply with the line ${ADVISOR_FINISH_LINE} on its own.`;
const fill = (text, values) => Object.entries(values).reduce((out, [key, value]) => out.replaceAll(`<${key}>`, value), text);

// ---- Settings -----------------------------------------------------------------------------------------------------------
const SELECTOR = /^[a-zA-Z0-9_.:/+@-]{1,240}$/;
const DEFAULT_SETTINGS = Object.freeze({ version: 1, lanesFolder: '', writer: '', advisor: '', advisorFollowUps: 2, warnCost: '', maxCost: '', maxTime: '' });
const LIMIT_SETTING = { warnCost: ['--warn-cost', /^\d+(\.\d+)?$/], maxCost: ['--max-cost', /^\d+(\.\d+)?$/], maxTime: ['--max-time', /^\d+[smh]?$/] };
const stop = (text, code = 1) => Object.assign(new Error(text), { stop: true, code });
const folders = root => ({ folder: path.join(root, 'lane-starter'), settingsFile: path.join(root, 'lane-starter', 'settings.json'), rulesFile: path.join(root, 'lane-starter', 'rules.md') });
const readsAsText = bytes => { try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; } };

// A path with any segment named ROMS is refused: first by its own text, before the disk is touched, then again after links are resolved
// (the deepest folder that exists is resolved; the rest is appended).
const namesRoms = text => text.split(/[\\/]+/).some(part => part.toLowerCase() === 'roms');
async function hasRoms(target) {
  const shown = path.resolve(target);
  if (namesRoms(shown)) return true;
  let existing = shown; const rest = [];
  while (!await exists(existing)) { rest.unshift(path.basename(existing)); const up = path.dirname(existing); if (up === existing) break; existing = up; }
  return namesRoms(path.join(await fs.realpath(existing).catch(() => existing), ...rest));
}

function checkSettings(value, file, root) {
  const bad = (key, why) => stop(`The lane starter settings in ${file} are not valid (${key}: ${why}), so no lane was started. Next: fix that line, or delete the file to get the defaults back.`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('file', 'it must be a JSON object');
  for (const key of Object.keys(value)) if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw bad(key, 'this setting does not exist');
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(value, key)) throw bad(key, 'it is missing');
    const item = value[key];
    if (key === 'version') { if (item !== 1) throw bad(key, 'it must be 1'); continue; }
    if (key === 'advisorFollowUps') { if (!Number.isSafeInteger(item) || item < 0 || item > MAX_FOLLOW_UPS) throw bad(key, `use a whole number from 0 to ${MAX_FOLLOW_UPS}`); continue; }
    if (typeof item !== 'string') throw bad(key, 'it must be text');
    if (item === '') continue;
    if (key === 'lanesFolder') { if (!path.isAbsolute(item)) throw bad(key, 'use a full folder path'); if (inside(path.resolve(item), root)) throw bad(key, 'it must not be inside the Pi on the Side install folder'); }
    else if (key === 'writer') { if (!SELECTOR.test(item)) throw bad(key, 'use a model name exactly as omp models lists it'); }
    else if (key === 'advisor') { if (item !== 'off' && !SELECTOR.test(item)) throw bad(key, 'use a model name as omp models lists it, or off'); }
    else if (!LIMIT_SETTING[key][1].test(item)) throw bad(key, 'use a number such as ' + (key === 'maxTime' ? '2h' : '5'));
  }
  return value;
}

// The settings and rules, or the defaults when the files are not there yet (`missing`). Never writes.
export async function readStarterSettings(root) {
  const where = folders(root);
  let settings = { ...DEFAULT_SETTINGS }, rules = DEFAULT_RULES, missing = false;
  try { settings = checkSettings(await readJson(where.settingsFile, 65536), where.settingsFile, root); }
  catch (error) { if (error?.stop) throw error; if (error?.code !== 'ENOENT') throw stop(`The lane starter settings in ${where.settingsFile} could not be read, so no lane was started. Next: fix that file, or delete it to get the defaults back.`); missing = true; }
  try { await plain(where.rulesFile); const text = readsAsText(await fs.readFile(where.rulesFile)); if (text === null || Buffer.byteLength(text) > 65536) throw new Error('rules'); rules = text; }
  catch (error) { if (error?.code !== 'ENOENT') throw stop(`The lane rules in ${where.rulesFile} could not be read (they must be a text file of at most 64 KB), so no lane was started. Next: fix that file, or delete it to get the default rules back.`); missing = true; }
  return { settings, rules, missing, ...where };
}
// A file that exists is never overwritten.
async function createStarterFiles(root, found, deps) {
  await fs.mkdir(found.folder, { recursive: true });
  const made = [];
  if (!await exists(found.settingsFile)) { await writeJson(found.settingsFile, DEFAULT_SETTINGS, true).catch(error => { if (error?.code !== 'EEXIST') throw error; }); made.push(found.settingsFile); }
  if (!await exists(found.rulesFile)) { await fs.writeFile(found.rulesFile, DEFAULT_RULES, { flag: 'wx', mode: 0o600 }).catch(error => { if (error?.code !== 'EEXIST') throw error; }); made.push(found.rulesFile); }
  for (const file of made) await deps.permissions?.protect?.(file, false).catch(() => {});
}
// Fills in lanesFolder once, only when the settings file is missing or has no folder. The file's bytes are compared again right before the replacement and nothing is written if they changed.
// A save made in the last instant between that look and the replacement can still be lost; a missing file is created with a link, so it never replaces one that appeared meanwhile.
async function rememberLanesFolder(root, lanesFolder) {
  const { settingsFile } = folders(root); let bytes = null;
  try { await plain(settingsFile); bytes = await fs.readFile(settingsFile); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  const current = bytes ? checkSettings(JSON.parse(bytes.toString('utf8')), settingsFile, root) : DEFAULT_SETTINGS;
  if (current.lanesFolder) return false;
  const again = await fs.readFile(settingsFile).catch(() => null);
  if (bytes ? !again?.equals(bytes) : again) return false;
  await writeJson(settingsFile, { ...current, lanesFolder }, !bytes);
  return true;
}

// ---- Models --------------------------------------------------------------------------------------------------------------
export const defaultRun = (executable, args, { cwd, input, timeout = 20000, env = process.env } = {}) => new Promise((resolve, reject) => {
  const child = spawn(executable, args, { cwd, windowsHide: true, shell: false, env: withoutControllerSecret(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], err = []; let size = 0, finished = false;
  const done = (fn, value) => { if (finished) return; finished = true; clearTimeout(timer); fn(value); };
  const timer = setTimeout(() => { child.kill(); done(reject, new Error('timed out')); }, timeout);
  child.stdout.on('data', chunk => { size += chunk.length; if (size > 4 * 1048576) { child.kill(); done(reject, new Error('too much output')); } else out.push(chunk); });
  child.stderr.on('data', chunk => { if (err.length < 64) err.push(chunk); });
  child.on('error', error => done(reject, error));
  child.on('close', code => done(resolve, { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  child.stdin.on('error', () => {});
  child.stdin.end(input ?? '');
});

// Read-only: the chat models OMP lists and its model roles. Anything unreadable stops the command (there is no built-in list).
export async function readOmpModels(executable, run = defaultRun) {
  try {
    const listed = await run(executable, ['models', '--json']), roles = await run(executable, ['config', 'get', 'modelRoles', '--json']);
    if (listed.code !== 0 || roles.code !== 0) throw new Error('omp');
    const models = new Map(), rows = JSON.parse(listed.stdout).models ?? [];
    for (const row of rows) if (row?.kind === 'chat' && typeof row.selector === 'string' && SELECTOR.test(row.selector)) models.set(row.selector, String(row.id ?? ''));
    const answer = JSON.parse(roles.stdout);
    if (!models.size || answer.key !== 'modelRoles' || !answer.value || typeof answer.value !== 'object' || Array.isArray(answer.value) || Object.keys(answer.value).length > 64 ||
        Object.entries(answer.value).some(([key, value]) => !/^[a-zA-Z0-9_-]{1,64}$/.test(key) || (value !== '' && !(typeof value === 'string' && SELECTOR.test(value))))) throw new Error('omp');
    return { models, roles: answer.value, cheapest: cheapestAnthropic(rows) };
  } catch { throw stop(LANE_NEW_MESSAGES.MODELS_UNREADABLE); }
}

const closeTo = (typed, models) => {
  const part = typed.split('/').at(-1).toLowerCase();
  const found = [...models].filter(([, id]) => part && id.toLowerCase().includes(part)).map(([selector]) => selector).sort().slice(0, 3);
  return found.length ? found.join(', ') : 'none';
};
// writer: --writer, else the setting, else OMP's default role. advisor: --no-advisor or the setting off, else --advisor, the setting, OMP's advisor role.
export function pickModels({ read, settings, flags }) {
  const check = (kind, wanted, role) => {
    if (!wanted) throw stop(fill(LANE_NEW_MESSAGES.NO_DEFAULT_MODEL, { 'default|advisor': role }));
    if (!read.models.has(wanted)) throw stop(fill(LANE_NEW_MESSAGES.MODEL_MISSING, { 'writer|advisor': kind, model: wanted, 'up to 3, or "none"': closeTo(wanted, read.models), 'default|advisor': role }));
    return wanted;
  };
  const writer = check('writer', flags.writer || settings.writer || read.roles.default, 'default');
  if (flags.noAdvisor || (settings.advisor === 'off' && !flags.advisor)) return { writer, advisor: { mode: 'off', chosen: '' } };
  return { writer, advisor: { mode: 'on', chosen: check('advisor', flags.advisor || settings.advisor || read.roles.advisor, 'advisor') } };
}

// The per-lane OMP overlay (--config): the advisor switch and, with an advisor, the whole role record with only `advisor` replaced.
// A lane on the credit gets the role record also with the advisor off, because the api profile has no roles of its own.
export function overlayText(name, advisor, roles, credit = false) {
  const head = `# Written by Pi on the Side for lane ${name}. Do not edit; start a new lane to change it.\nadvisor:\n  enabled: ${advisor.mode === 'on'}\n`;
  if (advisor.mode === 'off' && !credit) return head;
  const all = advisor.mode === 'on' ? { ...roles, advisor: advisor.chosen } : roles;
  return Object.keys(all).length ? head + 'modelRoles:\n' + Object.entries(all).map(([key, value]) => `  ${key}: "${value}"\n`).join('') : head;
}

// The extra OMP arguments for a lane with a starter record (every start and restore); none for any other lane.
export async function starterArgs(stateRoot) {
  const record = await readStarterRecord(stateRoot);
  if (!record) return [];
  const where = starterFolder(stateRoot);
  return [`--append-system-prompt=${path.join(where, 'rules.md')}`, `--config=${path.join(where, 'omp-overlay.yml')}`, ...(record.advisor.mode === 'on' ? ['--advisor'] : [])];
}

// ---- The command ------------------------------------------------------------------------------------------------------------
const VALUE_FLAGS = { '--task': 'task', '--folder': 'folder', '--source': 'source', '--writer': 'writer', '--advisor': 'advisor', '--warn-cost': 'warnCost', '--max-cost': 'maxCost', '--max-time': 'maxTime' };
const BOOL_FLAGS = { '--no-advisor': 'noAdvisor', '--credit-first': 'creditFirst', '--no-credit-first': 'noCreditFirst', '--dry-run': 'dryRun', '--details': 'details', '--settings': 'settings' };
function parseFlags(argv) {
  const flags = {}; let name;
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (Object.hasOwn(VALUE_FLAGS, item)) { const key = VALUE_FLAGS[item]; if (Object.hasOwn(flags, key) || !argv[i + 1] || argv[i + 1].startsWith('--')) return null; flags[key] = argv[++i]; }
    else if (Object.hasOwn(BOOL_FLAGS, item)) { const key = BOOL_FLAGS[item]; if (Object.hasOwn(flags, key)) return null; flags[key] = true; }
    else if (!item.startsWith('--') && name === undefined) name = item;
    else return null;
  }
  if ((flags.advisor && flags.noAdvisor) || (flags.creditFirst && flags.noCreditFirst)) return null;
  if (flags.settings) return name === undefined && Object.keys(flags).length === 1 ? flags : null;
  if (name === undefined || !flags.task) return null;
  return { ...flags, name };
}

// The window runs `start ... --no-update`: a start that finds a newer release switches to it and ends without launching OMP, which would leave this lane with no OMP (docs/update.md).
// With `restore` (a lane name) the window runs `lane restore <name>` instead: `pots lane restore --window` uses this.
// The helper PowerShell only starts the window and ends; it answers true when it ended cleanly, false when it failed to start the window (or took more than 30 seconds). It never rejects.
// With `credit` the helper (always Windows PowerShell 5.1) reads the saved key into this window's environment, with the api profile; if it cannot, it opens no window and answers false.
const OPEN_WINDOW = "$ErrorActionPreference='Stop'; " + `if ($env:POTS_CREDIT -eq '1') { ${keyScript('exit 3', 'exit 3')} $env:ANTHROPIC_API_KEY = $k; $env:OMP_PROFILE = '${CREDIT_PROFILE}' }; ` + "$h=@('start',$env:POTS_STATE,'--confirm-offline','--no-update'); if ($env:POTS_RESTORE) { $h=@('lane','restore',$env:POTS_RESTORE) }; $a=@($env:POTS_CLI)+$h+@($env:POTS_LIMITS -split ' ' | Where-Object { $_ }); $q=[string][char]34; Start-Process -FilePath $env:POTS_NODE -ArgumentList ($a | ForEach-Object { $q+$_+$q }) -WindowStyle Normal";
export const openLaneWindow = ({ node, cli, state = '', restore = '', limits, env, credit = false, spawnFn = spawn }) => new Promise(resolve => {
  const system = env.SystemRoot || env.SYSTEMROOT;
  const helper = spawnFn(system ? powerShellExe(system) : 'powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(OPEN_WINDOW, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: 'ignore', timeout: 30000, env: { ...withoutControllerSecret(env), POTS_NODE: node, POTS_CLI: cli, POTS_STATE: state, POTS_RESTORE: restore, POTS_LIMITS: limits.join(' '), POTS_CREDIT: credit ? '1' : '' } });
  helper.once('error', () => resolve(false));
  helper.once('exit', code => resolve(code === 0));
});

const MAX_TASK = 65536, MAX_FILES = 50000, MAX_BYTES = 20 * 1024 ** 3, EXCLUDED = '.git';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
// `host` comes from cli.mjs: the install folder, the launcher, store and queue helpers, the limit check and the plain words for any other error.
export async function newLane(argv, deps, host) {
  const flags = parseFlags(argv);
  if (!flags) { deps.stderr(LANE_NEW_MESSAGES.USAGE_NEW); return 2; }
  const env = deps.env ?? process.env, left = []; let acted = false, opening;
  try {
    if (host.insideLane()) throw stop(LANE_WRITE_REFUSED);
    const found = await readStarterSettings(host.root), { settings } = found;
    if (flags.settings) return showSettings(found, deps, host, env);
    // 1. Checks. Nothing is written until all of them pass.
    if (!NAME.test(flags.name)) throw stop(BAD_LANE_NAME);
    const registry = path.join(host.root, 'connections');
    const listed = (await exists(path.join(registry, 'connections.json'))) ? (await readConnections(registry)).connections : [];
    if (listed.some(row => row.name === flags.name) || await savedLaneState(registry, flags.name)) throw stop(fill(LANE_NEW_MESSAGES.NAME_TAKEN, { name: flags.name }));
    const taskFile = path.resolve(flags.task);
    const lanes = flags.folder ?? settings.lanesFolder;
    if (!lanes) throw stop(LANE_NEW_MESSAGES.NO_LANES_FOLDER);
    if (!path.isAbsolute(lanes)) throw stop(`The lanes folder ${lanes} is not a full folder path, so no lane was started. Next: use the full path, starting with the drive letter.`);
    const lanesFolder = path.resolve(lanes), work = path.join(lanesFolder, flags.name);
    if (inside(lanesFolder, host.root)) throw stop(`The lanes folder ${lanesFolder} is inside the Pi on the Side install folder, so no lane was started. Next: pick a folder for your project's lanes somewhere else.`);
    for (const item of [lanesFolder, work, taskFile, ...(flags.source ? [path.resolve(flags.source)] : [])]) if (await hasRoms(item)) throw stop(LANE_NEW_MESSAGES.ROMS);
    const task = await readTask(taskFile); // only after the ROMS check: a task file under a ROMS folder is never opened
    if (!await exists(lanesFolder) && !await exists(path.dirname(lanesFolder))) throw stop(`The lanes folder ${lanesFolder} and the folder around it do not exist, so no lane was started. Next: make the folder around it first, or pick another lanes folder.`);
    if (await fs.lstat(work).then(() => true, () => false)) throw stop(fill(LANE_NEW_MESSAGES.FOLDER_EXISTS, { 'work folder': work }));
    const source = flags.source ? path.resolve(flags.source) : '';
    if (source) {
      if (!(await fs.stat(source).then(stat => stat.isDirectory(), () => false))) throw stop(`The source folder ${source} is not a folder, so no lane was started. Next: fix the --source path.`);
      if (path.basename(source) === EXCLUDED) throw stop(`The source folder ${source} is named ${EXCLUDED}, which Pi on the Side never copies, so no lane was started. Next: pick another --source.`);
      if (same(source, lanesFolder) || inside(source, work)) throw stop(`The source folder ${source} is the lanes folder or inside the new lane folder, so no lane was started. Next: pick another --source.`);
    }
    const omp = await (deps.locate ?? (() => locateOmp(env)))();
    if (!omp) throw stop(LANE_NEW_MESSAGES.MODELS_UNREADABLE);
    const run = deps.laneRun ?? defaultRun, read = await readOmpModels(omp, run);
    const chosen = pickModels({ read, settings, flags });
    const limitFlags = Object.entries(LIMIT_SETTING).flatMap(([key, [flag]]) => (flags[key] ?? settings[key]) ? [flag, flags[key] ?? settings[key]] : []);
    host.laneLimits(limitFlags);
    const limitWords = limitFlags.length ? limitFlags.filter((_, i) => i % 2 === 0).map((flag, i) => `${flag} ${limitFlags[2 * i + 1]}`).join(', ') : 'none';
    const followUps = settings.advisorFollowUps;
    const shownAdvisor = chosen.advisor.mode === 'on' ? chosen.advisor.chosen : 'off';
    const pinNote = async () => {
      // One line, never blocking: OMP's advisor list pins another model than the one chosen here. Anything unreadable gives no line.
      const pinned = chosen.advisor.mode === 'on' ? await pinnedAdvisor({ env, home: deps.home, run, executable: omp }).catch(() => null) : null;
      return pinned && pinned.model !== chosen.advisor.chosen ? [`Note: OMP's advisor list pins the advisor "${pinned.name}" to ${pinned.model}, so OMP may use that model instead. Next: run pots doctor --fix-advisor to see the change.`] : [];
    };
    const plan = await creditPlan({ root: host.root, flags, chosen, platform: deps.platform ?? process.platform });
    if (flags.dryRun) {
      deps.stdout(['Dry run: nothing was created and no model was called.', `Lane ${flags.name} would start in ${work} (${source ? `a copy of ${source}` : 'empty'}).`, `  Writer:  ${chosen.writer}`, `  Advisor: ${shownAdvisor}`, ...await pinNote(),
        ...(plan ? [plan.skip ? `  Billing: ${plan.skip.line}` : '  Credit first: on (your saved key is tried with one small request when the lane starts; that does not show your credit balance)'] : []), `  Limits:  ${limitWords}`,
        `Starting it makes one short model call on ${chosen.writer} to create the session${plan ? ' (on your normal login)' : ''}, then sends your task.`].join('\n'));
      return 0;
    }
    // The one tiny credit request is made here, before the lock, so a network wait never sits under it.
    let billing = plan && (plan.skip ?? await checkCredit({ model: read.cheapest, run: deps.creditRun, env }));
    // 2. Actions, under setup.lock, so the assistant adapter cannot bind the new session first under an automatic name.
    const lockFile = path.join(host.root, 'setup.lock'); let lock;
    try { lock = await acquireLock(lockFile); } catch (error) { if (error.code === 'EEXIST') throw stop(LANE_NEW_MESSAGES.SETUP_BUSY_NEW); throw error; }
    let row, savedFolder = false, sessionFile, madeLanes = false; acted = true;
    try {
      if (!await exists(lanesFolder)) { await fs.mkdir(lanesFolder); madeLanes = true; }
      // Nothing is deleted recursively: a failed copy leaves its staging folder and says so.
      await stageFolder(source, `${work}.starting-${crypto.randomBytes(6).toString('hex')}`, work, left);
      left.push(`the lane folder ${work}`);
      const sessionId = crypto.randomUUID(), began = (deps.now ?? Date.now)() - 2000;
      // The call is one word of output, so it runs with the advisor off (the lane's own overlay does not exist yet): an advisor there only costs money and leaves a record that is not the lane's.
      const noAdvisor = path.join(host.root, `create-${crypto.randomBytes(6).toString('hex')}.yml`);
      await fs.writeFile(noAdvisor, overlayText(flags.name, { mode: 'off', chosen: '' }), { flag: 'wx', mode: 0o600 });
      let created;
      // With credit-first on, this call runs on the normal login, as a lane that falls back does: never on a key or profile the shell happens to have.
      const turnEnv = plan ? planEnv(env) : env, turnRun = (executable, args, options) => run(executable, args, { ...options, env: turnEnv });
      try { created = await turnRun(omp, ['--print', `--config=${noAdvisor}`, `--cwd=${work}`, `--model=${chosen.writer}`, `--session-id=${sessionId}`, '--no-title'], { cwd: work, input: 'Reply with exactly the word ready.', timeout: 120000 }).catch(error => ({ code: -1, timedOut: error?.message === 'timed out' })); }
      finally { await unlinkRetry(noAdvisor); }
      // The folder OMP itself reports follows that call's OMP_PROFILE and PI_CODING_AGENT_DIR; the old guess is used only when OMP cannot say.
      const agent = (await findAgentFolder({ env: turnEnv, home: deps.home, run: turnRun, executable: omp }).catch(() => ({}))).folder || env.PI_CODING_AGENT_DIR || path.join(deps.home, '.omp/agent');
      const sessions = (await discoverSessions([path.join(agent, 'sessions')]).catch(() => [])), byId = sessions.filter(item => item.sessionId === sessionId);
      const byFolder = sessions.filter(item => same(item.cwd, work) && item.time >= began), picked = byId.length ? byId : byFolder;
      // The OMP call must have worked, and the session must be provably this run's: the id asked for, or the one session in the folder made a moment ago.
      if (created.code !== 0 || picked.length !== 1) {
        for (const item of picked) left.push(`the OMP session ${item.sessionId} (OMP keeps it; it was not connected to a lane)`);
        throw stop(fill(picked.length ? LANE_NEW_MESSAGES.SESSION_NOT_USED : LANE_NEW_MESSAGES.SESSION_NOT_FOUND, { 'OMP result': ompResult(created), 'cleanup sentence': undone(left) }));
      }
      sessionFile = picked[0].file;
      left.push(`the new OMP session ${picked[0].sessionId} (OMP keeps it; it is not on the lane list)`);
      row = await connectNewSession({ root: host.root, connectionsFolder: registry, credentialFile: path.join(host.root, 'credentials', 'controller.json'), executable: omp, detect: deps.detect, name: flags.name, sessionFile, lock });
      opening = row.stateFolder;
      left.push(`the lane's saved state ${row.stateFolder}, its launcher ${path.dirname(row.launcher)} and its starter files ${starterFolder(row.stateFolder)}`);
      try { await writeStarterFiles({ row, name: flags.name, work, chosen, followUps, rules: found.rules, roles: read.roles, task, credit: billing?.use === true }); }
      catch (error) {
        // The record is written last, so a lane without it is not started with the rules and is not a lane Pi on the Side can run as started here.
        await clearStarting(row.stateFolder).catch(() => {});
        const off = await closeConnection(registry, flags.name).then(() => true, () => false);
        left.push(off ? `lane ${flags.name} was taken off the list again, but its saved state keeps the name, so use another lane name` : `lane ${flags.name} may still be on your list without its starter files (that could not be confirmed); do not use it, and use another lane name; ask Pi on the Side to close it later with pots lane close ${flags.name} (it may refuse if it is your only lane)`);
        throw error;
      }
      // The lane is made. The default settings and rules files (for the next lane) and the remembered lanes folder come last, so a start that failed leaves none of them.
      await createStarterFiles(host.root, found, deps).catch(() => {});
      if (flags.folder && !settings.lanesFolder) savedFolder = await rememberLanesFolder(host.root, lanesFolder).catch(() => false);
    } catch (error) {
      if (madeLanes && !left.length) await fs.rmdir(lanesFolder).catch(() => left.push(`the lanes folder ${lanesFolder} (this run made it and could not remove it; it is still there)`));
      throw error;
    } finally { await lock.close().catch(() => {}); await unlinkRetry(lockFile); }
    left.length = 0; acted = false;
    // 3. The window, then the first task.
    const limits = limitFlags;
    // The log line is written just before the window opens. A lane that fell back from the credit gets an environment without the api profile and key, even when the shell had them;
    // with credit-first off (or --no-credit-first) the shell's environment is kept.
    billing = await logCredit(host.root, flags.name, billing, new Date((deps.now ?? Date.now)()));
    const opened = await (deps.laneOpen ?? openLaneWindow)({ node: process.execPath, cli: host.cli, state: row.stateFolder, limits, env: billing && !billing.use ? planEnv(env) : env, credit: billing?.use === true });
    const first = firstMessage(flags.name, row.stateFolder), store = await host.storeFor(row.stateFolder);
    if (!opened) {
      if (billing?.use) await appendCreditLog(host.root, flags.name, `${NOT_STARTED}: the window could not be opened`, new Date((deps.now ?? Date.now)()));
      deps.stderr(fill(LANE_NEW_MESSAGES.WINDOW_FAILED, { name: flags.name, 'first message': first, credit: billing?.use ? ' The window reads your saved API key first; pots credit status shows whether it can. Restoring uses your normal login, not the credit.' : '' }));
      return 3;
    }
    if (!await waitReady(store, deps)) { deps.stderr(fill(LANE_NEW_MESSAGES.NOT_READY, { name: flags.name, 'first message': first })); return 3; }
    const started = await (deps.laneStartTask ?? startLaneTask)({ store, model: chosen.writer, enqueue: () => host.queue(store, first), env: host.writeEnv,
      tries: deps.modelTries, retryDelayMs: deps.modelRetryMs, modelWaitMs: deps.modelWaitMs, modelPollMs: deps.modelPollMs });
    if (!started.started) { deps.stderr(`Lane ${flags.name} was set up and its window opened, but OMP did not confirm the writer model ${chosen.writer}, so the task was not sent. Next: when the window shows OMP waiting, send it with: pots lane send ${flags.name} "${first}"`); return 1; }
    deps.stdout([`Lane ${flags.name} started and is working on your task.`, ...(row.retired?.length ? [`  The lane list was full, so ${row.retired.length === 1 ? 'one idle lane was' : `${row.retired.length} idle lanes were`} taken off it. Saved sessions were not touched. Bring one back with: pots lane restore <lane-name>`] : []), `  Folder:  ${work}`, `  Writer:  ${chosen.writer}`, `  Advisor: ${shownAdvisor}`, ...(billing ? [`  Billing: ${billing.line}`, '  Session: created with one short call on your normal login'] : []), ...await pinNote(),
      ...(flags.details ? [`  State folder: ${row.stateFolder}`, `  Session file: ${sessionFile}`, `  Rules file:   ${path.join(starterFolder(row.stateFolder), 'rules.md')}`, `  OMP arguments: ${(await starterArgs(row.stateFolder)).join(' ')}`] : []),
      ...(savedFolder ? [`  Saved ${lanesFolder} as your lanes folder for next time.`] : flags.folder && !settings.lanesFolder ? [`  ${lanesFolder} was not saved as your lanes folder (the settings file changed or could not be read). Add --folder next time.`] : []), `Watch it with: pots lane state ${flags.name}`].join('\n'));
    return 0;
  } catch (error) {
    const text = error?.stop ? error.message : host.describe(error);
    deps.stderr(acted && !/Nothing was left behind|Left behind:/.test(text) ? `${text} ${undone(left)}` : text);
    return error?.stop ? error.code : 1;
  } finally {
    // Whatever happened, this command is no longer opening the lane (the lane's own window keeps its own note).
    if (opening) await clearStarting(opening).catch(() => {});
  }
}
// After a failure that came after the lane folder was published, nothing in it is deleted (a link swapped into it could make that delete somebody else's file), so the message names what stays.
const undone = left => left.length ? `Left behind: ${left.join('; ')}. Pi on the Side did not remove ${left.length === 1 ? 'it' : 'them'}. To start again, use another lane name.` : 'Nothing was left behind.';
// What is known about the OMP call, in words chosen here. What OMP wrote is never shown: it can hold keys or login lines.
const ompResult = created => created.code === 0 ? '' : created.timedOut ? ' OMP did not finish within 2 minutes.' : Number.isSafeInteger(created.code) && created.code > 0 ? ` OMP stopped with exit code ${created.code}.` : ' OMP did not finish normally.';

async function readTask(file) {
  try {
    await plain(file);
    const bytes = await fs.readFile(file);
    if (!bytes.length || bytes.length > MAX_TASK || readsAsText(bytes) === null) throw new Error('task');
    return bytes;
  } catch { throw stop(fill(LANE_NEW_MESSAGES.TASK_UNREADABLE, { file })); }
}

// The folder for the lane. It is made under a name only this run uses, with a plain mkdir (a folder that is already there is an error and is never touched), filled,
// and renamed into place. A failure leaves the staging folder where it is and names it; only an empty one is removed, with a plain rmdir. Pi on the Side never deletes anything inside it.
async function stageFolder(source, staging, work, left) {
  await fs.mkdir(staging);
  try {
    if (source) await copyInto(source, staging);
    await fs.rename(staging, work);
  } catch (error) { await fs.rmdir(staging).catch(() => left.push(`the private staging folder ${staging} (Pi on the Side made it for the copy; it is safe for you to look at and delete yourself)`)); throw error; }
}

// Copies --source (never .git, links or junctions) into the folder this run made. A folder named ROMS anywhere inside stops the copy before it goes in; a file with that name is copied.
async function copyInto(source, target) {
  let files = 0, bytes = 0;
  const big = () => stop(fill(LANE_NEW_MESSAGES.TOO_BIG, { source }));
  try {
    // The target is the empty folder this run just made, so nothing there can be overwritten (force: false would keep it anyway). errorOnExist would refuse the target itself.
    await fs.cp(source, target, { recursive: true, force: false, filter: async item => {
      if (path.basename(item) === EXCLUDED) return false;
      const stat = await fs.lstat(item);
      if (stat.isSymbolicLink()) return false;
      if (stat.isDirectory() && path.basename(item).toLowerCase() === 'roms') throw stop(fill(LANE_NEW_MESSAGES.ROMS_INSIDE, { source }));
      if (++files > MAX_FILES || (bytes += stat.isFile() ? stat.size : 0) > MAX_BYTES) throw big();
      return true;
    } });
  } catch (error) { if (error?.stop) throw error; throw stop(`The folder ${source} could not be copied (${error?.code ?? 'copy failed'}), so no lane was started. Next: check that you can read every file in it, or start without --source.`); }
}

// The lane's own files, each written under a temporary name and renamed.
async function writeStarterFiles({ row, name, work, chosen, followUps, rules, roles, task, credit }) {
  const where = starterFolder(row.stateFolder), advisorOn = chosen.advisor.mode === 'on';
  await fs.mkdir(where, { recursive: true });
  const record = { version: 1, name, createdAt: new Date().toISOString(), workFolder: work, writer: chosen.writer, advisor: chosen.advisor, followUps, finishLine: ADVISOR_FINISH_LINE };
  const files = { 'rules.md': rules.trimEnd() + '\n\n' + fixedRules(advisorOn, credit), 'omp-overlay.yml': overlayText(name, chosen.advisor, roles, credit), 'record.json': JSON.stringify(record, null, 2) + '\n' }; // the record last: a lane has one only when its files are complete
  const write = async (file, data) => { const temp = path.join(where, `${file}.${crypto.randomUUID()}.tmp`); await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 }); await fs.rename(temp, path.join(where, file)); };
  await write('task.md', task);
  for (const [file, data] of Object.entries(files)) await write(file, data);
}

async function waitReady(store, deps) {
  const deadline = Date.now() + (deps.laneReadyMs ?? 60000);
  for (;;) {
    const row = await (deps.laneDiagnostic ?? readDiagnostic)(store).catch(() => null);
    if (row?.idle === true && row.sessionMatches === true && row.supervisorLockHeld === true) return true;
    if (Date.now() >= deadline) return false;
    await pause(deps.lanePollMs ?? 500);
  }
}

async function showSettings(found, deps, host, env) {
  const { settings } = found, omp = await (deps.locate ?? (() => locateOmp(env)))().catch(() => null);
  const credit = (deps.platform ?? process.platform) !== 'win32' ? 'not available on this system' : await readCreditFirst(host.root).then(on => on === null ? 'could not be read' : on ? 'on' : 'off');
  let roles = {};
  if (omp && (!settings.writer || !settings.advisor)) roles = (await readOmpModels(omp, deps.laneRun ?? defaultRun).catch(() => ({ roles: {} }))).roles;
  const now = (role) => roles[role] || 'not set';
  const limits = Object.entries(LIMIT_SETTING).filter(([key]) => settings[key]).map(([key, [flag]]) => `${flag} ${settings[key]}`).join(', ') || 'none';
  deps.stdout([`Lane starter settings (${found.settingsFile}):`, `  Lanes folder:  ${settings.lanesFolder || 'not set'}`, `  Writer:        ${settings.writer || `OMP's default model (${now('default')})`}`,
    `  Advisor:       ${settings.advisor || `OMP's advisor model (${now('advisor')})`}`, `  Advisor follow-ups per task: ${settings.advisorFollowUps}`, `  Limits:        ${limits}`, `  Credit first:  ${credit}`,
    `Lane rules: ${found.rulesFile} (edit it to change what every new lane is told)`, ...(found.missing ? ['These files are created the first time you start a lane. Until then the defaults above apply.'] : [])].join('\n'));
  return 0;
}
