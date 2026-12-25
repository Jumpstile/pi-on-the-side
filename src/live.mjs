import path from 'node:path';
import { runPowerShell, runWindowsHelper, HelperFailure } from './uninstall.mjs';
import { withoutControllerSecret } from './controller.mjs';

// The OMP programs running right now: Setup only counts them to say whether a session is open. The command lines
// stay local and are never returned to assistants or printed.
export async function windowsProcesses(env = process.env, { exec } = {}) {
  const step = 'list the running OMP programs';
  const script = "$ErrorActionPreference='Stop';@{processes=@(Get-CimInstance Win32_Process -Filter \"Name='omp.exe'\" | ForEach-Object{@{pid=[int]$_.ProcessId;executable=$_.ExecutablePath;commandLine=$_.CommandLine;createdAt=if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}})}|ConvertTo-Json -Depth 4 -Compress";
  const out = await runPowerShell(step, script, { system: env.SystemRoot || env.SYSTEMROOT, timeout: 30000, maxBuffer: 4194304, exec });
  let rows;
  try { rows = JSON.parse(out).processes; } catch { rows = null; }
  if (!Array.isArray(rows)) throw new HelperFailure(`Windows gave an answer Setup could not read when it tried to ${step}.`, `${step}: not a process list`, 'script');
  if (rows.length > 64) throw new HelperFailure(`Windows reports ${rows.length} running OMP programs, more than the 64 Setup can check safely, so Setup will not guess which belongs to which project.`, `${step}: ${rows.length} omp.exe processes`, 'output');
  return rows;
}

// Sample only numbers. Creation time guards against reused process IDs. A busy PC, which is when a long job runs, often needs
// more than 5 seconds to answer; a restart must neither be decided nor left half done for lack of an answer.
async function processRows(env, exec) {
  const script = "$ErrorActionPreference='Stop';$p=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,KernelModeTime,UserModeTime|Where-Object CreationDate|ForEach-Object{@{id=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;name=$_.Name;born=([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds();cpu=[double]$_.KernelModeTime+[double]$_.UserModeTime}});ConvertTo-Json -InputObject $p -Compress";
  return new Map(JSON.parse(await runPowerShell('check the lane and its tools', script, { env, exec, timeout: 30000 })).map(row => [row.id, row]));
}
function descendants(rows, pid) {
  const found = [];
  for (const row of rows.values()) {
    let child = row;
    for (let depth = 0; child.id !== pid && depth < 32; depth++) {
      const parent = rows.get(child.parent);
      if (!parent || child.born < parent.born) break;
      if (parent.id === pid) { found.push(row); break; }
      child = parent;
    }
  }
  return found;
}
// OMP runs the lane in a second process of its own program, a direct child of the one that was started. It is marked ':omp'
// so that the watcher can tell the lane itself from the tools it runs.
export async function laneChildCpu(pid, { exec } = {}) {
  if (process.platform !== 'win32') return new Map();
  const rows = await processRows(withoutControllerSecret(process.env), exec), own = rows.get(pid)?.name;
  return new Map(descendants(rows, pid).map(row => [`${row.id}:${row.born}${row.parent === pid && row.name === own ? ':omp' : ''}`, row.cpu]));
}
export async function stopLaneTree(pid, current, { exec } = {}) {
  if (process.platform !== 'win32') return false;
  const env = withoutControllerSecret(process.env), system = env.SystemRoot || env.SYSTEMROOT;
  if (!system) return false;
  const before = await processRows(env, exec), root = before.get(pid);
  if (!root || !current()) return false;
  const children = descendants(before, pid);
  await runWindowsHelper('close the lane and its tools', path.join(system, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { env, exec });
  for (let check = 0; check < 3; check++) {
    if (check) await new Promise(resolve => setTimeout(resolve, 250));
    const after = await processRows(env, exec);
    if (after.has(pid) || children.some(row => after.get(row.id)?.born === row.born)) continue;
    after.set(pid, root); // also check for children that appeared during the close
    if (!descendants(after, pid).length) return true;
  }
  return false;
}

// The assistant apps running right now and the node.exe programs that run Pi on the Side for them (read-only). Claude Code has the same file
// name as the Claude app, so the caller tells them apart by the file. Command lines stay local: they are used here and never printed.
export async function appProcesses(env = process.env, { exec } = {}) {
  const step = 'check which assistant apps are running';
  const script = "$ErrorActionPreference='Stop';@{processes=@(Get-CimInstance Win32_Process -Filter \"Name='claude.exe' OR Name='codex.exe' OR Name='ChatGPT.exe' OR Name='node.exe'\" | Where-Object{$_.Name -ne 'node.exe' -or $_.CommandLine -match 'bridge\\.mjs'} | ForEach-Object{@{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;name=$_.Name;executable=$_.ExecutablePath;commandLine=$_.CommandLine;createdAt=if($_.CreationDate){([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}else{0}}})}|ConvertTo-Json -Depth 3 -Compress";
  const out = await runPowerShell(step, script, { system: env.SystemRoot || env.SYSTEMROOT, timeout: 30000, maxBuffer: 4194304, exec });
  let rows;
  try { rows = JSON.parse(out).processes; } catch { rows = null; }
  if (!Array.isArray(rows)) throw new HelperFailure(`Windows gave an answer Setup could not read when it tried to ${step}.`, `${step}: not a process list`, 'script');
  return rows;
}

// The folder a running Claude app keeps its data in, from its --user-data-dir flag.
export const userDataDir = commandLine => { const found = /--user-data-dir(?:=|\s+)(?:"([^"]+)"|(\S+))/i.exec(commandLine ?? ''); return found ? found[1] ?? found[2] : null; };
export const claudeDataDirs = rows => [...new Set(rows.filter(row => /^claude\.exe$/i.test(row.name)).map(row => userDataDir(row.commandLine)).filter(Boolean))];
export const runningClaudeDataDirs = async env => claudeDataDirs(await appProcesses(env));

// Each `bridge.mjs mcp` node.exe with the program that started it: the highest claude.exe, codex.exe or ChatGPT.exe above it.
export function bridgeChildren(rows) {
  const byPid = new Map(rows.map(row => [row.pid, row])), found = [];
  for (const row of rows) {
    if (!/^node\.exe$/i.test(row.name) || !/bridge\.mjs"?\s+mcp(\s|$)/i.test(row.commandLine ?? '')) continue;
    let app = null, above = byPid.get(row.parent);
    for (let steps = 0; above && steps < 32; steps++, above = byPid.get(above.parent)) if (/^(claude|codex|ChatGPT)\.exe$/i.test(above.name)) app = above;
    if (app) found.push({ row, app });
  }
  return found;
}
