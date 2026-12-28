import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { registerInstallation, runPowerShell, uninstallDefaults } from '../src/uninstall.mjs';
import { main } from '../src/cli.mjs';
import { checkCredit, lastCreditNote } from '../src/credit.mjs';
import { DEFAULT_RULES, openLaneWindow, firstMessage, followUpText } from '../src/lane-new.mjs';
import { planStepText } from '../src/control.mjs';
import { loadSetup } from '../src/setup.mjs';

// `pots lane new` with a fake OMP (no model call, no window, no real lane): the install is the same fake world the pots tests use.
async function world(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-lane-new-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const agent = path.join(base, 'agent'), sessions = path.join(agent, 'sessions'), apps = path.join(base, 'Microsoft', 'WindowsApps');
  await fs.mkdir(sessions, { recursive: true }); await fs.mkdir(apps, { recursive: true });
  const first = path.join(base, 'project-0'); await fs.mkdir(first);
  await fs.writeFile(path.join(sessions, 's0.jsonl'), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd: first }) + '\n');
  const out = [], err = [], rows = new Map();
  const registry = { read: async id => rows.get(id) ?? null, write: async (id, entry) => rows.set(id, { root: entry.InstallLocation, command: entry.UninstallString }), remove: async id => rows.delete(id), list: async () => [...rows.values()].map(row => row.root) };
  const permissions = { protect: async () => {}, verify: async () => {}, verifyTree: async () => {} };
  const deps = { platform: 'win32', env: { PI_CODING_AGENT_DIR: agent, LOCALAPPDATA: base, PATH: apps }, home: base, nodeVersion: process.versions.node, nodeExecutable: process.execPath,
    locate: async () => process.execPath, detect: async () => 'omp/18.8.6', startCheck: async () => {}, which: async () => null, openSessions: async () => 0, ownNode: undefined, modelRoles: undefined,
    permissions, tasks: undefined, selfTest: undefined, reinstall: async () => ({ ok: true, text: '' }), registerUninstall: (root, options) => registerInstallation(root, { ...options, registry }),
    uninstallDeps: { ...uninstallDefaults, platform: 'win32', registry, processes: async () => [], permissions, integration: { read: async () => null, remove: async () => {} }, audit: async () => [], tasks: { query: async () => null, remove: async () => 'absent' } },
    stdout: text => out.push(text), stderr: text => err.push(text), appProcesses: async () => [], claudeDataDirs: async () => [] };
  assert.equal(await main(['install'], deps), 0, err.join('\n'));
  const managed = path.join(base, 'OMP Session Bridge Local', 'runtime', 'current'), root = path.dirname(path.dirname(managed));
  const calls = [], opened = [], tasks = [];
  const roles = { default: 'test/writer-a', advisor: 'test/advisor-a', slow: 'test/writer-a' };
  // The fake OMP: the model list, the roles, and the one short call that saves a session for the lane's folder.
  const laneRun = async (exe, args, options) => {
    calls.push(args.join(' '));
    if (args[0] === 'models') await w.race?.();
    if (args[0] === 'models') return { code: 0, stdout: JSON.stringify({ models: ['writer-a', 'writer-b', 'advisor-a', 'advisor-b'].map(id => ({ provider: 'test', kind: 'chat', id, selector: 'test/' + id })).concat([{ provider: 'test', kind: 'embedding', id: 'vec', selector: 'test/vec' }], ['claude-a', 'claude-b'].map(id => ({ provider: 'anthropic', kind: 'chat', id, selector: 'anthropic/' + id, cost: { input: id === 'claude-a' ? 1 : 3 } })), w.moreModels ?? []) }), stderr: '' };
    if (args[0] === 'config' && args[1] === 'path') return { code: 0, stdout: (w.agentFolder ?? agent) + '\n', stderr: '' };
    if (args[0] === 'config') return { code: 0, stdout: JSON.stringify({ key: 'modelRoles', value: roles }), stderr: '' };
    const config = args.find(arg => arg.startsWith('--config='));
    if (config) { w.creationConfig = await fs.readFile(config.slice(9), 'utf8'); w.creationEnv = options.env; } // read while the call runs: the file is removed after it
    const id = args.find(arg => arg.startsWith('--session-id=')).slice(13), cwd = args.find(arg => arg.startsWith('--cwd=')).slice(6);
    if (w.bootstrap) return w.bootstrap({ id, cwd, sessions });
    if (w.failSession) return { code: 1, stdout: '', stderr: 'network down\nAuthorization: Bearer abc123\npassword=hunter2\napi key abc123 rejected' };
    await fs.writeFile(path.join(sessions, `${id}.jsonl`), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n');
    return { code: 0, stdout: 'ready', stderr: '' };
  };
  const w = { base, root, managed, deps, out, err, calls, opened, tasks, roles, failSession: false, sessions };
  w.run = async (args, over = {}) => {
    out.length = err.length = 0;
    const code = await main(['lane', 'new', ...args], { ...deps, managed, laneRun, laneOpen: o => opened.push(o), laneReadyMs: 200, lanePollMs: 5,
      laneDiagnostic: async () => ({ idle: true, sessionMatches: true, supervisorLockHeld: true }),
      laneStartTask: async a => { const planId = await a.enqueue(); tasks.push({ model: a.model, planId, state: a.store.config.root }); return { started: true, planId }; }, ...over });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  w.task = path.join(base, 'task.md'); await fs.writeFile(w.task, 'Fix the readme.\r\nSecond line \u00e9.\n');
  w.lanes = path.join(base, 'Lanes'); await fs.mkdir(w.lanes);
  w.registryBytes = () => fs.readFile(path.join(root, 'connections', 'connections.json'));
  w.tree = async dir => (await fs.readdir(dir, { recursive: true })).sort();
  return w;
}

test('pots uninstall removes an install that holds the launcher of a lane made with lane new, also after the lane is closed and its folder is gone', async t => {
  const w = await world(t);
  assert.equal((await w.run(['smoke', '--task', w.task, '--folder', w.lanes])).code, 0, w.err.join('\n'));
  assert.equal(await main(['lane', 'close', 'smoke'], { ...w.deps, managed: w.managed }), 0, w.err.join('\n'));
  await fs.rm(path.join(w.lanes, 'smoke'), { recursive: true, force: true });
  await fs.access(path.join(w.root, 'launchers', 'smoke', 'Start-OMP.ps1'));
  w.out.length = 0;
  assert.equal(await main(['uninstall', '--remove-settings'], { ...w.deps, managed: w.managed, interactive: () => false }), 0, w.out.join('\n'));
  await assert.rejects(fs.access(w.root), { code: 'ENOENT' });
});

test('--dry-run prints the plan and writes nothing: no folder, no settings file, no model call', async t => {
  const w = await world(t), before = [await w.tree(w.base), await w.registryBytes()];
  const shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--dry-run']);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out, ['Dry run: nothing was created and no model was called.', `Lane docs-fix would start in ${path.join(w.lanes, 'docs-fix')} (empty).`, '  Writer:  test/writer-a', '  Advisor: test/advisor-a', '  Limits:  none',
    'Starting it makes one short model call on test/writer-a to create the session, then sends your task.'].join('\n'));
  assert.deepEqual(w.calls, ['models --json', 'config get modelRoles --json', 'config path'], 'the last call only looks for OMP\'s advisor list');
  assert.deepEqual([await w.tree(w.base), await w.registryBytes()], before);
});

test('the call that creates the session runs with the advisor off, also when the lane has an advisor, and leaves no file behind', async t => {
  const w = await world(t);
  const made = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--advisor', 'test/advisor-b']);
  assert.equal(made.code, 0, made.err);
  assert.match(w.creationConfig, /^advisor:\n  enabled: false\n/m, 'OMP is told to run that one call without an advisor');
  assert.ok(w.calls.some(call => call.startsWith('--print --config=')), 'the call is passed the file');
  assert.deepEqual((await fs.readdir(w.root)).filter(name => /^create-.*\.yml$/.test(name)), [], 'the file is removed');
});

test('a Note line says when OMP\'s advisor list pins another model than the one chosen, and never when it is the same or --no-advisor is used', async t => {
  const w = await world(t), list = path.join(w.base, 'agent', 'WATCHDOG.yml'), args = ['docs-fix', '--task', w.task, '--folder', w.lanes, '--dry-run'];
  assert.doesNotMatch((await w.run(args)).out, /Note:/, 'no roster, no note');
  await fs.writeFile(list, 'advisors:\n  - name: Main advisor\n    enabled: true\n    model: test/advisor-b\n');
  const shown = await w.run(args);
  assert.match(shown.out, /\n  Advisor: test\/advisor-a\nNote: OMP's advisor list pins the advisor "Main advisor" to test\/advisor-b, so OMP may use that model instead\. Next: run pots doctor --fix-advisor to see the change\.\n  Limits:/);
  assert.doesNotMatch((await w.run([...args, '--advisor', 'test/advisor-b'])).out, /Note:/);
  assert.doesNotMatch((await w.run([...args, '--no-advisor'])).out, /Note:/);
});

test('a model OMP does not list, or a list OMP cannot give, stops the command in plain words and creates nothing', async t => {
  const w = await world(t), before = await w.tree(w.base);
  const missing = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--writer', 'test/writer-z']);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /^OMP does not list the writer model test\/writer-z, so no lane was started\. Models OMP lists that look close: none\. Next: pick one from omp models, or leave it out to use OMP's own default model\.$/);
  assert.match((await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--advisor', 'test/advisor'])).err, /advisor model test\/advisor.*look close: test\/advisor-a, test\/advisor-b\./);
  for (const bad of [{ code: 1, stdout: '', stderr: 'x' }, { code: 0, stdout: 'not json', stderr: '' }]) {
    const stopped = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes], { laneRun: async () => bad });
    assert.match(stopped.err, /^Pi on the Side could not read OMP's model list, so no lane was started\./);
  }
  assert.deepEqual(await w.tree(w.base), before);
});

test('a taken name, an existing folder, a task that cannot be read and a ROMS folder each stop before anything is written', async t => {
  const w = await world(t), { connections } = JSON.parse(await w.registryBytes()), taken = connections[0].name;
  await fs.mkdir(path.join(w.lanes, 'busy'));
  await fs.mkdir(path.join(w.base, 'Roms', 'x'), { recursive: true });
  const before = [await w.tree(w.base), await w.registryBytes()];
  assert.match((await w.run([taken, '--task', w.task, '--folder', w.lanes])).err, new RegExp(`^There is already a lane called ${taken}\\. Next:`));
  assert.match((await w.run(['busy', '--task', w.task, '--folder', w.lanes])).err, /already exists, so no lane was started and nothing in it was touched/);
  assert.match((await w.run(['docs-fix', '--task', path.join(w.base, 'missing.md'), '--folder', w.lanes])).err, /could not be read \(it must be a text file of at most 64 KB\)\. No lane was started\./);
  assert.equal((await w.run(['docs-fix', '--task', w.task, '--folder', path.join(w.base, 'Roms', 'x')])).err, 'Pi on the Side does not create lanes in or copy from a folder named ROMS, so no lane was started.');
  assert.match((await w.run(['docs-fix', '--task', w.task])).err, /^No lanes folder is set, so no lane was started\./);
  assert.equal((await w.run(['docs-fix'])).code, 2);
  assert.deepEqual([await w.tree(w.base), await w.registryBytes()], before, 'folders, files and the lane list are exactly as they were');
});

test('a lane name over 32 characters, with capitals, or not starting with a letter is refused with the rule, and nothing is written or asked of OMP', async t => {
  const w = await world(t);
  const before = [await w.tree(w.base), await w.registryBytes()], callsBefore = w.calls.length;
  for (const bad of ['a'.repeat(33), 'Docs-Fix', '1docs-fix', 'docs_fix']) {
    const result = await w.run([bad, '--task', w.task, '--folder', w.lanes]);
    assert.equal(result.code, 1, bad);
    assert.match(result.err, /at most 32 characters/, bad);
    assert.match(result.err, /Nothing was changed\./, bad);
  }
  assert.deepEqual([await w.tree(w.base), await w.registryBytes()], before);
  assert.equal(w.calls.length, callsBefore, 'OMP was not called');
  // 32 characters passes the name check (it stops later, at the missing lanes folder, not at the name).
  const ok = await w.run(['a'.repeat(32), '--task', w.task]);
  assert.doesNotMatch(ok.err, /at most 32 characters/);
});

test('when OMP saves no session, no text from OMP is shown, nothing is bound, and the message says what stays and how to start again', async t => {
  const w = await world(t), before = await w.registryBytes(), work = path.join(w.lanes, 'docs-fix'), args = ['docs-fix', '--task', w.task, '--folder', w.lanes];
  w.failSession = true;
  const failed = await w.run(args);
  assert.equal(failed.code, 1);
  assert.equal(failed.err, `OMP did not save a new session for the lane, so no lane was started. OMP stopped with exit code 1. Left behind: the lane folder ${work}. Pi on the Side did not remove it. To start again, use another lane name. Next: run omp in a terminal to see what OMP says, then start again.`);
  assert.deepEqual(await w.registryBytes(), before);
  assert.deepEqual(await w.tree(w.lanes), ['docs-fix'], 'only the lane folder: no staging folder, no settings or rules file');
  await assert.rejects(fs.stat(path.join(w.root, 'setup.lock')), { code: 'ENOENT' });
  assert.equal(w.opened.length, 0, 'no window was opened');
  w.failSession = false;
  assert.match((await w.run(args)).err, /already exists, so no lane was started and nothing in it was touched/);
  assert.equal((await w.run(['docs-two', '--task', w.task, '--folder', w.lanes])).code, 0, 'another name works');
  await fs.rename(work, work + '-old');
  assert.equal((await w.run(args)).code, 0, 'and so does the same name once the folder is moved');
});

test('a failed start after the lane folder exists deletes nothing in it, and names an OMP session it left behind without connecting it', async t => {
  const w = await world(t), source = path.join(w.base, 'project'), work = path.join(w.lanes, 'docs-fix'), before = await w.registryBytes();
  await fs.mkdir(path.join(source, 'sub'), { recursive: true }); await fs.writeFile(path.join(source, 'a.txt'), 'a'); await fs.writeFile(path.join(source, 'sub', 'b.txt'), 'b');
  let saved;
  // OMP saves the requested session and a file of its own, then fails.
  w.bootstrap = async ({ id, cwd, sessions }) => { saved = id; await fs.writeFile(path.join(cwd, 'mine.txt'), 'not from the start'); await fs.writeFile(path.join(sessions, `${id}.jsonl`), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n'); return { code: 1, stdout: '', stderr: '' }; };
  const failed = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--source', source]);
  assert.equal(failed.code, 1);
  assert.ok(failed.err.startsWith('The lane could not start: OMP saved a session, but it was not used.'), failed.err);
  assert.ok(failed.err.includes(`Left behind: the lane folder ${work}; the OMP session ${saved} (OMP keeps it; it was not connected to a lane).`), failed.err);
  assert.doesNotMatch(failed.err, /Nothing was left behind/);
  assert.deepEqual(await w.tree(work), ['a.txt', 'mine.txt', 'sub', path.join('sub', 'b.txt')], 'every file is still there');
  assert.deepEqual(await w.registryBytes(), before, 'the session was not connected');
});

test('a copy that fails deletes nothing: the staging folder stays, its path is in the message, and the source stays', async t => {
  const w = await world(t), source = path.join(w.base, 'project'), lanes = path.join(w.base, 'NewLanes');
  await fs.mkdir(path.join(source, 'Roms'), { recursive: true }); await fs.writeFile(path.join(source, 'a.txt'), 'a');
  const failed = await w.run(['docs-fix', '--task', w.task, '--folder', lanes, '--source', source]);
  assert.equal(failed.code, 1);
  const staging = (await fs.readdir(lanes)).filter(name => name.startsWith('docs-fix.starting-'));
  assert.equal(staging.length, 1, 'the staging folder is still there');
  assert.ok(failed.err.includes(path.join(lanes, staging[0])) && /safe for you to look at and delete yourself/.test(failed.err) && !/Nothing was left behind|was removed/.test(failed.err), failed.err);
  assert.deepEqual((await fs.readdir(source)).sort(), ['Roms', 'a.txt']);
});

test('when a lane folder this run made cannot be removed, or the starter files cannot be written, the message tells what really happened', async t => {
  const w = await world(t), real = fs.writeFile, realRmdir = fs.rmdir;
  // A lanes folder this run made that cannot be removed is named, never reported as gone. The source holds only a ROMS folder, so the copy fails with an empty staging folder.
  const noRoom = path.join(w.base, 'NewLanes'), only = path.join(w.base, 'OnlyRoms');
  await fs.mkdir(path.join(only, 'Roms'), { recursive: true });
  t.mock.method(fs, 'rmdir', async (dir, ...rest) => { if (String(dir) === noRoom) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return realRmdir(dir, ...rest); });
  const stuck = await w.run(['docs-a', '--task', w.task, '--folder', noRoom, '--source', only]);
  assert.match(stuck.err, /Left behind: the lanes folder .*NewLanes .*still there/); assert.doesNotMatch(stuck.err, /Nothing was left behind/);
  t.mock.restoreAll();
  // A starter file fails after the lane is on the list: closed again, or not confirmed.
  t.mock.method(fs, 'writeFile', async (file, ...rest) => { if (/task\.md\..*\.tmp$/.test(String(file))) throw Object.assign(new Error('disk'), { code: 'EIO' }); return real(file, ...rest); });
  const closed = await w.run(['docs-b', '--task', w.task, '--folder', w.lanes]);
  assert.equal(closed.code, 1); assert.match(closed.err, /lane docs-b was taken off the list again, but its saved state keeps the name, so use another lane name/);
  assert.ok(!JSON.parse(await w.registryBytes()).connections.some(row => row.name === 'docs-b'));
  t.mock.method(fs, 'copyFile', async () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); });
  const unsure = await w.run(['docs-c', '--task', w.task, '--folder', w.lanes]);
  assert.equal(unsure.code, 1); assert.match(unsure.err, /lane docs-c may still be on your list without its starter files \(that could not be confirmed\).*use another lane name; ask Pi on the Side to close it later with pots lane close docs-c \(it may refuse if it is your only lane\)/);
  assert.doesNotMatch(unsure.err, /can be reused|works again/);
});

test('--folder is remembered by changing only that one setting, even when settings.json was changed while the lane started', async t => {
  const w = await world(t), file = path.join(w.root, 'lane-starter', 'settings.json');
  w.bootstrap = async ({ id, cwd, sessions }) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, lanesFolder: '', writer: '', advisor: '', advisorFollowUps: 4, warnCost: '', maxCost: '', maxTime: '' }));
    await fs.writeFile(path.join(sessions, `${id}.jsonl`), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n');
    return { code: 0, stdout: 'ready', stderr: '' };
  };
  const ok = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes]);
  assert.equal(ok.code, 0, ok.err);
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual([saved.advisorFollowUps, saved.lanesFolder], [4, w.lanes], 'their change is kept and the folder is added');
});

test('--folder is not remembered when settings.json changes between the last look and the write', async t => {
  const w = await world(t), file = path.join(w.root, 'lane-starter', 'settings.json'), real = fs.readFile, edited = JSON.stringify({ version: 1, lanesFolder: '', writer: '', advisor: '', advisorFollowUps: 3, warnCost: '', maxCost: '', maxTime: '' });
  let reads = 0;
  t.mock.method(fs, 'readFile', async (name, ...rest) => { const bytes = await real(name, ...rest); if (String(name) === file && ++reads === 1) await fs.writeFile(file, edited); return bytes; });
  const ok = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes]);
  assert.equal(ok.code, 0, ok.err); assert.match(ok.out, /was not saved as your lanes folder/);
  assert.equal(await fs.readFile(file, 'utf8'), edited, 'their save is untouched');
});

test('a folder another program made at the real staging name is never touched', async t => {
  const w = await world(t), fixed = Buffer.from('aabbccddeeff', 'hex'), realBytes = crypto.randomBytes, staging = path.join(w.lanes, `docs-fix.starting-${fixed.toString('hex')}`);
  t.mock.method(crypto, 'randomBytes', size => (size === 6 ? fixed : realBytes(size)));
  await fs.mkdir(staging); await fs.writeFile(path.join(staging, 'theirs.txt'), 'theirs');
  const shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes]);
  assert.equal(shown.code, 1);
  assert.equal(await fs.readFile(path.join(staging, 'theirs.txt'), 'utf8'), 'theirs');
  assert.deepEqual(await w.tree(w.lanes), [path.basename(staging), path.join(path.basename(staging), 'theirs.txt')], 'nothing else was made either');
});

test('a lane is bound only to a session the start can prove is its own: the OMP call must have succeeded, and the session has the requested id or is the one session in the new folder', async t => {
  const w = await world(t), before = await w.registryBytes();
  const stray = async (cwd, sessions, id = crypto.randomUUID()) => { await fs.writeFile(path.join(sessions, `${id}.jsonl`), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n'); return id; };
  // 1. The OMP call fails while another session for the same folder appears: it is not bound, and no task is queued.
  w.bootstrap = async ({ cwd, sessions }) => { await stray(cwd, sessions); return { code: 1, stdout: '', stderr: '' }; };
  const failed = await w.run(['docs-a', '--task', w.task, '--folder', w.lanes]);
  assert.equal(failed.code, 1); assert.match(failed.err, /^The lane could not start: OMP saved a session, but it was not used\. OMP stopped with exit code 1\. Left behind: the lane folder .*; the OMP session \S+ \(OMP keeps it; it was not connected to a lane\)\./);
  assert.deepEqual(await w.registryBytes(), before); assert.equal(w.opened.length, 0, 'no window'); assert.equal(w.tasks.length, 0, 'no task');
  // 2. The call worked but two other sessions are in the folder: nothing shows which one is ours.
  w.bootstrap = async ({ cwd, sessions }) => { await stray(cwd, sessions); await stray(cwd, sessions); return { code: 0, stdout: 'ready', stderr: '' }; };
  assert.equal((await w.run(['docs-b', '--task', w.task, '--folder', w.lanes])).code, 1);
  assert.deepEqual(await w.registryBytes(), before);
  // 3. The call worked and OMP saved the session under another id: the one session in the new folder is ours.
  let saved; w.bootstrap = async ({ cwd, sessions }) => { saved = await stray(cwd, sessions); return { code: 0, stdout: 'ready', stderr: '' }; };
  const worked = await w.run(['docs-c', '--task', w.task, '--folder', w.lanes]);
  assert.equal(worked.code, 0, worked.err);
  assert.equal(JSON.parse(await w.registryBytes()).connections.find(row => row.name === 'docs-c').binding.sessionId, saved);
});

test('a task file inside a ROMS folder is refused before it is opened, and a source that holds a ROMS folder is refused before it is copied', async t => {
  const w = await world(t), roms = 'Pi on the Side does not create lanes in or copy from a folder named ROMS, so no lane was started.';
  const inRoms = path.join(w.base, 'Roms', 'x', 'task.md');
  await fs.mkdir(path.dirname(inRoms), { recursive: true }); await fs.writeFile(inRoms, '');
  // The file is empty: opening it first would have given the "could not be read" message instead.
  assert.equal((await w.run(['docs-fix', '--task', inRoms, '--folder', w.lanes])).err, roms);
  assert.equal((await w.run(['roms', '--task', w.task, '--folder', w.lanes])).err, roms, 'the new lane folder itself may not be named ROMS');
  const parent = path.join(w.base, 'Games');
  await fs.mkdir(path.join(parent, 'deep', 'Roms'), { recursive: true }); await fs.writeFile(path.join(parent, 'ok.txt'), 'ok'); await fs.writeFile(path.join(parent, 'deep', 'Roms', 'game.bin'), 'big');
  const shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--source', parent]);
  assert.equal(shown.code, 1);
  assert.ok(shown.err.startsWith(`The folder ${parent} holds a folder named ROMS, and Pi on the Side never copies one, so no lane was started. Next: pick a --source that has no folder named ROMS in it. Left behind: the private staging folder `), shown.err);
  assert.ok(!(await fs.readdir(w.lanes)).some(name => name === 'docs-fix'), 'no lane folder was made');
});

test('a file named roms is copied like any file, and a --source that is itself named .git is refused before anything is created', async t => {
  const w = await world(t), source = path.join(w.base, 'project'), git = path.join(w.base, '.git');
  await fs.mkdir(path.join(source, 'assets'), { recursive: true }); await fs.writeFile(path.join(source, 'assets', 'roms'), 'just a file');
  await fs.mkdir(git); await fs.writeFile(path.join(git, 'HEAD'), 'x');
  const tree = await w.tree(w.base), refused = await w.run(['docs-git', '--task', w.task, '--folder', w.lanes, '--source', git]);
  assert.equal(refused.code, 1); assert.match(refused.err, /is named \.git, which Pi on the Side never copies, so no lane was started/);
  assert.deepEqual(await w.tree(w.base), tree);
  const ok = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--source', source]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(await fs.readFile(path.join(w.lanes, 'docs-fix', 'assets', 'roms'), 'utf8'), 'just a file');
});

test('settings can never ask for more than 5 follow-ups per task', async t => {
  const w = await world(t), folder = path.join(w.root, 'lane-starter');
  await fs.mkdir(folder, { recursive: true });
  for (const [value, ok] of [[0, true], [5, true], [6, false], [2.5, false], [-1, false], ['2', false]]) {
    await fs.writeFile(path.join(folder, 'settings.json'), JSON.stringify({ version: 1, lanesFolder: '', writer: '', advisor: '', advisorFollowUps: value, warnCost: '', maxCost: '', maxTime: '' }));
    const shown = await w.run(['--settings']);
    assert.equal(shown.code, ok ? 0 : 1, String(value));
    if (!ok) assert.match(shown.err, /advisorFollowUps: use a whole number from 0 to 5/);
  }
});

test('a full run saves the lane record, the rules (yours plus the fixed block), the task copy and the overlay, opens the window and sends the first message', async t => {
  const w = await world(t);
  const shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--max-time', '2h', '--details']);
  assert.equal(shown.code, 0, shown.err);
  const work = path.join(w.lanes, 'docs-fix'), { connections } = JSON.parse(await w.registryBytes()), lane = connections.find(row => row.name === 'docs-fix');
  assert.ok(lane, 'the lane is on the list');
  const start = path.join(w.root, 'lane-starter', 'lanes', path.basename(lane.root));
  assert.match(shown.out, new RegExp(`^Lane docs-fix started and is working on your task\\.\\n  Folder:  ${work.replaceAll('\\', '\\\\')}\\n  Writer:  test/writer-a\\n  Advisor: test/advisor-a\\n  State folder: `));
  assert.match(shown.out, /Saved .*Lanes as your lanes folder for next time\.\nWatch it with: pots lane state docs-fix$/);
  assert.deepEqual((await fs.readFile(path.join(start, 'task.md'))), await fs.readFile(w.task), 'the task copy is byte for byte the file');
  const record = JSON.parse(await fs.readFile(path.join(start, 'record.json'), 'utf8'));
  assert.deepEqual({ ...record, createdAt: undefined }, { version: 1, name: 'docs-fix', createdAt: undefined, workFolder: work, writer: 'test/writer-a', advisor: { mode: 'on', chosen: 'test/advisor-a' }, followUps: 2, finishLine: 'LANE-FINISHED' });
  const rules = await fs.readFile(path.join(start, 'rules.md'), 'utf8');
  assert.ok(rules.startsWith(DEFAULT_RULES.trimEnd() + '\n\n# How to finish (added by Pi on the Side)\n\n- An advisor may review your turns'));
  assert.match(rules, /end your final reply with this line on its own, exactly as written: LANE-FINISHED\n/);
  assert.equal(await fs.readFile(path.join(start, 'omp-overlay.yml'), 'utf8'), `# Written by Pi on the Side for lane docs-fix. Do not edit; start a new lane to change it.\nadvisor:\n  enabled: true\nmodelRoles:\n  default: "test/writer-a"\n  advisor: "test/advisor-a"\n  slow: "test/writer-a"\n`);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(w.root, 'lane-starter', 'settings.json'), 'utf8')).lanesFolder, w.lanes);
  assert.equal(w.opened.length, 1); assert.equal(w.opened[0].state, lane.root); assert.deepEqual(w.opened[0].limits, ['--max-time', '2h']);
  assert.equal(w.tasks[0].model, 'test/writer-a');
  const plan = JSON.parse(await fs.readFile(path.join(lane.root, 'plans', w.tasks[0].planId + '.json'), 'utf8'));
  assert.equal(plan.steps[0].prompt, firstMessage('docs-fix', lane.root));
  // An advisor chosen on the command line replaces only the advisor role; no advisor leaves the overlay switching it off and drops the advisor bullet.
  assert.equal((await w.run(['other-lane', '--task', w.task, '--writer', 'test/writer-b', '--advisor', 'test/advisor-b'])).code, 0);
  const second = JSON.parse(await w.registryBytes()).connections.find(row => row.name === 'other-lane');
  assert.match(await fs.readFile(path.join(w.root, 'lane-starter', 'lanes', path.basename(second.root), 'omp-overlay.yml'), 'utf8'), /  default: "test\/writer-a"\n  advisor: "test\/advisor-b"\n/);
  assert.equal((await w.run(['quiet-lane', '--task', w.task, '--no-advisor'])).code, 0);
  const third = JSON.parse(await w.registryBytes()).connections.find(row => row.name === 'quiet-lane');
  assert.equal(await fs.readFile(path.join(w.root, 'lane-starter', 'lanes', path.basename(third.root), 'omp-overlay.yml'), 'utf8'), '# Written by Pi on the Side for lane quiet-lane. Do not edit; start a new lane to change it.\nadvisor:\n  enabled: false\n');
  assert.ok(!(await fs.readFile(path.join(w.root, 'lane-starter', 'lanes', path.basename(third.root), 'rules.md'), 'utf8')).includes('An advisor may review'));
  assert.match(w.out.join('\n'), /Advisor: off/);
});

test('the window opener hands paths with spaces and an apostrophe over in environment variables, never inside the command text', () => {
  const seen = [];
  openLaneWindow({ node: "<folder with spaces>\\node's\\node.exe", cli: "<my apps>\\o'brien\\bridge.mjs", state: "<lane state>\\it's here", limits: ['--max-time', '2h'],
    env: { PATH: 'x', OMP_BRIDGE_CONTROLLER: 'secret-file' }, spawnFn: (...call) => { seen.push(call); return { once() {} }; } });
  const [[exe, args, options]] = seen, script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.equal(exe, 'powershell.exe');
  assert.equal(options.env.POTS_CLI, "<my apps>\\o'brien\\bridge.mjs"); assert.equal(options.env.POTS_STATE, "<lane state>\\it's here");
  assert.equal(options.env.POTS_NODE, "<folder with spaces>\\node's\\node.exe"); assert.equal(options.env.POTS_LIMITS, '--max-time 2h');
  assert.ok(!('OMP_BRIDGE_CONTROLLER' in options.env), 'the controller credential is not passed on');
  assert.ok(!/lane state|brien|folder with spaces/.test(script), 'no value is pasted into the script');
});

// The real thing, with no stand-in: the opener's PowerShell has to start the program it is given, in a window that has a terminal. Spawned detached (1.0.18), that PowerShell had no console and ended without starting anything, so no lane ever came up. A console window flashes for a moment.
test('the window opener really starts the program it is given, in a window with a terminal', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "bridge window 's "));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const probe = path.join(dir, 'probe.mjs'), marker = path.join(dir, 'ran.json'), state = path.join(dir, 'lane state');
  await fs.writeFile(probe, "import fs from 'node:fs'; fs.writeFileSync(process.env.POTS_TEST_MARKER, JSON.stringify({ args: process.argv.slice(2), terminal: process.stdin.isTTY === true }));\n");
  openLaneWindow({ node: process.execPath, cli: probe, state, limits: ['--max-time', '2h'], env: { ...process.env, POTS_TEST_MARKER: marker } });
  let ran;
  for (let tries = 0; !ran && tries < 300; tries++) {
    ran = await fs.readFile(marker, 'utf8').then(JSON.parse, () => undefined);
    if (!ran) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ran, 'the window command never started the program');
  assert.deepEqual(ran, { args: ['start', state, '--confirm-offline', '--no-update', '--max-time', '2h'], terminal: true });
});

test('the window opener, given a lane to restore, really starts the restore command in a window with a terminal', { skip: process.platform !== 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "bridge window 's "));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const probe = path.join(dir, 'probe.mjs'), marker = path.join(dir, 'ran.json');
  await fs.writeFile(probe, "import fs from 'node:fs'; fs.writeFileSync(process.env.POTS_TEST_MARKER, JSON.stringify({ args: process.argv.slice(2), terminal: process.stdin.isTTY === true }));\n");
  assert.equal(await openLaneWindow({ node: process.execPath, cli: probe, restore: 'alpha', limits: ['--max-time', '2h'], env: { ...process.env, POTS_TEST_MARKER: marker } }), true);
  let ran;
  for (let tries = 0; !ran && tries < 300; tries++) {
    ran = await fs.readFile(marker, 'utf8').then(JSON.parse, () => undefined);
    if (!ran) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(ran, 'the window command never started the program');
  assert.deepEqual(ran, { args: ['lane', 'restore', 'alpha', '--max-time', '2h'], terminal: true });
});

test('the window opener answers false when the window cannot be started, so a caller never reports a window that is not there', { skip: process.platform !== 'win32' }, async t => {
  const missing = path.join(await fs.realpath(os.tmpdir()), 'no such folder', 'node.exe');
  assert.equal(await openLaneWindow({ node: missing, cli: 'x.mjs', restore: 'alpha', limits: [], env: process.env }), false);
});

test('a lane that is not confirmed ready within the wait gets no task, and the message says only what is known and what to do next', async t => {
  const w = await world(t), late = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes], { laneDiagnostic: async () => null });
  const lane = JSON.parse(await w.registryBytes()).connections.find(row => row.name === 'docs-fix');
  assert.equal(late.code, 3); assert.equal(w.opened.length, 1, 'the window was started'); assert.equal(w.tasks.length, 0, 'no task was sent');
  assert.doesNotMatch(late.err, /window opened/, 'the starter cannot tell that the window opened');
  assert.match(late.err, /could not confirm within a minute that OMP is ready, so the task was not sent\. Run pots lane list to see if the lane is running\. Next: /);
  assert.ok(late.err.endsWith(`pots lane send docs-fix "${firstMessage('docs-fix', lane.root)}"`), 'the exact command that sends the task by hand is printed');
});

// A lane started by the fake run, ready to be started the way its window would start it.
async function startedLane(t, ...flags) {
  const w = await world(t);
  assert.equal((await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, ...flags])).code, 0, w.err.join('\n'));
  const row = JSON.parse(await w.registryBytes()).connections.find(item => item.name === 'docs-fix');
  return { w, row, state: row.root, session: row.binding.sessionFile };
}
const preview = async (w, state) => { const out = []; assert.equal(await main(['start', state], { ...w.deps, managed: undefined, stdout: text => out.push(text) }), 0); return JSON.parse(out.join('\n')).args; };

test('start gives a lane with a starter record its rules, overlay and --advisor, and gives a lane without one nothing extra', async t => {
  const { w, state } = await startedLane(t);
  const where = path.join(w.root, 'lane-starter', 'lanes', path.basename(state)), args = await preview(w, state);
  assert.deepEqual(args.filter(arg => /^--(append-system-prompt|config|advisor)/.test(arg)), [`--append-system-prompt=${path.join(where, 'rules.md')}`, `--config=${path.join(where, 'omp-overlay.yml')}`, '--advisor']);
  assert.ok(args.indexOf('--advisor') < args.indexOf('--resume'), 'before the session arguments');
  const older = JSON.parse(await w.registryBytes()).connections.find(row => row.name !== 'docs-fix');
  assert.ok(!(await preview(w, older.root)).some(arg => /^--(append-system-prompt|config|advisor)/.test(arg)), 'a lane started before pots lane new starts as it always did');
  const off = await world(t);
  assert.equal((await off.run(['quiet', '--task', off.task, '--folder', off.lanes, '--no-advisor'])).code, 0);
  const quiet = JSON.parse(await off.registryBytes()).connections.find(row => row.name === 'quiet');
  assert.ok(!(await preview(off, quiet.root)).includes('--advisor'));
});

// A finished lane with an advisor note older than 30 seconds, started the way its window would start it. `deliver` false: OMP never saves the queued follow-up as a user turn.
// The fake OMP reads nothing but the plans folder, so it delivers whether or not the saved count can be read.
async function followUpRun(t, { deliver = true, saved, cap, lockPid = process.pid, launchedPid = process.pid, parentPid } = {}) {
  const { w, row, state, session } = await startedLane(t), now = Date.now(), at = ms => new Date(now + ms).toISOString();
  const line = value => JSON.stringify(value) + '\n', counter = path.join(state, 'control', 'lane-advisor.json');
  await fs.writeFile(session, (await fs.readFile(session, 'utf8')) +
    line({ type: 'message', timestamp: at(-60000), message: { role: 'user', content: 'Pi on the Side task for lane docs-fix.' } }) +
    line({ type: 'message', timestamp: at(-41000), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Report written.\nLANE-FINISHED' }] } }) +
    line({ type: 'custom_message', customType: 'advisor', timestamp: at(-40000), content: '<advisory advisor="Test advisor" severity="concern">x</advisory>' }));
  await fs.writeFile(path.join(state, 'control', 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, observedAt: now, supervisorClosed: false, supervisorLockHeld: true, idle: true, sessionMatches: true, ...(parentPid ? { pid: lockPid, parentPid } : {}) }));
  if (cap) { const record = path.join(w.root, 'lane-starter', 'lanes', path.basename(state), 'record.json'); await fs.writeFile(record, JSON.stringify({ ...JSON.parse(await fs.readFile(record, 'utf8')), followUps: cap })); }
  if (saved !== undefined) await fs.writeFile(counter, typeof saved === 'function' ? saved(at(-60000)) : saved);
  // The first task has long been handled by OMP.
  const { store } = await loadSetup(state);
  for (const id of await store.ids()) await store.save({ version: 1, id, sessionId: row.binding.sessionId, state: 'failed', reason: 'restart', nextStep: 0, updatedAt: now });
  const acts = [], seen = new Set(); let advise, atQueue = null;
  const omp = setInterval(async () => { try {
    for (const name of (await fs.readdir(path.join(state, 'plans')).catch(() => [])).filter(item => item.endsWith('.json'))) {
      if (seen.has(name)) continue;
      const plan = JSON.parse(await fs.readFile(path.join(state, 'plans', name), 'utf8')); seen.add(name);
      if (!plan.steps[0].prompt.startsWith('Pi on the Side follow-up:')) continue;
      atQueue = await fs.readFile(counter, 'utf8').then(text => JSON.parse(text)).catch(() => null);
      if (deliver) await fs.appendFile(session, line({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'user', content: planStepText(plan.id, 0, plan.steps[0].prompt) } }));
    }
  } catch { /* the folder is gone: the test is over */ } }, 10);
  t.after(() => clearInterval(omp));
  const code = await main(['start', state, '--confirm-offline'], { ...w.deps, managed: undefined, continueWaitMs: deliver ? 5000 : 300, recoverPollMs: 10, lease: async () => ({ held: [], unknown: [] }),
    watch: async options => { advise = options.advise; return { status: 'off', setChildPid() {}, stop: async () => {} }; },
    launch: async call => { await fs.writeFile(path.join(state, `supervisor-${row.binding.sessionId}.lock`), JSON.stringify({ version: 1, pid: lockPid, up: os.uptime(), startedAt: now, sessionId: row.binding.sessionId })); call.onSpawn(launchedPid, async () => true); acts.push(await advise(), await advise()); return 0; } });
  clearInterval(omp);
  assert.equal(code, 0, w.err.join('\n'));
  const prompts = []; for (const name of (await fs.readdir(path.join(state, 'plans'))).filter(item => item.endsWith('.json'))) prompts.push(JSON.parse(await fs.readFile(path.join(state, 'plans', name), 'utf8')).steps[0].prompt);
  return { w, acts, atQueue, followUps: prompts.filter(prompt => prompt.startsWith('Pi on the Side follow-up:')), counted: await fs.readFile(counter, 'utf8').catch(() => null) };
}

test('a finished lane with an advisor note older than 30 seconds gets exactly one follow-up, confirmed in the session, logged as one ADVISOR line, and pots lane state shows it', async t => {
  const { w, acts, atQueue, followUps, counted } = await followUpRun(t);
  assert.deepEqual(acts, [{ act: 'sent', n: 1, max: 2, notes: 1 }, undefined], 'one follow-up; the second look sees the lane is waiting for its answer');
  assert.deepEqual(followUps, [followUpText(1)]);
  assert.equal(atQueue.sent, 1, 'counted on disk before the lane could receive the follow-up');
  assert.equal(JSON.parse(counted).sent, 1);
  const shown = []; await main(['lane', 'state', 'docs-fix'], { ...w.deps, managed: w.managed, stdout: text => shown.push(text) });
  assert.match(shown.join('\n'), /; advisor "Test advisor", 1 note\(s\) not answered yet - follow-ups used 1 of 2$/);
});

test('a follow-up is queued when the lane session is held by the child of the launched OMP', async t => {
  const { acts, followUps } = await followUpRun(t, { launchedPid: process.pid + 100000, parentPid: process.pid + 100000 });
  assert.deepEqual(acts[0], { act: 'sent', n: 1, max: 2, notes: 1 });
  assert.equal(followUps.length, 1);
});

test('a lock held by an unrelated process is still refused, so no follow-up is queued', async t => {
  const { acts, followUps } = await followUpRun(t, { launchedPid: process.pid + 100000, parentPid: process.pid + 100001 });
  assert.notEqual(acts[0]?.act, 'sent');
  assert.equal(followUps.length, 0);
});

test('a follow-up whose delivery is not confirmed stays counted, so the limit of follow-ups cannot be passed', async t => {
  const { acts, followUps, counted } = await followUpRun(t, { deliver: false });
  assert.equal(acts[0].act, 'failed'); assert.equal(acts[0].n, 1); assert.equal(acts[1], undefined, 'not tried again for the same finish');
  assert.equal(followUps.length, 1);
  assert.equal(JSON.parse(counted).sent, 1, 'the unconfirmed follow-up still counts');
});

test('when the saved follow-up count cannot be read nothing is sent and the file is left as it was', async t => {
  const { acts, followUps, counted } = await followUpRun(t, { saved: '{ not json' });
  assert.deepEqual(acts, [undefined, undefined]); assert.deepEqual(followUps, []); assert.equal(counted, '{ not json');
});

// Old files may say pending: true (counted as one more sent); impossible values mean nothing is sent and the file stays as it was.
test('a leftover pending reservation counts as sent at both limits, a replay at the limit sends nothing, and impossible saved values send nothing', async t => {
  const state = (over) => task => JSON.stringify({ version: 1, taskAt: task, sent: 0, reportedFinishAt: '', lastAct: '', ...over });
  for (const [cap, over] of [[undefined, { sent: 1, pending: true }], [5, { sent: 4, pending: true }], [undefined, { sent: 2 }]]) {
    const run = await followUpRun(t, { cap, saved: state(over) });
    assert.deepEqual(run.followUps, [], JSON.stringify([cap, over])); assert.equal(run.acts[0].act, 'limit'); assert.ok(!('pending' in JSON.parse(run.counted)), 'pending is never written again');
  }
  for (const over of [{ sent: -1 }, { sent: 1.5 }, { taskAt: 'not a date' }, { taskAt: '' }, { sent: 3 }]) {
    const saved = task => state(over)(task), run = await followUpRun(t, { saved });
    assert.deepEqual(run.followUps, [], JSON.stringify(over)); assert.deepEqual(run.acts, [undefined, undefined]); assert.equal(JSON.parse(run.counted).sent, over.sent ?? 0);
  }
});

// ---- Credit-first (src/credit.mjs): a fake credit check, never the network or the credential store ------------------------------
const creditWorld = async (t, on = true) => {
  const w = await world(t);
  Object.assign(w.roles, { default: 'anthropic/claude-a', advisor: 'anthropic/claude-b', slow: 'anthropic/claude-a' });
  if (on) { await fs.mkdir(path.join(w.root, 'lane-starter'), { recursive: true }); await fs.writeFile(path.join(w.root, 'lane-starter', 'credit.json'), '{ "version": 1, "creditFirst": true }\n'); }
  w.seen = []; w.answer = 'HTTP 200 {}'; w.log = () => fs.readFile(path.join(w.root, 'credit-log.txt'), 'utf8').catch(() => '');
  w.start = (name, args = [], over = {}) => w.run([name, '--task', w.task, '--folder', w.lanes, ...args], { creditRun: async (step, script, options) => { w.seen.push({ script, env: options.env }); if (w.answer instanceof Error) throw w.answer; return w.answer; }, ...over });
  return w;
};
const bothSet = w => ({ env: { ...w.deps.env, OMP_PROFILE: 'work', ANTHROPIC_API_KEY: 'shell-value' } });
const clean = env => assert.ok(!('OMP_PROFILE' in env) && !('ANTHROPIC_API_KEY' in env), 'no api profile and no key');

test('credit available: the lane window gets the credit, the log says so, the check uses the cheapest Anthropic model, and the advisor-off lane still gets its roles', async t => {
  const w = await creditWorld(t), made = await w.start('docs-fix', ['--advisor', 'anthropic/claude-b'], bothSet(w));
  assert.equal(made.code, 0, made.err);
  assert.match(made.out, /\n  Advisor: anthropic\/claude-b\n  Billing: your API key \(Anthropic accepted it, which does not show your credit balance; [^\n]*can incur charges\)\n  Session: created with one short call on your normal login\n/);
  clean(w.creationEnv);
  assert.equal(w.seen.length, 1, 'one tiny request');
  assert.equal(w.seen[0].env.POTS_CREDIT_MODEL, 'claude-a');
  assert.equal(w.opened[0].credit, true);
  assert.match(await w.log(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} docs-fix \| API key accepted\n$/);
  assert.equal((await w.start('quiet', ['--no-advisor'])).code, 0);
  const quiet = JSON.parse(await w.registryBytes()).connections.find(row => row.name === 'quiet'), folder = path.join(w.root, 'lane-starter', 'lanes', path.basename(quiet.root));
  assert.match(await fs.readFile(path.join(folder, 'omp-overlay.yml'), 'utf8'), /^advisor:\n  enabled: false\nmodelRoles:\n  default: "anthropic\/claude-a"\n/m);
  assert.match(await fs.readFile(path.join(folder, 'rules.md'), 'utf8'), /Never print or save environment variables/);
});

test('a credit that is empty, a key that is missing, rejected or unreadable, or no answer never blocks the lane: it starts on the normal login with one plain line, even when the shell had the profile and a key', async t => {
  const w = await creditWorld(t);
  const cases = [['NOVAULT', 'the Windows credential store could not be opened', 'credit store could not be opened; plan login (PowerShell 5.1 problem)'], ['NOKEY', 'no API key is saved', 'no saved API key; plan login'],
    ['HTTP 401 {"error":"invalid x-api-key"}', 'Anthropic did not accept the saved API key', 'API key not accepted; plan login (HTTP 401)'], ['NOREPLY', 'the credit check could not reach Anthropic', 'credit check could not reach Anthropic; plan login'],
    ['HTTP 400 {"error":{"message":"Your credit balance is too low to access the API."}}', 'your API credit is empty', 'credit empty; plan login (HTTP 400)'],
    ['HTTP 500 oops sk-ant-api03-SECRET1234 x-api-key: hunter2', 'the credit check failed: HTTP 500', 'credit check error; plan login (HTTP 500: oops [redacted] [redacted])'],
    [new Error('powershell did not answer'), 'the credit check could not run because Windows PowerShell 5.1 did not answer', 'credit check error; plan login (PowerShell 5.1 did not answer)']];
  for (const [i, [answer, line, note]] of cases.entries()) {
    w.answer = answer; const made = await w.start('lane-' + i, [], bothSet(w));
    assert.equal(made.code, 0, made.err);
    assert.match(made.out, new RegExp('\n  Billing: normal login \\(' + line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(w.opened.at(-1).credit, false); clean(w.opened.at(-1).env);
    assert.equal((await w.log()).trimEnd().split('\n').at(-1).replace(/^.* \| /, ''), note);
    assert.ok(!(made.out + await w.log()).match(/SECRET1234|hunter2/), 'no key-shaped text is shown or logged');
  }
});

test('a listed Anthropic model without a usable id or price is not taken for the credit check', async t => {
  const w = await creditWorld(t);
  w.moreModels = [{ provider: 'anthropic', kind: 'chat', selector: 'anthropic/unnamed', cost: { input: 0 } }, { provider: 'anthropic', kind: 'chat', id: 'unpriced', selector: 'anthropic/unpriced', cost: { input: null } }];
  const made = await w.start('docs-fix');
  assert.equal(made.code, 0, made.err);
  assert.match(made.out, /\n  Billing: your API key \(Anthropic accepted it/);
  assert.equal(w.seen[0].env.POTS_CREDIT_MODEL, 'claude-a');
});

test('a lane window that cannot be opened is reported as not started, with the way back, and the log does not leave the lane running on the credit', async t => {
  const w = await creditWorld(t), shut = { laneOpen: async () => false };
  const made = await w.start('docs-fix', [], shut);
  assert.equal(made.code, 3);
  assert.match(made.err, /^Lane docs-fix was set up, but its window could not be opened, so it is not running and the task was not sent\. The window reads your saved API key first;[\s\S]*pots lane restore docs-fix there/);
  assert.match(await w.log(), /docs-fix \| API key accepted\n.* docs-fix \| not started: the window could not be opened\n$/);
  assert.equal(await lastCreditNote(w.root, 'docs-fix'), 'API key accepted', 'a restore still starts it on the normal login');
  const plain = await creditWorld(t, false), other = await plain.start('docs-fix', [], shut);
  assert.equal(other.code, 3);
  assert.match(other.err, /its window could not be opened, so it is not running and the task was not sent\. Next: open a PowerShell window yourself/);
  assert.equal(await plain.log(), ''); assert.equal(w.tasks.length + plain.tasks.length, 0);
});

test('a writer or advisor that is not an Anthropic model, --no-credit-first, an unreadable credit.json and another system each start a normal lane without any request; setting off leaves everything as it was', async t => {
  const w = await creditWorld(t); w.roles.default = 'test/writer-a';
  const other = await w.start('lane-a', [], bothSet(w));
  assert.match(other.out, /\n  Billing: normal login \(the writer model test\/writer-a is not an Anthropic model\)/); clean(w.opened.at(-1).env);
  assert.match(await w.log(), /lane-a \| plan login \(writer or advisor is not an Anthropic model\)\n$/);
  assert.match((await w.start('lane-b', ['--writer', 'anthropic/claude-a', '--advisor', 'test/advisor-a'])).out, /Billing: normal login \(the advisor model test\/advisor-a is not an Anthropic model\)/);
  const off = await w.start('lane-c', ['--no-credit-first'], bothSet(w));
  assert.doesNotMatch(off.out, /Billing/); assert.equal(w.opened.at(-1).env.ANTHROPIC_API_KEY, 'shell-value', 'the lane is started exactly as before');
  await fs.writeFile(path.join(w.root, 'lane-starter', 'credit.json'), '{ not json');
  assert.match((await w.start('lane-d', ['--writer', 'anthropic/claude-a', '--no-advisor'])).out, /Billing: normal login \(the setting in credit.json could not be read\)/);
  const linux = await w.start('lane-e', ['--credit-first', '--writer', 'anthropic/claude-a', '--no-advisor'], { platform: 'linux' });
  assert.equal(linux.code, 0); assert.match(linux.out, /Billing: normal login \(credit-first is not available on this system\)/);
  assert.equal(w.seen.length, 0, 'no request was made');
  assert.equal((await w.start('lane-f', ['--credit-first', '--no-credit-first'])).code, 2);
  const plain = await creditWorld(t, false), before = await plain.log(), made = await plain.start('docs-fix', [], bothSet(plain));
  assert.doesNotMatch(made.out, /Billing/); assert.equal(plain.seen.length, 0); assert.equal(await plain.log(), before); assert.equal(plain.opened[0].env.ANTHROPIC_API_KEY, 'shell-value');
});

test('--dry-run makes no credit check and writes nothing; --settings shows the setting', async t => {
  const w = await creditWorld(t), before = await w.tree(w.base);
  const shown = await w.start('docs-fix', ['--dry-run']);
  assert.match(shown.out, /\n  Credit first: on \(your saved key is tried with one small request when the lane starts; that does not show your credit balance\)\n  Limits:/);
  assert.equal(w.seen.length, 0); assert.deepEqual(await w.tree(w.base), before);
  assert.match((await w.run(['--settings'])).out, /\n  Credit first:  on\n/);
});

test('a start from a PowerShell 7 parent reads the key only with the Windows folder\'s own PowerShell 5.1; a store that cannot be opened is not reported as no saved key', async () => {
  const execs = [], answers = ['NOVAULT\r\n', 'NOKEY\r\n'];
  const exec = (exe, args, options, done) => { execs.push({ exe, args, options }); done(null, answers.shift(), ''); };
  const env = { SystemRoot: 'C:\\Windows', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules', PATH: 'x' };
  const run = (step, script, options) => runPowerShell(step, script, { ...options, exec });
  const store = await checkCredit({ model: 'claude-a', run, env }), none = await checkCredit({ model: 'claude-a', run, env });
  assert.match(store.note, /^credit store could not be opened/); assert.equal(none.note, 'no saved API key; plan login');
  const exe = path.join('C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  for (const { exe: used, options } of execs) { assert.equal(used, exe); assert.equal(options.env.PSModulePath, path.join(path.dirname(exe), 'Modules')); assert.equal(options.env.POTS_CREDIT_MODEL, 'claude-a'); }
  const seen = [];
  openLaneWindow({ node: 'n.exe', cli: 'c.mjs', state: 's', limits: [], env, credit: true, spawnFn: (...call) => { seen.push(call); return { once() {} }; } });
  const [[opener, args, options]] = seen, script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.equal(opener, exe); assert.equal(options.env.POTS_CREDIT, '1');
  assert.match(script, /Retrieve\('OMP-Anthropic-API','api'\)[\s\S]*ANTHROPIC_API_KEY = \$k; \$env:OMP_PROFILE = 'api'/);
});

test('a lane still being opened shows as starting and cannot be taken off the list', async t => {
  const w = await world(t); let during;
  const made = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes], { laneOpen: async () => {
    const run = async args => { const text = [], code = await main(args, { ...w.deps, managed: w.managed, stdout: line => text.push(line), stderr: line => text.push(line) }); return { code, text: text.join('\n') }; };
    during = { list: await run(['lane', 'list']), close: await run(['lane', 'close', 'docs-fix']) };
    return true;
  } });
  assert.equal(made.code, 0, made.err);
  assert.match(during.list.text, /\n  docs-fix: starting; check again in a minute/);
  assert.notEqual(during.close.code, 0);
  assert.match(during.close.text, /Lane docs-fix is starting, so it was not closed/);
});

test('a caller whose shell uses another OMP profile still has its new session found: the folder comes from omp config path', async t => {
  const w = await creditWorld(t, false), other = path.join(w.base, 'profile-agent');
  await fs.mkdir(path.join(other, 'sessions'), { recursive: true }); w.agentFolder = other;
  w.bootstrap = async ({ id, cwd }) => { await fs.writeFile(path.join(other, 'sessions', id + '.jsonl'), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n'); return { code: 0, stdout: 'ready', stderr: '' }; };
  const made = await w.start('docs-fix');
  assert.equal(made.code, 0, made.err);
});
