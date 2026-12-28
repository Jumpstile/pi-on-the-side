import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson } from './control.mjs';
import { runPowerShell, CREDIT_RESOURCE, CREDIT_USER } from './uninstall.mjs';

// Credit-first lanes (docs/lane-starter.md, "Use your API credit first"). The key lives in the Windows credential store and is read only by Windows
// PowerShell 5.1 (PowerShell 7 cannot open the store): inside the check below and inside the helper that opens the lane window. It never enters Node,
// a file, a command argument or the log; the lane window's environment is the only place it is set.
export { CREDIT_RESOURCE, CREDIT_USER };
export const CREDIT_PROFILE = 'api';
// The words of an empty-credit answer. One constant, so a watcher can use the same one.
export const CREDIT_EMPTY = /credit balance|balance is too low|billing/i;

// The cheapest Anthropic chat model in the rows of `omp models --json`, for the one tiny credit request; '' when none is usable. Setup and lane start pick by the same rule.
export const cheapestAnthropic = rows => rows.filter(row => row?.provider === 'anthropic' && row.kind === 'chat' && typeof row.id === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(row.id) && Number.isFinite(row.cost?.input))
  .sort((a, b) => a.cost.input - b.cost.input)[0]?.id ?? '';

// PowerShell that loads the store and reads the key into $k. The two arguments say what to do when the store cannot be opened and when no key is saved.
export const keyScript = (noVault, noKey) => `try{[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];$v=[Windows.Security.Credentials.PasswordVault]::new()}catch{${noVault}};` +
  `try{$c=$v.Retrieve('${CREDIT_RESOURCE}','${CREDIT_USER}');$c.RetrievePassword();$k=$c.Password}catch{${noKey}};`;
// One tiny request. It prints NOVAULT, NOKEY, NOREPLY, or HTTP <status> and the answer's text; never the key. The model comes in an environment variable.
export const CHECK = "$ErrorActionPreference='Stop';" + keyScript("'NOVAULT';exit 0", "'NOKEY';exit 0") +
  "try{[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;$r=Invoke-WebRequest -Uri 'https://api.anthropic.com/v1/messages' -Method Post -UseBasicParsing -TimeoutSec 20 -ContentType 'application/json' -Headers @{'x-api-key'=$k;'anthropic-version'='2023-06-01'} -Body (@{model=$env:POTS_CREDIT_MODEL;max_tokens=5;messages=@(@{role='user';content='ok'})}|ConvertTo-Json -Depth 5 -Compress);'HTTP '+[int]$r.StatusCode}" +
  "catch{$s=0;$b='';if($_.Exception.Response){$s=[int]$_.Exception.Response.StatusCode;try{$b=(New-Object IO.StreamReader($_.Exception.Response.GetResponseStream())).ReadToEnd()}catch{}};if($s){'HTTP '+$s+' '+$b}else{'NOREPLY'}}";

// Response text is shown and logged only through here: key-shaped text and header values are removed, one line, ASCII, 200 characters.
export const redact = text => String(text ?? '').replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]').replace(/(x-api-key|authorization)["']?\s*[:=]?\s*["']?(?:Bearer\s+)?[^\s"',}]+/gi, '[redacted]')
  .replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);

// The environment of a lane that is not on the credit: no api profile and no key, even when the shell had them.
export const planEnv = env => { const out = { ...env }; for (const name of Object.keys(out)) if (/^(OMP_PROFILE|ANTHROPIC_API_KEY)$/i.test(name)) delete out[name]; return out; };

// credit.json: { "version": 1, "creditFirst": true }. Missing is off. Returns { on, record } (and absent: true when there is no file), or { bad: true } when it cannot be read
// (a lane then starts on the normal login and says so; the setup helper refuses to overwrite it). Other keys in the file are kept in record.
export const creditFile = root => path.join(root, 'lane-starter', 'credit.json');
export async function readCreditSetting(root) {
  try {
    const record = await readJson(creditFile(root), 4096);
    if (!record || typeof record !== 'object' || Array.isArray(record) || (record.creditFirst !== undefined && typeof record.creditFirst !== 'boolean')) return { bad: true };
    return { on: record.creditFirst === true, record };
  } catch (error) { return error?.code === 'ENOENT' ? { on: false, record: {}, absent: true } : { bad: true }; }
}
export const readCreditFirst = async root => { const setting = await readCreditSetting(root); return setting.bad ? null : setting.on; };

// The plain log, one line per lane start: "2026-12-20 10:42 lane-name | API key accepted". The last line of a lane wins.
const LOG_LINE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} (\S+) \| (.*?)\s*$/;
export const creditLogFile = root => path.join(root, 'credit-log.txt');
const stamp = date => { const p = n => String(n).padStart(2, '0'); return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`; };
export const appendCreditLog = (root, lane, note, date = new Date()) => fs.appendFile(creditLogFile(root), `${stamp(date)} ${lane} | ${note}\n`, { mode: 0o600 }).then(() => true, () => false);
// A line that begins so records a window that did not open: it says nothing about what the lane started on, so a restore looks past it.
export const NOT_STARTED = 'not started';
// The log line of a lane started on the saved key; versions up to 1.0.27 wrote it as `credit available`.
const KEY_ACCEPTED = 'API key accepted';
export const startedOnKey = note => note === KEY_ACCEPTED || note === 'credit available';
export async function lastCreditNote(root, lane) {
  const lines = (await fs.readFile(creditLogFile(root), 'utf8').catch(() => '')).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) { const row = LOG_LINE.exec(lines[i]); if (row?.[1] === lane && !row[2].startsWith(NOT_STARTED)) return row[2]; }
  return null;
}

// Decides before anything is asked of the network. Returns null when credit-first is not wanted, else { skip } with the reason it cannot be used, or { skip: null }.
export async function creditPlan({ root, flags, chosen, platform }) {
  const setting = flags.creditFirst || flags.noCreditFirst ? false : await readCreditFirst(root);
  if (flags.noCreditFirst || (!flags.creditFirst && setting === false)) return null;
  const normal = (line, note = null) => ({ skip: { use: false, line: `normal login (${line})`, note } });
  if (platform !== 'win32') return normal('credit-first is not available on this system');
  if (setting === null) return normal('the setting in credit.json could not be read');
  const other = [['writer', chosen.writer], ...(chosen.advisor.mode === 'on' ? [['advisor', chosen.advisor.chosen]] : [])].find(([, model]) => !model.startsWith('anthropic/'));
  if (other) return normal(`the ${other[0]} model ${other[1]} is not an Anthropic model`, 'plan login (writer or advisor is not an Anthropic model)');
  return { skip: null };
}

// What CHECK printed, as a kind: NOVAULT, NOKEY, NOREPLY, UNREADABLE, or (from the HTTP status) OK, EMPTY (the credit is used up), REJECTED (key not accepted) or OTHER.
export function readCheck(out) {
  const text = String(out).trim();
  if (['NOVAULT', 'NOKEY', 'NOREPLY'].includes(text)) return { kind: text };
  const row = /^HTTP (\d{3})\b\s*([\s\S]*)$/.exec(text);
  if (!row) return { kind: 'UNREADABLE' };
  const [status, body] = [Number(row[1]), row[2]];
  return { kind: status === 200 ? 'OK' : CREDIT_EMPTY.test(body) ? 'EMPTY' : status === 401 || status === 403 ? 'REJECTED' : 'OTHER', status, body };
}

// One tiny request with the saved key, made by Windows PowerShell 5.1. Three outcomes: use the credit, or fall back to the normal login with a plain line.
export async function checkCredit({ model, run = runPowerShell, env = process.env }) {
  const fall = (line, note) => ({ use: false, line: `normal login (${line})`, note });
  if (!model) return fall('the credit check could not run: no Anthropic model is listed', 'credit check error; plan login (no Anthropic model listed)');
  let out;
  try { out = String(await run('check your API credit', CHECK, { env: { ...env, POTS_CREDIT_MODEL: model }, timeout: 30000 })); }
  catch { return fall('the credit check could not run because Windows PowerShell 5.1 did not answer', 'credit check error; plan login (PowerShell 5.1 did not answer)'); }
  const { kind, status, body } = readCheck(out);
  if (kind === 'NOVAULT') return fall('the Windows credential store could not be opened; run pots credit setup to see why', 'credit store could not be opened; plan login (PowerShell 5.1 problem)');
  if (kind === 'NOKEY') return fall('no API key is saved; run pots credit setup', 'no saved API key; plan login');
  if (kind === 'NOREPLY') return fall('the credit check could not reach Anthropic', 'credit check could not reach Anthropic; plan login');
  if (kind === 'UNREADABLE') return fall('the credit check gave an answer that could not be read', 'credit check error; plan login (unreadable answer)');
  // HTTP 200 only shows that the API took the request: not which balance paid for it, or that any credit is left.
  if (kind === 'OK') return { use: true, line: 'your API key (Anthropic accepted it, which does not show your credit balance; this lane is billed to your API account and can incur charges)', note: KEY_ACCEPTED };
  if (kind === 'EMPTY') return fall('your API credit is empty', `credit empty; plan login (HTTP ${status})`);
  if (kind === 'REJECTED') return fall('Anthropic did not accept the saved API key', `API key not accepted; plan login (HTTP ${status})`);
  return fall(`the credit check failed: HTTP ${status}`, `credit check error; plan login (HTTP ${status}: ${redact(body)})`);
}

// Writes the lane's log line. A credit start whose line cannot be written goes to the normal login, so a restore can never find a credit lane that is not in the log.
export async function logCredit(root, lane, billing, date) {
  if (!billing?.note) return billing;
  const wrote = await appendCreditLog(root, lane, billing.note, date);
  return wrote || !billing.use ? billing : { use: false, note: null, line: 'normal login (the credit log could not be written)' };
}
