# How to verify a change

Run from the repository root. Report each step as passed, failed or not tested, and keep its output as the evidence.

1. `npm run check`: syntax check of the Node runtime files. It does not cover `extension/bridge.ts`; the adapter tests do.
2. Run every file in `test/`, one file per process: `node --test test/<file>`. First remove the `OMP_*`, `POTS_*` and `ANTHROPIC_*` environment variables and `NODE_OPTIONS` (an OMP lane puts a preload from the real `.omp` folder in it), so a lane you run this from is not reached, and point `USERPROFILE` and `HOME` at a new folder, and `LOCALAPPDATA` and `APPDATA` at `AppData\Local` and `AppData\Roaming` inside it. No test may write into the real profile: after the run that folder must hold no `.omp`, `.claude` or `.codex` folder (Windows PowerShell's own cache files are expected). Record files, tests, passed, failed and skipped. A full run takes from half an hour to over an hour; delete that folder afterwards.
3. For a new version number: it is stated in `package.json`, `manifest.json`, `src/mcp.mjs` (`SERVER_INFO`) and `extension/bridge.ts` (`bridgeVersion`); the tests fail if these disagree. Also change the CHANGELOG heading and the pages that name the release to test (`docs/collaborator-check.md`, `docs/tester-checklist.md`).
4. Put the full-run numbers you measured, with the date and Node version, in [verification.md](verification.md).

The tests use disposable folders and stand-ins for scheduled tasks, GitHub and the assistants. They do not prove a real install, upgrade, rollback or uninstall, or a live OMP. [verification.md](verification.md) lists what was tried on a real PC and what was not.
