import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { main } from '../src/cli.mjs';
import { SAVE } from '../src/credit-setup.mjs';

// `pots credit ...` with fakes for the Windows PowerShell helper, the secret prompt, OMP and the questions: no real key, store, request or OMP.
async function rig(t, over = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'credit-setup-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const w = { base, out: [], err: [], answers: [], key: 'NOKEY', check: 'HTTP 200', usage: 0, profile: 1, saved: 0, requests: [], file: path.join(base, 'lane-starter', 'credit.json'), log: path.join(base, 'credit-log.txt') };
  const models = { models: [{ provider: 'anthropic', kind: 'chat', id: 'big', selector: 'anthropic/big', cost: { input: 15 } }, { provider: 'anthropic', kind: 'chat', id: 'small', selector: 'anthropic/small', cost: { input: 1 } },
    { provider: 'other', kind: 'chat', id: 'cheaper', selector: 'other/cheaper', cost: { input: 0.1 } }] };
  w.run = async (args, extra = {}) => {
    w.out.length = w.err.length = 0;
    const code = await main(['credit', ...args], { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, managed: path.join(base, 'runtime', 'current'), stdout: x => w.out.push(x), stderr: x => w.err.push(x),
      interactive: () => true, locate: async () => 'omp.exe', now: () => Date.UTC(2026, 11, 20, 15, 42), permissions: undefined,
      ompRun: async () => ({ code: 0, stdout: JSON.stringify(models), stderr: '' }),
      creditAsk: async () => w.answers.shift() ?? '',
      creditOmp: async (exe, a) => a[0] === 'usage' ? w.usage : w.profile,
      creditSecret: async () => { w.saved++; w.key = 'KEY'; return 0; },
      creditPs: async (step, script, options) => { if (script.includes('RetrievePassword')) { w.script = script; w.requests.push(options.env.POTS_CREDIT_MODEL); return w.check; } return w.key; }, ...over, ...extra });
    return { code, out: w.out.join('\n'), err: w.err.join('\n') };
  };
  w.setting = async () => JSON.parse(await fs.readFile(w.file, 'utf8')).creditFirst;
  w.has = file => fs.stat(file).then(() => true, () => false);
  return w;
}

test('setup: a working key with credit is saved, tested with the cheapest Anthropic model, and credit-first is turned on', async t => {
  const w = await rig(t); w.answers.push('y', '', '');
  const r = await w.run(['setup']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(w.requests, ['small']);
  // What Windows PowerShell 5.1 is given: it rejects a Content-Type header inside -Headers, and Add fails when an entry already exists.
  assert.match(w.script, /-ContentType 'application\/json'/); assert.doesNotMatch(w.script, /content-type/i);
  assert.ok(SAVE.indexOf('$v.Remove(') > 0 && SAVE.indexOf('$v.Remove(') < SAVE.indexOf('$v.Add('));
  assert.match(r.out, /The key is saved in the Windows credential store/); assert.match(r.out, /Profile api is ready/); assert.match(r.out, /Credit-first is ON/);
  assert.equal(await w.setting(), true); assert.equal(JSON.parse(await fs.readFile(w.file, 'utf8')).version, 1);
});

test('setup run twice: the second run keeps the key, asks for nothing new and writes nothing', async t => {
  const w = await rig(t); w.answers.push('y', '', '');
  await w.run(['setup']); const before = await fs.readFile(w.file), saved = w.saved;
  w.answers.push('y', '', '');
  const r = await w.run(['setup']);
  assert.equal(r.code, 0, r.err); assert.equal(w.saved, saved); assert.match(r.out, /Keeping the saved key/); assert.match(r.out, /already ON/);
  assert.deepEqual(await fs.readFile(w.file), before);
});

test('setup: answering n to the credit question changes nothing, and on a second run offers to turn credit-first off', async t => {
  const w = await rig(t); w.answers.push('n');
  const r = await w.run(['setup']);
  assert.equal(r.code, 0); assert.match(r.out, /Nothing was changed/); assert.equal(w.saved, 0); assert.equal(await w.has(w.file), false); assert.equal(await w.has(path.dirname(w.file)), false);
  w.answers.push('y', '', ''); await w.run(['setup']); assert.equal(await w.setting(), true);
  w.answers.push('not sure', 'y');
  const off = await w.run(['setup']);
  assert.match(off.out, /Credit-first is now OFF/); assert.equal(await w.setting(), false); assert.equal(w.key, 'KEY', 'the key is not touched');
});

test('a failed test request leaves credit-first off and says why', async t => {
  for (const [check, words] of [['HTTP 401\n{"error":"invalid x-api-key"}', /did not accept the key/], ['NOREACH', /could not reach Anthropic/], ['NOKEY', /could not read the key back/], ['NOVAULT', /could not open the Windows credential store/]]) {
    const w = await rig(t, {}); w.check = check; w.answers.push('y', '', '', '');
    const r = await w.run(['setup']);
    assert.equal(r.code, 1); assert.match(r.err, words); assert.equal(await w.has(w.file), false, check);
  }
  const w = await rig(t); w.check = 'HTTP 400\n{"error":{"message":"Your credit balance is too low"}}'; w.answers.push('y', '', '', '', '');
  const r = await w.run(['setup']);
  assert.equal(r.code, 0); assert.match(r.out, /no credit available right now/); assert.match(r.out, /Credit-first stays OFF/); assert.equal(await w.has(w.file), false);
});

test('an unexpected answer is logged without any key-shaped text, and never printed', async t => {
  const w = await rig(t); w.check = 'HTTP 500\n{"error":"bad key sk-ant-api03-SECRET123 x-api-key: abc123"}'; w.answers.push('y', '', '', '');
  const r = await w.run(['setup']);
  const log = await fs.readFile(w.log, 'utf8');
  assert.equal(r.code, 1); assert.match(r.err, /unexpected status \(500\)/); assert.match(log, /^2026-12-20 \d\d:\d\d setup \| credit check error \(HTTP 500/);
  for (const text of [r.out, r.err, log]) assert.doesNotMatch(text, /SECRET123|abc123/);
  assert.equal(await w.has(w.file), false);
});

test('a store that cannot be opened is not reported as no key saved', async t => {
  const w = await rig(t); w.key = 'NOVAULT'; w.answers.push('y');
  const r = await w.run(['setup']);
  assert.equal(r.code, 1); assert.match(r.err, /could not open the Windows credential store/); assert.doesNotMatch(r.err, /no key/i); assert.equal(w.saved, 0);
  assert.match((await w.run(['status'])).out, /credential store cannot be opened/);
  w.key = 'NOKEY'; assert.match((await w.run(['status'])).out, /Key: +not saved/);
});

test('no saved OMP login, or a login in the api profile: credit-first is not turned on', async t => {
  const w = await rig(t); w.usage = 1; w.answers.push('y');
  const none = await w.run(['setup']); assert.equal(none.code, 1); assert.match(none.err, /no saved login on this PC/); assert.equal(w.saved, 0);
  w.usage = 0; w.profile = 0; w.key = 'KEY'; w.answers.push('y', '', '', '');
  const login = await w.run(['setup']); assert.equal(login.code, 1); assert.match(login.err, /api already holds a login/); assert.equal(await w.has(w.file), false);
  const on = await w.run(['on']); assert.equal(on.code, 1); assert.match(on.err, /profile api holds a saved login/); assert.equal(await w.has(w.file), false);
});

test('on needs a saved key; on and off change only the setting and keep other entries of an old file', async t => {
  const w = await rig(t);
  assert.match((await w.run(['on'])).err, /no API key is saved/); assert.equal(await w.has(w.file), false);
  w.key = 'KEY'; await fs.mkdir(path.dirname(w.file)); await fs.writeFile(w.file, '{"version":1,"creditFirst":false,"note":"mine"}\n');
  assert.equal((await w.run(['on'])).code, 0); assert.deepEqual(JSON.parse(await fs.readFile(w.file, 'utf8')), { version: 1, creditFirst: true, note: 'mine' });
  assert.match((await w.run(['on'])).out, /already ON/);
  assert.match((await w.run(['off'])).out, /now OFF/); assert.equal(await w.setting(), false); assert.equal(w.saved, 0);
});

test('an unreadable setting file is reported and never overwritten', async t => {
  const w = await rig(t); w.key = 'KEY'; await fs.mkdir(path.dirname(w.file)); await fs.writeFile(w.file, '{ not json');
  for (const command of ['on', 'off', 'setup']) { w.answers.push('y'); const r = await w.run([command]); assert.equal(r.code, 1, command); assert.match(r.err, /could not be read, so nothing was changed/); }
  assert.equal(await fs.readFile(w.file, 'utf8'), '{ not json'); assert.match((await w.run(['status'])).out, /Credit-first: unknown/);
});

test('status makes no key request and says what it knows', async t => {
  const w = await rig(t); w.key = 'KEY'; await fs.writeFile(w.log, '2026-12-20 10:42 docs-fix | credit available\n');
  const r = await w.run(['status']);
  assert.equal(r.code, 0); assert.match(r.out, /Credit-first: off/); assert.match(r.out, /saved in the Windows credential store \(never shown\)/); assert.match(r.out, /api, no saved login/); assert.match(r.out, /docs-fix \| credit available/);
  assert.deepEqual(w.requests, []); assert.equal(await w.has(path.dirname(w.file)), false);
});

test('not Windows, or no terminal: nothing is read, written or asked', async t => {
  const w = await rig(t, { creditPs: async () => assert.fail('no helper may run') });
  for (const command of ['setup', 'status', 'on', 'off']) { const r = await w.run([command], { platform: 'linux' }); assert.equal(r.code, 1); assert.match(r.err, /not available on this system/); }
  const r = await w.run(['setup'], { interactive: () => false, creditPs: async () => 'KEY' });
  assert.equal(r.code, 1); assert.match(r.err, /normal PowerShell window where you can type/); assert.equal(await w.has(path.dirname(w.file)), false);
  assert.equal((await w.run(['bogus'])).code, 2);
});

test('started from PowerShell 7, the key helper still runs as the Windows folder\'s own powershell.exe with the 5.1 module path', async t => {
  const calls = [], pwsh7 = 'C:\\Program Files\\PowerShell\\7\\Modules';
  const w = await rig(t, {}); w.key = undefined;
  const exec = (exe, args, options, done) => { calls.push({ exe, args, env: options.env }); done(null, 'KEY\n', ''); };
  const r = await w.run(['status'], { creditPs: undefined, creditExec: exec, env: { SystemRoot: 'C:\\Windows', PSModulePath: pwsh7 } });
  assert.equal(r.code, 0, r.err); assert.match(r.out, /saved in the Windows credential store/);
  assert.ok(calls.length >= 1);
  for (const call of calls) {
    assert.equal(call.exe.replaceAll('\\', '/'), 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
    assert.equal(call.env.PSModulePath.replaceAll('\\', '/'), 'C:/Windows/System32/WindowsPowerShell/v1.0/Modules');
    assert.ok(!call.args.some(arg => /sk-ant|\bpwsh\b/.test(arg)));
  }
});
