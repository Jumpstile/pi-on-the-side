# Starting a lane (`pots lane new`)

`pots lane new` starts a new OMP lane on a task in one command. It makes a folder for the lane, starts OMP there on the model you chose, tells it your lane rules, turns on an advisor that reviews its work, sends it your task, and makes sure the lane answers the advisor's notes before it calls the work finished.

It is for anyone who hands work to OMP lanes, whether you type the commands yourself or an assistant such as Claude or ChatGPT runs them for you. You need Pi on the Side installed (`pots install`) and OMP working on this PC (`omp` starts and `omp models` lists your models). It works on Windows only, like the rest of Pi on the Side.

Words used on this page:

- **Lane**: one OMP session that Pi on the Side can send tasks to and watch.
- **Writer**: the model that does the work.
- **Advisor**: a second model that reads each turn of the writer and adds notes. See [the advisor and how the lane finishes](#the-advisor-and-how-the-lane-finishes).
- **Lanes folder**: one folder that holds the work folders of all the lanes of one project.

## Your first lane, step by step

1. Write the task in a plain text file; below it is called `<task file>`. Say what to change, how to check it, and where to write the report. The file must be plain text, not empty, and at most 64 KB.
2. Pick a folder for this project's lanes; below it is called `<lanes folder>`. Every lane gets its own folder inside it. The folder (or the folder around it) must already exist.
3. See what would happen, without starting anything. Open a normal PowerShell window (not one inside a lane) and run:

       pots lane new docs-fix --task <task file> --folder <lanes folder> --dry-run

   You see:

       Dry run: nothing was created and no model was called.
       Lane docs-fix would start in <lanes folder>\docs-fix (empty).
         Writer:  <your OMP default model>
         Advisor: <your OMP advisor model>
         Limits:  none
       Starting it makes one short model call on <your OMP default model> to create the session, then sends your task.

   The `<...>` parts show the real model names from your OMP settings.

4. Start it (the same command without `--dry-run`):

       pots lane new docs-fix --task <task file> --folder <lanes folder>

   A new window opens with OMP in it. After a few seconds you see:

       Lane docs-fix started and is working on your task.
         Folder:  <lanes folder>\docs-fix
         Writer:  <your OMP default model>
         Advisor: <your OMP advisor model>
         Saved <lanes folder> as your lanes folder for next time.
       Watch it with: pots lane state docs-fix

5. Watch it: `pots lane state docs-fix`. When the lane is finished, the line says `idle` (`not running` once its window is closed) and the advisor part says `all notes answered`, `no note after the finish`, or how many notes are still open. [Reading the state line](#reading-the-state-line) explains every part.
6. Read the report the lane wrote, then close the window when you are done. If you turned on `pots lane auto-close`, a finished lane is closed for you after the wait; see [Closing finished lanes by itself](operations.md#closing-finished-lanes-by-itself). The lane's folder stays; delete it yourself when you no longer need it.

Next time you only need `pots lane new <name> --task <file>`.

If the command stops with a message instead, find the message under [Troubleshooting](#troubleshooting). Nothing is created when a check fails.

## What happens when you start a lane

In this order:

1. **Checks.** The name, the lanes folder, the task file, your settings, OMP's list of models, and the writer and advisor models are all checked first. Nothing is written until every check passes.
2. **The lane's folder.** `<lanes folder>\<name>` is made. It starts empty, or as a copy of the folder you gave with `--source` (never `.git`, links or junctions).
3. **A session.** OMP makes a new session in that folder with one very short call (the prompt is `Reply with exactly the word ready.`). Apart from the small credit check of a credit-first lane, this is the only money spent before your task. Pi on the Side uses that session only when the call ended with exit code 0 and it can prove the session is its own: it has the id Pi on the Side asked for, or it is the one new session in the new folder. Anything else stops the start, and your task is never sent before that. (Pi on the Side asks OMP for that id; whether a live OMP always saves the session under it is not yet confirmed. If it does not, the one new session in the folder is used, and that choice is a guess from the folder and the time, not a proof.) With credit-first on, this one-word call still uses your normal login.
4. **Binding.** The session is added to your lane list, with its own state folder and launcher, the same way `pots install` does it. This happens while Pi on the Side holds its setup lock, so the assistant connection cannot add the session first under an automatic name.
5. **The lane's own files.** The lane's record, a copy of the rules, a copy of the task, and the advisor settings for this lane are saved in the install folder (see [Where the files are](#where-the-files-are)).
6. **The window.** One window opens and runs the same `start` command that `pots lane restore` uses later, so a restored lane has the same rules and advisor. Unlike a plain `start`, this window does not look for a newer Pi on the Side first (a start that finds one switches to it and ends without starting OMP). Run `pots upgrade` when you want the newest version.
7. **The first task.** Pi on the Side waits up to 60 seconds for the lane to be ready, then sends it a short first message that tells it to read your task file. This goes through the same proven model switch as `pots lane send`.
8. **The summary.** You see the short paragraph from the walkthrough.

If any check fails, nothing is created and the message says what to do. If the copy of `--source` fails, the start deletes nothing. It leaves its private staging folder where it is and the message gives its exact path; it is safe for you to look at and delete yourself. Only an empty folder that this run had just made is removed (with a plain remove, never a recursive one), and if even that fails the message says the folder is still there. Once the lane's folder is in place, a failed start deletes nothing in it either: the message names that folder, and an OMP session that stays, and says to use another lane name. If the lane's starter files cannot be written, the message says whether the lane was taken off the list again or whether that could not be confirmed. The saved state keeps the name either way, so use another lane name; if the lane may still be listed, ask Pi on the Side to close it later with `pots lane close <name>` (it may refuse if it is your only lane).

## The advisor, and how the lane finishes

OMP's advisor is a second model that reads each turn of the lane and adds notes. The lane cannot ask it anything; notes simply arrive, and a note can arrive just after the lane stops.

So every lane started this way is told to end its last reply with the line `LANE-FINISHED`. When the lane has written that line, is idle, and an advisor note arrived after it, Pi on the Side waits 30 seconds after the newest note and then asks the lane to answer every note and update its report. It does this at most twice per task (you can change that, see [Settings](#settings)). If no note comes within 3 minutes after the finish, nothing is sent.

Exact rules:

- The reply counts as finished only when the last line of the lane's newest reply is `LANE-FINISHED` (spaces and the marks `*`, `_` and `` ` `` around it are ignored). The line in the middle of the text, or with more words, does not count.
- One follow-up is sent at a time. After one is sent, nothing more is sent until the lane replies again.
- A follow-up is counted before it is queued, and the count is never given back: a follow-up whose delivery was not confirmed (for example a timeout) still counts, and is not tried again for the same finish (see the `failed` line below). So a crash or a slow lane can cost the lane one follow-up, but the limit is never passed. When the lane's current task or the saved count cannot be read, nothing is sent.
- An advisor note counts as new only when its own time is later than the time of the reply that finished. A note that is merely saved later in the file, with an older time, does not count.
- If you type into the lane after it finished, or the lane starts working by itself, nothing is sent.
- A new task for the lane (for example with `pots lane send`) starts the count again.
- Only lanes started with `pots lane new` get follow-ups, because only they were told about `LANE-FINISHED`.

`pots lane state` shows every advisor model that actually ran, and says `OMP used another model` when it is not the one you chose. When OMP's advisor record shows that the model you chose hit its usage limit, it says `its usage limit was reached` instead of leaving you to guess. That is explained in [Lane state and the advisor model](lane-advisor.md).

The lane watcher writes one `ADVISOR` line when it acts, in [the watcher log](lane-watch.md#line-format):

| Line | Plain words shown after it |
| --- | --- |
| `ADVISOR act=sent n=1 max=2 notes=1` | asked the lane to answer 1 advisor note(s) that came after it finished (follow-up 1 of 2) |
| `ADVISOR act=limit n=2 max=2 notes=1` | the advisor added notes after the last follow-up; no more follow-ups are sent for this task (see pots lane state) |
| `ADVISOR act=quiet n=0 max=2 notes=0` | the lane finished and no advisor note came within 3 minutes |
| `ADVISOR act=failed n=1 max=2 notes=1` | a follow-up for advisor notes could not be delivered to the lane |

A lane that is recovering by itself (see [Recovery by itself](lane-watch.md#recovery-by-itself)) is never sent a follow-up at the same time.

### Reading the state line

`pots lane state docs-fix` prints one line, and its advisor part comes last (followed by a `Next:` sentence when OMP used another model), for example `...; advisor test/advisor-b (you chose test/advisor-a; OMP used another model), 1 note(s) not answered yet - follow-ups used 2 of 2` (the model names here are made up). Every phrase in it, and what to do when the model is not the one you chose, is explained in [Lane state and the advisor model](lane-advisor.md#reading-the-advisor-part). The assistant tool `bridge_lane_state` returns the same words in its `advisor` field. While a lane shows `busy`, a `turn ...` part comes before the advisor part (for example `turn running, session file last written 8:00 pm, waiting on tool bash`); the assistant tool returns it in its `turn` field. An idle lane adds `OMP is waiting on ...` right after the state when OMP is waiting on a background command or helper that is still running, and a restored lane adds `restored at <time>` after the last plan. A lane whose queued tasks the bridge held after a turn it could not match, and then freed by itself, adds `queued tasks were held after a turn the bridge could not match; it freed them itself at <time>`. The tool returns these in its `waiting`, `restored` and `released` fields (see [Continuing a stopped lane](operations.md#continuing-a-stopped-lane-and-spending-limits)).

## Settings

Your choices are kept in small files in the Pi on the Side install folder: `settings.json`, `rules.md` and, for credit-first, `credit.json`. Nothing is kept in your project, and nothing in OMP's own folder.

Show them with:

    pots lane new --settings

You see (with your own paths; the model names are the ones OMP has now):

    Lane starter settings (<install folder>\lane-starter\settings.json):
      Lanes folder:  not set
      Writer:        OMP's default model (<model>)
      Advisor:       OMP's advisor model (<model>)
      Advisor follow-ups per task: 2
      Limits:        none
      Credit first:  off
    Lane rules: <install folder>\lane-starter\rules.md (edit it to change what every new lane is told)

`Credit first:` shows the credit-first setting (see [Use your API credit first](#use-your-api-credit-first-windows)): `on`, `off`, `not available on this system` (when this is not Windows) or `could not be read`.

Before your first real `pots lane new`, a line is added: `These files are created the first time you start a lane. Until then the defaults above apply.` `--dry-run` and `--settings` never create or change a file, and neither does a start that fails before the lane is on your list: the files are written only after the first lane is on your list with its starter files complete (a later problem, such as the window not being ready, does not undo them).

### Where the files are

| File | What it is |
| --- | --- |
| `<install folder>\lane-starter\settings.json` | The settings below. Created with the defaults on the first real start. You may edit it. |
| `<install folder>\lane-starter\rules.md` | Your standing lane rules. Created with the default text on the first real start. You may edit it. |
| `<install folder>\lane-starter\credit.json` | The credit-first on/off setting, kept apart from `settings.json`. Written only by `pots credit setup`, `pots credit on` and `pots credit off` (see [credit-first](credit-first.md)). Missing means off. |
| `<install folder>\credit-log.txt` | One line per lane start on credit-first, and per restore of such a lane. Plain text. Pi on the Side only adds lines to it; `pots uninstall` removes it. |
| `<install folder>\lane-starter\lanes\<session id>\` | One folder per lane started this way: `record.json` (the choices), `rules.md` (the rules the lane was given), `task.md` (a copy of the task), `omp-overlay.yml` (the advisor settings for this lane). Pi on the Side writes these; do not edit them. |

`<install folder>` is shown by `pots status --details` (the line `Install folder:`). A settings or rules file that exists is never overwritten by Pi on the Side, except that `lanesFolder` is filled in once when it is empty and you give `--folder`. The `pots credit` commands update `credit.json`.

### The settings

`settings.json` as it is first created:

```json
{
  "version": 1,
  "lanesFolder": "",
  "writer": "",
  "advisor": "",
  "advisorFollowUps": 2,
  "warnCost": "",
  "maxCost": "",
  "maxTime": ""
}
```

| Setting | Default | Meaning | Example |
| --- | --- | --- | --- |
| `lanesFolder` | `""` | The folder that holds this project's lane folders. Empty means you must give `--folder`. Must be a full path, not inside the Pi on the Side install folder, with no folder named `ROMS` in it. | `"<full path of a folder>"` |
| `writer` | `""` | The writer model, exactly as `omp models` lists it. Empty means OMP's own `default` model. | `"test/writer-a"` |
| `advisor` | `""` | The advisor model. Empty means OMP's own `advisor` model. `"off"` starts lanes with the advisor off. | `"test/advisor-a"` or `"off"` |
| `advisorFollowUps` | `2` | How many follow-ups Pi on the Side may send per task to answer advisor notes. `0` turns follow-ups off (notes are still shown in `pots lane state`). A whole number from 0 to 5; a larger number is refused, in the settings and in a lane's own record. | `1` |
| `warnCost` | `""` | Default warning cost in dollars. Empty means no limit. | `"2.5"` |
| `maxCost` | `""` | Default cost limit in dollars. Empty means no limit. | `"10"` |
| `maxTime` | `""` | Default time limit such as `30m` or `2h`. Empty means no limit. | `"2h"` |

Flags always win over settings for that one run. Remember that in JSON a backslash in a path is written twice (`\\`).

If the file is not valid (a setting that does not exist, a wrong type, a number out of range) the command stops with the message described in [Troubleshooting](#troubleshooting). Nothing is silently ignored.

### Writer and advisor models

- List the models OMP knows with `omp models`. Use a name exactly as listed (`provider/id`).
- The writer is, in this order: `--writer`, the `writer` setting, OMP's own `default` model. If none is set, the command stops and tells you to add `--writer`.
- The advisor is, in this order: `--no-advisor` (off), `--advisor`, the `advisor` setting (`"off"` means off), OMP's own `advisor` model. If none is set, the command stops and tells you to add `--advisor` or `--no-advisor`.
- The writer and the advisor may be the same model.
- Both must be in OMP's list. A model that is not listed stops the command; the message suggests up to three close names.
- Nothing is chosen for you by price or quota. Pi on the Side has no built-in model list.

Examples:

    pots lane new docs-fix --task <task file> --writer <provider>/<model>
    pots lane new docs-fix --task <task file> --advisor <provider>/<model>
    pots lane new docs-fix --task <task file> --no-advisor

How the advisor choice reaches OMP: Pi on the Side writes a small settings file for the lane (`omp-overlay.yml`) and gives it to OMP with `--config` every time the lane starts or is restored. It never changes your own OMP settings. (The exceptions are commands you run yourself: `pots doctor --fix-advisor --yes`, and `pots uninstall` when you choose to put that line back; see [Letting your advisor choice apply](lane-advisor.md#letting-your-advisor-choice-apply-pots-doctor---fix-advisor).) Live runs confirmed that OMP accepts that file and runs the advisor you chose with it. Not yet confirmed by a test run with a real OMP: that OMP reads that file when a lane is resumed, and that OMP switches its advisor off because of it. The same is true of `--append-system-prompt` (the lane rules file) and `--session-id` (for the first short call). Pi on the Side checks that its own files were written and which session was saved, but it cannot see whether OMP used the rules or the settings. `pots lane state` shows what OMP really did: the model that really answered, and `advisor off was chosen, but OMP's advisor still answered (<model>)` when a lane started without an advisor still has one. If OMP's advisor list pins a different model, `pots lane new` adds a `Note:` line under `Advisor:` that says so.

### Lane rules

The rules are a text file every new lane is told when it starts: `<install folder>\lane-starter\rules.md`. Edit it to change what all new lanes are told. Each lane keeps its own copy, taken when it starts, so editing the file later does not change a lane that is already running.

The default text is:

```
# Lane rules

These rules come from Pi on the Side. Your owner can change them.

- Work only inside your working folder, unless the task names another place.
- Do the whole task without stopping to ask questions. Never use a tool or form that waits for a person to answer. If something is unclear, choose the safer option and say in your report what you chose.
- Never claim that a test passed unless you ran it and saw it pass.
- When you are done, write a short report: what you changed, what you checked, what you did not do, and anything your owner must decide.
```

Pi on the Side always adds this short block below your rules. It is not a setting, because the follow-up depends on it:

```
# How to finish (added by Pi on the Side)

- An advisor may review your turns and add notes to this session. You cannot ask the advisor anything; its notes simply arrive. When a note reaches you, answer it in your work: fix what it points out, or say in one or two sentences why no change is needed.
- When the whole task is done and your report is written, end your final reply with this line on its own, exactly as written: LANE-FINISHED
- Only write that line when you are really finished. If notes arrive after it, Pi on the Side will ask you to answer them; then end with LANE-FINISHED again.
```

When the advisor is off, the first bullet and the last sentence are left out. A lane that starts on your API credit (see [Use your API credit first](#use-your-api-credit-first-windows)) gets one more bullet before the finish line: `- Never print or save environment variables; they can hold secrets.`

### Limits

`--warn-cost`, `--max-cost` and `--max-time` are the same lane limits OMP's `start` takes. With none set (the default) a lane has no limit. They are kept for the lane, so `pots lane restore` uses them again; see [Continuing a stopped lane, and spending limits](operations.md#continuing-a-stopped-lane-and-spending-limits). Defaults for new lanes come from the `warnCost`, `maxCost` and `maxTime` settings.

    pots lane new docs-fix --task <task file> --max-cost 5 --max-time 2h

## Use your API credit first (Windows)

If your Claude plan includes an API credit, a lane can use your saved API key first, so that the credit is used, and your normal login when Anthropic answers that the credit is empty. An accepted key does not show your balance: it can incur API charges. It is off until you turn it on, and it only works on Windows. On other systems every credit option says it is not available and `pots lane new` works as before.

- **Turn it on.** Run `pots credit setup` once (it saves your key, tests it and checks the `api` profile; see [credit-first](credit-first.md)). Then `pots credit on` and `pots credit off` change the setting for every lane, and `pots credit status` shows it. For one lane, add `--credit-first` (or `--no-credit-first` to start that lane without credit-first, as if it were off). A flag beats the setting. The setting is the file `<install folder>\lane-starter\credit.json`, `{ "version": 1, "creditFirst": true }`; a missing file means off. It is separate from `settings.json`, so that file does not change.
- **The key.** Pi on the Side reads your API key from the Windows credential store (the entry `OMP-Anthropic-API`, user `api`). It is read only by the Windows PowerShell that comes with Windows (version 5.1), because PowerShell 7 cannot open that store. It makes no difference which shell you type `pots` in. The key is never printed, never saved in a file or in the log, and never passed on a command line. It is set only in the lane window's environment, together with the OMP profile `api`. Programs the lane runs can read their own environment, so the lane's rules tell it never to print or save environment variables.
- **The check.** Before the lane is made, one very small request is sent to Anthropic with your key. The writer and the advisor (if it is on) must be Anthropic models; otherwise the lane starts on your normal login and says which model is the reason.

| Result of the check | What the lane gets | What you see |
| --- | --- | --- |
| Key accepted | The key and the `api` profile in its window. | `Billing: your API key (Anthropic accepted it, which does not show your credit balance; this lane is billed to your API account and can incur charges)` |
| Credit empty | Your normal login. | `Billing: normal login (your API credit is empty)` |
| Key missing, not accepted, store cannot be opened, no answer, or any other answer | Your normal login. | `Billing: normal login (<the reason>)` |

A check that does not work never stops the lane. A lane that falls back to your normal login is started without `OMP_PROFILE` and `ANTHROPIC_API_KEY`, even if your shell had them. So is the short call that creates the lane's session, on every credit-first lane: only the lane window uses your key. The check cannot see which balance pays for a request. `--dry-run` makes no request.

- **The `api` profile.** A lane on the credit runs in a separate OMP profile named `api`. It should hold no saved login, because a saved login there could be used instead of your key; `pots credit setup` and `pots credit on` check this, a lane start does not. Your model roles are copied into the lane, but other OMP settings are not.
- **The log.** `<install folder>\credit-log.txt` gets one line per lane start, such as `2026-12-20 10:42 docs-fix | API key accepted`. The last line of a lane tells what it started on; a `not started` line means its window could not be opened. If the line cannot be written, the lane starts on your normal login.
- **Restore.** `pots lane restore <name>` on a lane whose last line (not counting `not started` lines) says `API key accepted` (older versions wrote `credit available`) starts it on your normal login, says so, and adds `plan login (restored)`. A restore after the credit ran out would fail the same way, so a restore never uses the credit. [Automatic recovery](lane-watch.md#recovery-by-itself) that closes and restores such a lane does the same.
- **Not part of this release:** a watcher for a credit that runs out while a lane is already running. It is a separate, later step. Until then nothing checks the credit while a lane runs. If a lane that started on the credit stops, `pots lane restore <name>` continues it on your normal login.
- **Empty credit:** on 2026-12-26 a live request with an empty credit, sent by a separate script, got HTTP 400 with "Your credit balance is too low to access the Anthropic API. ...", which Pi on the Side reads as an empty credit. A check that gets another answer falls back to your normal login and logs a short, cleaned-up part of it.
- **Not yet confirmed with a real account:** the credit check of `pots` against an empty credit, that a lane started this way runs correctly under the `api` profile, and that a restored lane then runs on your normal login.

## All options

    pots lane new <name> --task <file> [--folder <lanes folder>] [--source <folder>] [--writer <model>] [--advisor <model> | --no-advisor] [--credit-first | --no-credit-first] [--warn-cost <dollars>] [--max-cost <dollars>] [--max-time <time>] [--dry-run] [--details]
    pots lane new --settings

| Option | Default | What it does | Example |
| --- | --- | --- | --- |
| `<name>` | none (required) | The lane's name: starts with a lowercase letter, then lowercase letters, digits and hyphens, at most 32 characters. Must not be on your lane list or be a closed lane you can still restore. | `docs-fix` |
| `--task <file>` | none (required) | The task, a plain text file of 1 byte to 64 KB. It is copied at the start, so changing the original later changes nothing. A task file inside a folder named `ROMS` is refused before it is opened. | `--task <task file>` |
| `--folder <lanes folder>` | the `lanesFolder` setting | The folder for this project's lane folders. When the setting is empty, the folder you give is saved as the setting and the output says so. | `--folder <lanes folder>` |
| `--source <folder>` | none (the lane's folder starts empty) | Copies that folder into the lane's folder first, without `.git`, links or junctions. At most 50,000 files and folders, or 20 GB. A folder named `ROMS` anywhere inside it stops the copy. | `--source <source folder>` |
| `--writer <model>` | the `writer` setting, else OMP's `default` model | The writer model, as `omp models` lists it. | `--writer test/writer-b` |
| `--advisor <model>` | the `advisor` setting, else OMP's `advisor` model | The advisor model. | `--advisor test/advisor-b` |
| `--no-advisor` | off (the advisor is on) | Starts the lane with the advisor off. Cannot be used with `--advisor`. | `--no-advisor` |
| `--credit-first` | the credit-first setting (off) | Checks your API credit before the lane starts and uses it first. If the credit is empty, the key is missing or the check fails, the lane uses your normal login. Only with Anthropic writer and advisor models. Windows only. | `--credit-first` |
| `--no-credit-first` | off | Starts this one lane without the credit check, as with credit-first off: an `ANTHROPIC_API_KEY` or `OMP_PROFILE` set in your terminal is kept. Cannot be used with `--credit-first`. | `--no-credit-first` |
| `--warn-cost <dollars>` | the `warnCost` setting, else none | A cost at which OMP warns. | `--warn-cost 2.5` |
| `--max-cost <dollars>` | the `maxCost` setting, else none | A cost at which OMP stops the lane. | `--max-cost 10` |
| `--max-time <time>` | the `maxTime` setting, else none | A time at which OMP stops the lane. | `--max-time 2h` |
| `--dry-run` | off | Runs the checks on names, settings and models and prints what would happen. It does not copy `--source`, so a folder named ROMS deep inside it is found only by the real start. Writes nothing, opens nothing and makes no model call. | `--dry-run` |
| `--details` | off | Also prints the state folder, the session file, the rules file and the extra OMP arguments the lane starter adds. | `--details` |
| `--settings` | off | Alone, without a name: shows the settings and where they are kept. | `pots lane new --settings` |

A flag used twice, a flag without its value, or a flag that does not exist prints the usage line and exits with code 2.

Exit codes: `0` the lane started and the task was sent; `1` a check failed or something went wrong (the message says what); `2` the command line was wrong; `3` the lane was set up, but its window could not be opened or Pi on the Side could not confirm within a minute that OMP is ready, so the task was not sent.

## When something is off or missing

- **Advisor off** (`--no-advisor` or the setting `"off"`): the lane runs without notes and nothing is sent after it finishes. `pots lane state` says `advisor off`. If OMP's advisor answered anyway for any of your tasks, it says `advisor off was chosen, but OMP's advisor still answered (<model>)`. The short call that creates the session runs with the advisor off and is never counted. Advisor off and the lane rules are requested from OMP; that OMP honors them has not yet been confirmed with a live OMP.
- **Advisor on a different model than you chose:** the lane keeps working. `pots lane state` says `OMP used another model` and names the models that answered. If the model you chose hit its provider's usage limit, the line says `its usage limit was reached` and OMP used its fallback model; the limit resets on its own, or you can start a new lane with another advisor. For any other reason it does not guess why. See [The advisor is not the model I chose](#the-advisor-is-not-the-model-i-chose).
- **No network:** the lane is not started. The message `OMP did not save a new session for the lane...` says that OMP stopped and with which exit code; it never shows OMP's own words. The lane's folder stays (nothing in it is deleted), and the message says so.
- **The lane is not idle yet:** the advisor follow-up waits; nothing is sent to a lane that is working.
- **OMP's model list cannot be read:** no lane is started. Run `omp models` to see why.
- **A model is not in OMP's list:** no lane is started; the message suggests close names.
- **OMP was not confirmed ready in a minute:** the lane exists but the task was not sent; the message tells you to run `pots lane list` and gives the exact `pots lane send` command to send it.
- **The task was not sent:** see the same two entries in [Troubleshooting](#troubleshooting). The lane is complete; you can send the task yourself.

## Troubleshooting

Each entry has what you see, why, and what to do.

### Usage: pots lane new ...

- **What you see:** `Usage: pots lane new <name> --task <file> [--folder <lanes folder>] ... See docs/lane-starter.md.` and exit code 2.
- **Why:** the command line has a flag that does not exist, a flag without its value, a flag twice, both `--advisor` and `--no-advisor`, no name, or no `--task`.
- **What to do:** fix the command and run it again. Nothing was created.

### There is already a lane called <name>

- **What you see:** `There is already a lane called docs-fix. Next: pick another name, or take the old one off the list with pots lane close docs-fix.`
- **Why:** the name is on your lane list, or it is a closed lane you can still bring back with `pots lane restore`.
- **What to do:** use another name. Closing the old lane does not free its name, because it can still be brought back with `pots lane restore docs-fix`. The old lane's folder is never touched.

### No lanes folder is set

- **What you see:** `No lanes folder is set, so no lane was started. Next: add --folder <a folder for this project's lanes>. It is remembered for next time.`
- **Why:** you gave no `--folder` and the `lanesFolder` setting is empty.
- **What to do:** add `--folder`. The first time, the folder is saved as your setting.

### The folder <work folder> already exists

- **What you see:** `The folder <lanes folder>\docs-fix already exists, so no lane was started and nothing in it was touched. Next: pick another lane name, or move that folder yourself.`
- **Why:** Pi on the Side never reuses, empties or renames an existing folder. (While a start copies `--source`, it works in a folder named like `docs-fix.starting-<letters and digits>` that only that start uses. If a start is interrupted, that half-made folder can stay. It never blocks a new start. Pi on the Side cannot tell later whether something else was put in it, so look inside before you delete it yourself.)
- **What to do:** pick another name, or move the old folder somewhere else yourself. The same name works again once the folder is gone from that place.

### The task file <file> could not be read

- **What you see:** `The task file <task file> could not be read (it must be a text file of at most 64 KB). No lane was started.`
- **Why:** the file is missing, empty, a link or folder, larger than 64 KB, or not valid UTF-8 text.
- **What to do:** save the task as a UTF-8 text file under 64 KB. For a longer task, put the details in a file in the project and name that file in the task.

### Pi on the Side could not read OMP's model list

- **What you see:** `Pi on the Side could not read OMP's model list, so no lane was started. Next: run omp models in a terminal to see why, then try again.`
- **Why:** OMP was not found, `omp models --json` or `omp config get modelRoles --json` failed, took longer than 20 seconds, printed something unexpected, or listed no chat models.
- **What to do:** run `omp models` yourself and fix what it says (sign in, update OMP), then try again. There is no built-in list to fall back on.

### OMP does not list the writer (or advisor) model

- **What you see:** `OMP does not list the writer model test/writer-z, so no lane was started. Models OMP lists that look close: test/writer-a, test/writer-b. Next: pick one from omp models, or leave it out to use OMP's own default model.`
- **Why:** the name you typed (or the one in your settings) is not in OMP's chat model list.
- **What to do:** copy a name exactly from `omp models`, or leave the flag and setting empty to use OMP's own model.

### OMP has no default (or advisor) model set

- **What you see:** `OMP has no default model set and none was given, so no lane was started. Next: add --writer <model> (or --advisor <model>, or --no-advisor).`
- **Why:** you gave no model, your settings are empty, and OMP has none set for that role.
- **What to do:** add `--writer <model>` (or `--advisor <model>`, or `--no-advisor`), or set the model in OMP.

### Another Pi on the Side setup is running right now

- **What you see:** `Another Pi on the Side setup is running right now, so no lane was started. Next: wait a minute and run the same command again.`
- **Why:** `pots install` or the assistant connection holds the setup lock.
- **What to do:** wait a minute and run the same command again. A lock left by a crash clears by itself.

### OMP did not save a new session for the lane

If OMP did save a session but it was not used, the message starts with `The lane could not start: OMP saved a session, but it was not used.` and then lists that session and the same facts.

- **What you see:** `OMP did not save a new session for the lane, so no lane was started. OMP stopped with exit code 1. Left behind: the lane folder <lanes folder>\docs-fix. Pi on the Side did not remove it. To start again, use another lane name. Next: run omp in a terminal to see what OMP says, then start again.` The second sentence can also be `OMP did not finish within 2 minutes.` or `OMP did not finish normally.`, and is left out when OMP ended normally but no session could be matched. The list after `Left behind:` also names an OMP session when OMP saved one; Pi on the Side did not connect it to a lane and OMP keeps it.
- **Why:** the short call that creates the session failed (no network, a provider error, a quota or sign-in problem), or OMP saved no matching session, or more than one. Pi on the Side only uses a session it can prove is its own: the call must have ended with exit code 0, and the session must have the id Pi on the Side asked for, or be the one new session in the new folder. It never shows OMP's own text, because that text can contain keys or login lines.
- **What to do:** run `omp` in a terminal to see what OMP says, fix it, and run the same command again. The lane's folder stays, so use another lane name.

### Lane <name> was set up and its window was started, but OMP was not confirmed ready

- **What you see:** `Lane docs-fix was set up and its window was started. Pi on the Side could not confirm within a minute that OMP is ready, so the task was not sent. Run pots lane list to see if the lane is running. Next: when the window shows OMP waiting, send it with: pots lane send docs-fix "<first message>"` and exit code 3. The real command is printed with the full first message.
- **Why:** OMP was slow to start in the new window, or it is waiting for something (a sign-in, a question), or it did not start there. Pi on the Side only sees that OMP did not report ready, so it cannot tell which.
- **What to do:** run `pots lane list` to see if the lane is running. When OMP waits for input in the window, run the printed `pots lane send` command. The lane is complete and on your lane list.

### Lane <name> was set up, but its window could not be opened

- **What you see:** `Lane docs-fix was set up, but its window could not be opened, so it is not running and the task was not sent. Next: open a PowerShell window yourself and run pots lane restore docs-fix there, then send the task with: pots lane send docs-fix "<first message>"` and exit code 3. For a lane that was to start on your API credit, two sentences about the saved key are added.
- **Why:** Windows did not start the new window, or, for a lane on your API credit, the window could not read your saved key.
- **What to do:** open a PowerShell window yourself, run the printed `pots lane restore` command (it uses your normal login, never the credit), then send the task with the printed command.

### The writer model could not be confirmed

- **What you see:** `Lane docs-fix was set up and its window opened, but OMP did not confirm the writer model <model>, so the task was not sent. Next: when the window shows OMP waiting, send it with: pots lane send docs-fix "<first message>"`
- **Why:** before sending the task, Pi on the Side asks the lane to switch to the writer model and waits for OMP's own proof (up to 6 tries). OMP did not give it.
- **What to do:** check the window and the model name, then send the task with the printed command.

### The lane starter settings in <file> are not valid

- **What you see:** `The lane starter settings in <file> are not valid (<setting>: <why>), so no lane was started. Next: fix that line, or delete the file to get the defaults back.` (Or `could not be read` when the file is not JSON.)
- **Why:** a setting does not exist (a typo), is missing, has the wrong type, or is out of range.
- **What to do:** fix the line named, or delete `settings.json` to get the defaults back.

### The lane rules in <file> could not be read

- **What you see:** `The lane rules in <file> could not be read (they must be a text file of at most 64 KB), so no lane was started. Next: fix that file, or delete it to get the default rules back.`
- **Why:** the rules file is not UTF-8 text, is larger than 64 KB, or is a link.
- **What to do:** fix or delete the file.

### Pi on the Side does not create lanes in or copy from a folder named ROMS

- **What you see:** `Pi on the Side does not create lanes in or copy from a folder named ROMS, so no lane was started.`
- **Why:** the lanes folder, the source folder or the task file is in, or under, a folder named `ROMS` (any capital letters, after links are followed). The task file's path is checked before the file is opened. This is a fixed rule.
- **What to do:** use a lanes folder, source and task file somewhere else.

### The source folder holds a folder named ROMS

- **What you see:** `The folder <source folder> holds a folder named ROMS, and Pi on the Side never copies one, so no lane was started. Next: pick a --source that has no folder named ROMS in it.` It ends with `Nothing was left behind.`, or, when some files were already copied, with `Left behind:` and the staging folder.
- **Why:** a folder named `ROMS` (any capital letters) is somewhere inside the `--source` folder (a plain file with that name is copied, and a link is never followed). `--dry-run` does not copy, so only the real start finds it. Pi on the Side stops at it before going in. A partial copy stays in its private staging folder.
- **What to do:** point `--source` at a folder that does not contain one.

### The lanes folder is inside the install folder, is not a full path, or does not exist

- **What you see:** `The lanes folder <folder> is inside the Pi on the Side install folder, so no lane was started...`, or `... is not a full folder path ...`, or `The lanes folder <folder> and the folder around it do not exist ...`.
- **Why:** the lanes folder must be a full path outside the install folder, and it, or the folder around it, must exist.
- **What to do:** pick a full folder path outside the install folder, and make the folder around it first.

### The source folder is not a folder, or is the lanes folder

- **What you see:** `The source folder <folder> is not a folder ...` or `... is the lanes folder or inside the new lane folder ...`
- **Why:** `--source` must be a real folder, and it may not be the lanes folder or inside the new lane's folder.
- **What to do:** fix `--source`.

### The folder <source> is too big to copy for a lane

- **What you see:** `The folder <source folder> is too big to copy for a lane (more than 50,000 files or 20 GB). No lane was started. Left behind: the private staging folder <folder> (Pi on the Side made it for the copy; it is safe for you to look at and delete yourself). Pi on the Side did not remove it. To start again, use another lane name.`
- **Why:** a lane's starting copy is limited to 50,000 files and folders, or 20 GB.
- **What to do:** copy a smaller folder, or start without `--source` and let the task say where the project is.

### This was run from inside an OMP lane

- **What you see:** `This was run from inside an OMP lane, and a lane may not send tasks or commands to any lane, so nothing was changed. Next: send it from your assistant or from a normal PowerShell window.`
- **Why:** a lane may not start or send work to other lanes.
- **What to do:** run the command from a normal PowerShell window.

### The advisor is not the model I chose

- **What you see:** `pots lane state` says `advisor <model> (you chose <other model>; OMP used another model)`.
- **Why:** OMP used a different advisor model than the one Pi on the Side asked for. If the line says `its usage limit was reached`, the model you chose hit its provider's usage limit and OMP used the model in its own fallback list; there is nothing to fix, so the line does not point at `pots doctor --fix-advisor`. For any other reason Pi on the Side does not guess why. OMP can have a named advisor list in its own `WATCHDOG.yml` file that wins over the advisor setting (read from how OMP 19.4.9 behaves, not guaranteed for every OMP version).
- **What to do:** If the line says `its usage limit was reached`, wait for the limit to reset or start a new lane with another advisor (`--advisor <model>`). For any other reason, run `pots doctor --fix-advisor` to see whether OMP's advisor list pins a model, and `pots doctor --fix-advisor --yes` to remove that line. The steps are in [The advisor is not the model I chose](lane-advisor.md#the-advisor-is-not-the-model-i-chose).

### The lane never writes LANE-FINISHED

- **What you see:** the lane stops and is idle, but `pots lane state` shows no `all notes answered` or note count, and no follow-up is sent.
- **Why:** the lane stopped on an error, asked a question, or did not follow the finishing rule. Pi on the Side cannot know whether it meant to stop.
- **What to do:** read the report and the lane window. Check that `<install folder>\lane-starter\rules.md` still makes sense (the finishing block is always added below it). Then send the lane a message yourself with `pots lane send <name> "<message>"`, for example asking it to continue or to end with `LANE-FINISHED`.

### Notes are not answered after two follow-ups

- **What you see:** `pots lane state` says `1 note(s) not answered yet - follow-ups used 2 of 2`, and the watcher log has `ADVISOR act=limit`.
- **Why:** the follow-ups for this task are used up (the lane answered, and the advisor added new notes each time).
- **What to do:** read the notes in the lane window. If they matter, send your own task with `pots lane send <name> "<task>"`. A new task starts the count again. You can raise `advisorFollowUps` (up to 5) in the settings for later lanes.

## Which account pays for a lane

Every lane is its own OMP session, so which login or key pays for a lane is OMP's setting, not Pi on the Side's. Pi on the Side never switches accounts and never changes a login. The one exception is the optional, Windows-only [credit-first feature](#use-your-api-credit-first-windows), which you turn on yourself: it saves a key only in the Windows credential store, and only when you run `pots credit setup`. If you have more than one source of usage (for example a subscription login and an API key with credit), you can choose per lane. Then several lanes can work at once without all of them using one source.

What OMP itself says (`omp --help`):

- `ANTHROPIC_API_KEY` is the variable OMP reads for an Anthropic key.
- `ANTHROPIC_OAUTH_TOKEN` takes precedence over the API key.
- `--profile <name>` (or `OMP_PROFILE`) uses an isolated profile for auth, sessions, settings and caches.

The help does not say whether a saved login or an API key wins when both are in the same profile, so this page does not say either.

What Pi on the Side does with your environment:

- `pots lane new` and `pots lane restore` give the lane the environment of the terminal where you ran them. In both cases only Pi on the Side's own controller secret is left out. The one exception is credit-first (see [Use your API credit first](#use-your-api-credit-first-windows)): a lane that falls back to your normal login, and a restore of a lane that was started on the credit, are also started without `ANTHROPIC_API_KEY` and `OMP_PROFILE`, even if your terminal had them, and so is the short call that creates a credit-first lane's session. With credit-first off, or with `--no-credit-first`, they are kept. So set the key in that terminal first, then start the lane:

```powershell
$env:ANTHROPIC_API_KEY = '<your key>'
pots lane new <name> --task <file>
```

- The variable stays set in that terminal until you close it or remove it, so every lane you start from it gets it. To use another source for the next lane, change the variable, or start that lane from another terminal.
- `pots lane new` asks OMP where its folder is (`omp config path`) and looks for the lane's new session there, so a lane started while `OMP_PROFILE` is set looks in that profile's own folder. Only OMP's answer is believed; if OMP cannot say, the usual folder (or the one in `PI_CODING_AGENT_DIR`) is used. This has been tested with a stand-in OMP, not yet with a real profile.

## What it does not do

- The lanes folder given with `--folder` is remembered only when the settings file has no folder yet and has not changed since it was read; if it changed, nothing is written and the output says `was not saved as your lanes folder`. A save made in the last instant before the file is replaced can still be overwritten.

- A start that fails while it copies `--source` deletes nothing: it leaves its private staging folder and names it (only an empty folder this run had just made is removed, with a plain remove). Once the lane's folder is in place, Pi on the Side never deletes anything in it: not after a failed start, not with `pots lane close`, not when you uninstall.
- It never edits your OMP settings; the per-lane advisor choice lives in the lane's own private files in the install folder. Only commands you run yourself change files in OMP's folder: `pots doctor --fix-advisor --yes`, and `pots uninstall` when you choose to put that line back or to remove the `api` profile that credit setup made. (`pots lane new` makes OMP write its own session there, as any OMP run does.)
- It never reads OMP's credentials. It reads OMP's list of models and its model roles, the advisor list `WATCHDOG.yml` when the advisor is on (to say when it pins another model), the header line of saved sessions (to find the one it made), the end of each lane's own saved session (to see the finish line, new messages, advisor notes and whether the lane is stuck), and from OMP's advisor record only the role, the provider, the model and the time, plus whether an answer failed and its error text (to recognize a usage limit). The one other secret it handles is the API key you save for credit-first, which only Windows PowerShell reads from the Windows credential store (see [Use your API credit first](#use-your-api-credit-first-windows)). `pots doctor` also reads OMP's advisor list file `WATCHDOG.yml`, and nothing else in OMP's folder.
- It does not pick models for you by price or quota; you choose, or OMP's own defaults are used.
- It does not add an assistant tool: starting a lane opens a window and spends money, so it stays a command that you, or your assistant's terminal, type.

See also: [Which advisor model ran, and why](lane-advisor.md) | [Start here](release-quickstart.md) | [Lane watcher](lane-watch.md) | [Sending tasks to lanes](controllers.md) | [Advanced operations](operations.md) | [README](../README.md)
