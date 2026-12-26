import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { main, shownText } from '../src/cli.mjs';
import { UNINSTALL_ERRORS, registerInstallation, uninstallNotes, uninstall, uninstallDefaults } from '../src/uninstall.mjs';
import { CONNECTION_ERRORS, closeConnection, registerConnection, dropUnavailableConnections } from '../src/connections.mjs';
import { WATCH_ERRORS } from '../src/lane-watch.mjs';
import { MESSAGES as UPDATE_MESSAGES, RELEASE_FILES } from '../src/update.mjs';
import { autoSetup, autoDefaults, resultMessage, resultDetails, syncSessions } from '../src/autosetup.mjs';
import { setup } from '../src/setup.mjs';

// A disposable fake home with the ChatGPT desktop app (a `.codex` folder) and two saved OMP sessions in two projects.
async function fixture(t, { saved = 2 } = {}) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.realpath(await fs.mkdtemp(path.join(temp, 'bridge-ui-')));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const agent = path.join(root, 'agent'), sessions = path.join(agent, 'sessions'), home = path.join(root, 'home');
  await Promise.all([fs.mkdir(sessions, { recursive: true }), fs.mkdir(path.join(home, '.codex'), { recursive: true }), fs.mkdir(path.join(root, 'Packages', 'OpenAI.ChatGPT-Desktop_fixture'), { recursive: true })]);
  const projects = [];
  for (let n = 0; n < saved; n++) {
    const cwd = path.join(root, `project-${n}`); await fs.mkdir(cwd); projects.push(cwd);
    await fs.writeFile(path.join(sessions, `saved-${n}.jsonl`), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n' +
      JSON.stringify({ type: 'message', content: 'PRIVATE TRANSCRIPT SENTINEL' }) + '\n');
  }
  const deps = { platform: 'win32', env: { PI_CODING_AGENT_DIR: agent, LOCALAPPDATA: root }, home, nodeVersion: process.versions.node, nodeExecutable: process.execPath,
    locate: async () => process.execPath, detect: async () => 'omp/18.8.6', openSessions: async () => 0,
    tasks: undefined, selfTest: undefined, startCheck: async () => {}, which: async () => null,
    ownNode: undefined, modelRoles: undefined,
    permissions: { protect: async () => {}, verify: async () => {}, verifyTree: async () => {} } };
  // The Installed-apps list is a fake: a run must never add an entry to the real one on this PC.
  const rows = new Map(), registry = { read: async id => rows.get(id) ?? null, remove: async id => rows.delete(id), list: async () => [...rows.values()].map(row => row.root),
    write: async (id, entry) => rows.set(id, { root: entry.PiOwnedRoot, command: entry.UninstallString }) };
  deps.registry = registry; deps.registerUninstall = (installRoot, options) => registerInstallation(installRoot, { ...options, registry });
  return { root, projects, deps, rows };
}
// The install result with the same sentence and details `pots install` prints. A failure is the text the person would see.
const install = async (f, over = {}) => {
  try {
    const result = await autoSetup({}, { ...autoDefaults, ...f.deps, ...over });
    return { ...result, message: resultMessage(result), details: resultDetails(result) };
  } catch (error) { throw Object.assign(new Error(shownText(error)), { shown: shownText(error) }); }
};
const pointerOf = async managed => JSON.parse(await fs.readFile(path.join(managed, 'current.json'), 'utf8')).current;
// Turns the copy that Setup just installed into an older version (same layout, own folder, verified record).
async function makeOlder(managed, label) {
  const dir = path.join(managed, 'versions', label), files = {};
  const current = await pointerOf(managed);
  await fs.rm(path.join(managed, 'versions', current), { recursive: true, force: true });
  for (const name of RELEASE_FILES) {
    let data = await fs.readFile(path.join(import.meta.dirname, '..', name));
    if (name === 'package.json') { const { runtimeFiles, ...pkg } = JSON.parse(data); data = Buffer.from(JSON.stringify({ ...pkg, version: label }, null, 2) + '\n'); }
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true }); await fs.writeFile(path.join(dir, name), data);
    files[name] = crypto.createHash('sha256').update(data).digest('hex');
  }
  await fs.writeFile(path.join(dir, 'release.json'), JSON.stringify({ version: 1, release: label, digest: 'sha256:' + '0'.repeat(64), files }) + '\n');
  await fs.writeFile(path.join(managed, 'current.json'), JSON.stringify({ version: 1, current: label, previous: null }) + '\n');
  return current;
}

test('one command connects every saved session on the PC and the sentence names the next step', async t => {
  const f = await fixture(t), result = await install(f);
  assert.equal(f.rows.size, 1, 'the run adds exactly one entry, and only to the fake list');
  assert.deepEqual(result.sessions.map(row => row.project).sort(), [...f.projects].sort());
  assert.deepEqual(result.skipped, []);
  assert.ok(result.message.startsWith(`Installed Pi on the Side ${result.upgrade.to}. Next: `), result.message);
  assert.ok(!result.message.includes('\n'), 'one sentence, not the summary');
  // The details name both projects and every launcher, and never a transcript.
  for (const title of ['What happened', 'Version', 'Where it is installed']) assert.ok(result.details.includes(title + '\n'), 'labelled block: ' + title);
  for (const row of result.sessions) assert.ok(result.details.includes(row.project) && result.details.includes(row.launcher));
  assert.ok(!JSON.stringify(result).includes('PRIVATE TRANSCRIPT SENTINEL'));
  // The same fixed program path serves every version and every session.
  assert.equal(result.cliLauncher, path.join(result.installRoot, 'runtime', 'current', 'bridge.mjs'));
});

test('the one next step only a person can do is a command: pots instructions for ChatGPT', async t => {
  const f = await fixture(t), first = await install(f);
  const row = first.assistants.needsYou.find(item => item.action === 'copy-chatgpt-instructions');
  assert.ok(row && path.isAbsolute(row.file));
  assert.match(await fs.readFile(row.file, 'utf8'), /\S/);
  assert.ok(first.message.includes('Run pots instructions'), first.message);
  assert.ok(first.details.includes(row.file), 'the details name the file');
  // `pots instructions` prints just the text on stdout (so `| clip` copies only it) and says where it is saved on stderr.
  const out = [], err = [], code = await main(['instructions'], { ...f.deps, managed: path.dirname(first.cliLauncher), stdout: text => out.push(text), stderr: text => err.push(text) });
  assert.equal(code, 0);
  assert.equal(out.join('\n'), (await fs.readFile(row.file, 'utf8')).trimEnd());
  assert.ok(err.join('\n').includes(row.file) && err.join('\n').includes('Custom instructions'), err.join('\n'));
  // Without the instruction file there is nothing to print, and it says what to do.
  const none = await fixture(t), noneFirst = await install(none), gone = [];
  await fs.rm(noneFirst.assistants.needsYou.find(item => item.file).file);
  assert.equal(await main(['instructions'], { ...none.deps, managed: path.dirname(noneFirst.cliLauncher), stdout: () => {}, stderr: text => gone.push(text) }), 1);
  assert.match(gone.join('\n'), /^There are no ChatGPT instructions to paste because ChatGPT is not set up\. Next: install the ChatGPT desktop app, then run pots install\.$/);
  // Claude Desktop is connected through its own settings file: there is nothing to open or type.
  const d = await fixture(t), appData = path.join(d.root, 'AppData');
  await fs.mkdir(path.join(appData, 'Claude'), { recursive: true }); d.deps.env.APPDATA = appData;
  const desktop = await install(d);
  assert.ok(JSON.parse(await fs.readFile(path.join(appData, 'Claude', 'claude_desktop_config.json'), 'utf8')).mcpServers['omp-session-bridge']);
  assert.ok(!desktop.assistants.needsYou.some(item => item.client === 'Claude Desktop'));
  assert.doesNotMatch(desktop.message, /\.mcpb/);
  for (const text of [first.message, desktop.message, first.details]) assert.doesNotMatch(text, /Click|button|Setup\.exe|Setup window|Show details/i);
});

test('without OMP on PATH a repeat run uses the OMP the install already records, and a first run says what to do', async t => {
  const f = await fixture(t);
  await assert.rejects(install(f, { locate: async () => null }), error => /^pots install could not find OMP on this PC\. Next: install OMP .*then run pots install again\./.test(error.shown) && !/PATH\b/.test(error.shown.split('\nDetails:')[0].replace('on your PATH', '')));
  await assert.rejects(fs.stat(path.join(f.root, 'OMP Session Bridge Local')), { code: 'ENOENT' });
  const first = await install(f), again = await install(f, { locate: async () => null });
  assert.ok(again.message.startsWith(`Pi on the Side ${first.upgrade.to} is already installed; its program files were not changed.`), again.message);
});

test('a saved project that Setup has to skip is explained in words, never as a system code', async t => {
  const f = await fixture(t), gone = path.join(f.root, 'agent', 'sessions', 'saved-1.jsonl'); let looks = 0;
  // The saved file disappears after Setup found it and before it connects it (the first look at OMP comes before the reading).
  const result = await install(f, { detect: async () => { if (++looks === 2) await fs.rm(gone); return 'omp/18.8.6'; } });
  assert.equal(result.sessions.length, 1); assert.equal(result.skipped.length, 1);
  assert.ok(result.summary.some(line => line.includes('skipped (its saved file or folder is gone)')), result.summary.join('\n'));
  assert.ok(!/ENOENT/.test(result.summary.join('\n') + result.message + result.skipped[0].reason));
  // A second run cannot bring a deleted file back, so the person is not asked to run one.
  // (This fixture has the ChatGPT app, whose own to-do comes first, so it is taken off here.)
  const plain = resultMessage({ ...result, assistants: { needsYou: [] } });
  assert.ok(plain.endsWith('pots install --details says why one saved project was skipped.'), plain);
  assert.doesNotMatch(plain, /run pots install again/);
  const message = (notBound, reasons) => resultMessage({ upgrade: { kind: 'upgrade', message: 'Upgraded to 1.0.0.' }, assistants: { needsYou: [] }, notBound, skipped: reasons.map(reason => ({ reason })) });
  const say = (...reasons) => message(0, reasons);
  const copy = 'this session is already connected through another saved copy of its file, so this copy was left out', busy = 'another program is using it';
  assert.equal(say(copy, copy), 'Upgraded to 1.0.0. Nothing else to do. pots install --details says why 2 saved projects were skipped.');
  assert.equal(say(busy), 'Upgraded to 1.0.0. Next: run pots install again to try the skipped project. pots install --details says why one saved project was skipped.');
  assert.equal(say(busy, busy), 'Upgraded to 1.0.0. Next: run pots install again to try the skipped projects. pots install --details says why 2 saved projects were skipped.');
  assert.equal(say(busy, copy, copy), 'Upgraded to 1.0.0. Next: run pots install again to try 1 of the skipped projects. pots install --details says why 3 saved projects were skipped.');
  // The projects over the limit are named too: the terminal prints only this sentence.
  assert.equal(message(81, [copy, copy]), 'Upgraded to 1.0.0. Nothing else to do. pots install --details says why 2 saved projects were skipped and 81 were not connected.');
  assert.equal(message(1, []), 'Upgraded to 1.0.0. Nothing else to do. pots install --details says why one saved project was not connected.');
});

test('install shows progress, leaves temporary and package-cache sessions out, and repeats nothing in the details', async t => {
  const f = await fixture(t), lines = [];
  for (const [n, parts] of [['Temp', 'work'], ['npm-cache', '_npx', 'x']].entries()) {
    const cwd = path.join(f.root, ...parts); await fs.mkdir(cwd, { recursive: true });
    await fs.writeFile(path.join(f.root, 'agent', 'sessions', `scratch-${n}.jsonl`), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n');
  }
  const result = await install(f, { progress: text => lines.push(text) });
  assert.deepEqual(result.sessions.map(row => row.project).sort(), [...f.projects].sort());
  assert.ok(result.summary.includes('2 saved sessions in temporary or package-cache folders were not counted as projects and not connected.'), result.summary.join('\n'));
  assert.ok(lines.includes('Copying the program files...') && lines.includes('Connecting 2 saved sessions...'), lines.join('\n'));
  assert.ok(lines.indexOf('Reading your saved OMP sessions. With many of them this can take several minutes...') === 0, lines.join('\n'));
  const saved = 'Your saved settings were used, and their folder was removed.', skip = { project: 'C:\\gone', reason: 'its saved file or folder is gone' };
  const details = resultDetails({ ...result, savedNote: saved, summary: [...result.summary, saved], skipped: Array(25).fill(skip) });
  assert.ok(!details.includes(saved), 'the message above the details already says it');
  assert.equal(details.split('Skipped project C:\\gone').length, 2);
  assert.ok(details.includes('Skipped project C:\\gone (25 saved sessions)\n  Why: its saved file or folder is gone'), details);
});

test('uninstall names assistant settings entries only when it took one out', async t => {
  for (const connected of [true, false]) {
    const f = await fixture(t), codex = path.join(f.root, 'home', '.codex');
    // Without the .codex folder and the app package there is no assistant on this PC to connect.
    if (!connected) await Promise.all([codex, path.join(f.root, 'Packages')].map(folder => fs.rm(folder, { recursive: true })));
    const { installRoot } = await install(f);
    const result = await uninstall(installRoot, { confirmOffline: true, settings: 'remove' }, { ...uninstallDefaults, platform: 'win32', registry: f.deps.registry, permissions: f.deps.permissions,
      processes: async () => [], tasks: undefined, audit: undefined, progress: undefined, integration: { file: path.join(f.root, 'none.json'), read: async () => null },
      recover: async root => { const box = root + '.box', to = path.join(box, 'installation'); await fs.mkdir(box); await fs.rename(root, to); return to; } });
    assert.equal(result.status, 'uninstalled', JSON.stringify(result));
    const notes = uninstallNotes(result, 'remove');
    if (connected) assert.match(notes, /its entries in your assistants' settings/); else assert.doesNotMatch(notes, /assistants' settings/);
  }
});

test('a left-out saved copy takes none of the 64 places, and a later install or the assistant adds no old or closed session', async t => {
  const f = await fixture(t, { saved: 66 }), sessions = path.join(f.root, 'agent', 'sessions'), start = Date.now() / 1000;
  const age = (name, seconds) => fs.utimes(path.join(sessions, name), start - seconds, start - seconds);
  // saved-0 is the newest project; it is also saved in a second copy, the next newest file.
  for (let n = 0; n < 66; n++) await age(`saved-${n}.jsonl`, 100 * (n + 1));
  await fs.copyFile(path.join(sessions, 'saved-0.jsonl'), path.join(sessions, 'copy.jsonl')); await age('copy.jsonl', 150);
  const connected = result => new Set(result.sessions.map(row => row.project));
  // One project is busy this once (the fourth look at OMP: the check at the start, saved-0, its copy, then saved-1).
  let looks = 0;
  const first = await install(f, { detect: async () => { if (++looks === 4) throw new Error('not now'); return 'omp/18.8.6'; } });
  // The copy takes none of the places.
  assert.equal(first.sessions.length, 63); assert.equal(first.skipped.length, 2); assert.equal(first.notBound, 2);
  assert.doesNotMatch(resultMessage({ ...first, assistants: { needsYou: [] } }), /run pots install again/);
  await closeConnection(first.connectionsFolder, first.sessions.find(row => row.project === f.projects[2]).name);
  const lines = [], again = await install(f, { progress: text => lines.push(text) });
  assert.equal(again.sessions.length, 62); assert.ok(!connected(again).has(f.projects[2]) && !connected(again).has(f.projects[1]));
  assert.ok(lines.includes('Reading the saved sessions of the lanes on your list...') && lines.includes('Found 62 saved OMP sessions.'), lines.join('\n'));
  // The assistant's own 30-second connect adds nothing that is old or was closed either.
  assert.equal(await syncSessions({ connectionsFolder: again.connectionsFolder, credentialFile: again.credentialFile, env: f.deps.env, home: f.deps.home, detect: f.deps.detect }), 0);
});

test('a repeat install that can read no listed session changes nothing, and a session taken off the list never comes back by itself', async t => {
  const f = await fixture(t, { saved: 3 }), first = await install(f), list = path.join(first.connectionsFolder, 'connections.json');
  await closeConnection(first.connectionsFolder, first.sessions.find(row => row.project === f.projects[2]).name);
  // Both listed projects were renamed: nothing on the list can be read, and the closed lane is not connected in their place.
  const before = await fs.readFile(list, 'utf8');
  for (const project of f.projects.slice(0, 2)) await fs.rename(project, project + '-moved');
  await assert.rejects(install(f), /^Error: Setup could not read the saved session of any lane on your list, so nothing was changed\./);
  assert.equal(await fs.readFile(list, 'utf8'), before);
  // The listed sessions are deleted and their rows dropped (what an assistant does), so there is no list any more: a later install still leaves the closed one off.
  for (const n of [0, 1]) await fs.unlink(path.join(f.root, 'agent', 'sessions', `saved-${n}.jsonl`));
  assert.equal((await dropUnavailableConnections(first.connectionsFolder, { onlyDeleted: true })).length, 2);
  const cwd = path.join(f.root, 'project-new'); await fs.mkdir(cwd);
  await fs.writeFile(path.join(f.root, 'agent', 'sessions', 'new.jsonl'), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n');
  assert.deepEqual((await install(f)).sessions.map(row => row.project), [cwd]);
});

test('the result sentence says what happened: installed, unchanged, upgraded (also while a session is open)', async t => {
  const f = await fixture(t, { saved: 1 }), first = await install(f), managed = path.dirname(first.cliLauncher), version = first.upgrade.to;
  const again = await install(f);
  assert.ok(again.message.startsWith(`Pi on the Side ${version} is already installed; its program files were not changed. `), again.message);
  // A session is open: the upgrade still happens, the open session keeps what it loaded, and the sentence says so.
  await makeOlder(managed, '0.2.20');
  const open = await install(f, { openSessions: async () => 2 });
  assert.ok(open.message.startsWith(`Upgraded to ${version}. A session is open, so the new version starts with the next session. `), open.message);
  assert.equal(open.upgrade.sessionOpen, true);
  assert.equal(await pointerOf(managed), version);
  assert.ok(!/refus|close every|close all/i.test(open.message));
  // Nothing open: the plain sentence only.
  await makeOlder(managed, '0.2.20');
  const quiet = await install(f);
  assert.ok(quiet.message.startsWith(`Upgraded to ${version}. `) && !quiet.message.includes('session is open'), quiet.message);
  // Every result line says what happened and then gives a real next step or says nothing is left.
  for (const row of [first, again, open, quiet]) assert.match(row.message, /(Nothing else to do\.|Next: .{15,})$/, row.message);
  assert.equal(await pointerOf(managed), version);
});

test('without a saved session Setup says so in plain words and changes nothing', async t => {
  const f = await fixture(t, { saved: 0 });
  await assert.rejects(install(f), error => /create a saved session in OMP first/.test(error.shown) && !/unexpected error/.test(error.shown));
  await assert.rejects(fs.stat(path.join(f.root, 'OMP Session Bridge Local')), { code: 'ENOENT' });
});

test('install takes no folders or choices: any other word is refused with the usage text', async t => {
  const f = await fixture(t);
  for (const args of [['install', '--session', 'C:\\x.jsonl'], ['install', 'now'], ['install', '--json']]) {
    const err = [], code = await main(args, { ...f.deps, stdout: () => {}, stderr: text => err.push(text) });
    assert.equal(code, 1, args.join(' ')); assert.match(err.join(''), /Usage|usage|Pi on the Side/);
  }
});

test('pots install shows the plain reason for uninstall, connection, watcher and update failures, not a bare unexpected error', () => {
  for (const reason of [UNINSTALL_ERRORS.find(text => /registration failed/.test(text)), CONNECTION_ERRORS.at(-1), WATCH_ERRORS[0], Object.values(UPDATE_MESSAGES)[0]]) {
    assert.ok(reason);
    assert.ok(shownText(new Error(reason)).includes(reason), reason);
  }
  assert.match(shownText(new Error('uninstall refused: foreign registry entry')), /Nothing was removed or lost/);
  assert.equal(shownText(new Error('some private path C:/secret')), 'unexpected error');
});

test('a folder of an earlier install that cannot be read is explained, and what could not be undone is named', () => {
  assert.match(shownText(new Error('not a complete bridge setup folder')), /^Setup found a folder of an earlier install.*Run pots install again/s);
  const undone = Object.assign(new Error('private permission setup failed'), { left: ['One file is still changed.'] });
  assert.match(shownText(undone), /private permission setup failed\nSetup could not undo all of its changes: One file is still changed\. Close all OMP windows/);
});

// A lane added with `connect` (or by another program) keeps its state folder outside <install>\sessions.
// Moves every lane of an install to a folder of its own, as if it had been connected from there; returns name -> folder.
async function ownFolders(f, installed) {
  const registry = installed.connectionsFolder, lanes = new Map();
  for (const row of installed.sessions) {
    const state = path.join(f.root, 'lanes', row.name, 'state'), { sessionFile } = JSON.parse(await fs.readFile(path.join(row.stateFolder, 'launch.json'), 'utf8'));
    await fs.mkdir(path.dirname(state), { recursive: true });
    await setup(sessionFile, state, { locate: f.deps.locate, detect: f.deps.detect });
    await closeConnection(registry, row.name, { remember: false });
    await registerConnection(registry, row.name, state);
    for (const folder of [row.stateFolder, path.dirname(row.launcher)]) await fs.rm(folder, { recursive: true, force: true });
    lanes.set(row.name, state);
  }
  return lanes;
}

test('a lane in its own folder that is incomplete or gone is reported, and nothing is written there', async t => {
  const f = await fixture(t, { saved: 3 }), lanes = await ownFolders(f, await install(f));
  const [[incomplete, broken], [gone, missing]] = [...lanes];
  await fs.rm(path.join(broken, 'config.json'));
  await fs.rm(missing, { recursive: true });
  const left = await fs.readdir(broken, { recursive: true });
  const again = await install(f);
  assert.equal(again.skipped.length, 2);
  assert.deepEqual(again.sessions.map(row => row.name), [...lanes.keys()].filter(name => name !== incomplete && name !== gone));
  assert.deepEqual(await fs.readdir(broken, { recursive: true }), left);
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
});

test('an install over lanes that have their own state folders keeps them and skips none', async t => {
  const f = await fixture(t), first = await install(f), registry = first.connectionsFolder, lanes = await ownFolders(f, first);
  const listed = await fs.readFile(path.join(registry, 'connections.json'), 'utf8');
  const again = await install(f);
  assert.deepEqual(again.skipped, []);
  assert.deepEqual(Object.fromEntries(again.sessions.map(row => [row.name, row.stateFolder])), Object.fromEntries(lanes));
  assert.equal(await fs.readFile(path.join(registry, 'connections.json'), 'utf8'), listed, 'the list is not changed');
  assert.equal(again.cleanup?.verified ?? true, true);
  for (const row of again.sessions) await assert.rejects(fs.stat(path.join(again.installRoot, 'sessions', row.sessionId)), { code: 'ENOENT' });
  // A choice made on this run reaches the lane's own folder, and naming one session works too.
  const [name, state] = [...lanes][0], { sessionFile } = JSON.parse(await fs.readFile(path.join(state, 'launch.json'), 'utf8'));
  const single = await autoSetup({ session: sessionFile, coordinatorWakeups: false }, { ...autoDefaults, ...f.deps });
  assert.deepEqual(single.sessions.map(row => [row.name, row.stateFolder]), [[name, state]]);
  assert.equal(JSON.parse(await fs.readFile(path.join(state, 'config.json'), 'utf8')).coordinatorWakeups, false);
  // A closed lane's name can be given to another lane; the launcher Setup made for the old one must not get the new one skipped.
  const [, [other, otherState]] = [...lanes];
  await closeConnection(registry, other);
  const renamed = path.join(f.root, 'lanes', 'reused', 'state'), saved = path.join(f.root, 'agent', 'sessions', 'reused.jsonl');
  await fs.writeFile(saved, JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd: f.projects[0] }) + '\n');
  await fs.mkdir(path.dirname(renamed), { recursive: true });
  await setup(saved, renamed, { locate: f.deps.locate, detect: f.deps.detect });
  await registerConnection(registry, other, renamed);
  const reused = await install(f);
  assert.deepEqual(reused.skipped, []);
  assert.equal(JSON.parse(await fs.readFile(path.join(reused.installRoot, 'launchers', other, 'launch-settings.json'), 'utf8')).state, renamed);
  await fs.stat(otherState);
  const removed = await uninstall(again.installRoot, { confirmOffline: true, settings: 'remove' }, { ...uninstallDefaults, platform: 'win32', registry: f.deps.registry, permissions: f.deps.permissions,
    processes: async () => [], tasks: undefined, audit: undefined, progress: undefined, integration: { file: path.join(f.root, 'none.json'), read: async () => null },
    recover: async root => { const box = root + '.box', to = path.join(box, 'installation'); await fs.mkdir(box); await fs.rename(root, to); return to; } });
  assert.equal(removed.status, 'uninstalled', JSON.stringify(removed));
  // The lane's logs, queue and records go with the program; a folder that held nothing else goes too, the folder around it stays.
  await assert.rejects(fs.stat(state), { code: 'ENOENT' });
  await fs.stat(path.dirname(state));
});
