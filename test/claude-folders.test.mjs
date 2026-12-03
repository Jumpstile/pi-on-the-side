import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configureAssistants, SERVER_NAME } from '../src/clients.mjs';

// Where the installer writes the Claude app's one Pi on the Side entry. Fake folders in a disposable place; nothing real is read or changed.
const json = value => JSON.stringify(value, null, 2) + '\n';
const read = file => fs.readFile(file, 'utf8');
const exists = file => fs.lstat(file).then(() => true, () => false);

async function world(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-claude-folders-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const w = { base, home: path.join(base, 'home'), local: path.join(base, 'Local'), roaming: path.join(base, 'Roaming'), root: path.join(base, 'install'), records: new Map() };
  w.node = path.join(base, 'node', 'node.exe');
  w.launcher = path.join(w.root, 'runtime', 'current', 'bridge.mjs');
  w.store = name => path.join(w.local, 'Claude-Data', name);
  w.config = dir => path.join(dir, 'claude_desktop_config.json');
  await fs.mkdir(w.home, { recursive: true });
  w.go = (probe, over = {}) => configureAssistants({ clients: 'claude', installRoot: w.root, nodeExecutable: w.node, mcpLauncher: w.launcher, mcpArguments: ['mcp'],
    connectionsFolder: path.join(w.root, 'connections'), credentialFile: path.join(w.root, 'credentials', 'controller.json'),
    backup: { file: async (name, bytes) => { assert.ok(!w.records.has(name), 'backup name reused: ' + name); w.records.set(name, JSON.parse(bytes.toString('utf8'))); } },
    coordinatorInstructions: { claude: 'Coordinate.\n' }, ...over },
  { home: w.home, env: { LOCALAPPDATA: w.local, APPDATA: w.roaming }, which: async () => null, run: async () => ({ stdout: '' }), now: () => 1, claudeDataDirs: probe });
  w.entry = () => ({ command: w.node, args: [w.launcher, 'mcp'], env: { OMP_BRIDGE_STATE: path.join(w.root, 'connections'), OMP_BRIDGE_CONTROLLER: path.join(w.root, 'credentials', 'controller.json') } });
  return w;
}
const desktopRows = result => result.owned.filter(row => row.kind === 'claude-desktop').map(row => row.file);

test('only the Store data folder exists: the entry goes there and %APPDATA%\\Claude is not created', async t => {
  const w = await world(t), dir = w.store('claude_x');
  await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'config.json'), '{}');
  await fs.writeFile(w.config(dir), json({ preferences: { a: 1 } }));
  const result = await w.go();
  assert.deepEqual(desktopRows(result), [w.config(dir)]);
  assert.deepEqual(JSON.parse(await read(w.config(dir))), { preferences: { a: 1 }, mcpServers: { [SERVER_NAME]: w.entry() } });
  assert.equal(await exists(path.join(w.roaming, 'Claude')), false);
  assert.equal(await exists(w.roaming), false);
});

test('both folders exist: both get the entry and every other key stays as it was', async t => {
  const w = await world(t), store = w.store('claude_x'), roaming = path.join(w.roaming, 'Claude');
  const other = { command: 'keep-me', env: { TOKEN: 'abc' } }, original = { coworkUserFilesPath: 'C:\\x', preferences: { menuBarEnabled: true }, mcpServers: { other } };
  for (const dir of [store, roaming]) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'Local State'), '{}'); await fs.writeFile(w.config(dir), json(original)); }
  const result = await w.go();
  assert.deepEqual(desktopRows(result).sort(), [w.config(store), w.config(roaming)].sort());
  for (const dir of [store, roaming]) {
    const text = await read(w.config(dir)), doc = JSON.parse(text);
    assert.deepEqual(doc.mcpServers[SERVER_NAME], w.entry());
    delete doc.mcpServers[SERVER_NAME];
    assert.equal(json(doc), json(original), 'only the one entry was added');
  }
  assert.equal(w.records.size, 2, 'one backup record per file');
});

test('a running Claude app\'s own data folder is chosen first; one outside the user\'s app-data folders, or a probe that fails, is ignored', async t => {
  const w = await world(t), custom = path.join(w.local, 'Elsewhere', 'data'), store = w.store('claude_x'), outside = path.join(w.base, 'not-app-data');
  await fs.mkdir(custom, { recursive: true }); await fs.mkdir(store, { recursive: true }); await fs.mkdir(outside); await fs.writeFile(path.join(store, 'config.json'), '{}');
  assert.deepEqual(desktopRows(await w.go(async () => [custom, outside])), [w.config(custom), w.config(store)]);
  assert.equal(await exists(w.config(outside)), false);
  const again = await world(t); const s2 = again.store('claude_y'); await fs.mkdir(s2, { recursive: true }); await fs.writeFile(path.join(s2, 'config.json'), '{}');
  assert.deepEqual(desktopRows(await again.go(async () => { throw new Error('process list unreadable'); })), [again.config(s2)]);
});

test('a different connection with the same name is left alone and reported; the other folder is still connected', async t => {
  const w = await world(t), store = w.store('claude_x'), roaming = path.join(w.roaming, 'Claude'), foreign = json({ mcpServers: { [SERVER_NAME]: { command: 'someone-elses', args: [path.join(w.base, 'else.mjs')] } } });
  for (const dir of [store, roaming]) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'config.json'), '{}'); }
  await fs.writeFile(w.config(store), foreign); await fs.writeFile(w.config(roaming), json({}));
  const result = await w.go();
  assert.equal(await read(w.config(store)), foreign);
  assert.deepEqual(JSON.parse(await read(w.config(roaming))).mcpServers[SERVER_NAME], w.entry());
  assert.ok(result.needsYou.some(row => /different connection named omp-session-bridge/.test(row.message)));
});

test('an entry whose program path is gone is rewritten, and undo puts every file back exactly as it was', async t => {
  const w = await world(t), store = w.store('claude_x'), roaming = path.join(w.roaming, 'Claude');
  const stale = { command: path.join(w.base, 'gone', 'node.exe'), args: [w.launcher, 'mcp'], env: { OMP_BRIDGE_STATE: path.join(w.root, 'connections') } };
  const first = json({ preferences: { a: 1 }, mcpServers: { other: { command: 'x' }, [SERVER_NAME]: stale } }), second = json({ theme: 'dark' });
  for (const dir of [store, roaming]) { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'config.json'), '{}'); }
  await fs.writeFile(w.config(store), first); await fs.writeFile(w.config(roaming), second);
  const result = await w.go();
  assert.equal(JSON.parse(await read(w.config(store))).mcpServers[SERVER_NAME].command, w.node);
  assert.deepEqual(w.records.get('claude-desktop-connection.json'), { file: w.config(store), existed: true, previous: stale });
  const undone = await result.undo();
  assert.deepEqual(undone.left, []);
  assert.equal(await read(w.config(store)), first);
  assert.equal(await read(w.config(roaming)), second);
});
