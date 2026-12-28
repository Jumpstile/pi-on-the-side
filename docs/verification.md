# Verification record

What was checked for this version and what was not. Older run records were removed: they described files and programs that are no longer part of the product.

## Checked by the automated tests (disposable folders and fake scheduled tasks; no real install, registry, GitHub or network)

- A full run on Windows on 2026-12-27 (Node 26.15.1), on the final program code of 1.0.27, of every file in `test/` (62 test files, one process per file): 1411 tests, 1411 passed, 0 failed, 0 skipped, in throwaway profile folders that held no `.omp`, `.claude` or `.codex` afterwards. `npm run check` passed. The run inherited the `PSModulePath` PowerShell 7 hands down, left in place.
- For 1.0.28, a full run on Windows finished on 2026-12-28 (Node 26.15.1) of every file in `test/` (62 test files, one process per file): 1432 tests, 1432 passed, 0 failed, 0 skipped. `npm run check` passed, and the throwaway profile held no `.omp`, `.claude` or `.codex` afterwards. This run also inherited PowerShell 7's `PSModulePath`. **It is not a run of the final code:** it was made before the last fix (a task that waits for a second background job) and the version change. For that fix only the two test files it concerns were run again: `native-lineage` 126 of 126 and `bridge-adapter` 189 of 189 passed.
- The install and upgrade path, the `pots` commands, uninstall (keeping or removing your settings, ownership checks, locks, scheduled task), the Claude Code, Claude Desktop and Codex registrations, the lane watcher, the wake-up watchdog (quota, dedupe, event list, lock takeover), the self-test, the MCP adapter and the update bundle.

## Checked once on a real Windows PC (throwaway scheduled tasks, removed afterward)

- The lock a real lane had left behind, whose process number Windows had since given to an unrelated program (a copy from the incident report, with its original write time): 1.0.27 took the lane for running, and 1.0.28 takes the lock for left over and the lane for not running (2026-12-27).
- `schtasks /Create /XML` accepts the task XML the installer generates, and the task can be queried, started and deleted.
- `schtasks /End` and `/Delete` do not stop the node program the task started through `wscript`. That is why uninstall and a restart first write the pause marker and wait for the watchdog to exit by itself; they never rely on stopping the task.
- A detached command-line program started with a hidden window still receives its prompt on standard input.
- Task Scheduler's own list shows that a task that was never made is absent, and a 3 MiB `.claude.json` is read.
- Closing the window of a throwaway Node program (its own console window, closed with the window's own close message) runs the program's SIGHUP handler, so the install's stop handler is reached when its window is closed. Windows ends the program a few seconds later.
- `scripts/install.ps1` run as a file exits with code 1 when it did not install; pasted into a window (`iex`) it leaves the window open.

- Automatic recovery and a busy tool, on 2026-12-24 on a busy real PC: throwaway Node programs stood in for the lane and its tool, with the real Windows process list, the real watcher and the real close; only the watcher's clock was moved by hand. While the tool used CPU the lane was reported and not restarted for 45 watched minutes (four runs with the 30-second limit); it was restarted six to nine watched minutes after the tool went quiet, and the real close succeeded in the two runs that tried it. With the old 5-second limit 25 and 50 of 50 process lists timed out (two runs); with 30 seconds 1, 4, 0 and 0 of 50 did. A live OMP lane was not restarted with this build. That run was made before a lane with an unfinished tool call was left alone altogether: this version does not restart such a lane after its tool goes quiet either.

## Installs and uninstalls run for earlier versions

Made on or before 2026-12-24, with builds of 1.0.25 or earlier, and not repeated for this version. In this section "this release" means the release those builds led to.

- In a clean Windows Sandbox with OMP, one made-up saved session and no assistant, with an earlier build of this release, made before the last changes to what the program does (see below): a fresh install, `pots uninstall` with no answer (it said nothing was changed), uninstall keeping the settings, a reinstall with no answer (it also said nothing was changed), a reinstall with the saved settings, and uninstall removing the settings. After the last step the test found nothing new, compared with before the install, in the places it checked: files and folders in the local and roaming app data folders, the Desktop, `.claude` and `.codex` whose path contains a Pi on the Side, POTS, OMP Session Bridge, `.claude` or `.codex` name (temporary folders left out); the current user's Installed apps and start-up registry entries; scheduled tasks with a matching name; and running bridge programs. Other places were not checked. After uninstall keeping the settings, only the saved settings folder remained.
- On a PC with real sessions: an upgrade from 1.0.22 to an earlier build of this release. The Sandbox check above and this upgrade used earlier builds of this release, made before the last changes to what the program does: first the fix for launcher files left off the uninstall list, then the progress lines, message wording and full-lane-list changes, and then the four fixes below.
- Upgrades from 1.0.22 to an earlier build of this release on real PCs showed four faults: an install that failed because a busy PC did not answer `omp --version` in 2 seconds, a long silence while saved sessions were read, a lane list filled with old sessions, and an unclear message about Claude Code. They are fixed and covered by the automated tests; the fixed build has not been installed on a real PC.
- On a PC with real sessions, on 2026-12-24: an upgrade from 1.0.24 to an earlier build of this release failed and left 1.0.24 in use. Every lane on the list had its own state folder outside the install's `sessions` folder, and Setup refused each one. This is fixed, the program copy the failed run left is replaced by the next install, and both are covered by automated tests; the fixed build has not been installed on a real PC.
- On a PC with real sessions, not a sandbox, on 2026-12-23: the first uninstall of an earlier build of this release refused because of launcher files it did not list. That was fixed, and the retry uninstalled. The install folder, the `pots` command, the Installed apps entry and the recovery files were gone, no bridge entries were left in the Claude or Codex settings, and the saved settings were kept, as chosen. The run was not interactive, so uninstall could not ask about two things: a backup copy of OMP's `WATCHDOG.yml` that Pi on the Side had made stayed, and there was no offer to put the removed advisor line back. Both stay by design when nobody is asked (see [Operations](operations.md#uninstall)).
- On the same PC, the reinstall then worked: it connected Claude Code, Claude Desktop and Codex, used the saved settings, and `pots doctor` reported OK on every line. That build did not yet have the progress lines, the message wording changes or the full-lane-list fix. After it, all 64 lane places were in use and a new lane was refused. The full-lane-list fix is for this; it has passed its tests but has not been tried on a real install.

## Run on 2026-12-25 with the 1.0.26 code, in a throwaway profile on a real PC

Real files, real OMP 19.8.14, real Windows process list and Installed-apps registry; no assistant program, no network and no model call. Older builds were copies of the installed 1.0.22 and 1.0.24 and of the 1.0.25 source.

- Upgrades 1.0.22 to 1.0.24 to 1.0.25 to 1.0.26, rollback to 1.0.25 and upgrade again, all while one OMP lane started on 1.0.22 stayed open. Separately, 1.0.24 straight to 1.0.26 with a lane open.
- An upgrade and a first install made to fail at a late step (the `pots` command could not be written): nothing new was left, apart from the running lane's own logs.
- A later install removed a never-used lane folder that nothing named.
- Uninstall was refused while a lane or an assistant connection ran. With `--keep-settings`, and with `--remove-settings` after the lane stopped, it removed the install and its Installed-apps entry; after removing everything no file was left in the throwaway profile or in the lane's own state folder.

## Run on 2026-12-25 and 2026-12-26: closing finished lanes, and upgrades with it on

Throwaway profiles on a real PC: real OMP 19.8.14 and the real Windows process list, with a stand-in model on the same PC. No account, assistant app or real window.

- With the 15-minute minimum lowered to 1 minute in a throwaway copy, on earlier builds of 1.0.26: a finished lane closed and was restored; lanes that were working, queued, failed, never used, without the finish line, with typed text, with a program left behind, a server, an OMP service, a busy or listening Python, or JavaScript stayed open; 50 tasks sent around closes were each saved exactly once.
- With a 60-minute wait, two lanes with only an idle Python helper closed. That build was made before the last changes to the Python check.
- Upgrades from 1.0.24 and from 1.0.25 with a lane open and auto-close on at 15 minutes: one lane was closed by the option and one by hand; after `pots lane auto-close off`, a restore and a rollback, the older version's uninstall left only the saved settings.

## Seen after the 1.0.26 release, on 2026-12-26

- Closing finished lanes, once, on one PC, with a real model and a real Windows window: with auto-close on at 15 minutes the lane was closed by itself and listed as closed, no lane program was left running, and `pots lane restore` brought it back.
- One live Anthropic API request with an empty credit, sent by a separate script and not by `pots`, got HTTP 400 `invalid_request_error` with the message "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." The request and error-reading part of the credit check was also run once, by hand, in Windows PowerShell 5.1 against a stand-in server on the same PC that answered HTTP 400 with this message, and the message matched the words Pi on the Side reads as an empty credit. No automated test repeats that run.

## Not checked

- The 1.0.28 fixes on a real install: `pots lane list`, `pots lane state` and `pots lane restore` of a lane an OMP really left behind, two commands taking over one left-over lock, and a real OMP waiting for a second background job in one task.
- This version with a real model or account.
- An install, upgrade, rollback or uninstall of this version on a real PC, and the new words for a lane waiting on an unfinished step on a real lane (automated tests only).
- Closing finished lanes with a real assistant app, and after a lane has worked for hours.
- The credit check of `pots` against a real empty account.
- A running lane taking up a later watcher (such as a 1.0.26 lane taking up this version's): covered by an automated test only.
- This version on an everyday install with real sessions.
- That a wake-up started with a hidden window shows no window: a throwaway comparison of hidden and shown starts could not tell them apart, so the code only asks Windows to hide it.
- A full install undo when the window is closed (only the stop signal was observed).
- A real Claude Code or Codex being started by the watchdog, a real finished lane waking an assistant, and Claude Desktop reading its settings after an install.
- The progress lines in a real console window.
- A first install, with no saved settings, on a PC with real sessions.
- Uninstall from the Settings > Apps window.
- The uninstall and saved-settings questions asked on screen, including the Yes/No windows, and putting the advisor line back on a real PC.
- The assistants' behavior in a chat: tool use, approvals and scheduling are theirs.
- That a real `omp.exe` is recognized when it prints a banner or a long warning next to its version: the tests check the rule on sample answers, but the disposable folders cannot make a real `omp.exe`.
