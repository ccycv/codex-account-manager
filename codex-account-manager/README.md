# Codex Account Manager plugin

Ask Codex to **Open Account Manager**. The plugin launches the installed desktop app, or returns a private local dashboard link when the app is unavailable. The [desktop installation, usage and build guide](https://github.com/ccycv/codex-account-manager#readme) covers macOS, Windows and Linux.

The standalone plugin needs Node.js 22.15+ and Python 3.9+ with SQLite. The desktop build includes its own runtime. Account operations need an installed Codex app or CLI with file-backed authentication. Use `CODEX_ACCOUNT_BINARY` for a custom Codex executable and `CODEX_ACCOUNT_DESKTOP` for a portable Account Manager executable.

## Views

- **Live sessions** shows recent Codex, EasyCLI, Claude Code and OpenCode activity. Choose an active light or a session row for model, reasoning, tokens and estimated USD cost. Open turns with a recent signal count as active. A missing WebGL context or unbuilt scene bundle falls back to the included static render.
- **Live sessions → Account matching** enables independent, read-only T3 and CLI Proxy lookups. Select a session to see the observed login, matched proxy request, weekly reset estimate or reason for a missing label. **Show accounts used · 7 days** groups recent indexed usage where supported. Threads can switch accounts. No match changes the saved ledger. See the [matching guide](https://github.com/ccycv/codex-account-manager#which-account-handled-the-request) for sources and coverage.
- **Usage** groups local request records across tools, accounts, models and projects. OpenCode recorded prices take priority over estimates. Unknown model prices remain flagged. Use the 24-hour, 7-day, 30-day and 90-day filters.
- **Accounts & limits** compares local Codex history with separate account-wide reports. Use the account menu to rename, refresh, reconnect or remove a login. Retained local usage survives account removal. Missing historical attribution remains unassigned.
- **Discover accounts** scans enabled T3 metadata and CLI Proxy or EasyCLI filenames on demand. It groups known matches without opening proxy login files or adding usage. New Codex accounts require normal sign-in. Claude profiles are read-only.

Finish active work before switching. Supported Mac bundles close and reopen gracefully. Elsewhere, close Codex and ChatGPT including CLI sessions before switching, and reopen manually. Selecting a profile to inspect usage leaves the login unchanged. New sign-ins offer a private or regular browser window. Screenshot privacy masks identities in the UI only.

## Terminal

From this plugin directory run the following commands as needed.

```sh
node scripts/account-manager.cjs open
node scripts/account-manager.cjs matching
node scripts/account-manager.cjs usage 7d all
node scripts/account-manager.cjs save "Personal"
node scripts/account-manager.cjs connect "Work"
node scripts/account-manager.cjs refresh
```

`matching` prints the two Live sessions switches. Append `t3`, `proxy`, `both` or `off` to choose which sources to use on this device. Both start off.

The explicit `web` command prints a private dashboard link. Keep it and any account output confidential. The app and plugin share one recorder per `CODEX_ACCOUNT_MANAGER_HOME` (default `~/.codex-account-manager`). It can continue collecting counters after the window closes. Open the app after restarting your computer. The folder contains unencrypted credentials, backups and local usage data. Use a private user profile and keep it out of sync folders and version control.

For development run `npm ci`, `npm run build:web`, `npm test` and `npm run test:desktop` in the parent repository. The web build generates the local Three.js bundle. The installed plugin contains no user accounts or credentials.
