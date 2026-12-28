# Who may send work to a lane

Any assistant on this PC (Claude, Codex, ChatGPT) and the `pots` command in a normal PowerShell window can queue tasks, send commands, switch models and cancel for any lane. A connected assistant can also answer a lane's question; the `pots` command cannot (answer it in the lane window). There is no credential file to find and nothing to set up.

One rule stays: nothing running inside an OMP lane may send work to any lane. A lane's OMP has `OMP_BRIDGE_CONFIG` set, and everything it runs inherits it, so a write from there is refused with "This was run from inside an OMP lane, and a lane may not send tasks or commands to any lane, so nothing was changed." Send it from your assistant or from a normal PowerShell window instead. Reading status is never refused.

Each write takes a short per-lane write lock, `controller-<session-id>.lock` in the lane's state folder, so two writers cannot collide. The lock records when it was taken. A lock older than 60 seconds was left by a crash and is removed on the next write; a fresh one gives "controller write busy", and you try again in a moment.

```powershell
pots lane send <lane-name> "<task>"
```

queues one task into a running lane by its name. To start a new lane rather than send to one that exists, use `pots lane new <name> --task <file>`; see [Starting a lane](lane-starter.md). Lanes started that way end with the line `LANE-FINISHED` and answer advisor notes before they count as finished. It exits with 3 and a warning when no OMP is running for the lane (the task waits). For a lane that auto-close closed, `pots lane send` saves the task, names `pots lane restore` and exits 3; the assistant tool `bridge_enqueue` saves nothing and says to restore the lane first.
Every send checks the current lane list first. When `pots` cannot find or read the lane it says "There is no lane called X. Next: run pots lane list to see the lane names." and queues nothing. The assistant tools answer a name that is not a lane with "There is no lane called X. Lanes now: ..." (named connections) or `unknown connection` (a single setup), and change nothing.

The `bridge_status` tool shows `controller: { mode: 'open' }` for every lane; it reads no file, so a damaged controller file can never fail a status call.

## Only for going back to 1.0.16

Version 1.0.16 needed a private credential file and an owner record for every write. This version no longer does, but it still makes the install's `credentials\controller.json` and the owner record `controller-<session-id>.json` in each lane's state folder, and it does not change them, so rolling back to 1.0.16 keeps working. The commands below are kept for that case. Keep the credential file private; never paste its contents into chat.

```powershell
node bin/bridge.mjs controller-create "C:\Private Bridge\claude-controller.json"
node bin/bridge.mjs controller-acquire "C:\Private Bridge\example-state" "C:\Private Bridge\claude-controller.json"
node bin/bridge.mjs controller-handoff "C:\Private Bridge\example-state" "C:\Private Bridge\claude-controller.json" "C:\Private Bridge\other-controller.json"
```

A handoff changes the owner record only; it changes no plans, receipts, saved history or provider/model, and an identical MCP enqueue retry keeps its original ID and returns its existing state. CLI `queue` always creates a fresh ID and is not an idempotent retry interface. Never turn an uncertain request into a fresh-ID duplicate.

## OMP commands for a lane (slash commands)

A lane can be sent an OMP command that starts with a slash, such as `/compact`. A command is never placed in a plan, and text that does not start with `/` is refused: it is neither run nor sent to the model. Words after a command are different: OMP can hand them to the model.

```powershell
pots lane command <lane-name> "/compact" [--wait]
pots lane command-status <lane-name> [<command-id>]
pots lane command-cancel <lane-name> <command-id>
```

The assistant tool `bridge_command` does the same (send, check by id, cancel), with one limit: it takes a skill, prompt or extension command, `/goal` and `/loop` only with no words after them, and refuses them otherwise, because OMP hands those words to the model as instructions. An assistant sends such a command on its own, or queues the work as a task with `bridge_enqueue`; `pots lane command`, which you run yourself, takes the words. Other built-in commands keep their words from both, including `/compact` and `/handoff`, whose focus words can reach the model. Sending and canceling need no credential (a lane's own OMP is refused); reading a status never does. A command is saved at once as a ticket, even while the lane is busy, and the lane runs its tickets one at a time, in the order they were sent. A lane that auto-close closed (or is closing) refuses new commands and saves nothing; run `pots lane restore <lane-name>` and send it again. Each ticket shows one status (waiting, running, done, refused, failed, cancelled or timed out) with a short reason in plain words; `command-status <lane-name> <command-id>` adds the technical details. A ticket that no lane picks up within 5 minutes, or that waits more than 24 hours (5 minutes for a model change), is timed out and never runs later. A command is never sent again once the lane has taken it; after an OMP restart it reads failed. At most 64 commands can wait for one lane. `pots lane list` and `bridge_lanes_status` show the command that is running or waiting first, and a failed one counts as needing attention.

Only a fixed list is accepted: `/model`, `/switch`, `/effort`, `/compact`, `/handoff`, `/clear`, `/fresh`, `/retry`, `/shake`, `/modelpreset switch`, `/plan`, `/vibe`, `/goal`, `/loop`, `/fast`, `/slow`, `/ultrafast`, `/rename`, and the skill (`/skill:<name>`), prompt and extension commands that the lane's OMP lists. A command takes any words after it that OMP itself accepts for it (from `bridge_command`, a skill, prompt or extension command, `/goal` and `/loop` take none), as one line of at most 4,000 characters with no control characters; a command that OMP does not let take words (`/clear`, `/fresh`, `/retry`, `/plan`, `/vibe`, `/fast`, `/slow`, `/ultrafast`) takes none, because OMP would send those words to the model, and `/shake` takes only `elide`, `images` or `thinking`. `/compact`, `/handoff`, `/clear` and every command that changes the conversation wait for the current task to end; small settings (`/effort`, `/switch`, `/fast`, `/slow`, `/ultrafast`, `/rename`) may run at once. Queued tasks wait behind a conversation-changing command, but new tasks are still accepted. Never sent, with the reason shown: commands that open a menu (for example `/model` or `/effort` with no value), that start or switch the OMP session (`/new`, `/resume`, `/exit` and the like, which would cut the lane off), that ask a question in the lane window, that only show something there, `/bridge` (it controls this bridge itself, so it is refused here on purpose: type `/bridge enable`, `/bridge disable` or `/bridge status` in the lane's own OMP window), and every other built-in command. A built-in is added only on the owner's word.

`/model <name>` takes every form OMP's own model list resolves (a full id, `provider/id`, or a short name only one model matches) and keeps its meaning (OMP's `setModel` call). Add `--session` for the session-only change; it is run as OMP's `/switch <name>`, which needs the typed route below.

### Two ways a command runs

- **OMP's own calls.** `/model <name>` and `/effort <level>` use calls OMP gives to extensions, and so do the plain `/compact` and `/handoff` while typing is off for the lane (when it is on, they are typed). Each is proven by OMP's own report where OMP gives one (the running model, the thinking level, a finished compaction); where it gives none, the ticket reads done with "OMP took the command, but it gives no way to check the result".
- **Typed.** Every other command, and `/compact` or `/handoff` with words after it, is entered as keyboard input in the lane window, exactly as a person would type it. OMP has no supported way to do this, so it is **off by default** for every lane, and a command that needs it is refused (`typing-off`) while it is off. It is switched on for one lane at a time, and only after a check passed for the OMP version the lane runs:

```powershell
pots lane command-typing <scratch-lane-name> prove --other-model <a model name different from the lane's own>
pots lane command-typing <lane-name> on
pots lane command-typing <lane-name> off
```

Use `prove` only on a scratch lane that is idle with nothing queued. Pick a different model from the same provider using `omp models`. The check puts a draft in the input box and makes sure a command waits for ten seconds. It then types commands to change the model and switch back, shrink the conversation after two short tasks, and clear the conversation without losing the lane. Only the check's own commands can use its temporary typing access. It never retries. If the model change cannot be confirmed, it sends one command to switch the lane back to its own model, and says so plainly if that cannot be confirmed either. When typing is on, leave the lane window alone: a menu that you open may take the Enter key instead. If the lane cannot confirm that it took a command, it does not send that command again.

To give a lane a task, use `pots queue`; a task that starts with an OMP command is refused and points to the command forms above.

The old forms `node bin/bridge.mjs command <state-folder> <id> "/model <name>"`, `command-status` and `command-cancel` still work and apply the same rules.

### Switching a lane's model

Pi on the Side keeps no list, table or alias of model names. A model name is accepted only when OMP itself confirms it, live, at the moment of use: through OMP's own model resolver (`ctx.models`, the same resolution as `omp --model`) and its list of available models. A model you subscribe to tomorrow works without any change here. Use the name exactly as `omp models` lists it, or any short name OMP's own resolver accepts.

```powershell
node bin/bridge.mjs model "C:\Private Bridge\example-state" <model-name>
node bin/bridge.mjs queue "C:\Private Bridge\example-state" "<task>" --model <model-name>
node bin/bridge.mjs lane-task "C:\Private Bridge\example-state" <model-name> "<task>"
```

`lane-task` is the same check as `queue --model` with a plain error and a non-zero exit instead of JSON. The MCP tool `bridge_enqueue` takes the same optional `model` field and applies the same check before it stores anything.

- An unknown name is refused with a plain message that lists what OMP reports as available (`bridge_enqueue` answers only "model switch not verified; task not sent"). A bare name that more than one provider carries is refused as ambiguous and lists the exact `provider/id` choices; use one of those.
- A switch is never trusted because `setModel` returned true. After switching, OMP's own report of the running model is read (a few times, in case it lags). Only a match gives receipt state `verified`. `mismatch` (OMP reports a different model) and `returned-unverified` (OMP reports no model) are errors; both record a `model_mismatch` lane event, and `model_switched` is recorded only for a proven switch.
- `model` exits 0 only when the switch is `verified` and prints the requested name, what OMP resolved it to and what OMP reports running. `queue --model`, `lane-task` and `bridge_enqueue` with `model` queue the task only after `verified`; a switch OMP reports as a `mismatch` or `returned-unverified` is tried up to six times in all, a refused name is not retried, and on any other outcome nothing is queued, the exit is 1 and the reason is printed, with a `start_failed` lane event (a name that is not even well formed records none). A task that cannot be confirmed stored is also a `start_failed` (`prompt_not_delivered`). If the lane does not answer in time the switch request is canceled so it cannot fire later.
- `bridge_lanes_status` shows `model.actual` (OMP's report each sample), `model.requested` and `model.state` (`verified`, `mismatch`, `changed-since` or null). See [lane events](protocol.md#lane-events-coordinator-visible-transitions).
- Hosts older than OMP's `ctx.models` accept an exact `provider/id` that the session's `modelRegistry.getAvailable()` lists, or a part of a name that only one listed model contains.
- Plan hold: a `/model` request that is not proven (receipt `mismatch`, `returned-unverified`, `unsupported` including unknown or ambiguous names, or `failed`) holds every queued plan, including plans queued before the request and plans from callers that do not use `queue --model`. Within a wake the adapter attempts a pending switch before it considers admitting a plan; while held it admits nothing (trace gate `model-switch-unproven`), and a plan already running is not interrupted. Only a later `verified` switch releases the hold (re-run `model` with a name OMP confirms; asking for the model the lane already runs, from `model.actual` in `bridge_lanes_status`, is verified at once, so a lane cannot be stuck for good). While held, `queue` and `bridge_enqueue` also refuse new tasks (`model switch not verified; task not sent`); canceled and timed-out tickets neither hold nor release, and `/switch` and `/modelpreset` hold the same way once the lane tries them (one refused because typing is off holds nothing). A command that changes the conversation (such as `/compact`) holds queued plans while it waits or runs (trace gate `command-pending`), but new tasks are still accepted. A `/model` request that has not been answered yet also holds, including the moment between its request file and its first receipt. A receipt that cannot be read also holds (it counts as unproven, dated by its file time); the adapter and restart recovery skip it rather than stop, so a later verified switch still runs and releases it. `bridge_lanes_status` reports `model.holdingPlans` and sets `needsAttention` while plans wait behind a hold. A hold is derived from receipts, so it survives an OMP restart.

This boundary matches OMP 19.4.1: `sendUserMessage` skips command handling; `getCommands()` lists extension, prompt and skill commands but not built-ins; built-ins and skill commands are run only by the interactive input handler. No supported extension call can run them, so the bridge either uses a supported call with the same effect or, when switched on, enters the line as keyboard input. Sources: [OMP extension API](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/docs/extensions.md), [command aggregation](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/extensibility/extensions/get-commands-handler.ts), [built-in registry](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/slash-commands/builtin-registry.ts), [extension implementation](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/extensibility/extensions/loader.ts). Those links were not opened when this was written.

## Files and failure behavior

The state root holds `controller-<session-id>.json` (the 1.0.16 owner record: version 1, exact session ID and the SHA-256 digest of the credential's key; no assistant display name establishes identity) and, only while a write runs, `controller-<session-id>.lock`. Writes in this version read neither the credential nor the owner record. The lock is exclusive (`wx`), holds `{ pid, at }`, and is held through the whole mutation. A contender is refused rather than silently queued. A lock older than 60 seconds (or an unreadable one whose file is older than 60 seconds) is removed once and the write retried. A lock that is a folder or a link is refused and left alone.

After a crash, a writer that finds a fresh lock reports it busy; wait a minute and try again. No recovery replays an uncertain plan. Atomic rename/fsync has the same filesystem/power-loss limitations as existing durable receipts.

## Compatibility and actual trust boundary

Direct core Store calls, old advanced config-file writers, native OMP prompts/tools, and manually edited files are outside this adapter boundary. The supervisor can still consume already approved queued plans. `/bridge enable|disable|status` and quiet in-process lifecycle remain unchanged.

This keeps trusted same-user clients from colliding and keeps a lane's own model from sending work to lanes. It is not authentication against a process running as the Windows account: such a process can write the queue folders directly, and it can remove `OMP_BRIDGE_CONFIG` from its environment to look like a normal window. Private folder ACLs remain the security boundary; Unix mode bits do not establish Windows ACLs. Native host approvals and provider quotas still apply.

## Local validation

`node --test test/controller.test.mjs` uses disposable states and deterministic
stdin/stdout barriers between Node processes. It checks writes without a
credential, refusal from inside a lane, acquire and handoff for going back to
1.0.16, the write lock (busy while fresh, cleared after 60 seconds, taken over by
one writer at a time) and damaged or missing owner and credential files.
It never starts OMP or calls a model provider. Deployment requires separate
review; writing this source does not update any installed client.
