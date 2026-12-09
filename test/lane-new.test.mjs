import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { registerInstallation, uninstallDefaults } from '../src/uninstall.mjs';
import { main } from '../src/cli.mjs';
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
    if (args[0] === 'models') return { code: 0, stdout: JSON.stringify({ models: ['writer-a', 'writer-b', 'advisor-a', 'advisor-b'].map(id => ({ provider: 'test', kind: 'chat', id, selector: 'test/' + id })).concat([{ provider: 'test', kind: 'embedding', id: 'vec', selector: 'test/vec' }]) }), stderr: '' };
    if (args[0] === 'config' && args[1] === 'path') return { code: 0, stdout: agent + '\n', stderr: '' };
    if (args[0] === 'config') return { code: 0, stdout: JSON.stringify({ key: 'modelRoles', value: roles }), stderr: '' };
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

test('--dry-run prints the plan and writes nothing: no folder, no settings file, no model call', async t => {
  const w = await world(t), before = [await w.tree(w.base), await w.registryBytes()];
  const shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--dry-run']);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out, ['Dry run: nothing was created and no model was called.', `Lane docs-fix would start in ${path.join(w.lanes, 'docs-fix')} (empty).`, '  Writer:  test/writer-a', '  Advisor: test/advisor-a', '  Limits:  none',
    'Starting it makes one short model call on test/writer-a to create the session, then sends your task.'].join('\n'));
  assert.deepEqual(w.calls, ['models --json', 'config get modelRoles --json', 'config path'], 'the last call only looks for OMP\'s advisor list');
  assert.deepEqual([await w.tree(w.base), await w.registryBytes()], before);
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

test('when OMP saves no session, nothing is left behind, nothing is bound, no text from OMP is shown, and the same name works again', async t => {
  const w = await world(t), before = await w.registryBytes(), tree = await w.tree(w.base);
  w.failSession = true;
  const failed = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes]);
  assert.equal(failed.code, 1);
  assert.equal(failed.err, 'OMP did not save a new session for the lane, so no lane was started. OMP stopped with exit code 1. Nothing was left behind. Next: run omp in a terminal to see what OMP says, then start again.');
  assert.deepEqual(await w.registryBytes(), before);
  assert.deepEqual(await w.tree(w.base), tree, 'no lane folder, no staging folder, no settings or rules file: everything is as it was');
  await assert.rejects(fs.stat(path.join(w.root, 'setup.lock')), { code: 'ENOENT' });
  assert.equal(w.opened.length, 0, 'no window was opened');
  w.failSession = false;
  assert.equal((await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes])).code, 0, 'a retry under the same name works');
});

test('a failed start removes the copy it made from --source and the lanes folder it made, and leaves the source alone', async t => {
  const w = await world(t), source = path.join(w.base, 'project'), lanes = path.join(w.base, 'NewLanes');
  await fs.mkdir(path.join(source, 'sub'), { recursive: true }); await fs.writeFile(path.join(source, 'a.txt'), 'a'); await fs.writeFile(path.join(source, 'sub', 'b.txt'), 'b');
  const tree = await w.tree(w.base), args = ['docs-fix', '--task', w.task, '--folder', lanes, '--source', source];
  w.failSession = true;
  const failed = await w.run(args);
  assert.equal(failed.code, 1); assert.match(failed.err, /Nothing was left behind\./);
  assert.deepEqual(await w.tree(w.base), tree, 'the copy, the lanes folder and the staging folder are gone; the source is as it was');
  w.failSession = false;
  assert.equal((await w.run(args)).code, 0);
  assert.equal(await fs.readFile(path.join(lanes, 'docs-fix', 'sub', 'b.txt'), 'utf8'), 'b');
});

test('a lane folder that holds something this start did not make is kept, and the message gives a recovery that works', async t => {
  const w = await world(t), before = await w.registryBytes(), work = path.join(w.lanes, 'docs-fix'), args = ['docs-fix', '--task', w.task, '--folder', w.lanes];
  w.bootstrap = async ({ cwd }) => { await fs.writeFile(path.join(cwd, 'mine.txt'), 'not from the start'); return { code: 1, stdout: '', stderr: '' }; };
  const failed = await w.run(args);
  assert.equal(failed.code, 1);
  assert.equal(failed.err, `OMP did not save a new session for the lane, so no lane was started. OMP stopped with exit code 1. Left behind: the lane folder ${work} (it still holds files that this start did not make, or that could not be removed). Pi on the Side did not remove it. To start again, use another lane name. Next: run omp in a terminal to see what OMP says, then start again.`);
  assert.equal(await fs.readFile(path.join(work, 'mine.txt'), 'utf8'), 'not from the start', 'nothing of theirs was deleted');
  assert.deepEqual(await w.registryBytes(), before);
  w.bootstrap = undefined;
  assert.match((await w.run(args)).err, /already exists, so no lane was started and nothing in it was touched/);
  assert.equal((await w.run(['docs-two', '--task', w.task, '--folder', w.lanes])).code, 0, 'another name works');
  await fs.rename(work, work + '-old');
  assert.equal((await w.run(args)).code, 0, 'and so does the same name once the folder is moved');
});

test('a folder another program made at the staging name is never touched, whatever happens to the start', async t => {
  const w = await world(t), staging = path.join(w.lanes, 'docs-fix.starting');
  w.race = async () => { await fs.mkdir(staging, { recursive: true }); await fs.writeFile(path.join(staging, 'theirs.txt'), 'theirs'); };
  w.failSession = true;
  assert.equal((await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes])).code, 1);
  assert.equal(await fs.readFile(path.join(staging, 'theirs.txt'), 'utf8'), 'theirs', 'after a start that failed');
  await fs.rm(staging, { recursive: true });
  w.failSession = false;
  const ok = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(await fs.readFile(path.join(staging, 'theirs.txt'), 'utf8'), 'theirs', 'after a start that worked');
});

test('a lane is bound only to a session the start can prove is its own: the OMP call must have succeeded, and the session has the requested id or is the one session in the new folder', async t => {
  const w = await world(t), before = await w.registryBytes();
  const stray = async (cwd, sessions, id = crypto.randomUUID()) => { await fs.writeFile(path.join(sessions, `${id}.jsonl`), JSON.stringify({ type: 'session', version: 3, id, cwd }) + '\n'); return id; };
  // 1. The OMP call fails while another session for the same folder appears: it is not bound, and no task is queued.
  w.bootstrap = async ({ cwd, sessions }) => { await stray(cwd, sessions); return { code: 1, stdout: '', stderr: '' }; };
  const failed = await w.run(['docs-a', '--task', w.task, '--folder', w.lanes]);
  assert.equal(failed.code, 1); assert.match(failed.err, /^OMP did not save a new session for the lane, so no lane was started\. OMP stopped with exit code 1\. Nothing was left behind\./);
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
  const parent = path.join(w.base, 'Games');
  await fs.mkdir(path.join(parent, 'deep', 'Roms'), { recursive: true }); await fs.writeFile(path.join(parent, 'ok.txt'), 'ok'); await fs.writeFile(path.join(parent, 'deep', 'Roms', 'game.bin'), 'big');
  const tree = await w.tree(w.base), shown = await w.run(['docs-fix', '--task', w.task, '--folder', w.lanes, '--source', parent]);
  assert.equal(shown.code, 1);
  assert.equal(shown.err, `The folder ${parent} holds a folder named ROMS, and Pi on the Side never copies one, so no lane was started. Next: pick a --source that has no folder named ROMS in it. Nothing was left behind.`);
  assert.deepEqual(await w.tree(w.base), tree, 'nothing was created, not even a partial copy');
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
    env: { PATH: 'x', OMP_BRIDGE_CONTROLLER: 'secret-file' }, spawnFn: (...call) => { seen.push(call); return { unref() {} }; } });
  const [[exe, args, options]] = seen, script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.equal(exe, 'powershell.exe');
  assert.equal(options.env.POTS_CLI, "<my apps>\\o'brien\\bridge.mjs"); assert.equal(options.env.POTS_STATE, "<lane state>\\it's here");
  assert.equal(options.env.POTS_NODE, "<folder with spaces>\\node's\\node.exe"); assert.equal(options.env.POTS_LIMITS, '--max-time 2h');
  assert.ok(!('OMP_BRIDGE_CONTROLLER' in options.env), 'the controller credential is not passed on');
  assert.ok(!/lane state|brien|folder with spaces/.test(script), 'no value is pasted into the script');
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

test('a finished lane with an advisor note older than 30 seconds gets exactly one follow-up, confirmed in the session, logged as one ADVISOR line, and pots lane state shows it', async t => {
  const { w, row, state, session } = await startedLane(t), now = Date.now(), at = ms => new Date(now + ms).toISOString();
  const line = value => JSON.stringify(value) + '\n';
  await fs.writeFile(session, (await fs.readFile(session, 'utf8')) +
    line({ type: 'message', timestamp: at(-60000), message: { role: 'user', content: 'Pi on the Side task for lane docs-fix.' } }) +
    line({ type: 'message', timestamp: at(-41000), message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Report written.\nLANE-FINISHED' }] } }) +
    line({ type: 'custom_message', customType: 'advisor', timestamp: at(-40000), content: '<advisory advisor="Test advisor" severity="concern">x</advisory>' }));
  await fs.writeFile(path.join(state, 'control', 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, observedAt: now, supervisorClosed: false, supervisorLockHeld: true, idle: true, sessionMatches: true }));
  // The first task has long been handled by OMP.
  const { store } = await loadSetup(state);
  for (const id of await store.ids()) await store.save({ version: 1, id, sessionId: row.binding.sessionId, state: 'failed', reason: 'restart', nextStep: 0, updatedAt: now });
  const acts = []; let advise, atQueue;
  const saved = new Set();
  // OMP saving the queued task as a user turn.
  const omp = setInterval(async () => { try {
    for (const name of (await fs.readdir(path.join(state, 'plans')).catch(() => [])).filter(item => item.endsWith('.json'))) {
      if (saved.has(name)) continue;
      const plan = JSON.parse(await fs.readFile(path.join(state, 'plans', name), 'utf8')); saved.add(name);
      if (plan.steps[0].prompt.startsWith('Pi on the Side follow-up:')) {
        // The moment the follow-up is queued, the count on disk already says "may have been sent".
        atQueue = JSON.parse(await fs.readFile(path.join(state, 'control', 'lane-advisor.json'), 'utf8'));
        await fs.appendFile(session, line({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'user', content: planStepText(plan.id, 0, plan.steps[0].prompt) } }));
      }
    }
  } catch { /* the folder is gone: the test is over */ } }, 10);
  t.after(() => clearInterval(omp));
  const code = await main(['start', state, '--confirm-offline'], { ...w.deps, managed: undefined, continueWaitMs: 5000, recoverPollMs: 10, lease: async () => ({ held: [], unknown: [] }),
    watch: async options => { advise = options.advise; return { status: 'off', setChildPid() {}, stop: async () => {} }; },
    launch: async call => { await fs.writeFile(path.join(state, `supervisor-${row.binding.sessionId}.lock`), JSON.stringify({ version: 1, pid: process.pid, up: os.uptime(), startedAt: now, sessionId: row.binding.sessionId })); call.onSpawn(process.pid, async () => true); acts.push(await advise(), await advise()); return 0; } });
  clearInterval(omp);
  assert.equal(code, 0, w.err.join('\n'));
  assert.deepEqual(acts, [{ act: 'sent', n: 1, max: 2, notes: 1 }, undefined], 'one follow-up; the second look sees the lane is waiting for its answer');
  const prompts = []; for (const name of (await fs.readdir(path.join(state, 'plans'))).filter(item => item.endsWith('.json'))) prompts.push(JSON.parse(await fs.readFile(path.join(state, 'plans', name), 'utf8')).steps[0].prompt);
  assert.deepEqual(prompts.filter(prompt => prompt.startsWith('Pi on the Side follow-up:')), [followUpText(1)]);
  assert.deepEqual([atQueue.sent, atQueue.pending], [0, true], 'written down before the lane could receive the follow-up');
  const counted = JSON.parse(await fs.readFile(path.join(state, 'control', 'lane-advisor.json'), 'utf8'));
  assert.deepEqual([counted.sent, counted.pending], [1, false], 'counted for good once the queue confirmed it');
  const shown = []; await main(['lane', 'state', 'docs-fix'], { ...w.deps, managed: w.managed, stdout: text => shown.push(text) });
  assert.match(shown.join('\n'), /; advisor "Test advisor", 1 note\(s\) not answered yet - follow-ups used 1 of 2$/);
});
