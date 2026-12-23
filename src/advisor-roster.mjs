import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// OMP's advisor list (WATCHDOG.yml in OMP's agent folder). An enabled entry with its own `model:` line always uses that model, so OMP's
// advisor setting (and `pots lane new --advisor`) is ignored. This file only checks that, and, on request, removes that one line.
// It opens the roster and the copies it saved of it. It never opens config.yml, models.yml, any auth file or any other file in OMP's folder.
export const ROSTER_NAMES = Object.freeze(['WATCHDOG.yml', 'WATCHDOG.yaml']);
export const ROSTER_MAX_BYTES = 65536;
const USAGE_DOC = 'docs/lane-advisor.md, "The advisor is not the model I chose"';

const REASONS = {
  both: () => 'both WATCHDOG.yml and WATCHDOG.yaml are there, and Pi on the Side does not know which one OMP uses',
  link: () => 'the file is a link, not a plain file',
  notfile: () => 'it is not a plain file',
  size: () => 'the file is larger than 64 KB',
  read: result => `the file could not be read (${result.detail})`,
  utf8: () => 'the file is not plain UTF-8 text',
  eol: () => 'the file mixes Windows and Unix line endings',
  layout: result => `line ${result.line} uses a layout Pi on the Side does not read`,
  enabled: result => `line ${result.line} has an enabled value other than true or false`,
  noname: result => `the advisor entry on line ${result.line} has no name`,
  many: () => 'more than one turned-on advisor names its own model',
  firstline: result => `the model is on the first line of the advisor's entry (line ${result.line})`,
  agentpath: () => 'OMP did not give one folder path for its agent folder (omp config path)',
  linkdir: result => `the folder ${clean(result.detail, 200)} is a link, so the advisor list may really be in another folder`,
};
const reasonText = result => REASONS[result.reason](result);

export const ROSTER_MESSAGES = Object.freeze({
  USAGE: 'Usage: pots doctor [--fix-advisor [--dry-run | --yes]]. See docs/lane-advisor.md.',
  INSIDE_LANE: "This was run from inside an OMP lane, and a lane may not change OMP's settings, so nothing was changed. Next: run it from a normal PowerShell window.",
  OK_NO_PIN: () => "OMP's advisor list (WATCHDOG.yml) does not pin a model, so OMP's advisor setting is used.",
  OK_SAME: (name, model) => `OMP's advisor list (WATCHDOG.yml) pins the advisor "${name}" to ${model}, the same as OMP's advisor setting. A model you choose with pots lane new --advisor is still not used. Next: run pots doctor --fix-advisor to see the change that allows it.`,
  PINNED: (name, model, role) => `OMP's advisor list (WATCHDOG.yml) makes the advisor "${name}" always use ${model}, so OMP's advisor setting (${role ?? 'not set'}) and pots lane new --advisor are not used. Next: run pots doctor --fix-advisor to see the change.`,
  PINNED_NO_ROLE: (name, model) => `OMP's advisor list (WATCHDOG.yml) makes the advisor "${name}" always use ${model}, so OMP's advisor setting and pots lane new --advisor are not used. (OMP's advisor setting could not be read.) Next: run pots doctor --fix-advisor to see the change.`,
  UNSURE: (file, reason) => `OMP's advisor list (${file}) could not be checked: ${reason}. Next: open it yourself; see ${USAGE_DOC}.`,
  NOTHING_NONE: folder => `Nothing to change: there is no advisor list (WATCHDOG.yml) in ${folder}.`,
  NOTHING_NO_PIN: file => `Nothing to change: OMP's advisor list (${file}) does not pin a model.`,
  REFUSED: (reason, where) => `Nothing was changed: ${reason}.\nNext: open ${where} yourself and follow ${USAGE_DOC}.`,
  PREVIEW: (name, model, roleLine, file, line, text) => `OMP's advisor list pins the advisor "${name}" to ${model}.\n${roleLine}\nFile: ${file}\nThis line would be removed (line ${line}):\n    ${text}\nNothing else in the file changes. A copy of the file is saved next to it first.\nNext: to make this change, run pots doctor --fix-advisor --yes`,
  ROLE_SET: (role, model) => `OMP's advisor setting is ${role}. While this line is there, OMP uses ${model} instead, and a model chosen with pots lane new --advisor is not used either.`,
  ROLE_UNSET: () => 'OMP has no advisor setting, so after the change OMP uses its own default advisor model.',
  ROLE_UNREAD: () => "OMP's advisor setting could not be read, so after the change this advisor uses whatever OMP's advisor setting is.",
  CHECK_BUG: 'Nothing was changed: the change could not be checked, which is a bug in Pi on the Side. Please report it.',
  READ_ONLY: 'Nothing was changed: the file is read-only.',
  CHANGED: 'Nothing was changed: the file changed while it was being checked. Run the command again.',
  CHANGED_LATE: (backup, temp) => `Nothing was changed: the file was changed by something else while the fix was being made, so it was left exactly as it is now. Next: run pots doctor --fix-advisor again. The copy ${backup} was not touched and can be deleted.${temp ? ` A leftover temp file stays and could not be removed: ${temp}. You can delete it.` : ''}`,
  GUESS_NOTE: "OMP was not found, so this folder is only a guess at where OMP keeps its settings.",
  GUESS_REFUSED: "Nothing was changed: OMP was not found, so Pi on the Side cannot be sure which folder OMP uses. Next: make sure omp runs in a terminal, then run the command again.",
  NO_BACKUP: code => `Nothing was changed: a backup file could not be made (${code}).`,
  NO_REPLACE: (code, backup) => `Nothing was changed: the file could not be replaced (${code}). It is as it was. The copy ${backup} can be deleted.`,
  UNCONFIRMED: (file, backup) => `NOT WORKING: the change to ${file} could not be confirmed. The old file is saved as ${backup}.\nNext: open ${file} and check it. To undo, copy ${backup} back over it.`,
  DONE: (name, file, backup, tail) => `Done: removed the model line of the advisor "${name}" from ${file}.\nThe old file is saved as ${backup}.\n${tail} Lanes that are already running keep their advisor; the change applies when a lane or an OMP session starts or is restored.\nTo undo: copy ${backup} back over ${file}.`,
});

// Names and models come from a file Pi on the Side does not own: strip control characters and cut them before printing.
const clean = (value, max = 80) => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max);
const code = error => error?.code ?? 'error';

// ---- OMP's agent folder ------------------------------------------------------------------------------------------------------
const FULL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
export async function findAgentFolder({ env = {}, home, run, executable, fs = fsPromises }) {
  if (executable && run) {
    // OMP says where its agent folder is. One full Windows path (a drive letter or a network share) to a folder, or to a file named exactly config.yml or config.yaml, is believed.
    // Any other answer (a label, several lines, an error, a path without a drive, a path that is not there) is unreadable and no other folder is tried, so a change can never
    // land in a different folder than the one OMP uses.
    try {
      const answer = await run(executable, ['config', 'path'], { timeout: 20000 });
      const line = answer.code === 0 ? String(answer.stdout ?? '').trim() : '';
      if (line && !/[\r\n]/.test(line) && FULL_PATH.test(line)) {
        const stat = await fs.stat(line).catch(() => null);
        if (stat?.isDirectory()) return { folder: line, how: 'omp' };
        if (stat?.isFile() && /^config\.ya?ml$/.test(path.basename(line))) return { folder: path.dirname(line), how: 'omp' };
      }
    } catch { /* an error is an unreadable answer */ }
    return { folder: null, how: 'unreadable' };
  }
  // OMP was not found: the environment or the home folder is only a guess. The check says so; a change is refused.
  if (env.PI_CODING_AGENT_DIR && path.isAbsolute(env.PI_CODING_AGENT_DIR)) return { folder: env.PI_CODING_AGENT_DIR, how: 'env' };
  return { folder: path.join(home, '.omp', 'agent'), how: 'home' };
}

// The first folder from `folder` up to the root that is a link (a symlink or a Windows junction), or null when the whole path is plain.
// A file in a folder reached through a link is really somewhere else, so such a folder is refused.
async function viaLink(fs, folder) {
  for (let dir = path.resolve(folder); ; dir = path.dirname(dir)) {
    if ((await fs.lstat(dir)).isSymbolicLink()) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

// ---- The parser ---------------------------------------------------------------------------------------------------------------
// A small line reader for the plain layout OMP's docs show. It refuses everything else (reason `layout` unless another one fits).
const KEY = /^( *)([A-Za-z][A-Za-z0-9_-]*):(?: +(.*))?$/;
const BOOLEANS = { true: true, True: true, TRUE: true, false: false, False: false, FALSE: false };

// The value of name, enabled or model on one line, or null when it is not a plain one-line scalar.
function scalar(raw) {
  if (raw === undefined || raw === '') return null;
  const first = raw[0];
  if ('{[&*!%@`|>'.includes(first)) return null;
  let value;
  if (first === "'") { const m = /^'((?:[^']|'')*)'(?: +#.*)?$/.exec(raw); if (!m) return null; value = m[1].replaceAll("''", "'"); }
  else if (first === '"') { const m = /^"([^"\\]*)"(?: +#.*)?$/.exec(raw); if (!m) return null; value = m[1]; }
  else { const cut = raw.search(/ #/); value = (cut < 0 ? raw : raw.slice(0, cut)).trim(); if (/: |:$/.test(value) || value.startsWith('#')) return null; }
  return value === '' ? null : value;
}

export function parseRoster(text) {
  const lines = (text.startsWith('\uFEFF') ? text.slice(1) : text).split('\n');
  const last = lines.length - 1, withCr = lines.slice(0, last).filter(line => line.endsWith('\r')).length;
  if (withCr !== 0 && withCr !== last) return { ok: false, reason: 'eol', line: 1 };
  const eol = withCr > 0 ? '\r\n' : '\n';
  const body = lines.map((line, i) => (i < last && withCr ? line.slice(0, -1) : line));
  const refuse = (index, reason = 'layout') => ({ ok: false, reason, line: index + 1 });
  const entries = []; let seenDoc = false, seenAdvisors = false, emptyList = false, itemIndent = -1, keyColumn = 0, item = null, lastKey = null, itemLine = 0;
  const finish = () => { if (item && item.name === undefined) return false; if (item) entries.push({ name: item.name, enabled: item.enabled ?? true, model: item.model ?? null, modelLine: item.modelLine ?? null, itemLine }); item = null; return true; };
  for (let i = 0; i < body.length; i++) {
    const line = body[i];
    if (line.includes('\r')) return refuse(i, 'eol');
    const indent = line.length - line.trimStart().length;
    if (line.slice(0, indent).includes('\t')) return refuse(i);
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!seenAdvisors) {
      if (indent !== 0) return refuse(i);
      if (/^---\s*$/.test(line)) { if (seenDoc) return refuse(i); seenDoc = true; continue; }
      const m = /^advisors:(.*)$/.exec(line);
      if (!m) return refuse(i);
      const rest = /^( +\[\])?( +#.*)?$/.exec(m[1].trimEnd());
      if (!rest) return refuse(i);
      seenAdvisors = true; emptyList = Boolean(rest[1]); continue;
    }
    if (emptyList) return refuse(i);
    if (itemIndent < 0) {
      const m = /^( *)- (?! )/.exec(line);
      if (!m) return refuse(i);
      itemIndent = m[1].length; keyColumn = itemIndent + 2;
    }
    if (indent < itemIndent || (indent > itemIndent && indent < keyColumn)) return refuse(i);
    let keyLine = line;
    if (indent === itemIndent) {
      if (!/^ *- (?! )/.test(line)) return refuse(i);
      if (!finish()) return refuse(itemLine, 'noname');
      item = {}; itemLine = i; lastKey = null;
      keyLine = ' '.repeat(keyColumn) + line.slice(keyColumn);
    } else if (indent > keyColumn) {
      if (lastKey === 'name' || lastKey === 'enabled' || lastKey === 'model') return refuse(i);
      continue; // belongs to the previous key's value
    }
    const key = KEY.exec(keyLine);
    if (!key || key[1].length !== keyColumn) return refuse(i);
    const [, , name, raw] = key;
    if (Object.hasOwn(item.seen ??= {}, name)) return refuse(i);
    item.seen[name] = true; lastKey = name;
    if (name !== 'name' && name !== 'enabled' && name !== 'model') continue;
    const value = scalar(raw?.trimEnd());
    if (value === null) return refuse(i);
    if (name === 'enabled') { if (!Object.hasOwn(BOOLEANS, value)) return refuse(i, 'enabled'); item.enabled = BOOLEANS[value]; }
    else if (name === 'model') { item.model = value; item.modelLine = i; }
    else item.name = value;
  }
  if (!seenAdvisors) return refuse(0);
  if (!finish()) return refuse(itemLine, 'noname');
  return { ok: true, eol, entries, emptyList };
}

// ---- OMP's advisor setting ---------------------------------------------------------------------------------------------------
// `omp config get modelRoles --json` prints { key: 'modelRoles', value: { ... } }: OMP's effective value, so config.yml is never opened.
export async function readAdvisorRole({ run, executable }) {
  try {
    if (!run || !executable) return { ok: false };
    const answer = await run(executable, ['config', 'get', 'modelRoles', '--json'], { timeout: 20000 });
    if (answer.code !== 0) return { ok: false };
    const data = JSON.parse(answer.stdout), roles = data?.value;
    if (data?.key !== 'modelRoles' || !roles || typeof roles !== 'object' || Array.isArray(roles)) return { ok: false };
    const role = roles.advisor;
    if (role === undefined || role === null || role === '') return { ok: true, role: null };
    if (typeof role !== 'string' || role.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(role)) return { ok: false };
    return { ok: true, role };
  } catch { return { ok: false }; }
}

// ---- The check ----------------------------------------------------------------------------------------------------------------
const unsure = (base, reason, extra = {}) => ({ ...base, state: 'unsure', reason, fixable: false, ...extra });

// Reads the one roster file. Never writes.
async function readRoster(deps, folder) {
  const fs = deps.fs ?? fsPromises, base = { folder, file: null, bytes: null, sha256: null, eol: null, entry: null, pinnedCount: 0, fixable: false, reason: null, line: null, role: null };
  if (folder === null) return unsure(base, 'agentpath');
  const found = [];
  for (const name of ROSTER_NAMES) {
    const file = path.join(folder, name);
    try { found.push({ file, stat: await fs.lstat(file) }); }
    catch (error) { if (error?.code !== 'ENOENT') return unsure({ ...base, file }, 'read', { detail: code(error) }); }
  }
  if (!found.length) return { ...base, state: 'none' };
  if (found.length > 1) return unsure(base, 'both');
  const { file, stat } = found[0], at = { ...base, file };
  if (stat.isSymbolicLink()) return unsure(at, 'link');
  let linked;
  try { linked = await viaLink(fs, folder); } catch (error) { return unsure(at, 'read', { detail: code(error) }); }
  if (linked) return unsure(at, 'linkdir', { detail: linked });
  if (!stat.isFile()) return unsure(at, 'notfile');
  if (stat.size > ROSTER_MAX_BYTES) return unsure(at, 'size');
  let bytes;
  try { bytes = await fs.readFile(file); } catch (error) { return unsure(at, 'read', { detail: code(error) }); }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return unsure({ ...at, bytes, sha256 }, 'utf8'); }
  return { ...at, bytes, sha256, mode: stat.mode, text, state: 'parse' };
}

export async function checkAdvisor(deps) {
  const { folder, how } = await findAgentFolder(deps);
  return { ...await checkFolder(deps, folder), guess: how === 'env' || how === 'home' };
}
async function checkFolder(deps, folder) {
  const read = await readRoster(deps, folder);
  if (read.state !== 'parse') return read;
  const { text, ...result } = read, parsed = parseRoster(text);
  if (!parsed.ok) return unsure(result, parsed.reason, { line: parsed.line });
  const pinned = parsed.entries.map((entry, index) => ({ ...entry, index })).filter(entry => entry.enabled && entry.model !== null);
  const done = { ...result, eol: parsed.eol, pinnedCount: pinned.length };
  if (!pinned.length) return { ...done, state: 'no-pin' };
  const entry = pinned[0], role = await readAdvisorRole(deps);
  const pin = { ...done, state: 'pin', entry, role };
  if (pinned.length > 1) return { ...pin, reason: 'many' };
  if (entry.modelLine === entry.itemLine) return { ...pin, reason: 'firstline', line: entry.modelLine + 1 };
  return { ...pin, fixable: true };
}

// ---- Texts --------------------------------------------------------------------------------------------------------------------
export const advisorRows = result => (result.guess && result.state === 'none' ? [{ ok: true, text: 'No advisor list (WATCHDOG.yml) was found.', problem: false }] : rowsOf(result)).map(row => result.guess ? { ...row, text: `${row.text} ${ROSTER_MESSAGES.GUESS_NOTE}` } : row);
function rowsOf(result) {
  const row = (ok, text) => [{ ok, text, problem: false }];
  const M = ROSTER_MESSAGES;
  if (result.state === 'none') return [];
  if (result.state === 'no-pin') return row(true, M.OK_NO_PIN());
  const file = result.file ? path.basename(result.file) : 'WATCHDOG.yml';
  if (result.state === 'unsure') return row(false, M.UNSURE(file, reasonText(result)));
  const name = clean(result.entry.name), model = clean(result.entry.model);
  if (!result.role.ok) return row(false, M.PINNED_NO_ROLE(name, model));
  if (result.role.role === result.entry.model) return row(true, M.OK_SAME(name, model));
  return row(false, M.PINNED(name, model, result.role.role === null ? null : clean(result.role.role)));
}

// The answer when there is nothing to change or the change is not allowed; null when the change can be made.
function settled(result) {
  const M = ROSTER_MESSAGES;
  if (result.state === 'none') return { code: 0, text: M.NOTHING_NONE(result.folder) };
  if (result.state === 'no-pin') return { code: 0, text: M.NOTHING_NO_PIN(path.basename(result.file)) };
  if (!result.fixable) return { code: 1, text: M.REFUSED(reasonText(result), result.file ?? result.folder ?? "OMP's agent folder") };
  return null;
}

export function previewText(result) {
  const answer = settled(result), guess = result.guess ? `\n${ROSTER_MESSAGES.GUESS_NOTE}` : '';
  if (answer) return answer.text + guess;
  const M = ROSTER_MESSAGES, { entry, role } = result, name = clean(entry.name), model = clean(entry.model);
  const roleLine = !role.ok ? M.ROLE_UNREAD() : role.role === null ? M.ROLE_UNSET() : M.ROLE_SET(clean(role.role), model);
  const shown = new TextDecoder('utf-8', { ignoreBOM: true }).decode(result.bytes).split('\n')[entry.modelLine].replace(/\r$/, '');
  return M.PREVIEW(name, model, roleLine, result.file, entry.modelLine + 1, clean(shown, 200)) + guess;
}

// ---- The change ---------------------------------------------------------------------------------------------------------------
const stampOf = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');

// The roster is still the same plain file with exactly the bytes the change was made from, and its folder is still not reached through a link.
async function stillSame(fs, file, bytes) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > ROSTER_MAX_BYTES || await viaLink(fs, path.dirname(file))) return false;
    return (await fs.readFile(file)).equals(bytes);
  } catch { return false; }
}

export async function applyFix(deps, result) {
  const M = ROSTER_MESSAGES, fs = deps.fs ?? fsPromises;
  if (result.guess) return { code: 1, text: M.GUESS_REFUSED };
  const answer = settled(result);
  if (answer) return answer;
  const { file, entry } = result, folderOf = path.dirname(file), fail = text => ({ code: 1, text });
  // 1. The new text: exactly one line (and its ending) is gone.
  const original = new TextDecoder('utf-8', { ignoreBOM: true }).decode(result.bytes);
  const parts = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  parts.splice(entry.modelLine, 1);
  if (entry.modelLine === parts.length && entry.modelLine > 0 && !original.endsWith('\n')) parts[entry.modelLine - 1] = parts[entry.modelLine - 1].replace(/\r?\n$/, '');
  const newBytes = Buffer.from(parts.join(''), 'utf8');
  // 2. Self-check: the same entries, the edited one without a model.
  const before = parseRoster(original), after = parseRoster(new TextDecoder('utf-8', { ignoreBOM: true }).decode(newBytes));
  const same = after.ok && after.entries.length === before.entries.length && after.entries.every((item, i) => {
    const old = before.entries[i];
    return item.name === old.name && item.enabled === old.enabled && (i === entry.index ? item.model === null : item.model === old.model);
  });
  if (!same) return fail(M.CHECK_BUG);
  // 3. Read-only file.
  if ((result.mode & 0o200) === 0) return fail(M.READ_ONLY);
  // 4. Re-read before the backup: still the same plain file with exactly the same bytes.
  if (!await stillSame(fs, file, result.bytes)) return fail(M.CHANGED);
  // 5. Backup, never overwritten.
  const stamp = stampOf((deps.now ?? Date.now)()); let backup = null, lastError = 'EEXIST';
  for (const suffix of ['', ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `-${n}`)]) {
    const target = path.join(folderOf, `${path.basename(file)}.pots-backup-${stamp}${suffix}`);
    try { await fs.writeFile(target, result.bytes, { flag: 'wx', mode: 0o600 }); backup = target; break; }
    catch (error) { lastError = code(error); if (lastError !== 'EEXIST') break; }
  }
  if (!backup) return fail(M.NO_BACKUP(lastError));
  // 6 and 7. A temp file in the same folder, then rename over the roster.
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, newBytes, { flag: 'wx', mode: 0o600 });
    if (process.platform !== 'win32') await fs.chmod(temp, (await fs.lstat(file)).mode & 0o777);
    // The last look, right before the replacement: if anyone saved the file since it was read, their version stays and nothing is replaced.
    // A very small gap remains between this look and the rename. It cannot be closed without a lock or a conditional replace, so this is not a promise of full safety.
    if (!await stillSame(fs, file, result.bytes)) { const kept = await fs.rm(temp, { force: true }).then(() => null, () => temp); return fail(M.CHANGED_LATE(backup, kept)); }
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    return fail(M.NO_REPLACE(code(error), backup));
  }
  // 8. Read it back.
  const back = await fs.readFile(file).catch(() => null);
  if (!back || !back.equals(newBytes)) return fail(M.UNCONFIRMED(file, backup));
  // 9. Done.
  const { role } = result, name = clean(entry.name);
  const tail = !role.ok ? "This advisor now uses OMP's advisor setting." : role.role === null ? "This advisor now uses OMP's advisor setting, which is not set, so OMP picks its default." : `This advisor now uses OMP's advisor setting (${clean(role.role)}).`;
  return { code: 0, text: M.DONE(name, file, backup, tail) };
}

// ---- For pots uninstall --------------------------------------------------------------------------------------------------------
// The line `pots doctor --fix-advisor` removed, worked out again from the newest copy it saved, and the list with that line back in.
// Later edits stay: only that one line is added. null when there is nothing to put back (no copy, the advisor is gone or names a model
// again, or the list cannot be read or checked).
export async function removedLine(folder, fs = fsPromises) {
  const read = await readRoster({ fs }, folder);
  if (read.state !== 'parse') return null;
  const { file, text, bytes } = read, prefix = `${path.basename(file)}.pots-backup-`;
  const copy = (await fs.readdir(folder)).filter(name => name.startsWith(prefix)).sort().at(-1);
  if (!copy) return null;
  const before = await fs.readFile(path.join(folder, copy), 'utf8'), old = parseRoster(before), now = parseRoster(text);
  if (!old.ok || !now.ok) return null;
  const pinned = old.entries.filter(item => item.enabled && item.model !== null);
  if (pinned.length !== 1 || pinned[0].modelLine === pinned[0].itemLine) return null;
  const [gone] = pinned, at = now.entries.findIndex(item => item.name === gone.name);
  if (at < 0 || now.entries.filter(item => item.name === gone.name).length !== 1 || now.entries[at].model !== null) return null;
  const rest = before.match(/[^\n]*\n|[^\n]+$/g), [removed] = rest.splice(gone.modelLine, 1), line = removed.trim();
  let next = before;
  if (rest.join('') !== text) {
    // The list was edited since: the line goes back right after that advisor's name line. (The end of an entry may be inside a block of text.)
    const lines = text.match(/[^\n]*\n|[^\n]+$/g);
    const start = now.entries[at].itemLine, column = lines[start].indexOf('-') + 2;
    let name = start;
    while (!lines[name].slice(column).startsWith('name:')) name++;
    const last = name === lines.length - 1 && !text.endsWith('\n');
    if (last) lines[name] += now.eol;
    lines.splice(name + 1, 0, ' '.repeat(column) + line + (last ? '' : now.eol));
    next = lines.join('');
  }
  const after = parseRoster(next);
  if (!after.ok || after.entries.length !== now.entries.length || !after.entries.every((item, i) => item.name === now.entries[i].name && item.enabled === now.entries[i].enabled && item.model === (i === at ? gone.model : now.entries[i].model))) return null;
  return { file, name: clean(gone.name), line: clean(line, 200), bytes, next: Buffer.from(next, 'utf8') };
}

// Writes the planned list in one step, only while the file still holds what the plan was made from. True when the read-back proves it.
export async function putLineBack(plan, fs = fsPromises) {
  const temp = `${plan.file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, plan.next, { flag: 'wx', mode: 0o600 });
    if (!await stillSame(fs, plan.file, plan.bytes)) throw new Error('changed');
    await fs.rename(temp, plan.file);
    return (await fs.readFile(plan.file)).equals(plan.next);
  } catch {
    await fs.rm(temp, { force: true }).catch(() => {});
    return false;
  }
}

// ---- For pots lane new ---------------------------------------------------------------------------------------------------------
// The first enabled entry that names its own model, or null (also for every case that cannot be read). Reads only the roster.
export async function pinnedAdvisor(deps) {
  try {
    const { folder } = await findAgentFolder(deps), read = await readRoster(deps, folder);
    if (read.state !== 'parse') return null;
    const parsed = parseRoster(read.text);
    const entry = parsed.ok ? parsed.entries.find(item => item.enabled && item.model !== null) : null;
    return entry ? { name: clean(entry.name), model: clean(entry.model) } : null;
  } catch { return null; }
}
