import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFile, spawn } from 'node:child_process';
import { plain, writeJson } from './control.mjs';
import { withoutControllerSecret } from './controller.mjs';
import { runPowerShell, KEY_PROBE as PROBE, VAULT as SETUP } from './uninstall.mjs';
import { defaultRun } from './lane-new.mjs';
import { appendCreditLog, CHECK, creditFile, creditLogFile, CREDIT_PROFILE as PROFILE, CREDIT_RESOURCE as RESOURCE, CREDIT_USER as ACCOUNT, readCheck, readCreditSetting, redact } from './credit.mjs';

// `pots credit setup | status | on | off` (docs/credit-first.md): the guided helper for credit-first lanes.
// The key is typed into, saved by and read by Windows PowerShell 5.1 only (PowerShell 7 cannot open the Windows credential store).
// It never enters this program: not as text, an argument, the environment, a file or a log. Only a word such as KEY or HTTP 200 comes back.
const M = {
  usage: 'Usage: pots credit setup | status | on | off',
  notWindows: 'Credit-first needs the Windows credential store, so it is not available on this system. Nothing was changed.',
  noTerminal: 'This needs a normal PowerShell window where you can type, so nothing was changed.',
  badFile: file => `The credit-first setting in ${file} could not be read, so nothing was changed. Next: fix that file, or delete it to get the default (off) back.`,
  intro: 'Credit setup. Some Claude plans include a monthly API credit. This helper lets new lanes use that credit first, and your normal Claude login when the credit is empty. Nothing changes until you say yes.',
  q1: 'Do you have an Anthropic API credit? You can see it by signing in at platform.claude.com and opening the Billing page (menu names can change). [y/n/not sure] (n)',
  noCredit: 'No problem. Lanes keep using your normal login. Nothing was changed. Run pots credit setup again any time.',
  q1Off: 'Credit-first is turned on. Turn it off? [y/N]',
  nowOff: 'Credit-first is now OFF. Your saved key was not touched.',
  keptOn: 'Left as it was: credit-first is ON.',
  novault: 'Pi on the Side could not open the Windows credential store, so credit-first cannot work on this PC. Nothing was changed. Pi on the Side reads the store with Windows PowerShell 5.1 (the powershell.exe that comes with Windows). PowerShell 7 (pwsh) cannot open this store at all, but that does not matter: it makes no difference which shell you type pots in. Next: make sure the Windows PowerShell 5.1 that comes with Windows still starts (open the Start menu and search for Windows PowerShell), then run pots credit setup again.',
  noLogin: 'OMP has no saved login on this PC, so there would be nothing to fall back to when the credit is empty. Next: run omp, type /login, then run pots credit setup again. Nothing was changed.',
  loginUnknown: 'Pi on the Side could not check whether OMP has a saved login, so nothing was changed. Next: run omp usage in a terminal to see why.',
  noOmp: 'Pi on the Side could not find OMP, so nothing was changed. Next: run omp in a terminal to see why.',
  keep: 'A key is already saved in the Windows credential store. Keep it? [Y/n]',
  keeping: 'Keeping the saved key.',
  paste: 'Paste your API key and press Enter. You will not see it as you type. It is saved in the Windows credential store, never in a file, and it is never shown again. Create a key in the Console under API keys. Do not paste it anywhere else, and never into a chat.',
  saved: 'The key is saved in the Windows credential store.',
  nothingTyped: 'No key was entered, so nothing was saved and nothing was changed.',
  notSaved: 'Windows did not save the key, so nothing was changed. Next: run this in a normal PowerShell window signed in to your own Windows account, then try again.',
  oldKept: 'Windows did not save the new key, but your old saved key is still there, so nothing was lost. Next: run this in a normal PowerShell window signed in to your own Windows account, then try again.',
  oldLost: 'Windows did not save the new key, and it could not put your old saved key back, so no key is saved now. Next: run this in a normal PowerShell window signed in to your own Windows account, run pots credit setup again and paste a key.',
  testing: 'Testing the key with one very small request (a few words). It uses a very small part of your credit.',
  noModel: 'OMP lists no Anthropic model, so the key was not tested and nothing else was changed. Next: run omp, type /login, then run pots credit setup again.',
  works: 'The key works and your credit is available.',
  empty: 'The key is valid, but the account has no credit available right now. Lanes would use your normal login. Next: add credit in the Console, or turn credit-first on anyway with pots credit on (each new lane checks the credit again).',
  rejected: on => `Anthropic did not accept the key (it may be copied wrong or switched off). The key is saved, ${on ? 'and credit-first is still ON, but new lanes use your normal login while Anthropic does not accept the key' : 'but credit-first was not turned on'}. Next: make a new key and run pots credit setup again, and answer n to Keep it.${on ? ' To turn credit-first off instead, run pots credit off.' : ''}`,
  unreachable: 'Pi on the Side could not reach Anthropic (no internet, or the connection is blocked). The key is saved; nothing else was changed. Next: run pots credit setup again when you are online.',
  unexpected: (status, log) => `Anthropic answered with an unexpected status (${status}). Nothing else was changed.${log ? ` A short note was added to ${log}.` : ''}`,
  readBack: 'Pi on the Side could not read the key back from the credential store. Nothing else was changed.',
  q3: 'Next: lanes that use the credit run in an OMP profile named api that has no saved login. This matters: a saved login in that profile could be used instead of your key, and then the credit would never be used. Your normal profile is not touched. Check it now? [Y/n]',
  profileReady: 'Profile api is ready: it has no saved login.',
  profileLogin: on => `Profile api already holds a login, so it might be used instead of your key. ${on ? 'Credit-first is still ON' : 'Credit-first was not turned on'}. Next: start omp --profile api, log out of every account there (the /logout command), close it, then run pots credit setup again.${on ? ' To turn credit-first off instead, run pots credit off.' : ''}`,
  profileUnknown: on => `Pi on the Side could not check the api profile, ${on ? 'and credit-first is still ON' : 'so credit-first was not turned on'}. Next: run omp --profile api usage in a terminal to see why.${on ? ' To turn credit-first off, run pots credit off.' : ''}`,
  skipped: on => on ? 'Skipped. Credit-first is still ON, but the profile was not checked.' : 'Skipped. Credit-first stays off until the profile is checked.',
  q4: dflt => `Turn on credit-first for new lanes? When the credit is empty, new lanes use your normal login. [${dflt ? 'Y/n' : 'y/N'}]`,
  on: 'Credit-first is ON. New lanes check your credit first. For one lane only, add --no-credit-first. Turn it off with pots credit off.',
  alreadyOn: 'Credit-first is already ON.',
  alreadyOff: 'Credit-first is already OFF.',
  stayOff: 'Credit-first stays OFF. Turn it on later with pots credit on.',
  notOn: why => `Credit-first was not turned on: ${why}. Next: run pots credit setup.`
};

// Asks for the key with the console hidden and saves it. It reports no numbers: every outcome is the matching sentence from M (nothingTyped, novault, notSaved, saved, oldKept, oldLost), written as one line on standard error so the key prompt on the console is left alone. The sentences hold no quote characters, so they sit safely inside the PowerShell strings.
export const SAVE = `$ErrorActionPreference='Stop';function Save-Key{${SETUP}catch{return '${M.novault}'};$s=Read-Host -Prompt 'API key' -AsSecureString;if($s.Length -eq 0){return '${M.nothingTyped}'};` +
  `$m=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);try{$p=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($m)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($m)};` +
  `$o=$null;try{$o=$v.Retrieve('${RESOURCE}','${ACCOUNT}')}catch{};if($null -ne $o){try{$o.RetrievePassword();$q=$o.Password}catch{return '${M.notSaved}'};if([string]::IsNullOrEmpty($q)){return '${M.notSaved}'}};` +
  `try{if($null -ne $o){try{$v.Remove($o)}catch{return '${M.notSaved}'}};$v.Add((New-Object Windows.Security.Credentials.PasswordCredential('${RESOURCE}','${ACCOUNT}',$p)));return '${M.saved}'}catch{if($null -ne $o){try{$v.Add((New-Object Windows.Security.Credentials.PasswordCredential('${RESOURCE}','${ACCOUNT}',$q)));return '${M.oldKept}'}catch{};return '${M.oldLost}'};return '${M.notSaved}'}};` +
  `[Console]::Error.WriteLine(@(Save-Key)[-1])`;

const ask = async question => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); try { return (await rl.question(question + ' ')).trim().toLowerCase(); } finally { rl.close(); } };
// Resolves with the one line the script wrote (a sentence from M, or '' when it wrote nothing). Keyboard and prompt stay on the console; only standard error is read here.
const saveKey = env => new Promise(resolve => {
  const system = env.SystemRoot || env.SYSTEMROOT; if (!system) return resolve(M.novault);
  const exe = path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try { const child = spawn(exe, ['-NoProfile', '-Command', SAVE], { env: { ...withoutControllerSecret(env), PSModulePath: path.join(path.dirname(exe), 'Modules') }, stdio: ['inherit', 'inherit', 'pipe'], shell: false });
    let said = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', chunk => { said += chunk; });
    child.once('error', () => resolve(M.novault)); child.once('close', () => resolve(said.split(/\r?\n/).map(line => line.trim()).filter(Boolean).pop() ?? '')); } catch { resolve(M.novault); }
});
// Exit code of an omp call with no profile and no Anthropic key in its environment; its output is thrown away (it can name an account). Rejects only when omp is not there.
const ompExit = (exe, args, env) => new Promise((resolve, reject) => {
  const clean = withoutControllerSecret(env); for (const name of Object.keys(clean)) if (/^(OMP_PROFILE|ANTHROPIC_)/i.test(name)) delete clean[name];
  execFile(exe, args, { env: clean, windowsHide: true, timeout: 30000, maxBuffer: 1 << 20 }, error => error ? (error.code === 'ENOENT' ? reject(error) : resolve(typeof error.code === 'number' ? error.code : -1)) : resolve(0));
});

export async function creditCommand(args, deps, rootOf) {
  if (args.length !== 1 || !['setup', 'status', 'on', 'off'].includes(args[0])) { deps.stderr(M.usage); return 2; }
  if (deps.platform !== 'win32') { deps.stderr(M.notWindows); return 1; }
  const root = rootOf(), file = creditFile(root), logFile = creditLogFile(root);
  const say = deps.stdout, fail = text => { deps.stderr(text); return 1; };
  const ps = deps.creditPs ?? ((step, script, options) => runPowerShell(step, script, { ...options, exec: deps.creditExec })), question = deps.creditAsk ?? ask, omp = deps.creditOmp ?? ompExit;
  // KEY, NOKEY or NOVAULT. A store that cannot be opened is never reported as "no key".
  const keyState = async () => (await ps('look for the saved API key', PROBE, { env: deps.env }).catch(() => 'NOVAULT')).split(/\s+/)[0] || 'NOVAULT';
  // 'ready' (no saved login in profile api), 'login', 'unknown' or 'noomp'.
  // When OMP makes the profile's folder during this call (it was not there before), that is written down: pots uninstall offers to remove it.
  const profileFolder = path.join(deps.home ?? os.homedir(), '.omp', 'profiles', PROFILE);
  const isThere = () => fs.lstat(profileFolder).then(stat => stat.isDirectory(), () => false);
  const profileState = async exe => {
    const before = await isThere();
    let code;
    try { code = await omp(exe, ['--profile', PROFILE, 'usage'], deps.env); } catch { return 'noomp'; }
    if (!before && !setting.bad && await isThere()) await save({ ompProfileFolder: profileFolder }).catch(() => {});
    return code === 1 ? 'ready' : code === 0 ? 'login' : 'unknown';
  };
  const yes = async (text, dflt) => { const a = await question(text); return a === '' ? dflt : a === 'y' || a === 'yes'; };
  const save = async changes => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const record = { ...setting.record, version: setting.record.version ?? 1, ...changes };
    await writeJson(file, record);
    if (setting.absent) await deps.permissions?.protect?.(file, false).catch(() => {});
    setting = { on: record.creditFirst === true, record };
  };
  const write = on => save({ creditFirst: on });
  const state = async () => {
    const exe = await deps.locate?.(), key = await keyState(), profile = exe ? await profileState(exe) : 'noomp';
    let last = 'none yet';
    try { await plain(logFile); const lines = (await fs.readFile(logFile, 'utf8')).split(/\r?\n/).filter(Boolean); if (lines.length) last = `${redact(lines.at(-1))}   (${logFile})`; } catch { /* no log yet */ }
    return ['Credit-first: ' + (setting.bad ? 'unknown (the setting file could not be read)' : setting.on ? 'on' : 'off'),
      '  Key:      ' + (key === 'KEY' ? 'saved in the Windows credential store (never shown)' : key === 'NOKEY' ? 'not saved (run pots credit setup)' : 'the Windows credential store cannot be opened (see pots credit setup)'),
      '  Profile:  ' + (profile === 'ready' ? `${PROFILE}, no saved login` : profile === 'login' ? `${PROFILE} holds a saved login (see pots credit setup)` : 'not checked (run pots credit setup)'),
      `  Last check: ${last}`].join('\n');
  };
  let setting = await readCreditSetting(root);
  if (args[0] === 'status') { say(await state()); return 0; }
  if (setting.bad) return fail(M.badFile(file));

  if (args[0] === 'off') {
    if (!setting.on) { say(M.alreadyOff); return 0; }
    await write(false); say(M.nowOff); return 0;
  }
  if (args[0] === 'on') {
    if (setting.on) { say(M.alreadyOn); return 0; }
    const key = await keyState(), exe = await deps.locate?.(), profile = exe ? await profileState(exe) : 'noomp';
    const why = key === 'NOVAULT' ? 'the Windows credential store cannot be opened' : key === 'NOKEY' ? 'no API key is saved' : profile === 'noomp' ? 'OMP was not found' : profile === 'login' ? 'profile api holds a saved login' : profile === 'unknown' ? 'profile api could not be checked' : '';
    if (why) return fail(M.notOn(why));
    await write(true); say(M.on); return 0;
  }

  // ---- setup ----
  if (!deps.interactive()) return fail(M.noTerminal);
  say(M.intro);
  if (!(await question(M.q1)).startsWith('y')) {
    if (!setting.on) { say(M.noCredit); return 0; }
    if (await yes(M.q1Off, false)) { await write(false); say(M.nowOff); } else say(M.keptOn);
    return 0;
  }
  if (await keyState() === 'NOVAULT') return fail(M.novault);
  const exe = await deps.locate?.();
  if (!exe) return fail(M.noOmp);
  try { const code = await omp(exe, ['usage'], deps.env); if (code === 1) return fail(M.noLogin); if (code !== 0) return fail(M.loginUnknown); } catch { return fail(M.noOmp); }

  if (await keyState() === 'KEY' && await yes(M.keep, true)) say(M.keeping);
  else {
    say(M.paste);
    const said = await (deps.creditSecret ?? saveKey)(deps.env);
    if (said !== M.saved) return fail([M.nothingTyped, M.novault, M.oldKept, M.oldLost].includes(said) ? said : M.notSaved);
    say(M.saved);
  }

  say(M.testing);
  let model = '';
  try {
    const listed = await (deps.ompRun ?? defaultRun)(exe, ['models', '--json']);
    const rows = (JSON.parse(listed.stdout).models ?? []).filter(row => row?.provider === 'anthropic' && row.kind === 'chat' && typeof row.id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(row.id) && Number.isFinite(row.cost?.input));
    model = rows.sort((a, b) => a.cost.input - b.cost.input)[0]?.id ?? '';
  } catch { /* handled below */ }
  if (!model) return fail(M.noModel);
  const { kind, status, body } = readCheck(await ps('test the API key with one small request', CHECK, { env: { ...deps.env, POTS_CREDIT_MODEL: model }, timeout: 40000 }).catch(() => 'NOREPLY'));
  let credit;
  if (kind === 'NOVAULT') return fail(M.novault);
  if (kind === 'NOKEY') return fail(M.readBack);
  if (kind === 'OK') { say(M.works); credit = true; }
  else if (kind === 'EMPTY') { say(M.empty); credit = false; }
  else if (kind === 'REJECTED') return fail(M.rejected(setting.on));
  else if (kind !== 'OTHER') return fail(M.unreachable);
  else return fail(M.unexpected(status, await appendCreditLog(root, 'setup', `credit check error (HTTP ${status}: ${redact(body)})`, new Date(deps.now())) ? logFile : ''));

  if (!await yes(M.q3, true)) { say(M.skipped(setting.on)); say(await state()); return 0; }
  const profile = await profileState(exe);
  if (profile === 'login') return fail(M.profileLogin(setting.on));
  if (profile !== 'ready') return fail(M.profileUnknown(setting.on));
  say(M.profileReady);

  if (setting.on) say(M.alreadyOn);
  else if (await yes(M.q4(credit), credit)) { await write(true); say(M.on); }
  else say(M.stayOff);
  say(await state());
  return 0;
}
