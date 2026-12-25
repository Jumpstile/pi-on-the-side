import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { main } from '../src/cli.mjs';
import { registerInstallation, uninstallDefaults } from '../src/uninstall.mjs';
import { RELEASE_FILES, REPOSITORY } from '../src/update.mjs';
import { zip } from '../src/zip.mjs';

// What pots status, pots doctor and pots upgrade say about Claude, ChatGPT and Codex. A fake install folder, fake app folders and a fake
// list of running programs: nothing real is read, started or stopped.
const VERSION = '9.9.9', PASS = { pass: true, text: 'Wake-up self-test: PASS.' };
const T = 1_700_000_000_000; // the moment the new version was switched on
const OLD = T - 3_600_000, NEW = T + 3_600_000;
const json = value => JSON.stringify(value, null, 2) + '\n';

const UP_TO_DATE = `Claude: up to date (${VERSION}).`, NEEDS_RESTART = 'Claude: still running the old version. Quit Claude fully (right-click its icon by the clock, choose Quit), then open it again.';
const NOT_OPEN = `Claude: set up. It will use ${VERSION} next time you open it.`, NOT_CONNECTED = 'Claude: not connected yet. Run "pots install" again.';

async function fixture(t, { record = {} } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-client-state-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const f = { base, root: path.join(base, 'install'), local: path.join(base, 'Local'), roaming: path.join(base, 'Roaming'), agent: path.join(base, 'agent') };
  f.managed = path.join(f.root, 'runtime', 'current'); f.launcher = path.join(f.managed, 'bridge.mjs');
  f.data = path.join(f.local, 'Claude-Data', 'claude_abc'); f.config = path.join(f.data, 'claude_desktop_config.json');
  f.entry = { command: process.execPath, args: [f.launcher, 'mcp'], env: {} };
  await fs.mkdir(f.managed, { recursive: true }); await fs.mkdir(f.agent, { recursive: true });
  const pointer = path.join(f.managed, 'current.json');
  await fs.writeFile(pointer, JSON.stringify({ version: 1, current: VERSION, previous: null })); await fs.utimes(pointer, T / 1000, T / 1000);
  f.record = value => fs.writeFile(path.join(f.root, 'uninstall-record.json'), JSON.stringify({ version: 1, ...value }));
  await f.record(record);
  f.claude = async (entry = f.entry) => { await fs.mkdir(f.data, { recursive: true }); await fs.writeFile(path.join(f.data, 'config.json'), '{}'); await fs.writeFile(f.config, json(entry === null ? {} : { mcpServers: { 'omp-session-bridge': entry } })); };
  f.extension = async ({ display = 'OMP Session Bridge', enabled } = {}) => {
    const dir = path.join(f.data, 'Claude Extensions', 'local.mcpb.jumpstile.omp-session-bridge');
    await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'omp-session-bridge', display_name: display, version: '1.0.14' }));
    if (enabled !== undefined) { await fs.mkdir(path.join(f.data, 'Claude Extensions Settings'), { recursive: true }); await fs.writeFile(path.join(f.data, 'Claude Extensions Settings', 'local.mcpb.jumpstile.omp-session-bridge.json'), JSON.stringify({ isEnabled: enabled })); }
  };
  f.codex = () => fs.mkdir(path.join(base, '.codex'), { recursive: true }).then(() => fs.writeFile(path.join(base, '.codex', 'config.toml'),
    ['[other]', 'x = 1', '', '[mcp_servers.omp-session-bridge]', `command = ${JSON.stringify(process.execPath)}`, `args = [${JSON.stringify(f.launcher)}, "mcp"]`, ''].join('\n')));
  f.app = (name, id, parent, createdAt, extra = {}) => ({ pid: id, parent, name, executable: path.join(base, name), commandLine: name, createdAt, ...extra });
  f.bridge = (id, parent, createdAt) => ({ pid: id, parent, name: 'node.exe', executable: process.execPath, commandLine: `"node.exe" "${f.launcher}" mcp`, createdAt });
  const out = [], asked = [];
  f.asked = asked;
  f.run = async (command, programs = []) => {
    out.length = 0;
    // No OMP: without this `doctor` finds and starts the real omp, which writes into the real profile.
    const code = await main([command], { env: { PI_CODING_AGENT_DIR: f.agent, LOCALAPPDATA: f.local, APPDATA: f.roaming }, home: base, managed: f.managed, openSessions: async () => 0, tasks: undefined, locate: async () => null,
      selfTest: async () => PASS, stdout: text => out.push(text), stderr: text => out.push(text),
      appProcesses: async () => { asked.push(command); if (programs instanceof Error) throw programs; return programs; }, claudeDataDirs: async () => [] });
    return { code, out: out.join('\n'), lines: out.join('\n').split('\n') };
  };
  return f;
}
const claudeApp = (f, createdAt = NEW) => f.app('claude.exe', 10, 1, createdAt, { executable: path.join(f.base, 'Claude', 'app', 'claude.exe') });

test('Claude: not open, up to date, or needing a restart, from when its Pi on the Side program started', async t => {
  const f = await fixture(t); await f.claude();
  const closed = await f.run('status', []);
  assert.ok(closed.lines.includes(NOT_OPEN), closed.out);
  assert.ok(closed.out.endsWith('Nothing else to do.\n' + NOT_OPEN), 'a closed app needs nothing from the person');
  const closedDoctor = await f.run('doctor', []);
  assert.ok(closedDoctor.out.includes(`OK: ${NOT_OPEN}`) && !closedDoctor.out.includes(`NOT WORKING: ${NOT_OPEN}`), 'a closed app is not a failure: ' + closedDoctor.out);
  assert.equal(closedDoctor.code, (await f.run('doctor', [claudeApp(f), f.bridge(11, 10, NEW)])).code, 'a closed app does not change the exit code');
  const stale = await f.run('status', [claudeApp(f, OLD), f.bridge(11, 10, OLD)]);
  assert.ok(stale.lines.includes(NEEDS_RESTART), stale.out); assert.equal(stale.code, 0);
  assert.ok(!stale.out.includes('Nothing else to do'));
  const fresh = await f.run('status', [claudeApp(f), f.bridge(11, 10, NEW)]);
  assert.ok(fresh.lines.includes(UP_TO_DATE), fresh.out); assert.ok(fresh.out.includes('Nothing else to do'));
  const doctor = await f.run('doctor', [claudeApp(f, OLD), f.bridge(11, 10, OLD)]);
  assert.equal(doctor.code, 0, 'a restart note never fails doctor'); assert.ok(doctor.out.includes(`NOT WORKING: ${NEEDS_RESTART}`));
});

test('Claude Code is also claude.exe: its Pi on the Side program is not the Claude app, and an unreadable process list says it cannot tell', async t => {
  const f = await fixture(t, { record: { claudeCode: { exe: path.join(path.join(os.tmpdir()), 'code', 'claude.exe') } } }); await f.claude();
  const code = f.app('claude.exe', 20, 1, OLD, { executable: path.join(os.tmpdir(), 'code', 'claude.exe') });
  assert.ok((await f.run('status', [code, f.bridge(21, 20, OLD)])).lines.includes(NOT_OPEN), 'only Claude Code runs, so the Claude app is closed');
  const unreadable = await f.run('status', new Error('Windows did not answer'));
  assert.equal(unreadable.code, 0);
  assert.ok(unreadable.lines.some(line => line.startsWith('Claude: set up, but Pi on the Side can\'t tell if Claude needs a restart.')), unreadable.out);
  assert.equal((await f.run('doctor', new Error('Windows did not answer'))).code, 0);
  const noStart = await f.run('status', [claudeApp(f, 0), f.bridge(11, 10, 0)]);
  assert.ok(noStart.lines.some(line => line.startsWith('Claude: set up, but Pi on the Side can\'t tell if Claude needs a restart.')), 'a start time that could not be read is not called old: ' + noStart.out);
  assert.ok(!noStart.lines.includes(NEEDS_RESTART));
});

test('an old Claude extension that is still on: status says so, doctor fails; turned off, it says nothing; the name comes from its manifest', async t => {
  const f = await fixture(t); await f.claude(); await f.extension({ display: 'Bridge For Claude' });
  const on = await f.run('status', []);
  assert.ok(on.lines.includes('Claude: an old copy of POTS is installed as a Claude extension, and it never updates. Open Claude, go to Settings, then Extensions, and turn off "Bridge For Claude". You only do this once.'), on.out);
  const doctor = await f.run('doctor', []);
  assert.equal(doctor.code, 1); assert.ok(doctor.out.includes('Why: found in Claude\'s Extensions list.'));
  await f.extension({ display: 'Bridge For Claude', enabled: false });
  const off = await f.run('doctor', []);
  assert.equal(off.code, 0); assert.ok(!off.out.includes('old copy'), off.out);
});

test('Claude with no connection: a missing folder, a foreign entry and an entry whose program is gone are each said, and doctor fails', async t => {
  const none = await fixture(t, { record: { assistants: [{ kind: 'claude-desktop', file: path.join(os.tmpdir(), 'gone', 'claude_desktop_config.json') }] } });
  const missing = await none.run('status', []);
  assert.ok(missing.lines.includes(NOT_CONNECTED), 'no folder at all is said, not skipped'); assert.equal((await none.run('doctor', [])).code, 1);
  const foreign = await fixture(t); await foreign.claude({ command: 'someone-elses', args: [path.join(foreign.base, 'else.mjs')] });
  assert.ok((await foreign.run('status', [])).lines.some(line => /^Claude: it already has a different connection named omp-session-bridge .* left alone\./.test(line)));
  const stale = await fixture(t); await stale.claude({ ...stale.entry, command: path.join(stale.base, 'node-gone', 'node.exe') });
  assert.ok((await stale.run('status', [])).lines.includes('Claude: its Pi on the Side connection is out of date. Run "pots install" again.'));
  await stale.claude();
  assert.ok((await stale.run('status', [])).lines.includes(NOT_OPEN), 'repaired');
  assert.equal((await none.run('status', [])).code, 0);
});

test('nothing is set up: no app lines and no program is started to look', async t => {
  const f = await fixture(t);
  const status = await f.run('status', []);
  assert.ok(!/Claude|Codex|ChatGPT/.test(status.out.replace(/Pi on the Side[^.]*\./, '')), status.out);
  assert.deepEqual(f.asked, []);
});

test('Codex and ChatGPT: each says whether the program it started before the upgrade is still running', async t => {
  const f = await fixture(t); await f.codex();
  await fs.mkdir(path.join(f.root, 'coordinator-instructions'), { recursive: true }); await fs.writeFile(path.join(f.root, 'coordinator-instructions', 'chatgpt-custom-instructions.txt'), 'text');
  const old = await f.run('status', [f.app('ChatGPT.exe', 1, 0, OLD), f.app('codex.exe', 2, 1, OLD), f.bridge(3, 2, OLD), f.app('codex.exe', 4, 0, OLD), f.bridge(5, 4, NEW)]);
  assert.ok(old.lines.includes('ChatGPT: still running the old version. Quit ChatGPT fully and open it again.'), old.out);
  assert.ok(old.lines.includes(`Codex: up to date (${VERSION}).`), old.out);
  assert.ok(old.lines.includes('ChatGPT on the website can\'t use POTS. Use the desktop app.'));
  const stale = await f.run('status', [f.app('codex.exe', 4, 0, OLD), f.bridge(5, 4, OLD)]);
  assert.ok(stale.lines.includes('Codex: still running the old version. Close Codex (and any Codex window in a terminal) and start it again.'), stale.out);
  await f.record({ assistants: [{ kind: 'codex', file: path.join(f.base, '.codex', 'config.toml') }] });
  await fs.rm(path.join(f.base, '.codex'), { recursive: true });
  const none = await f.run('doctor', []);
  assert.ok(none.out.includes('ChatGPT: not connected yet.'), none.out); assert.equal(none.code, 1);
});

// ---- the whole path: a real install and upgrade in a disposable folder

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
async function release(version) {
  const files = [];
  for (const name of RELEASE_FILES) {
    let data = await fs.readFile(path.join(import.meta.dirname, '..', name));
    if (name === 'package.json') data = Buffer.from(JSON.stringify({ ...JSON.parse(data), version }, null, 2) + '\n');
    files.push({ name, data });
  }
  const bytes = zip(files), name = `omp-session-bridge-${version}.zip`, tag = 'v' + version, api = `https://api.github.com/repos/${REPOSITORY}/releases/`, web = `https://github.com/${REPOSITORY}/releases/`;
  const meta = { draft: false, prerelease: false, tag_name: tag, html_url: web + 'tag/' + tag, url: api + '1', assets: [{ name, id: 7, url: api + 'assets/7', browser_download_url: web + 'download/' + tag + '/' + name, state: 'uploaded', size: bytes.length, digest: 'sha256:' + sha(bytes) }] };
  return async args => args[0] === 'api' ? { code: 0, stdout: Buffer.from(JSON.stringify([meta])), stderr: '' } : { code: 0, stdout: bytes, stderr: '' };
}

test('install connects every Claude folder, upgrade ends with the app lines and the ChatGPT note, and uninstall removes only the entries', async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-claude-e2e-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const agent = path.join(base, 'agent'), apps = path.join(base, 'Microsoft', 'WindowsApps'), cwd = path.join(base, 'project');
  await fs.mkdir(path.join(agent, 'sessions'), { recursive: true }); await fs.mkdir(apps, { recursive: true }); await fs.mkdir(cwd);
  await fs.writeFile(path.join(agent, 'sessions', 's.jsonl'), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n');
  const store = path.join(base, 'Claude-Data', 'claude_x'), roaming = path.join(base, 'Roaming', 'Claude'), kept = { theme: 'dark', mcpServers: { other: { command: 'keep' } } };
  for (const dir of [store, roaming]) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'config.json'), '{}'); await fs.writeFile(path.join(dir, 'claude_desktop_config.json'), json(kept)); }
  const out = [], err = [], rows = new Map(), permissions = { protect: async () => {}, verify: async () => {}, verifyTree: async () => {} };
  const registry = { read: async id => rows.get(id) ?? null, write: async (id, entry) => rows.set(id, { root: entry.InstallLocation, command: entry.UninstallString }), remove: async id => rows.delete(id), list: async () => [...rows.values()].map(row => row.root) };
  const deps = { platform: 'win32', env: { PI_CODING_AGENT_DIR: agent, LOCALAPPDATA: base, APPDATA: path.join(base, 'Roaming'), PATH: apps }, home: base, nodeVersion: process.versions.node, nodeExecutable: process.execPath,
    locate: async () => process.execPath, detect: async () => 'omp/18.8.6', startCheck: async () => {}, which: async () => null, openSessions: async () => 0, permissions, tasks: undefined, selfTest: undefined,
    ownNode: undefined, modelRoles: undefined,
    registerUninstall: (root, options) => registerInstallation(root, { ...options, registry }), claudeDataDirs: async () => [], appProcesses: async () => [],
    uninstallDeps: { ...uninstallDefaults, platform: 'win32', registry, processes: async () => [], permissions, integration: { file: path.join(base, '.claude.json') }, audit: async () => [], tasks: { query: async () => null, remove: async () => 'absent' } },
    interactive: () => false, stdout: text => out.push(text), stderr: text => err.push(text) };
  assert.equal(await main(['install'], deps), 0, err.join('\n'));
  const managed = path.join(base, 'OMP Session Bridge Local', 'runtime', 'current'), root = path.dirname(path.dirname(managed));
  for (const dir of [store, roaming]) assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'claude_desktop_config.json'), 'utf8')).mcpServers['omp-session-bridge'].args[0], path.join(managed, 'bridge.mjs'));
  // Upgrade: the ChatGPT text changes, so the note is printed once, after the lines for each app.
  const file = path.join(root, 'coordinator-instructions', 'chatgpt-custom-instructions.txt');
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'old text');
  out.length = 0;
  const code = await main(['upgrade'], { ...deps, managed, gh: await release('99.0.0'), reinstall: async () => { await fs.writeFile(file, 'new text'); return { ok: true, text: '' }; } });
  assert.equal(code, 0, err.join('\n'));
  const lines = out.join('\n').split('\n');
  assert.ok(lines.includes('Claude: set up. It will use 99.0.0 next time you open it.'), out.join('\n'));
  assert.ok(lines.includes('ChatGPT: the instructions text changed in this version. Run "pots instructions" and paste it into ChatGPT again.'));
  out.length = 0;
  assert.equal(await main(['upgrade'], { ...deps, managed, gh: await release('99.0.0'), reinstall: async () => ({ ok: true, text: '' }) }), 0);
  assert.ok(!out.join('\n').includes('instructions text changed'), 'only when the text changed');
  await fs.rm(file); await fs.rmdir(path.dirname(file)).catch(() => {});
  // Uninstall takes out the entry in every folder and nothing else.
  out.length = 0;
  assert.equal(await main(['uninstall', '--remove-settings'], { ...deps, managed }), 0, out.join('\n') + err.join('\n'));
  for (const dir of [store, roaming]) assert.equal(await fs.readFile(path.join(dir, 'claude_desktop_config.json'), 'utf8'), json(kept));
});
