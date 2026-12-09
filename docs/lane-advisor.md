# Lane state and the advisor model

This page explains one thing: how `pots lane state` shows which model your lane's advisor really used. It is for anyone who starts lanes and wants to know whether the advisor they set up is the one that is working.

## What it is

An OMP lane can have an advisor. The advisor is a second model that watches each turn and writes notes. OMP saves what the advisor says in a file next to the lane's session. Each advisor answer records the model that gave it.

`pots lane state` reads the newest of those answers. It adds the model to the end of the lane's line. It does not call any model, and it changes nothing.

Why this helps: the model in your settings and the model that answers can differ. A named advisor in OMP's `WATCHDOG.yml` file with its own `model:` line wins over the `advisor` role in `config.yml`. (This comes from reading how OMP 19.4.9 is built and from the saved advisor records on one PC. It is not yet confirmed by a test run, so check it on your own setup.) The line from `pots lane state` shows what really happened.

## First-time walkthrough

1. Start a lane the way you normally do, and let it finish at least one turn with the advisor on.
2. Open a normal PowerShell window (not inside a lane).
3. Run this, using your lane's name:

```
pots lane state my-lane
```

4. You see one line, for example:

```
my-lane: idle; model anthropic/claude-sonnet-5-5; last plan completed; last event 2026-12-09T10:05:00.000Z; advisor anthropic/claude-haiku-5-5
```

The last part, `advisor anthropic/claude-haiku-5-5`, is the advisor model that answered. Compare it with the model you chose for the advisor. If they differ, see "Troubleshooting".

You can name more than one lane. Each gets its own line:

```
pots lane state my-lane other-lane
```

A name that is not on your lane list gets this line instead:

```
nolane: not on the lane list
```

## Options and settings

`pots lane state <name> [<more names>]` has no flags. There is nothing to configure in Pi on the Side for this feature, and it has no setting with a default.

| Part of the line | Meaning | Example |
| --- | --- | --- |
| `idle`, `busy`, ... | The lane's state | `idle` |
| `model ...` | The lane's own model, or `unknown` | `model unknown` |
| `last plan ...` | Result of the last task, or `none` | `last plan completed` |
| `last event ...` | Time of the last change, or `none` | `last event none` |
| `advisor ...` | Advisor model that really answered | `advisor anthropic/claude-haiku-5-5` |

The assistant tool `bridge_lane_state` gives the same facts. When there is an advisor record it adds an `advisor` field with the same text.

Which advisor OMP runs is set in OMP, not here. In OMP, `advisor:` in `config.yml` turns the advisor on. The `advisor` entry under `modelRoles:` sets the default advisor model. A roster file `WATCHDOG.yml` (in your OMP agent folder, or in a project) can list named advisors. An entry there with its own `model:` line uses that model and ignores the role. An entry with no `model:` line uses the role. (Same note: read from OMP, not yet confirmed by a test run.)

## When something is off or missing

- **Advisor off, or it has not answered yet:** the `advisor ...` part is left out. The rest of the line is the same as before. This is normal for a new lane.
- **Advisor on a fallback model:** the line shows the model that answered, so a fallback shows up as the fallback model. It does not say that a fallback happened. If you did not expect that model, check the OMP files named above.
- **No network:** `pots lane state` works without a network. It only reads files on your PC. It never talks to a model.
- **Lane not idle:** the line still shows. The state part says what the lane is doing (for example `busy`). The advisor part shows the last answer saved so far.
- **Record cannot be read:** if the advisor file is damaged, locked, or too odd to read, the `advisor ...` part is left out. The lane's other facts still show.
- **Lane has no saved session:** there is no advisor part.

## Troubleshooting

- **The advisor model is not the one I set.** Open `WATCHDOG.yml` in your OMP agent folder. If an enabled entry has a `model:` line, that model is used. Remove the `model:` line or turn the entry off, then start a new lane. Do this in OMP; Pi on the Side never edits these files.
- **There is no advisor part at all.** Check that the advisor is on in OMP and that the lane finished a turn. Run `pots lane state` again after the next turn.
- **It says "not on the lane list".** Run `pots lane list` to see the exact lane names.
- **It says I am inside a lane.** `pots lane state` only reads, so it works anywhere. Commands that send work, such as `pots lane send`, must be run from a normal PowerShell window or from your assistant.

## Related pages

- [Lane watch](lane-watch.md): how Pi on the Side notices that a lane stopped.
- [Operations](operations.md): everyday lane status and queue commands.
- [Desktop adapter](desktop.md): the `bridge_lane_state` tool.
- [Coordinator wake-ups](coordinator-wakeups.md): how your assistant learns that a lane finished.
- [README](../README.md)
