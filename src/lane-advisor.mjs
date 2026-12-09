import fs from 'node:fs/promises';
import path from 'node:path';
import { plain, readJson, writeJson } from './control.mjs';
import { scanSessionTail } from './lane-status.mjs';

// The advisor side of a lane started with `pots lane new` (see docs/lane-starter.md):
// what the saved session says about the finish line and the advisor's notes, which advisor model really answered,
// and the one pure decision "should the lane be asked to answer the notes now?".
// Only timestamps, counts and the model name are ever read from OMP's records. Note text and credential ids never leave this file.
export const ADVISOR_FINISH_LINE = 'LANE-FINISHED';
export const ADVISOR_GRACE_MS = 30000;
export const ADVISOR_FIRST_NOTE_MS = 180000;
// The most follow-ups per task that a setting or a lane record may ask for (docs/lane-starter.md, "The settings").
export const MAX_FOLLOW_UPS = 5;
export const ADVISOR_FILE = 'lane-advisor.json';
export const FOLLOW_UP_PREFIX = 'Pi on the Side follow-up:';
const MODEL_PART = /^[A-Za-z0-9_.:+@-]{1,120}$/;
const ADVISOR_RECORD = /^__advisor\.[A-Za-z0-9._-]{1,64}\.jsonl$/;
const ADVISOR_RECORD_MAX = 1024 * 1024;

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

const textOf = content => typeof content === 'string' ? content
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

// The advisor model that really answered, as provider/model, from the newest __advisor.<name>.jsonl in the folder next to the session file.
// Only role, provider and model are read from a line (it also holds a credential id, which is never read). A display name from the newest note is the fallback.
export async function readAdvisorModel(sessionFile, view) {
  if (typeof sessionFile !== 'string' || !sessionFile.endsWith('.jsonl')) return null;
  try {
    const folder = sessionFile.slice(0, -6);
    await plain(folder, true);
    const files = [];
    for (const name of await fs.readdir(folder)) if (ADVISOR_RECORD.test(name)) files.push({ file: path.join(folder, name), time: (await fs.stat(path.join(folder, name))).mtimeMs });
    files.sort((a, b) => b.time - a.time);
    const used = await scanSessionTail(files[0]?.file, lines => {
      for (let i = lines.length - 1; i >= 0; i--) {
        let message; try { message = JSON.parse(lines[i])?.message; } catch { continue; }
        if (message?.role === 'assistant' && MODEL_PART.test(message.provider) && MODEL_PART.test(message.model)) return `${message.provider}/${message.model}`;
      }
    }, ADVISOR_RECORD_MAX);
    if (used) return { model: used };
  } catch { /* no record: fall back to the note */ }
  const display = (view ?? await readAdvisorView(sessionFile))?.display;
  return display ? { display } : null;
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
  const record = await readStarterRecord(root);
  if (record?.advisor.mode === 'off') {
    // The lane asked OMP to run without the advisor, but that is OMP's to honor: a note or an advisor record in the session shows it did not.
    const ran = await readAdvisorModel(sessionFile);
    return ran ? `advisor off was chosen, but OMP's advisor still answered (${ran.model ?? `"${ran.display}"`})` : 'advisor off';
  }
  const view = await readAdvisorView(sessionFile, record?.finishLine), found = await readAdvisorModel(sessionFile, view);
  if (!record && !found) return undefined;
  const chosen = record?.advisor.chosen;
  const who = !found ? 'advisor: no notes yet' : found.display ? `advisor "${found.display}"`
    : chosen && chosen !== found.model ? `advisor ${found.model} (you chose ${chosen}; OMP used another model)` : `advisor ${found.model}`;
  if (!record || !view?.lastAssistant?.finished) return who;
  const state = await readAdvisorState(root), sent = sentFor(state, view);
  if (view.notesAfter) return `${who}, ${plural(view.notesAfter)} not answered yet${sent ? ` - follow-ups used ${sent} of ${record.followUps}` : ''}`;
  if (!sent && now - view.lastAssistant.at < ADVISOR_FIRST_NOTE_MS) return `${who}, waiting for its notes`;
  return `${who}, ${view.notesTotal ? 'all notes answered' : 'no note after the finish'}`;
}
