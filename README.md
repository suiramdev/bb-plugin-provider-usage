# bb-plugin-provider-usage

Subscription usage for every AI provider account [BB](https://getbb.app) can
see, drawn as percentage bars in one place: **Claude**, **Codex**, and
**Cursor**.

- **Default accounts are detected, not configured.** Whatever Codex CLI, Claude
  Code, and Cursor are signed into — on every machine connected to BB — shows up
  on its own, using BB's provider-usage probe (`sdk.system.usageLimits`).
- **Extra accounts are yours to add.** Point the plugin at a second profile
  directory (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, a Cursor config folder), a macOS
  keychain entry, or a pasted OAuth token, and it reports beside the defaults.
- **The bars live in the sidebar footer**, one per account (or one per window),
  right above BB's footer action row — no panel to open, nothing to hover.
- **Bars read `% used` by default**; a setting switches every bar to
  `% remaining`.
- **Nothing is written back to a harness.** Credential files and keychain
  entries are read only, so Claude Code / Codex keep owning their tokens and
  their refresh cycle. An aged-out token reports `Session expired` rather than
  being rotated behind the harness's back.

## Install

```sh
bb plugin install https://github.com/suiramdev/bb-plugin-provider-usage
```

Or track a release range:

```sh
bb plugin install git:https://github.com/suiramdev/bb-plugin-provider-usage.git@^0.2.0
```

Requires BB `>= 0.38`. Installing from git runs `npm install --omit=dev` and
builds the frontend, so `npm` must be on `PATH`.

## Where the bars live

In the **app sidebar footer**, above the Settings / usage / bug-report row:

```
Claude  ▬▬▬▬▬▬▬▬░░░░░░░░░░░░  42%
Cursor  ▬░░░░░░░░░░░░░░░░░░░   1%

  ⚙  📱  📊  🐞
```

Each bar's tooltip carries the whole reading — `Claude — Weekly limit: 42% used ·
Resets in 4d 21h` — and clicking one opens the plugin's page, where every
account's windows are listed with plan, account email, and machine:

```
Claude — Team · me@example.com · MacBook Air
  Current session    [#-------------------] 7% used · Resets in 3h 50m
  Weekly limit       [########------------] 42% used · Resets in 4d 21h

Cursor — Pro · MacBook Air
  Plan usage         [--------------------] 1% used · Resets in 19d 1h
```

Bars turn amber past 75% used and destructive past 90%, in either display mode —
`8% remaining` is as loud as `92% used`.

**Why a content script.** BB's `sidebarFooterAction` slot is host-rendered
chrome: a plugin supplies an icon, a tooltip, and a `run` callback, never a
component. Live bars in that footer therefore come from the plugin's frontend
content script, which owns a single node inside BB's `[data-sidebar="footer"]`
container and releases it — along with every observer, timer, and listener — the
moment the plugin is disabled, reloaded, or removed. The host-rendered icon
button stays, as the keyboard- and tooltip-accessible way to open the page.
`footerBars: off` leaves BB's footer exactly as it found it.

## Settings

| Setting            | Default   | Effect                                                                  |
| ------------------ | --------- | ----------------------------------------------------------------------- |
| `displayMode`      | `used`    | `used` or `remaining` for every bar and the CLI                         |
| `footerBars`       | `account` | Footer strip: one bar per `account`, one per `window`, or `off`          |
| `refreshMinutes`   | `5`       | Background refresh interval (`2`, `5`, `15`, `60`)                      |
| `showDisconnected` | `false`   | Also list providers that are installed but not signed in                |

Edit them on the plugin page — the two pickers there set `footerBars` and
`displayMode`, and the footer repaints immediately — or from the CLI:

```sh
bb plugin config provider-usage set displayMode remaining
bb plugin config provider-usage set footerBars window
```

## Connecting an extra account

The **Connect another account** dialog lists what it can find — each harness's
default profile directory per machine, plus the per-profile
`Claude Code-credentials-*` keychain entries macOS accumulates when you sign
into more than one Claude account — and takes a manual entry for anything else.
The same thing from a terminal:

```sh
# A second Claude profile directory (CLAUDE_CONFIG_DIR) on this machine
bb usage connect --kind claude --label "Claude (work)" --dir ~/.claude-work

# A second ChatGPT account whose Codex home lives elsewhere
bb usage connect --kind codex --label "Codex (personal)" --dir ~/.codex-personal

# A macOS keychain entry
bb usage connect --kind claude --label "Claude (alt)" \
  --keychain "Claude Code-credentials-7af6b1a1"

# A pasted OAuth access token (never refreshed; expires with the token)
bb usage connect --kind cursor --label "Cursor (team)" --token "…"
```

A credential is probed before it is stored: one that cannot report usage is
refused with the provider's reason instead of becoming a broken row. Profile
directories are read through BB's file API with an explicit host, so an account
can live on any connected machine; keychain reads only work on the machine
running the BB server.

## CLI

```
bb usage show [--json] [--remaining] [--used]   # bars for every tracked account
bb usage refresh [--json]                       # re-read usage now
bb usage accounts [--json]                      # the extra accounts you connected
bb usage discover [--json]                      # provider profiles this plugin can find
bb usage connect …                              # connect an extra account
bb usage disconnect <accountId>                 # remove one
```

## How usage is read

| Provider | Source                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------- |
| Claude   | `api.anthropic.com/api/oauth/usage` with the harness's OAuth token — session, weekly, and per-model rows |
| Codex    | `chatgpt.com/backend-api/wham/usage` with the ChatGPT account id from `auth.json` — session and weekly   |
| Cursor   | The authenticated Cursor dashboard RPCs — plan usage and on-demand spend, with the money figures         |

macOS stores the live Claude Code token in the keychain and leaves
`~/.claude/.credentials.json` behind as a stale copy, so a default Claude profile
resolves through the keychain first — the same order the harness uses. Codex
accounts authenticated with an API key report that they have no subscription
limits, because they do not.

A background service refreshes on the configured interval and caches the
snapshot. Open plugin pages repaint from BB's realtime signal; the footer strip
is page DOM outside React, so it re-reads the cached snapshot every 30 seconds,
when the window regains focus, and the moment a picker on the plugin page
changes something.

## Development

```sh
npm install --include=dev
npm run typecheck
npm test            # 55 tests: pure logic, the fake plugin host, and the footer strip in jsdom
bb plugin install . # then `bb plugin dev` for the save → rebuild → reload loop
```

| File                     | Role                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `lib/`                   | Pure domain: bar math, credential parsing, response normalization, footer projection   |
| `server.ts`              | Registrations, provider HTTP, host file/keychain reads, RPC, poller, `bb usage`         |
| `app.tsx`                | Settings-page section, sidebar footer action, content-script registration              |
| `sidebar-footer-bars.ts` | The footer strip's DOM: attach, paint, reattach, and complete teardown                 |

## License

MIT
