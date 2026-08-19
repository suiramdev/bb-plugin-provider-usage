# bb-plugin-provider-usage

Subscription usage for every AI provider account [BB](https://getbb.app) can
see, drawn as percentage bars in one place: **Claude**, **Codex**, and
**Cursor**.

- **Default accounts are detected, not configured.** Whatever Codex CLI, Claude
  Code, and Cursor are signed into — on every machine connected to BB — shows up
  on its own, using BB's provider-usage probe (`sdk.system.usageLimits`).
- **Adding an account signs you in.** Each provider has its own section with an
  **Add new account** button that runs that provider's own OAuth flow — OpenAI's
  device authorization, Anthropic's PKCE sign-in, Cursor's browser session — into
  an isolated profile, then tracks whatever it produced. Pointing at an existing
  credential (profile directory, macOS keychain entry, pasted token) stays
  available.
- **The bars live in the sidebar footer**, one per account (or one per window),
  right above BB's footer action row — no panel to open, nothing to hover.
- **Bars read `% used` by default**; a setting switches every bar to
  `% remaining`.
- **Nothing is written back to a harness.** Credential files and keychain entries
  belonging to Claude Code, the Codex CLI, or Cursor are read only, so those tools
  keep owning their tokens and their refresh cycle. One of their aged-out tokens
  reports `Session expired` rather than being rotated behind their back.
- **Accounts you sign in here keep themselves alive.** Their profile lives under
  `~/.bb-provider-usage/` and no CLI ever runs against it, so this plugin renews
  those tokens itself — the only credentials it ever writes.
- **An account that stops reporting stays on screen**, with a **Re-authenticate**
  button, instead of quietly vanishing from the list.

## Install

```sh
bb plugin install https://github.com/suiramdev/bb-plugin-provider-usage
```

Or track a release range:

```sh
bb plugin install git:https://github.com/suiramdev/bb-plugin-provider-usage.git@^0.3.0
```

Requires BB `>= 0.38`. Installing from git runs `npm install --omit=dev` and
builds the frontend, so `npm` must be on `PATH`.

## Where the bars live

In the **app sidebar footer**, above the Settings / usage / bug-report row:

```
Claude  ▬░░░░░░░░░░░░░░░░░░░   4%
Cursor  ▬░░░░░░░░░░░░░░░░░░░   1%

  ⚙  📱  📊  🐞
```

One bar per account stands on that account's **current session** — the short
rolling window, never the weekly limit — so a row labelled only with the account
name means the same thing on every account. A provider that reports no session
window, as Cursor does not, falls back to the only window it has.
`footerBars: window` draws every window instead, each with its own label.

Each bar's tooltip carries the whole reading — `Claude — Current session: 4% used ·
Resets in 3h 20m` — and clicking one opens the plugin's page, which is split into
a small display section and one section per provider:

```
Provider usage   ← summary, % used / % remaining, footer bars, Refresh

Claude           ← Claude Code's account per machine + accounts you sign into
  Claude — Team · me@example.com · MacBook Air
    Current session    [#-------------------] 7% used · Resets in 3h 50m
    Weekly limit       [########------------] 42% used · Resets in 4d 21h
  [ Add new account ]

Codex            ← Codex CLI's ChatGPT account per machine, same treatment
  [ Add new account ]

Cursor
  Cursor — Pro · MacBook Air
    Plan usage         [--------------------] 1% used · Resets in 19d 1h
  [ Add new account ]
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
| `footerBars`       | `account` | Footer strip: one session bar per `account`, one per `window`, or `off` |
| `refreshMinutes`   | `5`       | Background refresh interval (`2`, `5`, `15`, `60`)                      |
| `showDisconnected` | `false`   | Also list providers that are installed but never signed in              |

`showDisconnected` only governs harness rows that were *never* connected — where
nothing was lost and there is nothing to report. Accounts you connected here are
always listed whatever they report, and a harness row that has *lost* a working
session stays visible too.

Edit them on the plugin page — the two pickers there set `footerBars` and
`displayMode`, and the footer repaints immediately — or from the CLI:

```sh
bb plugin config provider-usage set displayMode remaining
bb plugin config provider-usage set footerBars window
```

## Adding an account

**Add new account** in a provider's section runs that provider's own sign-in,
against a fresh profile directory under `~/.bb-provider-usage/`, so the machine's
existing harness sign-in is never touched:

| Provider | Flow the button runs                             | What you do                                            |
| -------- | ------------------------------------------------ | ------------------------------------------------------ |
| Claude   | `claude setup-token` — Anthropic OAuth with PKCE | Open the link, approve, paste the code back            |
| Codex    | `codex login --device-auth` — OpenAI device flow | Open the link, enter the one-time code; the CLI finishes |
| Cursor   | `cursor-agent login` — Cursor browser session    | Open the link and approve                              |

The dialog shows whatever the flow needs — the sign-in URL, the device code, or a
field for the code the browser hands back — and reports `connected` only after the
new credential has proved it can report usage. A flow that ends without an
account removes its profile directory again, and closing the dialog, cancelling,
or reloading the plugin ends the sign-in process with it.

No OAuth client is re-implemented for signing in: each provider's CLI performs its
own token exchange, which is why these are the exact flows those CLIs ship. Cursor
keeps one session per machine, so signing in there replaces the machine's current
Cursor session rather than adding a second.

## When an account stops reporting

An access token lasts hours, so an account signed in through this plugin would go
quiet on its own: nothing else ever runs against its isolated profile. Two things
keep that from becoming a row that silently disappears.

**It renews itself.** Once the token in one of this plugin's own profiles has aged
out, the refresh token beside it is traded for a new one at the provider's token
endpoint and written straight back to that profile. This is scoped to
`~/.bb-provider-usage/` deliberately: these providers invalidate the old refresh
token on every use, so renewing a *harness's* credential would sign Claude Code or
the Codex CLI out. Those keep reporting `Session expired` instead. Cursor exposes
no refresh flow, so it is always re-authenticated by hand.

**Otherwise it asks.** When the refresh token itself has died — revoked, or too
old — the account stays in its section with a `Session expired` badge and a
**Re-authenticate** button. That runs the same provider sign-in against a fresh
profile and points the *existing* account at the result, so it keeps its name and
its place in the list instead of being replaced by a second row beside a dead one;
the profile it stopped using is then removed. `bb usage show` prints the same
status, along with the id to disconnect.

**Existing credentials** work too, from the same dialog's *connect an existing
credential* path or from a terminal:

```sh
# A second Claude profile directory (CLAUDE_CONFIG_DIR) on this machine
bb usage connect --kind claude --label "Claude (work)" --dir ~/.claude-work

# A second ChatGPT account whose Codex home lives elsewhere
bb usage connect --kind codex --label "Codex (personal)" --dir ~/.codex-personal

# A macOS keychain entry — Claude Code writes one per signed-in profile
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
npm test            # 85 tests: pure logic, the fake plugin host, sign-in parsing, jsdom UI
bb plugin install . # then `bb plugin dev` for the save → rebuild → reload loop
```

| File                     | Role                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------- |
| `lib/usage.ts`           | Bar math, tone thresholds, formatting, account sorting                                 |
| `lib/credentials.ts`     | Parsers for each harness's credential file                                             |
| `lib/normalize.ts`       | Provider usage responses → usage windows                                               |
| `lib/footer-strip.ts`    | Projection of a snapshot into footer rows                                              |
| `lib/login.ts`           | Sign-in commands, and reading URLs/codes/tokens out of raw terminal output             |
| `server.ts`              | Registrations, provider HTTP, host file/keychain reads, RPC, sign-ins, poller, `bb usage` |
| `app.tsx`                | Display section, one section per provider, footer action, content script               |
| `sidebar-footer-bars.ts` | The footer strip's DOM: attach, paint, reattach, and complete teardown                 |

## License

MIT
