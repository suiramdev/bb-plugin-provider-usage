import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Mock } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { type UsageSnapshot } from "./server";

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
          const files: Record<string, string> = {
            "/Users/me/.claude-work/.credentials.json": CLAUDE_PROFILE,
            "/Users/me/.claude-work/.claude.json": JSON.stringify({
              oauthAccount: { emailAddress: "work@example.com" },
            }),
            "/Users/me/.claude/.credentials.json": CLAUDE_PROFILE,
            // The default profile's real config sits beside the directory; a
            // stale copy inside it must lose.
            "/Users/me/.claude.json": JSON.stringify({
              oauthAccount: { emailAddress: "default@example.com" },
            }),
            "/Users/me/.claude/.claude.json": JSON.stringify({
              oauthAccount: { emailAddress: "stale@example.com" },
            }),
          };
          const content = files[path];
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
      },
      plugins: { updateSettings: async () => ({}) },
    },
  });
}

let fetchMock: Mock;

beforeEach(() => {
  fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.startsWith("https://api.anthropic.com/api/oauth/usage")) {
      return jsonResponse(CLAUDE_USAGE);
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

  const snapshot = (await harness.behavior.callRpc("snapshot", {})) as UsageSnapshot;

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

  const codex = snapshot.accounts.find(
    (account) => account.kind === "codex",
  );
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
    { label: "Current session", usedPercent: 7, resetsAt: "2026-08-18T12:39:59.000Z" },
    { label: "Weekly limit", usedPercent: 3, resetsAt: "2026-08-23T05:59:59.000Z" },
  ]);

  // The token was sent as a bearer credential to the Anthropic usage endpoint.
  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(new Headers(init.headers).get("Authorization")).toBe(
    "Bearer sk-ant-oat01-live",
  );

  const removed = (await harness.behavior.callRpc("disconnectAccount", {
    id: connected.snapshot?.connectedAccounts[0]?.id,
  })) as { snapshot: UsageSnapshot };
  expect(removed.snapshot.accounts.some((account) => account.source === "custom")).toBe(
    false,
  );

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

  const snapshot = (await harness.behavior.callRpc("snapshot", {})) as UsageSnapshot;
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
  expect(
    candidates.filter((candidate) => candidate.hostId !== null),
  ).toEqual([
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
  const snapshot = (await harness.behavior.callRpc("snapshot", {})) as UsageSnapshot;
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
