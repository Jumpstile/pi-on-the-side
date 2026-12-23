import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverSessions, AUTO_ERRORS } from '../src/autosetup.mjs';

async function folderWith(t, count, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pots-limit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  // A few hundred at a time: all at once, Node 24 on Windows runs out of file handles (EMFILE near 8192); Node 26.15 happens not to.
  for (let start = 0; start < count; start += 256)
    await Promise.all(Array.from({ length: Math.min(256, count - start) }, (_, i) => fs.writeFile(path.join(dir, name(start + i)), 'x')));
  return dir;
}

test('thousands of small files that are not saved sessions do not trip the saved-session limit', async t => {
  const dir = await folderWith(t, 10500, i => `pointer-${i}`);
  assert.deepEqual(await discoverSessions([dir]), []);
});

test('more than 10,000 saved-session files still stops safely with the plain message', async t => {
  const dir = await folderWith(t, 10001, i => `s${i}.jsonl`);
  await assert.rejects(discoverSessions([dir]), error => error.message === AUTO_ERRORS[3]);
});
