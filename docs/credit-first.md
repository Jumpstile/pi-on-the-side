# Using your API credit first (optional, Windows)

Some Claude plans include a monthly API credit. Credit-first gives new lanes your saved API key first, so that the credit is used, and your normal Claude login when Anthropic answers that the credit is empty. A key Anthropic accepts does not show your balance, and requests made with it can incur API charges. It is off until you turn it on, and Pi on the Side works the same without it.

This page covers the setup helper, `pots credit setup`. How a lane uses the credit is in [Use your API credit first](lane-starter.md#use-your-api-credit-first-windows). Both are Windows only. On any other system every `pots credit` command says it is not available and changes nothing.

## Before you start

- A saved Claude login in OMP. Run `omp`, type `/login`, and sign in. This is what a lane falls back to when the credit is empty.
- An API key from the Anthropic Console (open the API keys page and create one). You can see your credit on the Billing page (menu names can change).

## The commands

| Command | What it does |
| --- | --- |
| `pots credit setup` | The guided conversation below. Safe to run twice. |
| `pots credit status` | Shows the setting, whether a key is saved (never the key itself), the `api` profile and the last line of the credit log. Pi on the Side sends no request to Anthropic; it asks OMP whether the `api` profile holds a saved login. If OMP makes that profile's folder during the check, the folder is written down in `credit.json`, so `pots uninstall` can offer to remove it. |
| `pots credit on` | Turns the setting on, but only when a key is saved and the `api` profile has no saved login. |
| `pots credit off` | Turns the setting off. Your saved key is not touched. |

The setting lives in `<install folder>\lane-starter\credit.json`, next to `settings.json`. A missing file means off. You may delete it to go back to the default.

## What `pots credit setup` asks

It needs a normal PowerShell window where you can type. It asks one plain question at a time. Answer `y`, `n`, or press Enter for the default (the capital letter, or the value in parentheses).

1. **Do you have an Anthropic API credit?** Answer `n` (or press Enter) and it stops with nothing changed. If the setting was already on, it offers to turn it off instead.
2. **The key.** If a key is already saved it asks whether to keep it. Otherwise you paste the key; you will not see it as you type. It goes straight into the Windows credential store.
3. **One tiny test.** It sends one very small request with the saved key (a few words, billed to your API account) and tells you plainly what happened: Anthropic accepted the key (which does not show your credit balance), the credit is empty, the key was not accepted, Anthropic could not be reached, or Anthropic gave an unexpected answer.
4. **The `api` profile.** Lanes that use the credit run in an OMP profile named `api` that has no saved login. A saved login in that profile could be used instead of your key, and then the credit would never be used. Your normal profile is not touched. Setup checks that `api` holds no login and tells you how to fix it if it does.
5. **Turn it on?** The last question. The state is printed at the end.

If any step fails, the message says what went wrong and what to do next, and credit-first is not turned on (if it was already on, it stays on, and the message says so).

## The Windows credential store

Pi on the Side reads and saves the key with Windows PowerShell 5.1, the `powershell.exe` that comes with Windows. PowerShell 7 (`pwsh`) cannot open the Windows credential store at all, but it makes no difference which shell you type `pots` in. If the store cannot be opened, setup says so; it never reports that as "no key saved".

## Privacy

Your key is kept in the Windows credential store, under the name `OMP-Anthropic-API` and the user `api`. Pi on the Side never prints it and never writes it to a file, a log, a command line or your shell history. While you type it in `pots credit setup`, it does not pass through Pi on the Side's own program at all: Windows PowerShell asks for it, saves it and reads it back. When a lane starts on the credit, the key is set in that lane's window environment (together with the `api` profile), so the programs in that window, including OMP and anything the lane runs, can read it. That is why the lane's rules tell it never to print or save environment variables. Never paste a key into a chat, and never ask an assistant to run setup for you: type `pots credit setup` yourself in PowerShell.

## Uninstall

`pots uninstall` asks before it deletes your saved key. If OMP made the `api` profile's folder while `pots credit setup` ran there, uninstall also offers to delete that folder, unless it already holds sessions.

## Files

- `<install folder>\lane-starter\credit.json`: the setting (see above).
- `<install folder>\credit-log.txt`: one plain line for each lane start on credit-first and for each restore of such a lane, plus a line when the test in `pots credit setup` gets an unexpected answer. Pi on the Side only adds lines.

## Not part of this release

A watcher that catches an empty credit while a lane is already running is a separate, later step. Nothing here watches a running lane, and `pots credit status` does not mention one.
