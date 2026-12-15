# Codex Account Manager

A local Codex plugin and dashboard for multiple user-owned ChatGPT accounts. Source is in `codex-account-manager/`; the personal installed source is `~/plugins/codex-account-manager`.

## Local Usage totals

Choose **Usage → All accounts → All providers → Tokens** for combined activity on this Mac. The 24-hour and 7-day filters use elapsed time. The 30-day and 90-day charts use local calendar days including today. Account-wide reports and summaries from clients such as T3 are excluded from this local count.

- Codex reads active and archived logs, including compressed rollouts, from the configured home and local `.codex` and `.codex-*` profiles. OpenAI and EasyCLI requests are shown separately. Repeated counters across turn boundaries and copies of the same turn count once.
- Claude Code reads `.claude` and `.claude-*` project logs. Content blocks for the same message and request count once. Profiles represent local directories and may share a login.
- OpenCode reads assistant usage from `~/.local/share/opencode/opencode*.db` in read-only mode. Message IDs shared by the old and new schemas count once. Reasoning is included once in output.
- Codex attribution uses the local account ledger. Activity with no reliable match, including EasyCLI and OpenCode, remains in the total under an unassigned group. This view depends on available local records and cannot measure apps that expose no supported counters.
- Choose **OpenCode → Cost → Model** to see a per-model estimate. A positive cost recorded by OpenCode takes priority. For a missing or zero amount, the dashboard uses the matching model rate in `scripts/session-pricing.json`, including [OpenCode Console](https://opencode.ai/docs/console/models/) and [OrcaRouter](https://www.orcarouter.ai/models/orcacyber-glm-5.3) rates. Known free models show $0. Unknown rates remain flagged and their tokens still count.
- A recorded cost without a matching breakdown appears once under **OpenCode · no split**. Estimates exclude subscription charges and can differ from invoices. Codex cache writes use the 30-minute estimate.

## Use

The dashboard follows the selected Focus concept: a dark graphite two-pane layout with green accents, searchable saved accounts on the left, and the selected account’s quota, reset credits, token chart, and comparison table on the right. Selecting a row only changes the account being inspected. **Switch & reopen** explicitly changes Codex’s active login. Chart controls cover Today, 7 days, 30 days, and available all-time history; long histories are grouped into date buckets with exact counts in chart tooltips. Reset-credit redemption remains in Codex’s account menu.

In a new Codex thread, ask **Open Account Manager**. The plugin opens a local dashboard where you can:

- Save your current login with a recognizable name.
- Use **… → Rename account** to change its display name. Credentials, account identity, and usage history are retained.
- Turn on **Screenshot privacy** at the bottom of the sidebar before sharing a screenshot. Names become Account 1, Account 2, etc.; emails and identifying initials are hidden in both usage views, menus, tooltips, and confirmation dialogs. Turn it off to show identities again. The preference survives reloads at the same dashboard address. This is display privacy; usage figures stay visible.
- Connect another account with the normal ChatGPT sign-in page, without logging the app out. Choose **Private window** or **Regular browser** in Connect or Reconnect. Private is the default; regular uses your default browser and its signed-in accounts. The dashboard remembers the choice after starting sign-in.
- Refresh per-account usage: all returned limit buckets, remaining percentages, durations, and scheduled reset times.
- See available reset-credit counts and expiration information separately from usage resets.
- Use **This Mac / Account-wide** to switch the token table between retained local history and provider-reported usage per saved account across devices. The view selection is remembered in that browser. Account switching remains available under Saved accounts via **Switch & reopen**.
- Track **Usage on this Mac** independently of saved logins: Today, 7 days, 30 days, All recorded, and daily rows, per account and combined. Removing a profile preserves its local history; reconnecting the same identified account continues its record. A different account gets a separate record. Existing logs are imported as **Unassigned local history** because they contain no account identity. New turns are attributed from observed account selection at turn start; ambiguous switches and unobserved gaps remain unassigned.
- See token counts per account and a combined total for Today, 7 days, 30 days, and All time, plus a daily breakdown. These come from Codex's account-wide history API, not local conversation estimates. Day windows use UTC calendar dates and include today. Counts sum the daily buckets returned by Codex; missing dates add no reported tokens, and history can lag. All time is the lifetime total returned by Codex. Combined totals count duplicate identified logins once, show partial coverage when an account is unavailable, and mark older data after a failed check.
- Switch with **Switch & reopen** after finishing active work.
- Remove a saved account using **… → Remove account** in its sidebar row or the selected-account header. The confirmation names the account. Removing even the current saved profile leaves the app signed in; previous recovery backups are kept.

Terminal fallback:

```sh
node ~/plugins/codex-account-manager/scripts/account-manager.cjs open
node ~/plugins/codex-account-manager/scripts/account-manager.cjs save "Personal"
node ~/plugins/codex-account-manager/scripts/account-manager.cjs refresh
```

`open` prints the authenticated local dashboard URL. It can be opened in the Codex browser panel or a normal browser. The local dashboard process runs independently of the desktop app, so it survives account-switch restarts. It starts on demand, not at OS login.

## Why this differs from the old rotator

The old tool saves a static `auth.json` and restores it later, without first saving refreshed credentials from the outgoing session. This manager lets the bundled Codex app server handle account authentication and refresh, persists the resulting session, and verifies a target before switching. It uses private per-account homes for inactive checks and a private temporary home plus compare-and-swap for current-account checks. It never decodes tokens itself.

Switching gracefully quits the desktop app, captures the final outgoing login, makes a private backup, selects the checked destination, and reopens the same application and Codex home. It does not modify conversation, workspace, project, or settings files. If reopening fails, it restores the outgoing auth. If the app refuses to quit normally, it stops before changing the login. This is a controlled app restart; in-flight tasks should be completed first. It is not a seamless hot swap.

## Storage and limits

- Account sessions and metadata: `~/.codex-account-manager/`; directories 0700, files 0600. These are local credential files, not encrypted Keychain entries. Do not sync or share this folder.
- Local counters live in `~/.codex-account-manager/local-tracking/local-usage.sqlite`, separately from removable account sessions. The recorder reads OpenAI token events from this Mac's Codex `sessions` and `archived_sessions`, stores counters and attribution metadata without copying prompts, and filters repeated/copied events. It uses the reported request total, which includes cached input, without adding reasoning tokens again. These are locally recorded tokens, not a billing audit or usage from other machines. Deleting original logs does not delete already recorded counts.
- The recorder runs about every 15 seconds while the dashboard service runs, including after closing its browser tab. After a Mac restart, open the launcher to resume. Historical import runs in batches; partial totals and recorder errors are visible. Unobserved activity can be recovered from remaining logs but cannot reliably be assigned to an account. Calendar windows use UTC and include today.
- Original rotator profiles are preserved. Import deduplicates byte-identical sessions.
- No credentials or account metadata are stored in this repository or plugin package.
- The HTTP service binds only to 127.0.0.1, uses a random bearer capability, validates origin/host, and does not expose credential files. The capability is held in a URL fragment and browser session storage.
- Account checks use the installed Codex protocol, with the bundled desktop binary preferred over an older CLI. No inference requests are made. No reset credits are redeemed.
- Expired/revoked sessions require sign-in again. Unknown API values appear as N/A. Usage older than 2 minutes, or from a failed check, is marked stale. Plan badges use the latest successful Codex limits check. If the login still says Pro and limits report Free, the dashboard shows **Free · Pro ended**. Failed checks and missing plan data show **Plan N/A**. Codex does not report scheduled cancellations or the reason access ended.
- Safe app quit/reopen currently targets macOS ChatGPT/Codex app bundles. A new login requires completing the browser authentication yourself. A live cross-account switch remains to be validated with a second valid account.
- Do not run the old rotator alongside this manager to switch accounts; it can restore obsolete credentials independently.

## Development and verification

Requires Node.js 20+, Python 3 with its standard SQLite module, and the installed Codex desktop app/CLI on macOS. The plugin has no npm dependencies.

```sh
node --test codex-account-manager/test/*.test.cjs
python3 codex-account-manager/test/local-tracker-test.py
python3 codex-account-manager/test/live-sessions-test.py
node codex-account-manager/scripts/account-manager.cjs open
```

Tests use fake sessions in temporary directories. They cover token rotation, outgoing-session capture during quit, invalid targets, restart rollback, conversation preservation, duplicate import, process locking, and HTTP authorization. Live checks verify account identity, usage, reset counts, and normal sign-in initiation/cancellation. Browser checks use Codex IAB.

Environment overrides for isolated development: `CODEX_ACCOUNT_MANAGER_HOME`, `CODEX_HOME`, `CODEX_ACCOUNT_BINARY`, `CODEX_ACCOUNT_PYTHON`. Production defaults should normally be used.

## Open without spending Codex usage

The installed Mac launcher is `~/Applications/Codex Account Manager.app`. Open it from Finder or Spotlight to bring up the dashboard in your browser, even if you cannot start another assistant turn. It starts the same private local service as the plugin. To reinstall the launcher after moving the plugin source, run `node ~/plugins/codex-account-manager/scripts/install-launcher.cjs`.

Design and browser QA evidence are in `docs/verification.md`.


## Live sessions

Open **Live sessions** in the sidebar to see local tasks, their latest model and reasoning effort, input/output/cache token counts and estimated USD cost. **Active** filters to open turns with a log signal in the last two minutes; silent turns are labeled **No recent signal**, since logs cannot prove whether a long-running operation is still executing. Updates run about every five seconds while the dashboard service runs. Tokens appear when Codex writes the completed model request’s usage.

The reader includes up to 100 sessions whose files were updated in the last seven days, including archived tasks. Session totals span each session’s available imported history, not just seven days, and can span multiple models or accounts. Click a session for its breakdown and latest-turn tokens/cost. The account shown is the latest turn’s observed account; uncertain attribution remains unassigned. Screenshot privacy hides account identities, session titles and project names.

Historical session data imports in bounded batches into `~/.codex-account-manager/live-sessions/sessions.sqlite`. Tail events make recent turn counters available before backfill finishes, and event IDs deduplicate the historical pass, forks and backup rollouts. The independent durable account-usage ledger is not changed. No prompts, completions or reasoning text are persisted by the session reader; titles and project names come from local app metadata.

Costs use the current Standard API USD rates in `scripts/session-pricing.json`, updated on December 15, 2026 against [OpenAI pricing](https://developers.openai.com/api/docs/pricing). The estimate separates uncached input, cache reads, cache writes and output, applying long-context rates per request. Reasoning output is already part of output and is not billed twice. Unknown rates are N/A or explicitly partial. Costs exclude tool fees, Fast mode and regional surcharges and are **not subscription charges or a historical billing statement**. Rates are a dated local snapshot, not fetched automatically.
