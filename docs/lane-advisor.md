# Lane state and the advisor model

This page explains one thing: how `pots lane state` shows which models your lane's advisor really used, and whether its notes were answered. It is for anyone who starts lanes and wants to know whether the advisor they set up is the one that is working. To start a lane with an advisor, see [Starting a lane](lane-starter.md).

## What it is

An OMP lane can have an advisor. The advisor is a second model that watches each turn and writes notes into the lane's session. OMP saves what the advisor says in a file next to the lane's session. Each advisor answer records the model that gave it.

`pots lane state` reads those answers and adds every model that answered in the whole lane, from its first task on, to the end of the lane's line, each once, in the order first used. It looks at all the advisor's records of the session, so an advisor that answered first and another that answered later both show. For a lane started with `pots lane new` it also says whether the notes that came after the lane finished were answered. It does not call any model, and it changes nothing. From the advisor's answer it reads only the role, the provider, the model and the time, plus whether the answer failed and its error text, which it uses only to recognize a usage limit.

Why this helps: the model in your settings and the model that answers can differ. One real cause: the model you chose hit its provider's usage limit, so OMP used the model in its own fallback list. Another: a named advisor in OMP's `WATCHDOG.yml` file with its own `model:` line wins over the `advisor` role in `config.yml`. (This comes from reading how OMP 19.4.9 is built and from the saved advisor records on one PC. It is not yet confirmed by a test run, so check it on your own setup.) The line from `pots lane state` shows what really happened.

## First-time walkthrough

1. Start a lane, for example with `pots lane new` ([Starting a lane](lane-starter.md)), and let it finish at least one turn with the advisor on.
2. Open a normal PowerShell window (not inside a lane).
3. Run this, using your lane's name:

```
pots lane state my-lane
```

4. You see one line, for example (made-up model names):

```
my-lane: idle; model test/writer-a; last plan completed; last event 2026-12-09T10:05:00.000Z; advisor test/advisor-a, all notes answered
```

The last part is the advisor. Compare the model with the one you chose. If they differ, you see `OMP used another model` (see below).

You can name more than one lane. Each gets its own line:

```
pots lane state my-lane other-lane
```

A name that is not on your lane list gets this line instead:

```
nolane: not on the lane list
```

## Reading the advisor part

`pots lane state <name> [<more names>]` has no flags. There is nothing to configure in Pi on the Side for this feature, and it has no setting with a default (the follow-up setting `advisorFollowUps` is explained in [Starting a lane](lane-starter.md#the-settings)).

The parts of the line:

| Part of the line | Meaning | Example |
| --- | --- | --- |
| `idle`, `busy`, `not running`, ... | The lane's state; `not running` when no OMP bridge runs the lane | `idle` |
| `OMP is waiting on ...` | Only for an idle lane, or one whose turn has ended: OMP is waiting on a background command, helper or job that is still running, and since when | `OMP is waiting on a background command that is still running (started 8:04 pm)` |
| `model ...` | The lane's own model, or `unknown` | `model unknown` |
| `last plan ...` | Result of the last task, or `none` | `last plan completed` |
| `restored at ...` | The lane was restored, whether or not a task was running (`, working again` is added when OMP itself says it is working) | `restored at 7:58 pm` |
| `queued tasks were held ...` | Only after the bridge freed queued tasks by itself that an OMP turn it could not match had held, and when | `queued tasks were held after a turn the bridge could not match; it freed them itself at 7:09 am` |
| `last event ...` | Time of the last change, or `none` | `last event none` |
| `turn running ...` or `turn ended: ...` | Only for a busy lane: whether a turn is running or has ended, and what it waits on | `turn running, waiting on tool bash` |
| `advisor ...` | The advisor, in the words below | `advisor test/advisor-a` |

The advisor words, exactly:

| You see | It means |
| --- | --- |
| `advisor off` | The lane was started with the advisor off. |
| `advisor off was chosen, but OMP's advisor still answered (<model>)` | The lane was started with the advisor off, but OMP did not stay off: the session holds a note or a record from the advisor for your work. Pi on the Side only asks OMP to turn it off; it cannot make it. The short call that creates the session is not counted. |
| `advisor: no notes yet` | The lane was started with `pots lane new` and the advisor has not written anything yet. |
| `advisor <model>` | This model answered. You chose it, or chose nothing. |
| `advisor <model> and <model>` | More than one model answered in the lane, in the order first used. A later task or follow-up does not drop one that answered earlier. A model whose attempts only failed is not named. |
| `advisor <model> (you chose <other>; OMP used another model)` | A different model answered than the one you chose. Pi on the Side does not say why. The line ends with `Next: run pots doctor --fix-advisor to see why.` |
| `advisor <model> and <other> (you chose <other>; OMP also used another model)` | The model you chose answered, and so did another one. This can be normal, so there is no `Next:` advice. |
| `advisor <model> (you chose <other>; its usage limit was reached, so OMP used another model)` | The model you chose answered with a usage-limit error in OMP's advisor record, and OMP used another model. Nothing in OMP's settings needs fixing. The line ends with `Next: wait for the limit to reset, or start a new lane with another advisor (pots lane new --advisor <model>).` |
| `(the list may be incomplete)` | A record of the advisor is longer than 16 MB and could not be read in full, or one record could not be read. More models may have answered than are named. With `advisor off was chosen`, the same words stand inside its brackets. |
| `advisor "<name>"` | Only the advisor's display name is known, taken from its note, because no model could be read from the advisor's own records. |
| `, waiting for its notes` | The lane finished less than 3 minutes ago and no note came after it yet. |
| `, no note after the finish` | The lane finished more than 3 minutes ago and the advisor has written no note. |
| `, 1 note(s) not answered yet` | The lane finished and the advisor added notes after it. ` - follow-ups used 1 of 2` is added once a follow-up was sent. |
| `, all notes answered` | The lane finished and no note is waiting. |

The "finished" words need a lane started with `pots lane new`, because only those lanes are told to end with the line `LANE-FINISHED` and are sent follow-ups for unanswered notes. How that works is in [The advisor, and how the lane finishes](lane-starter.md#the-advisor-and-how-the-lane-finishes). A lane started another way shows only the model part, and only when OMP has an advisor record for it.

The assistant tool `bridge_lane_state` gives the same facts. When there is something to say it adds an `advisor` field with the same words.

Which advisor OMP runs is set in OMP, not here. In OMP, `advisor:` in `config.yml` turns the advisor on. The `advisor` entry under `modelRoles:` sets the default advisor model. A roster file `WATCHDOG.yml` (in your OMP agent folder, or in a project) can list named advisors. An entry there with its own `model:` line uses that model and ignores the role. An entry with no `model:` line uses the role. (Same note: read from OMP, not yet confirmed by a test run.) For one lane, `pots lane new` gives OMP a small settings file with `--config`; if OMP picks the advisor from a roster entry first, that file cannot change it, and the line above says so.

`pots doctor` checks OMP's own advisor list and says when an entry there pins a model, and `pots doctor --fix-advisor` can remove that one line for you (see below).

## What else the advisor record holds

The file OMP writes for the advisor (`__advisor.<name>.jsonl`, next to the lane's session) keeps more than the model. For each answer it also records how many tokens the answer used (input, output and cache read) and OMP's own price estimate in dollars. The notes the advisor sends to the lane are recorded as calls to a tool named `advise`, each with a severity: `blocker`, `concern` or `nit`.

`pots lane state` reads none of this: no tokens, no price and no notes from that file. From the advisor's answers it reads only the role, the provider, the model and the time, plus whether an answer failed and its error text (to recognize a usage limit). If you read these files yourself, for example to compare advisor models over many lanes, two things matter:

- The price is OMP's list price, not an invoice. On a flat plan it shows how much was used, not what you paid.
- The `<name>` in the file name is a label from OMP's advisor roster, not the model. A file called `__advisor.haiku-advisor.jsonl` can hold answers from another model. The model is written in each answer, so read it from there.

(This comes from saved advisor records on one PC with OMP 19.8.6. Another OMP version can use other field names.)

## Letting your advisor choice apply: pots doctor --fix-advisor

OMP can keep a list of named advisors in a file called `WATCHDOG.yml` in its agent folder. An advisor in that list that is turned on and has its own `model:` line always uses that model. OMP's advisor setting is then not used, and neither is the advisor you choose with `pots lane new --advisor`. (Read from how OMP 19.4.9 works; not yet confirmed by a test run.)

`pots doctor` shows a line about this when the file is there.

To fix it:

    pots doctor --fix-advisor

This only looks and writes nothing. `pots doctor --fix-advisor --dry-run` means exactly the same, and either one may be run inside a lane. It prints the file, the advisor's name, and the one line it would remove, for example (made-up names):

    OMP's advisor list pins the advisor "Main advisor" to test/advisor-a.
    ...
    This line would be removed (line 13):
        model: test/advisor-a

To make the change:

    pots doctor --fix-advisor --yes

What it does, and nothing more:

- It saves a copy of the file next to it, named `WATCHDOG.yml.pots-backup-<date and time>`. Pi on the Side never deletes that copy on its own. When `pots uninstall` or Settings > Apps asks its extra questions, it asks whether to delete the copy and offers to put the removed line back. When it does not ask (nobody can be asked, or a flag already answered the keep-or-remove question), the copy and your advisor list stay as they are unless you add `--remove-changed-files` (delete the copy) or `--restore-advisor-line` (put the line back).
- It removes the whole `model:` line, including a comment written on that same line. The advisor keeps its name, its notes record and every other setting. Line endings and every other comment stay as they are.
- It reads the file again just before it replaces it. If anyone changed the file since it was first read, it changes nothing and leaves both your version and the saved copy alone; run the command again. A very small gap remains between that last look and the replacement, so this is not a promise that saving the file at that exact moment is safe: do not edit `WATCHDOG.yml` while the command runs.
- It reads the file back to check the change.

The change applies when a lane or an OMP session starts or is restored. To undo it, copy the saved file back over `WATCHDOG.yml`.

It changes nothing, and says why, when the file is larger than 64 KB, is a link, is in a folder that is a link or is inside one (a symbolic link or a junction), is read-only, uses a layout it does not read, when two turned-on advisors each name a model, or when both `WATCHDOG.yml` and `WATCHDOG.yaml` are there. It also changes nothing when OMP does not answer `omp config path` with one full path (a drive letter or a network share) to an existing folder, or to a file named exactly `config.yml` or `config.yaml`: it does not try another folder then. When OMP cannot be found at all, the preview and `pots doctor` use the folder named by `PI_CODING_AGENT_DIR` or the home folder and say that this is only a guess in every result (also when no list is found or there is nothing to change), and `--yes` refuses first. It opens only that one file. It never opens OMP's `config.yml` or any login file: it asks OMP for its advisor setting with `omp config get modelRoles --json`.

It does not look at an advisor list inside a project (`WATCHDOG.yml` or `.omp\WATCHDOG.yml` in the project folder or a folder above it). If a project has one, OMP uses it first for an advisor with the same name; edit that file yourself.

The preview (with or without `--dry-run`) is allowed inside a lane, because it writes nothing. The change (`--yes`) cannot be made from inside a lane, and no assistant tool can run either one.

## When something is off or missing

- **Advisor off:** the line says `advisor off` for a lane started with `--no-advisor`, unless the session shows that OMP's advisor answered anyway; then it says so (see the table above). For any other lane, the `advisor ...` part is left out when there is no advisor record.
- **Advisor on another model:** the line shows the models that answered and says `OMP used another model` (or `OMP also used another model`, when yours answered too) when one differs from the one you chose. A fallback shows up as the fallback model. When OMP's advisor record shows that the model you chose failed with a usage limit, the line says so (`its usage limit was reached`). For any other reason it does not say why. See "The advisor is not the model I chose" below.
- **Advisor changed while the lane runs:** the lane's watch log gets one `ADVISOR act=changed from=... to=...` line (with `why=usage_limit` when the advisor record shows the old model ended with its usage limit; it follows only the newest record), written when the lane's watcher first sees the new model answer (it looks every 30 seconds). It works for every lane that runs under Pi on the Side's own `start` or `pots lane restore`, also when no advisor was chosen, so `pots lane state` alone cannot say why the advisor changed. See [Lane watch](lane-watch.md).
- **No network:** `pots lane state` works without a network. It only reads files on your PC. It never talks to a model.
- **Lane not idle:** the line still shows. The state part says what the lane is doing (for example `busy`). The advisor part shows the answers saved so far, and no follow-up is sent while the lane is working.
- **Record cannot be read:** if an advisor file is damaged, locked, or too odd to read, the line names the models from the other files and says the list may be incomplete. With no model at all, it falls back to the advisor's name from its note, or is left out. The lane's other facts still show.
- **Lane has no saved session:** there is no advisor part.
- **OMP's list of models cannot be read:** this concerns starting a lane, not this command; see [Starting a lane](lane-starter.md#pi-on-the-side-could-not-read-omps-model-list).
- **The task was not sent:** this also concerns starting a lane; see [Starting a lane](lane-starter.md#troubleshooting).

## Troubleshooting

### The advisor is not the model I chose

- **What you see:** `advisor <model> (you chose <other model>; OMP used another model)`, or, for a lane started another way, a model that is not the one in your OMP settings. If the line says `its usage limit was reached` after `you chose <other model>`, see "Usage limit" at the end of this section.
- **Why:** OMP used a different advisor than the one asked for. One possible reason is OMP's own named advisor list, `WATCHDOG.yml`: an enabled entry there with its own `model:` line is used before the `advisor` setting. Another is the chosen model's provider usage limit: OMP then uses the model in its own fallback list. Pi on the Side says so only when OMP's advisor record shows the usage-limit error. The `WATCHDOG.yml` part is read from how OMP 19.4.9 behaves, it has not been confirmed by a live run, and it is not guaranteed for every OMP version.
- **What to do:**
  1. Run `pots doctor --fix-advisor`. It changes nothing. It says whether OMP's advisor list pins a model, and shows the one line it would remove.
  2. If that is what you want, run `pots doctor --fix-advisor --yes`. It saves a copy of the file next to it first, removes only that line, and says where the copy is.
  3. Start a new lane (or restore one) to see the change. A lane that is already running keeps its advisor.
  4. If it says `Nothing was changed`, it names the reason. Open the file it names yourself: removing the `model:` line of the turned-on entry, or turning the entry off with `enabled: false`, lets the advisor setting apply. Do this in OMP's folder, not in your project.
  5. **Usage limit:** if the line says `its usage limit was reached`, there is nothing to fix with `pots doctor --fix-advisor`. The limit resets on its own, and a new lane then uses the advisor you chose. To carry on sooner, start a new lane with another advisor: `pots lane new <name> --task <file> --advisor <model>`.

### There is no advisor part at all

Check that the advisor is on in OMP and that the lane finished a turn. Run `pots lane state` again after the next turn.

### It says "not on the lane list"

Run `pots lane list` to see the exact lane names.

### It says I am inside a lane

`pots lane state` only reads, so it works anywhere. Commands that send work, such as `pots lane send`, must be run from a normal PowerShell window or from your assistant.

## Related pages

- [Starting a lane](lane-starter.md): `pots lane new`, the finish line `LANE-FINISHED` and the follow-up that asks the lane to answer advisor notes.
- [Lane watch](lane-watch.md): how Pi on the Side notices that a lane stopped, and the `ADVISOR` line.
- [Operations](operations.md): everyday lane status and queue commands.
- [Desktop adapter](desktop.md): the `bridge_lane_state` tool.
- [Coordinator wake-ups](coordinator-wakeups.md): how your assistant learns that a lane finished.
- [README](../README.md)
