# Verification record

What was checked for this version and what was not. Older run records were removed: they described files and programs that are no longer part of the product.

## Checked by the automated tests (disposable folders and fake scheduled tasks; no real install, registry, GitHub or network)

- A full run on Windows on 2026-12-25 (Node 26.15.1), on the final program code of this version, of every file in `test/` (62 files, one process per file): 1379 tests, 1379 passed, 0 failed, 0 skipped, in a throwaway profile folder. `npm run check` (syntax check of every Node runtime file; the TypeScript adapter `extension/bridge.ts` is not covered by it and is exercised by the adapter tests instead, which need a Node that strips types) passed. Node 22.0 and 22.1 themselves were not run. Two earlier runs that day each had one failure. One was Windows answering `UNKNOWN` to a path lookup on a test's own temporary folder, on a PC at full processor load; it did not happen again in 2 reruns of that file or in this run. The other was real (two wake-up watchdogs starting at once on a leftover lock could both give up, about 1 to 3 in 100 forced rounds); after the fix, 3000 forced rounds gave none.
- The install and upgrade path, the `pots` commands, uninstall (keeping or removing your settings, ownership checks, locks, scheduled task), the Claude Code, Claude Desktop and Codex registrations, the lane watcher, the wake-up watchdog (quota, dedupe, event list, lock takeover), the self-test, the MCP adapter and the update bundle.

## Checked once on a real Windows PC (throwaway scheduled tasks, removed afterwards)

- `schtasks /Create /XML` accepts the task XML the installer generates, and the task can be queried, started and deleted.
- `schtasks /End` and `/Delete` do not stop the node program the task started through `wscript`. That is why uninstall and a restart first write the pause marker and wait for the watchdog to exit by itself; they never rely on stopping the task.
- A detached command-line program started with a hidden window still receives its prompt on standard input.
- Task Scheduler's own list shows that a task that was never made is absent, and a 3 MiB `.claude.json` is read.
- Closing the window of a throwaway Node program (its own console window, closed with the window's own close message) runs the program's SIGHUP handler, so the install's stop handler is reached when its window is closed. Windows ends the program a few seconds later.
- `scripts/install.ps1` run as a file exits with code 1 when it did not install; pasted into a window (`iex`) it leaves the window open.

- Automatic recovery and a busy tool, on 2026-12-24 on a busy real PC: throwaway Node programs stood in for the lane and its tool, with the real Windows process list, the real watcher and the real close; only the watcher's clock was moved by hand. While the tool used CPU the lane was reported and not restarted for 45 watched minutes (four runs with the 30-second limit); it was restarted six to nine watched minutes after the tool went quiet, and the real close succeeded in the two runs that tried it. With the old 5-second limit 25 and 50 of 50 process lists timed out (two runs); with 30 seconds 1, 4, 0 and 0 of 50 did. A live OMP lane was not restarted with this build.

## Installs and uninstalls run for this version

- In a clean Windows Sandbox with OMP, one made-up saved session and no assistant, with an earlier build of this release, made before the last changes to what the program does (see below): a fresh install, `pots uninstall` with no answer (it said nothing was changed), uninstall keeping the settings, a reinstall with no answer (it also said nothing was changed), a reinstall with the saved settings, and uninstall removing the settings. After the last step the test found nothing new, compared with before the install, in the places it checked: files and folders in the local and roaming app data folders, the Desktop, `.claude` and `.codex` whose path contains a Pi on the Side, POTS, OMP Session Bridge, `.claude` or `.codex` name (temporary folders left out); the current user's Installed apps and start-up registry entries; scheduled tasks with a matching name; and running bridge programs. Other places were not checked. After uninstall keeping the settings, only the saved settings folder remained.
- On a PC with real sessions: an upgrade from 1.0.22 to an earlier build of this release. The Sandbox check above and this upgrade used earlier builds of this release, made before the last changes to what the program does: first the fix for launcher files left off the uninstall list, then the progress lines, message wording and full-lane-list changes, and then the four fixes below.
- Upgrades from 1.0.22 to an earlier build of this release on real PCs showed four faults: an install that failed because a busy PC did not answer `omp --version` in 2 seconds, a long silence while saved sessions were read, a lane list filled with old sessions, and an unclear message about Claude Code. They are fixed and covered by the automated tests; the fixed build has not been installed on a real PC.
- On a PC with real sessions, on 2026-12-24: an upgrade from 1.0.24 to an earlier build of this release failed and left 1.0.24 in use. Every lane on the list had its own state folder outside the install's `sessions` folder, and Setup refused each one. This is fixed, the program copy the failed run left is replaced by the next install, and both are covered by automated tests; the fixed build has not been installed on a real PC.
- On a PC with real sessions, not a sandbox, on 2026-12-23: the first uninstall of an earlier build of this release refused because of launcher files it did not list. That was fixed, and the retry uninstalled. The install folder, the `pots` command, the Installed apps entry and the recovery files were gone, no bridge entries were left in the Claude or Codex settings, and the saved settings were kept, as chosen. The run was not interactive, so uninstall could not ask about two things: a backup copy of OMP's `WATCHDOG.yml` that Pi on the Side had made stayed, and there was no offer to put the removed advisor line back. Both stay by design when nobody is asked (see [Operations](operations.md#uninstall)).
- On the same PC, the reinstall then worked: it connected Claude Code, Claude Desktop and Codex, used the saved settings, and `pots doctor` reported OK on every line. That build did not yet have the progress lines, the message wording changes or the full-lane-list fix. After it, all 64 lane places were in use and a new lane was refused. The full-lane-list fix is for this; it has passed its tests but has not been tried on a real install.

## Not checked

- That a wake-up started with a hidden window shows no window: a throwaway comparison of hidden and shown starts could not tell them apart, so the code only asks Windows to hide it.
- A full install undo when the window is closed (only the stop signal was observed).
- A real Claude Code or Codex being started by the watchdog, a real finished lane waking an assistant, and Claude Desktop reading its settings after an install.
- The last changes to the program (progress lines, message wording, the full-lane-list fix and the four fixes above) on a real install, and an upgrade with the final build.
- The progress lines in a real console window.
- A first install, with no saved settings, on a PC with real sessions.
- Uninstall from the Settings > Apps window.
- The uninstall and saved-settings questions asked on screen, including the Yes/No windows, and putting the advisor line back on a real PC.
- Rollback (`update rollback`) on a real install.
- The assistants' behavior in a chat: tool use, approvals and scheduling are theirs.
- That a real `omp.exe` is recognized when it prints a banner or a long warning next to its version: the tests check the rule on sample answers, but the disposable folders cannot make a real `omp.exe`.
