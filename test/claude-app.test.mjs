import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.mjs';

// pots status and pots doctor when Pi on the Side is set up in the Claude app. A fake install folder and a fake list of running
// programs: nothing real is read, started or stopped.
const CLOSED = 'The Claude app is not running, so Claude has no Pi on the Side tools. Open the Claude app.';
const OURS = { folder: 'local.mcpb.jumpstile.omp-session-bridge', name: 'omp-session-bridge' };

async function fixture(t, { record = {}, extension } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-claude-app-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(base, 'install'), managed = path.join(root, 'runtime', 'current'), agent = path.join(base, 'agent'), local = path.join(base, 'Local');
  await fs.mkdir(managed, { recursive: true }); await fs.mkdir(agent);
  await fs.writeFile(path.join(managed, 'current.json'), JSON.stringify({ version: 1, current: '9.9.9', previous: null }));
  const writeRecord = value => fs.writeFile(path.join(root, 'uninstall-record.json'), JSON.stringify({ version: 1, ...value }));
  await writeRecord(record);
  // Where the Store version of the Claude app keeps an installed extension: a folder that holds the extension's manifest.
  if (extension) {
    const folder = path.join(local, 'Claude-Data', 'claude_abc', 'Claude Extensions', extension.folder);
    await fs.mkdir(folder, { recursive: true }); await fs.writeFile(path.join(folder, 'manifest.json'), JSON.stringify({ name: extension.name, version: '0.2.9' }));
  }
  const out = [], asked = [];
  const run = async (command, programs) => {
    out.length = 0;
    const code = await main([command], { env: { PI_CODING_AGENT_DIR: agent, LOCALAPPDATA: local }, home: base, managed, openSessions: async () => 0, tasks: undefined,
      selfTest: async () => ({ pass: true, text: 'Wake-up self-test: PASS.' }), stdout: text => out.push(text), stderr: text => out.push(text),
      claudeProcesses: async () => { asked.push(command); if (programs instanceof Error) throw programs; return programs; } });
    return { code, out: out.join('\n') };
  };
  return { base, asked, run, writeRecord };
}

test('pots status and pots doctor say plainly that the Claude app is not running, and say nothing while it runs', async t => {
  const f = await fixture(t, { extension: OURS }), app = [{ executable: path.join(f.base, 'Claude', 'app', 'claude.exe') }];
  const status = await f.run('status', []);
  assert.ok(status.out.endsWith(` ${CLOSED}`), status.out);
  assert.ok(!status.out.includes('Nothing else to do'), 'the sentence is the next step');
  const doctor = await f.run('doctor', []);
  assert.ok(doctor.out.includes(`\nNOT WORKING: ${CLOSED}\nWake-up self-test: PASS.`), doctor.out);
  assert.equal(doctor.code, 0, 'the exit code still follows the wake-up self-test');
  const running = await f.run('status', app);
  assert.ok(running.out.endsWith(' Nothing else to do.') && !running.out.includes('Claude app'), running.out);
  assert.ok(!(await f.run('doctor', app)).out.includes('Claude app'));
});

test('Claude Code is also called claude.exe: only the Claude app counts, and file names are compared the way Windows does', async t => {
  const f = await fixture(t, { extension: OURS }), code = path.join(f.base, 'bin', 'claude.exe'), app = path.join(f.base, 'Claude', 'app', 'claude.exe');
  const staged = path.join(f.base, '.local', 'share', 'claude', 'versions', '2.1.233', 'claude.exe'), lookalike = path.join(f.base, '.localdata', 'claude.exe');
  await f.writeRecord({ claudeCode: { exe: code } });
  assert.ok((await f.run('status', [{ executable: code.toUpperCase() }])).out.includes(CLOSED), 'only Claude Code runs');
  assert.ok((await f.run('status', [{ executable: staged }])).out.includes(CLOSED), 'Claude Code from its installer folder, even when it is not the recorded file');
  assert.ok(!(await f.run('status', [{ executable: lookalike }])).out.includes(CLOSED), 'a folder that only starts with the same letters is not the installer folder');
  assert.ok(!(await f.run('status', [{ executable: code }, { executable: app }])).out.includes(CLOSED), 'the app runs next to it');
  assert.ok(!(await f.run('status', [{ executable: null }])).out.includes(CLOSED), 'a copy whose file is not known is counted as running, never guessed away');
});

test('the Claude app is only looked for when Pi on the Side is set up in it, and a list that cannot be read says nothing', async t => {
  const none = await fixture(t);
  assert.ok(!(await none.run('status', [])).out.includes('Claude app'));
  assert.deepEqual(none.asked, [], 'no program was started to look');
  const entry = await fixture(t, { record: { assistants: [{ kind: 'claude-desktop', file: path.join(none.base, 'claude_desktop_config.json') }] } });
  assert.ok((await entry.run('status', [])).out.includes(CLOSED), 'the entry in the Claude app settings file counts as set up');
  const lookalike = await fixture(t, { extension: { folder: OURS.folder, name: 'some-other-extension' } });
  assert.ok(!(await lookalike.run('status', [])).out.includes('Claude app') && lookalike.asked.length === 0, 'the manifest decides, not the folder name');
  const renamed = await fixture(t, { extension: { folder: 'ant.dir.example', name: OURS.name } });
  assert.ok((await renamed.run('status', [])).out.includes(CLOSED), 'our extension counts under any folder name');
  const broken = await fixture(t, { extension: OURS });
  assert.ok(!(await broken.run('status', new Error('Windows did not answer'))).out.includes('Claude app'));
  assert.ok(!(await broken.run('doctor', new Error('Windows did not answer'))).out.includes('Claude app'));
  assert.deepEqual(broken.asked, ['status', 'doctor'], 'it did look');
});
