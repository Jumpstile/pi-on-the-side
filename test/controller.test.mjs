import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store, initialize, readJson, removeStaleLock, writeJson } from '../src/control.mjs';
import { createCredential, acquireController, handoffController, withWriter, controllerStatus, controllerText, LANE_WRITE_REFUSED } from '../src/controller.mjs';
import { main } from '../src/cli.mjs';
import { createServer } from '../src/mcp.mjs';
import { registerConnection } from '../src/connections.mjs';

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-controller-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(base, 'project'); await fs.mkdir(cwd);
  const session = path.join(base, 'saved.jsonl'), root = path.join(base, 'state');
  const sessionId = crypto.randomUUID();
  await fs.writeFile(session, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n');
  assert.equal(await main(['setup', session, root], { stdout: () => {}, stderr: () => {}, locate: async () => process.execPath, detect: async () => 'omp/18.7.0' }), 0);
  const store = new Store(await readJson(path.join(root, 'config.json')));
  const a = path.join(base, 'client-a.json'), b = path.join(base, 'client-b.json');
  await createCredential(a); await createCredential(b);
  const configFile = path.join(root, 'config.json');
  return { base, root, store, a, b, configFile, sessionId, cwd };
}
const input = store => ({ version: 1, id: crypto.randomUUID(), sessionId: store.config.sessionId, expiresAt: Date.now() + 3600000,
  steps: [{ prompt: 'synthetic offline task', continueAfterEnd: false }] });
async function snapshot(root) {
  const out = {};
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) { const file = path.join(entry.parentPath, entry.name); out[path.relative(root, file)] = crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex'); }
  }
  return out;
}
async function mcp(root, env = {}, name = 'same-display-name') {
  const server = createServer({ stateRoot: root, env }); let id = 0;
  const rpc = (method, params) => server.handle(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '1' } });
  await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  return async (name, args = {}) => { const r = await rpc('tools/call', { name, arguments: args }); return { error: r.result?.isError === true, ...JSON.parse(r.result.content[0].text) }; };
}
async function cli(args, env = {}) { let out = '', err = ''; const code = await main(args, { env, stdout: x => { out += x; }, stderr: x => { err += x; } }); return { code, out, err }; }

const writeAs = (store, operation = async () => 'done', env = {}) => withWriter(store, operation, { env });
const lockOf = f => path.join(f.root, `controller-${f.sessionId}.lock`);

test('writes need no credential and no owner record; shared reads and the lane guard do not mutate state', async t => {
  const f = await fixture(t), id = crypto.randomUUID();
  const open = await mcp(f.root);
  assert.deepEqual((await open('bridge_status')).controller, { mode: 'open', note: 'Any assistant on this PC may send work; lanes may not.' });
  assert.equal((await open('bridge_enqueue', { id, prompt: 'synthetic' })).duplicate, false);
  assert.equal((await fs.readdir(path.join(f.root, 'plans'))).length, 1, 'the plan file appeared');
  assert.equal((await cli(['queue', f.root, 'synthetic'])).code, 3);
  assert.equal((await cli(['abort', f.configFile, id])).code, 0);
  await assert.rejects(fs.stat(path.join(f.root, `controller-${f.sessionId}.json`)), { code: 'ENOENT' }, 'no owner record was made');
});

test('a lane\'s own OMP is refused every write, in either letter case, and nothing is left behind; reads still answer', async t => {
  const f = await fixture(t), before = await snapshot(f.root), id = crypto.randomUUID();
  for (const name of ['OMP_BRIDGE_CONFIG', 'omp_bridge_config']) {
    const env = { [name]: f.configFile };
    for (const args of [['queue', f.root, 'synthetic'], ['command', f.root, id, '/compact'], ['model', f.root, 'some-model'], ['cancel', f.root, id], ['lane-task', f.root, 'some-model', 'synthetic']]) {
      const shown = await cli(args, env);
      assert.equal(shown.code, 1, args[0]); assert.equal(shown.err, LANE_WRITE_REFUSED, args[0]);
    }
    const adapter = await mcp(f.root, env);
    assert.equal((await adapter('bridge_enqueue', { id, prompt: 'synthetic' })).error, LANE_WRITE_REFUSED);
    assert.equal((await adapter('bridge_command', { id, command: '/compact' })).error, LANE_WRITE_REFUSED);
    for (const tool of ['bridge_status', 'bridge_lanes_status', 'bridge_lane_watch_lines']) assert.equal((await adapter(tool)).error, false, tool);
  }
  assert.deepEqual(await snapshot(f.root), before, 'no plan, ticket or lock file was written');
  await assert.rejects(fs.stat(lockOf(f)), { code: 'ENOENT' });
});

test('a different credential in OMP_BRIDGE_CONTROLLER, or a lane owned by another credential, never blocks a write; a 1.0.16 lane folder is left byte for byte', async t => {
  const f = await fixture(t); await acquireController(f.store, f.a);
  const files = [f.a, f.b, path.join(f.root, `controller-${f.sessionId}.json`)], before = await Promise.all(files.map(file => fs.readFile(file)));
  assert.equal((await cli(['queue', f.root, 'one'], { OMP_BRIDGE_CONTROLLER: f.b })).code, 3);
  assert.equal((await cli(['queue', f.root, 'two'], { OMP_BRIDGE_CONTROLLER: f.a })).code, 3);
  assert.equal((await (await mcp(f.root, { OMP_BRIDGE_CONTROLLER: f.b }))('bridge_enqueue', { id: crypto.randomUUID(), prompt: 'three' })).duplicate, false);
  assert.equal((await fs.readdir(path.join(f.root, 'plans'))).length, 3);
  const after = await Promise.all(files.map(file => fs.readFile(file)));
  files.forEach((file, i) => assert.ok(before[i].equals(after[i]), 'unchanged: ' + path.basename(file)));
});

test('acquire and handoff still work for going back to 1.0.16', async t => {
  const f = await fixture(t);
  assert.deepEqual(await acquireController(f.store, f.a), { acquired: true, alreadyOwned: false });
  assert.deepEqual(await acquireController(f.store, f.a), { acquired: true, alreadyOwned: true });
  await assert.rejects(acquireController(f.store, f.b), /another controller/);
  await assert.rejects(handoffController(f.store, f.b, f.a), /another controller/);
  assert.equal((await cli(['controller-handoff', f.root, f.a, f.b])).code, 0);
  await assert.rejects(acquireController(f.store, f.a), /another controller/);
  assert.equal((await controllerStatus(f.store)).acquired, true);
});

test('a write lock older than 60 seconds is cleared and the write goes through; a fresh one says busy', async t => {
  const f = await fixture(t), lock = lockOf(f), old = Date.now() - 61000;
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: old }));
  assert.equal(await writeAs(f.store), 'done');
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' }, 'the write released its own lock');
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: Date.now() }));
  await assert.rejects(writeAs(f.store, () => assert.fail()), /controller write busy/);
  assert.equal((await cli(['queue', f.root, 'x'])).err.includes('controller write busy'), true);
  // An unreadable lock is judged by its file time.
  await fs.writeFile(lock, '');
  await assert.rejects(writeAs(f.store, () => assert.fail()), /controller write busy/);
  await fs.utimes(lock, new Date(old), new Date(old));
  assert.equal(await writeAs(f.store), 'done');
});

test('a writer that waited while another removed a crashed write lock still writes', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), lock = lockOf(f);
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: Date.now() - 61000 }));
  let asked = 0, holding, release;
  const held = new Promise(resolve => { holding = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const other = removeStaleLock(lock, async () => { if (++asked === 2) { holding(); await gate; } return true; });
  await held;
  const mine = writeAs(f.store);
  mine.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 300));
  release(); await other;
  assert.equal(await mine, 'done');
});

test('of writers that found a write lock a crash left behind, only one writes at a time', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t), lock = lockOf(f), { unlink, rename } = fs, others = [];
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: Date.now() - 61000 }));
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  let inside = 0, most = 0, release, met = false;
  const gate = new Promise(resolve => { release = resolve; });
  const write = () => writeAs(f.store, async () => { most = Math.max(most, ++inside); await gate; inside--; }).catch(error => assert.match(error.message, /controller write busy/));
  // The first writer is about to move or remove the old lock: a second one comes; then the first goes on; then a third comes.
  const meet = async real => { met = true; others.push(write()); await pause(500); await real(); others.push(write()); await pause(500); };
  fs.rename = async (from, to) => from === lock && !met ? meet(() => rename.call(fs, from, to)) : rename.call(fs, from, to);
  fs.unlink = async file => file === lock && !met ? meet(() => unlink.call(fs, file)) : unlink.call(fs, file);
  t.after(() => Object.assign(fs, { unlink, rename }));
  const first = write();
  await pause(2000); release();
  await Promise.all([first, ...others]);
  assert.equal(most, 1);
});

test('bridge_status answers when one lane has a damaged owner file and another a folder where the lock goes (that lane is named as unusable, the rest are shown)', async t => {
  const f = await fixture(t), g = await fixture(t), hub = path.join(f.base, 'connections');
  await registerConnection(hub, 'alpha', f.root); await registerConnection(hub, 'beta', g.root);
  await fs.writeFile(path.join(f.root, `controller-${f.sessionId}.json`), '{');
  await fs.mkdir(lockOf(g));
  const status = await (await mcp(hub))('bridge_status');
  assert.equal(status.error, false);
  assert.equal(status.connections.length, 2);
  assert.equal(status.connections[0].name, 'alpha'); assert.equal(status.connections[0].controller.mode, 'open');
  assert.equal(status.connections[1].name, 'beta'); assert.match(status.connections[1].unavailable, /is a folder or a link, not the plain file/);
});

// Children synchronize through stdin/stdout barriers, not timing sleeps. No
// OMP/model process is involved; a child only takes the same filesystem gate.
function worker(f, file, mode) {
  const control = pathToFileURL(path.resolve(import.meta.dirname, '../src/control.mjs')).href;
  const controller = pathToFileURL(path.resolve(import.meta.dirname, '../src/controller.mjs')).href;
  const code = `import {Store,readJson} from ${JSON.stringify(control)};import {acquireController,withWriter} from ${JSON.stringify(controller)};
    const s=new Store(await readJson(process.argv[1]));process.stdin.setEncoding('utf8');
    const next=()=>new Promise(r=>process.stdin.once('data',r));console.log('ready');await next();
    try{if(process.argv[3]==='acquire'){await acquireController(s,process.argv[2]);console.log('acquired');}
    else await withWriter(s,async()=>{console.log('locked');await next();},{env:{}});}
    catch(e){console.log('error:'+e.message);}process.stdin.destroy();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.configFile, file, mode], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let text = '', stderr = ''; const waiters = [];
  child.stdout.on('data', b => { text += b; for (const w of [...waiters]) if (text.includes(w.marker)) { clearTimeout(w.timer); waiters.splice(waiters.indexOf(w), 1); w.resolve(text); } });
  child.stderr.on('data', b => { stderr += b; });
  const exit = new Promise(resolve => child.once('exit', code => resolve({ code, text, stderr })));
  const until = marker => text.includes(marker) ? Promise.resolve(text) : new Promise((resolve, reject) => { const w = { marker, resolve }; w.timer = setTimeout(() => reject(Error('worker barrier timeout waiting for ' + marker + '; child output: ' + JSON.stringify(text) + '; stderr: ' + stderr)), 60000); waiters.push(w); });
  return { child, until, exit };
}
const realCli = args => new Promise(resolve => execFile(process.execPath,
  [path.resolve(import.meta.dirname, '../bin/bridge.mjs'), ...args],
  { windowsHide: true, timeout: 60000, env: process.env },
  (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
async function realMcpWrite(root, name, args) {
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../bin/mcp.mjs')],
    { windowsHide: true, env: { ...process.env, OMP_BRIDGE_STATE: root } });
  let output = ''; child.stdout.on('data', b => { output += b; });
  const timeout = setTimeout(() => child.kill(), 60000);
  const exit = new Promise(resolve => child.once('close', resolve));
  for (const message of [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'same-display-name', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ]) child.stdin.write(JSON.stringify(message) + '\n');
  child.stdin.end();
  try { assert.equal(await exit, 0); } finally { clearTimeout(timeout); }
  const reply = output.trim().split('\n').map(JSON.parse).find(r => r.id === 2);
  assert.equal(reply.result.isError, true);
  return JSON.parse(reply.result.content[0].text).error;
}
test('concurrent processes: one acquisition, whole-write serialization, handoff busy, a fresh crash lock waits and an old one clears', async t => {
  const f = await fixture(t), a = worker(f, f.a, 'acquire'), b = worker(f, f.b, 'acquire');
  t.after(() => { a.child.kill(); b.child.kill(); });
  await Promise.all([a.until('ready'), b.until('ready')]); a.child.stdin.write('go\n'); b.child.stdin.write('go\n');
  const results = await Promise.all([a.exit, b.exit]);
  assert.equal(results.filter(r => r.text.includes('acquired')).length, 1);
  const winner = results[0].text.includes('acquired') ? f.a : f.b, loser = winner === f.a ? f.b : f.a;
  await assert.rejects(acquireController(f.store, loser), /another controller/);
  const value = input(f.store); await writeAs(f.store, () => f.store.enqueue(value));
  const held = worker(f, winner, 'hold'); t.after(() => held.child.kill());
  await held.until('ready'); held.child.stdin.write('go\n'); await held.until('locked');
  await assert.rejects(writeAs(f.store, () => assert.fail()), /controller write busy/);
  await assert.rejects(handoffController(f.store, winner, loser), /controller write busy/);
  const stateBefore = await snapshot(f.root);
  const cliBlocked = await realCli(['queue', f.root, 'must not be admitted']);
  assert.notEqual(cliBlocked.code, 0); assert.match(cliBlocked.stderr, /controller write busy/);
  const handoffBlocked = await realCli(['controller-handoff', f.root, winner, loser]);
  assert.notEqual(handoffBlocked.code, 0); assert.match(handoffBlocked.stderr, /controller write busy/);
  assert.match(await realMcpWrite(f.root, 'bridge_cancel', { id: value.id }), /controller write busy/);
  assert.match(await realMcpWrite(f.root, 'bridge_enqueue', { id: crypto.randomUUID(), prompt: 'must not be admitted' }), /controller write busy/);
  assert.deepEqual(await snapshot(f.root), stateBefore);
  held.child.stdin.write('finish\n'); assert.equal((await held.exit).code, 0);
  await handoffController(f.store, winner, loser);
  const crashed = worker(f, loser, 'hold'); t.after(() => crashed.child.kill());
  await crashed.until('ready'); crashed.child.stdin.write('go\n'); await crashed.until('locked'); crashed.child.kill(); await crashed.exit;
  assert.equal((await controllerStatus(f.store)).writeLock, 'present');
  await assert.rejects(acquireController(f.store, loser), /controller write busy/);
  await assert.rejects(writeAs(f.store, () => assert.fail()), /controller write busy/);
  const old = new Date(Date.now() - 61000), lock = lockOf(f);
  await fs.writeFile(lock, JSON.stringify({ pid: 1, at: old.getTime() }));
  assert.equal(await writeAs(f.store), 'done');
});

test('malformed ownership/credential and lost credential fail closed; credentials never appear in status', async t => {
  const f = await fixture(t); await acquireController(f.store, f.a);
  const secret = (await readJson(f.a)).key;
  assert.ok(!JSON.stringify(await controllerStatus(f.store)).includes(secret));
  const before = await fs.readFile(f.a, 'utf8');
  await assert.rejects(createCredential(f.a), /already exists, so nothing was changed.*keep using it.*controller-handoff/);
  assert.equal(await fs.readFile(f.a, 'utf8'), before, 'the existing credential is not touched');
  await fs.writeFile(f.a, '{');
  await assert.rejects(handoffController(f.store, f.a, f.b), /invalid controller credential/);
  await fs.writeFile(path.join(f.root, `controller-${f.sessionId}.json`), '{}');
  await assert.rejects(acquireController(f.store, f.b), /invalid controller ownership/);
});

test('a missing, an unreadable and an invalid controller credential each say what is wrong', async t => {
  const f = await fixture(t), missing = path.join(f.base, 'nowhere.json');
  await assert.rejects(handoffController(f.store, missing, f.b), /credential file was not found/);
  const real = fs.open;
  fs.open = async (file, ...rest) => { if (file === f.a) throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' }); return real(file, ...rest); };
  try { await assert.rejects(handoffController(f.store, f.a, f.b), /could not be opened right now.*Do not make a new credential/); }
  finally { fs.open = real; }
  await fs.writeFile(f.a, '{');
  await assert.rejects(handoffController(f.store, f.a, f.b), /invalid controller credential/);
  const folder = path.join(f.base, 'a-folder'); await fs.mkdir(folder);
  await assert.rejects(handoffController(f.store, folder, f.b), /is a folder or a link, not a file.*give the path of the credential file itself/);
});

test('a credential path that goes through a link is named as that, in words that also fit short names and mapped drives', async t => {
  const f = await fixture(t), real = path.join(f.base, 'real'), link = path.join(f.base, 'link');
  await fs.mkdir(real); await fs.writeFile(path.join(real, 'c.json'), '{}'); await fs.symlink(real, link, 'junction');
  await assert.rejects(handoffController(f.store, path.join(link, 'c.json'), f.b), /goes through a folder that is a link, or it is written another way than its real path.*short name.*drive letter.*real path of the file/);
});

test('a controller lock that is a folder or a link is explained in plain words by the status check and refused for a write', async t => {
  const f = await fixture(t), lock = lockOf(f);
  await fs.mkdir(lock);
  const plainText = /^A controller file in the session's state folder \(controller-<session id>\.json or controller-<session id>\.lock\) is a folder or a link.*move it away/;
  await assert.rejects(controllerStatus(f.store), error => plainText.test(error.message));
  await assert.rejects(writeAs(f.store, () => assert.fail()), error => plainText.test(error.message));
  assert.match((await cli(['queue', f.root, 'x'])).err, plainText);
});

test('a controller owner record that is a folder is explained in plain words by the status check too', async t => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, `controller-${f.sessionId}.json`));
  await assert.rejects(controllerStatus(f.store), error => /^A controller file in the session's state folder .*is a folder or a link.*move it away/.test(error.message));
});

test('a lost credential file tells the person what really works, with only commands that exist', async t => {
  const f = await fixture(t);
  await assert.rejects(handoffController(f.store, path.join(f.base, 'nowhere.json'), f.b),
    /never had a controller.*controller-create.*controller-acquire.*already has a controller.*no command can replace it.*delete it, then run controller-create and controller-acquire.*write is busy.*delete the lock file.*controller-<session id>\.lock.*no assistant is running/);
});

test('a scanner holding the write lock file for a moment does not fail a write that already succeeded', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t); const real = fs.unlink; let held = 2;
  fs.unlink = async (file, ...rest) => { if (String(file).endsWith('.lock') && held-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' }); return real(file, ...rest); };
  try { assert.equal(await writeAs(f.store), 'done'); } finally { fs.unlink = real; }
  assert.equal(await writeAs(f.store, async () => 'again'), 'again', 'the lock was removed');
});

test('the credential messages say what is missing and the next step, and never show a key', () => {
  for (const text of ['controller credential required', 'invalid controller credential']) {
    const shown = controllerText(text);
    assert.match(shown, /OMP_BRIDGE_CONTROLLER/);
    assert.match(shown, /controller-create/);
    assert.match(shown, /controller-acquire/);
  }
});
