import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFile, spawn } from 'node:child_process';
import { plain, readJson, writeJson } from './control.mjs';
import { withoutControllerSecret } from './controller.mjs';
import { runPowerShell } from './uninstall.mjs';
import { defaultRun } from './lane-new.mjs';

// `pots credit setup | status | on | off` (docs/credit-first.md): the guided helper for credit-first lanes.
// The key is typed into, saved by and read by Windows PowerShell 5.1 only (PowerShell 7 cannot open the Windows credential store).
// It never enters this program: not as text, an argument, the environment, a file or a log. Only a word such as KEY or HTTP 200 comes back.
const RESOURCE = 'OMP-Anthropic-API', ACCOUNT = 'api', PROFILE = 'api';
// Words an out-of-credit answer uses (one copy here until the watcher step moves it next to the lane status words).
const CREDIT_WORDS = /credit balance|balance is too low|billing/i;
const SETUP = 'try{[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];$v=New-Object Windows.Security.Credentials.PasswordVault}';
const PROBE = `$ErrorActionPreference='Stop';${SETUP}catch{'NOVAULT';exit 0};try{[void]$v.Retrieve('${RESOURCE}','${ACCOUNT}');'KEY'}catch{'NOKEY'}`;
// Reads the key inside PowerShell, makes one tiny request, prints only NOVAULT, NOKEY, NOREACH or HTTP <status> and the error text the API sent back.
const CHECK = `$ErrorActionPreference='Stop';${SETUP}catch{'NOVAULT';exit 0};try{$c=$v.Retrieve('${RESOURCE}','${ACCOUNT}');$c.RetrievePassword();$k=$c.Password}catch{'NOKEY';exit 0};` +
  "try{[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;$h=@{'x-api-key'=$k;'anthropic-version'='2023-06-01'};" +
  "$b=@{model=$env:POTS_CREDIT_MODEL;max_tokens=5;messages=@(@{role='user';content='ok'})}|ConvertTo-Json -Depth 5 -Compress;" +
  "$r=Invoke-WebRequest -UseBasicParsing -Uri 'https://api.anthropic.com/v1/messages' -Method Post -Headers $h -ContentType 'application/json' -Body $b -TimeoutSec 20;'HTTP '+[int]$r.StatusCode}" +
  "catch{$x=$_.Exception.Response;if($x){$t='';try{$t=(New-Object IO.StreamReader($x.GetResponseStream())).ReadToEnd()}catch{};'HTTP '+[int]$x.StatusCode;$t}else{'NOREACH'}}";
// Asks for the key with the console hidden and saves it. Exit codes: 3 nothing typed, 5 store cannot be opened, 4 store refused.
export const SAVE = `$ErrorActionPreference='Stop';${SETUP}catch{exit 5};$s=Read-Host -Prompt 'API key' -AsSecureString;if($s.Length -eq 0){exit 3};` +
  `$m=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);try{$p=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($m)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($m)};` +
  `try{try{$v.Remove($v.Retrieve('${RESOURCE}','${ACCOUNT}'))}catch{};$v.Add((New-Object Windows.Security.Credentials.PasswordCredential('${RESOURCE}','${ACCOUNT}',$p)))}catch{exit 4}`;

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
  testing: 'Testing the key with one very small request (a few words). It uses a very small part of your credit.',
  noModel: 'OMP lists no Anthropic model, so the key was not tested and nothing else was changed. Next: run omp, type /login, then run pots credit setup again.',
  works: 'The key works and your credit is available.',
  empty: 'The key is valid, but the account has no credit available right now. Lanes would use your normal login. Next: add credit in the Console, or turn credit-first on anyway with pots credit on (each new lane checks the credit again).',
  rejected: 'Anthropic did not accept the key (it may be copied wrong or switched off). The key is saved, but credit-first was not turned on. Next: make a new key and run pots credit setup again, and answer n to Keep it.',
  unreachable: 'Pi on the Side could not reach Anthropic (no internet, or the connection is blocked). The key is saved; nothing else was changed. Next: run pots credit setup again when you are online.',
  unexpected: (status, log) => `Anthropic answered with an unexpected status (${status}). Nothing else was changed.${log ? ` A short note was added to ${log}.` : ''}`,
  readBack: 'Pi on the Side could not read the key back from the credential store. Nothing else was changed.',
  q3: 'Next: lanes that use the credit run in an OMP profile named api that has no saved login. This matters: a saved login in that profile could be used instead of your key, and then the credit would never be used. Your normal profile is not touched. Check it now? [Y/n]',
  profileReady: 'Profile api is ready: it has no saved login.',
  profileLogin: 'Profile api already holds a login, so it might be used instead of your key. Credit-first was not turned on. Next: start omp --profile api, log out of every account there (the /logout command), close it, then run pots credit setup again.',
  profileUnknown: 'Pi on the Side could not check the api profile, so credit-first was not turned on. Next: run omp --profile api usage in a terminal to see why.',
  skipped: 'Skipped. Credit-first stays off until the profile is checked.',
  q4: dflt => `Turn on credit-first for new lanes? When the credit is empty, new lanes use your normal login. [${dflt ? 'Y/n' : 'y/N'}]`,
  on: 'Credit-first is ON. New lanes check your credit first. For one lane only, add --no-credit-first. Turn it off with pots credit off.',
  alreadyOn: 'Credit-first is already ON.',
  alreadyOff: 'Credit-first is already OFF.',
  stayOff: 'Credit-first stays OFF. Turn it on later with pots credit on.',
  notOn: why => `Credit-first was not turned on: ${why}. Next: run pots credit setup.`
};

const stamp = ms => { const d = new Date(ms), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
// Response text is never trusted: key-shaped words and header values are removed, then it is cut to one short ASCII line.
export const redact = text => String(text ?? '').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]').replace(/(x-api-key|authorization)\s*[:=]?\s*\S+/gi, '[redacted]').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

const ask = async question => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); try { return (await rl.question(question + ' ')).trim().toLowerCase(); } finally { rl.close(); } };
const saveKey = env => new Promise(resolve => {
  const system = env.SystemRoot || env.SYSTEMROOT; if (!system) return resolve(5);
  const exe = path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try { const child = spawn(exe, ['-NoProfile', '-Command', SAVE], { env: { ...withoutControllerSecret(env), PSModulePath: path.join(path.dirname(exe), 'Modules') }, stdio: 'inherit', shell: false });
    child.once('error', () => resolve(5)); child.once('exit', code => resolve(code ?? 4)); } catch { resolve(5); }
});
// Exit code of an omp call with no profile and no Anthropic key in its environment; its output is thrown away (it can name an account). Rejects only when omp is not there.
const ompExit = (exe, args, env) => new Promise((resolve, reject) => {
  const clean = withoutControllerSecret(env); for (const name of Object.keys(clean)) if (/^(OMP_PROFILE|ANTHROPIC_)/i.test(name)) delete clean[name];
  execFile(exe, args, { env: clean, windowsHide: true, timeout: 30000, maxBuffer: 1 << 20 }, error => error ? (error.code === 'ENOENT' ? reject(error) : resolve(typeof error.code === 'number' ? error.code : -1)) : resolve(0));
});

async function readSetting(file) {
  try {
    const record = await readJson(file, 4096);
    if (!record || typeof record !== 'object' || Array.isArray(record) || (record.creditFirst !== undefined && typeof record.creditFirst !== 'boolean')) return { bad: true };
    return { on: record.creditFirst === true, record };
  } catch (error) { return error?.code === 'ENOENT' ? { on: false, record: {}, absent: true } : { bad: true }; }
}

export async function creditCommand(args, deps, rootOf) {
  if (args.length !== 1 || !['setup', 'status', 'on', 'off'].includes(args[0])) { deps.stderr(M.usage); return 2; }
  if (deps.platform !== 'win32') { deps.stderr(M.notWindows); return 1; }
  const root = rootOf(), file = path.join(root, 'lane-starter', 'credit.json'), logFile = path.join(root, 'credit-log.txt');
  const say = deps.stdout, fail = text => { deps.stderr(text); return 1; };
  const ps = deps.creditPs ?? ((step, script, options) => runPowerShell(step, script, { ...options, exec: deps.creditExec })), question = deps.creditAsk ?? ask, omp = deps.creditOmp ?? ompExit;
  // KEY, NOKEY or NOVAULT. A store that cannot be opened is never reported as "no key".
  const keyState = async () => (await ps('look for the saved API key', PROBE, { env: deps.env }).catch(() => 'NOVAULT')).split(/\s+/)[0] || 'NOVAULT';
  // 'ready' (no saved login in profile api), 'login', 'unknown' or 'noomp'.
  const profileState = async exe => { try { const code = await omp(exe, ['--profile', PROFILE, 'usage'], deps.env); return code === 1 ? 'ready' : code === 0 ? 'login' : 'unknown'; } catch { return 'noomp'; } };
  const yes = async (text, dflt) => { const a = await question(text); return a === '' ? dflt : a === 'y' || a === 'yes'; };
  const write = async on => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await writeJson(file, { ...setting.record, version: setting.record.version ?? 1, creditFirst: on });
    if (setting.absent) await deps.permissions?.protect?.(file, false).catch(() => {});
    setting = { on, record: { ...setting.record, creditFirst: on } };
  };
  const state = async () => {
    const exe = await deps.locate?.(), key = await keyState(), profile = exe ? await profileState(exe) : 'noomp';
    let last = 'none yet';
    try { await plain(logFile); const lines = (await fs.readFile(logFile, 'utf8')).split(/\r?\n/).filter(Boolean); if (lines.length) last = `${redact(lines.at(-1))}   (${logFile})`; } catch { /* no log yet */ }
    return ['Credit-first: ' + (setting.bad ? 'unknown (the setting file could not be read)' : setting.on ? 'on' : 'off'),
      '  Key:      ' + (key === 'KEY' ? 'saved in the Windows credential store (never shown)' : key === 'NOKEY' ? 'not saved (run pots credit setup)' : 'the Windows credential store cannot be opened (see pots credit setup)'),
      '  Profile:  ' + (profile === 'ready' ? `${PROFILE}, no saved login` : profile === 'login' ? `${PROFILE} holds a saved login (see pots credit setup)` : 'not checked (run pots credit setup)'),
      `  Last check: ${last}`,
      '  Watching: not running. To catch an empty credit on a running lane: pots credit-watch (add --act to fix it)'].join('\n');
  };
  let setting = await readSetting(file);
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
    const code = await (deps.creditSecret ?? saveKey)(deps.env);
    if (code === 3) return fail(M.nothingTyped);
    if (code === 5) return fail(M.novault);
    if (code !== 0) return fail(M.notSaved);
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
  const answer = await ps('test the API key with one small request', CHECK, { env: { ...deps.env, POTS_CREDIT_MODEL: model }, timeout: 40000 }).catch(() => 'NOREACH');
  const [first, ...rest] = String(answer).split(/\r?\n/), status = /^HTTP (\d{3})$/.exec(first.trim())?.[1], body = rest.join(' ');
  let credit;
  if (first.trim() === 'NOVAULT') return fail(M.novault);
  if (first.trim() === 'NOKEY') return fail(M.readBack);
  if (status === '200') { say(M.works); credit = true; }
  else if (status && CREDIT_WORDS.test(body)) { say(M.empty); credit = false; }
  else if (status === '401' || status === '403') return fail(M.rejected);
  else if (!status) return fail(M.unreachable);
  else {
    const line = `${stamp(deps.now())} setup | credit check error (HTTP ${status}: ${redact(body)})`;
    const logged = await fs.appendFile(logFile, line + '\n', { mode: 0o600 }).then(() => true, () => false);
    return fail(M.unexpected(status, logged ? logFile : ''));
  }

  if (!await yes(M.q3, true)) { say(M.skipped); say(await state()); return 0; }
  const profile = await profileState(exe);
  if (profile === 'login') return fail(M.profileLogin);
  if (profile !== 'ready') return fail(M.profileUnknown);
  say(M.profileReady);

  if (setting.on) say(M.alreadyOn);
  else if (await yes(M.q4(credit), credit)) { await write(true); say(M.on); }
  else say(M.stayOff);
  say(await state());
  return 0;
}
