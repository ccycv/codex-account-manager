# Codex Account Manager

Manage your ChatGPT accounts, watch local coding sessions and compare token usage in a desktop window on macOS, Windows or Linux. The interface, 3D assets, recorder and Python runtime ship together. Account Manager uses the Codex installation on your machine for sign-in and limit checks.

![Live sessions in the desktop app with simulated accounts and requests](docs/desktop-live.png)

## Open the app

- **macOS** — Move `Codex Account Manager.app` to `~/Applications` or `/Applications`. Open it from Finder or Spotlight. Local Mac builds use an ad hoc signature and are not notarized.
- **Windows** — Extract the complete ZIP into a private folder and open `Codex Account Manager.exe`. The portable build is unsigned.
- **Linux** — Extract the complete ZIP and run `./codex-account-manager` as your normal user. Preserve executable permissions and use a desktop with Chromium's sandbox support.

Install Codex with file-backed authentication for account operations. If it is outside the standard locations, set `CODEX_ACCOUNT_BINARY` to its absolute executable path. The default Codex home is `~/.codex`. Existing Account Manager profiles and local history are reused. The app starts the local recorder on demand. Reopen it after reboot to resume monitoring. If a version 1 recorder is still running, finish any sign-in or switch and stop that recorder or restart the computer before opening version 2.

The optional [Codex plugin](codex-account-manager/) opens the installed desktop application when it can find it. For portable installs set `CODEX_ACCOUNT_DESKTOP` to the full executable path. Normal dashboard use needs no browser tab. Connecting or reconnecting an account opens the official sign-in page in a private window or your regular browser. The app remembers your choice.

## Live sessions

Select a row or one of the colored lights to inspect a session. The matching color, focus panel and row marker follow that session as new requests arrive. Use the arrows to change focus and select the session name for its token and cost breakdown. The stage shows up to eight lights and always includes the focused active session. The count and table include every active session in the selected feed. The robot reacts to the pointer, and the dock pulses when the recorder sees new usage.

- **Active** means an open Codex or EasyCLI turn with a signal in the last two minutes. Quiet turns can still be working. A delayed or failed scan clears active status. Claude Code and OpenCode appear as **Recent** because their usage records alone cannot establish that a task is running.
- The last five minutes use 30 ten-second buckets. The feed updates roughly every five seconds as completed requests appear. Initial history imports in batches. **Active first**, **Total tokens**, the tool filter and animation preference survive a restart.
- The reader considers up to 100 recent Codex/EasyCLI session files and 100 Claude Code/OpenCode sessions updated in the last seven days. Codex totals cover the imported session, which can span models and accounts. The label identifies the latest available request or turn and can change within a session. Other tools show seven-day totals. Use **Usage** for totals across a complete time range.
- Expand the scene or press Escape to restore it. Pause keeps counters updating. The animation respects reduced motion, stops offscreen and uses a static Blender render if WebGL is unavailable. Use Cmd or Ctrl with 1–4 to navigate, and Cmd or Ctrl with F to find an account.

### Which account handled the request?

Select **Live sessions → Account matching** to enable **T3**, **CLI Proxy** or both. These settings start off and are saved independently of **Discover accounts**. With the live view open, the recorder looks up enabled sources once per snapshot. Select a session name in the focus panel or the arrow at the end of its row to inspect the match.

The app and CLI share these switches in your local manager folder. Run `node codex-account-manager/scripts/account-manager.cjs matching` to check them. Append `t3`, `proxy`, `both` or `off` to choose which sources are enabled.

| Evidence | What the label means |
| --- | --- |
| Observed login or turn start | The recorder observed the same local Codex login on either side of the response time or turn start. A gap at turn start can be resolved by a later observed response. |
| Last seen | An earlier request in this turn had an observed login within the last two minutes. The latest one is still unverified. |
| Likely | One saved Codex account has a weekly reset within one second of the latest request’s reported reset. Both timestamps must be in the same seven-day window. This is an estimate. Refresh the account limits to update the saved reset dates. |
| T3 | The rollout identifies T3 or its native thread ID and driver match the local T3 database. A thread creator and a dated T3 profile are separate clues because a provider can switch accounts. |
| CLI Proxy match | One successful OAuth request matched the provider, model, input, cache reads and writes, output, reasoning and total tokens within two seconds of completion. This is a correlation. If one proxy record could serve two visible sessions, both stay unresolved. |
| Unassigned, multiple matches or conflicting evidence | The login cannot be identified safely. A project, current login, email shared by several workspaces or a local Claude profile directory cannot establish a unique saved account. OpenCode records may lack identity information. |

**Show accounts used · 7 days** in session details groups indexed calls and tokens by account for local Codex sessions and supported proxy sessions. Direct Codex history uses exact event IDs and timestamps from the login ledger. The recorder can fill a gap at turn start when it observed the same login on either side of the response. Conflicting observations stay unmatched. Proxy history uses the tool's indexed requests. Both lookups use recent response metadata when available because a long tool call can delay the token counter. Unresolved calls stay in **Unmatched**. The seven-day breakdown can lag the latest response or cover less time than the full session. Neither a live label nor this breakdown writes usage or changes account-wide totals.

The T3 reader uses \`~/.t3/userdata/statev2.sqlite\` (or legacy \`state.sqlite\`) and authenticated profile metadata in \`~/.t3/caches\`. CLI Proxy matching uses the local EasyCLI \`com.cpa.gui/usage-records/usage.db\` database for Codex via EasyCLI and Claude Code. An absolute \`CODEX_ACCOUNT_PROXY_USAGE_DB\` path can point to another SQLite file with the same \`usage_events\` schema. Profile filenames alone cannot identify the account used for a request. The reader skips unavailable sources and never reads proxy login files or calls a proxy management API.

If an older recorder is still running after an upgrade, restart the recorder before using matching. Closing the desktop window leaves the recorder running. A device restart followed by opening Account Manager also starts the updated recorder.

[See a simulated session with requests served by two accounts](docs/session-accounts.png)

## Find and manage accounts

**Discover accounts** starts with both sources off. Enable **T3**, **CLI Proxy** or both. The scan runs locally when you enable a source, open the discovery page with that source enabled or select **Scan now**.

- T3 detection reads authenticated Codex and Claude profile metadata in `~/.t3/caches`. Disabled and signed-out profiles are skipped.
- CLI Proxy detection recognizes Codex and Claude account filenames in `~/.cli-proxy-api`, the CLIProxyAPI config directory, and the platform's EasyCLI `com.cpa.gui/oauth` directory. Add a custom directory with `CODEX_ACCOUNT_PROXY_DIR`. The scanner never opens the proxy's credential files.
- Repeated references are grouped by provider, normalized email and known workspace. Ambiguous workspace matches are flagged. A filename or cached identity can be stale. Use **View** for a saved account or **Connect** for a fresh sign-in. Claude profiles are read-only. Discovery neither imports logins nor adds a second source of token usage.

Use **Save current** to preserve the login Codex already uses. Under **Accounts & limits**, choose one account or **All accounts**. Inspecting an account leaves your current login in place. The account menu offers rename, refresh, reconnect and remove. Removing a saved profile preserves its local counters, recovery backups and the running app's login. Plan badges use the latest successful Codex limits check. A quota reset or reset-credit expiration does not establish a subscription end date. Redeem credits in Codex.

Finish active work before switching. On supported Mac installations **Switch & reopen** validates the destination, requests a graceful quit, captures the final outgoing login, backs it up and reopens Codex with the selected login. If reopening fails it rolls back. On Windows, Linux and Macs without a supported app bundle, close ChatGPT and Codex including CLI sessions, choose **Switch account**, then start Codex manually. The manager refuses to switch when it detects a running client or cannot check the process list. Do not run a separate account rotator alongside it.

## Understand the counts

| View | What it measures |
| --- | --- |
| Usage | Local Codex, EasyCLI, Claude Code and OpenCode requests. Filter by provider, account, model, project or time. The 24-hour and 7-day windows use elapsed time. The 30-day and 90-day charts use local calendar days. |
| Accounts & limits → This device | The retained OpenAI Codex ledger for the configured home. Today, 7 days and 30 days use UTC dates and include today. All recorded persists after account removal. Historical or ambiguous turns stay unassigned. |
| Accounts & limits → Account-wide | Codex's reported history across devices, grouped by distinct account. A missing UTC bucket for today shows **Not reported**. Lifetime totals come from the provider. |
| Live sessions | The selected feed of recent sessions, with latest model, reasoning level, token details and estimated cost. |

These views overlap. Never add them together. **Usage** reads active, archived and compressed rollouts across local Codex homes, Claude Code project logs and supported OpenCode databases in read-only mode. Codex turn IDs plus cumulative counters, Claude message/request IDs and OpenCode message IDs prevent repeats and copies from inflating totals. App-level proxy summaries and T3 counters are excluded. Activity from tools without supported local records may be absent.

Prices are USD estimates based on the dated [local rate table](codex-account-manager/scripts/session-pricing.json). Input includes cache, and output includes reasoning once. Positive recorded OpenCode amounts take priority over estimates. A recorded cost with no matching rate breakdown appears once under **OpenCode · no split**. Unknown rates are flagged. Codex estimates use Standard rates, since its logs omit speed. Subscription charges, tool fees and regional surcharges are excluded.

## Privacy and storage

Desktop screenshot privacy starts on. It masks names, emails, session titles and project names while leaving counts visible. It affects the display only. Protect `~/.codex-account-manager` as sensitive data. It contains file-backed logins, metadata and backups. POSIX files use owner-only permissions. On Windows use a private user profile with restricted ACLs. The app does not encrypt this directory. Keep it out of sync folders and source control.

The packaged window is sandboxed and loads assets from an internal origin. Its main process talks to a single authenticated loopback recorder shared with the plugin. The desktop renderer receives neither the recorder token nor the sign-in URL. The optional web view uses a private capability link. Do not share that link. The local readers retain counters and metadata, including project and session titles, without storing prompt bodies, completions or reasoning text. The usage index retains up to 92 days. The durable ledger is separate.

## Build and test

Use Node.js 22.15+ with npm, Python 3.9+ with SQLite, curl and tar. Build from the repository root.

```sh
npm ci
npm test
npm run test:desktop
npm start
```

The desktop smoke test uses synthetic accounts and rollouts in an isolated profile. Set `SMOKE_FALLBACK=1` for the WebGL failure path. Set `SMOKE_APP` to a packaged executable to test a built app. Tests cover login preservation and rollback, duplicate logs, account matching, price calculations, status changes, privacy, animation and relaunch.

```sh
npm run package -- darwin arm64 dir
npm run package -- win32 x64 zip
npm run package -- linux x64 zip
```

Output goes to `dist/app`. The build bundles Three.js locally, downloads a [pinned CPython runtime](desktop/runtime.json) from [Python Build Standalone](https://github.com/astral-sh/python-build-standalone) and checks its SHA-256 before extraction. It does not publish artifacts. The app uses Electron to share the existing Node.js account service and ship the same isolated UI and WebGL renderer on all three platforms. For isolated development set `CODEX_ACCOUNT_MANAGER_HOME`, `CODEX_HOME` and optionally `CODEX_ACCOUNT_PYTHON` before launch.

The original pilot was generated with Tripo. [Blender](desktop/art/studio.py) rigs the pilot and builds the segmented dock, icon and fallback image. [Three.js](desktop/scene.mjs) drives the bones, lights and interactions at runtime. The finished GLB is included. To adapt a compatible Tripo source, run `node desktop/art/unpack.mjs pilot.glb robot.glb` and then `blender -b --factory-startup --python-exit-code 1 --python desktop/art/studio.py -- robot.glb --render`. Ordinary builds need neither Blender nor a Tripo connection.
