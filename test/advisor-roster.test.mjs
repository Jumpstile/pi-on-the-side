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
    'link': async w => { await fs.rm(w.file); await fs.writeFile(path.join(w.base, 'real.yml'), LF); await fs.symlink(path.join(w.base, 'real.yml'), w.file); },
  };
  for (const [what, prepare] of Object.entries(cases)) {
    const w = await setup(t, LF);
    try { await prepare(w); } catch (error) { if (what === 'link' && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error?.code)) continue; throw error; }
    const folder = await listing(w.agent), bytes = await fs.readFile(w.file).catch(() => null);
    const shown = await w.pots(['doctor', '--fix-advisor', '--yes']);
    assert.equal(shown.code, 1, what); assert.match(shown.out, /^Nothing was changed: /, what);
    assert.deepEqual(await listing(w.agent), folder, what);
    assert.ok((await fs.readFile(w.file).catch(() => null))?.equals(bytes), what);
    await fs.chmod(w.file, 0o666).catch(() => {});
  }
});

test('when OMP\'s advisor setting cannot be read the row, preview and Done say so, and --yes still works', async t => {
  const w = await setup(t, LF, 'WATCHDOG.yml', { roleFails: true });
  assert.match(advisorRows(await checkAdvisor(w.deps))[0].text, /\(OMP's advisor setting could not be read\.\)/);
  assert.match((await w.pots(['doctor', '--fix-advisor'])).out, /OMP's advisor setting could not be read, so after the change/);
  const done = await w.pots(['doctor', '--fix-advisor', '--yes']);
  assert.equal(done.code, 0); assert.match(done.out, /This advisor now uses OMP's advisor setting\. Lanes that are already running/);
  assert.doesNotMatch(previewText(await checkAdvisor(w.deps)), /pins/);
});

test('bad flags print the usage and read nothing; a lane may not use --yes', async t => {
  const w = await setup(t, LF), usage = 'Usage: pots doctor [--fix-advisor [--yes]]. See docs/lane-advisor.md.';
  for (const args of [['doctor', '--yes'], ['doctor', '--fix-advisor', '--other'], ['doctor', '--fix-advisor', '--fix-advisor']]) {
    const shown = await w.pots(args, { ompRun: async () => { throw new Error('read'); } });
    assert.deepEqual([shown.code, shown.err], [2, usage], args.join(' '));
  }
  const before = await fs.readFile(w.file);
  const lane = await w.pots(['doctor', '--fix-advisor', '--yes'], { env: { PI_CODING_AGENT_DIR: w.agent, OMP_BRIDGE_CONFIG: 'x' } });
  assert.equal(lane.code, 1); assert.match(lane.err, /^This was run from inside an OMP lane/);
  assert.ok((await fs.readFile(w.file)).equals(before)); assert.deepEqual((await listing(w.agent)), ['WATCHDOG.yml']);
});
