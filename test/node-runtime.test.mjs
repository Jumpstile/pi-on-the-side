import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { ownNode, refreshCopy, nodeVersion } from '../src/node-runtime.mjs';
import { autoSetup } from '../src/autosetup.mjs';
import { registerInstallation, uninstall, uninstallDefaults } from '../src/uninstall.mjs';

const exeName = 'node.exe';
// A "node" in these tests is a small file whose text is its version; the version probe reads that text.
const fakeVersion = async exe => (await fs.readFile(exe, 'utf8').catch(() => '')).trim() || null;
async function scratch(t, stops = []) {
  const temp = await fs.realpath(os.tmpdir());
  const base = await fs.realpath(await fs.mkdtemp(path.join(temp, 'bridge-node-')));
  t.after(async () => { for (const stop of stops) await stop(); await fs.rm(base, { recursive: true, force: true, maxRetries: 3 }); });
  return base;
}
const makeNode = async (base, name, version) => { const file = path.join(base, name, exeName); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, version); return file; };

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
// A fake nodejs.org: each release is a "node.exe" whose text is its version. Returns the fetch and the list of URLs asked for.
function fakeSite(versions, { badHash = false, offline = false } = {}) {
  const urls = [];
  const fetcher = async url => {
    urls.push(url);
    if (offline) throw new Error('offline');
    const reply = body => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body, arrayBuffer: async () => Buffer.from(body) });
    if (url === 'https://nodejs.org/dist/index.json') return reply(JSON.stringify(versions.map(v => ({ version: 'v' + v }))));
    const sums = /^https:\/\/nodejs\.org\/dist\/v([\d.]+)\/SHASUMS256\.txt$/.exec(url), exe = /^https:\/\/nodejs\.org\/dist\/v([\d.]+)\/win-(?:x64|arm64)\/node\.exe$/.exec(url);
    if (sums) return reply(sha(badHash ? 'other' : sums[1]) + '  win-x64/node.exe\n' + sha(sums[1]) + '  win-arm64/node.exe\n' + sha('x') + '  win-x64/node.zip\n');
    if (exe) return reply(exe[1]);
    return { ok: false, status: 404 };
  };
  return { fetcher, urls };
}
let clock = 1000000;
const hours = n => { clock += n * 3600000; };
const options = (root, source, site, extra = {}) => ({ root, source, version: fakeVersion, fetcher: site.fetcher, arch: 'x64', now: () => clock, busy: async () => false, sleep: async () => {}, ...extra });
const folders = async root => (await fs.readdir(path.join(root, 'node')).catch(() => [])).filter(name => name !== 'checked.txt').sort();
const lists = () => ['25.1.0', '24.24.0', '24.23.0', '24.1.0', '23.9.0'];

test('a newer Node of the same major is downloaded, hash-checked and put in its own folder; other majors are ignored', async t => {
  const base = await scratch(t), root = path.join(base, 'install'), source = await makeNode(base, 'system', '24.23.0');
  const site = fakeSite(lists());
  const result = await ownNode(options(root, source, site));
  assert.equal(result.exe, path.join(root, 'node', 'node-24.24.0', exeName));
  assert.equal(result.changed, true);
  assert.equal(await fs.readFile(result.exe, 'utf8'), '24.24.0');
  assert.equal(result.system, source);
  assert.ok(site.urls.every(url => url.startsWith('https://nodejs.org/dist/')));
  assert.ok(site.urls.includes('https://nodejs.org/dist/v24.24.0/win-x64/node.exe') && site.urls.includes('https://nodejs.org/dist/v24.24.0/SHASUMS256.txt'));
  // arm64 asks for the arm64 file.
  const arm = fakeSite(lists()); const armRoot = path.join(base, 'arm');
  await ownNode(options(armRoot, source, arm, { arch: 'arm64' }));
  assert.ok(arm.urls.includes('https://nodejs.org/dist/v24.24.0/win-arm64/node.exe')); assert.ok(!arm.urls.some(url => url.includes('win-x64')));
});

test('a wrong hash or a failed download changes nothing and leaves no partial folder', async t => {
  const base = await scratch(t), root = path.join(base, 'install'), source = await makeNode(base, 'system', '24.23.0');
  const bad = await ownNode(options(root, source, fakeSite(lists(), { badHash: true })));
  assert.equal(bad.exe, null);
  assert.match(bad.notes.join(' '), /could not download or check Node 24\.24\.0 from nodejs\.org/);
  assert.deepEqual(await folders(root), []);
  const good = await ownNode(options(root, source, fakeSite(['24.23.0'])));
  assert.equal(good.exe, path.join(root, 'node', 'node-24.23.0', exeName));
  // A newer release with a wrong hash later: the old copy stays the entry.
  hours(2);
  const kept = await ownNode(options(root, source, fakeSite(lists(), { badHash: true })));
  assert.equal(kept.exe, good.exe); assert.equal(kept.changed, undefined);
  assert.match(kept.notes.join(' '), /keeps the Node it already had/);
  assert.deepEqual(await folders(root), ['node-24.23.0']);
});

test('a failed lookup changes nothing; a lookup made less than an hour ago is not repeated', async t => {
  const base = await scratch(t), root = path.join(base, 'install'), source = await makeNode(base, 'system', '24.23.0');
  await ownNode(options(root, source, fakeSite(['24.23.0'])));
  hours(2);
  const off = fakeSite(lists(), { offline: true });
  const quiet = await ownNode(options(root, source, off));
  assert.equal(quiet.exe, path.join(root, 'node', 'node-24.23.0', exeName)); assert.deepEqual(quiet.notes, []);
  assert.equal(off.urls.length, 1);
  // The failed attempt counts as the lookup of this hour: nothing is asked again until it has passed.
  const again = fakeSite(lists());
  hours(0.5);
  assert.equal((await ownNode(options(root, source, again))).changed, false);
  assert.equal(again.urls.length, 0);
  assert.equal(await refreshCopy(options(root, source, again)), false);
  assert.equal(again.urls.length, 0);
  hours(1);
  assert.equal(await refreshCopy(options(root, source, again)), true);
  assert.deepEqual(await folders(root), ['node-24.23.0', 'node-24.24.0']);
  // An older copy and any user files stored beside it are left alone.
  const note = path.join(root, 'node', 'node-24.23.0', 'notes.txt');
  await fs.writeFile(note, 'mine');
  hours(2);
  await ownNode(options(root, source, fakeSite(['24.25.0', '24.24.0'])));
  assert.deepEqual(await folders(root), ['node-24.23.0', 'node-24.24.0', 'node-24.25.0']);
  assert.equal(await fs.readFile(note, 'utf8'), 'mine');
});

test('a folder already named for the new Node is not replaced, even if its Node cannot run', async t => {
  const base = await scratch(t), root = path.join(base, 'install'), source = await makeNode(base, 'system', '24.23.0');
  const folder = path.join(root, 'node', 'node-24.24.0'), note = path.join(folder, 'notes.txt');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(note, 'mine');
  const result = await ownNode(options(root, source, fakeSite(lists())));
  assert.equal(result.exe, null);
  assert.match(result.notes.join(' '), /left that folder alone.*move the folder.*run pots install again/);
  const moved = folder + '-saved';
  await fs.rename(folder, moved);
  const retried = await ownNode(options(root, source, fakeSite(lists())));
  assert.equal(retried.exe, path.join(folder, exeName));
  assert.equal(await fs.readFile(path.join(moved, 'notes.txt'), 'utf8'), 'mine');

  const newer = path.join(root, 'node', 'node-24.25.0');
  await fs.mkdir(newer);
  hours(2);
  const next = fakeSite(['24.25.0']);
  const kept = await ownNode(options(root, source, next));
  assert.match(kept.notes.join(' '), /run pots install again in an hour/);
  await fs.rename(newer, newer + '-saved');
  assert.equal((await ownNode(options(root, source, next))).exe, retried.exe);
  hours(1);
  assert.equal((await ownNode(options(root, source, next))).exe, path.join(newer, exeName));
});

test('a running Windows Installer is waited for, with one plain line, before Node is checked', async t => {
  const base = await scratch(t), root = path.join(base, 'install'), source = await makeNode(base, 'system', '24.23.0');
  let probes = 0, sleeps = 0; const said = [];
  const busy = async () => ++probes <= 3;
  const result = await ownNode(options(root, source, fakeSite(['24.23.0']), { busy, sleep: async () => { sleeps++; }, say: text => said.push(text) }));
  assert.equal(sleeps, 3); assert.equal(said.length, 1); assert.match(said[0], /Windows Installer is running/);
  assert.equal(result.changed, true);
  // An installer that never ends is waited for at most 3 minutes (36 checks 5 seconds apart), then the check goes on.
  sleeps = 0;
  await ownNode(options(root, source, fakeSite(['24.23.0']), { busy: async () => true, sleep: async () => { sleeps++; } }));
  assert.equal(sleeps, 36);
});

test('install uses the download; with no network it keeps the system entry; a newer Node moves the entry; uninstall removes only what Pi on the Side made', async t => {
  const base = await scratch(t), agent = path.join(base, 'agent'), appData = path.join(base, 'appdata'), cwd = path.join(base, 'project');
  await fs.mkdir(path.join(agent, 'sessions'), { recursive: true }); await fs.mkdir(path.join(appData, 'Claude'), { recursive: true }); await fs.mkdir(cwd);
  await fs.writeFile(path.join(agent, 'sessions', 's.jsonl'), JSON.stringify({ type: 'session', version: 3, id: crypto.randomUUID(), cwd }) + '\n');
  const root = path.join(base, 'private-setup'), source = await makeNode(base, 'system', '24.23.0'), rows = new Map();
  const registry = { read: async id => rows.get(id) ?? null, write: async (id, entry) => rows.set(id, { root: entry.InstallLocation, command: entry.UninstallString }), remove: async id => rows.delete(id), list: async () => [...rows.values()].map(row => row.root) };
  let site = fakeSite(['24.23.0'], { offline: true });
  const deps = { platform: 'win32', env: { PI_CODING_AGENT_DIR: agent, LOCALAPPDATA: base, APPDATA: appData }, home: base,
    nodeVersion: process.versions.node, nodeExecutable: source, locate: async () => process.execPath, detect: async () => 'omp/18.8.6', startCheck: async () => {}, which: async () => null,
    permissions: { protect: async () => {}, verify: async () => {}, verifyTree: async () => {} }, tasks: undefined, selfTest: undefined,
    stderr: () => {}, registerUninstall: (r, o) => registerInstallation(r, { ...o, registry }),
    ownNode: args => ownNode(options(args.root, source, site, { permissions: args.permissions, known: args.known, made: args.made })) };
  const entry = async () => JSON.parse(await fs.readFile(path.join(appData, 'Claude', 'claude_desktop_config.json'), 'utf8')).mcpServers['omp-session-bridge'].command;
  // No network on a first install: the entry stays on the system Node and the summary says so.
  const offline = await autoSetup({ root, clients: 'claude' }, deps);
  assert.equal(await entry(), source);
  assert.ok(offline.summary.some(line => /could not look up Node on nodejs\.org/.test(line)));
  assert.deepEqual(await folders(root), []);
  // A run that fails takes back only the copy it downloaded itself, never one that appeared meanwhile.
  site = fakeSite(['24.23.0']);
  const meanwhile = path.join(root, 'node', 'node-24.99.0', exeName);
  await assert.rejects(autoSetup({ root, clients: 'claude' }, { ...deps, registerUninstall: async () => { await makeNode(path.join(root, 'node'), 'node-24.99.0', '24.99.0'); throw new Error('cannot register'); } }));
  assert.deepEqual(await folders(root), ['node-24.99.0']);
  assert.equal(await fs.readFile(meanwhile, 'utf8'), '24.99.0');
  await fs.rm(path.dirname(meanwhile), { recursive: true });
  // Online: the entry moves to the download and Claude is told to restart.
  site = fakeSite(['24.23.0']);
  const first = await autoSetup({ root, clients: 'claude' }, deps);
  const copy1 = path.join(root, 'node', 'node-24.23.0', exeName);
  assert.equal(await entry(), copy1);
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'uninstall-record.json'), 'utf8')).nodeExecutable, copy1);
  assert.ok(first.summary.some(line => /Restart Claude/.test(line)));
  // A newer release a few hours later moves the entry to a new folder and tells the person to reconnect Claude.
  hours(2); site = fakeSite(['24.24.0', '24.23.0']);
  const moved = await autoSetup({ root, clients: 'claude' }, deps);
  const copy2 = path.join(root, 'node', 'node-24.24.0', exeName);
  assert.equal(await entry(), copy2);
  assert.ok(moved.summary.some(line => /Restart Claude, or switch Pi on the Side off and on in Claude/.test(line)));
  assert.deepEqual(await folders(root), ['node-24.23.0', 'node-24.24.0']);
  // The uninstall command runs on the system Node, not on a copy inside the folder it removes.
  assert.ok([...rows.values()][0].command.startsWith('"' + source + '"'));
  // A lane start can fetch a newer Node by itself and then repeats the install: that copy is recorded, so uninstall can remove it.
  hours(2); site = fakeSite(['24.25.0', '24.24.0', '24.23.0']);
  assert.equal(await refreshCopy(options(root, source, site, { permissions: deps.permissions })), true);
  await autoSetup({ root, clients: 'claude' }, deps);
  assert.ok(JSON.parse(await fs.readFile(path.join(root, 'uninstall-record.json'), 'utf8')).node['node-24.25.0']);
  // Uninstall: something that is not Pi on the Side's own in the node folder stops it; with only its own folders and time stamp, they are removed with the install.
  const host = { read: async () => null, remove: async () => ({ gone: true }) };
  const udeps = { platform: 'win32', registry, processes: async () => [], permissions: deps.permissions, recover: uninstallDefaults.recover, integration: host, audit: async () => [], tasks: undefined };
  await fs.writeFile(path.join(root, 'node', 'notes.txt'), 'mine');
  const blocked = await uninstall(root, { confirmOffline: true }, udeps);
  assert.notEqual(blocked.status, 'uninstalled');
  assert.equal(await fs.readFile(path.join(root, 'node', 'notes.txt'), 'utf8'), 'mine');
  assert.ok(await fs.stat(copy1));
  await fs.rm(path.join(root, 'node', 'notes.txt'));
  // A copy whose bytes are no longer the download is not Pi on the Side's to delete.
  await fs.writeFile(copy1, 'somebody else');
  assert.notEqual((await uninstall(root, { confirmOffline: true }, udeps)).status, 'uninstalled');
  assert.equal(await fs.readFile(copy1, 'utf8'), 'somebody else');
  await fs.writeFile(copy1, '24.23.0');
  const done = await uninstall(root, { confirmOffline: true }, udeps);
  assert.equal(done.status, 'uninstalled');
  await assert.rejects(fs.stat(root));
});

test('the bridge started from the copy still answers after the Node it was copied from is killed', async t => {
  const stops = [], base = await scratch(t, stops), folder = path.join(base, 'node', 'node-' + process.versions.node);
  await fs.mkdir(folder, { recursive: true });
  const copy = path.join(folder, exeName);
  await fs.copyFile(process.execPath, copy);
  assert.equal(await nodeVersion(copy), process.versions.node);
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const bridge = spawn(copy, [path.resolve(import.meta.dirname, '../bin/mcp.mjs')], { stdio: ['pipe', 'pipe', 'ignore'], env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('OMP_BRIDGE'))) });
  stops.push(async () => { standIn.kill(); bridge.kill(); await Promise.all([standIn, bridge].map(child => child.exitCode !== null || child.signalCode !== null ? null : new Promise(resolve => child.once('exit', resolve)))); });
  let buffer = ''; const waiting = [];
  bridge.stdout.on('data', chunk => { buffer += chunk; let at; while ((at = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); waiting.shift()?.(JSON.parse(line)); } });
  const ask = (id, method, params = {}) => new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('no answer')), 20000); waiting.push(value => { clearTimeout(timer); resolve(value); }); bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const init = await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  standIn.kill(); await new Promise(resolve => standIn.once('exit', resolve));
  const pong = await ask(2, 'ping');
  assert.deepEqual(pong.result, {});
});
