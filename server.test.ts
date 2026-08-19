import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Mock } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { type UsageSnapshot } from "./server";
import { loginShellCommand } from "./lib/login";

const CLAUDE_USAGE = {
  five_hour: { utilization: 7, resets_at: "2026-08-18T12:39:59Z" },
  seven_day: { utilization: 3, resets_at: "2026-08-23T05:59:59Z" },
  limits: [],
};

const CLAUDE_PROFILE = JSON.stringify({
  claudeAiOauth: {
    accessToken: "sk-ant-oat01-live",
    expiresAt: Date.now() + 3_600_000,
    subscriptionType: "max",
    rateLimitTier: "default_claude_max_5x",
  },
});

const CODEX_USAGE = {
  plan_type: "pro",
  rate_limit: {
    primary_window: { used_percent: 21, limit_window_seconds: 300 },
    secondary_window: { used_percent: 55, limit_window_seconds: 604_800 },
  },
};

/** A ChatGPT credential file, with the account id inside the access token. */
const CODEX_AUTH = JSON.stringify({
  tokens: {
    access_token: `header.${Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-signed-in" },
        email: "new@example.com",
      }),
    ).toString("base64url")}.signature`,
  },
});

// Captured from `codex login --device-auth`.
const CODEX_DEVICE_OUTPUT = `Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   QWER-1234
`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function usageLimitsFixture() {
  return {
    codex: {
      status: "ok" as const,
      accountEmail: "me@example.com",
      planLabel: "Plus",
      windows: [
        { label: "Current session", usedPercent: 14, resetsAt: null },
        { label: "Weekly limit", usedPercent: 62, resetsAt: null },
      ],
    },
    claudeCode: { status: "unauthenticated" as const },
    cursor: { status: "not_installed" as const },
  };
}

/** Files the stubbed host serves; a login test makes credentials appear. */
let hostFiles: Record<string, string>;
/** Profile directories the plugin cleaned up. */
let removedPaths: string[];
/** Credential files the plugin wrote back after renewing a token. */
let writtenFiles: Record<string, string>;

interface FakeTerminal {
  id: string;
  command: string;
  output: string;
  status: "running" | "exited";
  input: string[];
  closed: boolean;
}

let terminals: FakeTerminal[];

function lastTerminal(): FakeTerminal {
  const terminal = terminals.at(-1);
  if (!terminal) {
    throw new Error("no terminal was created");
  }
  return terminal;
}

function createHost() {
  return createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      hosts: {
        list: async () => [
          { id: "host_1", name: "MacBook", status: "connected" },
          { id: "host_2", name: "Offline box", status: "disconnected" },
        ],
        // BB's host listing omits dot-entries, so only the resolved home path
        // is usable here — exactly what the plugin relies on.
        directory: async () => ({
          directory: "/Users/me",
          parent: null,
          entries: [
            { kind: "directory", name: "projects", path: "/Users/me/projects" },
          ],
        }),
      },
      system: {
        usageLimits: async () => usageLimitsFixture(),
        // Not the host these accounts live on, so the macOS keychain fallback
        // for a default Claude profile stays off in tests.
        config: async () => ({ primaryHostId: "host_server" }),
      },
      files: {
        read: async ({ path }: { path: string }) => {
          const content = hostFiles[path];
          if (content === undefined) {
            throw new Error(`no such file: ${path}`);
          }
          return {
            path,
            content,
            contentEncoding: "utf8" as const,
            sizeBytes: content.length,
          };
        },
        write: async ({ path, content }: { path: string; content: string }) => {
          writtenFiles[path] = content;
          hostFiles[path] = content;
          return { path, written: true };
        },
        mkdir: async () => ({ created: true }),
        remove: async ({ path }: { path: string }) => {
          removedPaths.push(path);
          return { removed: true };
        },
      },
      terminals: {
        create: async ({
          start,
        }: {
          start?: { mode: "shell" } | { mode: "command"; command: string };
        }) => {
          const terminal: FakeTerminal = {
            id: `term_${terminals.length + 1}`,
            command: start?.mode === "command" ? start.command : "",
            output: "",
            status: "running",
            input: [],
            closed: false,
          };
          terminals.push(terminal);
          return { id: terminal.id, status: terminal.status };
        },
        get: async ({ terminalId }: { terminalId: string }) => {
          const terminal = terminals.find((entry) => entry.id === terminalId);
          return { id: terminalId, status: terminal?.status ?? "exited" };
        },
        output: async ({
          terminalId,
          sinceSeq,
        }: {
          terminalId: string;
          sinceSeq?: number;
        }) => {
          const terminal = terminals.find((entry) => entry.id === terminalId);
          if (!terminal || terminal.status !== "running") {
            // What BB does once a session stops: the buffer is gone, and the
            // read fails rather than replaying it.
            throw new Error(
              "HTTP 409: Terminal output is unavailable because the session is not running",
            );
          }
          // Sequence numbers count characters served, so a caller that passes
          // the last `nextSeq` back sees only what is new.
          const fresh = terminal.output.slice(sinceSeq ?? 0);
          return {
            chunks: [
              {
                seq: terminal.output.length,
                dataBase64: Buffer.from(fresh, "utf8").toString("base64"),
              },
            ],
            nextSeq: terminal.output.length,
            truncated: false,
          };
        },
        input: async ({
          terminalId,
          dataBase64,
        }: {
          terminalId: string;
          dataBase64: string;
        }) => {
          terminals
            .find((entry) => entry.id === terminalId)
            ?.input.push(Buffer.from(dataBase64, "base64").toString("utf8"));
          return { id: terminalId, status: "running" };
        },
        close: async ({ terminalId }: { terminalId: string }) => {
          const terminal = terminals.find((entry) => entry.id === terminalId);
          if (terminal) {
            terminal.closed = true;
            terminal.status = "exited";
          }
          return { id: terminalId, status: "exited" };
        },
      },
      plugins: { updateSettings: async () => ({}) },
    },
  });
}

let fetchMock: Mock;

beforeEach(() => {
  terminals = [];
  removedPaths = [];
  writtenFiles = {};
  hostFiles = {
    "/Users/me/.claude-work/.credentials.json": CLAUDE_PROFILE,
    "/Users/me/.claude-work/.claude.json": JSON.stringify({
      oauthAccount: { emailAddress: "work@example.com" },
    }),
    "/Users/me/.claude/.credentials.json": CLAUDE_PROFILE,
    // The default profile's real config sits beside the directory; a stale copy
    // inside it must lose.
    "/Users/me/.claude.json": JSON.stringify({
      oauthAccount: { emailAddress: "default@example.com" },
    }),
    "/Users/me/.claude/.claude.json": JSON.stringify({
      oauthAccount: { emailAddress: "stale@example.com" },
    }),
  };
  fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
      return jsonResponse(CLAUDE_USAGE);
    }
    if (url.startsWith("https://chatgpt.com/backend-api/wham/usage")) {
      return jsonResponse(CODEX_USAGE);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("default accounts come from BB's own per-host provider probe", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const snapshot = (await harness.behavior.callRpc(
    "snapshot",
    {},
  )) as UsageSnapshot;

  // Only the connected host is probed.
  expect(harness.inspection.sdk.callsTo("system.usageLimits")).toEqual([
    [{ hostId: "host_1" }],
  ]);
  expect(snapshot.displayMode).toBe("used");
  expect(snapshot.accounts.map((account) => account.key)).toEqual([
    "default:host_1:claude",
    "default:host_1:codex",
    "default:host_1:cursor",
  ]);

  const codex = snapshot.accounts.find((account) => account.kind === "codex");
  expect(codex).toMatchObject({
    source: "default",
    status: "ok",
    planLabel: "Plus",
    accountEmail: "me@example.com",
    hostName: "MacBook",
  });
  expect(codex?.windows).toHaveLength(2);

  // A signed-out harness stays in the list as a status row, not fake bars.
  expect(
    snapshot.accounts.find((account) => account.kind === "claude"),
  ).toMatchObject({ status: "unauthenticated", windows: [] });

  await harness.lifecycle.dispose();
});

test("connecting a second profile directory adds live usage bars", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const connected = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (work)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: "/Users/me/.claude-work" },
  })) as { ok: boolean; error: string | null; snapshot: UsageSnapshot | null };

  expect(connected.ok).toBe(true);
  const added = connected.snapshot?.accounts.find(
    (account) => account.source === "custom",
  );
  expect(added).toMatchObject({
    kind: "claude",
    label: "Claude (work)",
    status: "ok",
    planLabel: "Max (5x)",
    accountEmail: "work@example.com",
    hostName: "MacBook",
  });
  expect(added?.windows).toEqual([
    {
      label: "Current session",
      usedPercent: 7,
      resetsAt: "2026-08-18T12:39:59.000Z",
    },
    {
      label: "Weekly limit",
      usedPercent: 3,
      resetsAt: "2026-08-23T05:59:59.000Z",
    },
  ]);

  // The token was sent as a bearer credential to the Anthropic usage endpoint.
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(new Headers(init.headers).get("Authorization")).toBe(
    "Bearer sk-ant-oat01-live",
  );

  const removed = (await harness.behavior.callRpc("disconnectAccount", {
    id: connected.snapshot?.connectedAccounts[0]?.id,
  })) as { snapshot: UsageSnapshot };
  expect(
    removed.snapshot.accounts.some((account) => account.source === "custom"),
  ).toBe(false);

  await harness.lifecycle.dispose();
});

test("the default Claude profile reads the config beside it, not inside it", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const connected = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (default profile)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: "/Users/me/.claude" },
  })) as { snapshot: UsageSnapshot | null };

  expect(
    connected.snapshot?.accounts.find((account) => account.source === "custom"),
  ).toMatchObject({ accountEmail: "default@example.com" });

  await harness.lifecycle.dispose();
});

test("a credential that cannot report usage is refused, not stored", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const result = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (missing)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: "/Users/me/.claude-nope" },
  })) as { ok: boolean; error: string | null };

  expect(result.ok).toBe(false);
  expect(result.error).toContain("No Claude credentials");

  const snapshot = (await harness.behavior.callRpc(
    "snapshot",
    {},
  )) as UsageSnapshot;
  expect(snapshot.connectedAccounts).toEqual([]);

  await harness.lifecycle.dispose();
});

test("an expired harness token reports expired instead of calling the provider", async () => {
  const { bb, harness } = createHost();
  harness.sdk.stub("files.read", async ({ path }: { path: string }) => {
    const content = JSON.stringify({
      claudeAiOauth: {
        accessToken: "stale",
        expiresAt: Date.now() - 1_000,
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_5x",
      },
    });
    return {
      path,
      content,
      contentEncoding: "utf8" as const,
      sizeBytes: content.length,
    };
  });
  await plugin(bb);

  const result = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (stale)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: "/Users/me/.claude-work" },
  })) as { ok: boolean; snapshot: UsageSnapshot | null };

  expect(result.ok).toBe(true);
  expect(
    result.snapshot?.accounts.find((account) => account.source === "custom"),
  ).toMatchObject({ status: "expired", planLabel: "Max (5x)", windows: [] });
  expect(fetchMock).not.toHaveBeenCalled();

  await harness.lifecycle.dispose();
});

test("discovery probes each harness directory on connected hosts only", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const { candidates } = (await harness.behavior.callRpc(
    "discoverCandidates",
  )) as {
    candidates: {
      kind: string;
      label: string;
      hostId: string | null;
      hostName: string | null;
      detail: string;
      alreadyTracked: boolean;
      credential: { type: string; path?: string };
    }[];
  };

  // Only Claude has a readable credential file in the fixture, and only the
  // connected host is probed. The harness default is reported as tracked
  // because BB's own default row for that host already covers it.
  expect(candidates.filter((candidate) => candidate.hostId !== null)).toEqual([
    {
      kind: "claude",
      label: "Claude (.claude)",
      hostId: "host_1",
      hostName: "MacBook",
      credential: { type: "profile-dir", path: "/Users/me/.claude" },
      alreadyTracked: true,
      detail: "MacBook: /Users/me/.claude (harness default)",
    },
  ]);

  await harness.lifecycle.dispose();
});

test("the display mode setting drives the bars and the CLI", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const plain = await harness.behavior.runCli(["show"]);
  expect(plain.exitCode).toBe(0);
  expect(plain.stdout).toContain("14% used");

  await harness.behavior.setSettings({ displayMode: "remaining" });
  const snapshot = (await harness.behavior.callRpc(
    "snapshot",
    {},
  )) as UsageSnapshot;
  expect(snapshot.displayMode).toBe("remaining");

  const remaining = await harness.behavior.runCli(["show"]);
  expect(remaining.stdout).toContain("86% remaining");
  expect(remaining.stdout).not.toContain("14% used");

  // An explicit flag overrides the stored preference for one invocation.
  const forced = await harness.behavior.runCli(["show", "--used"]);
  expect(forced.stdout).toContain("14% used");

  await harness.lifecycle.dispose();
});

test("hidden unavailable accounts stay out of the CLI until asked for", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const hidden = await harness.behavior.runCli(["show"]);
  expect(hidden.stdout).not.toContain("Not signed in");

  await harness.behavior.setSettings({ showDisconnected: true });
  const shown = await harness.behavior.runCli(["refresh"]);
  expect(shown.stdout).toContain("Not signed in");

  await harness.lifecycle.dispose();
});

test("the poller refreshes and signals the frontend", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const service = harness.behavior.runService("usage-poller");
  await vi.waitFor(() =>
    expect(harness.realtimeSignals.length).toBeGreaterThan(0),
  );
  service.controller.abort();
  await service.done;

  expect(harness.realtimeSignals[0]).toMatchObject({
    channel: "usage",
    payload: { reason: "poll" },
  });

  await harness.lifecycle.dispose();
});

interface LoginStatus {
  state: string;
  url: string | null;
  userCode: string | null;
  message: string | null;
  snapshot: UsageSnapshot | null;
}

test("the Codex sign-in runs the CLI's device flow and connects what it writes", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const begun = (await harness.behavior.callRpc("beginLogin", {
    kind: "codex",
    label: "Codex (personal)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string; summary: string };

  // The provider's own CLI performs the OAuth exchange, against an isolated
  // profile so the machine's existing sign-in is untouched.
  expect(begun.profileDirectory).toMatch(
    /^\/Users\/me\/\.bb-provider-usage\/codex-login_/u,
  );
  expect(lastTerminal().command).toBe(
    loginShellCommand("codex", begun.profileDirectory),
  );

  lastTerminal().output = CODEX_DEVICE_OUTPUT;
  const waiting = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;
  expect(waiting).toMatchObject({
    state: "awaiting-approval",
    url: "https://auth.openai.com/codex/device",
    userCode: "QWER-1234",
  });

  // The CLI finishes the exchange itself and writes its credential file, then
  // exits inside the shell that keeps the terminal readable.
  hostFiles[`${begun.profileDirectory}/auth.json`] = CODEX_AUTH;
  lastTerminal().output += "\n[bb-login-exit:0]\n";
  const connected = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;

  expect(connected.state).toBe("connected");
  expect(lastTerminal().closed).toBe(true);
  const added = connected.snapshot?.accounts.find(
    (account) => account.source === "custom",
  );
  expect(added).toMatchObject({
    kind: "codex",
    label: "Codex (personal)",
    status: "ok",
    planLabel: "Pro",
    accountEmail: "new@example.com",
  });
  expect(added?.windows.map((usageWindow) => usageWindow.usedPercent)).toEqual([
    21, 55,
  ]);
  expect(connected.snapshot?.connectedAccounts[0]).toMatchObject({
    credentialType: "profile-dir",
    credentialHint: begun.profileDirectory,
  });
  // The connected account reads its credential from that directory, so it stays.
  expect(removedPaths).toEqual([]);

  await harness.lifecycle.dispose();
});

test("the Claude sign-in asks for the browser's code and connects what it wrote", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const begun = (await harness.behavior.callRpc("beginLogin", {
    kind: "claude",
    label: "Claude (work)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  expect(lastTerminal().command).toBe(
    loginShellCommand("claude", begun.profileDirectory),
  );

  // The sign-in asks for every scope Claude Code uses; a token scoped to
  // inference alone is refused by the usage endpoint.
  const authorizeUrl =
    "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference&state=lQsKeIc8";
  lastTerminal().output = `Opening browser to sign in…\r\nIf the browser didn't open, visit: \u001B]8;;${authorizeUrl}\u0007${authorizeUrl}\u001B]8;;\u0007\r\nPaste code here if prompted > `;
  const awaitingCode = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;
  expect(awaitingCode.state).toBe("awaiting-code");
  expect(awaitingCode.url).toBe(authorizeUrl);

  const sent = (await harness.behavior.callRpc("submitLoginCode", {
    loginId: begun.loginId,
    code: "abc123#state",
  })) as { ok: boolean };
  expect(sent.ok).toBe(true);
  expect(lastTerminal().input).toEqual(["abc123#state\r"]);

  // The prompt stays in the scrollback forever, so a poll between the code
  // going in and the credential appearing must not ask for the code again.
  expect(
    (
      (await harness.behavior.callRpc("loginStatus", {
        loginId: begun.loginId,
      })) as LoginStatus
    ).state,
  ).toBe("verifying");

  // Claude Code writes the credential itself and keeps refreshing it, which is
  // the whole reason the sign-in runs through the harness.
  hostFiles[`${begun.profileDirectory}/.credentials.json`] = CLAUDE_PROFILE;
  lastTerminal().output += "\nLogin successful\n[bb-login-exit:0]\n";
  const connected = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;

  expect(connected.state).toBe("connected");
  expect(
    connected.snapshot?.accounts.find((account) => account.source === "custom"),
  ).toMatchObject({ kind: "claude", label: "Claude (work)", status: "ok" });
  expect(connected.snapshot?.connectedAccounts[0]).toMatchObject({
    credentialType: "profile-dir",
    credentialHint: begun.profileDirectory,
  });
  const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  expect(new Headers(init.headers).get("Authorization")).toBe(
    "Bearer sk-ant-oat01-live",
  );
  // The profile holds the credential, so it is not cleaned up.
  expect(removedPaths).toEqual([]);

  await harness.lifecycle.dispose();
});

test("a code Anthropic rejects is reported, not silently asked for again", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const begun = (await harness.behavior.callRpc("beginLogin", {
    kind: "claude",
    label: "Claude (typo)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  lastTerminal().output = "Pastecodehereifprompted>";
  await harness.behavior.callRpc("submitLoginCode", {
    loginId: begun.loginId,
    code: "half-a-code",
  });

  // Claude Code keeps its prompt on screen and offers a retry the pasted code
  // can no longer satisfy, so the attempt is reported rather than repeated.
  lastTerminal().output +=
    "\nOAuth error: Request failed with status code 400\nPress Enter to retry.\n";
  const rejected = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;

  expect(rejected.state).toBe("failed");
  expect(rejected.message).toContain("rejected that code");
  expect(removedPaths).toEqual([begun.profileDirectory]);

  await harness.lifecycle.dispose();
});

test("a sign-in that ends with nothing to connect fails and stores nothing", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const begun = (await harness.behavior.callRpc("beginLogin", {
    kind: "codex",
    label: "Codex (abandoned)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  // BB serves no output once a session stops, which is all the answer a flow
  // with nothing to show is going to get.
  lastTerminal().status = "exited";

  const failed = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;
  expect(failed.state).toBe("failed");
  expect(lastTerminal().closed).toBe(true);

  const snapshot = (await harness.behavior.callRpc(
    "snapshot",
    {},
  )) as UsageSnapshot;
  expect(snapshot.connectedAccounts).toEqual([]);
  // Nothing was connected, so the isolated profile is not left behind.
  expect(removedPaths).toEqual([begun.profileDirectory]);

  // A settled sign-in is forgotten, so polling it again says so plainly.
  const again = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;
  expect(again.state).toBe("failed");
  expect(again.message).toContain("no longer running");

  await harness.lifecycle.dispose();
});

test("a signed-in account that cannot report usage is refused, not stored", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const begun = (await harness.behavior.callRpc("beginLogin", {
    kind: "codex",
    label: "Codex (api key)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  // An API-key login has no subscription windows to report.
  hostFiles[`${begun.profileDirectory}/auth.json`] = JSON.stringify({
    auth_mode: "apikey",
    OPENAI_API_KEY: "sk-proj-x",
  });

  const status = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;
  expect(status.state).toBe("failed");
  expect(status.message).toContain("API key");

  const snapshot = (await harness.behavior.callRpc(
    "snapshot",
    {},
  )) as UsageSnapshot;
  expect(snapshot.connectedAccounts).toEqual([]);
  expect(removedPaths).toEqual([begun.profileDirectory]);

  await harness.lifecycle.dispose();
});

test("cancelling, and reloading, close the terminal and drop the profile", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  const cancelled = (await harness.behavior.callRpc("beginLogin", {
    kind: "cursor",
    label: "Cursor (team)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  expect(lastTerminal().command).toContain("cursor-agent login");
  expect(
    (await harness.behavior.callRpc("cancelLogin", {
      loginId: cancelled.loginId,
    })) as { cancelled: boolean },
  ).toEqual({ cancelled: true });
  expect(lastTerminal().closed).toBe(true);
  expect(removedPaths).toEqual([cancelled.profileDirectory]);

  const dropped = (await harness.behavior.callRpc("beginLogin", {
    kind: "codex",
    label: "Codex (dropped)",
    hostId: "host_1",
  })) as { profileDirectory: string };
  expect(lastTerminal().closed).toBe(false);
  await harness.lifecycle.dispose();
  expect(lastTerminal().closed).toBe(true);
  expect(removedPaths).toEqual([
    cancelled.profileDirectory,
    dropped.profileDirectory,
  ]);
});

/** The isolated profile a sign-in through this plugin leaves behind. */
const OWNED_PROFILE = "/Users/me/.bb-provider-usage/claude-login_1";

function agedClaudeProfile(refreshToken: string | null): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: "sk-ant-oat01-aged",
      ...(refreshToken === null ? {} : { refreshToken }),
      expiresAt: Date.now() - 1_000,
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_5x",
    },
  });
}

test("an aged token in this plugin's own profile is renewed and written back", async () => {
  const { bb, harness } = createHost();
  hostFiles[`${OWNED_PROFILE}/.credentials.json`] =
    agedClaudeProfile("sk-ant-ort01-old");
  fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://console.anthropic.com/v1/oauth/token") {
      expect(init?.method).toBe("POST");
      expect(
        Object.fromEntries(new URLSearchParams(String(init?.body))),
      ).toMatchObject({
        grant_type: "refresh_token",
        refresh_token: "sk-ant-ort01-old",
      });
      return jsonResponse({
        access_token: "sk-ant-oat01-fresh",
        refresh_token: "sk-ant-ort01-rotated",
        expires_in: 3600,
      });
    }
    if (url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
      // The renewed token is what the usage call must carry, not the aged one.
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer sk-ant-oat01-fresh",
      );
      return jsonResponse(CLAUDE_USAGE);
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
  await plugin(bb);

  const result = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (signed in here)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: OWNED_PROFILE },
  })) as { ok: boolean; snapshot: UsageSnapshot | null };

  expect(result.ok).toBe(true);
  expect(
    result.snapshot?.accounts.find((account) => account.source === "custom"),
  ).toMatchObject({ status: "ok", planLabel: "Max (5x)" });

  // The rotated refresh token is persisted: both providers invalidate the old
  // one immediately, so a token that is not stored is one the next renewal
  // cannot use.
  const written = writtenFiles[`${OWNED_PROFILE}/.credentials.json`];
  expect(JSON.parse(written!).claudeAiOauth).toMatchObject({
    accessToken: "sk-ant-oat01-fresh",
    refreshToken: "sk-ant-ort01-rotated",
  });

  await harness.lifecycle.dispose();
});

test("a harness's own aged token is reported, never renewed", async () => {
  const { bb, harness } = createHost();
  // Same aged credential, but in Claude Code's own directory rather than one
  // this plugin created. Renewing it would rotate the refresh token out from
  // under Claude Code and sign it out.
  hostFiles["/Users/me/.claude-work/.credentials.json"] = agedClaudeProfile(
    "sk-ant-ort01-owned-by-claude-code",
  );
  await plugin(bb);

  const result = (await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (work)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: "/Users/me/.claude-work" },
  })) as { ok: boolean; snapshot: UsageSnapshot | null };

  expect(result.ok).toBe(true);
  expect(
    result.snapshot?.accounts.find((account) => account.source === "custom"),
  ).toMatchObject({ status: "expired" });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(writtenFiles).toEqual({});

  await harness.lifecycle.dispose();
});

test("an account that cannot be renewed stays listed so it can be re-authenticated", async () => {
  const { bb, harness } = createHost();
  // The refresh token itself has died, which is the case a re-auth exists for.
  hostFiles[`${OWNED_PROFILE}/.credentials.json`] =
    agedClaudeProfile("sk-ant-ort01-dead");
  fetchMock.mockImplementation(async (input: unknown) => {
    if (String(input).endsWith("/v1/oauth/token")) {
      return jsonResponse({ error: "invalid_grant" }, 400);
    }
    throw new Error(`unexpected fetch: ${String(input)}`);
  });
  await plugin(bb);

  await harness.behavior.callRpc("connectAccount", {
    kind: "claude",
    label: "Claude (stale)",
    hostId: "host_1",
    credential: { type: "profile-dir", path: OWNED_PROFILE },
  });

  // Both of Anthropic's token endpoints are tried before giving up: it moved
  // hosts, and still serves tokens minted before the move on the old one.
  expect(new Set(fetchMock.mock.calls.map(([input]) => String(input)))).toEqual(
    new Set([
      "https://console.anthropic.com/v1/oauth/token",
      "https://platform.claude.com/v1/oauth/token",
    ]),
  );
  // Nothing is written when the renewal fails, so the credential the account
  // still has is left exactly as it was.
  expect(writtenFiles).toEqual({});

  // Still in the list without opting into unavailable accounts, because it was
  // connected here and its row is the only place offering to fix it.
  const shown = await harness.behavior.runCli(["show"]);
  expect(shown.stdout).toContain("Session expired");
  expect(shown.stdout).toContain("Re-authenticate");

  await harness.lifecycle.dispose();
});

test("re-authenticating renews an account in place and drops its old profile", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  // An account signed in through this plugin, whose credential later dies in a
  // way no refresh can fix.
  const first = (await harness.behavior.callRpc("beginLogin", {
    kind: "claude",
    label: "Claude (work)",
    hostId: "host_1",
  })) as { loginId: string; profileDirectory: string };
  hostFiles[`${first.profileDirectory}/.credentials.json`] = CLAUDE_PROFILE;
  lastTerminal().output = "Login successful\n[bb-login-exit:0]\n";
  const connected = (await harness.behavior.callRpc("loginStatus", {
    loginId: first.loginId,
  })) as LoginStatus;
  const accountId = connected.snapshot!.connectedAccounts[0]!.id;

  const begun = (await harness.behavior.callRpc("beginReauth", {
    accountId,
  })) as { loginId: string; profileDirectory: string };
  // A fresh isolated profile, so a directory a CLI may still be reading is
  // never signed into underneath it.
  expect(begun.profileDirectory).not.toBe(first.profileDirectory);
  expect(lastTerminal().command).toBe(
    loginShellCommand("claude", begun.profileDirectory),
  );

  hostFiles[`${begun.profileDirectory}/.credentials.json`] = CLAUDE_PROFILE;
  lastTerminal().output = "Login successful\n[bb-login-exit:0]\n";
  const reconnected = (await harness.behavior.callRpc("loginStatus", {
    loginId: begun.loginId,
  })) as LoginStatus;

  expect(reconnected.state).toBe("connected");
  // One account, not a second one beside a dead row: it keeps its id, its
  // label, and its place in the list.
  expect(reconnected.snapshot?.connectedAccounts).toHaveLength(1);
  expect(reconnected.snapshot?.connectedAccounts[0]).toMatchObject({
    id: accountId,
    label: "Claude (work)",
    credentialHint: begun.profileDirectory,
  });
  expect(
    reconnected.snapshot?.accounts.filter(
      (account) => account.source === "custom",
    ),
  ).toMatchObject([{ label: "Claude (work)", status: "ok" }]);

  // The profile it stopped using is this plugin's own, and nothing points at
  // it any more.
  expect(removedPaths).toEqual([first.profileDirectory]);

  await harness.lifecycle.dispose();
});

test("re-authenticating an account that is already gone is refused", async () => {
  const { bb, harness } = createHost();
  await plugin(bb);

  await expect(
    harness.behavior.callRpc("beginReauth", { accountId: "acct_missing" }),
  ).rejects.toThrow(/no longer connected/u);
  // No terminal is opened for an account there is nothing to renew.
  expect(terminals).toEqual([]);

  await harness.lifecycle.dispose();
});
