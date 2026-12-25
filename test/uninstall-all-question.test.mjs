import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { main } from '../src/cli.mjs';

test('pots uninstall --all names every install it removes and the saved settings Remove would delete; Enter changes nothing', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots uninstall all ')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const here = path.join(base, 'one', 'install'), other = path.join(base, 'two', 'install');
  for (const root of [here, other]) await fs.mkdir(root, { recursive: true });
  const saved = path.join(base, 'two', 'Pi on the Side saved settings');
  await fs.mkdir(saved);
  await fs.writeFile(path.join(saved, 'saved-settings.json'), JSON.stringify({ version: 1, type: 'pi-on-the-side-saved-settings', root: other, savedAt: 1, files: [] }));
  const run = async (argv, interactive = true) => {
    const asked = [], out = [];
    const code = await main(argv, { managed: path.join(here, 'runtime', 'current'), interactive: () => interactive, ask: async question => { asked.push(question); return ''; },
      stdout: text => out.push(text), stderr: text => out.push(text), uninstallDeps: { registry: { list: async () => [here, other] } } });
    return { code, asked, out: out.join('\n') };
  };
  const all = await run(['uninstall', '--all', '--confirm-offline']);
  assert.equal(all.code, 0, all.out);
  assert.equal(all.asked.length, 1);
  assert.ok(all.asked[0].includes(`the installs in ${other} are removed too`), all.asked[0]);
  assert.ok(all.asked[0].includes(`(${saved})`), all.asked[0]);
  assert.match(all.asked[0], /Type keep or remove, or press Enter to change nothing:$/);
  assert.match(all.out, /Nothing was changed/);
  const nobody = await run(['uninstall', '--all', '--confirm-offline'], false);
  assert.equal(nobody.code, 1);
  assert.ok(nobody.out.includes(other) && nobody.out.includes(saved), nobody.out);
  const one = await run(['uninstall']);
  assert.ok(!one.asked[0].includes(other) && !one.asked[0].includes(saved), 'plain uninstall leaves the other install alone');
  assert.ok(await fs.stat(saved));
});
