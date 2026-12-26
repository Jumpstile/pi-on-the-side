import fs from 'node:fs/promises';
import path from 'node:path';
import { plain, readJson, writeJson } from './control.mjs';
import { scanSessionTail } from './lane-status.mjs';

// The advisor side of a lane started with `pots lane new` (see docs/lane-starter.md):
// what the saved session says about the finish line and the advisor's notes, which advisor models really answered,
// and the one pure decision "should the lane be asked to answer the notes now?".
// Only timestamps, counts and the model names are ever read from OMP's records. Note text and credential ids never leave this file.
export const ADVISOR_FINISH_LINE = 'LANE-FINISHED';
export const ADVISOR_GRACE_MS = 30000;
export const ADVISOR_FIRST_NOTE_MS = 180000;
// How often the lane watcher looks at which advisor model answered (a change is written to the watch log once).
export const ADVISOR_LOOK_MS = 30000;
// The most follow-ups per task that a setting or a lane record may ask for (docs/lane-starter.md, "The settings").
export const MAX_FOLLOW_UPS = 5;
export const ADVISOR_FILE = 'lane-advisor.json';
export const FOLLOW_UP_PREFIX = 'Pi on the Side follow-up:';
const MODEL_PART = /^[A-Za-z0-9_.:+@-]{1,120}$/;
const ADVISOR_RECORD = /^__advisor\.[A-Za-z0-9._-]{1,64}\.jsonl$/;
const ADVISOR_RECORD_MAX = 1024 * 1024;
// How much of each record `pots lane state` reads for its list of models; a longer record makes the list "may be incomplete".
const ADVISOR_LIST_MAX = 16 * 1024 * 1024;

// The lane's own record from `pots lane new`, or null for a lane that was not started that way (or whose record cannot be read).
// They live next to the install's lane starter settings, not inside the state folder (a state folder holds only the files Pi on the Side's setup knows).
export const starterFolder = stateRoot => path.join(path.dirname(path.dirname(stateRoot)), 'lane-starter', 'lanes', path.basename(stateRoot));
export const starterRecordFile = stateRoot => path.join(starterFolder(stateRoot), 'record.json');
export async function readStarterRecord(stateRoot) {
  try {
    const value = await readJson(starterRecordFile(stateRoot), 65536);
    const mode = value?.advisor?.mode;
    if (value?.version !== 1 || typeof value.finishLine !== 'string' || !Number.isSafeInteger(value.followUps) || value.followUps < 0 || value.followUps > MAX_FOLLOW_UPS ||
        !['on', 'off'].includes(mode) || typeof value.advisor.chosen !== 'string') return null;
    return value;
  } catch { return null; }
}

export const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
// A task the bridge queued arrives as "[OMP bridge <id> step <n>]" and a new line before the text itself.
const bodyOf = text => text.replace(/^\[OMP bridge [0-9a-f-]{36} step \d+\]\n/, '');
export function endsFinished(text, finishLine = ADVISOR_FINISH_LINE) {
  const last = String(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1) ?? '';
  return last.replace(/[*_`\s]/g, '') === finishLine;
}
const DISPLAY = /advisor="([A-Za-z0-9 .-]{1,60})"/;

// The newest assistant reply that ended with a stop, the advisor notes since, and the current task, from the tail of the saved session.
// Times are milliseconds. Note text is never kept (only the advisor's display name, as a fallback for the model).
export async function readAdvisorView(sessionFile, finishLine = ADVISOR_FINISH_LINE) {
  let partial = null;
  const view = lines => {
    let lastAssistant = null, notesTotal = 0, userAfter = false, taskAt = null, display = null; const saved = [];
    for (let i = lines.length - 1; i >= 0; i--) {
      let row; try { row = JSON.parse(lines[i]); } catch { continue; }
      const at = Date.parse(row?.timestamp);
      if (!Number.isFinite(at)) continue;
      if (row.type === 'custom_message' && row.customType === 'advisor') {
        notesTotal++;
        if (display === null) display = typeof row.content === 'string' ? DISPLAY.exec(row.content.slice(0, 400))?.[1] ?? '' : '';
        if (!lastAssistant) saved.push(at);
      } else if (row.type === 'message' && row.message?.role === 'assistant' && row.message.stopReason === 'stop' && !lastAssistant) {
        lastAssistant = { at, finished: endsFinished(textOf(row.message.content), finishLine) };
      } else if (row.type === 'message' && row.message?.role === 'user') {
        const body = bodyOf(textOf(row.message.content));
        if (!lastAssistant) userAfter = true;
        if (taskAt === null && !body.startsWith(FOLLOW_UP_PREFIX) && body !== 'continue') taskAt = at;
      }
    }
    // A note is new only when it was saved after the finishing reply and its own time is later than the reply's: a note that is merely saved later does not count.
    const fresh = lastAssistant ? saved.filter(time => time > lastAssistant.at) : saved;
    partial = { lastAssistant, notesAfter: fresh.length, newestNoteAt: fresh.length ? Math.max(...fresh) : null, notesTotal, userAfter, taskAt, display: display || null };
    return lastAssistant && taskAt !== null ? partial : undefined;
  };
  try { return (await scanSessionTail(sessionFile, view)) ?? partial; } catch { return null; }
}

// OMP writes a failed answer as an assistant row with stopReason "error" and the text in errorMessage, for example
// "Codex error event: The usage limit has been reached (code=usage_limit_reached)". The same row names the model that failed.
const USAGE_LIMIT = /usage_limit_reached|usage limit has been reached/i;
const USAGE_LIMIT_WORDS = 'its usage limit was reached';
// The "Next:" sentence `pots lane state` adds after the advisor part (empty when there is none). A usage limit is not an OMP setting to fix: it resets, or another advisor can be chosen.
export const advisorNext = advisor => !advisor.includes('OMP used another model') ? ''
  : advisor.includes(USAGE_LIMIT_WORDS) ? ' Next: wait for the limit to reset, or start a new lane with another advisor (pots lane new --advisor <model>).'
  : ' Next: run pots doctor --fix-advisor to see why.';

// The advisor's records, __advisor.<name>.jsonl in the folder next to the session file, newest first. Throws when there is no such plain folder.
async function advisorRecords(sessionFile) {
  if (typeof sessionFile !== 'string' || !sessionFile.endsWith('.jsonl')) return [];
  const folder = sessionFile.slice(0, -6);
  await plain(folder, true);
  const files = [];
  for (const name of await fs.readdir(folder)) if (ADVISOR_RECORD.test(name)) files.push({ file: path.join(folder, name), time: (await fs.stat(path.join(folder, name))).mtimeMs });
  return files.sort((a, b) => b.time - a.time).map(row => row.file);
}

// One attempt of an advisor model from a record line, or null. Only the time, role, provider, model, stop reason and error text are read (a line also holds a credential id, which is never read).
function attemptOf(line) {
  let row; try { row = JSON.parse(line); } catch { return null; }
  const message = row?.message;
  if (message?.role !== 'assistant' || !MODEL_PART.test(message.provider) || !MODEL_PART.test(message.model)) return null;
  return { at: Date.parse(row.timestamp), name: `${message.provider}/${message.model}`, answered: message.stopReason !== 'error' && message.stopReason !== 'aborted',
    limited: message.stopReason === 'error' && USAGE_LIMIT.test(String(message.errorMessage)) };
}

// For the lane watcher: the model of the newest attempt in the newest record, and the models there whose newest attempt hit a usage limit. Null when there is none.
// When the newest is not the chosen one, keep reading older rows (the window grows) until the chosen model's newest attempt shows or the cap is reached.
export async function readAdvisorModel(sessionFile, chosen) {
  try {
    const [newest] = await advisorRecords(sessionFile);
    let partial;
    const used = await scanSessionTail(newest, lines => {
      let model; const limited = [], seen = new Set();
      for (let i = lines.length - 1; i >= 0; i--) {
        const attempt = attemptOf(lines[i]);
        if (!attempt) continue;
        model ??= attempt.name;
        // Only the newest attempt of a model decides why it was left.
        if (seen.has(attempt.name)) continue;
        seen.add(attempt.name);
        if (attempt.limited) limited.push(attempt.name);
      }
      if (!model) return undefined;
      partial = { model, ...(limited.length ? { limited } : {}) };
      return !chosen || model === chosen || seen.has(chosen) ? partial : undefined;
    }, ADVISOR_RECORD_MAX);
    return used ?? partial ?? null;
  } catch { return null; }
}

// For `pots lane state`: every advisor model that answered, from all the records, each once in the order first used; and the models whose newest attempt hit a usage limit.
// It covers the whole lane, not only its newest task. Attempts before `since` are left out: that is when `pots lane new` wrote the lane's record, after the one-word call that
// creates the session, which is not the lane's advisor work. Without a time (a lane started another way) everything counts, as does a line without a readable time.
// incomplete: a record could not be read, or is too long to be read in full, so the list may miss a model.
export async function readAdvisorsUsed(sessionFile, since) {
  const attempts = []; let incomplete = false;
  for (const file of await advisorRecords(sessionFile).catch(() => [])) {
    try {
      let rows = [], reached = false;
      await scanSessionTail(file, lines => {
        rows = lines.map(line => attemptOf(line)).filter(Boolean);
        reached = rows.some(row => row.at < since);
        return reached || undefined;
      }, ADVISOR_LIST_MAX);
      if (!reached && (await fs.stat(file)).size > ADVISOR_LIST_MAX) incomplete = true;
      for (const row of rows) if (!(row.at < since)) attempts.push(row);
    } catch { incomplete = true; }
  }
  attempts.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
  const models = new Set(), newest = new Map();
  for (const attempt of attempts) {
    newest.set(attempt.name, attempt);
    if (attempt.answered) models.add(attempt.name);
  }
  return { models: [...models], limited: [...newest.values()].filter(row => row.limited).map(row => row.name), incomplete };
}

const iso = ms => new Date(ms).toISOString();
// A follow-up is counted before it is queued and never taken back, so a crash or an unknown delivery can only count it, never lose it.
const sentFor = (state, view) => state?.taskAt === (view?.taskAt ? iso(view.taskAt) : '') && Number.isSafeInteger(state?.sent) ? state.sent : 0;
// What to do now. Pure: no files, no clock.
// none: nothing to do. waiting / quiet: finished and no note yet (less / more than ADVISOR_FIRST_NOTE_MS ago). hold: a note is still fresh.
// send: ask the lane to answer the notes. limit: the follow-ups for this task are used up.
export function advisorStep({ view, idle, now, state, record }) {
  const last = view?.lastAssistant;
  if (!record || record.advisor?.mode === 'off' || !(record.followUps > 0) || !idle || !last?.finished || view.userAfter) return { act: 'none' };
  if (!view.notesAfter) return { act: now - last.at < ADVISOR_FIRST_NOTE_MS ? 'waiting' : 'quiet' };
  if (now - view.newestNoteAt < ADVISOR_GRACE_MS) return { act: 'hold' };
  return { act: sentFor(state, view) < record.followUps ? 'send' : 'limit', notes: view.notesAfter };
}

const stateFile = root => path.join(root, 'control', ADVISOR_FILE);
// The saved count; the first-use value when there is no file yet; null when the file is there but cannot be read or holds an impossible value (the caller must then send nothing).
// An old file may say pending: true (a follow-up that was reserved but not confirmed): it is counted as one more sent, and pending is never written again.
export async function readAdvisorState(root) {
  try {
    const value = await readJson(stateFile(root), 4096);
    if (value?.version !== 1 || typeof value.reportedFinishAt !== 'string' || typeof value.taskAt !== 'string' || !Number.isFinite(Date.parse(value.taskAt)) || !Number.isSafeInteger(value.sent) || value.sent < 0) return null;
    const { pending, ...rest } = value;
    return pending === true ? { ...rest, sent: value.sent + 1 } : rest;
  } catch (error) { return error?.code === 'ENOENT' ? { version: 1, taskAt: '', sent: 0, reportedFinishAt: '', lastAct: '' } : null; }
}
export const writeAdvisorState = (root, state) => writeJson(stateFile(root), state);
export const advisorStateFor = (state, view) => ({ ...state, taskAt: view?.taskAt ? iso(view.taskAt) : '', sent: sentFor(state, view) });

const plural = count => `${count} note(s)`;
// The words `pots lane state` adds for the advisor. undefined when there is nothing to say (a lane without a starter record and without an advisor record).
export async function advisorBrief({ root, sessionFile, now = Date.now() }) {
  const record = await readStarterRecord(root), since = Date.parse(record?.createdAt);
  if (record?.advisor.mode === 'off') {
    // The lane asked OMP to run without the advisor, but that is OMP's to honor: a note or an advisor record in the session shows it did not.
    const view = await readAdvisorView(sessionFile, record.finishLine), { models, incomplete } = await readAdvisorsUsed(sessionFile, since);
    const ran = models.length ? models.join(' and ') : view?.display ? `"${view.display}"` : '';
    return ran ? `advisor off was chosen, but OMP's advisor still answered (${ran}${incomplete ? '; the list may be incomplete' : ''})` : 'advisor off';
  }
  const view = await readAdvisorView(sessionFile, record?.finishLine), { models, limited, incomplete } = await readAdvisorsUsed(sessionFile, since);
  // The display name of the newest note stands in when no record names a model.
  const found = models.length ? models.join(' and ') : view?.display ? `"${view.display}"` : '';
  if (!record && !found) return undefined;
  const chosen = record?.advisor.chosen;
  const other = chosen && models.some(model => model !== chosen)
    ? ` (you chose ${chosen}; ${limited.includes(chosen) ? `${USAGE_LIMIT_WORDS}, so OMP used` : models.includes(chosen) ? 'OMP also used' : 'OMP used'} another model)` : '';
  const who = found ? `advisor ${found}${other}${incomplete ? ' (the list may be incomplete)' : ''}` : 'advisor: no notes yet';
  if (!record || !view?.lastAssistant?.finished) return who;
  const state = await readAdvisorState(root), sent = sentFor(state, view);
  if (view.notesAfter) return `${who}, ${plural(view.notesAfter)} not answered yet${sent ? ` - follow-ups used ${sent} of ${record.followUps}` : ''}`;
  if (!sent && now - view.lastAssistant.at < ADVISOR_FIRST_NOTE_MS) return `${who}, waiting for its notes`;
  return `${who}, ${view.notesTotal ? 'all notes answered' : 'no note after the finish'}`;
}
