import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { compareVersions } from './update.mjs';
import { fileHash } from './uninstall.mjs';

// Pi on the Side runs its bridge on its own Node (node/node-<version>/node.exe in the install folder), downloaded from nodejs.org,
// so a Node update by Windows Installer has no running file of ours to close. It stays on the major version that runs Pi on the
// Side, takes the newest release of it, and checks the download against the SHA-256 list published beside it. A file is never
// overwritten: a newer Node goes into a new folder, and old folders are left alone.

export const NODE_FOLDER = 'node';
export const CHECK_FILE = 'checked.txt';
const FOLDER = /^node-(\d+\.\d+\.\d+)$/;
const DIST = 'https://nodejs.org/dist';
const WAIT_MS = 180000, STEP_MS = 5000, HOUR_MS = 3600000, LOOKUP_MS = 15000, DOWNLOAD_MS = 180000;
const exeName = 'node.exe';

const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));

// The version a node program reports, as "24.23.0" (no leading v), or null when it cannot be run or says something else.
export const nodeVersion = exe => new Promise(resolve => {
  try {
    execFile(exe, ['--version'], { timeout: 10000, maxBuffer: 4096, windowsHide: true, shell: false },
      (error, stdout) => resolve(error ? null : (/^v(\d+\.\d+\.\d+)\s*$/.exec(String(stdout)) ?? [])[1] ?? null));
  } catch { resolve(null); }
});

// True while Windows Installer (msiexec.exe) is running: it may be replacing Node right now.
export const installerRunning = () => new Promise(resolve => {
  if (process.platform !== 'win32') { resolve(false); return; }
  execFile('tasklist.exe', ['/FI', 'IMAGENAME eq msiexec.exe', '/NH', '/FO', 'CSV'], { timeout: 15000, windowsHide: true },
    (error, stdout) => resolve(!error && /"msiexec\.exe"/i.test(String(stdout))));
});

// Waits (at most 3 minutes) for a running Windows Installer, so Pi on the Side does not race it.
async function waitForInstaller({ busy, sleep, say }) {
  if (!await busy().catch(() => false)) return;
  say('Windows Installer is running, so Pi on the Side is waiting up to 3 minutes for it to finish before it checks Node.');
  for (let waited = 0; waited < WAIT_MS; waited += STEP_MS) {
    await sleep(STEP_MS);
    if (!await busy().catch(() => false)) return;
  }
}

// The newest copy that still runs and reports the version its folder is named for, or null.
async function newestCopy(root, version) {
  const base = path.join(root, NODE_FOLDER);
  let names; try { names = await fs.readdir(base); } catch { return null; }
  const found = names.map(name => FOLDER.exec(name)).filter(Boolean).map(match => ({ version: match[1], exe: path.join(base, match[0], exeName) }))
    .sort((a, b) => compareVersions(b.version, a.version));
  for (const copy of found) if (await version(copy.exe) === copy.version) return copy;
  return null;
}

async function get(fetcher, url, ms) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response;
}

// The newest release of this major version listed on nodejs.org, as "24.23.0".
async function newestRelease(fetcher, major) {
  const list = await (await get(fetcher, `${DIST}/index.json`, LOOKUP_MS)).json();
  const found = (Array.isArray(list) ? list : []).map(item => /^v(\d+)\.\d+\.\d+$/.exec(String(item?.version))).filter(match => match && Number(match[1]) === major).map(match => match[0].slice(1));
  return found.sort((a, b) => compareVersions(b, a))[0] ?? null;
}

const distFile = arch => `${arch === 'arm64' ? 'win-arm64' : 'win-x64'}/node.exe`;
// The SHA-256 nodejs.org publishes for this version's node.exe.
async function publishedHash(fetcher, version, arch) {
  const sums = await (await get(fetcher, `${DIST}/v${version}/SHASUMS256.txt`, LOOKUP_MS)).text();
  const line = sums.split(/\r?\n/).map(row => /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(row.trim())).find(match => match?.[2] === distFile(arch));
  if (!line) throw new Error('no checksum line');
  return line[1].toLowerCase();
}

// Downloads and verifies Node before any executable is written.
async function download(fetcher, wanted, arch) {
  const expected = await publishedHash(fetcher, wanted, arch);
  const bytes = Buffer.from(await (await get(fetcher, `${DIST}/v${wanted}/${distFile(arch)}`, DOWNLOAD_MS)).arrayBuffer());
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('checksum mismatch');
  return { bytes, sha256: expected };
}

// The copies proven to be Node as nodejs.org publishes it: listed in the uninstall record with these bytes, or matching the published
// SHA-256 now. Uninstall removes only such copies, so a copy made by a version that recorded nothing is checked here.
async function verifiedCopies(root, known, fetcher, arch) {
  const base = path.join(root, NODE_FOLDER), copies = {};
  for (const name of await fs.readdir(base).catch(() => [])) {
    const version = FOLDER.exec(name)?.[1];
    if (!version) continue;
    try {
      const digest = await fileHash(path.join(base, name, exeName));
      if (known[name] === digest || await publishedHash(fetcher, version, arch) === digest) copies[name] = digest;
    } catch { /* offline or unreadable: not recorded, so uninstall keeps it */ }
  }
  return copies;
}

// Makes sure the install folder holds a verified download of the newest Node of the major version that runs Pi on the Side, and
// returns it to use. The lookup for a newer one is made at most once an hour while a copy exists (the time is kept in node/checked.txt),
// and a lookup that fails is skipped silently. Any problem keeps the best copy already there (or none, so the caller keeps the
// system Node entry) and says so in plain words in `notes`.
// An install passes `known` (the digests its uninstall record holds) and gets `copies`, the proven ones to record; `made` is filled with
// the folder and digest of a copy this call makes, so that a failed install can take back exactly that one.
export async function ownNode({ root, source = process.execPath, permissions, version = nodeVersion, fetcher = fetch, arch = process.arch, now = Date.now,
  busy = installerRunning, sleep = sleepFor, say = () => {}, known, made: mine = {} }) {
  const notes = [];
  await waitForInstaller({ busy, sleep, say });
  const existing = await newestCopy(root, version);
  const copies = known ? await verifiedCopies(root, known, fetcher, arch) : {};
  // The system Node is the one a pots command runs on and the uninstall command uses: never a copy inside the install folder.
  const inside = file => { const r = path.relative(root, file); return r !== '' && !r.startsWith('..') && !path.isAbsolute(r); };
  const system = inside(source) ? null : source;
  const kept = extra => ({ exe: existing?.exe ?? null, system, notes: extra, copies });
  const base = path.join(root, NODE_FOLDER), stamp = path.join(base, CHECK_FILE);
  if (existing) {
    const last = Number(await fs.readFile(stamp, 'utf8').catch(() => NaN)), at = now();
    if (last <= at && at - last < HOUR_MS) return { ...kept(notes), version: existing.version, changed: false };
  }
  const running = await version(source), major = running ? Number(running.split('.')[0]) : null;
  if (major === null) { notes.push('Pi on the Side could not read the version of the Node that runs it, so it did not download its own Node.'); return kept(notes); }
  if (existing) await fs.writeFile(stamp, String(now())).catch(() => {});
  let wanted = null;
  try { wanted = await newestRelease(fetcher, major); } catch { /* offline or nodejs.org unreachable */ }
  if (!wanted) {
    if (!existing) notes.push('Pi on the Side could not look up Node on nodejs.org, so the connection keeps using the Node that is on this PC. Next: run pots install again when this PC is online.');
    return kept(notes);
  }
  if (existing && compareVersions(existing.version, wanted) >= 0) return { ...kept(notes), version: existing.version, changed: false };
  const folder = path.join(base, 'node-' + wanted), target = path.join(folder, exeName);
  let made = false, bytes, sha256;
  try {
    await fs.mkdir(base, { recursive: true }); await permissions?.protect(base, true);
    await fs.mkdir(folder); made = true; mine.folder = folder;
    await permissions?.protect(folder, true);
    ({ bytes, sha256 } = await download(fetcher, wanted, arch));
    mine.sha256 = sha256;
    await fs.writeFile(target, bytes, { flag: 'wx' });
    mine.written = true;
    if (await version(target) !== wanted) throw new Error('version check failed');
  } catch (error) {
    if (made) {
      // This run made the folder, so a file left in it (even half written) is its own. EEXIST means someone else's file.
      if (error.code !== 'EEXIST' && bytes) await fs.unlink(target).catch(() => {});
      await fs.rmdir(folder).catch(() => {});
      delete mine.folder; // already taken back here, so a failed install has nothing to undo for it
    } else if (error.code === 'EEXIST') {
      notes.push(`Node ${wanted} was not downloaded because its folder already exists. Pi on the Side left that folder alone and kept using its current Node. Next: move the folder "${folder}" somewhere safe, then run pots install again${existing ? ' in an hour' : ''}.`);
      return kept(notes);
    }
    notes.push(`Pi on the Side could not download or check Node ${wanted} from nodejs.org, so ${existing ? 'it keeps the Node it already had' : 'the connection keeps using the Node that is on this PC'}. Next: run pots install again.`);
    return kept(notes);
  }
  if (!existing) await fs.writeFile(stamp, String(now())).catch(() => {});
  notes.push(`Pi on the Side now runs on its own Node ${wanted}, downloaded from nodejs.org, so a later Node update on this PC cannot close it.`);
  return { exe: target, version: wanted, system, changed: true, notes, copies: { ...copies, ['node-' + wanted]: sha256 } };
}

// Before Pi on the Side starts something on its Node: when a copy exists, looks for a newer one (at most once an hour) and downloads it.
// True when a newer copy was just made, so the caller moves the assistant entries to it. A first copy is for an install to make.
export async function refreshCopy(options) {
  if (!await newestCopy(options.root, options.version ?? nodeVersion)) return false;
  const result = await ownNode(options);
  for (const note of result.notes) (options.say ?? (() => {}))(note);
  return result.changed === true;
}
