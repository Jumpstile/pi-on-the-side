import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { installationId, registerInstallation, uninstall, uninstallDefaults, claudeIntegration, uiPreview, uiSentence, uninstallNotes, askExtras, REVIEW, LAUNCH_SCRIPT } from '../src/uninstall.mjs';
import { UPGRADE_ERRORS } from '../src/update.mjs';
import { removedLine } from '../src/advisor-roster.mjs';
import { main } from '../src/cli.mjs';

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
async function exists(p) {
  try { await fs.lstat(p); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
const sessionId = '00000000-0000-4000-8000-000000000071';
// Claude Code's settings file: our entry between the person's own lines (null: the same file without it).
const claudeText = entry => JSON.stringify({ theme: 'dark', mcpServers: { ...(entry ? { 'omp-session-bridge': entry } : {}), other: { command: 'keep' } } }, null, 2) + '\n';
// Codex's settings block as Setup writes it, pointing into `root`, and the fixture's install record with more in it.
const codexBlock = root => `# BEGIN Pi on the Side (omp-session-bridge)\n[mcp_servers.omp-session-bridge]\nargs = [${JSON.stringify(path.join(root, 'mcp.mjs'))}]\n# END Pi on the Side (omp-session-bridge)\n`;
const writeRecord = (f, more) => fs.writeFile(path.join(f.root, 'uninstall-record.json'), JSON.stringify({ ...f.record, ...more }));

async function fixture(t, { permissions, processIds = [], registryEntry = null, claude = false, hostUnreadable = false } = {}) {
  const temp = await fs.realpath(os.tmpdir());
  const base = await fs.realpath(await fs.mkdtemp(path.join(temp, 'bridge-uninstall-')));
  t.after(async () => {
    const relative = path.relative(temp, base);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    await fs.rm(base, { recursive: true, force: true });
  });
  const root = path.join(base, 'managed-install');
  await fs.mkdir(path.join(root, 'credentials'), { recursive: true });
  await fs.mkdir(path.join(root, 'sessions', sessionId), { recursive: true });
  const marker = JSON.stringify({ version: 1, type: 'omp-session-bridge-local' });
  await fs.writeFile(path.join(root, 'local-setup.json'), marker);
  const software = Buffer.from('fixture-owned uninstall helper');
  await fs.writeFile(path.join(root, 'uninstall.mjs'), software);
  const credential = Buffer.from('controller-credential-fixture-bytes');
  await fs.writeFile(path.join(root, 'credentials', 'controller.json'), credential);
  const sessionConfig = Buffer.from('saved-session-private-state');
  await fs.writeFile(path.join(root, 'sessions', sessionId, 'config.json'), sessionConfig);
  const command = 'node fixture-uninstaller';
  const record = { version: 1, type: 'pi-on-the-side-uninstall', root, id: installationId(root), nodeExecutable: 'node.exe',
    command, software: { 'uninstall.mjs': hash(software) } };
  // The settings file is there, with our entry, whether or not the record names Claude Code: the removal edits only a recorded one.
  const claudeFile = path.join(base, 'home', '.claude.json');
  const entry = { type: 'stdio', command: 'node.exe', args: [path.join(root, 'mcp.mjs')], env: { OMP_BRIDGE_STATE: path.join(root, 'connections') } };
  const written = hostUnreadable ? '{"mcpServers":' : claudeText(typeof claude === 'function' ? claude(entry) : entry);
  await fs.mkdir(path.dirname(claudeFile)); await fs.writeFile(claudeFile, written);
  if (claude) record.claudeCode = { exe: path.join(base, 'claude.exe'), file: claudeFile, command: 'node.exe' };
  await fs.writeFile(path.join(root, 'uninstall-record.json'), JSON.stringify(record));
  const registrations = new Map();
  if (registryEntry) registrations.set(record.id, registryEntry);
  const registry = { read: async id => registrations.get(id) ?? null, remove: async id => registrations.delete(id),
    write: async (id, value) => registrations.set(id, value), list: async () => [...registrations.values()].map(row => row.root) };
  const defaultPermissions = { verify: async () => {}, verifyTree: async () => {}, protect: async () => {} };
  const deps = { platform: 'win32', registry, processes: async () => processIds, permissions: permissions || defaultPermissions,
    recover: uninstallDefaults.recover, integration: { file: claudeFile }, audit: async () => [] };
  return { base, root, record, credential, sessionConfig, deps, registrations, claudeFile, written, settings: () => fs.readFile(claudeFile, 'utf8') };
}

test('installation ownership registration records only the synthetic private root and rejects a foreign registration', async t => {
  const f = await fixture(t), fakeNode = path.join(f.base, 'node.exe');
  await fs.writeFile(fakeNode, 'synthetic node executable');
  const result = await registerInstallation(f.root, { nodeExecutable: fakeNode, registry: f.deps.registry });
  assert.equal(result.registered, true);
  assert.equal(result.id, f.record.id);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, 'uninstall-record.json'), 'utf8'));
  assert.equal(saved.root, f.root);
  assert.ok(saved.software['uninstall.mjs']);
  assert.equal((await f.deps.registry.read(saved.id)).InstallLocation, f.root);

  const g = await fixture(t);
  await g.deps.registry.write(g.record.id, { root: path.join(g.base, 'another-install'), command: 'foreign' });
  await assert.rejects(registerInstallation(g.root, { nodeExecutable: fakeNode, registry: g.deps.registry }), /foreign registry entry/);
  assert.equal(await fs.readFile(path.join(g.root, 'uninstall-record.json'), 'utf8').then(value => value === JSON.stringify(g.record)), true);
});

test('active owner session blocks removal and retains controller and session data byte-for-byte', async t => {
  const f = await fixture(t, { processIds: [4242] });
  const beforeCredential = await fs.readFile(path.join(f.root, 'credentials', 'controller.json'));
  const beforeSession = await fs.readFile(path.join(f.root, 'sessions', sessionId, 'config.json'));
  const result = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'blocked');
  assert.equal(result.installations[0].reason, 'running-or-locked');
  assert.deepEqual(await fs.readFile(path.join(f.root, 'credentials', 'controller.json')), beforeCredential);
  assert.deepEqual(await fs.readFile(path.join(f.root, 'sessions', sessionId, 'config.json')), beforeSession);
  assert.equal(f.registrations.has(f.record.id), false);
});

test('unknown files and foreign registration are refused without deleting or moving owner data', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, 'owner-note.txt'), 'keep me');
  const unknown = await uninstall(f.root, {}, f.deps);
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.installations[0].reason, 'unverified-files');
  assert.equal(await fs.readFile(path.join(f.root, 'owner-note.txt'), 'utf8'), 'keep me');

  const g = await fixture(t, { registryEntry: { root: path.join(os.tmpdir(), 'foreign'), command: 'foreign' } });
  const foreign = await uninstall(g.root, {}, g.deps);
  assert.equal(foreign.status, 'blocked');
  assert.equal(foreign.installations[0].reason, 'foreign-registry-entry');
  assert.equal(await fs.readFile(path.join(g.root, 'credentials', 'controller.json'), 'utf8'), 'controller-credential-fixture-bytes');
});

test('default removal uses verified same-volume recovery and preserves controller credentials and session state', async t => {
  const f = await fixture(t);
  const result = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await exists(f.root), false);
  assert.match(result.installations[0].recovery, /Pi on the Side Recovery/);
  const recovered = result.installations[0].recovery;
  assert.deepEqual(await fs.readFile(path.join(recovered, 'credentials', 'controller.json')), f.credential);
  assert.deepEqual(await fs.readFile(path.join(recovered, 'sessions', sessionId, 'config.json')), f.sessionConfig);
  assert.equal(f.registrations.has(f.record.id), false);
  assert.equal(await f.settings(), f.written, 'a settings file the record does not name is never edited');
});

test('the lane list backups (connections.json.bak1 to .bak5) do not block uninstall and are kept in the recovery copy; a .bak6 is a stranger\'s file and still blocks', async t => {
  const f = await fixture(t), folder = path.join(f.root, 'connections');
  await fs.mkdir(folder);
  for (const name of ['connections.json', 'connections.json.bak1', 'connections.json.bak5']) await fs.writeFile(path.join(folder, name), name);
  await fs.writeFile(path.join(folder, 'connections.json.bak6'), 'not ours');
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['connections/connections.json.bak6']]);
  await fs.unlink(path.join(folder, 'connections.json.bak6'));
  const result = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await fs.readFile(path.join(result.installations[0].recovery, 'connections', 'connections.json.bak1'), 'utf8'), 'connections.json.bak1');
});

test('the install folder typed in different letter case is accepted; a really different recorded folder is still refused', async t => {
  const f = await fixture(t), typed = f.root.toUpperCase();
  assert.notEqual(typed, f.root);
  assert.equal((await uninstall(typed, {}, f.deps)).status, 'preview');
  const other = await fixture(t), recordFile = path.join(other.root, 'uninstall-record.json');
  await fs.writeFile(recordFile, JSON.stringify({ ...other.record, root: path.join(other.base, 'some-other-folder') }));
  await assert.rejects(uninstall(other.root, {}, other.deps), /installation ownership missing/);
});

test('a wake-up file the person made that Setup never recorded stops removal (default and remove); it is not moved, not deleted and is named', async t => {
  const f = await fixture(t), mine = path.join(f.root, 'coordinator-resume', 'config.json');
  await fs.mkdir(path.dirname(mine)); await fs.writeFile(mine, 'my own settings');
  for (const options of [{ confirmOffline: true }, { confirmOffline: true, settings: 'remove' }]) {
    const result = await uninstall(f.root, options, f.deps);
    assert.deepEqual([result.status, result.installations[0].reason, result.installations[0].items], ['blocked', 'unverified-files', ['coordinator-resume/config.json']]);
    assert.equal(await fs.readFile(mine, 'utf8'), 'my own settings');
  }
});

test('failed recovery verification rolls the installation back and retains registration', async t => {
  let failTarget = true;
  const permissions = { verify: async () => {}, protect: async () => {}, verifyTree: async target => {
    if (failTarget && target.endsWith(`${path.sep}installation`)) { failTarget = false; throw Error('synthetic verification refusal'); }
  } };
  const f = await fixture(t, { permissions });
  await f.deps.registry.write(f.record.id, { root: f.root, command: f.record.command });
  const result = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.installations[0].registryRetained, true);
  assert.equal(await exists(f.root), true);
  assert.equal(await fs.readFile(path.join(f.root, 'credentials', 'controller.json'), 'utf8'), 'controller-credential-fixture-bytes');
  assert.equal((await f.deps.registry.read(f.record.id)).root, f.root);
});

test('a private-permission refusal stops uninstall before the wake-up task is removed and keeps its own reason; moved files that cannot be checked are named', async t => {
  let removed = 0;
  const tasks = { query: async () => null, remove: async () => { removed++; } };
  const f = await fixture(t, { permissions: { verify: async () => {}, protect: async () => {}, verifyTree: async () => { throw Error(REVIEW); } } });
  f.deps.tasks = tasks;
  const refused = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([refused.status, refused.installations[0].reason, refused.installations[0].recovery], ['incomplete', 'permissions-review', undefined]);
  assert.equal(removed, 0, 'the wake-ups were not switched off by a refused uninstall');
  assert.equal(await exists(f.root), true);
  // Moved to recovery, check fails there, and the folder cannot be checked back in its old place either: it is back in the install folder, so nothing says "recovery".
  let checks = 0;
  const g = await fixture(t, { permissions: { verify: async () => {}, protect: async () => {}, verifyTree: async () => { if (++checks >= 4) throw Error(REVIEW); } } });
  g.deps.tasks = tasks;
  const back = await uninstall(g.root, { confirmOffline: true }, g.deps);
  assert.deepEqual([back.installations[0].reason, back.installations[0].recovery], ['permissions-review', undefined]);
  assert.equal(removed, 0, 'the folder is back, so the wake-up task was never removed');
  assert.equal(await exists(path.join(g.root, 'credentials', 'controller.json')), true);
  // The recovery copy exists but cannot be moved back: its folder is named.
  const h = await fixture(t), kept = path.join(h.base, 'Pi on the Side Recovery', 'copy', 'installation');
  h.deps.tasks = tasks;
  h.deps.recover = async () => { throw Object.assign(new Error('private recovery verification failed; moved files retained for local recovery'), { recovery: kept }); };
  const stuck = await uninstall(h.root, { confirmOffline: true }, h.deps);
  assert.deepEqual([stuck.installations[0].reason, stuck.installations[0].recovery, stuck.installations[0].registryRetained], ['recovery-kept', kept, true]);
});

test('an install with the auto-close setting, a closed lane and its notes uninstalls; the setting follows the answer about settings', async t => {
  for (const settings of ['keep', 'remove']) {
    const f = await fixture(t), lane = path.join(f.root, 'sessions', sessionId), setting = JSON.stringify({ version: 1, enabled: true, minutes: 60 });
    await fs.mkdir(path.join(lane, 'control'), { recursive: true }); await fs.mkdir(path.join(f.root, 'auto-closed'));
    await fs.writeFile(path.join(f.root, 'lane-auto-close.json'), setting);
    await fs.writeFile(path.join(f.root, 'auto-closed', 'shut.json'), JSON.stringify({ name: 'shut', root: lane, binding: { sessionId }, at: 1 }));
    for (const name of ['auto-closed.json', 'auto-close-state.json', 'auto-close-request.json']) await fs.writeFile(path.join(lane, 'control', name), '{}');
    const result = await uninstall(f.root, { confirmOffline: true, settings }, f.deps), part = result.installations[0];
    assert.equal(result.status, 'uninstalled', part.note);
    assert.equal(await exists(f.root), false);
    if (settings === 'keep') assert.equal(await fs.readFile(path.join(part.savedTo, 'lane-auto-close.json'), 'utf8'), setting);
    else assert.equal(await exists(path.join(f.base, 'Pi on the Side saved settings')), false);
  }
});

test('removing the settings takes the whole install in one step, leaves no private copy and only affects the synthetic root', async t => {
  const f = await fixture(t);
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
  assert.equal(await exists(path.join(f.base, 'Pi on the Side Recovery')), false);
  assert.equal(await f.settings(), f.written, 'a settings file the record does not name is never edited');
});

test('Claude Code\'s settings file is edited only when the install says it connected it, and only our entry is cut out; a changed entry or an unreadable file stops the removal; a reformatted entry is still ours', async t => {
  const owned = await fixture(t, { claude: true });
  const result = await uninstall(owned.root, { confirmOffline: true }, owned.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await owned.settings(), claudeText(null), 'our entry is gone and every other byte stays');

  // Claude Code rewrote the entry with another key order and an extra field: it is still ours.
  const rewritten = await fixture(t, { claude: entry => ({ env: entry.env, extra: 1, args: entry.args, command: entry.command, type: entry.type }) });
  assert.equal((await uninstall(rewritten.root, { confirmOffline: true }, rewritten.deps)).status, 'uninstalled');
  assert.equal(await rewritten.settings(), claudeText(null));

  // The entry now points somewhere else: not ours, nothing removed.
  const foreign = await fixture(t, { claude: entry => ({ ...entry, command: 'foreign' }) });
  const refused = await uninstall(foreign.root, { confirmOffline: true }, foreign.deps);
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.installations[0].reason, 'host-registration-changed');
  assert.ok(refused.installations[0].note.includes(foreign.claudeFile), refused.installations[0].note);
  assert.equal(await foreign.settings(), foreign.written);
  assert.equal(await fs.readFile(path.join(foreign.root, 'credentials', 'controller.json'), 'utf8'), 'controller-credential-fixture-bytes');

  // A settings file that cannot be read (half written) stops the removal, is named and is not changed.
  const unreadable = await fixture(t, { claude: true, hostUnreadable: true });
  const stopped = await uninstall(unreadable.root, { confirmOffline: true }, unreadable.deps);
  assert.deepEqual([stopped.status, stopped.installations[0].status, stopped.installations[0].reason], ['incomplete', 'blocked', 'settings-unusable']);
  assert.ok(stopped.installations[0].note.includes(unreadable.claudeFile), stopped.installations[0].note);
  assert.equal(await unreadable.settings(), unreadable.written);
  assert.equal(await exists(path.join(unreadable.root, 'credentials', 'controller.json')), true);

  // Nothing recorded about Claude Code: its settings file, unreadable as it is, neither stops the removal nor changes.
  const none = await fixture(t, { hostUnreadable: true });
  assert.equal((await uninstall(none.root, { confirmOffline: true }, none.deps)).status, 'uninstalled');
  assert.equal(await none.settings(), none.written);
});

async function resumeFixture(t, { modified = false, extension = 'cmd' } = {}) {
  const f = await fixture(t), directory = path.join(f.root, 'coordinator-resume');
  await fs.mkdir(path.join(directory, 'control'), { recursive: true });
  const config = '{"version":1}', prompt = 'owned resume prompt';
  await fs.writeFile(path.join(directory, 'config.json'), config);
  await fs.writeFile(path.join(directory, 'resume-prompt.txt'), prompt);
  f.record.software['coordinator-resume/config.json'] = hash(config);
  f.record.software['coordinator-resume/resume-prompt.txt'] = hash(prompt);
  const startup = path.join(f.base, installationId(f.root) + '-Resume.' + extension), launcher = 'owned Startup launcher';
  await fs.writeFile(startup, modified ? 'owner modified launcher' : launcher);
  f.record.resumeExternal = [{ path: startup, sha256: hash(launcher) }];
  await fs.writeFile(path.join(f.root, 'uninstall-record.json'), JSON.stringify(f.record));
  return { ...f, directory, startup };
}

test('confirmed uninstall disables resume before checking processes and removes only verified Startup artifact', async t => {
  const f = await resumeFixture(t);
  let inspected = false;
  f.deps.processes = async () => {
    inspected = true;
    assert.equal(await exists(path.join(f.directory, 'control/disabled')), true);
    return [];
  };
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled'); assert.equal(inspected, true);
  assert.equal(await exists(f.startup), false); assert.equal(await exists(f.root), false);
});

test('uninstall deletes the install\'s scheduled task only when it still carries the product marker, and a preview deletes nothing', async t => {
  const f = await resumeFixture(t), name = installationId(f.root) + '-Resume', mark = 'Pi on the Side resume watchdog ' + installationId(f.root);
  const tasks = new Map([[name, '<Description>' + mark + '</Description>']]);
  f.deps.tasks = { query: async task => tasks.get(task) ?? null, remove: async (task, text) => { const xml = tasks.get(task); if (xml === undefined) return 'absent'; if (!xml.includes(text)) return 'foreign'; tasks.delete(task); return 'removed'; } };
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview'); assert.equal(tasks.size, 1, 'a preview changes nothing');
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(tasks.size, 0);
  const other = await resumeFixture(t), otherName = installationId(other.root) + '-Resume';
  const foreign = new Map([[otherName, '<Description>somebody else made this</Description>']]);
  other.deps.tasks = { query: async task => foreign.get(task) ?? null, remove: async (task, text) => { const xml = foreign.get(task); if (xml === undefined) return 'absent'; return xml.includes(text) ? (foreign.delete(task), 'removed') : 'foreign'; } };
  assert.equal((await uninstall(other.root, { confirmOffline: true, settings: 'remove' }, other.deps)).status, 'uninstalled');
  assert.equal(foreign.size, 1, 'a task without the marker is never deleted');
});

test('uninstall that cannot confirm the scheduled task is gone removes nothing and says so', async t => {
  const f = await resumeFixture(t);
  f.deps.tasks = { query: async () => { throw new Error('scheduled task state unknown'); }, remove: async () => { throw new Error('scheduled task state unknown'); } };
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'incomplete');
  assert.equal(result.installations[0].reason, 'task-remains');
  assert.equal(await exists(f.root), true, 'the install is still there, so the task never points at a missing folder');
});

test('a lock a crashed watchdog left behind does not block uninstall', async t => {
  const f = await resumeFixture(t), lock = path.join(f.directory, 'control', 'watchdog.lock');
  await fs.mkdir(lock); await fs.writeFile(path.join(lock, 'owner.json'), '{"pid":1}');
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
});

test('uninstall removes the proven legacy .vbs Startup entry of an install that was never upgraded', async t => {
  const f = await resumeFixture(t, { extension: 'vbs' });
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await exists(f.startup), false); assert.equal(await exists(f.root), false);
});

test('uninstall preview does not disable resume or mutate Startup and modified external launcher survives removal', async t => {
  const f = await resumeFixture(t, { modified: true });
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview');
  assert.equal(await exists(path.join(f.directory, 'control/disabled')), false);
  assert.equal(await fs.readFile(f.startup, 'utf8'), 'owner modified launcher');
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.deepEqual(result.installations[0].preservedExternal, [f.startup]);
  assert.equal(await fs.readFile(f.startup, 'utf8'), 'owner modified launcher');
});

test('unknown and modified internal resume files are retained under the existing fail-closed uninstall boundary', async t => {
  const f = await resumeFixture(t);
  await fs.writeFile(path.join(f.directory, 'resume-prompt.txt'), 'owner modified prompt');
  await fs.writeFile(path.join(f.directory, 'owner.txt'), 'owner file');
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'blocked');
  assert.equal(await fs.readFile(path.join(f.directory, 'resume-prompt.txt'), 'utf8'), 'owner modified prompt');
  assert.equal(await fs.readFile(path.join(f.directory, 'owner.txt'), 'utf8'), 'owner file');
  assert.equal(await exists(f.startup), true);
});

test('coordinator heartbeat permits recovery removal without admitting adjacent owner files', async t => {
  const f = await resumeFixture(t), control = path.join(f.root, 'sessions', sessionId, 'control');
  await fs.mkdir(control);
  const heartbeat = JSON.stringify({ version: 1, updatedAt: 1800000000000 });
  await fs.writeFile(path.join(control, 'coordinator-active.json'), heartbeat);
  const ownerFile = path.join(control, 'coordinator-owner-note.json');
  await fs.writeFile(ownerFile, 'owner data');
  assert.equal((await uninstall(f.root, { confirmOffline: true }, f.deps)).status, 'blocked');
  assert.equal(await fs.readFile(ownerFile, 'utf8'), 'owner data');
  assert.equal(await exists(f.startup), true);
  await fs.unlink(ownerFile);
  const removed = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(removed.status, 'uninstalled');
  assert.equal(await exists(f.startup), false);
  assert.equal(await fs.readFile(path.join(removed.installations[0].recovery, 'sessions', sessionId,
    'control', 'coordinator-active.json'), 'utf8'), heartbeat);
});

test('a lock left by a crash no longer blocks uninstall; a lock whose program still runs does, and says which file to delete', async t => {
  const f = await fixture(t), dir = path.join(f.root, 'sessions', sessionId, 'control'), old = new Date(Date.now() - 2 * 3600 * 1000);
  await fs.mkdir(dir, { recursive: true });
  const guard = path.join(dir, 'trace-write.lock'), supervisor = path.join(f.root, 'sessions', sessionId, `supervisor-${sessionId}.lock`);
  await fs.writeFile(guard, '');
  const recent = await uninstall(f.root, {}, f.deps);
  assert.equal(recent.installations[0].reason, 'running-or-locked');
  assert.ok(recent.installations[0].note.includes(guard));
  await fs.utimes(guard, old, old);
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview', 'an old guard file with no owner is not a running program');
  // OMP was killed: its lock names a program that is gone, so it is a leftover and does not block.
  await fs.writeFile(supervisor, JSON.stringify({ version: 1, pid: spawnSync(process.execPath, ['-e', '']).pid, startedAt: Date.now(), sessionId }));
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview');
  // The program still runs: refuse, never touch the file, name it and give the recovery. Restarting the PC is not advice.
  const live = JSON.stringify({ version: 1, pid: process.pid, startedAt: Date.now(), sessionId });
  await fs.writeFile(supervisor, live);
  const blocked = (await uninstall(f.root, {}, f.deps)).installations[0];
  assert.equal(blocked.reason, 'running-or-locked');
  assert.ok(blocked.note.includes(supervisor), blocked.note);
  assert.match(blocked.note, /delete only that file/);
  assert.ok(!/restart the PC/i.test(blocked.note));
  assert.equal(await fs.readFile(supervisor, 'utf8'), live);
});

test('an old file that is only named like a lock is not removed with the install', async t => {
  const f = await fixture(t), note = path.join(f.root, 'notes.lock'), old = new Date(Date.now() - 2 * 3600 * 1000);
  await fs.writeFile(note, 'mine'); await fs.utimes(note, old, old);
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['notes.lock']]);
  assert.equal(await fs.readFile(note, 'utf8'), 'mine');
});

test('a 1.0.22 record names no settings file and its Claude Code program is gone: uninstall still takes our entry out of the file Claude Code reads now', async t => {
  const f = await fixture(t, { claude: true });
  await fs.writeFile(path.join(f.root, 'uninstall-record.json'), JSON.stringify({ ...f.record, claudeCode: { exe: f.record.claudeCode.exe } }));
  f.deps.integration = claudeIntegration({ home: path.join(f.base, 'home'), env: {} });
  const result = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await exists(f.root), false);
  assert.equal(await f.settings(), claudeText(null));
});

test('a blocked uninstall does not leave the watchdog paused, and never touches a pause the owner wrote', async t => {
  const f = await resumeFixture(t), marker = path.join(f.directory, 'control', 'disabled');
  await fs.writeFile(path.join(f.root, 'my-notes.txt'), 'mine');
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(blocked.status, 'blocked');
  assert.equal(await exists(marker), false, 'the pause it wrote for the removal is taken away again');
  await fs.writeFile(marker, 'POTS coordinator resume disabled.\r\n');
  assert.equal((await uninstall(f.root, { confirmOffline: true }, f.deps)).status, 'blocked');
  assert.equal(await fs.readFile(marker, 'utf8'), 'POTS coordinator resume disabled.\r\n', 'the owner\'s own pause stays');
});

test('files the product itself left half-written (temp files, a cut-off lock folder) do not block uninstall, but a stranger\'s file still does', async t => {
  const f = await resumeFixture(t), id = crypto.randomUUID(), control = path.join(f.directory, 'control'), lock = path.join(control, 'watchdog.lock.dead-' + id);
  await fs.mkdir(lock); await fs.writeFile(path.join(lock, 'owner.json'), '{"pid":1}');
  await fs.writeFile(path.join(control, 'state.json.' + id + '.tmp'), '{"half');
  await fs.writeFile(path.join(f.directory, 'config.json.' + id + '.tmp'), '{"half');
  await fs.mkdir(path.join(f.root, 'sessions', sessionId, 'plans'));
  await fs.writeFile(path.join(f.root, 'sessions', sessionId, 'plans', id + '.json.' + crypto.randomUUID() + '.tmp'), '{"half');
  await fs.mkdir(path.join(f.root, 'launchers', 'lane-one'), { recursive: true });
  await fs.writeFile(path.join(f.root, 'launchers', 'lane-one', 'Start-OMP.ps1.1a2b3c4d.tmp'), 'half');
  await fs.writeFile(path.join(control, 'state.json.tmp'), 'not made by the product');
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['coordinator-resume/control/state.json.tmp']]);
  await fs.unlink(path.join(control, 'state.json.tmp'));
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
});

test('keeping the settings saves the handoff notes next to the install folder without writing over a folder that is there; removing them deletes the notes and every earlier copy; a plain removal keeps them in the recovery copy', async t => {
  const notes = await resumeFixture(t), text = 'Goal: finish the report. Next: ask the owner.';
  await fs.writeFile(path.join(notes.directory, 'handoff.md'), text);
  const mine = path.join(notes.base, 'Pi on the Side saved settings'); await fs.mkdir(mine); await fs.writeFile(path.join(mine, 'own.txt'), 'mine');
  const saved = (await uninstall(notes.root, { confirmOffline: true, settings: 'keep' }, notes.deps)).installations[0];
  assert.equal(saved.savedTo, path.join(notes.base, 'Pi on the Side saved settings (2)'));
  assert.equal(await fs.readFile(path.join(saved.savedTo, 'coordinator-resume', 'handoff.md'), 'utf8'), text);
  assert.deepEqual(await fs.readdir(mine), ['own.txt'], 'a folder that is already there is never written over');
  assert.equal(await exists(path.join(saved.savedTo, 'credentials')), false, 'no credential is saved');
  assert.equal(await exists(notes.root), false);
  assert.equal(await exists(path.join(notes.base, 'Pi on the Side Recovery')), false);

  // A handoff copy next to the install folder is a file nothing shows Setup made: it stays and is named, unless the person says to delete it.
  for (const answer of [undefined, 'remove']) {
    const gone = await resumeFixture(t), copies = ['Pi on the Side handoff (2).md', 'Pi on the Side handoff.md'];
    await fs.writeFile(path.join(gone.directory, 'handoff.md'), text);
    for (const name of copies) await fs.writeFile(path.join(gone.base, name), 'an earlier copy');
    const result = await uninstall(gone.root, { confirmOffline: true, settings: 'remove', leftovers: answer }, gone.deps);
    assert.equal(result.status, 'uninstalled');
    assert.deepEqual((await fs.readdir(gone.base)).filter(name => name.startsWith('Pi on the Side')).sort(), answer ? [] : copies);
    const notes = uninstallNotes(result, 'remove');
    if (!answer) for (const name of copies) assert.ok(notes.includes(path.join(gone.base, name)), notes);
  }

  const kept = await resumeFixture(t);
  await fs.writeFile(path.join(kept.directory, 'handoff.md'), 'stays');
  const removed = (await uninstall(kept.root, { confirmOffline: true }, kept.deps)).installations[0];
  assert.equal(await fs.readFile(path.join(removed.recovery, 'coordinator-resume', 'handoff.md'), 'utf8'), 'stays');
});

test('removing an install keeps the settings saved for another install folder next to it, and names them', async t => {
  const other = await fixture(t), f = await resumeFixture(t);
  const saved = (await uninstall(other.root, { confirmOffline: true, settings: 'keep' }, other.deps)).installations[0].savedTo;
  // The same parent folder holds both, as with two installs side by side.
  const beside = path.join(f.base, path.basename(saved)); await fs.rename(saved, beside);
  let asked;
  await uiPreview(f.root, {}, [], f.deps, async question => { asked = question; return 'cancel'; });
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.ok(await exists(beside), 'another install saved these settings');
  assert.doesNotMatch(asked, /earlier uninstall saved/i);
  assert.ok(uninstallNotes(result, 'remove').includes(beside), uninstallNotes(result, 'remove'));
});

test('the Windows-window removal asks its one question, takes its pause away again when the removal is blocked or cancelled, and keeps it when the removal goes on', async t => {
  const f = await resumeFixture(t), marker = path.join(f.directory, 'control', 'disabled');
  await fs.writeFile(path.join(f.root, 'my-notes.txt'), 'mine');
  const blocked = await uiPreview(f.root, {}, [f.root], f.deps, async () => { throw Error('a blocked removal asks nothing'); });
  assert.equal(blocked.preview.status, 'blocked');
  assert.equal(await exists(marker), false, 'wake-ups are not left off by a removal that never started');
  await fs.unlink(path.join(f.root, 'my-notes.txt'));
  const asked = [];
  const cancelled = await uiPreview(f.root, {}, [f.root], f.deps, async question => { asked.push(question); return 'cancel'; });
  assert.equal(cancelled.preview.status, 'preview');
  assert.equal(cancelled.mode, 'cancel');
  assert.equal(asked.length, 1);
  assert.ok(asked[0].startsWith(`Remove Pi on the Side from ${f.root}? Close your OMP windows and assistant apps first. Do you want to keep your Pi on the Side settings for a later reinstall?`), asked[0]);
  assert.equal(await exists(marker), false, 'a cancelled removal does not leave wake-ups off');
  // Nothing is changed and no key is saved, so no second question: a test must never open a real window and wait for a click.
  const going = await uiPreview(f.root, {}, [f.root], f.deps, async () => 'keep', async question => { throw Error('unexpected question: ' + question); });
  assert.equal(going.mode, 'keep');
  assert.equal(await exists(marker), true, 'the pause stays while the removal goes on');
});

test('a confirmation window that fails or times out takes the pause away again', async t => {
  const f = await resumeFixture(t), marker = path.join(f.directory, 'control', 'disabled');
  await assert.rejects(uiPreview(f.root, {}, [f.root], f.deps, async () => { throw Error('the window did not open'); }), /did not open/);
  assert.equal(await exists(marker), false, 'wake-ups are not left off by a window that never answered');
});

test('an uninstall list cut off by a power loss is repaired by the next install, and uninstall says what to do meanwhile', async t => {
  const f = await fixture(t), fakeNode = path.join(f.base, 'node.exe'), recordFile = path.join(f.root, 'uninstall-record.json');
  await fs.writeFile(fakeNode, 'synthetic node executable');
  await fs.writeFile(recordFile, JSON.stringify(f.record).slice(0, 30));
  await assert.rejects(uninstall(f.root, { confirmOffline: true }, f.deps), /Next: run pots install to repair it, then run pots uninstall again/);
  await registerInstallation(f.root, { nodeExecutable: fakeNode, registry: f.deps.registry });
  assert.equal(JSON.parse(await fs.readFile(recordFile, 'utf8')).root, f.root);
  assert.deepEqual((await fs.readdir(f.root)).filter(name => name.includes('uninstall-record.json.')), [], 'no temp file is left');
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview');
});

test('what an interrupted update, install or setup leaves behind does not block uninstall, but a stranger\'s file inside it still does', async t => {
  const f = await fixture(t), id = crypto.randomUUID(), runtime = path.join(f.root, 'runtime');
  const staged = path.join(runtime, 'current', 'staging', id, 'src');
  await fs.mkdir(staged, { recursive: true }); await fs.writeFile(path.join(staged, 'control.mjs'), 'half'); await fs.writeFile(path.join(runtime, 'current', 'staging', id, 'release.json'), '{"half');
  await fs.mkdir(path.join(runtime, 'current', 'staging', id, 'extension'));
  await fs.mkdir(path.join(runtime, 'managed-1a2b3c', 'versions'), { recursive: true }); await fs.mkdir(path.join(runtime, 'managed-1a2b3c', 'staging'));
  await fs.writeFile(path.join(runtime, 'current', 'current.json.' + crypto.randomUUID() + '.tmp'), '{"half');
  await fs.writeFile(path.join(f.root, 'local-setup.json.' + crypto.randomUUID() + '.tmp'), '{"half');
  await fs.writeFile(path.join(f.root, 'uninstall-record.json.' + crypto.randomUUID() + '.tmp'), '{"half');
  await fs.mkdir(path.join(f.root, 'launchers', 'lane-one'), { recursive: true });
  await fs.writeFile(path.join(f.root, 'launchers', 'lane-one', 'launch-settings.json.' + crypto.randomUUID() + '.tmp'), '{"half');
  await fs.writeFile(path.join(runtime, 'current', 'staging', id, 'my-notes.txt'), 'mine');
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['runtime/current/staging/' + id + '/my-notes.txt']]);
  await fs.unlink(path.join(runtime, 'current', 'staging', id, 'my-notes.txt'));
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
});

test('a runtime folder with a pointer but no program files says in plain words what to do, and uninstall works once it is moved out', async t => {
  const f = await fixture(t), folder = path.join(f.root, 'runtime', 'managed-1a2b3c');
  await fs.mkdir(folder, { recursive: true }); await fs.writeFile(path.join(folder, 'current.json'), '{"version":1,"current":"1.0.0"}');
  await assert.rejects(uninstall(f.root, {}, f.deps), /is damaged: its files are missing.*Next: move that folder out of the install folder yourself.*run the same command again/);
  await fs.rm(folder, { recursive: true });
  assert.equal((await uninstall(f.root, { confirmOffline: true }, f.deps)).status, 'uninstalled');
});

test('an empty launcher, backup, instructions or project-record folder that a cut-off install left does not block uninstall; an oddly named empty folder still does', async t => {
  const f = await fixture(t), cut = crypto.randomUUID();
  const folders = ['launchers/lane-two', 'backups/20261110T101010Z', 'backups/20261110T101010Z-1a2b3c', 'coordinator-instructions', ...['plans', 'receipts', 'control'].map(name => `sessions/${cut}/${name}`), 'launchers/Odd Name'];
  for (const folder of folders) await fs.mkdir(path.join(f.root, ...folder.split('/')), { recursive: true });
  const blocked = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['launchers/Odd Name/']]);
  await fs.rmdir(path.join(f.root, 'launchers', 'Odd Name'));
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
});

test('a launcher folder holding only the settings file an older Setup wrote first does not block uninstall; a file of any other shape still does', async t => {
  const f = await fixture(t), folder = path.join(f.root, 'launchers', 'lane-one'), settings = path.join(folder, 'launch-settings.json');
  const own = { node: 'node.exe', cli: path.join(f.root, 'runtime', 'current', 'bridge.mjs'), state: path.join(f.root, 'sessions', sessionId) };
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(settings, JSON.stringify(own) + '\n');
  assert.equal((await uninstall(f.root, {}, f.deps)).status, 'preview');
  for (const other of [{ ...own, note: 'mine' }, { ...own, cli: path.join(f.base, 'elsewhere', 'bridge.mjs') }]) {
    await fs.writeFile(settings, JSON.stringify(other) + '\n');
    const blocked = await uninstall(f.root, {}, f.deps);
    assert.deepEqual([blocked.status, blocked.installations[0].items], ['blocked', ['launchers/lane-one/launch-settings.json']]);
  }
});

test('settings that cannot be saved stop the uninstall before anything is removed, with their own reason, and the scheduled task stays', async t => {
  const f = await resumeFixture(t), removed = [];
  await fs.writeFile(path.join(f.directory, 'handoff.md'), 'my notes');
  f.deps.tasks = { query: async () => null, remove: async name => { removed.push(name); } };
  f.deps.permissions = { ...f.deps.permissions, protect: async () => { throw Object.assign(Error('denied'), { code: 'EACCES' }); } };
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'keep' }, f.deps);
  assert.equal(result.status, 'incomplete');
  assert.deepEqual([result.installations[0].status, result.installations[0].reason], ['blocked', 'settings-not-saved']);
  assert.match(result.installations[0].note, /^Your settings could not be saved next to the install folder, so nothing was removed from/);
  assert.deepEqual(removed, [], 'the scheduled task is still in place');
  assert.equal(await fs.readFile(path.join(f.directory, 'handoff.md'), 'utf8'), 'my notes');
  assert.equal(await exists(f.startup), true);
  assert.deepEqual((await fs.readdir(f.base)).filter(name => name.startsWith('Pi on the Side')), [], 'no half-saved folder is left');
});

test('a folder or a link named disabled in the wake-up folder does not block uninstall; a link is removed without touching what it points to', async t => {
  const folder = await resumeFixture(t);
  await fs.mkdir(path.join(folder.directory, 'control', 'disabled'));
  assert.equal((await uninstall(folder.root, { confirmOffline: true, settings: 'remove' }, folder.deps)).status, 'uninstalled');
  assert.equal(await exists(folder.root), false);
  const link = await resumeFixture(t), elsewhere = path.join(link.base, 'elsewhere');
  await fs.mkdir(elsewhere); await fs.writeFile(path.join(elsewhere, 'keep.txt'), 'kept');
  await fs.symlink(elsewhere, path.join(link.directory, 'control', 'disabled'), 'junction');
  const preview = await uninstall(link.root, {}, link.deps);
  assert.equal(preview.status, 'preview');
  const done = (await uninstall(link.root, { confirmOffline: true, settings: 'remove' }, link.deps)).installations[0];
  assert.deepEqual([done.status, done.linkRemoved], ['uninstalled', true]);
  assert.equal(await exists(link.root), false);
  assert.equal(await fs.readFile(path.join(elsewhere, 'keep.txt'), 'utf8'), 'kept');
});

test('a refused permission check leaves a link named disabled in place: nothing is removed before the checks pass', async t => {
  const f = await resumeFixture(t), link = path.join(f.directory, 'control', 'disabled'), elsewhere = path.join(f.base, 'elsewhere');
  await fs.mkdir(elsewhere); await fs.symlink(elsewhere, link, 'junction');
  f.deps.permissions = { verify: async () => {}, protect: async () => {}, verifyTree: async () => { throw Error(REVIEW); } };
  const refused = (await uninstall(f.root, { confirmOffline: true }, f.deps)).installations[0];
  assert.equal(refused.reason, 'permissions-review');
  assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
});

test('an Installed apps entry whose folder is gone is removed on request, an entry that is not ours is left, and one such entry never blocks removing a working install', async t => {
  const f = await fixture(t), gone = path.join(f.base, 'gone-install'), id = installationId(gone);
  const command = `"node.exe" "${path.join(gone, 'uninstall.mjs')}" "${gone}" --all --ui`;
  f.registrations.set(f.record.id, { root: f.root, command: f.record.command });
  f.registrations.set(id, { root: gone, command });
  const result = await uninstall(f.root, { all: true, confirmOffline: true }, f.deps);
  assert.equal(result.status, 'uninstalled', JSON.stringify(result));
  assert.equal(await exists(f.root), false);
  assert.deepEqual([...f.registrations.keys()], [], 'the working install and the orphan entry are both gone from Installed apps');

  // The same entry with a command Setup did not write is somebody else's: it stays, and the person is told why.
  f.registrations.set(id, { root: gone, command: 'someone-elses-uninstaller' });
  const foreign = await uninstall(gone, { confirmOffline: true }, f.deps);
  assert.equal(foreign.status, 'blocked');
  assert.equal(foreign.installations[0].reason, 'foreign-registry-entry');
  assert.ok(f.registrations.has(id));

  // Windows refusing to remove the entry is reported, not called a success.
  f.registrations.set(id, { root: gone, command });
  f.deps.registry.remove = async () => { throw new Error('refused'); };
  const stuck = await uninstall(gone, { confirmOffline: true }, f.deps);
  assert.equal(stuck.status, 'incomplete');
  assert.equal(stuck.installations[0].reason, 'registry-removal-failed');
});

test('an Installed apps entry whose folder is gone is found whatever letter case the folder is typed in, and is shown once', async t => {
  const f = await fixture(t), gone = path.join(f.base, 'Gone-Install'), typed = gone.toLowerCase(), id = installationId(gone);
  f.registrations.set(id, { root: gone, command: `"node.exe" "${path.join(gone, 'uninstall.mjs')}" "${gone}" --all --ui` });
  const preview = await uninstall(typed, { all: true }, f.deps);
  assert.equal(preview.status, 'preview', JSON.stringify(preview));
  assert.equal(preview.installations.length, 1);
  const result = await uninstall(typed, { confirmOffline: true }, f.deps);
  assert.equal(result.status, 'uninstalled', JSON.stringify(result));
  assert.equal(f.registrations.has(id), false);
});

test('a lock that an unfinished update kept is explained as that, with the pointer check; any other lock names both ways it can be there', async t => {
  const f = await fixture(t), folder = path.join(f.root, 'runtime', 'current'), lock = path.join(folder, 'activate.lock');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, kept: true }));
  const kept = (await uninstall(f.root, {}, f.deps)).installations[0];
  assert.equal(kept.reason, 'running-or-locked');
  assert.match(kept.note, /^An earlier update could not put the version pointer back and left its lock, so nothing was removed\. Next: in .*current, check that current\.json names a folder that exists inside versions.*delete only the file activate\.lock there and run pots uninstall again/);
  assert.doesNotMatch(kept.note, /crash/);
  assert.match(UPGRADE_ERRORS.kept, /in the folder runtime\/current inside the install folder, check that current\.json names a folder that exists inside versions.*delete only the file activate\.lock there/);

  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, up: os.uptime() }));
  assert.match((await uninstall(f.root, {}, f.deps)).installations[0].note, /Either a program that is still running holds it, or a crash left it behind/);
});

// A real lock: while a program runs inside the folder, Windows refuses to move the folder.
async function lockFolder(folder) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: folder, stdio: 'ignore', windowsHide: true });
  const gone = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return async () => { child.kill(); await gone; };
}
// A fake pots.cmd that the install's record owns, and a fake wake-up task with the product marker.
async function commandAndTask(f) {
  const apps = path.join(f.base, 'WindowsApps'), shim = path.join(apps, 'pots.cmd'), text = '@echo off\r\nREM fake pots command\r\n', log = [];
  await fs.mkdir(apps); await fs.writeFile(shim, text);
  await fs.writeFile(path.join(f.root, 'uninstall-record.json'), JSON.stringify({ ...f.record, assistants: [{ kind: 'pots-command', file: shim, sha256: hash(text) }] }));
  const name = installationId(f.root) + '-Resume', tasks = new Map([[name, '<Description>Pi on the Side resume watchdog ' + installationId(f.root) + '</Description>']]);
  // [step, install folder still there, pots command still there, Claude Code still has our entry]
  const snapshot = async what => log.push([what, await exists(f.root), await exists(shim), (await f.settings()).includes('omp-session-bridge')]);
  f.deps.tasks = { query: async task => tasks.get(task) ?? null, remove: async task => { await snapshot('task'); tasks.delete(task); return 'removed'; },
    register: async (task, xml) => tasks.set(task, xml), start: async () => {} };
  const registry = f.deps.registry.remove;
  f.deps.registry.remove = async (...args) => { await snapshot('registry'); return registry(...args); };
  return { shim, tasks, log };
}

test('a folder that cannot be moved (a program is running inside it) leaves everything as it was: the pots command, the wake-up task, the Claude Code entry and the Installed apps entry; the next run finishes', async t => {
  const f = await fixture(t, { claude: true }), { shim, tasks, log } = await commandAndTask(f);
  f.registrations.set(f.record.id, { root: f.root, command: f.record.command });
  const release = await lockFolder(f.root);
  let stuck;
  try { stuck = (await uninstall(f.root, { confirmOffline: true }, f.deps)).installations[0]; } finally { await release(); }
  assert.deepEqual([stuck.status, stuck.reason, stuck.recovery], ['incomplete', 'locked-or-removal-failed', undefined]);
  assert.equal(await exists(shim), true, 'the pots command is still there');
  assert.equal(tasks.size, 1, 'the wake-up task was not removed');
  assert.equal(await f.settings(), f.written); assert.equal(f.registrations.has(f.record.id), true);
  assert.deepEqual(log, []);
  assert.equal(await fs.readFile(path.join(f.root, 'credentials', 'controller.json'), 'utf8'), 'controller-credential-fixture-bytes');
  assert.deepEqual(await fs.readdir(path.join(f.base, 'Pi on the Side Recovery')), [], 'the refused move leaves no recovery folder behind');
  const again = await uninstall(f.root, { confirmOffline: true }, f.deps);
  assert.equal(again.status, 'uninstalled', JSON.stringify(again));
  assert.equal(await exists(f.root), false); assert.equal(await exists(shim), false); assert.equal(tasks.size, 0);
  assert.equal(await f.settings(), claudeText(null));
});

test('a removal that works takes things away in this order: the install folder, the Installed apps entry, the wake-up task, the Claude Code entry, and the pots command last', async t => {
  const f = await fixture(t, { claude: true }), { shim, tasks, log } = await commandAndTask(f);
  f.registrations.set(f.record.id, { root: f.root, command: f.record.command });
  const result = (await uninstall(f.root, { confirmOffline: true }, f.deps)).installations[0];
  assert.deepEqual([result.status, result.commandRemoved], ['uninstalled', true]);
  assert.deepEqual(log, [['registry', false, true, true], ['task', false, true, true]]);
  assert.equal(await f.settings(), claudeText(null));
  assert.equal(await exists(shim), false); assert.equal(tasks.size, 0); assert.equal(f.registrations.size, 0);

  // Claude Code rewrote its entry between the checks and the cut: the cut is refused, what was already taken away is put back, and the pots command, which goes last, is still there.
  const g = await fixture(t, { claude: true }), later = await commandAndTask(g);
  g.registrations.set(g.record.id, { root: g.root, command: g.record.command });
  const changed = claudeText({ type: 'stdio', command: 'somebody-else', args: [], env: {} }), removeTask = g.deps.tasks.remove;
  g.deps.tasks.remove = async (...args) => { await fs.writeFile(g.claudeFile, changed); return removeTask(...args); };
  const stopped = (await uninstall(g.root, { confirmOffline: true }, g.deps)).installations[0];
  assert.deepEqual([stopped.status, stopped.reason], ['incomplete', 'removal-failed']);
  assert.match(stopped.note, /was changed after Pi on the Side set it up, so it was kept as it is\. Nothing was removed and everything is as it was\./);
  assert.equal(await g.settings(), changed);
  assert.equal(await exists(path.join(g.root, 'credentials', 'controller.json')), true);
  assert.equal(await exists(later.shim), true); assert.equal(later.tasks.size, 1); assert.equal(g.registrations.has(g.record.id), true);
});

test('when the Installed apps entry cannot be removed the install folder is moved back and nothing else is touched', async t => {
  const f = await fixture(t), { shim, tasks, log } = await commandAndTask(f);
  f.registrations.set(f.record.id, { root: f.root, command: f.record.command });
  f.deps.registry.remove = async () => { throw new Error('refused'); };
  const stuck = (await uninstall(f.root, { confirmOffline: true }, f.deps)).installations[0];
  assert.deepEqual([stuck.status, stuck.reason, stuck.recovery], ['incomplete', 'registry-removal-failed', undefined]);
  assert.equal(await exists(path.join(f.root, 'credentials', 'controller.json')), true);
  assert.equal(await exists(shim), true); assert.equal(tasks.size, 1); assert.deepEqual(log, []);
  assert.deepEqual(await fs.readdir(path.join(f.base, 'Pi on the Side Recovery')), []);
});

test('a scheduled task that cannot be deleted stops the whole uninstall late: everything is put back, the copy of the settings it had saved goes again, and the next step says what to do', async t => {
  const f = await fixture(t, { claude: true }), { shim, tasks } = await commandAndTask(f);
  f.registrations.set(f.record.id, { root: f.root, command: f.record.command });
  f.deps.tasks.remove = async () => { throw new Error('scheduled task not removed'); };
  const result = (await uninstall(f.root, { confirmOffline: true, settings: 'keep' }, f.deps)).installations[0];
  assert.deepEqual([result.status, result.reason], ['incomplete', 'removal-failed']);
  assert.match(result.note, /^Windows would not delete the scheduled task .*\. Nothing was removed and everything is as it was\. Next: restart the PC, then run pots uninstall again\.$/);
  assert.equal(await fs.readFile(path.join(f.root, 'credentials', 'controller.json'), 'utf8'), 'controller-credential-fixture-bytes');
  assert.equal(await exists(shim), true); assert.equal(tasks.size, 1); assert.equal(f.registrations.has(f.record.id), true);
  assert.equal(await f.settings(), f.written);
  assert.deepEqual((await fs.readdir(f.base)).filter(name => name.startsWith('Pi on the Side')), [], 'no saved copy and no recovery folder is left');
});

test('a settings file an older version may have created, left empty once our entry is out, stays unless the person says to delete it', async t => {
  for (const leftovers of [undefined, 'remove']) {
    const f = await fixture(t, { claude: true }), entry = JSON.parse(f.written).mcpServers['omp-session-bridge'];
    await fs.writeFile(f.claudeFile, JSON.stringify({ mcpServers: { 'omp-session-bridge': entry } }));
    // The same for Codex's file, which the ChatGPT desktop app shares.
    const codex = path.join(f.base, 'home', '.codex', 'config.toml');
    await fs.mkdir(path.dirname(codex));
    await fs.writeFile(codex, codexBlock(f.root));
    await writeRecord(f, { assistants: [{ kind: 'codex', file: codex }] });
    const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', leftovers }, f.deps);
    assert.equal(result.status, 'uninstalled');
    assert.equal(await exists(f.claudeFile), leftovers !== 'remove');
    assert.equal(await exists(path.dirname(codex)), leftovers !== 'remove');
    if (!leftovers) assert.deepEqual(result.extras.empty, [codex, f.claudeFile]);
  }
});

test('the copy an install saved of an edited Start-OMP.ps1 survives an uninstall that asked nothing about it, and is not called the person\'s choice', async t => {
  const f = await fixture(t), saved = ['backups', '20260101T000000Z', 'launcher-lane-Start-OMP.ps1'];
  await fs.mkdir(path.join(f.root, ...saved.slice(0, 2)), { recursive: true });
  await fs.writeFile(path.join(f.root, ...saved), '# mine\n');
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await fs.readFile(path.join(result.installations[0].keptFolder, ...saved), 'utf8'), '# mine\n');
  assert.match(uninstallNotes(result, 'remove'), /\nKept because you chose to: nothing\.\nLeft for you to do: .*Copies of files you changed are in /);
});

test('folders an older version may have made for an assistant are offered only when nothing else is in them, and go only on a yes', async t => {
  for (const [leftovers, mine] of [[undefined, false], ['remove', false], ['remove', true]]) {
    const f = await fixture(t), claude = path.join(f.base, 'home', '.claude');
    const skill = path.join(claude, 'skills', 'pi-on-the-side', 'SKILL.md'), codex = path.join(f.base, 'home', '.codex', 'config.toml');
    await fs.mkdir(path.dirname(skill), { recursive: true }); await fs.mkdir(path.dirname(codex));
    await fs.writeFile(skill, 'skill'); await fs.writeFile(codex, codexBlock(f.root)); await fs.writeFile(path.join(claude, 'settings.json'), '{}');
    if (mine) await fs.mkdir(path.join(claude, 'skills', 'mine'));
    await writeRecord(f, { assistants: [{ kind: 'claude-skill', file: skill, sha256: hash('skill') }, { kind: 'codex', file: codex }] });
    const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', leftovers }, f.deps);
    assert.equal(result.status, 'uninstalled');
    if (!leftovers) assert.deepEqual(result.extras.folders, [path.join(claude, 'skills'), path.dirname(codex)]);
    assert.equal(await exists(path.join(claude, 'skills')), !leftovers || mine);
    assert.equal(await exists(path.dirname(codex)), !leftovers);
    assert.ok(await exists(path.join(claude, 'settings.json')), 'a folder with someone else\'s files stays');
  }
  // A skill the person changed stays theirs, and so does the folder it is in.
  const f = await fixture(t), skill = path.join(f.base, 'home', '.claude', 'skills', 'pi-on-the-side', 'SKILL.md');
  await fs.mkdir(path.dirname(skill), { recursive: true }); await fs.writeFile(skill, 'changed by hand');
  await writeRecord(f, { assistants: [{ kind: 'claude-skill', file: skill, sha256: hash('skill') }] });
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.deepEqual([result.extras.folders, await exists(skill)], [[], true]);
});

test('the model line pots doctor --fix-advisor removed is offered back without losing later edits; without a yes the list is left alone', async t => {
  const original = 'advisors:\r\n  - name: reviewer\r\n    model: anthropic/claude-x\r\n    thinking: high\r\n';
  const fixed = 'advisors:\r\n  - name: reviewer\r\n    thinking: high\r\n', added = '  - name: added\r\n';
  for (const [current, yes, expected] of [[fixed, false, fixed], [fixed, true, original], [fixed + added, true, original + added]]) {
    const f = await fixture(t), agent = path.join(f.base, 'agent'), list = path.join(agent, 'WATCHDOG.yml'), deps = { ...f.deps, agentFolder: agent }, asked = [];
    await fs.mkdir(agent);
    await fs.writeFile(list + '.pots-backup-20260101T000000Z', original); await fs.writeFile(list, current);
    // Answered the way the Settings > Apps window answers: the copy stays (no), the line goes back (yes or no).
    const shown = await uiPreview(f.root, {}, [], deps, async () => 'remove', async question => { asked.push(question); return yes && question.endsWith('Put it back?'); });
    const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', ...shown.extras }, deps);
    assert.equal(result.status, 'uninstalled');
    assert.ok(asked.at(-1).includes('removed the line "model: anthropic/claude-x" from the advisor "reviewer"'), asked.at(-1));
    assert.equal(await fs.readFile(list, 'utf8'), expected);
    assert.match(uninstallNotes(result, 'remove'), yes ? /the line "model: anthropic\/claude-x" is back in / : /without the line "model: anthropic\/claude-x"/);
  }
});

test('the OMP profile folder made for pots credit setup goes only on a yes, and is not offered once it holds sessions', async t => {
  for (const [leftovers, session] of [[undefined, false], ['remove', false], ['remove', true]]) {
    const f = await fixture(t), profile = path.join(f.base, 'home', '.omp', 'profiles', 'api');
    await fs.mkdir(path.join(profile, 'agent', 'sessions'), { recursive: true });
    await fs.writeFile(path.join(profile, 'agent', 'agent.db'), 'db');
    if (session) await fs.writeFile(path.join(profile, 'agent', 'sessions', 'one.jsonl'), '{}');
    await fs.mkdir(path.join(f.root, 'lane-starter'));
    await fs.writeFile(path.join(f.root, 'lane-starter', 'credit.json'), JSON.stringify({ version: 1, ompProfileFolder: profile }));
    const result = await uninstall(f.root, { confirmOffline: true, settings: 'keep', leftovers }, f.deps);
    assert.equal(result.status, 'uninstalled');
    assert.equal(await exists(profile), !leftovers || session);
    const saved = JSON.parse(await fs.readFile(path.join(result.installations[0].savedTo, 'lane-starter', 'credit.json'), 'utf8'));
    assert.equal(saved.ompProfileFolder, !leftovers || session ? profile : undefined, 'saved settings claim the folder only while it is there');
    if (session) assert.match(uninstallNotes(result, 'remove'), /holds saved sessions or history, so it was not offered for removal/);
  }
});

test('a changed settings entry stops the uninstall and says what differs; only a yes removes it, after saving a copy', async t => {
  const f = await fixture(t, { claude: entry => ({ ...entry, command: 'other.exe', env: { ...entry.env, TOKEN: 'secret-value' } }) }), asked = [];
  const stopped = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(stopped.status, 'blocked');
  assert.match(stopped.installations[0].note, /differs from what Pi on the Side wrote: the program it starts \(command\)\. .*--remove-edited/s);
  const shown = await uiPreview(f.root, {}, [], f.deps, async () => 'remove', async question => { asked.push(question); return false; });
  assert.deepEqual([asked.length, shown.extras], [1, { edited: 'keep' }], 'a no ends the questions');
  assert.doesNotMatch(stopped.installations[0].note + asked[0], /secret-value/, 'what differs is named, never printed');
  assert.equal(await f.settings(), f.written, 'nothing was changed');
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await f.settings(), claudeText(null));
  const copy = await fs.readFile(path.join(result.installations[0].keptFolder, 'settings-entries', '1-.claude.json'), 'utf8');
  assert.equal(JSON.parse(copy)['omp-session-bridge'].env.TOKEN, 'secret-value');
});

test('a Codex entry whose marker lines are gone is removed only on a yes, and the rest of config.toml stays', async t => {
  const f = await fixture(t), codex = path.join(f.base, 'home', '.codex', 'config.toml'), mine = '# my own server\n[mcp_servers.mine]\ncommand = "keep"\n';
  const ours = codexBlock(f.root).split('\n').filter(line => !line.startsWith('#')).join('\n');
  await fs.mkdir(path.dirname(codex));
  await fs.writeFile(codex, `model = "x"\n\n${ours}\n${mine}`);
  await writeRecord(f, { assistants: [{ kind: 'codex', file: codex }] });
  const stopped = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.match(stopped.installations[0].note, /the marker lines around it are gone/);
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await fs.readFile(codex, 'utf8'), `model = "x"\n\n\n${mine}`);
  assert.match(await fs.readFile(path.join(result.installations[0].keptFolder, 'settings-entries', '1-config.toml'), 'utf8'), /\[mcp_servers\.omp-session-bridge\]\nargs/);
});

test('a changed program file stops the uninstall until the person says to remove it, and a copy is saved; a file of someone else still stops it', async t => {
  const f = await fixture(t), options = { confirmOffline: true, settings: 'remove', edited: 'remove' };
  await fs.writeFile(path.join(f.root, 'uninstall.mjs'), 'changed by hand');
  const stopped = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.deepEqual([stopped.status, stopped.installations[0].items], ['blocked', ['uninstall.mjs']]);
  assert.match(stopped.installations[0].note, /--remove-edited/);
  await fs.writeFile(path.join(f.root, 'notes.txt'), 'mine');
  assert.equal((await uninstall(f.root, options, f.deps)).status, 'blocked');
  await fs.unlink(path.join(f.root, 'notes.txt'));
  const result = await uninstall(f.root, options, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.equal(await fs.readFile(path.join(result.installations[0].keptFolder, 'uninstall.mjs'), 'utf8'), 'changed by hand');
});

// The command line `pots uninstall` for a fixture's install.
async function cli(f, args, { deps = f.deps, ...more } = {}) {
  const out = [], code = await main(args, { managed: path.join(f.root, 'runtime', 'managed-x'), stdout: text => out.push(text), stderr: text => out.push(text), interactive: () => false, uninstallDeps: deps, ...more });
  return { code, out: out.join('\n') };
}
// Task Scheduler with one task for the fixture's install, removed only when it holds the text asked for (as windowsTasks does).
function taskStub(f, description = 'Pi on the Side resume watchdog ' + installationId(f.root)) {
  const name = installationId(f.root) + '-Resume', map = new Map([[name, `<Task><Description>${description}</Description></Task>`]]);
  return { name, map, tasks: { query: async task => map.get(task) ?? null, register: async (task, xml) => map.set(task, xml), start: async () => {},
    remove: async (task, mark) => { const xml = map.get(task); if (xml === undefined) return 'absent'; return xml.includes(mark) ? (map.delete(task), 'removed') : 'foreign'; } } };
}
const changedEntry = entry => ({ ...entry, command: 'mine.exe', env: { ...entry.env, TOKEN: 'my-token' } });

test('a stopped uninstall that cannot put a settings file back keeps the copy of the changed entry and says where it is', async t => {
  const f = await fixture(t, { claude: entry => ({ command: 'mine.exe', args: ['somewhere-else'], env: { TOKEN: 'my-token' } }) });
  await writeRecord(f, { claudeCode: undefined, assistants: [{ kind: 'claude-desktop', file: f.claudeFile }] });
  const { tasks } = taskStub(f);
  // The assistant saves its settings file after our entry was taken out, and then a later step fails.
  tasks.remove = async () => { await fs.writeFile(f.claudeFile, (await f.settings()).replace('dark', 'light')); throw new Error('no'); };
  const result = (await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, { ...f.deps, tasks })).installations[0];
  assert.equal(result.reason, 'rollback-failed');
  const folder = path.join(f.base, 'Pi on the Side kept files');
  assert.match(await fs.readFile(path.join(folder, 'settings-entries', '1-.claude.json'), 'utf8'), /my-token/);
  assert.ok(result.note.includes(folder), result.note);
});

test('when the last delete cannot finish, every other answer is still carried out and the screen names what was done', async t => {
  const f = await fixture(t, { claude: changedEntry }), agent = path.join(f.base, 'agent'), list = path.join(agent, 'WATCHDOG.yml');
  const original = 'advisors:\n  - name: reviewer\n    model: x/y\n', copy = list + '.pots-backup-20260101T000000Z';
  await fs.mkdir(agent); await fs.writeFile(copy, original); await fs.writeFile(list, original.replace('    model: x/y\n', ''));
  let key = true, release, result;
  const deps = { ...f.deps, agentFolder: agent, credential: { has: async () => key, remove: async () => { key = false; } },
    // A program starts inside a folder of the moved install, so that folder cannot be deleted.
    recover: async (...args) => { const to = await uninstallDefaults.recover(...args); release = await lockFolder(path.join(to, 'sessions')); return to; } };
  // Released here, not in t.after: the fixture's own cleanup runs first and fails while the folder is held, so later hooks never run.
  try { result = await cli(f, ['uninstall', '--remove-settings', '--remove-api-key', '--remove-changed-files', '--restore-advisor-line', '--remove-edited'], { deps }); }
  finally { await release?.(); }
  assert.equal(result.code, 1);
  assert.match(result.out, /^Pi on the Side was removed, except for one thing\./);
  assert.equal(key, false, 'the saved key was deleted');
  assert.equal(await exists(copy), false, 'the advisor copy was deleted');
  assert.equal(await fs.readFile(list, 'utf8'), original, 'the advisor line was put back');
  for (const text of ['your saved API key', 'is back in', copy, path.join(f.base, 'Pi on the Side kept files'), 'Pi on the Side Recovery']) assert.ok(result.out.includes(text), text + '\n' + result.out);
  assert.doesNotMatch(result.out, /Left for you to do: nothing/);
});

test('putting the advisor line back never splits text in the advisor\'s instructions', async t => {
  const f = await fixture(t), list = path.join(f.base, 'WATCHDOG.yml');
  const before = 'advisors:\n  - name: A\n    model: x/y\n    instructions: |\n      Check tests.\n      # Never skip this\n';
  await fs.writeFile(list + '.pots-backup-1', before);
  await fs.writeFile(list, before.replace('    model: x/y\n', '').replace('Check tests', 'Check all tests'));
  assert.equal((await removedLine(f.base)).next.toString(), before.replace('Check tests', 'Check all tests'));
});

test('a Codex file that Setup created goes with its folder when the changed entry was all it held', async t => {
  const f = await fixture(t), codex = path.join(f.base, 'home', '.codex', 'config.toml');
  await fs.mkdir(path.dirname(codex));
  await fs.writeFile(codex, codexBlock(f.root).split('\n').filter(line => !line.startsWith('#')).join('\n'));
  await writeRecord(f, { assistants: [{ kind: 'codex', file: codex, createdFile: true }], createdDirs: [path.dirname(codex)] });
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(path.dirname(codex)), false);
});

test('the advice given for a changed entry or file is advice that works', async t => {
  // A Codex entry written in a form that cannot be cut safely: no flag or question removes it, so none is offered.
  const f = await fixture(t, { claude: changedEntry }), codex = path.join(f.base, 'home', '.codex', 'config.toml');
  await fs.mkdir(path.dirname(codex));
  await fs.writeFile(codex, `[mcp_servers]\nomp-session-bridge.command = ${JSON.stringify(path.join(f.root, 'mcp.mjs'))}\n`);
  await writeRecord(f, { claudeCode: undefined, assistants: [{ kind: 'codex', file: codex }] });
  const stuck = (await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, f.deps)).installations[0].note;
  assert.match(stuck, /Next: delete that entry yourself/);
  assert.doesNotMatch(stuck, /--remove-edited|answer yes/);
  // Another changed entry is still asked about.
  await writeRecord(f, { assistants: [{ kind: 'codex', file: codex }] });
  const asked = [];
  await askExtras([f.root], {}, f.deps, async question => { asked.push(question); return false; });
  assert.ok(asked[0]?.includes(f.claudeFile), asked[0]);

  // pots uninstall --all with an answer flag lists what it would remove and names the flag that is missing.
  const g = await fixture(t), script = path.join(g.root, 'launchers', 'lane', 'Start-OMP.ps1');
  await fs.mkdir(path.dirname(script), { recursive: true }); await fs.writeFile(script, 'mine');
  const shown = await cli(g, ['uninstall', '--all', '--keep-changed-files']);
  assert.equal(shown.code, 0, shown.out);
  assert.ok(shown.out.includes('pots uninstall --all --confirm-offline --keep-changed-files'), shown.out);
});

test('the install record names only helper files 1.0.22 knows, and the copy in the install folder still offers the advisor line', async t => {
  const f = await fixture(t), node = path.join(f.base, 'node.exe'), release = path.join(f.root, 'runtime', 'managed-1', 'versions', '9.9.9');
  const code = await fs.readFile(new URL('../src/advisor-roster.mjs', import.meta.url));
  await fs.writeFile(node, 'node'); await fs.unlink(path.join(f.root, 'uninstall.mjs'));
  await fs.mkdir(path.join(release, 'src'), { recursive: true });
  await fs.writeFile(path.join(release, 'src', 'advisor-roster.mjs'), code);
  await fs.writeFile(path.join(release, 'release.json'), JSON.stringify({ release: '9.9.9', files: { 'src/advisor-roster.mjs': hash(code) } }));
  await fs.writeFile(path.join(f.root, 'runtime', 'managed-1', 'current.json'), JSON.stringify({ current: '9.9.9' }));
  await writeRecord(f, { software: {} });
  await registerInstallation(f.root, { nodeExecutable: node, registry: f.deps.registry });
  const record = JSON.parse(await fs.readFile(path.join(f.root, 'uninstall-record.json'), 'utf8'));
  // 1.0.22's list: after `update rollback` its uninstaller refuses a record that names any other helper.
  assert.deepEqual(Object.keys(record.software).filter(name => !name.startsWith('runtime/') && !['uninstall.mjs', 'clients.mjs', 'control.mjs', 'commands.mjs', 'pots.ico'].includes(name)), []);

  const agent = path.join(f.base, 'agent'), list = path.join(agent, 'WATCHDOG.yml'), original = 'advisors:\n  - name: reviewer\n    model: x/y\n';
  await fs.mkdir(agent); await fs.writeFile(list + '.pots-backup-1', original); await fs.writeFile(list, original.replace('    model: x/y\n', ''));
  const installed = await import(pathToFileURL(path.join(f.root, 'uninstall.mjs')));
  const result = await installed.uninstall(f.root, { confirmOffline: true, settings: 'remove', advisorLine: 'restore' }, { ...f.deps, agentFolder: agent });
  assert.equal(result.status, 'uninstalled', JSON.stringify(result));
  assert.equal(await fs.readFile(list, 'utf8'), original);
});

test('a pots command or Claude instructions that another install took over are never offered or deleted', async t => {
  const f = await fixture(t), other = await fixture(t), command = path.join(f.base, 'pots.cmd'), skill = path.join(f.base, 'home', '.claude', 'skills', 'pi-on-the-side', 'SKILL.md');
  await fs.mkdir(path.dirname(skill), { recursive: true });
  await fs.writeFile(command, `node "${path.join(other.root, 'runtime', 'bridge.mjs')}" %*`);
  await fs.writeFile(skill, 'instructions of the other install');
  await writeRecord(other, { assistants: [{ kind: 'claude-skill', file: skill, sha256: hash('instructions of the other install') }] });
  await writeRecord(f, { assistants: [{ kind: 'claude-skill', file: skill, sha256: hash('mine') }, { kind: 'pots-command', file: command, sha256: hash('my command') }] });
  f.registrations.set(other.record.id, { root: other.root });
  const asked = [];
  await askExtras([f.root], {}, f.deps, async question => { asked.push(question); return true; });
  assert.deepEqual(asked, []);
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', leftovers: 'remove' }, f.deps);
  assert.equal(result.status, 'uninstalled');
  assert.deepEqual([await exists(command), await exists(skill)], [true, true]);
  assert.match(uninstallNotes(result, 'remove'), /no longer belongs to the removed install/);
  assert.doesNotMatch(uninstallNotes(result, 'remove'), /files you changed|were changed after Setup/);
});

test('Claude instructions that another install also uses stay until that install goes', async t => {
  const a = await fixture(t), b = await fixture(t), skill = path.join(a.base, 'home', '.claude', 'skills', 'pi-on-the-side', 'SKILL.md');
  await fs.mkdir(path.dirname(skill), { recursive: true }); await fs.writeFile(skill, 'the same instructions');
  for (const one of [a, b]) await writeRecord(one, { assistants: [{ kind: 'claude-skill', file: skill, sha256: hash('the same instructions') }] });
  a.registrations.set(b.record.id, { root: b.root });
  const result = await uninstall(a.root, { confirmOffline: true, settings: 'remove', leftovers: 'remove' }, a.deps);
  assert.equal(result.status, 'uninstalled');
  assert.ok(await exists(skill), 'the other install still uses it');
  assert.ok(uninstallNotes(result, 'remove').includes(skill));
  assert.equal((await uninstall(b.root, { confirmOffline: true, settings: 'remove' }, b.deps)).status, 'uninstalled');
  assert.equal(await exists(skill), false);
});

test('a settings entry that belongs to another install is never removed, even with --remove-edited', async t => {
  const theirs = entry => ({ ...entry, args: ['C:\\another-install\\mcp.mjs'], env: { OMP_BRIDGE_STATE: 'C:\\another-install\\connections' } });
  const f = await fixture(t, { claude: theirs });
  f.registrations.set('other', { root: 'C:\\another-install' });
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove', edited: 'remove' }, f.deps);
  assert.equal(result.status, 'blocked');
  assert.equal(await f.settings(), f.written);
  assert.doesNotMatch(result.installations[0].note, /--remove-edited|answer yes/);
});

test('a scheduled task whose description was changed is named, and removed only on a yes, after saving a copy', async t => {
  for (const task of [undefined, 'remove']) {
    const f = await fixture(t), stub = taskStub(f, 'mine now'), deps = { ...f.deps, tasks: stub.tasks }, asked = [];
    if (!task) {
      await askExtras([f.root], {}, deps, async question => { asked.push(question); return false; });
      assert.ok(asked.some(question => question.includes(stub.name)), asked.join('\n'));
    }
    const result = await cli(f, ['uninstall', '--remove-settings', ...(task ? ['--remove-edited'] : [])], { deps });
    assert.equal(result.code, 0, result.out);
    assert.equal(stub.map.has(stub.name), !task);
    assert.ok(result.out.includes(stub.name), result.out);
    if (task) assert.match(await fs.readFile(path.join(f.base, 'Pi on the Side kept files', 'scheduled-task', stub.name + '.xml'), 'utf16le'), /mine now/);
  }
});

test('pots uninstall --all blocked by one install says why, not what another install would have done', async t => {
  const f = await fixture(t), g = await fixture(t);
  for (const one of [f, g]) f.registrations.set(one.record.id, { root: one.root, command: one.record.command });
  await fs.writeFile(path.join(g.root, 'owner-note.txt'), 'mine');
  const result = await cli(f, ['uninstall', '--all', '--confirm-offline', '--remove-settings']);
  assert.equal(result.code, 1);
  assert.match(result.out, /has 1 file that Pi on the Side cannot confirm it wrote, so nothing was removed: owner-note\.txt\./);
  assert.doesNotMatch(result.out, /The files are in/);
});

// The two launcher files of a lane that no `pots install` listed (`pots lane new`, the assistant adapter).
const laneFiles = async (f, lane, { cli = 'current', script = LAUNCH_SCRIPT, settings = own => JSON.stringify(own) + '\n' } = {}) => {
  const folder = path.join(f.root, 'launchers', lane);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'Start-OMP.ps1'), script);
  await fs.writeFile(path.join(folder, 'launch-settings.json'), settings({ node: path.join(f.base, 'system', 'node.exe'), cli: path.join(f.root, 'runtime', cli, 'bridge.mjs'), state: path.join(f.root, 'sessions', sessionId) }));
};

test('launcher files Setup wrote but never listed are removed without being called changed, and an install lists them', async t => {
  const f = await fixture(t), asked = [];
  await laneFiles(f, 'lane-new'); await laneFiles(f, 'lane-old', { cli: 'managed-0a1b-2c' });
  assert.deepEqual(await askExtras([f.root], {}, f.deps, async question => { asked.push(question); return true; }), {});
  assert.deepEqual(asked, []);
  assert.equal((await uninstall(f.root, { settings: 'remove', confirmOffline: true }, f.deps)).status, 'uninstalled');
  assert.equal(await exists(f.root), false);
  const g = await fixture(t), node = path.join(g.base, 'node.exe');
  await laneFiles(g, 'lane-new'); await fs.writeFile(node, 'synthetic node executable');
  await registerInstallation(g.root, { nodeExecutable: node, registry: g.deps.registry });
  const listed = Object.keys(JSON.parse(await fs.readFile(path.join(g.root, 'uninstall-record.json'), 'utf8')).software);
  assert.ok(listed.includes('launchers/lane-new/Start-OMP.ps1') && listed.includes('launchers/lane-new/launch-settings.json'), listed.join());
});

test('a launcher file a person changed, or a listed one that changed, still stops uninstall and is counted and named', async t => {
  const changes = [
    { script: LAUNCH_SCRIPT + 'Write-Host mine\n' },
    { settings: own => JSON.stringify(own) + ' \n' },
    { settings: own => JSON.stringify({ ...own, node: path.join(path.dirname(own.node), 'other.exe') }) + '\n' },
    { settings: own => JSON.stringify({ ...own, cli: path.join(os.tmpdir(), 'runtime', 'current', 'bridge.mjs') }) + '\n' },
    { settings: own => JSON.stringify({ ...own, state: path.join(own.state, 'elsewhere') }) + '\n' },
    { settings: own => JSON.stringify({ ...own, note: 'mine' }) + '\n' },
  ];
  for (const change of changes) {
    const f = await fixture(t), name = 'launchers/lane/' + (change.script ? 'Start-OMP.ps1' : 'launch-settings.json');
    await laneFiles(f, 'lane', change);
    const result = await uninstall(f.root, { settings: 'remove', confirmOffline: true }, f.deps), part = result.installations[0];
    assert.deepEqual([result.status, part.items], ['blocked', [name]]);
    // A changed script is one the person can have removed for them; a settings file of another shape is not theirs to guess about.
    assert.ok(part.note.includes(change.script ? `These files are not what Pi on the Side wrote (${name} in ${f.root})`
      : `has 1 file that Pi on the Side cannot confirm it wrote, so nothing was removed: ${name}.`), part.note);
    assert.equal(await exists(path.join(f.root, name)), true);
  }
  const f = await fixture(t);
  await laneFiles(f, 'lane');
  await writeRecord(f, { software: { ...f.record.software, 'launchers/lane/launch-settings.json': hash('what Setup listed') } });
  assert.deepEqual((await uninstall(f.root, {}, f.deps)).installations[0].items, ['launchers/lane/launch-settings.json']);
});

test('the Settings > Apps window counts everything that stops it, names the first twenty and says how to see the rest', async t => {
  const f = await fixture(t);
  for (let i = 10; i < 33; i++) await fs.writeFile(path.join(f.root, `note-${i}.txt`), 'mine');
  await fs.mkdir(path.join(f.root, 'holiday photos'));
  const blocked = await uninstall(f.root, {}, f.deps), text = uiSentence(blocked), names = /note-\d+\.txt|holiday photos\//g;
  assert.match(text, /has 23 files and 1 folder that Pi on the Side cannot confirm it wrote/);
  assert.equal(text.match(names).length, 20);
  assert.match(text, /, and 4 more \(to see every name, run pots uninstall --all --confirm-offline --keep-settings in PowerShell/);
  assert.equal(blocked.installations[0].note.match(names).length, 24);
});

test('a file that cannot be removed is named for what it is', async t => {
  for (const [kind, what] of [['claude-skill', 'instructions for Claude'], ['pots-command', 'pots command']]) {
    const f = await fixture(t), file = path.join(f.base, 'blocked');
    await fs.mkdir(file);
    await writeRecord(f, { assistants: [{ kind, file, sha256: hash('x') }] });
    const note = (await uninstall(f.root, { confirmOffline: true }, f.deps)).installations[0].note;
    assert.ok(note.includes(what) && note.includes(file), note);
    assert.doesNotMatch(note, /omp-session-bridge/);
  }
});

test('the Settings > Apps window asks about a saved API key and changed files too, and an answer of no keeps them', async t => {
  for (const answer of [true, false]) {
    const f = await fixture(t), script = path.join(f.root, 'launchers', 'lane', 'Start-OMP.ps1'), asked = [];
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(script, 'edited by hand');
    const deps = { ...f.deps, credential: { has: async () => true, remove: async () => {} } };
    const shown = await uiPreview(f.root, {}, [], deps, async () => 'remove', async question => { asked.push(question); return answer; });
    assert.equal(shown.preview.status, 'preview');
    assert.deepEqual(shown.extras, answer ? { apiKey: 'remove', leftovers: 'remove' } : { apiKey: 'keep', leftovers: 'keep' });
    assert.match(asked[0], /Other tools on this PC may use it/);
    assert.ok(asked[1].includes(script), asked[1]);
  }
});

test('keeping the settings also copies the choices and lane watcher settings of a lane that keeps its own folder', async t => {
  const f = await fixture(t), own = path.join(f.base, 'my-lane-state');
  await fs.mkdir(path.join(own, 'control'), { recursive: true }); await fs.mkdir(path.join(f.root, 'connections'));
  await fs.writeFile(path.join(f.root, 'connections', 'connections.json'), JSON.stringify({ version: 1, connections: [{ name: 'mine', root: own, binding: { sessionId } }] }));
  await fs.writeFile(path.join(own, 'config.json'), JSON.stringify({ clients: 'claude', coordinatorWakeups: false }));
  await fs.writeFile(path.join(own, 'control', 'lane-watch.json'), 'edited watcher settings');
  const result = (await uninstall(f.root, { confirmOffline: true, settings: 'keep' }, f.deps)).installations[0];
  assert.equal(await fs.readFile(path.join(result.savedTo, 'lane-watch.json'), 'utf8'), 'edited watcher settings');
  const manifest = JSON.parse(await fs.readFile(path.join(result.savedTo, 'saved-settings.json'), 'utf8'));
  assert.deepEqual([manifest.clients, manifest.coordinatorWakeups, manifest.names[sessionId]], ['claude', false, 'mine']);
  assert.equal(await fs.readFile(path.join(own, 'control', 'lane-watch.json'), 'utf8'), 'edited watcher settings', 'the lane folder itself is left as it is');
});

test('deleting saved settings never goes through a link and keeps a changed file, naming both', async t => {
  const f = await fixture(t), folder = path.join(f.base, 'Pi on the Side saved settings'), live = path.join(f.base, 'live');
  await fs.mkdir(folder); await fs.mkdir(live); await fs.writeFile(path.join(live, 'handoff.md'), 'my live notes');
  await fs.symlink(live, path.join(folder, 'coordinator-resume'), 'junction');
  await fs.writeFile(path.join(folder, 'lane-watch.json'), 'edited since it was saved');
  await fs.mkdir(path.join(folder, 'lane-starter')); await fs.writeFile(path.join(folder, 'lane-starter', 'rules.md'), 'as saved');
  // No content recorded (saved by an older version): nothing shows it is still the saved copy, so it stays too.
  await fs.writeFile(path.join(folder, 'lane-auto-close.json'), 'from an older version');
  await fs.writeFile(path.join(folder, 'saved-settings.json'), JSON.stringify({ version: 1, type: 'pi-on-the-side-saved-settings', root: f.root, savedAt: Date.now(),
    files: ['coordinator-resume/handoff.md', 'lane-watch.json', 'lane-auto-close.json', 'lane-starter/rules.md'],
    hashes: { 'lane-watch.json': hash(Buffer.from('as saved')), 'lane-starter/rules.md': hash(Buffer.from('as saved')) } }));
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps);
  assert.equal(await fs.readFile(path.join(live, 'handoff.md'), 'utf8'), 'my live notes', 'nothing is deleted through the link');
  assert.equal(await fs.readFile(path.join(folder, 'lane-watch.json'), 'utf8'), 'edited since it was saved');
  assert.equal(await fs.readFile(path.join(folder, 'lane-auto-close.json'), 'utf8'), 'from an older version');
  await assert.rejects(fs.stat(path.join(folder, 'lane-starter', 'rules.md')), 'an unchanged recorded copy goes');
  assert.match(uiSentence(result, 'remove'), /lane-watch\.json[^]*lane-auto-close\.json|lane-auto-close\.json[^]*lane-watch\.json/);
});

test('a permanent removal also deletes the logs, queue and records of a lane that keeps its own folder, and nothing else in it', async t => {
  const f = await fixture(t), own = path.join(f.base, 'my-lane-state');
  for (const dir of ['control', 'plans', 'receipts']) await fs.mkdir(path.join(own, dir), { recursive: true });
  await fs.mkdir(path.join(f.root, 'connections'));
  await fs.writeFile(path.join(f.root, 'connections', 'connections.json'), JSON.stringify({ version: 1, connections: [{ name: 'mine', root: own, binding: { sessionId } }] }));
  await fs.writeFile(path.join(own, 'config.json'), JSON.stringify({ sessionId, root: own }));
  for (const name of ['launch.json', `controller-${sessionId}.json`, 'control/lane-events.jsonl', 'control/lane-watch.log', 'notes-of-mine.txt']) await fs.writeFile(path.join(own, name), '{}');
  assert.equal((await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps)).status, 'uninstalled');
  assert.deepEqual(await fs.readdir(own), ['notes-of-mine.txt']);
});

test('a lane folder whose records cannot all be removed is named, the removal is not called complete, and a link in it is not followed', async t => {
  const f = await fixture(t), own = path.join(f.base, 'my-lane-state'), elsewhere = path.join(f.base, 'elsewhere');
  for (const dir of [path.join(own, 'control'), path.join(own, 'plans'), elsewhere]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(elsewhere, 'kept.json'), '{}');
  await fs.symlink(elsewhere, path.join(own, 'receipts'), 'junction');
  await fs.mkdir(path.join(f.root, 'connections'));
  await fs.writeFile(path.join(f.root, 'connections', 'connections.json'), JSON.stringify({ version: 1, connections: [{ name: 'mine', root: own, binding: { sessionId } }] }));
  await fs.writeFile(path.join(own, 'config.json'), JSON.stringify({ sessionId, root: own }));
  await fs.writeFile(path.join(own, 'control', 'lane-events.jsonl'), '{}');
  const result = await uninstall(f.root, { confirmOffline: true, settings: 'remove' }, f.deps), part = result.installations[0];
  assert.deepEqual([result.status, part.status, part.reason], ['incomplete', 'incomplete', 'lane-data-left']);
  assert.match(uiSentence(result, 'remove'), new RegExp(own.replaceAll('\\', '\\\\')));
  assert.equal(await fs.readFile(path.join(elsewhere, 'kept.json'), 'utf8'), '{}');
  await assert.rejects(fs.stat(path.join(own, 'control')), 'the rest of the lane records are removed');
  await assert.rejects(fs.stat(f.root), 'the program itself is removed');
});
