# Advanced config-file commands

The [README](../README.md) setup folder is the supported routine path. These earlier commands remain for integrations that manage their own 3-key config and plan files. They do not derive identity from the session file, check the OMP host or record launch metadata.

```powershell
node bin/bridge.mjs init C:\PrivateBridge\state
```

`init` creates a new state root with `plans`, `receipts` and `control`; it never adopts an existing folder. Write the config yourself with the exact saved-session ID and canonical absolute paths (keys `cwd`, `root`, `sessionId`; `coordinatorWakeups` and `clients` are optional):

```json
{"sessionId":"00000000-0000-4000-8000-000000000001","cwd":"C:\\Projects\\example","root":"C:\\PrivateBridge\\state"}
```

Writing needs no credential: any normal PowerShell window or assistant may enqueue or abort, and a process
running inside an OMP lane is refused. Advanced enqueue
and abort take the same write lock as directory CLI and MCP;
status/launch-plan take none. See [controllers](controllers.md).

```powershell
node bin/bridge.mjs launch-plan local-config.json C:\PrivateSessions\example.jsonl
node bin/bridge.mjs enqueue local-config.json plan.private.json
node bin/bridge.mjs status local-config.json
node bin/bridge.mjs abort local-config.json <plan-id>
```

`launch-plan` validates the saved-session header against the config and prints a command specification with `started:false`; it never launches. A manual launch sets `OMP_BRIDGE_CONFIG` to the config path and resumes the same session with `--extension` pointing at `extension/bridge.ts`, after the offline ownership checks in [operations](operations.md). `enqueue` accepts a full plan file (schema in [protocol](protocol.md)), including up to 8 steps and explicit `continueAfterEnd:true` transitions. `abort` is the same future-step cancellation as `cancel`.

`queue`, `status` and `cancel`/`abort` accept either a config file or a setup folder. A setup folder additionally gets full revalidation of its generated metadata and the saved session header on every command.

A setup folder holds `config.json` (the 3 keys plus `coordinatorWakeups` and `clients`, usable as `OMP_BRIDGE_CONFIG`), `launch.json` (`version`, absolute `sessionFile` and `executable`), the three record directories and, while a supervisor runs or after a crash, its `supervisor-<sessionId>.lock`; if a controller record was made, also `controller-<sessionId>.json` or `.lock`. Any other entry (except a leftover temporary file from an interrupted write, which is ignored and later removed), a missing or changed record or a foreign root makes every command refuse with `not a complete bridge setup folder`; a saved session whose header no longer matches gives `transcript identity mismatch`. Files are left unchanged. `pots install` repairs or restarts an interrupted setup in its own install folder. A folder you set up by hand is not repaired; choose a new folder.
