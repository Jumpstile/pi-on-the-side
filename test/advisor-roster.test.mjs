import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseRoster, checkAdvisor, previewText, applyFix, advisorRows } from '../src/advisor-roster.mjs';
import { main } from '../src/cli.mjs';

// Temp folders and fake runners only: no real OMP, no real agent folder.
const SAMPLE = `
advisors:
  - name: Cheap advisor
    enabled: false
    model: test/advisor-c
    reviewMode: turn
    tools: [read, grep, glob]
    instructions: |
      Short second opinion.
      model: this line is inside the text and must be ignored
  - name: Main advisor
    enabled: true
    model: test/advisor-a
    reviewInterval: 1
    instructions: |
      Second opinion.
`;
const LF = SAMPLE, CRLF = SAMPLE.replaceAll('\n', '\r\n');

async function setup(t, text, name = 'WATCHDOG.yml', { role = 'test/advisor-b', roleFails = false } = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pots-roster-')));
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const agent = path.join(base, 'agent'); await fs.mkdir(agent);
  if (text !== null) await fs.writeFile(path.join(agent, name), text);
  const opened = [];
  const real = fs, wrapped = { ...real };
  for (const method of ['readFile', 'writeFile', 'rename', 'rm', 'chmod']) wrapped[method] = (file, ...rest) => { opened.push(String(file)); return real[method](file, ...rest); };
  const run = async (exe, args) => args[0] === 'config' && args[1] === 'path' ? { code: 0, stdout: agent + '\n', stderr: '' }
    : args[1] === 'get' && !roleFails ? { code: 0, stdout: JSON.stringify({ key: 'modelRoles', value: { advisor: role, default: 'test/writer' } }), stderr: '' } : { code: 1, stdout: '', stderr: '' };
  const deps = { env: {}, home: base, run, executable: 'omp-fake', fs: wrapped, now: () => Date.UTC(2026, 11, 9, 15, 30, 5) };
  const out = [], err = [];
  const pots = async (args, extra = {}) => { out.length = err.length = 0; const code = await main(args, { env: { PI_CODING_AGENT_DIR: agent }, home: base, locate: async () => 'omp-fake', ompRun: run, stdout: text => out.push(text), stderr: text => err.push(text), nodeVersion: process.versions.node, ...extra }); return { code, out: out.join('\n'), err: err.join('\n') }; };
  return { base, agent, file: path.join(agent, name), deps, opened, pots };
}
const listing = async dir => (await fs.readdir(dir)).sort();

test('the parser reads the sample with either line ending and ignores model: inside a text block', () => {
  for (const [text, eol] of [[LF, '\n'], [CRLF, '\r\n']]) {
    const parsed = parseRoster(text);
    assert.equal(parsed.ok, true); assert.equal(parsed.eol, eol); assert.equal(parsed.entries.length, 2);
    const [cheap, main] = parsed.entries;
    assert.deepEqual([cheap.name, cheap.enabled, cheap.model], ['Cheap advisor', false, 'test/advisor-c']);
    assert.deepEqual([main.name, main.enabled, main.model, main.modelLine], ['Main advisor', true, 'test/advisor-a', 12]);
  }
});

test('the parser refuses what it does not understand, with the reason and the line', async t => {
  const refused = {
    'flow style': ['advisors:\n  - {name: a, model: b}\n', 'layout', 2],
    'tab in indent': ['advisors:\n\t- name: a\n', 'layout', 2],
    'anchor': ['advisors:\n  - name: a\n    model: &x test/a\n', 'layout', 3],
    'enabled yes': ['advisors:\n  - name: a\n    enabled: yes\n', 'enabled', 3],
    'mixed endings': ['advisors:\r\n  - name: a\n', 'eol', 1],
    'extra top-level key': ['advisors:\n  - name: a\nother: 1\n', 'layout', 3],
    'second document marker': ['---\nadvisors:\n  - name: a\n---\n', 'layout', 4],
    'no name': ['advisors:\n  - enabled: true\n', 'noname', 2],
    'text after the model on the next line': ['advisors:\n  - name: a\n    model: x\n      y\n', 'layout', 4],
  };
  for (const [what, [text, reason, line]] of Object.entries(refused)) {
    const parsed = parseRoster(text);
    assert.deepEqual([what, parsed.ok, parsed.reason, parsed.line], [what, false, reason, line]);
  }
  const first = await setup(t, 'advisors:\n  - model: test/a\n    name: x\n'), r = await checkAdvisor(first.deps);
  assert.deepEqual([r.state, r.reason, r.fixable, r.line], ['pin', 'firstline', false, 2]);
  const two = await setup(t, 'advisors:\n  - name: a\n    model: test/a\n  - name: b\n    model: test/b\n'), m = await checkAdvisor(two.deps);
  assert.deepEqual([m.state, m.reason, m.fixable, m.pinnedCount], ['pin', 'many', false, 2]);
});

test('the preview writes nothing', async t => {
  const w = await setup(t, CRLF), before = await fs.readFile(w.file), folder = await listing(w.agent);
  const shown = await w.pots(['doctor', '--fix-advisor']);
  assert.equal(shown.code, 0, shown.err);
  assert.match(shown.out, /This line would be removed \(line 13\):\n {8}model: test\/advisor-a\n/);
  assert.match(shown.out, /Next: to make this change, run pots doctor --fix-advisor --yes$/);
  assert.deepEqual(await listing(w.agent), folder); assert.ok((await fs.readFile(w.file)).equals(before));
});

test('--yes removes exactly one line, keeps the line endings, saves one backup and opens nothing else', async t => {
  const w = await setup(t, CRLF); await fs.writeFile(path.join(w.agent, 'config.yml'), 'decoy\n');
  const original = await fs.readFile(w.file), found = await checkAdvisor(w.deps), done = await applyFix(w.deps, found);
  assert.equal(done.code, 0, done.text);
  const lines = CRLF.split('\r\n'); lines.splice(12, 1);
  assert.equal((await fs.readFile(w.file)).toString(), lines.join('\r\n'));
  const names = await listing(w.agent), backups = names.filter(name => name.startsWith('WATCHDOG.yml.pots-backup-'));
  assert.deepEqual(backups, ['WATCHDOG.yml.pots-backup-20261209T153005Z']);
  assert.ok((await fs.readFile(path.join(w.agent, backups[0]))).equals(original));
  assert.ok(!names.some(name => name.endsWith('.tmp')));
  assert.ok(w.opened.every(file => file.startsWith(w.file) || file.startsWith(path.join(w.agent, 'WATCHDOG.yml.pots-backup-'))), w.opened.join('\n'));
  assert.ok(!w.opened.some(file => /config\.yml/.test(file)));
  const again = await w.pots(['doctor', '--fix-advisor', '--yes']);
  assert.equal(again.code, 0); assert.match(again.out, /^Nothing to change: /);
  assert.equal((await listing(w.agent)).filter(name => name.includes('pots-backup')).length, 1);
});

test('--yes also works through the pots command and removes the last line of a file with no final newline', async t => {
  const w = await setup(t, 'advisors:\n  - name: a\n    model: test/a');
  const done = await w.pots(['doctor', '--yes', '--fix-advisor']);
  assert.equal(done.code, 0, done.out + done.err); assert.match(done.out, /^Done: removed the model line of the advisor "a" from /);
  assert.equal(await fs.readFile(w.file, 'utf8'), 'advisors:\n  - name: a');
});

test('unsafe files are refused and left exactly as they were', async t => {
  const cases = {
    'too big': async w => fs.writeFile(w.file, LF + '#'.repeat(70000)),
    'both names': async w => fs.writeFile(path.join(w.agent, 'WATCHDOG.yaml'), LF),
    'read-only': async w => fs.chmod(w.file, 0o444),
  };
  for (const [what, prepare] of Object.entries(cases)) {
    const w = await setup(t, LF);
    await prepare(w);
    const folder = await listing(w.agent), bytes = await fs.readFile(w.file).catch(() => null);
    const shown = await w.pots(['doctor', '--fix-advisor', '--yes']);
    assert.equal(shown.code, 1, what); assert.match(shown.out, /^Nothing was changed: /, what);
    assert.deepEqual(await listing(w.agent), folder, what);
    assert.ok((await fs.readFile(w.file).catch(() => null))?.equals(bytes), what);
    await fs.chmod(w.file, 0o666).catch(() => {});
  }
});

// A link to a folder: a junction on Windows (it needs no special right), a folder symlink elsewhere.
// When the system refuses to make a link the test says so with t.skip, so a skipped case is never mistaken for a passed one.
const linkTo = (target, link) => fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
const NO_LINK = ['EPERM', 'EACCES', 'ENOTSUP', 'UNKNOWN'];

test('a roster file that is a link is refused and left as it was', async t => {
  const w = await setup(t, LF), real = path.join(w.base, 'real.yml');
  await fs.rm(w.file); await fs.writeFile(real, LF);
  try { await fs.symlink(real, w.file); }
  catch (error) { if (NO_LINK.includes(error?.code)) return t.skip(`this system does not let a test make a file link (${error.code}), so a roster that is a link was not tried`); throw error; }
  const folder = await listing(w.agent), shown = await w.pots(['doctor', '--fix-advisor', '--yes']);
  assert.equal(shown.code, 1); assert.match(shown.out, /^Nothing was changed: the file is a link/);
  assert.deepEqual(await listing(w.agent), folder); assert.equal(await fs.readFile(real, 'utf8'), LF);
});

test('an agent folder reached through a link is refused and nothing is changed, whether the folder itself or a folder above it is the link', async t => {
  const w = await setup(t, LF), outer = path.join(w.base, 'outer'), inner = path.join(outer, 'agent');
  await fs.mkdir(inner, { recursive: true }); await fs.writeFile(path.join(inner, 'WATCHDOG.yml'), LF);
  const itself = path.join(w.base, 'agent-link'), above = path.join(w.base, 'outer-link');
  try { await linkTo(w.agent, itself); await linkTo(outer, above); }
  catch (error) { if (NO_LINK.includes(error?.code)) return t.skip(`this system does not let a test make a folder link (${error.code}), so linked folders were not tried`); throw error; }
  for (const [what, shownPath, realFolder] of [['the agent folder is a link', itself, w.agent], ['a folder above the agent folder is a link', path.join(above, 'agent'), inner]]) {
    const roster = path.join(realFolder, 'WATCHDOG.yml'), folder = await listing(realFolder), bytes = await fs.readFile(roster);
    const run = async (exe, args) => args[1] === 'path' ? { code: 0, stdout: shownPath + '\n', stderr: '' } : w.deps.run(exe, args);
    assert.match(advisorRows(await checkAdvisor({ ...w.deps, run }))[0].text, /could not be checked: the folder .* is a link/, what);
    assert.equal((await w.pots(['doctor', '--fix-advisor'], { ompRun: run })).code, 1, what);
    const done = await w.pots(['doctor', '--fix-advisor', '--yes'], { ompRun: run });
    assert.equal(done.code, 1, what); assert.match(done.out, /^Nothing was changed: the folder .* is a link/, what);
    assert.deepEqual(await listing(realFolder), folder, what); assert.ok((await fs.readFile(roster)).equals(bytes), what);
  }
});

test('when OMP does not answer omp config path with one folder path, nothing is read or changed and no other folder is tried', async t => {
  const w = await setup(t, LF), bytes = await fs.readFile(w.file), folder = await listing(w.agent), notConfig = path.join(w.base, 'not-config.yml'), agentNoDrive = w.agent.slice(2);
  await fs.writeFile(notConfig, 'x');
  const answers = {
    'a label before the path': { code: 0, stdout: `Config path: ${w.agent}\n` },
    'two lines': { code: 0, stdout: `${w.agent}\n${w.agent}\n` },
    'a relative path': { code: 0, stdout: 'agent\n' },
    'a folder that is not there': { code: 0, stdout: path.join(w.base, 'nope') + '\n' },
    'a file that is not a config file': { code: 0, stdout: w.file + '\n' },
    'a file that only ends in config.yml': { code: 0, stdout: notConfig + '\n' },
    'a path with no drive letter': { code: 0, stdout: agentNoDrive + '\n' },
    'nothing': { code: 0, stdout: '' },
    'an error': { code: 1, stdout: w.agent + '\n' },
  };
  // PI_CODING_AGENT_DIR names the real folder in every run: a fallback to it would have edited the file.
  for (const [what, answer] of Object.entries(answers)) {
    const run = async (exe, args) => args[1] === 'path' ? { ...answer, stderr: '' } : w.deps.run(exe, args);
    const shown = await w.pots(['doctor', '--fix-advisor', '--yes'], { ompRun: run });
    assert.equal(shown.code, 1, what); assert.match(shown.out, /^Nothing was changed: OMP did not give one folder path for its agent folder/, what);
    assert.deepEqual(await listing(w.agent), folder, what); assert.ok((await fs.readFile(w.file)).equals(bytes), what);
  }
  const threw = await w.pots(['doctor', '--fix-advisor', '--yes'], { ompRun: async () => { throw new Error('omp is not there'); } });
  assert.equal(threw.code, 1); assert.match(threw.out, /^Nothing was changed: OMP did not give one folder path/);
  assert.deepEqual(await listing(w.agent), folder); assert.ok((await fs.readFile(w.file)).equals(bytes));
  const row = advisorRows(await checkAdvisor({ ...w.deps, run: async () => ({ code: 0, stdout: 'x\ny\n', stderr: '' }) }));
  assert.match(row[0].text, /could not be checked: OMP did not give one folder path for its agent folder/);
});

test('when OMP cannot be found the check says its folder is a guess and --yes refuses to change it', async t => {
  const w = await setup(t, LF), bytes = await fs.readFile(w.file), folder = await listing(w.agent), noOmp = { ...w.deps, executable: null, run: undefined, env: { PI_CODING_AGENT_DIR: w.agent } };
  const found = await checkAdvisor(noOmp);
  assert.match(advisorRows(found)[0].text, /only a guess/); assert.match(previewText(found), /only a guess/);
  const refused = await w.pots(['doctor', '--fix-advisor', '--yes'], { locate: async () => null });
  assert.equal(refused.code, 1); assert.match(refused.out, /^Nothing was changed: OMP was not found/);
  assert.deepEqual(await listing(w.agent), folder); assert.ok((await fs.readFile(w.file)).equals(bytes));
});

test('without OMP, no roster and no pin also say the folder is a guess, and --yes refuses before anything else', async t => {
  for (const text of [null, 'advisors:\n  - name: A\n    enabled: true\n']) {
    const w = await setup(t, text), noOmp = { ...w.deps, executable: null, run: undefined, env: { PI_CODING_AGENT_DIR: w.agent } }, found = await checkAdvisor(noOmp);
    assert.match(advisorRows(found)[0].text, /only a guess/, String(text)); assert.match(previewText(found), /only a guess/, String(text));
    const refused = await applyFix(noOmp, found);
    assert.equal(refused.code, 1); assert.match(refused.text, /^Nothing was changed: OMP was not found/);
  }
});

test('a leftover temp file after a late change is named in the message', async t => {
  const w = await setup(t, LF), edited = LF + '# someone else was here\n';
  const racing = { ...w.deps.fs, writeFile: async (file, ...rest) => { await w.deps.fs.writeFile(file, ...rest); if (String(file).endsWith('.tmp')) await fs.writeFile(w.file, edited); },
    rm: async (file, ...rest) => { if (String(file).endsWith('.tmp')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return w.deps.fs.rm(file, ...rest); } };
  const done = await applyFix({ ...w.deps, fs: racing }, await checkAdvisor(w.deps)), temp = (await listing(w.agent)).find(name => name.endsWith('.tmp'));
  assert.equal(done.code, 1); assert.ok(temp, 'the temp file could not be removed');
  assert.match(done.text, /A leftover temp file stays and could not be removed: /); assert.ok(done.text.includes(temp), 'the message names it');
});

test('a change made to the file by someone else while the fix is being prepared is not overwritten', async t => {
  const w = await setup(t, LF), edited = LF + '# someone else was here\n', original = await fs.readFile(w.file);
  // The other editor saves right after the temporary copy is written and before it would replace the roster.
  const racing = { ...w.deps.fs, writeFile: async (file, ...rest) => { await w.deps.fs.writeFile(file, ...rest); if (String(file).endsWith('.tmp')) await fs.writeFile(w.file, edited); } };
  const done = await applyFix({ ...w.deps, fs: racing }, await checkAdvisor(w.deps));
  assert.equal(done.code, 1); assert.match(done.text, /^Nothing was changed: the file was changed by something else while the fix was being made/);
  assert.equal(await fs.readFile(w.file, 'utf8'), edited, 'the other edit is still there');
  const names = await listing(w.agent), backups = names.filter(name => name.includes('pots-backup'));
  assert.ok(!names.some(name => name.endsWith('.tmp')), 'the temporary copy is gone');
  assert.equal(backups.length, 1); assert.ok((await fs.readFile(path.join(w.agent, backups[0]))).equals(original), 'the saved copy is left as it was');
  assert.ok(done.text.includes(backups[0]), 'the message says where the saved copy is');
});

test('when OMP\'s advisor setting cannot be read the row, preview and Done say so, and --yes still works', async t => {
  const w = await setup(t, LF, 'WATCHDOG.yml', { roleFails: true });
  assert.match(advisorRows(await checkAdvisor(w.deps))[0].text, /\(OMP's advisor setting could not be read\.\)/);
  assert.match((await w.pots(['doctor', '--fix-advisor'])).out, /OMP's advisor setting could not be read, so after the change/);
  const done = await w.pots(['doctor', '--fix-advisor', '--yes']);
  assert.equal(done.code, 0); assert.match(done.out, /This advisor now uses OMP's advisor setting\. Lanes that are already running/);
  assert.doesNotMatch(previewText(await checkAdvisor(w.deps)), /pins/);
});

test('--dry-run is the same preview as the bare command, writes nothing and cannot be combined with --yes', async t => {
  const w = await setup(t, CRLF), bytes = await fs.readFile(w.file), bare = await w.pots(['doctor', '--fix-advisor']), dry = await w.pots(['doctor', '--fix-advisor', '--dry-run']);
  assert.equal(dry.code, 0, dry.err); assert.equal(dry.out, bare.out); assert.match(dry.out, /This line would be removed/);
  assert.deepEqual(await listing(w.agent), ['WATCHDOG.yml']); assert.ok((await fs.readFile(w.file)).equals(bytes));
  for (const args of [['doctor', '--fix-advisor', '--dry-run', '--yes'], ['doctor', '--fix-advisor', '--yes', '--dry-run'], ['doctor', '--dry-run']]) assert.equal((await w.pots(args)).code, 2, args.join(' '));
});

test('bad flags print the usage and read nothing; a lane may preview but may not use --yes', async t => {
  const w = await setup(t, LF), usage = 'Usage: pots doctor [--fix-advisor [--dry-run | --yes]]. See docs/lane-advisor.md.';
  for (const args of [['doctor', '--yes'], ['doctor', '--fix-advisor', '--other'], ['doctor', '--fix-advisor', '--fix-advisor'], ['doctor', '--fix-advisor', '--dry-run', '--yes']]) {
    const shown = await w.pots(args, { ompRun: async () => { throw new Error('read'); } });
    assert.deepEqual([shown.code, shown.err], [2, usage], args.join(' '));
  }
  const before = await fs.readFile(w.file), inLane = { env: { PI_CODING_AGENT_DIR: w.agent, OMP_BRIDGE_CONFIG: 'x' } };
  const lane = await w.pots(['doctor', '--fix-advisor', '--yes'], inLane);
  assert.equal(lane.code, 1); assert.match(lane.err, /^This was run from inside an OMP lane/);
  for (const flag of [[], ['--dry-run']]) { const preview = await w.pots(['doctor', '--fix-advisor', ...flag], inLane); assert.equal(preview.code, 0, preview.err); assert.match(preview.out, /This line would be removed/); }
  assert.ok((await fs.readFile(w.file)).equals(before)); assert.deepEqual((await listing(w.agent)), ['WATCHDOG.yml']);
});
