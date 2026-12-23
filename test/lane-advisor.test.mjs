import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ADVISOR_FIRST_NOTE_MS, ADVISOR_GRACE_MS, advisorBrief, advisorStep, endsFinished, readAdvisorsUsed, readAdvisorView, readStarterRecord } from '../src/lane-advisor.mjs';

const T0 = Date.parse('2026-12-09T12:00:00.000Z'), at = ms => new Date(T0 + ms).toISOString();
const assistant = (ms, text) => ({ type: 'message', timestamp: at(ms), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
const user = (ms, text) => ({ type: 'message', timestamp: at(ms), message: { role: 'user', content: [{ type: 'text', text }] } });
const note = ms => ({ type: 'custom_message', customType: 'advisor', timestamp: at(ms), content: '<advisory advisor="Test advisor" severity="concern">secret note text</advisory>', details: { notes: [] } });
const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

const record = { version: 1, finishLine: 'LANE-FINISHED', followUps: 2, advisor: { mode: 'on', chosen: 'test/advisor-a' } };
const finishedView = (extra = {}) => ({ lastAssistant: { at: T0 + 1000, finished: true }, notesAfter: 1, newestNoteAt: T0 + 2000, notesTotal: 1, userAfter: false, taskAt: T0, ...extra });

test('advisorStep asks for the follow-up only when the lane is idle, finished, has a note that is old enough, and the follow-ups are not used up', () => {
  const state = { taskAt: at(0), sent: 0 };
  const step = (over = {}) => advisorStep({ view: finishedView(over.view), idle: true, now: T0 + 2000 + ADVISOR_GRACE_MS, state, record, ...over, view: finishedView(over.view) }).act;
  assert.equal(step(), 'send');
  assert.equal(step({ now: T0 + 2000 + ADVISOR_GRACE_MS - 1 }), 'hold', 'a note under 30 seconds old: more may come');
  assert.equal(step({ idle: false }), 'none');
  assert.equal(step({ view: { lastAssistant: { at: T0 + 1000, finished: false } } }), 'none', 'the writer did not write the finish line');
  assert.equal(step({ view: { userAfter: true } }), 'none', 'someone already answered, or a follow-up is in flight');
  assert.equal(step({ record: { ...record, advisor: { mode: 'off', chosen: '' } } }), 'none');
  assert.equal(step({ record: { ...record, followUps: 0 } }), 'none');
  assert.equal(step({ record: null }), 'none', 'a lane that was not started with pots lane new is never asked');
  assert.equal(step({ state: { taskAt: at(0), sent: 2 } }), 'limit');
  assert.equal(step({ state: { taskAt: at(-5000), sent: 2 } }), 'send', 'a new task starts the count again');
  const none = { view: { notesAfter: 0, newestNoteAt: null, notesTotal: 0 } };
  assert.equal(step({ ...none, now: T0 + 1000 + ADVISOR_FIRST_NOTE_MS - 1 }), 'waiting');
  assert.equal(step({ ...none, now: T0 + 1000 + ADVISOR_FIRST_NOTE_MS }), 'quiet');
});

test('a note counts as new only when its own time is after the finish, not when it was merely saved after it', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const session = path.join(dir, 's1.jsonl');
  // The note is stamped before the reply that finished at 1000 ms, but it sits after that reply in the file.
  await fs.writeFile(session, jsonl([user(0, 'task'), assistant(1000, 'Report.\nLANE-FINISHED'), note(500)]));
  const view = await readAdvisorView(session);
  assert.deepEqual([view.notesAfter, view.newestNoteAt, view.notesTotal], [0, null, 1]);
  assert.equal(advisorStep({ view, idle: true, now: T0 + 1000 + ADVISOR_FIRST_NOTE_MS, state: { taskAt: at(0), sent: 0 }, record }).act, 'quiet', 'no follow-up for a note that is older than the finish');
  await fs.appendFile(session, jsonl([note(1500)]));
  const fresh = await readAdvisorView(session);
  assert.deepEqual([fresh.notesAfter, fresh.newestNoteAt, fresh.notesTotal], [1, T0 + 1500, 2]);
});

test('a lane record can never ask for more follow-ups than the documented 5', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'sessions', 'state'), start = path.join(dir, 'lane-starter', 'lanes', 'state');
  await fs.mkdir(start, { recursive: true });
  for (const [followUps, kept] of [[0, true], [5, true], [6, false], [1000000, false], [-1, false], [1.5, false]]) {
    await fs.writeFile(path.join(start, 'record.json'), JSON.stringify({ ...record, followUps }));
    assert.equal((await readStarterRecord(state)) !== null, kept, `followUps ${followUps}`);
  }
});

test('the finish line counts only as the last line of the reply, with emphasis marks ignored', () => {
  assert.equal(endsFinished('Done.\n\n**LANE-FINISHED**\n'), true);
  assert.equal(endsFinished('Done.\n`LANE-FINISHED`'), true);
  assert.equal(endsFinished('LANE-FINISHED\nbut then more words'), false);
  assert.equal(endsFinished('I will write LANE-FINISHED when done'), false);
});

test('the session view counts only notes after the newest reply, finds the current task, and keeps no note text; the advisor model comes from its own record with no credential id', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const session = path.join(dir, 's1.jsonl');
  await fs.writeFile(session, jsonl([user(0, '[OMP bridge 11111111-1111-1111-1111-111111111111 step 0]\nPi on the Side task for lane x.'), note(500), assistant(1000, 'Report.\nLANE-FINISHED'), note(2000), note(3000)]));
  const folder = path.join(dir, 's1');
  await fs.mkdir(folder);
  const advisorLine = (model, extra = {}) => JSON.stringify({ type: 'message', message: { role: 'assistant', provider: 'test', model, credentialId: 'SECRET-CREDENTIAL-ID', ...extra } });
  await fs.writeFile(path.join(folder, '__advisor.one.jsonl'), advisorLine('advisor-b') + '\n' + JSON.stringify({ type: 'message', message: { role: 'user' } }) + '\n');
  const view = await readAdvisorView(session);
  assert.deepEqual({ ...view }, { lastAssistant: { at: T0 + 1000, finished: true }, notesAfter: 2, newestNoteAt: T0 + 3000, notesTotal: 3, userAfter: false, taskAt: T0, display: 'Test advisor' });
  const used = await readAdvisorsUsed(session);
  assert.deepEqual(used, { models: ['test/advisor-b'], limited: [], incomplete: false });
  assert.ok(!JSON.stringify([view, used]).includes('SECRET-CREDENTIAL-ID') && !JSON.stringify(view).includes('secret note text'), 'neither a credential id nor note text is returned');
  await fs.rm(folder, { recursive: true });
  // A follow-up the bridge queued is not a new task.
  await fs.appendFile(session, jsonl([user(4000, '[OMP bridge 22222222-2222-2222-2222-222222222222 step 0]\nPi on the Side follow-up: x')]));
  const again = await readAdvisorView(session);
  assert.equal(again.taskAt, T0);
  assert.equal(again.userAfter, true);
});

test('pots lane state words: model used versus chosen, unanswered notes with follow-ups used, and nothing for a lane that has neither record', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'sessions', 'state'), session = path.join(dir, 's1.jsonl');
  const start = path.join(dir, 'lane-starter', 'lanes', 'state');
  await fs.mkdir(start, { recursive: true }); await fs.mkdir(path.join(state, 'control'), { recursive: true }); await fs.mkdir(path.join(dir, 's1'));
  await fs.writeFile(session, jsonl([user(0, 'task'), assistant(1000, 'done\nLANE-FINISHED'), note(2000)]));
  const bare = path.join(dir, 's2.jsonl');
  await fs.writeFile(bare, jsonl([user(0, 'task')]));
  assert.equal(await advisorBrief({ root: state, sessionFile: bare }), undefined, 'no starter record, no advisor record, no note');
  assert.equal(await advisorBrief({ root: state, sessionFile: session }), 'advisor "Test advisor"', 'an older lane still shows the advisor named in its notes');
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify(record));
  await fs.writeFile(path.join(dir, 's1', '__advisor.x.jsonl'), JSON.stringify({ message: { role: 'assistant', provider: 'test', model: 'advisor-b' } }) + '\n');
  await fs.writeFile(path.join(state, 'control', 'lane-advisor.json'), JSON.stringify({ version: 1, taskAt: at(0), sent: 2, reportedFinishAt: '', lastAct: 'sent' }));
  assert.equal(await advisorBrief({ root: state, sessionFile: session, now: T0 + 100000 }), 'advisor test/advisor-b (you chose test/advisor-a; OMP used another model), 1 note(s) not answered yet - follow-ups used 2 of 2');
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify({ ...record, advisor: { mode: 'off', chosen: '' } }));
  assert.equal(await advisorBrief({ root: state, sessionFile: session }), "advisor off was chosen, but OMP's advisor still answered (test/advisor-b)", 'OMP did not turn the advisor off: the line says so');
  assert.equal(await advisorBrief({ root: state, sessionFile: bare }), 'advisor off', 'no advisor record and no note: it is off');
});

test('the usage-limit failure of the chosen advisor is found even when the fallback wrote more than 64 KiB after it', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'sessions', 'state'), start = path.join(dir, 'lane-starter', 'lanes', 'state'), session = path.join(dir, 's1.jsonl');
  await fs.mkdir(start, { recursive: true }); await fs.mkdir(path.join(state, 'control'), { recursive: true }); await fs.mkdir(path.join(dir, 's1'));
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify(record));
  await fs.writeFile(session, jsonl([user(0, 'task'), assistant(1000, 'done\nLANE-FINISHED')]));
  const row = (model, extra) => ({ type: 'message', message: { role: 'assistant', provider: 'test', model, content: [], ...extra } });
  const failed = row('advisor-a', { stopReason: 'error', errorMessage: 'Codex error event: The usage limit has been reached (code=usage_limit_reached)' });
  const work = Array.from({ length: 10 }, () => row('advisor-b', { stopReason: 'toolUse', content: [{ type: 'text', text: 'x'.repeat(10000) }] }));
  await fs.writeFile(path.join(dir, 's1', '__advisor.x.jsonl'), jsonl([failed, ...work]));
  assert.match(await advisorBrief({ root: state, sessionFile: session }), /^advisor test\/advisor-b \(you chose test\/advisor-a; its usage limit was reached, so OMP used another model\)/);
});

// A lane with a chosen advisor, made at T0 - 2000 with its first task at T0, and advisor records made of [milliseconds, model, more] rows.
async function advised(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'sessions', 'state'), start = path.join(dir, 'lane-starter', 'lanes', 'state'), session = path.join(dir, 's1.jsonl'), folder = path.join(dir, 's1');
  await fs.mkdir(start, { recursive: true }); await fs.mkdir(path.join(state, 'control'), { recursive: true }); await fs.mkdir(folder);
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify({ ...record, createdAt: at(-2000) }));
  await fs.writeFile(session, jsonl([user(-5000, 'Reply with exactly the word ready.'), assistant(-4000, 'ready'), user(0, 'task'), assistant(1000, 'working')]));
  const answer = ([ms, model, extra]) => ({ type: 'message', timestamp: at(ms), message: { role: 'assistant', provider: 'test', model, stopReason: 'stop', ...extra } });
  return {
    write: (name, rows, extra = '') => fs.writeFile(path.join(folder, `__advisor.${name}.jsonl`), extra + jsonl(rows.map(answer))),
    brief: () => advisorBrief({ root: state, sessionFile: session }),
    send: (ms, text) => fs.appendFile(session, jsonl([user(ms, text)])),
  };
}
const limitHit = { stopReason: 'error', errorMessage: 'The usage limit has been reached (code=usage_limit_reached)' };

test('every advisor model that answered is listed once, in the order first used, across two records', async t => {
  const lane = await advised(t);
  await lane.write('one', [[100, 'advisor-a'], [400, 'advisor-a']]);
  await lane.write('two', [[-3000, 'advisor-create'], [200, 'advisor-b'], [300, 'advisor-b']]); // the newest file, but first used second
  assert.equal(await lane.brief(), 'advisor test/advisor-a and test/advisor-b (you chose test/advisor-a; OMP also used another model)');
});

test('a second send or a follow-up does not hide an advisor that answered for an earlier task', async t => {
  const lane = await advised(t);
  await lane.write('one', [[100, 'advisor-a'], [6000, 'advisor-b']]);
  await lane.send(5000, 'second task');
  assert.equal(await lane.brief(), 'advisor test/advisor-a and test/advisor-b (you chose test/advisor-a; OMP also used another model)');
  await lane.send(9000, 'third task, not answered by the advisor yet');
  assert.equal(await lane.brief(), 'advisor test/advisor-a and test/advisor-b (you chose test/advisor-a; OMP also used another model)');
});

test('two models in one record are both listed, and one model alone reads as before', async t => {
  const lane = await advised(t);
  await lane.write('one', [[100, 'advisor-b'], [200, 'advisor-c'], [300, 'advisor-b']]);
  assert.equal(await lane.brief(), 'advisor test/advisor-b and test/advisor-c (you chose test/advisor-a; OMP used another model)');
  await lane.write('one', [[100, 'advisor-a'], [200, 'advisor-a']]);
  assert.equal(await lane.brief(), 'advisor test/advisor-a');
});

test('a model whose attempts only failed is not listed as used', async t => {
  const lane = await advised(t);
  await lane.write('one', [[100, 'advisor-a', limitHit], [200, 'advisor-b'], [300, 'advisor-c', { stopReason: 'error', errorMessage: 'Overloaded' }]]);
  assert.equal(await lane.brief(), 'advisor test/advisor-b (you chose test/advisor-a; its usage limit was reached, so OMP used another model)');
  await lane.write('one', [[100, 'advisor-a', limitHit]]);
  assert.equal(await lane.brief(), 'advisor: no notes yet');
});

test('a record too long to read in full is never shown as a complete list', async t => {
  const lane = await advised(t);
  const padding = JSON.stringify({ type: 'message', message: { role: 'user', content: 'x'.repeat(1024 * 1024) } }) + '\n';
  await lane.write('one', [[100, 'advisor-a']], padding.repeat(17));
  assert.equal(await lane.brief(), 'advisor test/advisor-a (the list may be incomplete)');
});

test('an advisor answer from the call that created the session is not counted; one written after the task is', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lane-advisor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'sessions', 'state'), start = path.join(dir, 'lane-starter', 'lanes', 'state'), session = path.join(dir, 's1.jsonl'), folder = path.join(dir, 's1');
  await fs.mkdir(start, { recursive: true }); await fs.mkdir(path.join(state, 'control'), { recursive: true }); await fs.mkdir(folder);
  await fs.writeFile(session, jsonl([user(-5000, 'Reply with exactly the word ready.'), assistant(-4000, 'ready'), user(0, 'task'), assistant(1000, 'done\nLANE-FINISHED')]));
  const answer = ms => ({ type: 'message', timestamp: at(ms), message: { role: 'assistant', provider: 'test', model: 'advisor-b' } });
  await fs.writeFile(path.join(folder, '__advisor.x.jsonl'), jsonl([answer(-3000)]));
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify({ ...record, createdAt: at(-2000), advisor: { mode: 'off', chosen: '' } }));
  assert.equal(await advisorBrief({ root: state, sessionFile: session }), 'advisor off', 'only the creation call was answered: the advisor is off for the lane');
  await fs.writeFile(path.join(folder, '__advisor.x.jsonl'), jsonl([answer(-3000), answer(500)]));
  assert.equal(await advisorBrief({ root: state, sessionFile: session }), "advisor off was chosen, but OMP's advisor still answered (test/advisor-b)", 'an answer after the task is still reported');
  await fs.writeFile(path.join(folder, '__advisor.x.jsonl'), jsonl([answer(-3000)]));
  await fs.writeFile(path.join(start, 'record.json'), JSON.stringify({ ...record, createdAt: at(-2000) }));
  assert.match(await advisorBrief({ root: state, sessionFile: session }), /^advisor: no notes yet/, 'with the advisor on, the creation call does not show as the advisor model either');
});
