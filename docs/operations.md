# Advanced operations and recovery

This page covers detailed checks when a saved OMP session or local bridge setup needs review. Start with the [quickstart](release-quickstart.md) for ordinary setup and status checks.

## Activation and duplicate prevention

Do not stop an active OMP session only to test the bridge. `start "<state-folder>"` without `--confirm-offline` previews the exact launch. Before starting, let `setup` derive and `start` recheck the saved header and exact project folder; verify no OMP process/window is writing that session and check private state permissions. Use `--confirm-offline` only after all writers are safely stopped. The bridge resumes the same saved session in the foreground with `--no-extensions` and one explicit bridge extension, so normal extension discovery does not load a duplicate; discovered extensions are also not loaded for that run. Extensions you list yourself are added: see "Adding your own OMP extension to a lane" below. Preserve OMP provider/advisor/escalation settings and do not add the bridge extension to a global discovery root.

The internal lock prevents a second bridge supervisor sharing its state root/session; `start` also refuses while the lock exists and never steals it. It cannot detect a separate OMP writer without this extension, a second private state root for the same session, or an opaque process command line. Neither the preview nor the confirmation proves these absent. If process/session ownership is ambiguous, return to the existing owner window and stop. No automatic process killing, keyboard injection, or duplicate session fallback exists.

## Status and troubleshooting

`pots lane state <name>` also shows the advisor: every model that really answered and, for a lane started with `pots lane new`, whether its notes were answered. The words are in [Lane state and the advisor model](lane-advisor.md#reading-the-advisor-part).

The commands that write (`pots lane send`, `pots queue`, `pots cancel`, `pots abort`, `pots lane retry`, `pots lane command`) need no credential and no setup (`OMP_BRIDGE_CONTROLLER` is ignored). A command run inside a lane's own OMP is refused with a plain message, because a lane may not send work to any lane. A write lock left stuck by a crash clears itself after 60 seconds. When a lane cannot be found or read, `pots` says "There is no lane called X. Next: run pots lane list to see the lane names." and changes nothing; only the assistant tools with named connections answer "There is no lane called X. Lanes now: ...", and a single setup answers `unknown connection`. `pots` still removes `OMP_BRIDGE_CONTROLLER` from the environment it starts a lane's OMP with.

Use `node bin/bridge.mjs status "<state-folder>"`. No receipt means queued, not running; once the task's time has run out it shows `expired` instead. If the lane's own session is not running, the entry also says `"note": "queued, session not running"`: nothing will pick that task up until the lane is restored (`pots lane restore`), so restore it or cancel the task (after a cancel, the entry says the cancel is recorded). When you queue a task for such a lane, `queue` and `enqueue` still queue it, print a warning, and exit with code 3 instead of 0. Receipts are durable observations, not a heartbeat; an old submitted receipt cannot establish current liveness. A tool/agent can hang beyond the plan deadline; the next bridge tick expires future authority, while execution may continue.

| Symptom | Action |
| --- | --- |
| `plan id already used` | The ID was used before. Inspect the existing plan/receipt; do not overwrite or retry the same ID |
| `EEXIST` on startup, or `start` reports a lock | Another supervisor or stale crash lock exists. Verify owner process/session offline, then follow recovery below |
| `not a complete bridge setup folder` | The folder was not created by `setup`, was interrupted, or was changed. Files are left untouched; run `setup` with a new folder |
| `unrecognized OMP executable or version response` / `Bridge requires a recognized OMP executable.` / `OMP executable not found on PATH` | The bridge stops when it cannot identify the OMP executable or verify required runtime/completion evidence. This fail-closed safety check protects against uncertain execution; compatibility problems are bugs to fix. Select a real `omp.exe` through OMP's own installer in an absolute `PATH` entry (relative entries and shims are ignored). If OMP is not on `PATH`, prepend its folder for the current PowerShell window only; the bridge changes no PATH or settings. Preserve state when verification fails. Missing or malformed completion evidence ends the plan `malformed` or `failed` and must not be resent.
| failed (`message_not_confirmed_in_transcript`) | Inspect OMP locally; never resend because a receipt is missing. Manual input, partial or malformed rows, changed identity/prefix, ambiguous compaction or unsupported events may invalidate proof; transcript growth or row length alone does not. |
| queue doesn't advance | Check OMP is running, idle and has no pending messages; inspect failed or malformed receipts (queued plans wait about 5 seconds behind them), expiry and cancellation |
| file/path rejected | Replace symlink/junction/shared roots with a new plain private local directory; never weaken checks |
| `EPERM` when `npm test` spawns | On the tested Node 26 runtime try `node --test --test-isolation=none`; Node 22.23.3 lacks that option. CLI/probe tests still require an authorized child-process-capable environment |
| queue capacity reached | The project holds 128 unfinished tasks. Finished tasks free room by themselves (the oldest finished task's plan is retired; its receipt stays). A task whose time ran out before it started counts as finished here; it is recorded as expired first. Wait for queued tasks to finish, or cancel some with `pots cancel` (OMP must be running to close them), then queue again. Never reuse old IDs |
| provider unavailable or quota exhausted | Use OMP's supported provider workflow. This bridge cannot restore unavailable model service or bypass quotas |
| persistence failure | Stop, inspect private state/storage. Do not delete the receipt/lock or resend to manufacture success |

## Runtime wake and coordinator handoff

The extension serializes lifecycle-triggered wake-ups, command tickets and queue discovery on one controller lane; a two-second timer is the bounded fallback for queue changes without a native event. Automatic session startup schedules its first wake asynchronously, without holding the OMP lifecycle callback open.

A coordinator helper is considered only after an exact-session completed receipt has verified each step's user admission and run-end evidence, and current diagnostics confirm the same session/file, idle with no pending messages, the lock held, and no active run. The helper embeds the hash-pinned coordinator script chain and uses the absolute Windows SystemRoot PowerShell executable. Its exit code is not native admission proof; inspect the coordinator's task-specific queue/receipt before treating work as submitted. Failed or malformed plans are never replayed.

While terminal transcript observation is pending, the supervisor polls the persistent plan-abort record every 250 ms and aborts the observation signal when found. This stops future plan steps but does not claim native execution was cancelled; an incomplete admission never advances the receipt's step.

The <=15-second completion-to-next-plan target is bounded by design (a 2 s supervisor/lane-sampling timer, a `control/lane-events.jsonl` completion/idle/blocked feed, and no review gate: a plan that did not complete holds the queue for only about 5 seconds) but has not been measured on a live host; no live qualification is claimed.

## Plans that did not complete, and recovery

Every plan ends in a definite state with a plain reason: `completed` (every step ran to its end), `failed`, `malformed`, `aborted` or `expired`. Receipts written by older versions read as the new words (`unknown` as `failed`, `exhausted` as `completed`, an outcome value `unknown` as `not_seen`) (reason `uncorrelated_end` reads as `end_not_matched_to_message`); no file needs editing. Review project effects in the existing OMP session before authorizing more work. A plan that did not complete is never replayed; it holds queued plans for about 5 seconds and then releases them, so no review step exists. When the supervisor is closed due to an error, fix the storage issue and perform offline recovery first. After a crash, the lock remains. Confirm that **all** writers of the exact saved session are stopped and inspect any in-flight effects, then remove only the exact lock file inside the selected private root. This deliberate manual action is not automatically authorized by a timeout/PID lookup; PIDs can be reused. Uninstall only asks whether a leftover lock still blocks removal: a lock whose program is gone (or that is older than the last PC start) does not block it; any other lock stops uninstall, which names the file and says to delete only that file once no OMP or bridge program runs. The next `open` reconciles nonterminal receipts to `failed` (reason `restart`) before another request. Review them and use new IDs for newly authorized work. No recovery operation restarts owner tasks automatically.

A plan can also end `failed` with reason `end_not_matched_to_message` and `continued: true`. That means the task's turn ended with OMP saying it would go on by itself (for example a background helper still running, or a retried model call), and the turn it started next could not be matched to the task. `pots lane state` shows it as `not confirmed`. The work may be finished: check the lane's files and the session in OMP before you queue the task again. The bridge never marks such a plan completed, because the later turn does not carry its message.

## Upgrade and rollback

Keep a private copy of the old checkout/commit and state before upgrading. Quiesce the chosen session with no bridge request in flight, inspect receipts, and review a diff and offline test results. Load the new source only at a separately authorized same-session resume. Protocol v1 does not silently migrate schemas or assume future compatibility. Never update source files beneath a running extension. Rollback uses the previous reviewed commit and unchanged private receipts; uncertain requests stay failed or malformed and are never replayed. Do not mix versions concurrently against one state root. The optional updater ([updates](update.md)) is different: it only adds a new immutable version folder and moves one pointer in a separate managed install. It never writes a source checkout, takes an install lock so two updates cannot run at once, keeps a backup and the previous version for an explicit rollback, and is not blocked by an open OMP session or a running plan (running sessions keep the files they loaded, except that a lane started with 1.0.26 or later takes up a later version's lane watcher within about a minute; the next start uses the new version). Lanes started with an earlier version keep its automatic recovery until you close and restore them. For a Windows install, running `pots upgrade` upgrades it in place in one step (the new version is added and verified beside the old one first, and every switched step is undone if one fails; if the version pointer itself cannot be put back, the lock is kept and the message names the one step that fixes it); see [updates](update.md#upgrading-with-setup).

## Uninstall

Close your OMP windows and assistant apps first. Then run `pots uninstall`, or use **Settings > Apps > Installed apps > Pi on the Side!**.

Uninstall asks one question: do you want to keep your settings for a later reinstall?

| Command line | Installed apps window | What happens |
| --- | --- | --- |
| Type `keep` | **Yes** | Saves your settings, then deletes the install |
| Type `remove` | **No** | Deletes the install, your settings and what earlier uninstalls of it saved |
| Press Enter | **Cancel** (selected by default) | Changes nothing |

With either answer, the program, its logs, queue, receipts, lane list and controller credential are deleted, along with any recovery copy of this install that an earlier uninstall left in `Pi on the Side Recovery`. There is no undo for a finished uninstall.

- **Keep** saves your assistant and wake-up choices, connection names, lane starter settings and rules, the credit-first switch, the auto-close setting, lane watcher settings and your handoff notes, as far as you have them. They go into a folder named `Pi on the Side saved settings` next to the install folder (a number is added when that name is taken). No password, key or token is copied. The next install asks whether to use them; see [Windows setup](windows-setup.md).
- **Remove** also deletes your handoff notes and the saved settings folders from earlier uninstalls of the install you remove. Settings saved for another install folder next to it stay, and the message names them. If one cannot be deleted, the message names it so you can delete it yourself. Handoff copies (`Pi on the Side handoff.md`) that older versions left next to the install folder are asked about with the files that may be yours (below), because nothing records that Pi on the Side made them.
- A handoff file you placed outside the install folder with `--handoff-file` stays where it is with either answer.

To give the answer in the command, add `--keep-settings` or `--remove-settings`. When nobody can be asked (an assistant or a script runs the command) and you gave neither, nothing changes and the message says what to add. If the Installed apps window fails or is not answered within five minutes, nothing is removed and wake-ups are switched back on.

Uninstall asks a few more questions, only when there is something to ask about. Enter means no. In a terminal they follow the first question; when a flag already answered the first one, nothing more is asked and everything here is kept unless its own flag says otherwise.

| Question | Kept unless you say yes | Answer in the command |
| --- | --- | --- |
| Remove these too? (a changed program file, or a changed entry in an assistant's settings file; asked first, and the question says what differs) | Both stay, and uninstall stops | `--remove-edited` (a copy of each is saved first) |
| Delete the wake-up task whose description was changed? | The task, which is named in the result | `--remove-edited` (a copy is saved first) |
| Delete the saved API key? Other tools on this PC may use it. | `OMP-Anthropic-API` in Windows Credential Manager | `--remove-api-key` |
| Delete these, which may be yours? | Files Pi on the Side made that you changed, your edited `Start-OMP.ps1`, empty settings files and assistant folders an older version may have made, `Pi on the Side handoff.md` copies older versions left next to the install folder, `WATCHDOG.yml.pots-backup-*` copies, and the OMP `api` profile folder if `pots credit setup` made it (not offered once it holds sessions) | `--remove-changed-files` or `--keep-changed-files` |
| Put back the model line `pots doctor --fix-advisor` removed? Changes made to the file since stay. | Your advisor list as it is | `--restore-advisor-line` |

Changed files that were inside the install folder cannot stay there, so copies go into `Pi on the Side kept files` next to it (a number is added when the name is taken). When that question is not asked (nobody can be asked, or a flag answered the first question) and a file inside the install folder was changed, nothing is removed until you add `--keep-changed-files` or `--remove-changed-files`.

The result lists what was removed, what was kept because you chose to, and what is left for you to do.

### What stops an uninstall

Uninstall checks its private ownership record, the installed files, locks, running programs and the entries it made in your assistants' settings before it removes anything. It stops, and `pots uninstall` says why (add `--details` for the reason code), in cases like these:

- The install folder, or a recovery copy of it, holds a file that Pi on the Side cannot confirm it wrote: the message counts and names the files. Move them out, then uninstall again. Files of Setup's that you edited, such as `Start-OMP.ps1`, are asked about instead, and files that Pi on the Side expects to change, such as your handoff notes and logs, are fine.
- A program file of Setup's, or an entry Pi on the Side added to an assistant settings file, was changed and you have not said to remove it. The message says which file and what differs. One exception: a Claude Desktop entry that you edited but that still points into this install does not stop uninstall; it is removed, and no copy is saved.
- A changed entry points into another Pi on the Side install that Windows lists, or is written so that it cannot be taken out safely. Neither is offered for removal; the message says what to do.
- An assistant settings file cannot be read or edited. The message names it.
- Something from Pi on the Side is still running or locked.

If a step fails partway, uninstall puts back what it already removed and deletes the settings copy it just made. If it cannot put something back, the message says what and what to do next, and the copies of what you changed stay in `Pi on the Side kept files`. If it names a `Pi on the Side Recovery` folder that it kept, do not delete that folder. If it says Pi on the Side was removed except for some files that are in use, your other answers have still been carried out: quit your assistant apps and OMP, then delete the folder it names.

### What uninstall removes and what stays

Uninstall removes the wake-up scheduled task (one that lost this install's marker only if you say so), its Installed apps entry, the `pots` command and its own entries for Claude Code, Claude Desktop, and Codex (which the ChatGPT desktop app shares). See [Windows setup](windows-setup.md) for how the settings files are edited.

These stay:

- Your projects, lane work folders, OMP, your own Node and your OMP sessions.
- A Claude skill file, `pots` command file or old Startup file that you changed after Setup wrote it, unless you say to delete it.
- A `pots` command or Claude skill file that another install has taken over, and a Claude skill file another install also uses. It is not offered.
- An API key saved with `pots credit setup`, unless you say to delete it.
- Text you pasted into ChatGPT custom instructions, and cloud tasks you created yourself. Delete them there.
- Copies of OMP's `WATCHDOG.yml` made by `pots doctor --fix-advisor` (unless you say to delete them), and the advisor list without the line it removed (unless you say to put it back).
- The OMP `api` profile folder, unless `pots credit setup` made it and you say to delete it.
- Older setup folders from other layouts that this install never recorded (see [updates](update.md#older-copies-are-left-alone)).

### Several installs

If the install folder is already gone but Windows still lists Pi on the Side, `pots uninstall` removes that one entry together with this install, and so does Settings > Apps from an install that still works; the folder is compared without regard to letter case. It does so only when the entry names that folder and the uninstall command Setup wrote for it: an entry for any other folder or command is never touched, and one such leftover entry does not stop the removal of an install that still works. If such a folder has come back by the time its entry would be removed, it is a working install again: it is left alone and the result says so. Plain `pots uninstall` takes no other install that still exists.

**Settings > Apps** removes every install that Windows lists, not just one. It and `pots uninstall --all --confirm-offline` also stop if they find a copy of Pi on the Side that Setup did not record, in an old default folder or as a Claude Desktop extension; remove that copy first.

`pots uninstall --all` removes nothing by itself. It lists every install that Windows knows about and says to add `--confirm-offline` to go ahead. `pots uninstall --all --confirm-offline` asks the question once and then removes them all with that answer. "All" means this install plus every install Windows lists: when Windows lists none, it removes this install only, and when Windows cannot give the list, it stops and removes nothing.

If one install is removed and a later one cannot be, the message says which installs were removed, where their settings were saved, and which one was not. The `pots` command goes with the install that owns it, so then the way to uninstall again is Settings > Apps > Installed apps, and the message says so.

## In-process enable, disable and status

With the reviewed extension loaded and a saved OMP_BRIDGE_CONFIG binding, use /bridge enable, /bridge disable and /bridge status. Normal bound startup enables quietly; no separate worker or supervisor terminal is started. Disable is process-local, leaves queued plans intact, marks active plans failed and never interrupts native OMP work. Enable checks identity again and refuses competing/stale locks or a busy native session. Never use enable as recovery for a plan that did not complete. Status reports local readiness and ownership, not remote desktop/provider connectivity. A subsequent bound OMP launch enables again; this release has no persistent disabled preference.

## Queued work while the terminal appears idle

Use native `/bridge status` and the private `control/dispatch-diagnostic.json` snapshot to distinguish advancing polls from stale observations, actual busy/pending gates, a closed supervisor, and failed or malformed receipts. Compare snapshot PID/session match with the intended live writer. A last answer on screen alone does not establish runtime idle. Preserve plans and receipts while investigating; an expired receipt alone is not a queue block. Saved completion, dispatch acceptance and verified project success remain separate evidence. Do not infer the cause of an old stall from a later restart that recovered it.

## Sharing a private sanitized trace

Open the setup folder, then its `control` folder. Share only `bridge-trace.jsonl` and, if useful, `bridge-trace.jsonl.1` and `.2`; review those files before sharing. Do not share the whole state folder, credentials or transcript. Trace files contain fixed structured event names, time/process metadata, boolean gates, bounded step counts, receipt states and sanitized error/reason categories; never task text, session/plan identifiers, capabilities or paths. Three files of at most 48 KiB each cap retained trace data at 144 KiB. Heartbeat and review-block events occur at most once per minute; unchanged gate reasons are suppressed. At most 32 records wait in memory; overload is dropped and counted. Files use the existing private directory protections and mode 0600. Logging failure never changes dispatch or receipts. Logs describe observations and do not establish the original stall cause or project success. Existing running extensions acquire this logging only at a coordinated safe load of the tested release.
Rotation uses an exclusive empty trace-write.lock inside control, so concurrent processes cannot exceed the trace cap. A leftover trace guard stops logging only and is never reclaimed by logging; inspect it offline after all related writers have exited. Uninstall and Setup treat a guard file as left over only when its owner process is gone (also when a later program now has its process number), it predates the last PC start, or it names no owner and is over 30 minutes old; supervisor locks keep their own rule. Preexisting malformed/unsanitized traces are preserved and refused, not repaired; inspect files before sharing.

## Coordinator event feed

`control/lane-events.jsonl` (schema in [protocol](protocol.md#lane-events-coordinator-visible-transitions)) is the machine-readable completion signal: tail it for `plan_done` (this plan ended; its `state` says how: `completed`, `failed`, `malformed`, `aborted` or `expired`) and `idle` (the lane can take the next plan). Inspect a `failed` or `malformed` plan's receipt and the saved OMP session, then decide; the bridge never replays it. A bridge that is not running writes nothing: absence of new rows is not idle evidence.

## Lane watcher

Each lane started through the launcher logs `IDLE`, `BUSY`, `RESULT` and `GONE` lines in `control/lane-watch.log` ([format and settings](lane-watch.md)). To see what is new, run `node bin/bridge.mjs watch-lines "<connections-or-state-folder>" --peek`; to see each lane's latest state, run `watch-state`. No line at all means the lane was not started through the launcher, the watcher is off in `control/lane-watch.json`, or nothing has changed. `ERROR` lines mean the watcher could not read the lane feed or scan the result folder, or (`reason=recover`, with `step=` naming what failed) an automatic recovery did not work; the launcher and OMP keep running. A `GONE reason=lost` line means the launcher window was closed without a clean exit while the lane was working; `reason=closed` means the same for a lane that was idle. Delete nothing in `control` to "reset" the watcher: sequence numbers continue across restarts, and the coordinator cursor repairs itself if the log is deleted.

## Starting a lane on a verified model

The simplest way to start a lane is `pots lane new` ([Starting a lane](lane-starter.md)); it uses the same verified model switch described here. Use one of these to start a task on a chosen model. Give the model name exactly as OMP lists it (`omp models`); Pi on the Side keeps no list of its own.

- `node bin/bridge.mjs lane-task "<state-folder>" <model> "<task>"`
- `node bin/bridge.mjs queue "<state-folder>" "<task>" --model <model>` (the same check, printed as JSON)
- the MCP tool `bridge_enqueue` with its optional `model` field

Each one asks OMP to switch with `/model`, then waits for OMP itself to say which model is running. If OMP says something else, the switch is tried again (up to six times). The task is queued only after OMP reports the requested model. If that never happens, nothing is queued, the command exits non-zero with `model switch not verified; task not sent`, and a `start_failed` line is added to `control/lane-events.jsonl`. If the model is fine but the task cannot be confirmed stored, the command exits non-zero with `prompt delivery not confirmed; lane start failed` (the plan is not there) or, when the plan list could not be read at all, with `prompt delivery not confirmed; the task may have been queued, so check pots status before queueing it again`, and a `start_failed` line. A queue write that fails at the disk (for example disk full) also leaves a `start_failed` line; the queue's own refusals (full, text not accepted) print their reason and leave none. A name OMP does not know, or one that several providers carry, is refused straight away and is not retried. A retry of the same plan ID in `bridge_enqueue` returns the existing plan and does not switch again.

While the newest `/model` request is not proven, the lane holds back every task. `queue` and `bridge_enqueue` refuse new tasks (`model switch not verified; task not sent`), and the lane will not start a task that was queued earlier. This includes a plain `command <state-folder> <id> /model <model>` that OMP did not prove, and a `/model` request that has been sent but not yet answered (so a task can never slip in ahead of a switch on its way). A task that is already running is not stopped. A receipt file that cannot be read counts as unproven, so a damaged file cannot open the gate, and the bridge skips it instead of stopping, so a later verified switch still runs.

To get a held lane moving again, run a switch that OMP proves: `node bin/bridge.mjs model "<state-folder>" <model>`. Asking for the model the lane already runs is proven at once, so `bridge_lanes_status` (field `model.actual`) tells you a name that always works. Until then, `bridge_lanes_status` shows `model.holdingPlans` and a lane with waiting tasks needs attention. Cancelling the waiting tasks also stops the wait. A `/model` request that nothing answers (for example after a power cut) stops holding by itself after 5 minutes and is never sent; `command-cancel <state-folder> <command-id>` ends it at once, also when it never got its first receipt, and a leftover `control/command-<id>.lock` older than a minute is removed the next time that record is updated.

`bridge_lanes_status` reports `model` as `actual` (what OMP says is running), `requested`, `state` and `holdingPlans`. A switch OMP could not prove (`state: "mismatch"`) and a failed start both set `needsAttention`.

Every command the bridge sends gets a receipt. `done` with `confirmed: true` means OMP itself showed the result (a new model, a finished compaction, a cleared conversation). `done` with `confirmed: false` means OMP took the command but offers no way to check the result. Anything else is not a success.

## When the advisor is not the model you chose

`pots lane state <name>` says `OMP used another model` when the advisor that answered is not the one you chose. If the model you chose hit its provider's usage limit, the line says `its usage limit was reached`: wait for the limit to reset, or start a new lane with another advisor (`pots lane new --advisor <model>`). For other reasons the usual cause is OMP's own advisor list. Run `pots doctor --fix-advisor` to see it, and `pots doctor --fix-advisor --yes` to remove the one line that pins the model. See [Letting your advisor choice apply](lane-advisor.md#letting-your-advisor-choice-apply-pots-doctor---fix-advisor).

## Sending OMP commands to a lane

`pots lane command <lane-name> "/compact"` (or the `bridge_command` tool) saves an OMP command for a lane at once, even while the lane is busy, and the lane runs saved commands one at a time in the order they were sent. `/compact`, `/handoff` and `/clear` wait for the current task to end; small settings such as `/effort` may run at once. `pots lane command-status <lane-name>` shows each command as waiting, running, done, refused, failed, cancelled or timed out with a short reason; `pots lane list` shows the first one that is running or waiting. A command nobody picks up within 5 minutes, or that waits more than 24 hours (5 minutes for a model change), is timed out and never runs later; a command the lane took before an OMP restart reads failed and is never sent again. Typing a command into the lane window is off until `pots lane command-typing <lane-name> prove --other-model <model>` has passed on a scratch lane and `on` is run for the lane; the steps and limits are in [controllers](controllers.md#omp-commands-for-a-lane-slash-commands).

## Continuing a stopped lane, and spending limits

A lane whose last task did not complete shows why: `bridge_lanes_status` adds `lastPlanReason` in plain words (for example, the lane was closed before OMP reported the task finished). `pots lane state <name> [<name> ...]` and the `bridge_lane_state` tool give a short answer for only the lanes you name: state, model, last task result and the time of the last event.

After a restart or crash, `pots status` and `bridge_lanes_status` say a lane is "stopped" when a task was running, the lane's last task did not complete, and no bridge is running it any more (OMP closed or crashed, or its bridge stopped), and the coordinator wake-up treats it as needing attention. `pots lane restore <name>` (the name is the one `pots lane list` shows) continues it in this window with OMP's `--restore`, the same bridge and the same lane files, so the lane's receipts and queue carry on. It refuses, and changes nothing, when OMP says a running OMP still owns the lane (its window may still be open with its bridge stopped: run `/bridge status` there, fix what it says, then `/bridge enable`; or close that window), when OMP cannot say, or when the saved session is gone (then start a new lane). It removes only the lane's own lock left by the stopped run, and only when that run is gone. The task that was running is marked failed (`restart`) and is never sent again, because OMP itself carries on with its unfinished turn; tasks still waiting in the queue go on as normal.

`pots lane restore <name>` runs OMP in the window you typed it in, so it refuses a shell that is not a console (hidden, or with input or output redirected). `pots lane restore <name> --window` is for that case, for example a background shell or a tool that restores a lane for you: it makes the same checks, then opens a new visible window that runs the restore, and returns at once. The window opens on the desktop of the signed-in user session the shell runs in, so from a remote shell in a separate session it may not be visible there; if Windows refuses to open it, the command says so and starts nothing. It can be combined with the limits above. It does not wait for OMP, so run `pots lane list` to see that the lane is running again. Everything else about a restore is the same: only a stopped lane is restored, and a lane that is still running is refused.

A restored lane starts with OMP going on by itself with the turn it had open. The bridge did not start that turn, so it cannot match it to a task and holds queued tasks (and shows `busy`). The same hold is left by any OMP turn the bridge cannot match to a task it sent, for example a turn that ended on the Claude usage limit. On every lane, restored or not, the bridge lets go of the hold once OMP has stayed idle, with no pending messages, no task of the bridge running and no turn running, for 60 seconds; then the lane shows idle and queued tasks start. That is the same thing `/bridge enable` does by hand while OMP is idle. It never replays a task that did not complete. When it happens, `/bridge status` says the bridge freed the queued tasks by itself and at what time, `pots lane state` adds `queued tasks were held after a turn the bridge could not match; it freed them itself at <time>`, and the lane's idle row has reason `hold_released`. `/bridge enable` still works at once while OMP is idle. While a lane shows `busy`, `pots lane state` adds how the turn is going: `turn running, session file last written <time>, waiting on tool <name>`, or `turn ended: OMP is idle but the bridge still shows busy (...)` when OMP itself says it is idle (the bridge frees it by itself after about a minute; type `/bridge enable` in the lane's window if that lasts longer). `pots lane send` to a busy lane says that the task waits until the current work ends. A task that was running when a lane was restored is still `failed` (reason `restart`) and never replayed, but its receipt says `resumed: true`, because OMP went on with the same work. `pots lane restore` needs a real terminal window: started from a hidden or redirected process it stops at once, says so, and starts nothing. To restore from a shell that is not a console, add `--window` (above).

`pots lane state` also says what an idle lane is waiting on. When the lane shows `idle` (or shows `busy` with `turn ended`) and its saved session shows a background command or helper that OMP started and that is still running, the line adds, right after the state, `OMP is waiting on a background command that is still running (started 8:04 pm)`. A helper reads `a helper`, and several read `2 background commands that are still running (the first started 8:04 pm)`. The state itself does not change, and nothing is added when nothing is running. A line without these words does not prove that nothing is running.

The bridge reads this from the rows OMP writes into the session for the jobs it keeps track of: a command left running with `&`, a bash call OMP moved to the background, and helpers. A job counts from its start row until a row says it ended (OMP recording or delivering the result, a kill, or the result of `wait`), only when it started after the OMP that runs now opened its bridge (a job dies with its OMP, so nothing from before a restore counts), and not after its time limit has passed. It does not count a named service (OMP does not wait on one), and it cannot see a process that a command starts completely on its own (for example `Start-Process`), a job that started before the last 4 MiB of the session, or an OMP whose rows look different; the rows were checked with OMP 19.5.1 only. In all of those cases the line reads as it always did.

When the lane was restored (whether or not a task was running), the line also says `restored at 7:58 pm` after the last plan, and `restored at 7:58 pm, working again` when OMP's own fresh snapshot says it is not idle (with no snapshot, or an old one, the line says only `restored at 7:58 pm`). The time is when the restored OMP's bridge opened, as that OMP's lock file records it (or the later stamp of the receipt that says `resumed: true`, when a task was running). It is shown only while the OMP that was restored is the one running, and a lane that was never restored shows nothing. The tool `bridge_lane_state` returns these words in its `waiting` and `restored` fields, and `bridge_lanes_status` carries the time as `restoredAt`. For queued tasks the bridge freed by itself (see above), `bridge_lane_state` returns the words in its `released` field and `bridge_lanes_status` carries the time as `releasedAt`.

To limit what a lane may spend, add any of `--warn-cost <dollars>`, `--max-cost <dollars>` and `--max-time <time such as 30m or 2h>` to `start` or to `pots lane restore`. They are passed to OMP as they are; with none given, there is no limit.

This is the one exception to "never steals" and "not automatically authorized" above: `start` itself still refuses any leftover lock. `pots lane restore` removes a leftover lock only when OMP's own `session lease` says no running OMP owns the session (an answer of "unknown" refuses), and the lock names this lane's session and is provably stale (its program is gone or the PC restarted since). Windows gives the process number of an ended program to another one, so a number alone does not count: a program that started more than a minute after the lane was last known to run is not the lane's OMP. `pots lane list`, `pots lane state` and the other commands use the same start-time check, and when Windows cannot say when the program started, each judges the lane as it did before.

## Adding your own OMP extension to a lane

A lane starts OMP with `--no-extensions`, so OMP does not find a second copy of the bridge by itself. That also means OMP does not load any other extension or hook it would normally find by itself, such as a memory tool's hook in the OMP `hooks\pre` folder. To load one in every lane, list its file in a file named `omp-session-bridge-extensions.json` in the OMP agent folder (`%USERPROFILE%\.omp\agent`, or the folder `PI_CODING_AGENT_DIR` names). Save it as plain UTF-8 text:

```json
{ "extensions": ["C:\\full\\path\\to\\the-extension.ts"] }
```

Each file is added with `--extension` after the bridge's own, by `start` and by `pots lane restore`, and the preview (`start` without `--confirm-offline`) shows them. Nothing changes when the file is not there. The list is read when a lane starts, so a lane that is already running keeps what it started with. Delete the file, or take an entry out, to stop adding it.

The list can never stop a lane from starting. An entry that is not a full path, a file that is not there, a repeat, or the bridge's own extension is skipped with a plain note, and so is a list that cannot be read or is written the wrong way. At most 8 are used. If OMP itself cannot load a listed extension, OMP says so and starts without it. The bridge's own extension is always loaded first and is never changed by the list.

## When the lane list is full

The list holds up to 64 lanes. When one more lane is connected by name (`setup-auto --session`, `connect`, or `pots lane restore` for a lane that is not on the list), Pi on the Side first takes idle lanes off the list by itself until 48 are left (or until no more may be taken), and then adds the new one. Lanes nobody has used yet (brought in by `pots install`: never started, nothing sent to them, not made by `pots lane new`) go first, however new they are, starting with the oldest saved session. Only when there is no such lane are finished lanes taken off, oldest first. A lane with queued or unfinished work is never taken off. A lane counts as finished only when OMP is not running for it and nothing in its files has changed for 2 hours. A lane that is running, or that cannot be checked, is never taken off. Only the entry in the list is removed: the saved session, the lane's folder and its results stay where they are. Before every removal the old list is kept as `connections.json.bak1` (the last five are kept as `.bak1` to `.bak5`), and the new list is read back after it is written; if that fails, the old list is put back and the message says so. The first `pots install` and the assistant adapter only fill free places, and a later `pots install` or upgrade keeps your list as it is; none of them takes a lane off to make room.

If every lane is running, has queued or unfinished work, or was used and stopped less than 2 hours ago, nothing is removed, and the message says how many are running and which command frees a place:

- `pots lane close <name>` takes one lane that is not running off the list, without the 2 hour wait. It refuses a running lane and the last lane on the list (the list cannot be empty). The name is the one `pots lane list` shows.
- `pots lane close --finished` takes every finished lane off the list at once (one lane always stays).
- `pots lane list` shows each lane on the list as running or finished, and the lanes that were taken off and can be brought back. A running lane is shown in plain words instead of `running` when something has gone wrong: `stopped by a rate limit; try again after 8:59 pm (the lane's local time)` (then `ready to retry` once the wait is over, also after `pots lane restore`), `waiting for your answer to a question (asked 8:55 am, ...)` when OMP's `ask` tool waits for an answer, or `not responding: no reply to a message since ...` when a message or tool result has had no model reply for 5 minutes. A step that has not finished is flagged only after a longer wait (30 minutes by default), and in words of its own: `waiting since ... on a step that has not finished; close its window only if that step should have ended, because closing stops it` (when a program was using CPU when it was flagged, the words say instead that it may still be working). A lane started before 1.0.26 and not restored since keeps its old watcher, which can restart it at that point. These come from OMP's own busy/idle state and the end of the lane's saved session (read-only). When the lane recovered itself, the line also says what was done and when, for example `(last automatic recovery: asked it to continue at 9:04 pm (the lane's local time), try 1 of 3)`, or that the 3 tries are used up and the owner is needed.
- `pots lane retry <name>` queues one `continue` task for a running lane that stopped by an error and whose wait is over (it is queued the same way as `pots queue`). It refuses while the rate limit is still running, for a lane that is waiting for a question, waiting on a step or not responding (it prints what that lane says), for a lane that did not stop by an error, and for a lane that is not running. A lane started by `pots` does this by itself: it asks a stopped lane to continue once the wait is over, and closes, restores and asks a lane that stopped answering, up to 3 times per stall, 10 minutes apart. In a lane started (or restored) on 1.0.26 or later, a lane with a tool call that has not finished, or a tool still using CPU, is never restarted by itself; an older watcher can restart it. To stop a hung tool, close the lane's window (see `lane-watch.md`). It never answers a question for you.
- `pots credit setup` walks you through credit-first (see [credit-first](credit-first.md)); `pots credit status` shows the state without changing anything; `pots credit on` and `pots credit off` change the setting, kept in `<install folder>\lane-starter\credit.json`.
- `pots lane restore <name>` puts a lane that is not on the list back (using the launcher Setup saved for it) and then continues it as described above, with the time and cost limits the lane was started with (limits typed here replace them). If the list is full, idle lanes make room the same way. A lane that was started on your API credit (see [Use your API credit first](lane-starter.md#use-your-api-credit-first-windows)) is restored on your normal login.

A lane that was taken off the list and had stopped in the middle of a task is not shown as stopped any more; `pots lane restore <name>` brings it back and continues it.

## Closing finished lanes by itself

Off until you turn it on. `pots lane auto-close on` closes a lane's OMP after it has been finished for 60 minutes with nothing left to do; `pots lane auto-close on 30` sets another wait (15 to 10080 minutes); `pots lane auto-close off` turns it off; `pots lane auto-close` shows the setting. The setting survives upgrades, and uninstall keeps or removes it with your other settings. A lane is closed by this only if it was opened while the option was on: close and restore lanes that were already open, and every lane started with an earlier version. `off` applies to all of them at once.

A lane is closed only when every line below is true. Anything that is missing, cannot be read or looks unexpected keeps it open.

- It is on the lane list and is not the only lane there.
- The last task the bridge gave it completed, and it completed after this OMP was opened (a restored lane stays open until it has finished a task again).
- The last reply in its saved session ended normally and **its last line is `LANE-FINISHED`**. Lanes started with `pots lane new` are told to write that line when they are really done; tell lanes from other starters to do the same.
- No tool call without a result, no open to-do, no prompt scheduled with `/schedule`; goal, loop and plan modes are off.
- OMP is idle; nothing is queued, no command is waiting, no recovery or rate-limit retry is pending; no question, approval or plan review is waiting.
- No background job or named service of the session or its project folder. No other program: none that OMP started (also one left behind by a parent that ended), none on the lane's window, and none started since the lane that names its folder. The one exception is OMP's own Python helper (below).
- Nothing is typed in the box, and no key was pressed or text pasted for the whole wait.
- The saved session, and the files its helper agents and advisor write, have not changed for the whole wait.
- If something reads the lane's news (`watch-lines`, or your assistant), it has seen the newest line.

**OMP's idle Python helper.** OMP keeps a Python helper after a lane has used Python once. The lane may still close when that helper is the only program left, was started by this OMP, runs nothing else, has no listening port, no UDP port and no connection except to itself, and none of its threads used the processor for the whole wait. The JavaScript helper always keeps the lane open.

Windows can give even an idle program a little processor time now and then, which starts the wait again, so a lane that used Python may close later than the wait you set.

- Values that Python cells kept only in memory are not saved. A restored lane starts with a fresh Python.
- A Python thread or timer that sleeps longer than the whole wait cannot be told apart from an idle Python, and is ended with the lane.

Before a lane writes `LANE-FINISHED` it should save what it still needs from Python to files, close those files and end its own threads.

The wrapper looks every half minute and asks OMP to close; OMP checks again what only it can see and then ends the normal way, never by force. A window Pi on the Side opened for the lane is expected to go with it; a window you typed the command into stays open. Only the lane list entry is removed: the conversation, folder and results are untouched. `pots lane list` says why for the most common reasons. For others, such as a lane opened before the option was on, or text left in its box, it says only `running`.

`pots lane list` and `pots lane state` show closed lanes; `pots lane restore <name>` brings one back. A task sent while a lane is closing opens it again to run it, or its sender is told that the lane was closed; a task saved that way waits up to 24 hours. A command (`/compact` and the like) is refused then. An assistant's send to a lane that is already off the list is refused and not saved.

What it cannot see: a lane that says it is finished but is not; someone reading, scrolling or selecting with the mouse, or watching from another device; work on another computer, or started through Windows itself (a scheduled task, a service); a program that asked to leave OMP's job, lost its parent, is not on the window and does not name the folder; and state held only inside OMP.

Going back to a version before 1.0.26: first run `pots lane auto-close off` and `pots lane restore` any lane it closed. Otherwise that version's uninstall stops and names the files it does not know.

## Registry errors when lanes start together

A connection whose saved OMP session file was deleted is removed on its own by `pots status` and by the status tools (`bridge_status`, `bridge_lanes_status`, `bridge_lane_state` and `bridge_lane_watch_lines`), and `pots status` says which ones. Only the connection entry goes: the saved-state folder and every other file stay. A connection whose session file still exists is never removed this way (it is shown as unavailable, and `pots install` handles it).

The connections registry is written to a temporary file, flushed, and renamed over the old one, so a reader never sees half a file from this code. A writer also holds `connections.lock` while it works. A valid registry is read at once even while a lock or temporary file is present. If the registry is missing, half-written or briefly unreadable, readers retry for about two seconds before giving up (`connections registration busy` if a lock or temporary file is present, otherwise `invalid connections registry`). A second lane registering at the same time waits up to five seconds for its turn. A lock left behind by a crash is removed automatically the next time a writer needs it, but only when the program that made it is gone or the PC has restarted since; a lock whose program still runs is never taken. If a lock stays and no bridge command is running, delete `connections.lock` yourself. A connection whose saved OMP session was deleted or changed is reported as unavailable by the status tools and `pots status`, and it never blocks the other connections or a new one; `pots install` removes only that registry row, never any saved session or project file.

If `setup` fails part-way, it removes the folder it just created (only its own empty entries). A folder that already existed, including one left by an earlier interrupted setup, is never adopted or removed: inspect it and delete it yourself, then run `setup` again.

See also: [Lane state and the advisor model](lane-advisor.md), which shows the advisor model a lane really used.
