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
bb plugin install git:https://github.com/suiramdev/bb-plugin-provider-usage.git@^0.1.0
```

Requires BB `>= 0.38`. Installing from git runs `npm install --omit=dev` and
builds the frontend, so `npm` must be on `PATH`.

## Where the bars live

The **chart icon in the app sidebar footer** opens the plugin's page in Tools,
where every account's windows are drawn. The footer slot itself is host-rendered
chrome — BB gives plugins the icon, tooltip, and activation behavior, not a
component — so the action opens the page rather than painting bars into the
footer strip.

Each account row shows plan, account email, and machine, then one bar per
provider window:

```
Claude — Team · me@example.com · MacBook Air
  Current session    [#-------------------] 7% used · Resets in 3h 50m
  Weekly limit       [#-------------------] 3% used · Resets in 4d 21h

Cursor — Pro · MacBook Air
  Plan usage         [--------------------] 1% used · Resets in 19d 1h
```

Bars turn amber past 75% used and destructive past 90%, in either display mode —
`8% remaining` is as loud as `92% used`.

## Settings

| Setting                     | Default | Effect                                                              |
| --------------------------- | ------- | ------------------------------------------------------------------- |
| `displayMode`               | `used`  | `used` or `remaining` for every bar and the CLI                     |
| `refreshMinutes`            | `5`     | Background refresh interval (`2`, `5`, `15`, `60`)                  |
| `showDisconnected`          | `false` | Also list providers that are installed but not signed in            |

Edit them on the plugin page, with the in-page **Show % used / Show % remaining**
picker, or from the CLI:

```sh
bb plugin config provider-usage set displayMode remaining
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

A background service refreshes on the configured interval, caches the snapshot,
and publishes a realtime signal so open pages repaint without polling.

## Development

```sh
npm install --include=dev
npm run typecheck
npm test            # 40 tests: pure formatting/parsing/normalizing + the fake plugin host
bb plugin install . # then `bb plugin dev` for the save → rebuild → reload loop
```

`lib/` holds the pure domain (bar math, credential parsing, response
normalization) and is unit-tested without a BB server; `server.ts` wires
registrations and owns the network and file I/O; `app.tsx` renders the settings
section and registers the sidebar footer action.

## License

MIT
