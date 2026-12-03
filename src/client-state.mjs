import fs from 'node:fs/promises';
import path from 'node:path';
import { claudeSettingsFiles, SERVER_NAME } from './clients.mjs';
import { bridgeChildren, claudeDataDirs } from './live.mjs';
import { inside } from './autosetup.mjs';

// One plain line per assistant app: is it on the newest version, does it need a restart, is an old copy still in use, is it connected at all.
// Everything here only reads: it never stops, starts or changes an app. Process facts come from deps.appProcesses and are asked for only when
// some app is set up, because a process list that cannot be read must say "can't tell" (never a guess) and never stops the command.
export const CHATGPT_INSTRUCTIONS_CHANGED = 'ChatGPT: the instructions text changed in this version. Run "pots instructions" and paste it into ChatGPT again.';
const CHATGPT_WEB = 'ChatGPT on the website can\'t use POTS. Use the desktop app.';
const QUIT_CLAUDE = 'Claude fully (right-click its icon by the clock, choose Quit)';

const readJson = file => fs.readFile(file, 'utf8').then(text => JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text)).catch(() => null);
const there = file => fs.access(file).then(() => true, () => false);
const plainName = value => String(value).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80);

// The old .mcpb copy of Pi on the Side, if the Claude app has one: it never updates. Only read, never changed. The name shown to the person is
// the one in the extension's own manifest.
async function claudeExtensions(env) {
  const store = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Claude-Data') : null, found = [];
  const folders = [...(env.APPDATA ? [path.join(env.APPDATA, 'Claude')] : []), ...(store ? (await fs.readdir(store).catch(() => [])).map(name => path.join(store, name)) : [])];
  for (const folder of folders) {
    const extensions = path.join(folder, 'Claude Extensions');
    for (const name of await fs.readdir(extensions).catch(() => [])) {
      const manifest = await readJson(path.join(extensions, name, 'manifest.json'));
      if (manifest?.name !== SERVER_NAME) continue;
      const settings = await readJson(path.join(folder, 'Claude Extensions Settings', name + '.json'));
      if (settings?.isEnabled !== false) found.push({ display: plainName(typeof manifest.display_name === 'string' && manifest.display_name.trim() ? manifest.display_name : manifest.name) });
    }
  }
  return found;
}

const CLAUDE_UNKNOWN = 'Claude: set up, but Pi on the Side can\'t tell if Claude needs a restart. If its tools look old, quit ' + QUIT_CLAUDE + ', then open it again.';
export async function clientLines({ deps, root, version, record }) {
  const launcher = path.join(deps.managed, 'bridge.mjs'), lower = value => path.resolve(value).toLowerCase();
  const activated = (await fs.stat(path.join(deps.managed, 'current.json')).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
  const recorded = kind => (record.assistants ?? []).filter(row => row.kind === kind);
  const absolute = value => typeof value === 'string' && path.isAbsolute(value);
  let asked; const processes = () => asked ??= Promise.resolve().then(() => deps.appProcesses()).then(rows => Array.isArray(rows) ? rows : null, () => null);

  // ---- what each app's settings say
  const claudeEntry = async file => {
    const entry = (await readJson(file))?.mcpServers?.[SERVER_NAME];
    if (entry === undefined) return 'none';
    const args = Array.isArray(entry?.args) ? entry.args : [];
    if (!args.some(arg => absolute(arg) && inside(arg, root))) return 'foreign';
    return args.some(arg => absolute(arg) && lower(arg) === lower(launcher)) && !(absolute(entry.command) && !await there(entry.command)) ? 'ok' : 'broken';
  };
  const codexFile = recorded('codex')[0]?.file ?? path.join(absolute(deps.env.CODEX_HOME) ? deps.env.CODEX_HOME : path.join(deps.home, '.codex'), 'config.toml');
  const codexText = await fs.readFile(codexFile, 'utf8').catch(() => null);
  const header = '[mcp_servers.' + SERVER_NAME + ']', at = codexText?.indexOf(header) ?? -1;
  let codex = 'none';
  if (at >= 0) {
    const body = codexText.slice(at + header.length).split(/\r?\n\[/)[0].replace(/\\\\/g, '\\'), command = /^command\s*=\s*"([^"]*)"/m.exec(body)?.[1];
    codex = body.toLowerCase().includes(lower(launcher)) && !(absolute(command) && !await there(command)) ? 'ok' : 'broken';
  }
  const extensions = await claudeExtensions(deps.env);
  let files = await claudeSettingsFiles({ env: deps.env });
  const codexSetUp = at >= 0 || recorded('codex').length > 0; // Codex and ChatGPT are only spoken of when the Codex settings hold, or held, our entry
  const list = files.length || recorded('claude-desktop').length || extensions.length || codexSetUp ? await processes() : null;
  if (list) files = await claudeSettingsFiles({ env: deps.env, claudeDataDirs: () => claudeDataDirs(list) });

  // ---- which running programs belong to which app
  const code = typeof record.claudeCode?.exe === 'string' ? lower(record.claudeCode.exe) : null, native = lower(path.join(deps.home, '.local')) + path.sep;
  const isClaudeApp = row => /^claude\.exe$/i.test(row.name) && !(typeof row.executable === 'string' && (lower(row.executable) === code || lower(row.executable).startsWith(native)));
  const children = list ? bridgeChildren(list) : [];
  const age = rows => rows.some(row => !(row.createdAt > 0)) ? null : rows.some(row => row.createdAt < activated) ? 'old' : 'new'; // a start time that could not be read is never a guess

  const lines = [];
  const line = (kind, text, why, problem = false) => lines.push({ kind, text, why, problem, action: !['current', 'not-open', 'info'].includes(kind) });

  // ---- Claude
  const states = await Promise.all(files.map(claudeEntry)), claudeApps = (list ?? []).filter(isClaudeApp);
  const claude = ['ok', 'foreign', 'broken', 'none'].find(state => states.includes(state)) ?? 'none';
  if (files.length || recorded('claude-desktop').length || extensions.length || claudeApps.length) {
    if (claude === 'foreign') line('not-set-up', 'Claude: it already has a different connection named ' + SERVER_NAME + ' that Pi on the Side did not create, so it was left alone. Delete that entry, then run "pots install" again.', 'a connection with that name is in Claude\'s settings file', true);
    else if (claude === 'broken') line('not-set-up', 'Claude: its Pi on the Side connection is out of date. Run "pots install" again.', 'Claude\'s settings file names a program or folder that is not the current one', true);
    else if (claude === 'none') line('not-set-up', 'Claude: not connected yet. Run "pots install" again.', files.length ? 'no connection in Claude\'s settings file' : 'no Claude settings folder was found', true);
    else if (list === null) line('unknown', CLAUDE_UNKNOWN, 'the list of running programs could not be read');
    else if (!claudeApps.length) line('not-open', `Claude: set up. It will use ${version} next time you open it.`);
    else {
      const kids = children.filter(child => isClaudeApp(child.app)).map(child => child.row), seen = age(kids.length ? kids : claudeApps);
      if (seen === null) line('unknown', CLAUDE_UNKNOWN, 'the start time of a running program could not be read');
      else if (seen === 'old') line('restart', `Claude: still running the old version. Quit ${QUIT_CLAUDE}, then open it again.`, 'its Pi on the Side program started before the upgrade');
      else line('current', `Claude: up to date (${version}).`);
    }
    for (const extension of extensions) line('old-copy', `Claude: an old copy of POTS is installed as a Claude extension, and it never updates. Open Claude, go to Settings, then Extensions, and turn off "${extension.display}". You only do this once.`, 'found in Claude\'s Extensions list', true);
  }

  // ---- Codex and ChatGPT (the ChatGPT desktop app reads the same Codex settings)
  const running = name => list === null ? null : children.filter(child => child.app.name.toLowerCase() === name).map(child => child.row);
  const appLine = (label, name, restart) => {
    if (codex !== 'ok') return line('not-set-up', `${label}: not connected yet. Run "pots install" again.`, codex === 'none' ? 'no connection in the Codex settings file' : 'the Codex settings file names a program or folder that is not the current one', true);
    const rows = running(name);
    if (rows === null) return line('unknown', `${label}: set up, but Pi on the Side can't tell if it needs a restart. If its tools look old, quit it fully and open it again.`, 'the list of running programs could not be read');
    const seen = age(rows);
    if (seen === null) return line('unknown', `${label}: set up, but Pi on the Side can't tell if it needs a restart. If its tools look old, quit it fully and open it again.`, 'the start time of a running program could not be read');
    if (seen === 'old') return line('restart', `${label}: still running the old version. ${restart}`, 'its Pi on the Side program started before the upgrade');
    line('current', `${label}: up to date (${version}).`);
  };
  if (codexSetUp) appLine('Codex', 'codex.exe', 'Close Codex (and any Codex window in a terminal) and start it again.');
  if (codexSetUp && (await there(path.join(root, 'coordinator-instructions', 'chatgpt-custom-instructions.txt')) || children.some(child => child.app.name.toLowerCase() === 'chatgpt.exe'))) {
    appLine('ChatGPT', 'chatgpt.exe', 'Quit ChatGPT fully and open it again.');
    line('info', CHATGPT_WEB);
  }
  return lines;
}
