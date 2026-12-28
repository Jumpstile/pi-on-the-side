# Pi on the Side! - Start here

Pi on the Side! lets your AI assistant (Claude or ChatGPT) send work to your Oh My Pi (OMP) sessions on this PC. One install connects your saved OMP sessions, at most 64 (newest first). Sessions saved in temporary or package-cache folders, lanes you took off the list and sessions it cannot read are left out. The result counts the temporary-folder ones and those over the limit of 64.

**What it is for:** an AI assistant on your PC (Claude or ChatGPT, Claude Code or Codex) plans and checks. OMP does the coding. Pi on the Side carries the messages between them. Without it, you copy each task into an OMP window, watch the windows, and carry results back. With it, the assistant sends each task to the right project's OMP session, is told when it finishes, and reads the result. You approve every task, and you check the real result yourself. It does not write code, needs OMP and an assistant you already use, and works on Windows only. For the reasons to use it and a worked example, see the [README](../README.md#why-use-pi-on-the-side).

## Install

Open PowerShell and paste this one line:

```powershell
& { $tag = gh api --hostname github.com 'repos/Jumpstile/pi-on-the-side/releases?per_page=100' --jq 'map(select(.draft == false))[0].tag_name // empty'; if ($LASTEXITCODE -eq 0 -and $tag) { $setup = gh release download $tag -R github.com/Jumpstile/pi-on-the-side -p install.ps1 -O - | Out-String; if ($LASTEXITCODE -eq 0 -and $setup) { Invoke-Expression $setup } } }
```

It downloads the newest release, checks its checksum, installs it and sets up everything the product needs: your assistants (Claude Code, Claude Desktop and Codex, whichever are on this PC), a small scheduled task that starts Claude Code or Codex when a lane finishes, and the `pots` command. It prints one sentence that says what happened and what to do next; when wake-ups are on it also runs a self-test and adds PASS or FAIL for them. You need Node.js 22 or newer, OMP and the GitHub CLI (`gh`) logged in (`gh auth login`); the line installs none of them, and says which one is missing. Setup may also download its own separate copy of Node from nodejs.org into the install folder, so a later Node update on this PC cannot close your connection. For automatic wake-ups, Claude Code or Codex should be installed too. There is nothing to pick, and normally nothing to answer: only when an earlier uninstall kept your settings does it ask once whether to use them. A run nobody can answer stops instead and tells you to choose: `pots install --use-saved-settings` or `--skip-saved-settings`, or for the one-line install first type `$env:POTS_SAVED_SETTINGS='use'` (or `'skip'`).

**How the assistant reaches OMP.** If your assistant runs on this PC (Claude Desktop, Claude Code, Codex or the ChatGPT desktop app), the install adds Pi on the Side's own connection (eleven bridge tools), and that is how tasks reach OMP, so you need no other remote tool. It works only while that app is running on this PC. If your assistant is not on this PC, it needs some other way to run commands here; [Remote Desktop Commander](desktop.md#remote-desktop-commander) is one optional, advanced tool for that and is not part of this package, so you do not need Remote Desktop Commander. You do need Node.js 22 or newer, OMP, the GitHub CLI (`gh`) logged in, and an assistant app on this PC: Claude Desktop, Claude Code, Codex or the ChatGPT desktop app. ChatGPT on the web cannot use Pi on the Side.

## Commands

After the install, `pots` is a real command, like `omp`:

- `pots install` - install again or repair. Only the first install connects your saved OMP sessions; later runs keep your lane list as it is.
- `pots upgrade` - get the newest version, then finish its setup for you (connections, the wake-up watchdog and, when wake-ups are on, the self-test). An open lane keeps its OMP extension and launcher until it is next started; only its lane watcher moves to the new version. If the new version cannot start, the upgrade keeps the old one. If finishing setup fails after the switch, the new version stays active and `pots upgrade` tells you to run `pots install` again.
- `pots doctor` - checks in plain words that an assistant is woken when a lane finishes, and times a test. It also says when OMP's advisor list stops your advisor choice from working (`pots doctor --fix-advisor` shows the fix). Anything that is not working is named, with the next step.
- `pots status` - the version, where it is installed, how many sessions are connected, which assistants are set up and whether wake-ups work (`pots status --details` says more).
- `pots lane new <name> --task <file>` - starts a new lane on a task, in its own folder, with your models and lane rules. See [Starting a lane](lane-starter.md).
- `pots lane list` - shows what every lane is doing, such as running, stopped less than 2 hours ago or finished, and the lanes you can bring back.
- `pots lane close <name>` - takes a lane that is not running off the list. `pots lane close --finished` takes every finished lane off at once (one lane always stays).
- `pots lane restore <name>` - continues a lane that a restart or crash stopped, or puts a closed lane back and continues it.
- `pots lane auto-close on [minutes]` - optional, off unless you turn it on: closes a finished lane after 60 minutes with nothing left to do (you can set 15 or more); `off` turns it off. See [Operations](operations.md#closing-finished-lanes-by-itself).
- `pots credit setup` - optional, Windows only: guided setup so new lanes can use your API credit first, and your normal login when the credit is empty (also `pots credit status`, `pots credit on` and `pots credit off`). See [credit-first](credit-first.md).
- `pots instructions` - prints the text to paste into ChatGPT, and says which file holds it.
- `pots --version` - the version.
- `pots uninstall` - removes Pi on the Side and the `pots` command. Your projects and OMP sessions are not touched.

Type `pots` alone to see every command, including `pots lane send`, `pots lane state`, `pots lane retry` and `pots lane command`.

## Use it

1. Open your project with its `Start-OMP.ps1` (in the install folder under `launchers`) and type `START` when it asks. Starting OMP this way is what lets your assistant send work to that project. Do not open the same saved session in another OMP terminal.
2. Ask your assistant for the status of the project, approve one small task, then check the result in OMP. A receipt is an observation, not proof that the task worked. A finished status (`completed`) only means the lane's planned steps ended. It never says whether the work is right, so read the lane's report and look at its changes before you use them.
3. In OMP, `/bridge disable` pauses new work from your assistant and `/bridge enable` resumes it.

## What you may still do once

- **ChatGPT custom instructions** are an account setting that no program can change. Run `pots instructions | clip` to copy them, then paste them once in ChatGPT under Settings > Personalization > Custom instructions.
- **Claude Desktop** loads new connections only when it starts. The install already added the connection; close Claude Desktop completely and open it again once.

## Details

- Windows has the tested path. The installer changes only files it made itself and, in your assistant apps' settings files, only its own entry.
- The one program path never changes between versions: `<install folder>\runtime\current\bridge.mjs`. The `pots` command is a small `pots.cmd` in the WindowsApps folder that runs it.
- More help: [troubleshooting](windows-setup.md#troubleshooting). To start a lane on a task: [Starting a lane](lane-starter.md).
