# Advanced: one directing controller per session

This page explains the optional private file that lets one local assistant send or cancel tasks. Keep it private; never paste its contents into chat.

The OMP supervisor lock prevents duplicate bridge workers. Controller ownership
separately prevents cooperating assistant clients from issuing conflicting
enqueue/cancel writes. Status and receipts remain shared and read-only.
The same connections registry can be used by multiple clients; different named
sessions may have different owners. No broker, service or network port is added.

## First setup and handoff

Generate one credential file per directing client in a private local folder
outside the source, state, project and connections directories. Never paste its
contents into a prompt or share it between advisors.

```powershell
node bin/bridge.mjs controller-create "C:\Private Bridge\claude-controller.json"
node bin/bridge.mjs controller-create "C:\Private Bridge\dottie-controller.json"
node bin/bridge.mjs controller-acquire "C:\Private Bridge\example-state" "C:\Private Bridge\claude-controller.json"
```

For the clients `pots install` registers itself (Claude Code, the ChatGPT desktop app / Codex, and Claude Desktop), you do not set anything by hand: Setup picks exactly one directing assistant (Claude Code first, then ChatGPT / Codex, then Claude Desktop), gives it the private credential file path as `OMP_BRIDGE_CONTROLLER`, and leaves any other registered assistant as a read-only viewer. The one exception: if Claude Code is installed but its settings file cannot be read, Setup cannot tell who holds the write access, so it leaves the other assistants exactly as they are, nobody new gets write access, and the install result says so; fix Claude Code, then run `pots install` again. For any other client, set `OMP_BRIDGE_CONTROLLER` in that client's launcher to its credential file.
Claude Desktop's reviewed package exposes the optional **Private write-access file** setting. Leave it empty when Claude Code or the ChatGPT app / Codex is the directing assistant; if Claude Desktop is your only assistant, select the **Permission file** path listed by `pots install --details`. Leaving it unset allows reads but refuses enqueue/cancel, and an adapter without the credential never connects newly saved sessions by itself. Do not add the key to tool arguments. The tool names, exact named-session selection and plan schemas are unchanged.

For local CLI queue/enqueue/cancel/abort, set the variable for the current
PowerShell window only:

```powershell
$env:OMP_BRIDGE_CONTROLLER = "C:\Private Bridge\claude-controller.json"
```

To hand off, stop the old advisor from issuing requests, read status/receipts,
and give the new advisor the exact connection name and outstanding plan IDs.
Then explicitly transfer that saved session:

```powershell
node bin/bridge.mjs controller-handoff "C:\Private Bridge\example-state" "C:\Private Bridge\claude-controller.json" "C:\Private Bridge\dottie-controller.json"
```

The new client uses its own credential. The old one is fenced even if its
stdio process remains alive. A handoff racing an admitted write is refused
while the write lock is held; retry only the handoff after reviewing the result.
Handoff neither interrupts nor restarts OMP and changes no plans, cancellation
records, receipts, saved history or provider/model. Queued work may continue;
in-flight work stays in flight. An identical MCP enqueue retry
keeps its original ID and returns its existing state; it never resubmits that ID.
CLI `queue` always creates a fresh ID and is not an idempotent retry interface.
Never turn an uncertain request into a fresh-ID duplicate.

## Sending a task into a running lane without taking the controller

Every lane that Setup connected is owned by one credential: the private file Setup made (the **Permission file** shown by `pots install --details`, `credentials\controller.json` in the install folder). The directing assistant's adapter and the adapter that connects new sessions use it. A status-only client needs no credential. So a coordinator that made its own credential with `controller-create` is refused (`controller-acquire` and `queue` say the lane is owned by a different credential), and the owner is deliberately never replaced automatically, because that would cut off the assistant that holds it.

To queue a task from another program on this PC, share the owner's file instead of moving the owner:

```powershell
pots lane send <lane-name> "<task>"
```

It finds the install's own credential file itself, even when `OMP_BRIDGE_CONTROLLER` points at another file, and applies the same checks as `pots queue`. It exits with 3 and a warning when no OMP is running for the lane (the task waits). To use another command with that file, set `OMP_BRIDGE_CONTROLLER` to it. To move the owner for good, use `controller-handoff` above; every client still using the old file is then cut off. When a lane is owned by another credential, the message names the lane and gives these two ways forward.

## OMP commands for a lane (slash commands)

A lane can be sent an OMP command that starts with a slash, such as `/compact`. A command is never placed in a plan, and plain text is never run as a command or sent to the model:

```powershell
pots lane command <lane-name> "/compact" [--wait]
pots lane command-status <lane-name> [<command-id>]
pots lane command-cancel <lane-name> <command-id>
```

The assistant tool `bridge_command` does the same (send, check by id, cancel). Sending and cancelling need the controller credential; reading a status does not. A command is saved at once as a ticket, even while the lane is busy, and the lane runs its tickets one at a time, in the order they were sent. Each ticket shows one status (waiting, running, done, refused, failed, cancelled or timed out) with a short reason in plain words; `command-status <lane-name> <command-id>` adds the technical details. A ticket that no lane picks up within 5 minutes, or that waits more than 24 hours (5 minutes for a model change), is timed out and never runs later. A command is never sent again once the lane has taken it; after an OMP restart it reads failed. At most 64 commands can wait for one lane. `pots lane list` and `bridge_lanes_status` show the command that is running or waiting first, and a failed one counts as needing attention.

Only a fixed list is accepted: `/model`, `/switch`, `/effort`, `/compact`, `/handoff`, `/clear`, `/fresh`, `/retry`, `/shake`, `/modelpreset switch`, `/plan`, `/vibe`, `/goal`, `/loop`, `/fast`, `/slow`, `/ultrafast`, `/rename`, and the skill (`/skill:<name>`), prompt and extension commands that the lane's OMP lists. A command takes any words after it that OMP itself accepts for it, as one line of at most 4,000 characters with no control characters; a command that OMP does not let take words (`/clear`, `/fresh`, `/retry`) takes none, because OMP would send those words to the model. `/compact`, `/handoff`, `/clear` and every command that changes the conversation wait for the current task to end; small settings (`/effort`, `/switch`, `/fast`, `/slow`, `/ultrafast`, `/rename`) may run at once. Queued tasks wait behind a conversation-changing command, but new tasks are still accepted. Never sent, with the reason shown: commands that open a menu (for example `/model` or `/effort` with no value), that start or switch the OMP session (`/new`, `/resume`, `/exit` and the like, which would cut the lane off), that ask a question in the lane window, that only show something there, `/bridge`, and every other built-in command. A built-in is added only on the owner's word.

`/model <name>` takes every form OMP's own model list resolves (a full id, `provider/id`, or a short name only one model matches) and keeps its meaning (OMP's `setModel` call). Add `--session` for the session-only change; it is run as OMP's `/switch <name>`, which needs the typed route below.

### Two ways a command runs

- **OMP's own calls.** `/model <name>`, `/effort <level>` and the plain `/compact` and `/handoff` use calls OMP gives to extensions. Each is proven by OMP's own report where OMP gives one (the running model, the thinking level, a finished compaction); where it gives none, the ticket reads done with "OMP took the command, but it gives no way to check the result".
- **Typed.** Every other command, and `/compact` or `/handoff` with words after it, is entered as keyboard input in the lane window, exactly as a person would type it. OMP has no supported way to do this, so it is **off by default** for every lane, and a command that needs it is refused (`typing-off`) while it is off. It is switched on for one lane at a time, and only after a check passed for the OMP version the lane runs:

```powershell
pots lane command-typing <scratch-lane-name> prove --other-model <a model name different from the lane's own>
pots lane command-typing <lane-name> on
pots lane command-typing <lane-name> off
```

Use `prove` only on a scratch lane that is idle with nothing queued. Pick a different model from the same provider using `omp models`. The check puts a draft in the input box and makes sure a command waits for ten seconds. It then types commands to change the model and switch back, shrink the conversation after two short tasks, and clear the conversation without losing the lane. Only the check's own commands can use its temporary typing access. It never retries. When typing is on, leave the lane window alone: a menu that you open may take the Enter key instead. If the lane cannot confirm that it took a command, it does not send that command again.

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

- An unknown name is refused with a plain message that lists what OMP reports as available. A bare name that more than one provider carries is refused as ambiguous and lists the exact `provider/id` choices; use one of those.
- A switch is never trusted because `setModel` returned true. After switching, OMP's own report of the running model is read (a few times, in case it lags). Only a match gives receipt state `verified`. `mismatch` (OMP reports a different model) and `returned-unverified` (OMP reports no model) are errors; both record a `model_mismatch` lane event, and `model_switched` is recorded only for a proven switch.
- `model` exits 0 only when the switch is `verified` and prints the requested name, what OMP resolved it to and what OMP reports running. `queue --model`, `lane-task` and `bridge_enqueue` with `model` queue the task only after `verified`; a switch OMP reports as a `mismatch` or `returned-unverified` is retried up to six times, a refused name is not retried, and on any other outcome nothing is queued, the exit is 1 and the reason is printed, with a `start_failed` lane event. A task that cannot be confirmed stored is also a `start_failed` (`prompt_not_delivered`). If the lane does not answer in time the switch request is cancelled so it cannot fire later.
- `bridge_lanes_status` shows `model.actual` (OMP's report each sample), `model.requested` and `model.state` (`verified`, `mismatch`, `changed-since` or null). See [lane events](protocol.md#lane-events-coordinator-visible-transitions).
- Hosts older than OMP's `ctx.models` accept only an exact `provider/id` that the session's `modelRegistry.getAvailable()` lists.
- Plan hold: a `/model` request that is not proven (receipt `mismatch`, `returned-unverified`, `unsupported` including unknown or ambiguous names, or `failed`) holds every queued plan, including plans queued before the request and plans from callers that do not use `queue --model`. Within a wake the adapter attempts a pending switch before it considers admitting a plan; while held it admits nothing (trace gate `model-switch-unproven`), and a plan already running is not interrupted. Only a later `verified` switch releases the hold (re-run `model` with a name OMP confirms; asking for the model the lane already runs, from `model.actual` in `bridge_lanes_status`, is verified at once, so a lane cannot be stuck for good). While held, `queue` and `bridge_enqueue` also refuse new tasks (`model switch not verified; task not sent`); cancelled and timed-out tickets neither hold nor release, and `/switch` and `/modelpreset` hold the same way. A command that changes the conversation (such as `/compact`) holds queued plans while it waits or runs (trace gate `command-pending`), but new tasks are still accepted. A `/model` request that has not been answered yet also holds, including the moment between its request file and its first receipt. A receipt that cannot be read also holds (it counts as unproven, dated by its file time); the adapter and restart recovery skip it rather than stop, so a later verified switch still runs and releases it. `bridge_lanes_status` reports `model.holdingPlans` and sets `needsAttention` while plans wait behind a hold. A hold is derived from receipts, so it survives an OMP restart.

This boundary matches OMP 19.4.1: `sendUserMessage` skips command handling; `getCommands()` lists extension, prompt and skill commands but not built-ins; built-ins and skill commands are run only by the interactive input handler. No supported extension call can run them, so the bridge either uses a supported call with the same effect or, when switched on, enters the line as keyboard input. Sources: [OMP extension API](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/docs/extensions.md), [command aggregation](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/extensibility/extensions/get-commands-handler.ts), [built-in registry](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/slash-commands/builtin-registry.ts), [extension implementation](https://raw.githubusercontent.com/can1357/oh-my-pi/v19.4.1/packages/coding-agent/src/extensibility/extensions/loader.ts). Those links were not opened when this was written.

## Files and failure behavior

The credential contains a random 256-bit key. The state root contains
`controller-<session-id>.json` with version 1, exact session ID and SHA-256 key
digest; no assistant display name establishes identity. The record persists
across adapter restarts. Acquisition is explicit and exclusive: repeated
acquisition by the same credential is idempotent; another credential is refused.
Only the current capability can explicitly hand off to a recipient capability.

Each write checks ownership before creating the exclusive
`controller-<session-id>.lock`, rechecks inside it, and holds it through the entire
mutation. Acquisition and handoff use the same cross-process gate. A contender
is refused rather than silently queued. Normal completion releases only its
temporary gate; ownership remains. A crash can leave that gate present. No
heartbeat, timeout takeover, PID-based stealing or automatic recovery exists.

After a crash, stop all directing clients for that session and establish that no
writer is still active. Preserve a backup and review plans/receipts and uncertain
outcomes locally. Only then may the owner manually remove the stale **controller
write lock**; do not remove ownership or the separate supervisor lock to make
errors disappear (the one exception is a lost credential file, below). Resume with the same credential, or hand off explicitly.
A missing/lost credential or malformed ownership fails closed and requires
offline owner review. This release deliberately has no force-takeover command.
If a session already has a controller and its credential file is lost, the only way
back is by hand, after the same review: close every assistant that uses the session, copy
`controller-<session-id>.json` from its state folder to a safe place, delete it (and a stale
controller write lock, if one is left), then run `controller-create` and `controller-acquire` again. Plans and receipts stay as they are.
No recovery should replay an uncertain plan. Atomic rename/fsync has the same
filesystem/power-loss limitations as existing durable receipts.

## Compatibility and actual trust boundary

Updated CLI/MCP entrypoints refuse legacy unauthenticated writes. Old directory
clients reject the added ownership entries as an incompatible setup; do not mix
old writers with this protocol. Direct core Store calls, old advanced config-file
writers, native OMP prompts/tools, and manually edited files are outside this
adapter boundary. The supervisor can still consume already approved queued
plans; it does not need the advisor credential. `/bridge enable|disable|status`
and quiet in-process lifecycle remain unchanged.

This coordinates trusted same-user clients; it is not authentication against a
malicious process running as the Windows account. Such a process can read keys,
share a credential, edit ownership, call native OMP or bypass adapter code.
Sharing one credential intentionally makes two clients indistinguishable; use
separate credentials and one directing client at a time. Private folder ACLs
remain the security boundary; Unix mode bits do not establish Windows ACLs.
Native host approvals and provider quotas still apply. Ownership does not grant
Dottie a native connector, carry assistant chat history, or change the OMP model.

## Local validation

`node --test test/controller.test.mjs` uses disposable states and deterministic
stdin/stdout barriers between Node processes. It checks initial ownership races,
write/handoff exclusion, crash lock retention, legacy refusal, distinct named
owners, same-display-name refusal, duplicate IDs and failed receipt preservation.
It never starts OMP or calls a model provider. Deployment requires separate
review; writing this source does not update any installed client.
