// OMP commands that start with a slash: the one list of what may be sent to a lane, how each is run, and every sentence a person
// reads about it. Nothing here touches files or OMP, so the CLI, the assistant tools and the lane all use the same rules.

// A command nobody has picked up within this long is never sent. A command that waits for the lane is dropped after a day.
export const COMMAND_HOLD_MS = 5 * 60 * 1000;
export const COMMAND_EXPIRY_MS = 24 * 60 * 60 * 1000;
// The longest the lane waits for OMP to finish a command it has accepted (a compaction) before it stops waiting for proof.
export const INFLIGHT_MS = 15 * 60 * 1000;
export const MAX_OPEN_COMMANDS = 64;
export const FINISHED_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_COMMAND_TEXT = 4000;

// One line: a name, an optional ":name" part (skills), then one space and plain text. No control characters of any kind
// (escape, carriage return, line feed, tab, the 8-bit control range, line and paragraph separators), so a line can never carry keystrokes.
const TEXT = '[^\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029]';
const LINE = new RegExp(`^/([a-z][a-z0-9-]{0,39})(?::([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?(?: (${TEXT}{1,${MAX_COMMAND_TEXT}}))?$`);
// A model name exactly as OMP lists it (full id, provider/id, a partial name, @role, :level); only a syntax bound, never a list.
const SELECTOR = /^[a-zA-Z0-9_.:/+@-]{1,240}$/;
const LEVEL = /^[a-z][a-z0-9-]{0,15}$/;

// args: 'none' (OMP itself passes any text after this command on to the model, so none is allowed) | 'text' (optional) | 'text!' (required: without it OMP opens a menu).
// route: 'mapped' (an OMP call with a proof) | 'typed' (needs the typed route, off until proven) | 'mapped|typed' (the simple form is mapped, any other form is typed).
// when: 'any' (may run while a task runs) | 'idle' (waits for the current task to end).
// proof: what shows that OMP did it. required: no proof means failed. holds: 'plans' (queued tasks wait) | 'model' (queued tasks wait until a model proof) | 'none'.
const entry = (name, args, route, when, proof, holds, required = false) => ({ name, args, route, when, proof, holds, required });
export const COMMANDS = Object.freeze(Object.fromEntries([
  entry('model', 'text!', 'mapped', 'idle', 'model', 'model', true),
  entry('switch', 'text!', 'typed', 'any', 'model', 'model', true),
  entry('effort', 'text!', 'mapped|typed', 'any', 'thinking', 'none'),
  entry('compact', 'text', 'mapped|typed', 'idle', 'compact', 'plans'),
  entry('handoff', 'text', 'mapped|typed', 'idle', 'compact', 'plans'),
  entry('clear', 'none', 'typed', 'idle', 'clear', 'plans', true),
  entry('fresh', 'none', 'typed', 'idle', 'received', 'none'),
  entry('retry', 'none', 'typed', 'idle', 'turn', 'plans'),
  entry('shake', 'text', 'typed', 'idle', 'received', 'plans'),
  entry('modelpreset', 'text!', 'typed', 'idle', 'model', 'model'),
  entry('plan', 'none', 'typed', 'idle', 'mode', 'plans'),
  entry('vibe', 'none', 'typed', 'idle', 'mode', 'plans'),
  entry('goal', 'text', 'typed', 'idle', 'mode', 'plans'),
  entry('loop', 'text', 'typed', 'idle', 'mode', 'plans'),
  entry('fast', 'none', 'typed', 'any', 'received', 'none'),
  entry('slow', 'none', 'typed', 'any', 'received', 'none'),
  entry('ultrafast', 'none', 'typed', 'any', 'received', 'none'),
  entry('rename', 'text', 'typed', 'any', 'received', 'none'),
].map(row => [row.name, Object.freeze(row)])));
// Commands the lane finds by asking OMP (skills, prompt files, extension commands): typed, and they wait for the current task to end.
const DYNAMIC = { skill: entry('skill', 'text', 'typed', 'idle', 'turn', 'plans'), prompt: entry('prompt', 'text', 'typed', 'idle', 'turn', 'plans'),
  extension: entry('extension', 'text', 'typed', 'idle', 'received', 'plans') };

// Every other OMP command name, with the reason it is never sent. A name that is on neither list is a skill, prompt or extension command.
const group = (key, names) => names.split(' ').map(name => [name, key]);
const REFUSED = new Map([
  ...group('picker', 'settings setup providers plan-review copy context extensions status agents hub subagents git local login logout marketplace debug models'),
  ...group('session', 'new resume fork delete branch rewind tree exit quit q restart move wt worktree collab join leave'),
  ...group('dialog', 'omfg btw guided-goal tan'),
  ...group('window-only', 'usage jobs stats changelog hotkeys tools dirs trace todo session plugins plugin'),
  ...group('bridge', 'bridge'),
  ...group('not-allowed', 'live record pause forget-approvals security ssh mcp commit force ratchet prewalk advisor skillful extended-context computer browser open schedule memory cleanse add-dir remove-dir export dump share reload-plugins skills pin unpin queue'),
]);
export const REFUSED_NAMES = new Set(REFUSED.keys());

const REFUSAL = (key, cmd) => ({ ok: false, key: 'refused-' + key, cmd });
// What OMP accepts as a model: one selector, or one selector and --session (the session-only change, which OMP runs as /switch).
function modelForm(args) {
  const parts = args.split(' ').filter(Boolean);
  const session = parts.filter(part => part === '--session');
  const names = parts.filter(part => part !== '--session');
  return names.length === 1 && session.length <= 1 && SELECTOR.test(names[0]) ? { name: names[0], session: session.length === 1 } : null;
}
// Turns one line into what to run, or into the reason it is refused. `listed` (the lane only): what OMP says its skill, prompt and
// extension commands are, as [{ name, source }]; the CLI has none and accepts a name that no built-in uses, and the lane checks it again.
export function parseCommand(text, { listed } = {}) {
  if (typeof text !== 'string' || !text.startsWith('/')) return { ok: false, key: 'refused-free-text', cmd: '' };
  const found = LINE.exec(text), shown = /^\/[A-Za-z][A-Za-z0-9-]{0,39}/.exec(text)?.[0] ?? '';
  if (!found || text.length > 4096) return { ok: false, key: 'refused-args', cmd: shown };
  const [, name, suffix, rawArgs = ''] = found, cmd = '/' + name + (suffix ? ':' + suffix : '');
  const args = rawArgs.trim();
  const builtin = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  const group = REFUSED.get(name);
  if (group === 'session' && name === 'resume' && !suffix && !args) return REFUSAL('picker', cmd);
  if (group) return REFUSAL(group, cmd);
  // Only a skill, or a command OMP lists with its own ":" in the name, takes that part; for a built-in OMP would read it
  // as the start of its text, so it is never sent.
  if (suffix && builtin) return REFUSAL('args', cmd);
  let row = builtin;
  if (!row) {
    if (name === 'skill' && !suffix) return REFUSAL('unknown', cmd);
    let dynamic = name === 'skill' ? 'skill' : 'extension';
    if (listed) {
      // A skill name must be one OMP lists as a skill, and a prompt or extension name must not be taken for one.
      const wanted = name === 'skill' ? ['skill:' + suffix, suffix] : [cmd.slice(1)], sources = name === 'skill' ? ['skill'] : ['prompt', 'extension'];
      const there = Array.isArray(listed) ? listed.find(item => wanted.includes(item?.name) && sources.includes(item?.source)) : undefined;
      if (!there) return REFUSAL('unknown', cmd);
      dynamic = there.source;
    }
    row = DYNAMIC[dynamic];
  }
  if (row.args === 'none' && args) return REFUSAL('args', cmd);
  if (row.args === 'text!' && !args) return REFUSAL('picker', cmd);
  const parsed = { ok: true, cmd, name, args, entry: row, line: '/' + name + (suffix ? ':' + suffix : '') + (args ? ' ' + args : ''), mapped: false };
  if (name === 'model' || name === 'switch') {
    const form = modelForm(args);
    if (!form || (name === 'switch' && form.session)) return REFUSAL('args', cmd);
    parsed.model = form.name;
    if (name === 'model' && form.session) Object.assign(parsed, { entry: COMMANDS.switch, line: '/switch ' + form.name });
    else if (name === 'model') parsed.mapped = true;
  } else if (name === 'modelpreset') {
    if (!/^switch [A-Za-z0-9._-]{1,64}$/.test(args)) return REFUSAL('args', cmd);
  } else if (name === 'shake' && args && !['elide', 'images', 'thinking'].includes(args)) {
    return REFUSAL('args', cmd);
  } else if (name === 'effort' && !LEVEL.test(args)) {
    return REFUSAL('args', cmd);
  } else if (row.route === 'mapped|typed') {
    // The simple form is run through OMP's own call; any other form (focus text, extra words) is typed as it is.
    parsed.mapped = name === 'effort' || args === '';
    if (name === 'effort') parsed.level = args;
  }
  return parsed;
}

// The state a ticket is in, as a person reads it. `ahead`: an earlier command is still running or waiting.
export function ticketView({ request, receipt, now, ahead = false }) {
  const parsed = parseCommand(request?.command), required = parsed.ok && parsed.entry.required;
  const age = now - (request?.createdAt ?? now), state = receipt?.state ?? 'new';
  const waiting = reason => ({ status: 'waiting', reason });
  const stale = !receipt?.seenAt && age > COMMAND_HOLD_MS;
  switch (state) {
    case 'new': return stale ? { status: 'timed out', reason: 'not-seen' } : waiting('waiting-pickup');
    case 'queued':
      if (request && now > request.expiresAt) return { status: 'timed out', reason: receipt.seenAt ? 'expired' : 'not-seen' };
      if (stale) return { status: 'timed out', reason: 'not-seen' };
      return waiting(ahead ? 'waiting-queue' : receipt.reason ?? 'waiting-pickup');
    case 'dispatching': return { status: 'running', reason: 'running' };
    case 'verified': return { status: 'done', reason: 'done', confirmed: true };
    case 'returned-unverified': return required ? { status: 'failed', reason: 'failed' } : { status: 'done', reason: 'received-only', confirmed: false };
    case 'mismatch': case 'failed': return { status: 'failed', reason: receipt.reason ?? 'failed' };
    case 'unsupported': return { status: 'refused', reason: receipt.reason ?? 'refused-model' };
    case 'cancelled': return { status: 'cancelled', reason: 'cancelled' };
    case 'expired': return { status: 'timed out', reason: receipt.reason ?? 'expired' };
    default: return { status: 'failed', reason: 'failed' };
  }
}
export const isFinishedView = status => !['waiting', 'running'].includes(status);

// Every sentence is plain words. <cmd> is the command name only, never its text; technical detail goes under Details.
export const SAY = {
  saved: 'Lane <lane>: <cmd> was saved and will run in order.',
  'saved-busy': 'Lane <lane>: <cmd> was saved. It runs when the lane finishes its current task.',
  'waiting-pickup': 'Waiting for the lane to pick it up.',
  'waiting-busy': 'Waiting for the lane to finish its current task.',
  'waiting-queue': 'Waiting for an earlier command to finish first.',
  'waiting-question': 'Waiting: the lane is showing a question. Next: answer it, then the command runs.',
  'waiting-compaction': 'Waiting for the lane to finish shrinking its conversation.',
  'waiting-window': 'Waiting: something is typed in the lane window, or another view is open there. The command runs when it is clear.',
  'waiting-model': 'Waiting for the lane to settle before changing the model.',
  running: 'Running now in the lane.',
  done: 'Done. OMP confirmed it.',
  'received-only': 'Done. OMP took the command, but it gives no way to check the result.',
  'refused-picker': 'Not sent: <cmd> opens a menu in the lane window, and nobody should have to answer it. Next: send it with a value, for example /effort high or /model <name>.',
  'refused-session': 'Not sent: <cmd> would start or switch the OMP session, and the lane would stop taking tasks. Next: start a new lane instead.',
  'refused-dialog': 'Not sent: <cmd> asks a question in the lane window that nothing here can answer. Next: do it in the lane window yourself, or leave it out.',
  'refused-window-only': 'Not sent: <cmd> only shows something in the lane window, and its answer cannot be read back. Next: use pots lane list or the lane status tool.',
  'refused-bridge': 'Not sent: /bridge controls this bridge itself and cannot be sent through it.',
  'refused-not-allowed': 'Not sent: <cmd> is not on the list of commands that may be sent. Next: ask the owner whether it should be added.',
  'refused-custom-args': 'Not sent: an assistant cannot add words after <cmd>, because they reach the model as instructions. Next: send <cmd> on its own, queue the work as a task, or ask the owner to run it with pots lane command.',
  'refused-unknown': 'Not sent: this lane\'s OMP has no command called <cmd>. Next: check the spelling.',
  'refused-args': 'Not sent: the words after <cmd> are not allowed. Next: use one line of plain text with no special characters, in the form OMP accepts.',
  'refused-free-text': 'Not sent: only an OMP command that starts with / can be sent here, and plain text is never sent as a command. Next: to give a lane a task, use pots queue.',
  'refused-model': 'Not sent: OMP could not use that model name. Next: check the name against the models OMP lists, then send it again.',
  unavailable: 'Not sent: this OMP does not offer what <cmd> needs.',
  'typing-off': 'Not sent: <cmd> can only be typed into the lane window, and typing is switched off for this lane. Next: ask the owner to switch it on after the proof check.',
  'typing-unavailable': 'Not sent: this OMP cannot take typed commands from the bridge.',
  'not-taken': 'Failed: the lane did not confirm it took <cmd>. It will not be sent again. Next: check the lane window before using typing again.',
  failed: 'Failed: <cmd> could not be completed or checked. It will not be sent again. Next: check the lane before sending it again.',
  restarted: 'Failed: the lane restarted while <cmd> was running. It will not be sent again. Next: check the lane, then send it again if it is still needed.',
  cancelled: 'Cancelled. It will not run.',
  'cancel-too-late': 'Too late to cancel: <cmd> is already running or finished.',
  'not-seen': 'Timed out: the lane did not pick up <cmd> within 5 minutes (it may be closed or its bridge is off). It will not run. Next: run pots lane list, then send it again.',
  expired: 'Timed out: <cmd> waited too long and will not run. Next: send it again if it is still needed.',
  'queue-full': 'Lane <lane> already has 64 commands waiting, so this one was not saved. Next: wait for them to run, or cancel some.',
  'command-in-task': 'This task starts with an OMP command, so it was not queued as a task. Next: send it as a command instead, with pots lane command or the bridge_command tool.',
  'id-used': 'That id was already used for another command.',
  'incomplete-ticket': 'That command was not saved all the way. Next: cancel that id before sending the command again.',
  'no-lane': 'There is no lane called <lane>. Next: run pots lane list to see the lane names.',
  'no-command': 'There is no command with that id for lane <lane>.',
};
export const say = (key, { cmd = '', lane = '' } = {}) => (SAY[key] ?? SAY.failed).replaceAll('<cmd>', cmd).replaceAll('<lane>', lane);
export const COMMAND_IN_TASK = SAY['command-in-task'];
// The reasons a receipt may carry: only keys of the table above, never text from OMP.
export const isReason = key => typeof key === 'string' && Object.hasOwn(SAY, key);
// A task whose text starts with a command OMP would run is refused as a task: a command must never be sent to the model as text.
// The sender has no list of the lane's custom commands. Refuse a command-shaped first word, but not a path such as /etc/hosts.
export const startsWithCommand = text => typeof text === 'string' && /^\s*\/[a-z][a-z0-9-]*(?::[a-z0-9][a-z0-9._-]*)?(?:\s|$)/i.test(text);
