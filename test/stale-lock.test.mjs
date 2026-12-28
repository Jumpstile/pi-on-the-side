import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireLock, isStaleLock, oneAtATime, removeStaleLock, STALE_LOCK_MS } from '../src/control.mjs';

// A guard file left by a crash is reclaimed; one whose owner may still be working never is.
async function folder(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'bridge-lock-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}
const age = (file, ms) => fs.utimes(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
// A program that starts now, so it is younger than any lock aged into the past.
function program(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill());
  return child.pid;
}
const hourAgoUptime = () => Math.max(0, os.uptime() - 3600);

test('a lock whose owner process is gone is taken over and now names this process', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: 4242 }));
  const handle = await acquireLock(file, { alive: () => false });
  await handle.close();
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, process.pid);
});

test('two runs that both found a lock left over: only one of them gets it', { skip: process.platform !== 'win32' }, async t => {
  const file = path.join(await folder(t), 'setup.lock'), unlink = fs.unlink, held = [], options = { alive: pid => pid !== 4242 };
  await fs.writeFile(file, JSON.stringify({ pid: 4242 }));
  const take = () => acquireLock(file, options).then(handle => { held.push(handle); }, error => assert.equal(error.code, 'EEXIST'));
  let other;
  fs.unlink = async target => {
    // The first run has judged the lock and is about to remove it: now the second one comes.
    if (target === file && !other) { other = take(); await Promise.race([other, new Promise(resolve => setTimeout(resolve, 1000))]); }
    return unlink.call(fs, target);
  };
  t.after(() => { fs.unlink = unlink; });
  await take();
  await other;
  for (const handle of held) await handle.close();
  assert.equal(held.length, 1);
});

test('a run that waited while another removed the left-over lock still gets it', { skip: process.platform !== 'win32' }, async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: 4242 }));
  let asked = 0, holding, release;
  const held = new Promise(resolve => { holding = resolve; }), gate = new Promise(resolve => { release = resolve; });
  // The other run has the turn and is about to remove the lock. It takes none of its own.
  const other = removeStaleLock(file, async () => { if (++asked === 2) { holding(); await gate; } return true; });
  await held;
  const mine = acquireLock(file, { alive: pid => pid !== 4242 });
  mine.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 300));
  release(); await other;
  await (await mine).close();
});

test('a turn held under a name made from the lock\'s path alone, which any account can work out, does not stop the takeover', { skip: process.platform !== 'win32' }, async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: 4242 }));
  let holding, release;
  const held = new Promise(resolve => { holding = resolve; });
  const stranger = oneAtATime(file, () => new Promise(resolve => { release = resolve; holding(); }));
  await held;
  t.after(() => release());
  await (await acquireLock(file, { alive: pid => pid !== 4242 })).close();
  release(); await stranger;
});

test('a run killed while it has the turn to remove a left-over lock leaves nothing that stops the next one', { skip: process.platform !== 'win32' }, async t => {
  const dir = await folder(t), file = path.join(dir, 'setup.lock'), options = { alive: pid => pid !== 4242 };
  await fs.writeFile(file, JSON.stringify({ pid: 4242 }));
  // This run takes the turn, starts a program of its own that outlives it, and never gives the turn back.
  const code = `import { spawn } from 'node:child_process';
    import { removeStaleLock } from ${JSON.stringify(new URL('../src/control.mjs', import.meta.url).href)};
    let asked = 0;
    await removeStaleLock(${JSON.stringify(file)}, () => ++asked === 1 || new Promise(() => {
      process.stdout.write(String(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true }).pid));
    }));`;
  const holder = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill());
  const own = Number(String((await once(holder.stdout, 'data', { signal: AbortSignal.timeout(30000) }))[0]));
  t.after(() => { try { process.kill(own); } catch { /* already gone */ } });
  await assert.rejects(acquireLock(file, options), { code: 'EEXIST' }, 'while that run lives, another gives up after a few seconds');
  holder.kill(); await once(holder, 'exit');
  await (await acquireLock(file, options)).close();
  assert.equal(process.kill(own, 0), true, 'the program it started is still running');
  assert.deepEqual(await fs.readdir(dir), ['setup.lock']);
});

test('a lock whose owner is alive is never taken, however it looks', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: process.pid }));
  await assert.rejects(acquireLock(file), { code: 'EEXIST' });
  assert.equal(await isStaleLock(file), false);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).pid, process.pid);
});

test('a lock with no owner recorded is taken only when it is older than any real run', async t => {
  const file = path.join(await folder(t), 'trace-write.lock');
  await fs.writeFile(file, '');
  assert.equal(await isStaleLock(file), false, 'a fresh empty lock may belong to a run that is starting');
  // Written after the PC started but long enough ago: stale. (Older than the PC's uptime is stale anyway.)
  await age(file, STALE_LOCK_MS + 60000);
  assert.equal(await isStaleLock(file), true);
  await acquireLock(file).then(handle => handle.close());
});

test('a lock whose recorded process is alive is taken only when it was written before this PC started (the process id was reused)', async t => {
  const file = path.join(await folder(t), 'connections.lock');
  await fs.writeFile(file, JSON.stringify({ pid: process.pid }));
  await age(file, 60000);
  assert.equal(await isStaleLock(file), false, 'written after the PC started: its owner may still be working');
  await age(file, Math.max(os.uptime() * 1000, STALE_LOCK_MS) + 60000);
  assert.equal(await isStaleLock(file), true, 'written before the PC started and long ago: the live process is a different program');
  await acquireLock(file).then(handle => handle.close());
});

test('a live run keeps its lock when the clock is set forward after the PC started', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await (await acquireLock(file)).close();
  const threeYears = 3 * 365 * 24 * 3600 * 1000, forward = { now: () => Date.now() + threeYears };
  assert.equal(await isStaleLock(file, forward), false);
  await assert.rejects(acquireLock(file, forward), { code: 'EEXIST' });
});

test('a lock written before the PC last restarted is taken even though its process number is alive again', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: process.pid, up: os.uptime() + 3600 }));
  assert.equal(await isStaleLock(file), true);
  await acquireLock(file).then(handle => handle.close());
});

test('a lock whose number another program got after the lock was written is taken over, though that program is running', { skip: process.platform !== 'win32' }, async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: program(t), up: hourAgoUptime() }));
  await age(file, 3600000);
  assert.equal(await isStaleLock(file), true);
  await acquireLock(file).then(handle => handle.close());
});

test('an old lock of a program that already ran when it was written is kept', { skip: process.platform !== 'win32' }, async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: program(t), up: os.uptime() }));
  assert.equal(await isStaleLock(file, { now: () => Date.now() + 2 * 3600000 }), false);
});

test('when Windows cannot say when the program started, its live number still keeps the lock', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: process.pid, up: hourAgoUptime() }));
  await age(file, 3600000);
  assert.equal(await isStaleLock(file, { started: async () => null }), false);
});

test('a lock that cannot be read just now is never judged left over, however old', async t => {
  const file = path.join(await folder(t), 'setup.lock'), readFile = fs.readFile;
  await fs.writeFile(file, JSON.stringify({ pid: process.pid }));
  await age(file, os.uptime() * 1000 + STALE_LOCK_MS + 60000);
  fs.readFile = async (target, ...rest) => { if (target === file) throw Object.assign(new Error('held'), { code: 'EBUSY' }); return readFile.call(fs, target, ...rest); };
  t.after(() => { fs.readFile = readFile; });
  assert.equal(await isStaleLock(file), false);
});

test('a lock that another run took over while Windows was being asked is left to that run', async t => {
  const file = path.join(await folder(t), 'setup.lock');
  await fs.writeFile(file, JSON.stringify({ pid: process.pid, up: hourAgoUptime() }));
  await age(file, 3600000);
  const theirs = JSON.stringify({ pid: process.pid, up: os.uptime() });
  const started = async () => { await fs.unlink(file); await fs.writeFile(file, theirs); return Date.now(); };
  await assert.rejects(acquireLock(file, { started }), { code: 'EEXIST' });
  assert.equal(await fs.readFile(file, 'utf8'), theirs);
});

test('a lane lock is kept while the lane\'s own bridge reports from that number, whatever the lock\'s time says', async t => {
  const root = await folder(t), file = path.join(root, 'supervisor-00000000-0000-4000-8000-000000000001.lock');
  const snapshot = pid => fs.writeFile(path.join(root, 'control', 'dispatch-diagnostic.json'), JSON.stringify({ version: 1, pid, observedAt: Date.now() }));
  await fs.mkdir(path.join(root, 'control'));
  await fs.writeFile(file, JSON.stringify({ pid: process.pid, up: hourAgoUptime() }));
  await age(file, 3600000);
  const options = { started: async () => Date.now() };
  await snapshot(process.pid + 1);
  assert.equal(await isStaleLock(file, options), true, 'another number\'s report proves nothing');
  await snapshot(process.pid);
  assert.equal(await isStaleLock(file, options), false);
});

test('a lock with no owner that was written before this PC last started is stale', async t => {
  const file = path.join(await folder(t), 'trace-write.lock');
  await fs.writeFile(file, '');
  await age(file, os.uptime() * 1000 + 60000);
  assert.equal(await isStaleLock(file), true);
});

test('a folder or an oversized file is never treated as a stale lock', async t => {
  const dir = await folder(t), asDirectory = path.join(dir, 'watchdog.lock'), big = path.join(dir, 'big.lock');
  await fs.mkdir(asDirectory); await fs.writeFile(big, 'x'.repeat(5000));
  await age(asDirectory, 1e10); await age(big, 1e10);
  assert.equal(await isStaleLock(asDirectory), false);
  assert.equal(await isStaleLock(big), false);
});
