import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { askAnswer, askFields, askFinish, askPublish, askRead, askReceipt, askWait } from '../src/control.mjs';

const FORM = '<form><fieldset><legend>Pick</legend><label><input type="radio" name="color" value="red"> Red</label>' +
  '<label><input type="radio" name="color" value="blue"> Blue</label></fieldset><textarea name="notes"></textarea></form>';
async function root(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ask-')));
  await fs.mkdir(path.join(dir, 'control'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('the coordinator sees the question and its controls, answers it, and reads back what the lane received', async t => {
  const dir = await root(t);
  assert.deepEqual((await askRead(dir)).pending, null);
  const id = await askPublish(dir, FORM);
  const { pending } = await askRead(dir);
  assert.equal(pending.id, id);
  assert.deepEqual(pending.fields, [{ name: 'color', type: 'radio', options: ['red', 'blue'] }, { name: 'notes', type: 'textarea', options: [] }]);
  await askAnswer(dir, id, { color: 'blue', notes: 'hello' });
  assert.deepEqual(await askWait(dir, id, new AbortController().signal, 10), { color: 'blue', notes: 'hello' });
  await askFinish(dir, id, 'answered_by_bridge', 'User answers: blue');
  const receipt = await askReceipt(dir, id, 0);
  assert.equal(receipt.state, 'answered_by_bridge');
  assert.equal(receipt.delivered, 'User answers: blue');
  assert.equal((await askRead(dir)).pending, null, 'the question is gone once the lane used the answer');
});

test('an answer for the wrong question, an unknown control, a second answer or no question at all is refused', async t => {
  const dir = await root(t);
  await assert.rejects(askAnswer(dir, '00000000-0000-4000-8000-000000000000', { color: 'red' }), /no question is waiting/);
  const id = await askPublish(dir, FORM);
  await assert.rejects(askAnswer(dir, '00000000-0000-4000-8000-000000000000', { color: 'red' }), /question id does not match/);
  await assert.rejects(askAnswer(dir, id, { nothing: 'x' }), /invalid answer/);
  await assert.rejects(askAnswer(dir, id, { color: { a: 1 } }), /invalid answer/);
  await askAnswer(dir, id, { color: 'red' });
  await assert.rejects(askAnswer(dir, id, { color: 'blue' }), /question already answered/);
});

test('a question left behind by a lane that is gone is not offered', async t => {
  const dir = await root(t);
  await askPublish(dir, FORM);
  const file = path.join(dir, 'control', 'ask-pending.json');
  const row = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...row, pid: 2 ** 22 + 12345 }));
  assert.equal((await askRead(dir)).pending, null);
});

test('a question of a lane that is gone is not offered when another program has its process number now', { skip: process.platform !== 'win32' }, async t => {
  const dir = await root(t), id = await askPublish(dir, FORM);
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => other.kill());
  const file = path.join(dir, 'control', 'ask-pending.json');
  const row = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...row, pid: other.pid, time: Date.now() - 3600000 }));
  assert.equal((await askRead(dir)).pending, null);
  await assert.rejects(askAnswer(dir, id, { color: 'red' }), /no question is waiting/);
});

test('askFields reads select options and yes/no cards, and skips hidden inputs', () => {
  const fields = askFields('<form><select name="db"><option value="a">A</option><option value="b">B</option></select><input type="hidden" name="h" value="1"><booldeck><card name="ok"><p>Ok?</p></card></booldeck></form>');
  assert.deepEqual(fields, [{ name: 'db', type: 'select', options: ['a', 'b'] }, { name: 'ok', type: 'yes/no', options: [] }]);
});
