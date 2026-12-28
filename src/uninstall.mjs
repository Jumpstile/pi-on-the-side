import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import {createReadStream} from 'node:fs';
import {claudeLocations,windowsTasks,parseJson,MAX_BYTES} from './clients.mjs';
import {isKeptLock,isStaleLock,same,writeJson} from './control.mjs';
import {execFile} from 'node:child_process';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import readline from 'node:readline/promises';

// Standalone by design: Installed apps and the CLI call this same routine.
// Its private ownership record never authorizes deleting referenced projects,
// OMP/Node, host configuration beyond Pi on the Side's own entry in it, or an
// unrecorded filesystem neighbour.
const DAMAGED='The uninstall list in the install folder is damaged (the PC may have lost power while it was saved). Next: run pots install to repair it, then run pots uninstall again.';
const BROKEN_RUNTIME='A program folder inside the install folder (under runtime) is damaged: its files are missing, so Pi on the Side cannot tell what is safe to remove. Next: move that folder out of the install folder yourself (it is the one with the missing files), then run the same command again.';
export const REVIEW='private permissions require local review';
// The plain words for REVIEW, shown by `pots install` and `pots uninstall` (`command` is the one the person ran).
export const reviewText=command=>`${command} stopped because a file or folder in the install folder is not private to you, or it is a link, and it does not follow links. Next: if you made a link inside the install folder, delete the link itself (not the folder it points to), then run ${command} again. If you did not, send the Details to support.\nDetails: ${REVIEW}`;
// Progress lines go to the error stream, and only when a person is at the window: standard output (sentences and JSON) and captured runs stay as they were.
export const showProgress=text=>{if(process.stderr.isTTY||process.env.POTS_PROGRESS)process.stderr.write(text+'\n');};
export const UNINSTALL_ERRORS=["uninstall refused: linked or foreign path","uninstall refused: invalid installation root","uninstall refused: oversized ownership record","uninstall refused: inventory limit","private permission setup failed",REVIEW,"private recovery verification failed; moved files retained for local recovery","uninstall refused: installation ownership missing","uninstall refused: host registration ownership unavailable","uninstall refused: foreign registry entry","uninstall refused: unverified install file","uninstall registration failed; setup retained, rerun setup to repair","uninstall refused: invalid release ownership",BROKEN_RUNTIME,"uninstall requires Windows","uninstall refused: process ownership unavailable","uninstall refused: unverified recovery archive",DAMAGED,"uninstall usage: <installation-root> [--all] [--confirm-offline] [--keep-settings | --remove-settings] [--remove-api-key] [--keep-changed-files | --remove-changed-files] [--restore-advisor-line] [--remove-edited]"];
const MARKER={version:1,type:'omp-session-bridge-local'};
const ICON='pots.ico', RECORD='uninstall-record.json', RECORD_MAX=1048576, HELPER='uninstall.mjs';
export const HELPER_FILES=Object.freeze([HELPER,'clients.mjs','control.mjs','commands.mjs',ICON]);
// This build's own bytes for an installed helper file; the icon comes from icon.mjs (loaded only when present, so the copy of this file inside an install folder still runs on its own).
const helperBytes=async name=>{if(name!==ICON)return fs.readFile(path.join(path.dirname(fileURLToPath(import.meta.url)),name));try{return Buffer.from((await import('./icon.mjs')).ICON_BYTES);}catch(e){if(e.code==='ERR_MODULE_NOT_FOUND')return null;throw e;}};
// A helper copy whose bytes equal this build's own file is one Setup could have written (an earlier run that failed after copying it).
const ownHelper=async name=>{const bytes=await helperBytes(name);return bytes&&hash(bytes);};
const uuid='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// Everything the product writes that is not software. A cut-off write leaves `<name>.<uuid>.tmp`, and a cut-off watchdog start leaves its lock as `watchdog.lock.new-<uuid>` or `.dead-<uuid>`.
const lockFolder=`watchdog\\.lock(\\.(new|dead)-${uuid})?`,lockPattern=new RegExp(`^coordinator-resume/control/${lockFolder}$`);
// The lock files Pi on the Side makes in an install. Only these are judged as locks; any other file named *.lock is checked like every other file.
const ownLock=new RegExp(`^(setup\\.lock|connections/connections\\.lock|runtime/[^/]+/activate\\.lock|sessions/${uuid}/((supervisor|controller)-${uuid}|control/(command-${uuid}|trace-write|lane-events|lane-watch-gone))\\.lock)$`);
// Written with temp + rename (writeJson): a cut-off write leaves `<name>.<uuid>.tmp`.
const tmp=`\\.${uuid}\\.tmp`;
// Appended to, renamed or written in place: never a temp name.
const plainData=`pots\\.log(\\.1)?|credit-log\\.txt|connections/connections\\.json\\.bak[1-5]|coordinator-resume/handoff\\.md|coordinator-resume/control/(${lockFolder}/owner\\.json|disabled|wakeups-off|wakeups-on|launches\\.jsonl(\\.1|\\.tmp)?)|backups/\\d{8}T\\d{6}Z(-[0-9a-f]{6})?/[A-Za-z0-9][A-Za-z0-9._-]*|sessions/${uuid}/control/(bridge-trace\\.jsonl(\\.[12])?|lane-events\\.jsonl(\\.1)?|lane-watch\\.log(\\.1)?)`;
const jsonData=`coordinator-resume/control/state\\.json|credentials/controller\\.json|lane-starter/(settings\\.json|rules\\.md|credit\\.json|lanes/${uuid}/(record\\.json|rules\\.md|task\\.md|omp-overlay\\.yml))|connections/connections\\.json|lane-auto-close\\.json|auto-closed/[a-z][a-z0-9-]{0,31}\\.json|sessions/${uuid}/(config\\.json|launch\\.json|controller-${uuid}\\.json|(plans|receipts)/${uuid}\\.json|control/(${uuid}(\\.review)?\\.json|coordinator-active\\.json|dispatch-diagnostic\\.json|command-${uuid}(\\.receipt)?\\.json|(lane-watch(-state|-cursor|-recovery)?|lane-limits|lane-advisor|auto-close-request|auto-close-state|auto-closed|starting)\\.json))`;
// Staging folders of an interrupted update hold copies of release files only.
const stagedFile=`(release\\.json|NOTICE\\.md|SECURITY\\.md|package\\.json|(bin|src)/[A-Za-z0-9][A-Za-z0-9._-]*\\.mjs|extension/[A-Za-z0-9][A-Za-z0-9._-]*\\.(mjs|ts))`;
const dataPattern=new RegExp(`^(${plainData}|(${jsonData})(${tmp})?|(coordinator-resume/(config\\.json|resume-prompt\\.txt|claude-cloud-task\\.txt|chatgpt-cloud-task\\.txt|Disable-Resume\\.cmd|Run-Resume\\.vbs|ownership\\.json)|local-setup\\.json|uninstall-record\\.json|runtime/(managed-[0-9a-f-]+|current)/current\\.json|launchers/[a-z][a-z0-9-]{0,63}/launch-settings\\.json)${tmp}|launchers/[a-z][a-z0-9-]{0,63}/(Start-OMP\\.ps1|launch-settings\\.json)\\.[0-9a-f]{8}\\.tmp|runtime/(managed-[0-9a-f-]+|current)/staging/${uuid}/${stagedFile})$`);
const emptyDirs=new RegExp(`^(credentials|lane-starter|lane-starter/lanes|lane-starter/lanes/${uuid}|connections|launchers|launchers/[a-z][a-z0-9-]{0,63}|backups|backups/\\d{8}T\\d{6}Z(-[0-9a-f]{6})?|runtime|runtime/(managed-[0-9a-f-]+|current)(/(versions|staging(/${uuid}(/[A-Za-z0-9._/-]+)?)?))?|coordinator-resume|coordinator-resume/control(/disabled)?|coordinator-instructions|sessions|sessions/[0-9a-f-]+(/(plans|receipts|control))?)$`);
const hash=data=>crypto.createHash('sha256').update(data).digest('hex');
// The same digest, read as a stream: a Node copy is about 80 MB.
export async function fileHash(file){const digest=crypto.createHash('sha256');for await(const chunk of createReadStream(file))digest.update(chunk);return digest.digest('hex');}
export const installationId=root=>'PiOnTheSide-'+hash(path.resolve(root).toLowerCase()).slice(0,24);
// The scheduled task that keeps the wake-up watchdog running. Only a task that still carries the marker is ever removed.
export const resumeTaskName=root=>installationId(root)+'-Resume';
export const resumeTaskMark=root=>'Pi on the Side resume watchdog '+installationId(root);
const absent=async p=>{try{await fs.lstat(p);return false;}catch(e){if(e.code==='ENOENT')return true;throw e;}};
async function plain(p,dir=false){const s=await fs.lstat(p);if(s.isSymbolicLink()||!s[dir?'isDirectory':'isFile']())throw Error('uninstall refused: linked or foreign path');const real=await fs.realpath(p);if(real.toLowerCase()!==path.resolve(p).toLowerCase())throw Error('uninstall refused: linked or foreign path');return s;}
async function rootPath(root){if(typeof root!=='string'||!path.isAbsolute(root)||root!==path.resolve(root)||root.startsWith('\\\\')||root===path.parse(root).root)throw Error('uninstall refused: invalid installation root');let p=root;while(true){await plain(p,true);const next=path.dirname(p);if(next===p)break;p=next;}return root;}
async function json(p){const s=await plain(p);if(s.size>1048576)throw Error('uninstall refused: oversized ownership record');return JSON.parse(await fs.readFile(p,'utf8'));}
// A record that is not valid JSON (a cut-off write) is "damaged": Setup treats it as absent (lenient); uninstall says what to do.
const readRecord=async(root,lenient=false)=>{const file=path.join(root,RECORD);if(lenient&&await absent(file))return null;try{return await json(file);}catch(e){if(!(e instanceof SyntaxError))throw e;if(lenient)return null;throw Error(DAMAGED);}};
async function inventory(root){const files=[],dirs=[];let bytes=0;async function walk(dir){for(const entry of await fs.readdir(dir,{withFileTypes:true})){if(files.length+dirs.length>20000)throw Error('uninstall refused: inventory limit');const p=path.join(dir,entry.name),rel=path.relative(root,p).split(path.sep).join('/');if(rel===NODE_DIR)continue;/* The pause marker is data whatever it is; a link there is removed (never followed) by the removal itself. */if(rel==='coordinator-resume/control/disabled'&&entry.isSymbolicLink())continue;if(entry.isDirectory()){await plain(p,true);dirs.push(rel);await walk(p);}else{const stat=await plain(p);bytes+=stat.size;if(bytes>64*1048576)throw Error('uninstall refused: inventory limit');files.push({path:rel,sha256:hash(await fs.readFile(p))});}}}await walk(root);return {files:files.sort((a,b)=>a.path.localeCompare(b.path)),dirs:dirs.sort()};}
// Pi on the Side's own Node (downloaded): node/node-<version>/node.exe and the small node/checked.txt time stamp. It is left out of the inventory (a copy
// is about 80 MB) and proven here instead: a copy is Setup's only while its bytes are those the uninstall record lists for that folder (`digests`).
// `names` are the proven copy folders; `unknown` is everything else in there, which is never removed.
const NODE_DIR='node';
async function nodeCopies(root,digests={}){const base=path.join(root,NODE_DIR),names=[],unknown=[];if(await absent(base))return {names,unknown};await plain(base,true);
 for(const e of await fs.readdir(base,{withFileTypes:true})){
  if(e.name==='checked.txt'&&e.isFile()){await plain(path.join(base,e.name));continue;}
  const listed=`${NODE_DIR}/${e.name}${e.isDirectory()?'/':''}`;
  if(!e.isDirectory()||!/^node-\d+\.\d+\.\d+$/.test(e.name)){unknown.push(listed);continue;}
  const folder=path.join(base,e.name);await plain(folder,true);const inner=await fs.readdir(folder),file=path.join(folder,'node.exe');
  if(inner.some(n=>n!=='node.exe')){unknown.push(listed);continue;}
  if(inner.length){await plain(file);if(await fileHash(file)!==digests[e.name]){unknown.push(listed);continue;}}
  names.push(e.name);}
 return {names,unknown};}
// Only the proven copies are removed, then the empty node folder; a copy that is still running keeps its folder and stops the removal.
async function removeNodeCopies(root,digests){for(const name of (await nodeCopies(root,digests)).names){const folder=path.join(root,NODE_DIR,name);await fs.rm(path.join(folder,'node.exe'),{force:true});await fs.rmdir(folder);}await fs.rm(path.join(root,NODE_DIR,'checked.txt'),{force:true});if(!await absent(path.join(root,NODE_DIR)))await fs.rmdir(path.join(root,NODE_DIR));}
const safeRelative=p=>typeof p==='string'&&p&&!p.includes('\\')&&!p.startsWith('/')&&p.split('/').every(x=>x&&x!=='.'&&x!=='..');
// Any runtime-shaped name: the hash recorded in release.json / runtime-files.json (checked by the callers) is what binds a file, so a release that adds or drops a runtime file never needs a change here.
const softwareName=p=>/^(NOTICE\.md|SECURITY\.md|package\.json|(bin|src)\/[A-Za-z0-9][A-Za-z0-9._-]*\.mjs|extension\/[A-Za-z0-9][A-Za-z0-9._-]*\.(mjs|ts))$/.test(p);

// ---- The one place that runs powershell.exe and icacls.exe ----
// Every Windows helper call goes through here, so a failure always says WHAT failed: the step in plain words (the message,
// for beginners) and the technical cause under `detail` (timed out, too much output, or the script's own text, trimmed).
// `pots install` and `pots uninstall` read a failure through `report()` (setup.mjs cannot import this standalone file: the MCP bundle ships without it).
export class HelperFailure extends Error{constructor(plain,detail,kind){super(plain);this.name='HelperFailure';this.kind=kind;this.detail=detail;}report(){return `${this.message}\nDetails: ${this.detail}`;}}
// Windows PowerShell wraps what it writes to stderr in CLIXML when stdout is redirected; keep only the error text.
const stderrText=t=>{const s=String(t??'');if(!s.startsWith('#< CLIXML'))return s;return [...s.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map(m=>m[1]).join(' ').replace(/_x[0-9A-Fa-f]{4}_/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&amp;/g,'&');};
const clip=(t,n=300)=>{const s=String(t??'').replace(/\s+/g,' ').trim();return s.length>n?s.slice(0,n)+'...':s;};
export function runWindowsHelper(step,exe,args,{env=process.env,timeout=60000,maxBuffer=1048576,exec=execFile}={}){
 return new Promise((resolve,reject)=>{
  const bad=(kind,plain,detail)=>reject(new HelperFailure(plain,`${step}: ${detail}`,kind));
  try{exec(exe,args,{env,windowsHide:true,shell:false,timeout,maxBuffer},(e,out,err)=>{
   if(!e)return resolve(String(out).trim());
   if(e.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')return bad('output',`Windows returned more text than Setup can read when it tried to ${step}.`,`more than ${maxBuffer} bytes of output`);
   if(e.killed){const s=Math.max(1,Math.round(timeout/1000));return bad('timeout',`Windows did not finish within ${s} second${s===1?'':'s'} when Setup tried to ${step}.`,`no answer within ${timeout} ms`);}
   if(typeof e.code==='number')return bad('script',`Windows reported a problem when Setup tried to ${step}.`,`exit code ${e.code}: ${clip(stderrText(err))||clip(out)||'no message'}`);
   bad('start',`Setup could not start the Windows helper to ${step}.`,`${e.code||'error'}: ${clip(e.message)}`);
  });}catch(e){bad('start',`Setup could not start the Windows helper to ${step}.`,`${e&&e.code||'error'}: ${clip(e&&e.message)}`);}
 });
}
// The Windows folder's own Windows PowerShell 5.1, never a bare name and never PowerShell 7 (which cannot open the Windows credential store).
export const powerShellExe=system=>path.join(system,'System32/WindowsPowerShell/v1.0/powershell.exe');
// Its environment with its own modules only. The inherited PSModulePath is dropped however its name is spelled: of two
// spellings Node hands a child the first in sort order, so PSMODULEPATH would beat the PSModulePath set here.
export const powerShellEnv=(env,exe)=>({...Object.fromEntries(Object.entries(env).filter(([name])=>name.toUpperCase()!=='PSMODULEPATH')),PSModulePath:path.join(path.dirname(exe),'Modules')});
export function runPowerShell(step,script,{env=process.env,system=env.SystemRoot||env.SYSTEMROOT,timeout=60000,maxBuffer=1048576,exec}={}){
 if(!system)return Promise.reject(new HelperFailure(`Setup could not find the Windows folder it needs to ${step}.`,`${step}: SystemRoot is not set`,'start'));
 const exe=powerShellExe(system);
 // Windows PowerShell 5 must load its own OS modules, not inherited PowerShell 7 modules. This child-only environment change
 // does not alter any ACL policy. Progress output would only add noise to stderr.
 return runWindowsHelper(step,exe,['-NoProfile','-NonInteractive','-Command',"$ProgressPreference='SilentlyContinue';"+script],{env:powerShellEnv(env,exe),timeout,maxBuffer,exec});
}
const psRun=(script,env={},timeout=60000,step='show a Windows window',options={})=>runPowerShell(step,script,{env:{...process.env,...env},timeout,...options});
const answer=(step,out)=>{try{return JSON.parse(out);}catch{throw new HelperFailure(`Windows gave an answer Setup could not read when it tried to ${step}.`,`${step}: not valid JSON: ${clip(out)}`,'script');}};
const registryBase='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\';
export function windowsRegistry({exec}={}){const run=(script,env,timeout,step)=>psRun(script,env,timeout,step,{exec});return {
 // Every value Setup writes is returned, so an uninstall that has to stop can write the same entry back.
 async read(id){const step='look up this install in Installed apps';return answer(step,await run("$ErrorActionPreference='Stop';$p=$env:PI_UNINSTALL_KEY;if(Test-Path -LiteralPath $p){$v=Get-ItemProperty -LiteralPath $p;@{root=$v.PiOwnedRoot;command=$v.UninstallString;name=$v.DisplayName;version=$v.DisplayVersion;publisher=$v.Publisher;location=$v.InstallLocation;icon=$v.DisplayIcon}|ConvertTo-Json -Compress}else{'null'}",{PI_UNINSTALL_KEY:registryBase+id},20000,step));},
 async list(){const step='list the installs in Installed apps';return answer(step,await run("$ErrorActionPreference='Stop';@{roots=@(Get-ChildItem -LiteralPath $env:PI_UNINSTALL_BASE -ErrorAction SilentlyContinue|Where-Object{$_.PSChildName -like 'PiOnTheSide-*'}|ForEach-Object{(Get-ItemProperty -LiteralPath $_.PSPath).PiOwnedRoot})}|ConvertTo-Json -Compress",{PI_UNINSTALL_BASE:registryBase.slice(0,-1)},20000,step)).roots;},
 async write(id,entry){await run("$ErrorActionPreference='Stop';$p=$env:PI_UNINSTALL_KEY;$e=$env:PI_UNINSTALL_ENTRY|ConvertFrom-Json;[void](New-Item -Path $p -Force);foreach($n in @('DisplayName','DisplayVersion','Publisher','InstallLocation','UninstallString','PiOwnedRoot','DisplayIcon')){if($null -ne $e.$n){[void](New-ItemProperty -LiteralPath $p -Name $n -Value $e.$n -PropertyType String -Force)}else{Remove-ItemProperty -LiteralPath $p -Name $n -ErrorAction SilentlyContinue}};foreach($n in @('NoModify','NoRepair')){[void](New-ItemProperty -LiteralPath $p -Name $n -Value 1 -PropertyType DWord -Force)}",{PI_UNINSTALL_KEY:registryBase+id,PI_UNINSTALL_ENTRY:JSON.stringify(entry)},20000,'add this install to Installed apps');},
 async remove(id){await run("$ErrorActionPreference='Stop';if(Test-Path -LiteralPath $env:PI_UNINSTALL_KEY){Remove-Item -LiteralPath $env:PI_UNINSTALL_KEY}",{PI_UNINSTALL_KEY:registryBase+id},20000,'remove an install from Installed apps');}
};}
// Asks the process scan only for the process ids under the given folders (a few bytes back), never for every command line.
export function windowsProcessFinder({exec}={}){return async function processes(roots){
 if(!Array.isArray(roots)||!roots.length||roots.some(r=>typeof r!=='string'||!r))throw Error('uninstall refused: process ownership unavailable');
 const step='check which programs are running from an install folder';
 return answer(step,await psRun("$ErrorActionPreference='Stop';$r=ConvertFrom-Json -InputObject $env:PI_UNINSTALL_ROOTS;$all=@(Get-CimInstance Win32_Process);$shells=@{};$id=[int]$env:PI_UNINSTALL_PID;for($i=0;$i -lt 16 -and $id;$i++){$a=$all|Where-Object{$_.ProcessId -eq $id}|Select-Object -First 1;if(!$a){break};if($a.Name -notin @('node.exe','omp.exe')){$shells[[int]$id]=$true};$id=[int]$a.ParentProcessId};@{pids=@($all|Where-Object{$p=$_;if($p.ProcessId -eq [int]$env:PI_UNINSTALL_PID -or $shells[[int]$p.ProcessId]){return $false};if($p.Name -in @('node.exe','omp.exe') -and !$p.CommandLine){return $true};foreach($root in $r){if(($p.ExecutablePath -and $p.ExecutablePath.StartsWith($root+'\\',[StringComparison]::OrdinalIgnoreCase)) -or ($p.CommandLine -and $p.CommandLine.Replace('/','\\').IndexOf($root+'\\',[StringComparison]::OrdinalIgnoreCase) -ge 0)){return $true}};return $false}|ForEach-Object{$_.ProcessId})}|ConvertTo-Json -Compress",{PI_UNINSTALL_ROOTS:JSON.stringify(roots),PI_UNINSTALL_PID:String(process.pid)},60000,step,{exec})).pids;
};}
const processes=windowsProcessFinder();
const fail=message=>{throw Error(message);};
export function windowsPermissions(env = process.env) {
  const system = env.SystemRoot || env.SYSTEMROOT;
  const ps = system && path.join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const icacls = system && path.join(system, 'System32/icacls.exe');
  const inspect = async file => {
    if (!ps || !icacls) fail('private permission setup failed');
    const script = "$ErrorActionPreference='Stop';$s=[Security.Principal.WindowsIdentity]::GetCurrent().User;$a=Get-Acl -LiteralPath $env:OMP_BRIDGE_ACL_TARGET;@{sid=$s.Value;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;protected=$a.AreAccessRulesProtected;rules=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object{@{sid=$_.IdentityReference.Value;allow=($_.AccessControlType -eq 'Allow');full=($_.FileSystemRights -eq 'FullControl')}})}|ConvertTo-Json -Depth 4 -Compress";
    const out = await runPowerShell('check who may open a private Setup folder', script, { env: { ...env, OMP_BRIDGE_ACL_TARGET: file }, system });
    try { return JSON.parse(out); } catch { fail('private permission setup failed'); }
  };
  const verify = async (file, protectedRequired = true) => {
    const a = await inspect(file);
    if (a.owner !== a.sid || (protectedRequired && !a.protected) || !Array.isArray(a.rules) || a.rules.length !== 1 ||
      a.rules.some(r => r.sid !== a.sid || !r.allow || !r.full)) fail(REVIEW);
    return a.sid;
  };
  return {
    verify,
    async verifyTree(root) {
      await plain(root, true);
      // Each folder is listed on its own, so a link is seen but never followed. Only the pause marker may be a link: Setup and uninstall never open it.
      const pause = path.join(root, 'coordinator-resume', 'control', 'disabled').toLowerCase();
      const walk = async folder => {
        for (const row of await fs.readdir(folder, { withFileTypes: true })) {
          const file = path.join(folder, row.name);
          if (row.isSymbolicLink()) { if (file.toLowerCase() === pause) continue; fail(REVIEW); }
          if (row.isDirectory()) await walk(file);
        }
      };
      try { await walk(root); } catch { fail(REVIEW); }
      const script = "$ErrorActionPreference='Stop';$s=[Security.Principal.WindowsIdentity]::GetCurrent().User;$skip=Join-Path $env:OMP_BRIDGE_ACL_TARGET 'coordinator-resume\\control\\disabled';$todo=New-Object System.Collections.Stack;$todo.Push((Get-Item -LiteralPath $env:OMP_BRIDGE_ACL_TARGET -Force));while($todo.Count){$f=$todo.Pop();if($f.Attributes -band [IO.FileAttributes]::ReparsePoint){if($f.FullName -ieq $skip){continue};throw 'linked'};$a=Get-Acl -LiteralPath $f.FullName;$r=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));if($r.Count -ne 1 -or $r[0].IdentityReference -ne $s -or $r[0].AccessControlType -ne 'Allow' -or $r[0].FileSystemRights -ne 'FullControl'){throw 'access'};if($f.PSIsContainer){foreach($c in @(Get-ChildItem -LiteralPath $f.FullName -Force)){$todo.Push($c)}}};'verified'";
      // A helper that could not run says so (timeout, too much output); only the script's own refusal means the folders need review.
      let out;
      try { out = await runPowerShell('check the private permissions of every file in a Setup folder', script, { env: { ...env, OMP_BRIDGE_ACL_TARGET: root }, system, timeout: 180000 }); }
      catch (error) { if (error instanceof HelperFailure && error.kind !== 'script') throw error; fail(REVIEW); }
      if (out !== 'verified') fail(REVIEW);
    },
    async protect(file, directory) {
      await plain(file, directory);
      const a = await inspect(file);
      // Called only for paths this invocation just created. Elevated Windows
      // tokens may create them with Administrators as owner; assign this user's
      // SID without touching SACLs. Existing paths use verify, never this repair.
      if (a.owner !== a.sid) await runWindowsHelper('give this user ownership of a private Setup folder', icacls, [file, '/setowner', `*${a.sid}`], { env });
      await runWindowsHelper('restrict a private Setup folder to this user', icacls, [file, '/inheritance:r', '/grant:r', `*${a.sid}:${directory ? '(OI)(CI)F' : 'F'}`], { env });
      await verify(file);
    },
  };
}


// A move that is refused changes nothing; a move that has to be undone (a later step said no) goes back by the same rename, and a copy that cannot be put back is named.
async function putBack(target,root,permissions){try{await fs.rename(target,root);}catch{throw Object.assign(Error('private recovery verification failed; moved files retained for local recovery'),{recovery:target});}await permissions.verifyTree(root);await fs.rmdir(path.dirname(target)).catch(()=>{});}
async function recover(root,permissions) {
 await permissions.verify(root);await permissions.verifyTree(root);
 const base=path.join(path.dirname(root),'Pi on the Side Recovery');
 if(await absent(base)){await fs.mkdir(base);await permissions.protect(base,true);}else{await plain(base,true);await permissions.verify(base);}
 const container=path.join(base,installationId(root)+'-'+crypto.randomUUID());await fs.mkdir(container);await permissions.protect(container,true);await permissions.verifyTree(container);
 const target=path.join(container,'installation');
 try {await fs.rename(root,target);await permissions.verify(target);await permissions.verifyTree(target);await permissions.verifyTree(container);}
 catch(e) {if(!await absent(target)&&await absent(root))await putBack(target,root,permissions);else if(await absent(target))await fs.rmdir(container).catch(()=>{});throw e;}
 return target;
}

// Claude Code, Claude Desktop and Codex (the ChatGPT desktop app reads Codex's file) each keep a Pi on the Side entry in a settings file of their own, and each has its own removal step below.
// A step edits only that file, needs neither the assistant's program nor its app, and cuts out only our entry: every other byte stays, so the file keeps its encoding and line endings.
// Only an assistant that the install record names is ever looked at.
function referencesRoot(value,root){if(typeof value==='string')return new RegExp(root.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?=[\\\\/"\']|$)').test(value.toLowerCase());return value&&typeof value==='object'&&Object.values(value).some(v=>referencesRoot(v,root));}
// What in our entry is not what Setup wrote, by name only ('' when nothing): a value in it may be a secret.
const entryDiffers=(entry,command,root)=>[entry?.type!=='stdio'&&'its type',entry?.command!==command&&'the program it starts (command)',!(Array.isArray(entry?.args)&&entry.args.some(p=>typeof p==='string'&&p.startsWith(root+path.sep)))&&'its arguments (args)',entry?.env?.OMP_BRIDGE_STATE!==path.join(root,'connections')&&'its OMP_BRIDGE_STATE setting'].filter(Boolean).join(', ');
const ownsEntry=(entry,record,root)=>Boolean(entry)&&!entryDiffers(entry,record.nodeExecutable,root);
export function claudeIntegration({home=os.homedir(),env=process.env}={}){const file=claudeLocations({home,env}).json;return {
 // Where Claude Code keeps its user entry (CLAUDE_CONFIG_DIR moves it), found the way clients.mjs finds it. Setup records this path, and the removal edits that file directly.
 file,
 // Read only, with the installer's own parser: Setup checks with it that the entry is ours. Claude Code rewrites this file itself and it grows with its history: allow the size the installer's own reader allows.
 async read(){if(await absent(file))return null;const s=await plain(file);if(s.size>MAX_BYTES)throw Error('uninstall refused: host registration ownership unavailable');return parseJson(await fs.readFile(file)).value.mcpServers?.['omp-session-bridge']??null;},
};}
// This install's own record; any other one is refused.
async function ownRecord(root){await rootPath(root);const record=await json(path.join(root,RECORD));if(record.root!==root||record.id!==installationId(root)||record.type!=='pi-on-the-side-uninstall')throw Error('uninstall refused: installation ownership missing');return record;}
const saveRecord=(root,record)=>writeJson(path.join(root,RECORD),record,false,undefined,RECORD_MAX);
// What a run saw was missing and then wrote itself (`createdFile`, `createdServers`): once proven it is never dropped, and nothing else is claimed.
const created=(...from)=>Object.fromEntries(['createdFile','createdServers'].filter(key=>from.some(one=>one?.[key]===true)).map(key=>[key,true]));
export async function trackClaudeCode(root,exe,integration=claudeIntegration(),made={}){
 const record=await ownRecord(root);await plain(exe);
 // Setup added the entry, so its file is recorded even when it cannot be read back now. `made.left`: the connection was given up, but something of Setup's may still be in the file.
 let entry;try{entry=await integration.read();}catch{/* recorded anyway */}
 if(entry!==undefined&&!made.left&&!ownsEntry(entry,record,root))throw Error('uninstall refused: host registration ownership unavailable');
 // One spot per settings file an install wrote, so an earlier one (CLAUDE_CONFIG_DIR changed since) stays recorded. `command` is the node program in that entry. A 1.0.22 record names no file.
 const {file}=integration,old=record.claudeCode,spots=old?.file?[old,...old.earlier??[]]:[],here=spot=>spot.file.toLowerCase()===file.toLowerCase();
 const earlier=spots.filter(spot=>!here(spot)).map(spot=>({file:spot.file,command:spot.command,...created(spot)}));
 record.claudeCode={exe,file,command:entry?.command??record.nodeExecutable,...created(spots.find(here),made),...(earlier.length?{earlier}:{})};
 await saveRecord(root,record);return {tracked:true,host:'Claude Code',scope:'user'};
}
// For a run that did not connect Claude Code: a 1.0.22 record names no settings file (and no Claude Code at all when it could not read that file back). The file Claude Code reads now is written in, only when our entry (with whichever node program) is really there. A record that names a file needs nothing, so no settings file is read for it.
export async function completeClaudeCode(root,integration){
 if(await absent(path.join(root,RECORD)))return;
 const record=await ownRecord(root);if(record.claudeCode?.file)return;
 const entry=await integration.read().catch(()=>null);
 if(!ownsEntry(entry,{nodeExecutable:entry?.command},root))return;
 record.claudeCode={...record.claudeCode,file:integration.file,command:entry.command};await saveRecord(root,record);
}

// Registrations the installer made in the assistant apps outside its own folder (Claude Desktop config entry, a
// Codex config block, the Claude skill file). Only what is recorded here is ever removed, and only while it is still
// exactly ours; an entry someone changed since stops the uninstall, which keeps it and names it.
const ASSISTANT_KINDS=['claude-desktop','codex','claude-skill','pots-command'];
export async function trackAssistants(root,rows,folders=[]){
 const record=await ownRecord(root);
 // Folders that did not exist before Setup made them: uninstall removes each one again while it is empty.
 const dirs=[...new Set([...record.createdDirs??[],...folders])].filter(dir=>typeof dir==='string'&&path.isAbsolute(dir));if(dirs.length)record.createdDirs=dirs;
 if(!Array.isArray(rows)||rows.length>16||rows.some(r=>!r||!ASSISTANT_KINDS.includes(r.kind)||typeof r.file!=='string'||!path.isAbsolute(r.file)||(['claude-skill','pots-command'].includes(r.kind)&&!/^[0-9a-f]{64}$/.test(r.sha256))||(r.kind==='codex'&&r.sha256!==undefined&&!/^[0-9a-f]{64}$/.test(r.sha256))))throw Error('uninstall refused: host registration ownership unavailable');
 // One row per assistant and file, this run's first (client-state.mjs reads the first Codex row): a file an earlier run wrote stays recorded, and what a run created there is never dropped.
 const kept=new Map(),before=(Array.isArray(record.assistants)?record.assistants:[]).filter(r=>r&&ASSISTANT_KINDS.includes(r.kind)&&typeof r.file==='string');
 for(const r of [...rows,...before]){const key=r.kind+'\0'+r.file.toLowerCase(),now=kept.get(key);kept.set(key,{kind:r.kind,file:r.file,...(r.sha256?{sha256:r.sha256}:{}),...now,...created(now,r)});}
 record.assistants=[...kept.values()];
 await saveRecord(root,record);return {tracked:rows.length};
}
// The marker lines Setup writes around its block in Codex's config.toml (the text after the name may differ between versions).
const BLOCK_BEGIN=/^[ \t]*# BEGIN Pi on the Side \(omp-session-bridge\)[^\r\n]*/gm,BLOCK_END=/^[ \t]*# END Pi on the Side \(omp-session-bridge\)[^\r\n]*/gm;
// Our server name used as a table or key name anywhere else in config.toml: an entry the markers do not vouch for.
const STRAY=/^[ \t]*(?:\[{0,2}[ \t]*mcp_servers[ \t]*\.[ \t]*(["']?)omp-session-bridge\1[ \t]*[\].=]|mcp_servers[ \t]*=.*[{,][ \t]*(["']?)omp-session-bridge\2[ \t]*[.=]|(["']?)omp-session-bridge\3[ \t]*[.=])/m;
const BAD='uninstall refused: unverified install file',CHANGED='uninstall refused: host registration ownership unavailable';
// A recorded settings file that cannot be read, understood or written is `unusable`; one whose entry is no longer exactly what Setup wrote is `changed`. Both carry the file and the assistant's name, which the sentence the person sees names.
const settingsError=(file,label,changed=false)=>Object.assign(Error(changed?CHANGED:BAD),{file,label,changed});
const unusable=(file,label)=>`Pi on the Side could not read or change ${file}${label?` (${label})`:''}, which it needs to remove.`,UNUSABLE_NEXT='Next: make sure that file can be opened and edited, or remove the "omp-session-bridge" entry from it yourself (keep the rest of the file), then run pots uninstall again.';
const changedText=(file,label,differs)=>`${differs?`The "omp-session-bridge" entry in ${file} (${label}) differs from what Pi on the Side wrote: ${differs}. It`:`The "omp-session-bridge" entry in ${file} (${label})`} was changed after Pi on the Side set it up, so it was kept as it is.`,CHANGED_NEXT='Next: run pots uninstall again and answer yes when it asks, or add --remove-edited (a copy of the entry is saved first). Or delete that entry yourself (keep the rest of the file), then run pots uninstall again.';
// An entry that cannot be cut out, or that is another install's, is never offered for removal, so only a way that works is advised.
const changedNext=e=>e.stuck?`Next: ${e.stuck==='elsewhere'?'remove that other install first (Settings > Apps > Installed apps), or delete the entry yourself':'delete that entry yourself'} (keep the rest of the file), then run pots uninstall again.`:CHANGED_NEXT;
// What is said about a file that stops the removal. A whole file Setup wrote (the Claude instructions, the pots command) holds no settings entry.
const fileAdvice=e=>e.what?[`Pi on the Side could not read or delete ${e.file} (${e.what}), which it needs to remove.`,'Next: make sure it is a file that can be opened and deleted, or move it away yourself, then run pots uninstall again.']:[unusable(e.file,e.label),UNUSABLE_NEXT];
const checkAssistants=rows=>{if(!Array.isArray(rows)||rows.length>16||rows.some(row=>!row||!ASSISTANT_KINDS.includes(row.kind)||typeof row.file!=='string'||!path.isAbsolute(row.file)))throw Error('uninstall refused: unverified install file');};
// Puts a file back as it was. An edited file (`written` is what this uninstall wrote) gets its old bytes back only while it still holds exactly what was written; a deleted file is written again only while nothing has taken its place. Anything else is somebody else's change and is never overwritten.
async function restoreFile(file,original,written){
 if(await absent(file)){if(written)throw Error(BAD);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,original,{flag:'wx'});return;}
 const now=await fs.readFile(file);if(now.equals(original))return;
 if(!written||!now.equals(written))throw Error(BAD);
 await replaceFile(file,original,written);
}
// One file replaced in one step (`bytes` null: deleted): the new bytes are written next to it and flushed, then renamed over it. Either change is retried for a moment, since a virus scanner or an assistant may have the file open. `expected` is what the file must still hold at that point. No temp file is left behind.
const retried=async change=>{for(let n=0;;n++)try{return await change();}catch(e){if(n>=40||!['EPERM','EACCES','EBUSY'].includes(e.code))throw e;await new Promise(resolve=>setTimeout(resolve,50));}};
async function replaceFile(file,bytes,expected){
 const unchanged=async()=>{if(!(await fs.readFile(file)).equals(expected))throw Error(BAD);};
 if(bytes===null){await unchanged();return retried(()=>fs.unlink(file));}
 const temp=file+'.'+crypto.randomBytes(4).toString('hex')+'.tmp',handle=await fs.open(temp,'wx',0o600);
 try{
  try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
  await unchanged();
  return await retried(()=>fs.rename(temp,file));
 }catch(e){await fs.rm(temp,{force:true}).catch(()=>{});throw e;}
}

// ---- Cutting our entry out of a settings file. The cut is made on the file's own bytes: what comes before and after it is copied unchanged, so the encoding, line endings, spacing and key order stay as they were.
// Measures the members of the JSON object that opens at s[open]. `s` holds one character per byte, and the file is already known to be valid JSON.
function members(s,open){
 let i=open+1;const out=[],end=()=>{if(i>=s.length)throw Error('json');},ws=()=>{while(i<s.length&&' \t\r\n'.includes(s[i]))i++;};
 const str=()=>{i++;while(s[i]!=='"'){end();if(s[i]==='\\')i++;i++;}i++;};
 const skip=()=>{end();if(s[i]==='"')return str();if(s[i]==='{'||s[i]==='['){for(let depth=0;;){end();const c=s[i];if(c==='"'){str();continue;}if(c==='{'||c==='[')depth++;else if(c==='}'||c===']')depth--;i++;if(!depth)return;}}while(i<s.length&&!',}] \t\r\n'.includes(s[i]))i++;};
 for(ws();s[i]!=='}';ws()){end();const from=i;str();const key=JSON.parse(s.slice(from,i));ws();i++;ws();const valueFrom=i;skip();out.push({key,from,valueFrom,to:i});ws();if(s[i]===',')i++;}
 return {open,close:i,members:out};
}
// The bytes without one member of the JSON object that opens at byte `open`: the member with one neighbouring comma and the spacing up to its neighbour, or, when it is the only member, everything between the braces (an empty {} is left).
function cutMember(bytes,open,key){
 const list=members(bytes.toString('latin1'),open),all=list.members,hits=all.filter(m=>m.key===key);if(hits.length!==1)throw Error('member');
 const at=all.indexOf(hits[0]),last=at===all.length-1,only=all.length===1;
 return Buffer.concat([bytes.subarray(0,only?list.open+1:last?all[at-1].to:hits[0].from),bytes.subarray(only?list.close:last?hits[0].to:all[at+1].from)]);
}
// The file without what Setup put there (null: nothing to change). Our entry goes. `made` is what the record proves Setup created: an empty mcpServers it created goes too, and a file it created is deleted (next: null) once nothing at all is left in it.
// Proof that only that went: what is left is valid JSON and equals the old document without it.
function cutJson(bytes,made){
 const value=parseJson(bytes).value,servers=value.mcpServers;
 if(servers!==undefined&&(!servers||typeof servers!=='object'||Array.isArray(servers)))throw Error('mcpServers invalid');
 const ours=servers!==undefined&&Object.hasOwn(servers,'omp-session-bridge'),entry=ours?servers['omp-session-bridge']:undefined;
 let next=bytes;
 if(ours){
  const s=bytes.toString('latin1'),holder=members(s,s.indexOf('{')).members.filter(m=>m.key==='mcpServers');
  if(holder.length!==1||s[holder[0].valueFrom]!=='{')throw Error('mcpServers');
  next=cutMember(bytes,holder[0].valueFrom,'omp-session-bridge');delete servers['omp-session-bridge'];
 }
 if(made.createdServers===true&&servers&&!Object.keys(servers).length){next=cutMember(next,next.indexOf('{'),'mcpServers');delete value.mcpServers;}
 const empty=made.createdFile===true&&!Object.keys(value).length;
 if(next===bytes&&!empty)return null;
 if(!isDeepStrictEqual(parseJson(next).value,value))throw Error('cut');
 return {entry,next:empty?null:next};
}
// Our tables taken out of config.toml when the marker lines no longer vouch for them (only when the person said to remove the changed entry):
// each [mcp_servers.omp-session-bridge...] table up to the next other table, and any marker line left. A file that cannot be followed line by
// line (multi-line strings, or our name written some other way) is left alone.
const OUR_TABLE=/^[ \t]*\[\[?[ \t]*mcp_servers[ \t]*\.[ \t]*(["']?)omp-session-bridge\1[ \t]*[\].]/,MARKER_LINE=/^[ \t]*# (BEGIN|END) Pi on the Side \(omp-session-bridge\)/;
function cutTables(bytes,made){
 const text=bytes.toString('latin1'),kept=[],taken=[];let ours=false,open=0,held=[];
 if(!/"""|'''/.test(text))for(const line of text.match(/[^\n]*\n|[^\n]+$/g)??[]){
  if(!open&&/^[ \t]*\[/.test(line))ours=OUR_TABLE.test(line);
  if(MARKER_LINE.test(line))taken.push(line);
  else if(!ours){kept.push(...held,line);held=[];}
  else if(/^[ \t]*(#.*)?\r?\n?$/.test(line))held.push(line);/* blank or comment: ours only if more of our table follows */
  else{taken.push(...held,line);held=[];}
  const bare=line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g,'').replace(/#.*/,'');open+=bare.split(/[[{]/).length-bare.split(/[\]}]/).length;
 }
 const next=[...kept,...held].join('');
 if(!taken.length||STRAY.test(next))throw Error('cut');
 const left=Buffer.from(next,'latin1');
 return {entry:Buffer.from(taken.join(''),'latin1'),next:made.createdFile===true&&!left.toString('utf8').trim()?null:left};
}
// The block Setup wrote into config.toml: from its BEGIN line to its END line, with the line break after it and the one empty line Setup puts in front of it. `entry` is the block as Setup wrote it (line breaks as \n). Markers that are missing or doubled, or our name left outside the block, mean someone changed it.
// A file the record proves Setup created is deleted (next: null) once only blank space is left in it.
function cutBlock(bytes,made){
 if(!Buffer.from(bytes.toString('utf8'),'utf8').equals(bytes))throw Error('not utf-8');
 const text=bytes.toString('latin1'),begin=[...text.matchAll(BLOCK_BEGIN)],end=[...text.matchAll(BLOCK_END)],changed=differs=>Object.assign(Error('changed'),{changed:true,differs});
 const emptied=left=>made.createdFile===true&&!left.toString('utf8').trim();
 if(!begin.length&&!end.length){if(STRAY.test(text))throw changed('the marker lines around it are gone');return emptied(bytes)?{next:null}:null;}
 if(begin.length!==1||end.length!==1||end[0].index<begin[0].index)throw changed('a marker line around it is missing or doubled');
 const from=begin[0].index,after=end[0].index+end[0][0].length;let to=after;if(text[to]==='\r')to++;if(text[to]==='\n')to++;
 const blank=/(?:^|\n)(\r?\n)$/.exec(text.slice(0,from)),start=blank?from-blank[1].length:from;
 const next=Buffer.concat([bytes.subarray(0,start),bytes.subarray(to)]);
 if(STRAY.test(next.toString('latin1')))throw changed('there is a second omp-session-bridge entry outside the marked lines');
 return {entry:Buffer.from(text.slice(from,after).replace(/\r\n/g,'\n'),'latin1'),next:emptied(next)?null:next};
}

// ---- One removal step per assistant. Each reads its own file afresh and returns what it would write (null: nothing of ours is there). None of them writes.
// The bytes of one settings file; null when there is no such file. A link, a file over the installer's size limit or any read error makes it unusable.
async function readSettings(file,label){
 try{if(await absent(file))return null;const s=await plain(file);if(s.size>MAX_BYTES)throw Error('too large');return await fs.readFile(file);}
 catch{throw settingsError(file,label);}
}
// `cut` finds our entry and the file without it (no `entry`: only an empty leftover Setup created); `differs` names what in the entry is not as Setup
// wrote it. A changed entry is cut only when the person said so (`edited`), and `removed` then holds what is taken out, so it can be saved first.
// A changed entry that points into another listed install is that install's: it is never cut.
async function settingsEdit(root,file,label,cut,differs,deps){
 const bytes=await readSettings(file,label);if(bytes===null)return null;
 let found;try{found=cut(bytes);}catch(e){throw Object.assign(settingsError(file,label,e.changed===true),{differs:e.differs,stuck:e.stuck});}
 if(!found)return null;
 const what=found.differs??(found.entry===undefined?'':differs(found.entry));
 const points=Buffer.isBuffer(found.entry)?found.entry.toString('utf8').replace(/\\\\/g,'\\'):found.entry;
 const other=what&&!referencesRoot(points,root)?(await listedRoots(deps).catch(()=>[])).find(one=>!same(one,root)&&referencesRoot(points,one)):undefined;
 if(other)throw Object.assign(settingsError(file,label,true),{differs:`${what}, and it points to the Pi on the Side install in ${other}`,stuck:'elsewhere'});
 if(what&&!deps.edited)throw Object.assign(settingsError(file,label,true),{differs:what});
 return {file,label,original:bytes,next:found.next,ours:found.entry!==undefined,...(what?{differs:what,removed:Buffer.isBuffer(found.entry)?found.entry:Buffer.from(JSON.stringify({'omp-session-bridge':found.entry},null,2)+'\n')}:{})};
}
// Claude Code (command line and desktop): the user entry under mcpServers in .claude.json. This is the entry `claude mcp add --scope user` writes (clients.mjs addVector); removing it needs no Claude Code program.
// One `spot` per settings file an install wrote, with what Setup created there. A 1.0.22 record names no file: it is the one Claude Code reads now.
const claudeSpots=record=>record.claudeCode?[record.claudeCode,...record.claudeCode.earlier??[]]:[];
const planClaudeCode=(root,record,deps,spot)=>settingsEdit(root,spot.file??deps.integration?.file,'Claude Code',bytes=>cutJson(bytes,spot),entry=>entryDiffers(entry,spot.command??record.nodeExecutable,root),deps);
// Claude Desktop: the same entry in the claude_desktop_config.json the install recorded.
const elsewhere=(value,root)=>referencesRoot(value,root)?'':'nothing in it points to this install';
const planClaudeDesktop=(root,row,deps)=>settingsEdit(root,row.file,'Claude Desktop',bytes=>cutJson(bytes,row),entry=>elsewhere(entry,root),deps);
// Codex (command line) and the ChatGPT desktop app share config.toml: the block between Setup's two marker lines, exactly as Setup wrote it.
// Whether a changed block can still be taken out is judged even without a yes, so that only advice which works is given.
const planCodex=(root,row,deps)=>settingsEdit(root,row.file,'Codex and the ChatGPT desktop app',bytes=>{try{return cutBlock(bytes,row);}catch(e){if(!e.changed)throw e;let tables;try{tables=cutTables(bytes,row);}catch{throw Object.assign(e,{differs:`${e.differs}, and it cannot be taken out safely`,stuck:'uncuttable'});}if(!deps.edited)throw e;return {...tables,differs:e.differs};}},
 block=>row.sha256&&hash(block)!==row.sha256?'the lines between the Pi on the Side marker lines':elsewhere(block.toString('utf8').replace(/\\\\/g,'\\'),root),deps);
// Everything that would be written, judged without writing. Only the assistants the install record names are looked at: a PC set up for ChatGPT only never has Claude's files read, and a PC set up for Claude only never has Codex's read. A recovery archive's settings were handled when it was removed.
const planners=(root,record,rows,deps)=>[
 ...rows.filter(row=>row.kind==='claude-desktop').map(row=>()=>planClaudeDesktop(root,row,deps)),
 ...rows.filter(row=>row.kind==='codex').map(row=>()=>planCodex(root,row,deps)),
 ...claudeSpots(record).map(spot=>()=>planClaudeCode(root,record,deps,spot))];
async function planSettings(root,record,rows,deps){
 checkAssistants(rows);
 if(deps.recoveryOrigin)return [];
 const edits=[];for(const plan of planners(root,record,rows,deps))edits.push(await plan());
 return edits.filter(Boolean);
}
// Before the first change every recorded settings file is read, judged and opened for writing, so one that cannot be changed is found while nothing has happened.
async function dryRun(root,record,rows,deps){for(const edit of await planSettings(root,record,rows,deps))try{await(await fs.open(edit.file,'r+')).close();}catch{throw settingsError(edit.file,edit.label);}}
// The change itself. The bytes the file has now are kept first, so a later failure can write them back; the new bytes replace the file in one step, only while it still holds what was read, and a read-back proves they are what it holds.
// A changed entry is cut only when exactly those bytes are among the copies already saved (`copies`).
async function cutEntry(plan,undo,copies){
 const edit=await plan();if(!edit)return;
 if(edit.removed&&!copies.some(entry=>entry.bytes.equals(edit.removed)))throw settingsError(edit.file,edit.label);
 undo.push([edit.file,()=>restoreFile(edit.file,edit.original,edit.next)]);
 try{await replaceFile(edit.file,edit.next,edit.original);if(edit.next?!(await fs.readFile(edit.file)).equals(edit.next):!await absent(edit.file))throw Error(BAD);}catch{throw settingsError(edit.file,edit.label);}
 return edit.ours;
}
// A file outside the install folder that now belongs to another install is not this one's to touch: a pots command that no longer names this install,
// or a file another listed install recorded exactly as it is now. The Claude instructions are one file for every install, so they stay while another
// install records them, also when this install wrote the same text.
async function belongsElsewhere(root,row,bytes,deps){
 if(row.kind==='pots-command')return !referencesRoot(bytes.toString('utf8'),root);
 for(const other of await listedRoots(deps).catch(()=>[])){if(same(other,root))continue;const record=await readRecord(other,true).catch(()=>null);
  if(record?.assistants?.some(one=>one?.kind===row.kind&&one.sha256===hash(bytes)&&same(one.file,row.file)))return true;}
 return false;
}
// The two kinds of file Setup wrote whole, the Claude skill and the pots command: each is deleted only while its bytes are still exactly what Setup wrote, otherwise it is kept and named.
// `undo` collects what puts each change back. `undo===null` is a dry run: every file is read and judged, nothing is written, so a file that cannot be changed is found before the first change.
async function removeAssistants(root,rows,deps,removed={},undo=[]){
 const preserved=[],taken=[];checkAssistants(rows);
 const put=(file,bytes)=>undo?.push([file,()=>restoreFile(file,bytes)]);
 for(const row of [...rows.filter(r=>r.kind==='claude-skill'),...rows.filter(r=>r.kind==='pots-command')]){
  if(await absent(row.file))continue;
  try{
   await plain(row.file);const bytes=await fs.readFile(row.file);
   if((row.kind==='claude-skill'||hash(bytes)!==row.sha256)&&await belongsElsewhere(deps.recoveryOrigin??root,row,bytes,deps)){taken.push(row.file);continue;}
   if(hash(bytes)!==row.sha256){preserved.push(row.file);continue;}
   put(row.file,bytes);
   if(row.kind==='pots-command'){if(undo)await fs.unlink(row.file);removed.command=true;}
   else if(undo){await fs.unlink(row.file);await fs.rmdir(path.dirname(row.file)).catch(()=>{});}
  }catch{throw Object.assign(Error(BAD),{file:row.file,what:row.kind==='pots-command'?'the pots command':'the Pi on the Side instructions for Claude'});}
 }
 return {files:preserved,taken};
}
// Claude's own folders are looked at only for an install that recorded a Claude assistant, so a PC set up for ChatGPT only never has them read.
const recordsClaude=async roots=>{for(const root of roots){const record=await readRecord(root,true).catch(()=>null);if(record?.claudeCode||(Array.isArray(record?.assistants)&&record.assistants.some(row=>row?.kind==='claude-desktop'||row?.kind==='claude-skill')))return true;}return false;};


// These are known historical product locations, not a disk-wide name search.
// Legacy/manual copies and Desktop-managed MCPBs are reported for their normal
// owner/client removal, never adopted or patched by this uninstaller. The default
// Local folder is reported only when it carries Setup's own marker: an older
// folder without it is not Setup's (Setup leaves it untouched and uses a new
// folder), so it must not block removing the install Setup made.
// Claude Desktop's extension folder is read only for an install that recorded a Claude assistant (recordsClaude).
export async function auditExternal(roots,{home=os.homedir(),env=process.env}={}){
 const candidates=[path.join(home,'.omp','omp-session-bridge-local'),path.join(home,'.omp','omp-session-bridge-releases')];if(env.LOCALAPPDATA)candidates.push(path.join(env.LOCALAPPDATA,'OMP Session Bridge Local'));const items=[];
 const ours=async p=>{try{return JSON.stringify(await json(path.join(p,'local-setup.json')))===JSON.stringify(MARKER);}catch{return false;}};
 for(const p of candidates)if(!roots.some(r=>r.toLowerCase()===p.toLowerCase())&&!await absent(p)&&(!env.LOCALAPPDATA||p!==path.join(env.LOCALAPPDATA,'OMP Session Bridge Local')||await ours(p)))items.push({path:p,reason:'unrecorded-copy-requires-local-review'});
 if(env.APPDATA&&await recordsClaude(roots)){const folder=path.join(env.APPDATA,'Claude','Claude Extensions');if(!await absent(folder)){await plain(folder,true);for(const dir of await fs.readdir(folder,{withFileTypes:true})){if(!dir.isDirectory())continue;const p=path.join(folder,dir.name,'manifest.json');if(await absent(p))continue;try{const manifest=await json(p);if(manifest.name==='omp-session-bridge')items.push({path:path.dirname(p),reason:'remove-through-Claude-Desktop-extension-settings'});}catch{if(dir.name.includes('omp-session-bridge'))items.push({path:path.dirname(p),reason:'unverified-client-copy'});}}}}
 return items;
}

export const uninstallDefaults={progress:showProgress,platform:process.platform,registry:windowsRegistry(),processes,permissions:windowsPermissions(),recover,integration:claudeIntegration(),audit:auditExternal,tasks:windowsTasks()};

// Record only an already-created, exclusively owned automatic setup. Existing
// manual copies are not adopted based on a product name or directory location.
export async function registerInstallation(root,{nodeExecutable=process.execPath,uninstallNode=nodeExecutable,registry=windowsRegistry(),coordinatorInstructions=[],coordinatorResume={files:[],external:[]},added={},node={}}={}){
 if(!added||typeof added!=='object'||Array.isArray(added)||Object.entries(added).some(([p,h])=>!(/^launchers\/[a-z][a-z0-9-]{0,63}\/(Start-OMP\.ps1|launch-settings\.json)$/.test(p)||/^runtime\/(?:managed-[0-9a-f-]+|current)\/(bridge\.mjs|current\.json)$/.test(p))||!/^[0-9a-f]{64}$/.test(h)))throw Error('uninstall refused: unverified install file');
 // `node`: the Node copies Setup proved in this run (folder name -> SHA-256 of its node.exe).
 if(!node||typeof node!=='object'||Array.isArray(node)||Object.entries(node).some(([name,h])=>!/^node-\d+\.\d+\.\d+$/.test(name)||!/^[0-9a-f]{64}$/.test(h)))throw Error('uninstall refused: unverified install file');
 const managedInstructions=await verifiedCoordinatorInstructions(root,coordinatorInstructions);
 const managedResume=await verifiedResumeFiles(root,coordinatorResume.files),resumeExternal=await verifiedResumeExternal(root,coordinatorResume.external);
 for(const [name,digest] of managedResume)managedInstructions.set(name,digest);
 // `added`: the exact files (path -> SHA-256) that this very Setup call wrote or verified, e.g. a launcher it just replaced. A file that
 // matches the earlier record, this build's own helper bytes, or `added` is Setup's. Any other unlisted or changed file (maybe edited by
 // the owner) never stops the record from being refreshed: it is left untouched and unclaimed, so uninstall still lists it and keeps it.
 const unproven=new Set();
 const id=installationId(root),prior=await registry.read(id);if(prior&&prior.root&&prior.root!==root)throw Error('uninstall refused: foreign registry entry');const existing=await readRecord(root,true);if(existing){const old=existing;if(old.root!==root||old.id!==id||prior&&prior.root&&prior.command!==old.command)throw Error('uninstall refused: foreign registry entry');const scan=await inventory(root),allowed=await qualifiedSoftware(root,old,scan);for(const [name,digest] of managedInstructions)allowed.set(name,digest);for(const f of scan.files){if(f.path===RECORD||f.path==='setup.lock'||f.path==='local-setup.json'||dataPattern.test(f.path)||f.path.startsWith('coordinator-resume/')&&!managedResume.has(f.path))continue;if(allowed.get(f.path)!==f.sha256&&!(HELPER_FILES.includes(f.path)&&f.sha256===await ownHelper(f.path))&&!(Object.hasOwn(added,f.path)&&added[f.path]===f.sha256))unproven.add(f.path);}}
 // A failed run must leave nothing behind for any future build: remember the helper targets and the record, put them back (or delete what was created) on failure.
 const before=new Map();for(const name of [...HELPER_FILES,RECORD])before.set(name,await fs.readFile(path.join(root,name)).catch(e=>{if(e.code==='ENOENT')return null;throw e;}));
 // Do not install an uninstall program that would load someone else's commands file.
 const commands=before.get('commands.mjs');if(unproven.has('commands.mjs')||!existing&&commands&&!commands.equals(await helperBytes('commands.mjs')))throw Error('uninstall refused: unverified install file');
 try{
 for(const name of HELPER_FILES)if(!unproven.has(name)){const bytes=await helperBytes(name);if(bytes)await fs.writeFile(path.join(root,name),bytes,{mode:0o600});}
 const scan=await inventory(root),manifest=await runtimeManifest(root,scan),software={};for(const f of scan.files){if(f.path===RECORD||f.path==='setup.lock'||f.path==='local-setup.json'||dataPattern.test(f.path)||unproven.has(f.path))continue;if(HELPER_FILES.includes(f.path)||managedInstructions.get(f.path)===f.sha256||(f.path.startsWith('runtime/')&&softwareLocation(f.path)&&(runtimeMeta(f.path)||manifest.get(f.path)===f.sha256))||/^launchers\/[a-z][a-z0-9-]{0,63}\/(Start-OMP\.ps1|launch-settings\.json)$/.test(f.path))software[f.path]=f.sha256;/* Any other file is not claimed: uninstall will list it and leave it. */}
 const command=`"${uninstallNode}" "${path.join(root,HELPER)}" "${root}" --all --ui`;
 // The earlier record first: its keys keep their places, so a repeat install writes the same bytes.
 const record={...existing,version:1,type:'pi-on-the-side-uninstall',root,id,nodeExecutable,command,software,resumeExternal,...(existing?.node||Object.keys(node).length?{node:{...existing?.node,...node}}:{})};
 await writeJson(path.join(root,RECORD),record,false,undefined,RECORD_MAX);
 const pkg=await json(path.join(path.dirname(fileURLToPath(import.meta.url)),'../package.json'));
 try{await registry.write(id,{DisplayName:'Pi on the Side!',DisplayVersion:pkg.version,Publisher:'Jumpstile',InstallLocation:root,UninstallString:command,PiOwnedRoot:root,...(software[ICON]?{DisplayIcon:path.join(root,ICON)}:{})});}catch(e){throw Error('uninstall registration failed; setup retained, rerun setup to repair');}
 }catch(e){const left=[];for(const [name,bytes] of before){const file=path.join(root,name);try{if(bytes)await fs.writeFile(file,bytes,{mode:0o600});else await fs.rm(file,{force:true});}catch{left.push(name);}}if(left.length)e.left=left;throw e;}
 await pruneStale(root,registry);
 return {registered:true,id,root};
}
// After this install's own entry is written: removes the Installed-apps entries of Pi on the Side whose install folder is gone (a deleted throwaway folder), so only the real install is listed.
// Registry keys only, never a file. An entry whose folder still exists, one that is not provably Setup's own (same proof as an orphan in previewUninstall), and anything unreadable are left alone; a failure here never fails the install.
async function pruneStale(root,registry){
 if(typeof registry.list!=='function'||typeof registry.remove!=='function')return;/* a list that cannot be read or changed has nothing to clean */
 try{for(const p of await listedRoots({registry})){
  try{if(!path.isAbsolute(p)||p!==path.resolve(p)||p===path.parse(p).root||same(p,root)||!await absent(p))continue;
   const id=installationId(p),entry=await registry.read(id);
   if(entry&&entry.name==='Pi on the Side!'&&typeof entry.root==='string'&&same(entry.root,p)&&typeof entry.command==='string'&&entry.command.toLowerCase().endsWith(` "${path.join(p,HELPER)}" "${p}" --all --ui`.toLowerCase()))await registry.remove(id);}catch{/* this one entry stays */}
 }}catch{await fs.appendFile(path.join(root,'pots.log'),new Date().toISOString()+' Old Installed apps entries could not be cleaned up this time.\r\n',{mode:0o600}).catch(()=>{});}
}

const resumeLocation=p=>/^coordinator-resume\/(config\.json|resume-prompt\.txt|claude-cloud-task\.txt|chatgpt-cloud-task\.txt|Disable-Resume\.cmd|Run-Resume\.vbs|ownership\.json)$/.test(p);
const softwareLocation=p=>HELPER_FILES.includes(p)||resumeLocation(p)||/^coordinator-instructions\/(claude-skill\.md|chatgpt-custom-instructions\.txt)$/.test(p)||/^launchers\/[a-z][a-z0-9-]{0,63}\/(Start-OMP\.ps1|launch-settings\.json)$/.test(p)||/^runtime\/[^/]+\/(bridge\.mjs|current\.json|runtime-files\.json)$/.test(p)||/^runtime\/[^/]+\/versions\/[^/]+\/release\.json$/.test(p)||(/^runtime\/[^/]+\//.test(p)&&softwareName(p.replace(/^runtime\/[^/]+\/(?:versions\/[^/]+\/)?/,'')));
async function verifiedResumeFiles(root,rows){
 if(!Array.isArray(rows)||rows.length>6)throw Error('uninstall refused: unverified install file');
 const out=new Map();for(const row of rows){if(!row||!resumeLocation(row.path)||!/^[a-f0-9]{64}$/.test(row.sha256)||out.has(row.path))throw Error('uninstall refused: unverified install file');const file=path.join(root,row.path);await plain(file);if(hash(await fs.readFile(file))!==row.sha256)throw Error('uninstall refused: unverified install file');out.set(row.path,row.sha256);}return out;
}
const startupName=(root,p)=>[installationId(root)+'-Resume.cmd',installationId(root)+'-Resume.vbs'].includes(path.basename(p));
async function verifiedResumeExternal(root,rows){
 if(!Array.isArray(rows)||rows.length>1)throw Error('uninstall refused: unverified install file');
 for(const row of rows){if(!row||typeof row.path!=='string'||!path.isAbsolute(row.path)||row.path!==path.resolve(row.path)||!startupName(root,row.path)||!/^[a-f0-9]{64}$/.test(row.sha256))throw Error('uninstall refused: unverified install file');/* A launcher changed after Setup wrote it is still recorded: uninstall deletes a row's file only while its bytes equal the recorded hash, otherwise it names and keeps it. */if(await absent(row.path))continue;await plain(row.path);}return rows;
}
async function disableResume(root){
 await rootPath(root);if(JSON.stringify(await json(path.join(root,'local-setup.json')))!==JSON.stringify(MARKER))throw Error('uninstall refused: installation ownership missing');
 const record=await readRecord(root);if(record.version!==1||record.type!=='pi-on-the-side-uninstall'||record.root!==root||record.id!==installationId(root))throw Error('uninstall refused: installation ownership missing');
 if(!record.software||!Object.keys(record.software).some(resumeLocation))return false;
 const directory=path.join(root,'coordinator-resume');await plain(directory,true);
 const control=path.join(directory,'control');if(await absent(control))await fs.mkdir(control);else await plain(control,true);
 const marker=path.join(control,'disabled');let made=false;/* Whatever is named disabled (a file, a folder or a link) already keeps the watchdog off. */if(await absent(marker)){await fs.writeFile(marker,'',{flag:'wx',mode:0o600});made=true;}
 const deadline=Date.now()+17000,lock=path.join(control,'watchdog.lock');
 while(!await absent(lock)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,250));
 return made;
}
async function removeResumeExternal(root,rows,undo=[]){
 const preserved=[];
 if(!Array.isArray(rows)||rows.length>1)throw Error('uninstall refused: unverified install file');
 for(const row of rows){if(!row||typeof row.path!=='string'||!path.isAbsolute(row.path)||!startupName(root,row.path)||!/^[a-f0-9]{64}$/.test(row.sha256))throw Error('uninstall refused: unverified install file');if(await absent(row.path))continue;await plain(row.path);const bytes=await fs.readFile(row.path);if(hash(bytes)===row.sha256){undo.push([row.path,()=>restoreFile(row.path,bytes)]);await fs.unlink(row.path);}else preserved.push(row.path);}return preserved;
}
async function verifiedCoordinatorInstructions(root, rows) {
 if (!Array.isArray(rows) || rows.length > 2) throw Error('uninstall refused: unverified install file');
 const approved = new Map();
 for (const row of rows) {
  if (!row || Object.keys(row).sort().join() !== 'path,sha256' || typeof row.path !== 'string' ||
      !/^coordinator-instructions\/(claude-skill\.md|chatgpt-custom-instructions\.txt)$/.test(row.path) ||
      typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) || approved.has(row.path)) throw Error('uninstall refused: unverified install file');
  const file = path.join(root, ...row.path.split('/'));
  await plain(file);
  if (hash(await fs.readFile(file)) !== row.sha256) throw Error('uninstall refused: unverified install file');
  approved.set(row.path, row.sha256);
 }
 return approved;
}
// A runtime file is owned only if a release manifest of its own version folder lists it with the digest it has now: release.json of a managed version, runtime-files.json of a fixed-folder install. A runtime-shaped name alone never claims a file.
const runtimeMeta=p=>/^runtime\/[^/]+\/(bridge\.mjs|current\.json|runtime-files\.json)$/.test(p)||/^runtime\/[^/]+\/versions\/[^/]+\/release\.json$/.test(p);
async function runtimeManifest(root,scan){const owned=new Map();
 for(const f of scan.files){let rows;const dir=path.posix.dirname(f.path);
  if(/^runtime\/[^/]+\/versions\/[^/]+\/release\.json$/.test(f.path)){const v=await json(path.join(root,f.path));if(!v.files||typeof v.files!=='object'||Array.isArray(v.files)||typeof v.release!=='string'||path.posix.basename(dir)!==v.release)throw Error('uninstall refused: invalid release ownership');rows=Object.entries(v.files);}
  else if(/^runtime\/[^/]+\/runtime-files\.json$/.test(f.path)){const v=await json(path.join(root,f.path));if(!Array.isArray(v))throw Error('uninstall refused: invalid release ownership');rows=v.map(r=>[r&&r.name,r&&r.sha256]);}
  else continue;
  for(const [name,digest] of rows){if(typeof name!=='string'||!softwareName(name)||!/^([0-9a-f]{64})$/.test(digest))throw Error('uninstall refused: invalid release ownership');owned.set(dir+'/'+name,digest);}
 }
 return owned;}
// `pots lane new` and the assistant adapter write a lane's launcher without touching the uninstall list (only `pots install` records launchers), so an
// unlisted launcher file is Setup's own when its bytes are what Setup writes for this install: the one script, or settings that name this install's program and a session folder.
export const LAUNCH_SCRIPT="$ErrorActionPreference='Stop'\n$s=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'launch-settings.json') -Raw | ConvertFrom-Json\nif((Read-Host 'Close any OMP instance using this saved session, then type START') -cne 'START'){return}\n& $s.node $s.cli start $s.state --confirm-offline\nif($LASTEXITCODE -ne 0){throw 'Bound OMP launch refused; inspect local status and offline recovery'}\n";
const launcherFile=/^launchers\/[a-z][a-z0-9-]{0,63}\/(Start-OMP\.ps1|launch-settings\.json)$/;
function writtenLauncher(root,p,bytes){
 if(p.endsWith('.ps1'))return bytes.equals(Buffer.from(LAUNCH_SCRIPT));
 try{
  const text=bytes.toString('utf8'),v=JSON.parse(text),inside=(file,pattern)=>path.isAbsolute(file)&&pattern.test(path.relative(root,file).split(path.sep).join('/'));
  return text===JSON.stringify(v)+'\n'&&Object.keys(v).join()==='node,cli,state'&&path.basename(v.node).toLowerCase()==='node.exe'&&
   inside(v.cli,/^runtime\/(current|managed-[0-9a-f-]+)\/bridge\.mjs$/)&&inside(v.state,new RegExp(`^sessions/${uuid}$`));
 }catch{return false;}
}
async function qualifiedSoftware(root,record,scan){const allowed=new Map(Object.entries(record.software));
 for(const f of scan.files)if(!allowed.has(f.path)&&launcherFile.test(f.path)&&writtenLauncher(record.root,f.path,await fs.readFile(path.join(root,f.path))))allowed.set(f.path,f.sha256);
 // Updates retain immutable version folders. Verify each complete release
 // manifest rather than trusting new files simply because they sit in runtime.
 for(const [p,digest] of await runtimeManifest(root,scan))allowed.set(p,digest);
 for(const f of scan.files.filter(f=>/^runtime\/[^/]+\/(versions\/[^/]+\/release|runtime-files)\.json$/.test(f.path)))allowed.set(f.path,f.sha256);
 for(const f of scan.files.filter(f=>/^runtime\/(?:managed-[0-9a-f-]+|current)\/current\.json$/.test(f.path))){const pointer=await json(path.join(root,f.path));if(typeof pointer.current!=='string'||!allowed.has(path.posix.join(path.posix.dirname(f.path),'versions',pointer.current,'release.json')))throw Error(BROKEN_RUNTIME);allowed.set(f.path,f.sha256);}
 return allowed;
}
async function previewUninstall(root,deps=uninstallDefaults){
 if(deps.platform!=='win32')throw Error('uninstall requires Windows');if(typeof root!=='string'||!path.isAbsolute(root)||root!==path.resolve(root)||root===path.parse(root).root)throw Error('uninstall refused: invalid installation root');if(await absent(root)){const id=installationId(root),entry=await deps.registry.read(id);/* The folder is gone but Windows still lists it: that one entry is removed only when it names this very folder and the uninstall command Setup wrote for it; any other entry is never touched. The folder is compared without letter case, as everywhere else. */if(entry&&!(typeof entry.root==='string'&&same(entry.root,root)&&typeof entry.command==='string'&&entry.command.toLowerCase().endsWith(` "${path.join(root,HELPER)}" "${root}" --all --ui`.toLowerCase())))return {status:'blocked',reason:'foreign-registry-entry',root};return {status:'already-absent',root,id,files:[],dirs:[],orphan:Boolean(entry)};}await rootPath(root);
 const ownerRoot=deps.recoveryOrigin??root;const marker=await json(path.join(root,'local-setup.json')),record=await readRecord(root);if(JSON.stringify(marker)!==JSON.stringify(MARKER)||record.version!==1||record.type!=='pi-on-the-side-uninstall'||typeof record.root!=='string'||!same(record.root,ownerRoot)||record.id!==installationId(ownerRoot)||!record.software||Object.entries(record.software).some(([p,h])=>!safeRelative(p)||!softwareLocation(p)||!/^([0-9a-f]{64})$/.test(h)))throw Error('uninstall refused: installation ownership missing');
 const entry=await deps.registry.read(record.id);if(entry&&entry.root&&(!same(entry.root,root)||entry.command!==record.command))return {status:'blocked',reason:'foreign-registry-entry',root};
 // Each recorded assistant's settings file is read and judged now, and nothing is written. An entry that is no longer exactly what Setup wrote stops the removal here and is named. A file that cannot be read is said by the removal itself, so a preview still lists the install.
 try{await planSettings(root,record,Array.isArray(record.assistants)?record.assistants:[],deps);}catch(e){if(e.changed)return {status:'blocked',reason:'host-registration-changed',root,note:`${changedText(e.file,e.label,e.differs)} Nothing was removed. ${changedNext(e)}`};}
 const scan=await inventory(root),software=await qualifiedSoftware(root,record,scan),unknown=[...(await nodeCopies(root,record.node)).unknown],busy=[];
 // A file that is not recorded as Setup's own (including a wake-up file the person changed or made) is never moved or purged: it stops the removal and is named under --details.
 for(const f of scan.files){if(ownLock.test(f.path)){if(!await isStaleLock(path.join(root,f.path)))busy.push(f.path);continue;}if(f.path===RECORD||f.path==='local-setup.json'||dataPattern.test(f.path))continue; if(software.get(f.path)!==f.sha256&&!(deps.leftovers&&changeable(f.path))&&!(deps.edited&&editedProgram(software,f.path)))unknown.push(f.path);}
 // Unknown empty directories also matter: never recursively remove them on the
 // assumption that their parents belong to the product.
 for(const dir of scan.dirs){if(!scan.files.some(f=>f.path.startsWith(dir+'/'))&&!emptyDirs.test(dir)&&!lockPattern.test(dir))unknown.push(dir+'/');}
 const pids=await deps.processes(deps.recoveryOrigin?[root,deps.recoveryOrigin]:[root]);if(!Array.isArray(pids)||pids.some(p=>!Number.isSafeInteger(p)||p<=0))throw Error('uninstall refused: process ownership unavailable');let keptLock;for(const f of busy)if(!keptLock&&await isKeptLock(path.join(root,f)))keptLock=path.join(root,f);if(pids.length||busy.length)return {status:'blocked',reason:'running-or-locked',root,pids,items:busy,note:pids.length||!busy.length?'Something from Pi on the Side still looks busy. Close OMP and your assistants and try again.':busy.includes('setup.lock')?'Setup or the assistant connection is working on this install right now. Next: wait a minute, then run pots uninstall again.':keptLock?`An earlier update could not put the version pointer back and left its lock, so nothing was removed. Next: in ${path.dirname(keptLock)}, check that current.json names a folder that exists inside versions (fix the name if it does not), then delete only the file ${path.basename(keptLock)} there and run pots uninstall again. The steps are in docs/update.md under Rollback and recovery.`:`A lock file is still in place: ${busy.map(f=>path.join(root,f)).join(', ')}. Either a program that is still running holds it, or a crash left it behind. If no OMP window or Pi on the Side program is running, delete only that file, then run pots uninstall again.`};if(unknown.length)return {status:'blocked',reason:'unverified-files',root,items:unknown,...changedNote(root,software,unknown)};
 return {status:'ready',root,id:record.id,files:scan.files,dirs:scan.dirs,registryPresent:Boolean(entry),recovery:'Removal keeps nothing unless the person chooses to keep the settings',record};
}
// ---- Settings kept for a later reinstall: one folder next to the install folder, holding only what the person chose or wrote. No credential, log or program file goes in it, and an existing folder is never written over.
const SAVED='Pi on the Side saved settings',SAVED_TYPE='pi-on-the-side-saved-settings',SAVED_MANIFEST='saved-settings.json';
const SAVED_FILES=['coordinator-resume/handoff.md','coordinator-resume/config.json','coordinator-resume/claude-cloud-task.txt','coordinator-resume/chatgpt-cloud-task.txt','lane-starter/settings.json','lane-starter/rules.md','lane-starter/credit.json','lane-auto-close.json','lane-watch.json'];
const savedPath=(parent,n)=>path.join(parent,SAVED+(n>1?` (${n})`:''));
async function freeSaved(parent){for(let n=1;;n++)if(await absent(savedPath(parent,n)))return savedPath(parent,n);}
const listed=async(folder)=>{try{return await fs.readdir(folder,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}};
// The saved-settings folders in `parent` that carry Setup's own list, newest first.
export async function savedSettings(parent){
 const found=[];
 for(const e of await listed(parent)){if(!e.isDirectory()||!new RegExp(`^${SAVED}( \\(\\d+\\))?$`).test(e.name))continue;const folder=path.join(parent,e.name);
  try{const v=await json(path.join(folder,SAVED_MANIFEST));if(v.version===1&&v.type===SAVED_TYPE&&Array.isArray(v.files))found.push({...v,files:v.files.filter(name=>SAVED_FILES.includes(name)),folder});}catch{/* not one of Setup's */}}
 return found.sort((a,b)=>b.savedAt-a.savedAt);
}
// Whether a saved folder was saved for one of these install folders. One saved for another folder belongs to that install and is left alone.
const savedFor=roots=>saved=>typeof saved.root==='string'&&roots.some(root=>same(saved.root,root));
// Deletes only the files the list names, each only as the plain file Setup saved there: nothing is deleted through a link, and a file whose
// content is not the recorded one stays, as does one with none recorded (saved by 1.0.27 or earlier). Whatever stays is named in `kept` and
// the list stays with it. A folder that holds anything else stays too, and this throws.
export async function removeSaved(saved){
 const kept=[];
 for(const name of saved.files){const file=path.join(saved.folder,name);
  try{if(await absent(file))continue;await plain(file);if(hash(await fs.readFile(file))!==saved.hashes?.[name])throw Error('changed');await fs.unlink(file);}
  catch{kept.push(file);}}
 if(kept.length)throw Object.assign(Error('uninstall refused: unverified install file'),{kept});
 await fs.rm(path.join(saved.folder,SAVED_MANIFEST),{force:true});
 for(const dir of ['coordinator-resume','lane-starter'].map(name=>path.join(saved.folder,name)))if(await plain(dir,true).then(()=>true,()=>false))await fs.rmdir(dir).catch(()=>{});
 await fs.rmdir(saved.folder);
}
// Handoff copies that the permanent removal of 1.0.22 and earlier left next to the install folder. No record shows that Setup made them, so they are only removed on a yes.
const handoffCopies=async parent=>(await listed(parent)).filter(e=>e.isFile()&&/^Pi on the Side handoff( \(\d+\))?\.md$/.test(e.name)).map(e=>path.join(parent,e.name));
async function saveSettings(root,permissions){
 let folder;for(;;){folder=await freeSaved(path.dirname(root));try{await fs.mkdir(folder);break;}catch(e){if(e.code!=='EEXIST')throw e;}}
 const files=[],hashes={},read=async file=>{try{await plain(file);return await fs.readFile(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}};
 const put=async(name,bytes)=>{if(bytes===null)return;files.push(name);hashes[name]=hash(bytes);await fs.mkdir(path.dirname(path.join(folder,name)),{recursive:true});await fs.writeFile(path.join(folder,name),bytes,{flag:'wx',mode:0o600});};
 const parsed=async file=>{try{return JSON.parse(await fs.readFile(path.join(root,file),'utf8'));}catch{return null;}};
 try{
  await permissions.protect(folder,true);
  for(const name of SAVED_FILES)if(name!=='lane-watch.json')await put(name,await read(path.join(root,name)));
  let clients,coordinatorWakeups,watch,watched=0;
  // The lanes on the list first, wherever their folder is (a lane can keep its own outside the install), then the other folders Setup made.
  const rows=(await parsed('connections/connections.json'))?.connections??[];
  const folders=[...rows.map(row=>row?.root).filter(dir=>typeof dir==='string'&&path.isAbsolute(dir)),...(await listed(path.join(root,'sessions'))).filter(e=>e.isDirectory()).map(e=>path.join(root,'sessions',e.name))];
  for(const dir of folders){let settings;try{settings=JSON.parse(await fs.readFile(path.join(dir,'config.json'),'utf8'));}catch{/* a lane folder that is gone or unreadable says nothing */}
   clients??=settings?.clients;coordinatorWakeups??=settings?.coordinatorWakeups;
   const file=path.join(dir,'control','lane-watch.json');if(!await absent(file)){const{mtimeMs}=await fs.stat(file);if(mtimeMs>watched){watched=mtimeMs;watch=file;}}}
  if(watch)await put('lane-watch.json',await read(watch));
  if(!await absent(path.join(root,'coordinator-resume','control','wakeups-off')))coordinatorWakeups=false;else if(!await absent(path.join(root,'coordinator-resume','control','wakeups-on')))coordinatorWakeups=true;
  const names=Object.fromEntries(rows.map(row=>[row?.binding?.sessionId,row?.name]).filter(([id,name])=>id&&name));
  await fs.writeFile(path.join(folder,SAVED_MANIFEST),JSON.stringify({version:1,type:SAVED_TYPE,root,savedAt:Date.now(),clients,coordinatorWakeups,names,files,hashes},null,2)+'\n',{flag:'wx',mode:0o600});
 }catch(e){await fs.rm(folder,{recursive:true,force:true}).catch(()=>{});throw e;}
 return {folder,files,hashes};
}
// Lanes that keep their state outside the install folder (`connect` takes any folder). Their logs, queue, receipts and records go like
// those of any other lane. Only a folder whose config.json names itself and the listed session is touched, and in it only files the product writes.
async function outsideLanes(root,origin=root){
 const found=new Map(),lists=[];
 for(const name of ['connections.json',1,2,3,4,5].map(n=>typeof n==='number'?`connections.json.bak${n}`:n)){
  try{lists.push(JSON.parse(await fs.readFile(path.join(root,'connections',name),'utf8')).connections??[]);}catch{continue;}
 }
 // Lanes closed by themselves keep their own record (connections.mjs), so they are found even after the list copies moved on.
 // (Read here, not through connections.mjs: the copy of this file that runs the uninstall stands alone.)
 for(const e of await listed(path.join(root,'auto-closed'))){try{lists.push([JSON.parse(await fs.readFile(path.join(root,'auto-closed',e.name),'utf8'))]);}catch{/* an unreadable record names nothing */}}
 for(const rows of lists){for(const row of rows){const dir=row?.root,id=row?.binding?.sessionId;if(typeof dir!=='string'||!path.isAbsolute(dir)||!new RegExp(`^${uuid}$`).test(id??''))continue;
   const rel=path.relative(origin,dir);if(rel===''||!(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)))continue;found.set(path.resolve(dir).toLowerCase(),{dir,id});}
 }
 return [...found.values()];
}
// Returns the lane folders whose records could not all be removed (a file held or unreadable, or a folder that is a link), so the person is told.
// A folder that is gone, or whose config.json names another session, holds nothing of this lane. The proof (config.json) stays while anything else does.
async function removeLaneData(lanes){
 const left=[];
 for(const {dir,id} of lanes){
  let failed=false;
  try{
   if(await absent(dir))continue;
   await plain(dir,true);
   let config;
   try{config=JSON.parse(await fs.readFile(path.join(dir,'config.json'),'utf8'));}
   catch(e){if(e.code==='ENOENT'&&!(await listed(dir)).some(entry=>['control','plans','receipts'].includes(entry.name)))continue;throw e;}
   if(config.sessionId!==id||!same(config.root,dir))continue;
   for(const name of ['control','plans','receipts','']){
    const folder=path.join(dir,name);
    try{
     if(await absent(folder))continue;
     // A link or junction is never followed: what it points at is not this lane's.
     await plain(folder,true);
     for(const entry of await listed(folder)){const rel=`sessions/${id}/${name?name+'/':''}${entry.name}`;if(entry.isFile()&&(dataPattern.test(rel)||ownLock.test(rel))&&!(failed&&!name&&entry.name==='config.json'))await fs.rm(path.join(folder,entry.name),{force:true}).catch(()=>{failed=true;});}
     await fs.rmdir(folder).catch(()=>{});
    }catch{failed=true;}
   }
  }catch{failed=true;}
  if(failed)left.push(dir);
 }
 return left;
}
// Where the handoff notes are: in the install folder (they follow the choice) and/or a file the person named elsewhere, which uninstall never touches.
async function handoffOf(root,origin=root){
 const inside=!await absent(path.join(root,'coordinator-resume','handoff.md'));
 let file;try{file=JSON.parse(await fs.readFile(path.join(root,'coordinator-resume','config.json'),'utf8')).handoffFile;}catch{/* wake-ups are not set up */}
 const rel=typeof file==='string'&&path.isAbsolute(file)?path.relative(origin,file):'';
 return {inside,outside:rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel)?file:undefined};
}
const handoffStays=files=>`Your handoff file ${files.join(', ')} is outside the install folder, so it stays there`;
// The one question every uninstall asks, and what is said when nobody can be asked.
async function settingsQuestion(root,roots=[root]){
 const parent=path.dirname(root),earlier=(await savedSettings(parent)).filter(savedFor(roots)).map(saved=>saved.folder),{inside,outside}=await handoffOf(root);
 return `Do you want to keep your Pi on the Side settings for a later reinstall? Keep saves only the settings (assistant and wake-up choices, connection names, lane starter settings and rules, the credit-first switch, lane watcher settings${inside?' and your handoff notes':''}) in ${await freeSaved(parent)}, with no password, key or token.${earlier.length?' What an earlier uninstall saved stays where it is.':''} Remove deletes all of those${inside?', including your handoff notes':''}${earlier.length?`, and what an earlier uninstall saved (${earlier.join(', ')})`:''}. Both delete the program, its logs and any recovery copy of it.${outside?` ${handoffStays([outside])} with either answer.`:''}`;
}
const choiceNeeded=async root=>{const{inside,outside}=await handoffOf(root);return `Nothing was changed: ask the person, then run the same command again with --keep-settings to keep the settings${inside?' and handoff notes':''} for a later reinstall in ${await freeSaved(path.dirname(root))}, or with --remove-settings to delete them too, along with the settings earlier uninstalls of it saved${outside?` (${handoffStays([outside]).replace('Your','your')} either way)`:''}. A saved API key is kept unless you also add --remove-api-key (other tools may use it).`;};
export const EXTRA_FLAGS=['--remove-api-key','--keep-changed-files','--remove-changed-files','--restore-advisor-line','--remove-edited'];
export const extraFlags=flags=>({apiKey:flags.includes('--remove-api-key')?'remove':undefined,leftovers:flags.includes('--remove-changed-files')?'remove':flags.includes('--keep-changed-files')?'keep':undefined,
 advisorLine:flags.includes('--restore-advisor-line')?'restore':undefined,edited:flags.includes('--remove-edited')?'remove':undefined,task:flags.includes('--remove-edited')?'remove':undefined});
export const askLine=async question=>{const rl=readline.createInterface({input:process.stdin,output:process.stdout});try{return (await rl.question(question+' ')).trim().toLowerCase();}finally{rl.close();}};
// A command-line removal without a choice asks in a terminal; when nobody can be asked it changes nothing. Returns {choice}, or what to say and the exit code.
export async function chooseSettings(root,{interactive,ask}){
 if(!interactive())return {say:await choiceNeeded(root),code:1};
 const answer=await ask(`${await settingsQuestion(root)} Type keep or remove, or press Enter to change nothing:`);
 return ['keep','remove'].includes(answer)?{choice:answer}:{say:'Nothing was changed. Next: run the same command again when you are ready.',code:0};
}
// What the person is told after a removal: what was removed, what was kept, and what is left for them to do.
export function uninstallNotes(result,choice){
 const parts=result.installations??[],saved=parts.map(part=>part.savedTo).filter(Boolean),copied=parts.map(part=>part.keptFolder).filter(Boolean);
 const notes=parts.some(part=>part.handoff?.inside)?' and handoff notes':'',outside=[...new Set(parts.map(part=>part.handoff?.outside).filter(Boolean))];
 const extras=result.extras??{},changed=[...new Set([...parts.flatMap(part=>part.preservedExternal??[]),...extras.outside??[]])];
 // A recovery folder that could not be deleted: the program is removed, some of its files are not.
 const stuck=parts.filter(part=>part.reason==='purge-not-finished');
 // Entries are named only when one was really taken out of a settings file.
 const removed=[stuck.length?'the program (some of its files are still on disk, see below)':parts.some(part=>part.laneDataLeft)?'the program (some lane records are still on disk, see below)':'the program with its logs, queue and receipts',...(parts.some(part=>part.entriesRemoved)?['its entries in your assistants\' settings']:[])],kept=[],todo=[];
 for(const part of stuck)todo.push(`Delete the folder ${part.recovery} once your assistant apps and OMP are closed: some files in it could not be deleted.`);
 const laneLeft=parts.flatMap(part=>part.laneDataLeft??[]);
 if(laneLeft.length)todo.push(`Pi on the Side's records in these lane folders could not all be deleted, so delete what you do not need yourself: ${laneLeft.join(', ')} (a folder that is a link: delete the link, not what it points to).`);
 for(const {task} of parts){
  if(task?.state==='removed')removed.push(`the changed scheduled task ${task.name}`);
  if(task?.state==='kept')kept.push(`the scheduled task ${task.name}, which is not as Pi on the Side made it`);
  if(task?.state==='unasked')todo.push(`The scheduled task ${task.name} is not as Pi on the Side made it, so it was left. Delete it in Task Scheduler if you do not need it.`);
 }
 if(choice==='remove')removed.push(`your settings${notes}${result.unverified?.length?' (except the files named below)':''}`);
 if(result.deleted?.length)removed.push(...result.deleted);
 if(saved.length)kept.push(`your settings${notes}, saved in ${saved.join(', ')} (pots install will ask whether to use them)`);
 if(copied.length){if(extras.asked||extras.edited)kept.push(`copies of the files you changed, in ${copied.join(', ')}`);else todo.push(`Copies of files you changed are in ${copied.join(', ')}. Delete them if you do not want them.`);}
 if(result.left?.length)todo.push(`These could not be deleted, so delete them yourself: ${result.left.join(', ')}.`);
 if(result.unverified?.length)todo.push(`These saved settings files were left, because Pi on the Side cannot tell that they are still what it saved (changed since, reached through a link, or saved by an older version, which did not record their content): ${result.unverified.join(', ')}. Delete them yourself if you do not need them; where a folder is a link, delete the link itself, not what it points to.`);
 if(result.otherSaved?.length)todo.push(`Settings saved for another install folder are still in ${result.otherSaved.join(', ')}. Delete them if you do not need them.`);
 if(changed.length){if(extras.asked)kept.push(`files you changed: ${changed.join(', ')}`);else todo.push(`These files were kept because they were changed after Setup wrote them. Delete them if you do not want them: ${changed.join(', ')}.`);}
 const older=[...extras.empty??[],...extras.folders??[],...extras.outsideCopies??[],...extras.profile??[]];
 if(older.length){if(extras.asked)kept.push(older.join(', '));else todo.push(`These may have been made for you by Pi on the Side. Delete them if you do not need them: ${older.join(', ')}.`);}
 if(extras.profileKept?.length)todo.push(`The OMP profile folder that pots credit setup made holds saved sessions or history, so it was not offered for removal: ${extras.profileKept.join(', ')}.`);
 const line=result.advisorLine;
 if(line?.state==='restored')removed.push(`the change pots doctor --fix-advisor made (the line "${line.line}" is back in ${line.file})`);
 if(line?.state==='kept')kept.push(`your advisor list ${line.file} without the line "${line.line}"`);
 if(line?.state==='unasked')todo.push(`pots doctor --fix-advisor removed the line "${line.line}" from the advisor "${line.name}" in ${line.file}. Add it back there if you want it.`);
 if(line?.state==='failed')todo.push(`The line "${line.line}" could not be put back. Add it yourself to the advisor "${line.name}" in ${line.file}.`);
 if(result.apiKey==='removed')removed.push(`your saved API key (${CREDIT_RESOURCE})`);
 if(result.apiKey==='kept')kept.push(`your saved API key in Windows Credential Manager (${CREDIT_RESOURCE}), which other programs may use`);
 const where=`in Windows Credential Manager, under Web Credentials, remove ${CREDIT_RESOURCE}`;
 if(result.apiKey==='unasked')todo.push(`Your saved API key was not touched, because other programs may use it. To delete it, ${where}.`);
 if(result.apiKey==='failed')todo.push(`Your saved API key could not be deleted. To delete it, ${where}.`);
 if(result.apiKey==='unknown')todo.push(`Pi on the Side could not check for a saved API key. If you saved one with pots credit setup, ${where}.`);
 const pasted=parts.map(part=>part.pasted).find(Boolean),cloud=[...new Set(parts.flatMap(part=>part.cloud??[]))];
 if(pasted)todo.push(`If you pasted the Pi on the Side text into ChatGPT, open ChatGPT > Settings > Personalization > Custom instructions and delete it (it starts with "${pasted}").`);
 if(cloud.length)todo.push(`If you created a scheduled task from the Pi on the Side reminder text in ${cloud.join(' or ')}, delete that task there.`);
 if(result.copies?.length)todo.push(`Remove these other copies of Pi on the Side the way you installed them (a Claude extension: Claude > Settings > Extensions): ${result.copies.join(', ')}.`);
 const taken=[...new Set(parts.flatMap(part=>part.takenOver??[]))];
 return [...(outside.length?[`${handoffStays(outside)}.`]:[]),
  ...(taken.length?[`This was left alone, because it no longer belongs to the removed install: ${taken.join(', ')}.`]:[]),
  `Removed: ${removed.join('; ')}.`,
  `Kept because you chose to: ${kept.length?kept.join('; '):'nothing'}.`,
  `Left for you to do: ${todo.length?todo.join(' '):'nothing.'}`].join('\n');
}
// ---- Things the person may also use or may have changed: asked about, never removed without a yes.
// The saved API key of `pots credit setup` (Windows credential store). Only Windows PowerShell 5.1 opens that store; the key itself is never read here.
export const CREDIT_RESOURCE='OMP-Anthropic-API',CREDIT_USER='api';
export const VAULT='try{[void][Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime];$v=New-Object Windows.Security.Credentials.PasswordVault}';
export const KEY_PROBE=`$ErrorActionPreference='Stop';${VAULT}catch{'NOVAULT';exit 0};try{[void]$v.Retrieve('${CREDIT_RESOURCE}','${CREDIT_USER}');'KEY'}catch{'NOKEY'}`;
export function windowsCredential({exec}={}){return {
 // true, false, or null when the store cannot be asked.
 async has(){const out=await psRun(KEY_PROBE,{},20000,'look for the saved API key',{exec}).catch(()=>'');return out==='KEY'?true:out==='NOKEY'?false:null;},
 async remove(){await psRun(`$ErrorActionPreference='Stop';${VAULT}catch{exit 1};$v.Remove($v.Retrieve('${CREDIT_RESOURCE}','${CREDIT_USER}'))`,{},20000,'delete the saved API key',{exec});},
};}
// Only the real command line and the Installed apps window get these: they reach outside the install folder into what belongs to the person.
export const personalDeps=({env=process.env,home=os.homedir()}={})=>({credential:windowsCredential(),agentFolder:env.PI_CODING_AGENT_DIR||path.join(home,'.omp','agent')});
// Files Setup writes inside the install folder that a person may edit.
const changeable=p=>resumeLocation(p)||/^coordinator-instructions\/(claude-skill\.md|chatgpt-custom-instructions\.txt)$/.test(p)||/^launchers\/[a-z][a-z0-9-]{0,63}\/Start-OMP\.ps1$/.test(p);
// Any other file Setup made (by its record or a release list) is a program file: with other contents it stops the removal until the person says to remove it.
const editedProgram=(software,p)=>!changeable(p)&&(software.has(p)||HELPER_FILES.includes(p));
// How many files and folders stop a removal, and which. `max` keeps the Settings > Apps window readable; the command it then names lists every one.
function unknownNote(root,unknown,max=Infinity){
 const folders=unknown.filter(p=>p.endsWith('/')).length,count=[[unknown.length-folders,'file'],[folders,'folder']].filter(([n])=>n).map(([n,word])=>`${n} ${word}${n===1?'':'s'}`).join(' and ');
 const more=unknown.length>max?`, and ${unknown.length-max} more (to see every name, run pots uninstall --all --confirm-offline --keep-settings in PowerShell; nothing is removed while they are there)`:'';
 const nodes=unknown.some(p=>p.startsWith(NODE_DIR+'/node-'))?' A Node copy under node/ that Pi on the Side downloaded but has not recorded yet is checked against nodejs.org by running pots install once while this PC is online.':'';
 return `The install folder (${root}) has ${count} that Pi on the Side cannot confirm it wrote, so nothing was removed: ${unknown.slice(0,max).join(', ')}${more}. Next: move ${unknown.length===1?'it':'them'} out of the install folder, then run pots uninstall again.${nodes}`;
}
// What the blocked preview says: when every file that stops it is one Setup made, the two ways to go on.
function changedNote(root,software,unknown){
 const mine=unknown.filter(changeable),programs=unknown.filter(p=>editedProgram(software,p));
 if(mine.length+programs.length!==unknown.length)return {note:unknownNote(root,unknown)};
 const next=[mine.length&&'--keep-changed-files to keep copies of the files you changed, or --remove-changed-files to delete them',programs.length&&'--remove-edited to remove the changed program files (a copy of each is saved first)'].filter(Boolean).join(', and ');
 return {note:`These files are not what Pi on the Side wrote (${unknown.join(', ')} in ${root}), so nothing was removed. Next: run pots uninstall again and answer yes when it asks, or add ${next}.`};
}
// A settings file with nothing left in it.
const emptySettings=(file,bytes)=>{if(file.toLowerCase().endsWith('.toml'))return !bytes.toString('utf8').trim();try{return Object.entries(parseJson(bytes).value).every(([key,value])=>key==='mcpServers'&&value&&!Object.keys(value).length);}catch{return false;}};
const isFolder=async p=>(await fs.lstat(p).catch(()=>null))?.isDirectory()===true;
const isProfile=p=>path.basename(p)==='api'&&path.basename(path.dirname(p))==='profiles';
const hasSession=async folder=>(await fs.readdir(folder,{recursive:true})).some(name=>name.endsWith('.jsonl'));
// The advisor list code is not copied next to this file: after `update rollback`, 1.0.22 refuses an install whose record names a helper it does not
// know. The copy of this file in an install folder loads it from that install's own release, by the hash the release lists.
async function rosterCode(roots){
 if(await absent(path.join(path.dirname(fileURLToPath(import.meta.url)),RECORD)))return import('./advisor-roster.mjs');
 for(const root of roots)try{
  const scan=await inventory(root),software=await qualifiedSoftware(root,await readRecord(root),scan);
  for(const f of scan.files.filter(f=>/^runtime\/[^/]+\/(versions\/[^/]+\/)?src\/advisor-roster\.mjs$/.test(f.path)&&software.get(f.path)===f.sha256).reverse()){const code=await import(pathToFileURL(path.join(root,f.path)));if(code.removedLine)return code;}
 }catch{/* the removal itself reports what is wrong with this install */}
 return null;
}
// `inside`: files in the install folder that the person changed. `copies`: their edited Start-OMP.ps1 that an install replaced and saved. `outside`: changed files elsewhere.
// `empty`: settings files that hold nothing once our entry is out. `folders`: assistants' folders that then hold nothing. An older version may have made either.
// `outsideCopies`: copies made next to the files they came from (`pots doctor --fix-advisor`) or next to the install folder (handoff notes, 1.0.22 and earlier). `advisorLine`: the line doctor removed, when it can be put back.
// `profile`: the OMP profile folder that OMP made for pots credit setup; `profileKept` while it holds a saved session.
export async function leftovers(roots,deps=uninstallDefaults){
 const found={inside:[],copies:[],outside:[],empty:[],folders:[],outsideCopies:[],profile:[],profileKept:[],advisorLine:null};
 for(const parent of new Set(roots.map(root=>path.dirname(root))))found.outsideCopies.push(...await handoffCopies(parent).catch(()=>[]));
 for(const root of roots){
  try{
   const record=await readRecord(root),scan=await inventory(root),software=await qualifiedSoftware(root,record,scan);
   for(const f of scan.files){
    const copy=/^backups\/[^/]+\/launcher-([a-z0-9-]+)-Start-OMP\.ps1$/.exec(f.path);
    if(copy){if(software.get(`launchers/${copy[1]}/Start-OMP.ps1`)!==f.sha256)found.copies.push(path.join(root,f.path));}
    else if(changeable(f.path)&&software.get(f.path)!==f.sha256)found.inside.push(path.join(root,f.path));
   }
   const profile=await json(path.join(root,'lane-starter','credit.json')).then(value=>value.ompProfileFolder,()=>null);
   // A folder that cannot be listed counts as holding sessions: it is not offered.
   if(typeof profile==='string'&&path.isAbsolute(profile)&&isProfile(profile)&&await isFolder(profile))(await hasSession(profile).catch(()=>true)?found.profileKept:found.profile).push(profile);
   const rows=Array.isArray(record.assistants)?record.assistants:[];
   const taken=[];
   for(const row of [...rows.filter(r=>r.kind==='claude-skill'||r.kind==='pots-command'),...(record.resumeExternal??[]).map(r=>({file:r.path,sha256:r.sha256}))])
    if(!await absent(row.file)){const bytes=await fs.readFile(row.file),changed=hash(bytes)!==row.sha256;if((row.kind==='claude-skill'||changed)&&await belongsElsewhere(root,row,bytes,deps))taken.push(row.file);else if(changed)found.outside.push(row.file);}
   const made=[...rows,...claudeSpots(record)].filter(one=>one.createdFile===true).map(one=>one.file);
   const edits=await planSettings(root,record,rows,{...deps,edited:true});
   for(const edit of edits)if(edit.next&&!made.includes(edit.file)&&emptySettings(edit.file,edit.next))found.empty.push(edit.file);
   // Folders an older version may have made for an assistant without recording them: those that hold nothing but what this uninstall takes away.
   const skills=rows.filter(r=>r.kind==='claude-skill').map(r=>r.file),lower=list=>new Set(list.map(p=>p.toLowerCase()));
   const wanted=[...new Set([...skills.flatMap(file=>[path.dirname(path.dirname(file)),path.dirname(path.dirname(path.dirname(file)))]),...rows.filter(r=>r.kind==='codex').map(r=>path.dirname(r.file))])];
   // A skill file the person changed, or that is another install's, stays: a folder holding one is not offered.
   const goes=lower([...skills.filter(file=>!found.outside.includes(file)&&!taken.includes(file)),...found.empty,...edits.filter(edit=>edit.next===null).map(edit=>edit.file)]),opens=lower([...wanted,...skills.map(file=>path.dirname(file))]);
   const emptyAfter=async dir=>{for(const e of await listed(dir)){const p=path.join(dir,e.name);if(e.isDirectory()?!(opens.has(p.toLowerCase())&&await emptyAfter(p)):!goes.has(p.toLowerCase()))return false;}return true;};
   for(const dir of wanted)if(!record.createdDirs?.includes(dir)&&await isFolder(dir)&&await emptyAfter(dir))found.folders.push(dir);
  }catch{/* the removal itself reports what is wrong with this install */}
 }
 if(deps.agentFolder){
  for(const e of await listed(deps.agentFolder).catch(()=>[]))if(e.isFile()&&/^WATCHDOG\.ya?ml\.pots-backup-/i.test(e.name))found.outsideCopies.push(path.join(deps.agentFolder,e.name));
  const code=await rosterCode(roots).catch(()=>null),plan=await code?.removedLine(deps.agentFolder).catch(()=>null);
  if(plan)found.advisorLine={...plan,putBack:code.putLineBack};
 }
 return found;
}
// What stops an uninstall because it was changed after Setup wrote it: program files in the install folder, and our entry in an assistant's settings file.
export async function editedThings(roots,deps=uninstallDefaults){
 const programs=[],entries=[];
 for(const root of roots)try{
  const record=await readRecord(root),scan=await inventory(root),software=await qualifiedSoftware(root,record,scan);
  programs.push(...scan.files.filter(f=>!dataPattern.test(f.path)&&editedProgram(software,f.path)&&software.get(f.path)!==f.sha256).map(f=>path.join(root,f.path)));
  const rows=Array.isArray(record.assistants)?record.assistants:[];checkAssistants(rows);
  // Each entry is judged on its own: one that cannot be removed must not hide the question about another.
  for(const plan of planners(root,record,rows,{...deps,edited:true})){const edit=await plan().catch(()=>null);if(edit?.removed)entries.push(edit);}
 }catch{/* the removal itself reports what is wrong with this install */}
 return {programs,entries};
}
// The extra questions, each asked only when there is something to ask about. An answer already given as a flag is not asked again.
export async function askExtras(roots,given,deps,yes){
 const out={};for(const key of ['apiKey','leftovers','advisorLine','edited','task'])if(given[key])out[key]=given[key];
 // Without a yes here the uninstall stops, so this comes first and a no ends the questions.
 if(!out.edited){
  const {programs,entries}=await editedThings(roots,deps),changed=[...programs,...entries.map(edit=>`the omp-session-bridge entry in ${edit.file} (different: ${edit.differs})`)];
  if(changed.length){out.edited=await yes(`These are not what Pi on the Side wrote, so uninstall would stop: ${changed.join('; ')}. Remove them too? A copy of each is saved next to the install folder first.`)?'remove':'keep';if(out.edited==='keep')return out;}
 }
 // A wake-up task that no longer carries Setup's mark is not removed by itself; it stops nothing, so it is its own question.
 if(!out.task){
  const names=[];for(const root of roots){const name=resumeTaskName(root),xml=await deps.tasks?.query(name).catch(()=>null);if(xml&&!xml.includes(resumeTaskMark(root)))names.push(name);}
  if(names.length)out.task=await yes(`The scheduled task ${names.join(', ')} is not as Pi on the Side made it (its description was changed). Delete it too? A copy is saved first. (No keeps it.)`)?'remove':'keep';
 }
 if(!out.apiKey&&await deps.credential?.has())out.apiKey=await yes(`Your Anthropic API key is saved in Windows Credential Manager (${CREDIT_RESOURCE}). Other tools on this PC may use it. Delete it too?`)?'remove':'keep';
 const found=await leftovers(roots,deps),plan=found.advisorLine;
 if(!out.leftovers){
  const all=[...found.inside,...found.copies,...found.outside,...found.empty,...found.folders,...found.outsideCopies,...found.profile.map(folder=>`${folder} (the OMP profile folder made for pots credit setup, with everything in it: a login or setting you added there goes too)`)];
  if(all.length)out.leftovers=await yes(`These may be yours: you changed them, or they are copies, settings files or folders that may have been made for you: ${all.join(', ')}. Delete them too? (No keeps them.)`)?'remove':'keep';
 }
 if(!out.advisorLine&&plan)out.advisorLine=await yes(`pots doctor --fix-advisor removed the line "${plan.line}" from the advisor "${plan.name}" in ${plan.file}. Put it back?`)?'restore':'keep';
 return out;
}
const yesLine=ask=>async question=>/^y(es)?$/.test(await ask(`${question} [y/N]`));
export const askExtrasInTerminal=(roots,given,deps,ask)=>askExtras(roots,given,deps,yesLine(ask));
// Copies go into a folder of their own next to the install folder: changed files, and entries taken out of settings files. No later uninstall deletes it.
async function keepFiles(root,files,texts,permissions){
 const base=path.join(path.dirname(root),'Pi on the Side kept files');let folder;
 for(let n=1;;n++){folder=base+(n>1?` (${n})`:'');try{await fs.mkdir(folder);break;}catch(e){if(e.code!=='EEXIST')throw e;}}
 const made=async name=>{const to=path.join(folder,name);await fs.mkdir(path.dirname(to),{recursive:true});return to;};
 try{await permissions.protect(folder,true);
  for(const file of files)await fs.copyFile(file,await made(path.relative(root,file)),fs.constants.COPYFILE_EXCL);
  for(const {name,bytes} of texts)await fs.writeFile(await made(name),bytes,{flag:'wx',mode:0o600});
 }catch(e){await fs.rm(folder,{recursive:true,force:true}).catch(()=>{});throw e;}
 return folder;
}
// Deletes what the person said yes to outside the install folder, and checks that each one is gone.
async function removeLeftovers(found,final){
 for(const file of [...found.outside,...found.empty,...found.outsideCopies]){
  try{
   if(await absent(file))continue;
   await plain(file);
   if(found.empty.includes(file)&&!emptySettings(file,await fs.readFile(file)))throw Error('not empty');
   await fs.unlink(file);if(!await absent(file))throw Error('still there');
   final.deleted.push(file);
   // A folder that only held that file (an assistant's own folder, or the skill's) goes too; rmdir refuses one with anything in it.
   if(/(\.toml|[\\/]SKILL\.md)$/i.test(file))await fs.rmdir(path.dirname(file)).catch(()=>{});
  }catch{final.left.push(file);}
 }
 // Only an empty folder goes (rmdir refuses anything else), deepest first.
 for(const dir of [...found.folders].sort((a,b)=>b.length-a.length)){await fs.rmdir(dir).catch(()=>{});(await absent(dir)?final.deleted:final.left).push(dir);}
 for(const folder of found.profile){
  try{if(!isProfile(folder)||!await isFolder(folder)||await hasSession(folder))throw Error('changed');await fs.rm(folder,{recursive:true});}catch{/* reported below */}
  (await absent(folder)?final.deleted:final.left).push(folder);
 }
}
async function uninstallInstallation(root,options={},deps=uninstallDefaults){
 if(options.confirmOffline)deps.progress?.('Checking the install and what is using it...');
 const preview=await previewUninstall(root,deps);if(preview.status==='already-absent'){if(preview.orphan&&options.confirmOffline){try{await deps.registry.remove(preview.id);if(await deps.registry.read(preview.id))return {status:'incomplete',root,reason:'registry-remains'};}catch{return {status:'incomplete',root,reason:'registry-removal-failed'};}}return {status:'already-absent',root};}if(preview.status!=='ready'||!options.confirmOffline)return {...preview,record:undefined};
 const final=await previewUninstall(root,deps);if(final.status!=='ready'||JSON.stringify(final.files)!==JSON.stringify(preview.files)||JSON.stringify(final.dirs)!==JSON.stringify(preview.dirs))return {status:'blocked',reason:'installation-changed',root};
 // The uninstall is all or nothing: either every part is removed, or it stops with everything as it was and says so in one sentence.
 // Order. 1) Everything that can say no is asked while nothing has changed: permissions, every settings file that will be edited (a dry run: it can be read, its entry is still ours and the file can be written), the scheduled task and the Installed-apps entry. No assistant's program is asked for anything.
 // 2) The saved settings (only when the person keeps them), then the install folder in one rename, which Windows refuses while any file in it is in use (a refusal changes nothing).
 // 3) Each later step that can fail can also be put back, and records how before it runs: the Installed-apps entry, the startup files, the assistants' settings (Claude Desktop, then Codex and the ChatGPT desktop app, then the Claude skill file), the scheduled task, the Claude Code entry (its settings file, edited directly), the pots command (very last, so a stopped uninstall leaves it working).
 // If one fails, the earlier ones are put back in reverse order and the folder last; the result says whether that worked. 4) Only what cannot be put back comes after all of them: the pause link and, for a permanent purge, the recovery folder.
let recovery,preservedExternal=[],takenOver=[],linkRemoved=false,saved,keptFolder,task;const removed={};
const pasted=(await fs.readFile(path.join(root,'coordinator-instructions','chatgpt-custom-instructions.txt'),'utf8').catch(()=>'')).trim().split(/\r?\n/)[0].slice(0,60),handoff=await handoffOf(root,deps.recoveryOrigin??root);
// Read while the list is there; cleared only after everything that can stop the uninstall has passed, and only for a permanent removal.
const outside=options.purge?await outsideLanes(root,deps.recoveryOrigin??root):[];
const cloud=[];for(const [file,app] of [['claude-cloud-task.txt','Claude'],['chatgpt-cloud-task.txt','ChatGPT']])if(!await absent(path.join(root,'coordinator-resume',file)))cloud.push(app);
// Only a real "in use" error reads as something using the files; a Windows helper that did not finish, a settings file that could not be changed or any other error says what happened (the cause is kept for --details).
const IN_USE=new Set(['EBUSY','EPERM','EACCES','ENOTEMPTY']);
const detail=e=>e instanceof HelperFailure?{detail:e.detail}:UNINSTALL_ERRORS.includes(e.message)?{detail:e.message}:typeof e.code==='string'?{detail:e.code}:{};
const stopped=e=>({status:'incomplete',root,reason:e.recovery?'recovery-kept':e.message===REVIEW?'permissions-review':IN_USE.has(e.code)?'locked-or-removal-failed':'removal-failed',registryRetained:true,recovery:e.recovery,
 ...(e instanceof HelperFailure?{note:`${e.message} Next: run pots uninstall again; if it comes back, send the Details to support.`}:{}),...detail(e)});
try{await deps.permissions.verify(root);await deps.permissions.verifyTree(root);}catch(e){return stopped(e);}
 const rows=final.record.assistants||[],launchers=final.record.resumeExternal||[],taskName=resumeTaskName(root),removesTask=!deps.recoveryOrigin&&deps.tasks;
 try{checkAssistants(rows);await verifiedResumeExternal(root,launchers);}catch(e){return stopped(e);}
 // Task Scheduler, the Installed-apps entry and every settings file are asked now, while nothing has changed; what they say is kept to put each one back.
 let taskXml=null,savedRegistry=null;
 if(removesTask)try{taskXml=await deps.tasks.query(taskName);}catch{return {status:'blocked',reason:'task-remains',root,note:`Windows would not say whether the scheduled task ${taskName} exists, so nothing was removed and the pots command still works. Next: restart the PC, then run pots uninstall again.`};}
 try{savedRegistry=await deps.registry.read(preview.id);await removeAssistants(root,rows,deps,{},null);await dryRun(root,final.record,rows,deps);}catch(e){return e.changed?{status:'blocked',reason:'host-registration-changed',root,note:`${changedText(e.file,e.label,e.differs)} Nothing was removed. ${changedNext(e)}`}:e.file?{status:'blocked',reason:'settings-unusable',root,note:fileAdvice(e).join(' Nothing was removed. ')}:stopped(e);}
 // A task of our name that lost Setup's mark: it goes only on a yes, and only after its copy is saved.
 const changedTask=Boolean(taskXml)&&!taskXml.includes(resumeTaskMark(root)),dropTask=changedTask&&options.task==='remove';
 // The first change. The settings are saved only now, after every check passed, so a refusal above leaves nothing behind; the copy is deleted again if the uninstall stops.
 if(options.settings==='keep'&&!deps.recoveryOrigin)try{saved=await saveSettings(root,deps.permissions);}catch{return {status:'blocked',reason:'settings-not-saved',root,note:`Your settings could not be saved next to the install folder, so nothing was removed from ${root}. Next: make sure you can save files in the folder that holds the install folder, then run pots uninstall again.`};}
 deps.progress?.('Removing the program files...');
 const undo=[];if(saved)undo.push(['the copy of your settings',()=>removeSaved(saved)]);
 // Changed files are copied out unless the person said to delete them. What they said to remove although it was changed is always copied first.
 const texts=[];
 if(!deps.recoveryOrigin)try{
  const files=[];
  if(options.settings&&options.leftovers!=='remove'){const found=await leftovers([root],deps);files.push(...found.inside,...found.copies);}
  if(options.edited==='remove'){const changed=await editedThings([root],deps);files.push(...changed.programs);texts.push(...changed.entries.map((edit,i)=>({name:`settings-entries/${i+1}-${path.basename(edit.file)}`,bytes:edit.removed})));}
  if(dropTask)texts.push({name:`scheduled-task/${taskName}.xml`,bytes:Buffer.from('\ufeff'+taskXml,'utf16le')});
  if(files.length||texts.length)keptFolder=await keepFiles(root,files,texts,deps.permissions);
 }catch(e){if(saved)await removeSaved(saved).catch(()=>{});return {status:'blocked',reason:'settings-not-saved',root,note:`What you changed could not be copied out first, so nothing was removed from ${root}. Next: make sure you can save files in the folder that holds the install folder, then run pots uninstall again.`};}
 // A link named disabled is only removed, never followed.
 const dropLink=async base=>{const mark=path.join(base,'coordinator-resume','control','disabled');if((await fs.lstat(mark).catch(()=>null))?.isSymbolicLink()){await fs.rm(mark,{force:true});linkRemoved=true;}};
 // Runs the recorded undo steps, last first. The folder was moved first, so it is put back last.
 const rollback=async([problem,next,reason],e)=>{
  const failed=[];let kept;for(const [what,run] of undo.reverse())try{await run();}catch(x){failed.push(what);kept=x.recovery??kept;}
  // The copies of what the person changed go only when everything else went back: after a failed step they may be the only ones left.
  if(keptFolder&&!failed.length)try{await fs.rm(keptFolder,{recursive:true,force:true});}catch{failed.push('the copies of your changed files');}
  return failed.length?{status:'incomplete',root,reason:kept?'recovery-kept':'rollback-failed',recovery:kept,keptFolder,note:`${problem} Pi on the Side then could not put back: ${failed.join('; ')}.${keptFolder?` Copies of what you changed are in ${keptFolder}.`:''} Next: run pots install to repair, then run pots uninstall again.`,...detail(e)}
   :{status:'incomplete',root,reason,note:`${problem} Nothing was removed and everything is as it was. ${next}`,...detail(e)};
 };
 // root was resolved, ancestor/reparse-checked, ownership-qualified and fully re-inventoried above. Move it by same-volume rename, preserving its DACL, and verify the private destination before removing the app registration.
 try{if(deps.recoveryOrigin){await dropLink(root);await fs.rm(root,{recursive:true,force:false});}else recovery=await deps.recover(root,deps.permissions); }catch(e){if(saved)await removeSaved(saved).catch(()=>{});if(keptFolder)await fs.rm(keptFolder,{recursive:true,force:true}).catch(()=>{});return stopped(e);}
 if(recovery)undo.push(['the install folder',()=>putBack(recovery,root,deps.permissions)]);
 let step=['Pi on the Side could not finish removing itself.','Next: run pots uninstall again; if it comes back, send the Details to support.','removal-failed'];
 try{
  step=['Windows would not remove the Pi on the Side entry under Installed apps.','Next: run pots uninstall again.','registry-removal-failed'];
  if(savedRegistry)undo.push(['the Installed apps entry',()=>deps.registry.write(preview.id,{DisplayName:savedRegistry.name,DisplayVersion:savedRegistry.version,Publisher:savedRegistry.publisher,InstallLocation:savedRegistry.location,UninstallString:savedRegistry.command,PiOwnedRoot:savedRegistry.root,DisplayIcon:savedRegistry.icon})]);
  await deps.registry.remove(preview.id);step=['Windows still lists Pi on the Side under Installed apps.','Next: run pots uninstall again; if it comes back, remove the entry in Settings > Apps.','registry-remains'];if(await deps.registry.read(preview.id))throw Error('registry entry remains');
  step=['A startup file for the wake-ups could not be deleted.','Next: close any program that uses it, then run pots uninstall again.','removal-failed'];
  preservedExternal=await removeResumeExternal(root,launchers,undo);
  step=['A settings file that holds a Pi on the Side entry could not be changed.',UNUSABLE_NEXT,'removal-failed'];
  if(!deps.recoveryOrigin){deps.progress?.('Checking your assistants\' settings...');for(const row of rows)if(row.kind==='claude-desktop'&&await cutEntry(()=>planClaudeDesktop(root,row,deps),undo,texts))removed.entries=true;for(const row of rows)if(row.kind==='codex'&&await cutEntry(()=>planCodex(root,row,deps),undo,texts))removed.entries=true;}
  const skill=await removeAssistants(root,rows.filter(r=>r.kind==='claude-skill'),deps,removed,undo);preservedExternal=[...preservedExternal,...skill.files];takenOver.push(...skill.taken);
  if(removesTask){step=[`Windows would not delete the scheduled task ${taskName}.`,'Next: restart the PC, then run pots uninstall again.','removal-failed'];
   // Removed only while it carries Setup's mark or, after a yes for a changed one, while it is still exactly the task that was copied.
   const proof=dropTask?taskXml:resumeTaskMark(root);
   if(taskXml?.includes(proof))undo.push([`the scheduled task ${taskName}`,async()=>{if(await deps.tasks.query(taskName)===null){await deps.tasks.register(taskName,taskXml);await deps.tasks.start(taskName);}}]);
   const outcome=await deps.tasks.remove(taskName,proof);
   if(changedTask)task={name:taskName,state:dropTask&&outcome==='removed'?'removed':options.task?'kept':'unasked'};}
  if(final.record.claudeCode&&!deps.recoveryOrigin){step=['Claude Code\'s settings file could not be changed.',UNUSABLE_NEXT,'removal-failed'];for(const spot of claudeSpots(final.record))if(await cutEntry(()=>planClaudeCode(root,final.record,deps,spot),undo,texts))removed.entries=true;}
  step=['The pots command could not be deleted.','Next: close any program that uses it, then run pots uninstall again.','removal-failed'];
  const command=await removeAssistants(root,rows.filter(r=>r.kind==='pots-command'),deps,removed,undo);preservedExternal=[...preservedExternal,...command.files];takenOver.push(...command.taken);
 }catch(e){return rollback(e.changed?[changedText(e.file,e.label,e.differs),changedNext(e),'removal-failed']:e.file?[...fileAdvice(e),'removal-failed']:step,e);}
 // The folders Setup made for an assistant go once they are empty, deepest first; a link put there since is left.
 if(!deps.recoveryOrigin)for(const dir of [...final.record.createdDirs??[]].sort((a,b)=>b.length-a.length))if(path.isAbsolute(dir)&&(await fs.lstat(dir).catch(()=>null))?.isDirectory())await fs.rmdir(dir).catch(()=>{});
 // Past this point nothing can be put back. The pause link goes with the folder it was in; a permanent purge deletes the recovery folder last, and says plainly if Windows will not.
 const laneDataLeft=await removeLaneData(outside);
 if(recovery)try{await dropLink(recovery);}catch{/* a link inside the recovery folder the person keeps is part of that folder */}
 const commandRemoved=removed.command===true; // only what this uninstall really deleted: a command the person had already deleted is not claimed
 const facts={preservedExternal,takenOver,task,commandRemoved,entriesRemoved:removed.entries===true,savedTo:saved?.folder,keptFolder,pasted,cloud,handoff,linkRemoved,...(laneDataLeft.length?{laneDataLeft}:{})};
 if(recovery)deps.progress?.('Cleaning up the removed files...');
 try{if(options.purge&&recovery){await fs.rm(recovery,{recursive:true,force:false});await fs.rmdir(path.dirname(recovery));}else if(recovery)await removeNodeCopies(recovery,final.record.node);}catch{if(options.purge)return {status:'incomplete',root,reason:'purge-not-finished',leftovers:true,note:`Some files in ${recovery} could not be deleted because something is using them. Next: quit your assistant apps and OMP completely, then delete that folder yourself.`,recovery,...facts};/* a node copy kept in the recovery folder is harmless */}
 const done={root,activeFilesRemaining:0,registryPresent:false,recovery:options.purge?'none: permanent purge confirmed':recovery,...facts,scope:'Recorded installation only; modified external resume launchers are preserved. Unrecorded downloads, manual copies and host-installed adapters are not claimed removed.'};
 // The program is gone, but records of lanes that kept their state elsewhere are not: that is said, never reported as done.
 if(laneDataLeft.length)return {status:'incomplete',reason:'lane-data-left',leftovers:true,note:`Pi on the Side was removed, but it could not delete all of its records in these lane folders: ${laneDataLeft.join(', ')}. Next: close OMP and your assistant apps, then look in ${laneDataLeft.length===1?'that folder':'those folders'} and delete what you no longer need (a folder that is a link: delete the link itself, not what it points to).`,...done};
 return {status:'uninstalled',...done};
}
// Recovery folders are considered only for a confirmed permanent purge. Each
// archive must retain the selected installation's marker, original root and
// ownership hashes; unrecognized siblings cause a blocked result.
async function recoveryTargets(root,deps){
 const base=path.join(path.dirname(root),'Pi on the Side Recovery');if(await absent(base))return [];await plain(base,true);await deps.permissions.verify(base);const targets=[];
 for(const dir of await fs.readdir(base,{withFileTypes:true})){if(!dir.name.startsWith(installationId(root)+'-'))continue;if(!dir.isDirectory()||!new RegExp('^'+installationId(root)+'-'+uuid+'$').test(dir.name))throw Error('uninstall refused: unverified recovery archive');const container=path.join(base,dir.name);await plain(container,true);await deps.permissions.verify(container);const children=await fs.readdir(container);if(!children.length){targets.push({empty:container});continue;}if(children.length!==1||children[0]!=='installation')throw Error('uninstall refused: unverified recovery archive');targets.push({root:path.join(container,'installation'),container});}
 return targets;
}
// A half-written Installed-apps entry has no root. Its key is a hash of the root, so only this product's own partial write can look like that; skip it. Anything else that is not an absolute path is still refused by the caller.
export const listedRoots=async deps=>(await deps.registry.list()).filter(p=>typeof p==='string'&&p);
// Pausing the watchdog only serves the removal. When the uninstall ends with the install still in place, the pause Setup wrote is taken away
// again; a pause the owner wrote (Disable-Resume) is never Setup's to remove.
export async function uninstall(root,options={},deps=uninstallDefaults){
 // The person's choice about settings is a permanent removal either way: keeping them means saving a copy first.
 options={...options,purge:Boolean(options.settings)};
 const paused=[];
 try{return await uninstallAll(root,options,deps,paused);}
 finally{await unpause(paused);}
}
const unpause=async markers=>{for(const marker of markers){try{if((await fs.stat(marker)).size===0)await fs.unlink(marker);}catch{/* removed with the install */}}};
// --ui: pauses the watchdogs, previews the removal and asks the person the one question (`ask`). A preview that comes back blocked, an answer of cancel, or a window that fails or times out takes the pause away again, so a removal that never started does not leave wake-ups off.
export async function uiPreview(root,options,resumable,deps=uninstallDefaults,ask=uiConfirm,yes=uiYes){
 const paused=[];
 try{for(const target of resumable)if(await disableResume(target))paused.push(path.join(target,'coordinator-resume','control','disabled'));
  // Previewed as if every question were answered yes: what the person has not allowed stops the real removal, which says why.
  const preview=await uninstall(root,{...options,leftovers:'keep',edited:'remove'},deps);if(preview.status!=='preview'){await unpause(paused);return {preview,paused};}
  const mode=await ask(`Remove Pi on the Side from ${preview.installations.map(p=>p.root).join(', ')}? Close your OMP windows and assistant apps first. ${await settingsQuestion(root,preview.installations.map(p=>p.root))}`);if(mode==='cancel'){await unpause(paused);return {preview,paused,mode};}
  return {preview,paused,mode,extras:await askExtras(preview.installations.map(p=>p.root),options,deps,yes)};}
 catch(e){await unpause(paused);throw e;}
}
async function uninstallAll(root,options,deps,paused){
 // `orphans` (plain `pots uninstall`): besides this install, only an Installed-apps entry whose folder is gone and that is provably Setup's own is cleaned up; every other listed install is left alone. `all` takes every listed install.
 const listed=options.all||options.orphans?await listedRoots(deps):[],roots=options.all?listed:[root],orphanRoots=[];
 if(options.orphans&&!options.all)for(const p of listed)if(path.isAbsolute(p)&&p===path.resolve(p)&&p!==path.parse(p).root&&!same(p,root)&&await absent(p)&&(await previewUninstall(p,deps)).orphan){roots.push(p);orphanRoots.push(p);}
 if(!roots.some(p=>same(p,root)))roots.push(root);const unique=roots.filter((p,i)=>roots.findIndex(q=>same(p,q))===i);if(unique.some(p=>!path.isAbsolute(p)))throw Error('uninstall refused: foreign registry entry');
 if(options.all&&deps.audit){
  const unresolved=await deps.audit(unique);
  if(unresolved.length)return {status:'blocked',reason:'unresolved-external-copies',items:unresolved};
 }
 if(options.all)for(const base of new Set(unique.map(r=>path.join(path.dirname(r),'Pi on the Side Recovery')))){if(await absent(base))continue;await plain(base,true);const unknown=(await fs.readdir(base)).filter(name=>!unique.some(r=>name.startsWith(installationId(r)+'-')));if(unknown.length)return {status:'blocked',reason:'unverified-recovery-containers',items:unknown.map(name=>path.join(base,name))};}
 const allowed={...deps,...(options.leftovers?{leftovers:true}:{}),...(options.edited==='remove'?{edited:true}:{})};
 const targets=unique.map(root=>({root,deps:allowed,orphan:orphanRoots.some(p=>same(p,root))})),empty=[];
 if(options.purge)for(const p of unique)for(const item of await recoveryTargets(p,deps)){if(item.empty){empty.push(item.empty);continue;}targets.push({...item,deps:{...deps,recoveryOrigin:p,registry:{read:async()=>null,remove:async()=>{},list:()=>deps.registry.list()}}});}
 if(options.confirmOffline)for(const item of targets)if(!item.deps.recoveryOrigin&&!await absent(item.root)&&await disableResume(item.root))paused.push(path.join(item.root,'coordinator-resume','control','disabled'));
 const previews=[];for(const item of targets)previews.push(await previewUninstall(item.root,item.deps));if(previews.some(p=>!['ready','already-absent'].includes(p.status)))return {status:'blocked',installations:previews.map(({record,...p})=>p)};
 if(!options.confirmOffline)return {status:'preview',installations:previews.map(({record,...p})=>p),emptyRecoveryContainers:empty};
 // A leftover entry was chosen because its folder was gone. If the folder is back by now (a drive or network folder that reconnected), it is a working install again and plain uninstall leaves it alone.
 // What is asked about is looked up while the install record is still there.
 const extras=options.settings?await leftovers(unique,deps):null,copies=options.settings&&!options.all?await deps.audit?.([root]).catch(()=>[])??[]:[];
 // A recovery folder that cannot be deleted leaves its program removed all the same, so the other installs and the person's answers still get their turn.
 const programGone=r=>['uninstalled','already-absent'].includes(r.status)||['purge-not-finished','lane-data-left'].includes(r.reason);
 let reason;
 const results=[];for(const item of targets){if(item.orphan&&!await absent(item.root)){results.push({status:'already-absent',root:item.root,cameBack:true});continue;}const r=await uninstallInstallation(item.root,options,item.deps);results.push(r);if(!programGone(r))break;if(item.container){try{await deps.permissions.verify(item.container);await fs.rmdir(item.container);}catch{reason='recovery-container-remains';break;}}}
 if(!reason&&results.length===targets.length)for(const p of empty){try{await deps.permissions.verify(p);await fs.rmdir(p);}catch{reason='recovery-container-remains';break;}}
 if(!reason&&options.purge&&results.length===targets.length)for(const p of new Set(unique.map(r=>path.join(path.dirname(r),'Pi on the Side Recovery')))){if(!await absent(p)&&!(await fs.readdir(p)).length){try{await deps.permissions.verify(p);await fs.rmdir(p);}catch{reason='recovery-parent-remains';break;}}}
 const final={status:!reason&&results.length===targets.length&&results.every(r=>['uninstalled','already-absent'].includes(r.status))?'uninstalled':'incomplete',...(reason?{reason}:{}),installations:results};
 // What the person answered applies once every install is gone, even when something of an old recovery folder stays.
 const gone=unique.every(root=>results.some(r=>same(r.root,root)&&programGone(r)));
 // Keeping nothing covers what earlier uninstalls of these installs saved, too. This comes after the removal, so a stopped uninstall loses none of it.
 if(options.settings==='remove'&&gone){
  final.left=[];final.otherSaved=[];
  for(const parent of new Set(unique.map(r=>path.dirname(r))))for(const saved of await savedSettings(parent))
   if(savedFor(unique)(saved))await removeSaved(saved).catch(e=>e.kept?(final.unverified??=[]).push(...e.kept):final.left.push(saved.folder));else final.otherSaved.push(saved.folder);
 }
 if(options.settings&&gone){
  final.left??=[];final.deleted=[];final.copies=copies.map(item=>item.path);
  if(options.leftovers==='remove'){
   await removeLeftovers(extras,final);
   // A file inside an install folder that could only be moved aside is claimed deleted only when it is really gone.
   const now=file=>{const part=results.find(r=>r.reason==='purge-not-finished'&&file.startsWith(r.root+path.sep));return part?path.join(part.recovery,path.relative(part.root,file)):file;};
   for(const file of [...extras.inside,...extras.copies])if(await absent(now(file)))final.deleted.push(file);
   for(const part of results)if(part.preservedExternal)part.preservedExternal=part.preservedExternal.filter(file=>!final.deleted.includes(file));
  }
  // What another install took over is only named while it is still there (with --all that install removes it itself).
  for(const part of results)if(part.takenOver){const still=[];for(const file of part.takenOver)if(!await absent(file))still.push(file);part.takenOver=still;}
  // Saved settings must not go on claiming an OMP profile folder that was just removed.
  if(final.deleted.some(isProfile))for(const part of results)if(part.savedTo){const file=path.join(part.savedTo,'lane-starter','credit.json'),list=path.join(part.savedTo,SAVED_MANIFEST);
   // The list records the new content too, so a later removal still knows the file as the saved copy.
   await json(file).then(async({ompProfileFolder,...rest})=>{await writeJson(file,rest);const saved=await json(list);if(saved.hashes){saved.hashes['lane-starter/credit.json']=hash(await fs.readFile(file));await writeJson(list,saved);}}).catch(()=>{});}
  final.extras={...(options.leftovers==='remove'?{outside:[],empty:[],folders:[],outsideCopies:[],profile:[]}:{outside:extras.outside,empty:extras.empty,folders:extras.folders,outsideCopies:extras.outsideCopies,profile:extras.profile}),profileKept:extras.profileKept,asked:Boolean(options.leftovers),edited:options.edited==='remove'};
  const plan=extras.advisorLine;
  if(plan)final.advisorLine={file:plan.file,name:plan.name,line:plan.line,state:options.advisorLine==='restore'?(await plan.putBack(plan)?'restored':'failed'):options.advisorLine?'kept':'unasked'};
  // The API key: deleted only on a yes, and then checked.
  const had=deps.credential?await deps.credential.has():false;
  if(had===null)final.apiKey='unknown';
  else if(had&&options.apiKey==='remove'){await deps.credential.remove().catch(()=>{});final.apiKey=await deps.credential.has()===false?'removed':'failed';}
  else if(had)final.apiKey=options.apiKey==='keep'?'kept':'unasked';
 }
 return final;
}

const uiYes=async question=>await psRun("Add-Type -AssemblyName System.Windows.Forms;[string][Windows.Forms.MessageBox]::Show($env:PI_UNINSTALL_QUESTION,'Pi on the Side uninstall',[Windows.Forms.MessageBoxButtons]::YesNo,[Windows.Forms.MessageBoxIcon]::Question,[Windows.Forms.MessageBoxDefaultButton]::Button2)",{PI_UNINSTALL_QUESTION:question},300000)==='Yes';
async function uiConfirm(question){return psRun("$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Windows.Forms;$n=[Environment]::NewLine;$m=$env:PI_UNINSTALL_QUESTION+$n+$n+'YES: keep the settings.'+$n+'NO: remove everything.'+$n+'CANCEL: change nothing.';$a=[Windows.Forms.MessageBox]::Show($m,'Pi on the Side uninstall',[Windows.Forms.MessageBoxButtons]::YesNoCancel,[Windows.Forms.MessageBoxIcon]::Warning,[Windows.Forms.MessageBoxDefaultButton]::Button3);if($a -eq 'Yes'){'keep'}elseif($a -eq 'No'){'remove'}else{'cancel'}",{PI_UNINSTALL_QUESTION:question},300000);}
const uiShow=text=>psRun("Add-Type -AssemblyName System.Windows.Forms;[void][Windows.Forms.MessageBox]::Show($env:PI_UNINSTALL_RESULT,'Pi on the Side uninstall')",{PI_UNINSTALL_RESULT:text},300000);
// The window says it in sentences; the full record goes to the console only.
export function uiSentence(result,choice){
 const parts=result.installations??[],failed=parts.filter(part=>!['uninstalled','ready','already-absent'].includes(part.status)),why=failed.find(part=>!part.leftovers)??failed[0]??result;
 if(result.status==='uninstalled')return `Pi on the Side was removed.\n${uninstallNotes(result,choice)}`;
 const note=why.reason==='unverified-files'&&why.items.length>20?unknownNote(why.root,why.items,20):why.note;
 return (note??`Pi on the Side was not removed completely. Next: open PowerShell and run pots uninstall --details to see why.`)+(result.extras?`\n${uninstallNotes(result,choice)}`:'');
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 try {
  const [root,...flags]=process.argv.slice(2);
  if(root&&flags[0]==='--track-claude-code'&&flags.length===2){console.log(JSON.stringify(await trackClaudeCode(root,flags[1])));process.exit(0);}
  if(!root||flags.some(f=>!['--all','--ui','--confirm-offline','--keep-settings','--remove-settings',...EXTRA_FLAGS].includes(f))||new Set(flags).size!==flags.length||flags.includes('--keep-settings')&&flags.includes('--remove-settings')||flags.includes('--keep-changed-files')&&flags.includes('--remove-changed-files'))throw Error(UNINSTALL_ERRORS.at(-1));
  const options={all:flags.includes('--all'),confirmOffline:flags.includes('--confirm-offline'),settings:flags.includes('--keep-settings')?'keep':flags.includes('--remove-settings')?'remove':undefined,...extraFlags(flags)};
  const deps={...uninstallDefaults,...personalDeps()};
  if(!flags.includes('--ui')&&options.confirmOffline&&!options.settings){const asked=await chooseSettings(path.resolve(root),{interactive:()=>process.stdin.isTTY===true&&process.stdout.isTTY===true,ask:askLine});if(!asked.choice){console.log(asked.say);process.exit(asked.code);}options.settings=asked.choice;Object.assign(options,await askExtrasInTerminal([path.resolve(root)],options,deps,askLine));}
  let preview,paused=[];
  if(flags.includes('--ui')){
   const roots=options.all?await listedRoots(uninstallDefaults):[root];if(!roots.includes(root))roots.push(root);
   const resumable=[];for(const target of [...new Set(roots)])if(!await absent(target)){await rootPath(target);const record=await readRecord(target);if(record.software&&Object.keys(record.software).some(resumeLocation))resumable.push(target);}
   const shown=await uiPreview(root,{all:options.all,apiKey:options.apiKey,leftovers:options.leftovers,advisorLine:options.advisorLine,edited:options.edited,task:options.task},resumable,deps);preview=shown.preview;paused=shown.paused;
   if(preview.status!=='preview'){console.log(JSON.stringify(preview,null,2));await uiShow(uiSentence(preview));process.exit(1);}
   if(shown.mode==='cancel')process.exit(0);options.confirmOffline=true;options.settings=shown.mode;Object.assign(options,shown.extras);
  }
  let result;try{result=await uninstall(root,options,deps);}finally{await unpause(paused);}console.log(JSON.stringify(result,null,2));
  if(flags.includes('--ui'))await uiShow(uiSentence(result,options.settings));
  process.exitCode=['uninstalled','preview'].includes(result.status)?0:1;
 }catch(e){console.error(e instanceof HelperFailure?e.report():e.message===REVIEW?reviewText('pots uninstall'):UNINSTALL_ERRORS.includes(e.message)?e.message:'uninstall refused; inspect the installation locally');process.exitCode=1;}
}
