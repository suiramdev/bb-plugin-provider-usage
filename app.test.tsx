// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Mock } from "vitest";
import {
  loadPluginApp,
  mountPluginContentScripts,
  renderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import { FOOTER_REFRESH_EVENT } from "./lib/footer-strip";
import type { UsageSnapshot } from "./server";

const SNAPSHOT: UsageSnapshot = {
  generatedAt: Date.parse("2026-08-18T10:00:00Z"),
  displayMode: "used",
  showDisconnected: false,
  footerBars: "account",
  accounts: [
    {
      key: "default:host_1:claude",
      source: "default",
      kind: "claude",
      label: "Claude",
      hostId: "host_1",
      hostName: "MacBook",
      accountEmail: "me@example.com",
      planLabel: "Team",
      status: "ok",
      message: null,
      windows: [
        {
          label: "Current session",
          usedPercent: 7,
          resetsAt: "2026-08-18T13:00:00Z",
        },
        { label: "Weekly limit", usedPercent: 94, resetsAt: null },
      ],
      fetchedAt: Date.parse("2026-08-18T10:00:00Z"),
    },
    {
      key: "default:host_1:codex",
      source: "default",
      kind: "codex",
      label: "Codex",
      hostId: "host_1",
      hostName: "MacBook",
      accountEmail: null,
      planLabel: null,
      status: "unauthenticated",
      message: null,
      windows: [],
      fetchedAt: Date.parse("2026-08-18T10:00:00Z"),
    },
  ],
  connectedAccounts: [],
};

function footerStrip(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    "[data-provider-usage-footer-bars]",
  );
}

function barWidths(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "[data-provider-usage-footer-bars] span > span",
    ),
    (fill) => fill.style.width,
  );
}

function barColors(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      "[data-provider-usage-footer-bars] span > span",
    ),
    (fill) => fill.style.backgroundColor,
  );
}

let snapshot: UsageSnapshot;
let fetchMock: Mock;
let mounted: Awaited<ReturnType<typeof mountPluginContentScripts>> | null =
  null;

beforeEach(() => {
  snapshot = structuredClone(SNAPSHOT);
  fetchMock = vi.fn(async (input: unknown) => {
    expect(String(input)).toBe("/api/v1/plugins/provider-usage/rpc/snapshot");
    return new Response(JSON.stringify({ ok: true, result: snapshot }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  document.body.innerHTML = `
    <div data-sidebar="footer">
      <div data-testid="footer-actions">
        <button data-testid="plugin-sidebar-footer-action-provider-usage-usage">Usage</button>
      </div>
    </div>`;
});

// Teardown runs even when an assertion fails, so a live script from one test
// can never re-attach itself into the next test's footer.
afterEach(async () => {
  await mounted?.lifecycle.dispose();
  mounted = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function mountFooterBars() {
  const app = await loadPluginApp(() => import("./app"));
  mounted = await mountPluginContentScripts(app, {
    pluginId: "provider-usage",
    generation: 1,
  });
  await vi.waitFor(() => expect(barWidths().length).toBeGreaterThan(0));
  return mounted;
}

test("the strip draws one bar per account above the host action row", async () => {
  await mountFooterBars();

  const footer = document.querySelector('[data-sidebar="footer"]');
  expect(footer?.firstElementChild).toBe(footerStrip());
  // Only the reporting account, and only its session window — the weekly limit
  // sits at 94% but is not what a row labelled "Claude" stands for.
  expect(barWidths()).toEqual(["7%"]);
  const button = footerStrip()?.querySelector("button");
  // Contains, not equals: the session window reports a reset time, so the label
  // carries a hint that moves with the clock. footer-strip.test.ts pins that.
  expect(button?.getAttribute("aria-label")).toContain(
    "Claude — Current session: 7% used",
  );
  // One row per account, so the row names the account.
  expect(footerStrip()?.textContent).toBe("Claude7%");
});

test("a bar click opens the plugin page through the host's own footer action", async () => {
  await mountFooterBars();
  const hostButton = document.querySelector<HTMLButtonElement>(
    '[data-testid="plugin-sidebar-footer-action-provider-usage-usage"]',
  );
  const clicks = vi.fn();
  hostButton?.addEventListener("click", clicks);

  footerStrip()?.querySelector("button")?.click();
  expect(clicks).toHaveBeenCalledTimes(1);
});

test("per-window mode names the windows and follows the remaining mode", async () => {
  snapshot.footerBars = "window";
  snapshot.displayMode = "remaining";
  await mountFooterBars();

  expect(barWidths()).toEqual(["93%", "6%"]);
  expect(footerStrip()?.textContent).toBe("Session93%Week6%");
});

test("every tone paints a colour, including the one BB's stylesheet lacks", async () => {
  snapshot.footerBars = "window";
  snapshot.accounts[0]!.windows = [
    { label: "Current session", usedPercent: 10, resetsAt: null },
    { label: "Weekly limit", usedPercent: 80, resetsAt: null },
    { label: "Opus weekly limit", usedPercent: 95, resetsAt: null },
  ];
  await mountFooterBars();

  const [normal, warning, critical] = barColors();
  expect(normal).toBe("var(--primary)");
  expect(critical).toBe("var(--destructive)");
  // The strip lives in BB's footer, outside the @scope that guards the plugin's
  // own utilities, so it can only borrow classes BB itself ships — and BB ships
  // no amber. A class-based warning fill renders transparent, reading as an
  // empty bar on the account closest to running out, so the colour is literal.
  expect(warning).toMatch(/^oklch\(/u);
  expect(new Set([normal, warning, critical]).size).toBe(3);
});

test("footerBars off hides the strip without leaving bars behind", async () => {
  snapshot.footerBars = "off";
  const app = await loadPluginApp(() => import("./app"));
  mounted = await mountPluginContentScripts(app, {
    pluginId: "provider-usage",
    generation: 1,
  });

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  expect(footerStrip()?.hidden).toBe(true);
  expect(barWidths()).toEqual([]);
});

test("an in-page refresh event repaints from the plugin's own surfaces", async () => {
  await mountFooterBars();
  expect(barWidths()).toEqual(["7%"]);

  snapshot.accounts[0]!.windows[0]!.usedPercent = 55;
  window.dispatchEvent(new Event(FOOTER_REFRESH_EVENT));
  await vi.waitFor(() => expect(barWidths()).toEqual(["55%"]));
});

test("the strip returns when the host remounts the footer", async () => {
  await mountFooterBars();

  document.body.innerHTML = `<div data-sidebar="footer"></div>`;
  expect(footerStrip()).toBeNull();
  await vi.waitFor(() => expect(footerStrip()).not.toBeNull());
  expect(barWidths()).toEqual(["7%"]);
});

test("disposal removes every node it added", async () => {
  const scripts = await mountFooterBars();
  await scripts.lifecycle.dispose();
  mounted = null;

  expect(footerStrip()).toBeNull();
  expect(
    document.querySelector('[data-sidebar="footer"]')?.children,
  ).toHaveLength(1);

  // A repaint trigger after disposal must not resurrect anything.
  window.dispatchEvent(new Event(FOOTER_REFRESH_EVENT));
  const settled = Promise.withResolvers<void>();
  setTimeout(settled.resolve, 20);
  await settled.promise;
  expect(footerStrip()).toBeNull();
});

test("the page splits into a display section and one section per provider", async () => {
  const app = await loadPluginApp(() => import("./app"));
  expect(
    app.settingsSections.map((section) => [section.id, section.title]),
  ).toEqual([
    ["display", "Provider usage"],
    ["claude", "Claude"],
    ["codex", "Codex"],
    ["cursor", "Cursor"],
  ]);
});

test("a provider section lists only its own accounts", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const claude = app.settingsSections.find(
    (section) => section.id === "claude",
  );
  const codex = app.settingsSections.find((section) => section.id === "codex");

  const claudeSlot = renderSlot(
    claude!,
    {},
    { rpc: { snapshot: () => snapshot } },
  );
  await claudeSlot.findByText("Claude");
  expect(claudeSlot.queryByText("Codex")).toBeNull();
  await claudeSlot.findByText("Add new account");
  claudeSlot.lifecycle.unmount();

  // The signed-out Codex row is hidden like everywhere else, so the section
  // explains itself instead of rendering an empty list.
  const codexSlot = renderSlot(
    codex!,
    {},
    { rpc: { snapshot: () => snapshot } },
  );
  await codexSlot.findByText(/No Codex account is reporting usage/u);
  codexSlot.lifecycle.unmount();
});

test("Add new account offers that provider's own sign-in flow", async () => {
  const app = await loadPluginApp(() => import("./app"));
  const codex = app.settingsSections.find((section) => section.id === "codex");
  const slot = renderSlot(
    codex!,
    {},
    {
      rpc: {
        snapshot: () => snapshot,
        beginLogin: () => ({
          loginId: "login_1",
          profileDirectory: "/Users/me/.bb-provider-usage/codex-login_1",
          summary: "device code summary",
        }),
        loginStatus: () => ({
          state: "awaiting-approval",
          url: "https://auth.openai.com/codex/device",
          userCode: "QWER-1234",
          message: null,
          snapshot: null,
        }),
      },
    },
  );

  (await slot.findByText("Add new account")).click();
  const signIn = await slot.findByText("Sign in with Codex");
  signIn.click();

  // The provider's own device code and link are what the dialog shows.
  await slot.findByText("QWER-1234");
  await slot.findByText("https://auth.openai.com/codex/device");
  expect(slot.inspection.rpcCalls.map((call) => call.method)).toContain(
    "beginLogin",
  );

  slot.lifecycle.unmount();
});

/** An account connected in the plugin whose sign-in has died. */
const STALE_ACCOUNT: UsageSnapshot["accounts"][number] = {
  key: "custom:acct_1",
  source: "custom",
  kind: "claude",
  label: "Claude (work)",
  hostId: "host_1",
  hostName: "MacBook",
  accountEmail: "work@example.com",
  planLabel: "Max (5x)",
  status: "expired",
  message: null,
  windows: [],
  fetchedAt: Date.parse("2026-08-18T10:00:00Z"),
};

test("an account connected here stays listed when its sign-in dies", async () => {
  snapshot.accounts.push(STALE_ACCOUNT);
  const app = await loadPluginApp(() => import("./app"));
  const claude = app.settingsSections.find(
    (section) => section.id === "claude",
  );

  const slot = renderSlot(claude!, {}, { rpc: { snapshot: () => snapshot } });

  // Visible without opting into unavailable accounts: its row is the only
  // place offering to fix or remove it.
  await slot.findByText("Claude (work)");
  await slot.findByText("Session expired");
  await slot.findByText(/could not be renewed automatically/u);
  await slot.findByText("Re-authenticate");
  slot.lifecycle.unmount();
});

test("a working account offers no re-authentication, and a harness row never does", async () => {
  snapshot.accounts.push({ ...STALE_ACCOUNT, status: "ok" });
  // A harness row that has lost its session shows, but signing it in again
  // belongs to that machine's own CLI.
  snapshot.accounts.push({
    ...SNAPSHOT.accounts[0]!,
    key: "default:host_2:claude",
    status: "expired",
    windows: [],
  });
  const app = await loadPluginApp(() => import("./app"));
  const claude = app.settingsSections.find(
    (section) => section.id === "claude",
  );

  const slot = renderSlot(claude!, {}, { rpc: { snapshot: () => snapshot } });

  await slot.findByText("Claude (work)");
  await slot.findByText(/Sign in again with the Claude CLI/u);
  expect(slot.queryByText("Re-authenticate")).toBeNull();
  slot.lifecycle.unmount();
});

test("Re-authenticate runs the provider's sign-in against the existing account", async () => {
  snapshot.accounts.push(STALE_ACCOUNT);
  const beginReauth = vi.fn(() => ({
    loginId: "login_9",
    profileDirectory: "/Users/me/.bb-provider-usage/claude-login_9",
    summary: "claude summary",
  }));
  const app = await loadPluginApp(() => import("./app"));
  const claude = app.settingsSections.find(
    (section) => section.id === "claude",
  );

  const slot = renderSlot(
    claude!,
    {},
    {
      rpc: {
        snapshot: () => snapshot,
        beginReauth,
        loginStatus: () => ({
          state: "awaiting-code",
          url: "https://claude.com/oauth/authorize",
          userCode: null,
          message: null,
          snapshot: null,
        }),
      },
    },
  );

  (await slot.findByText("Re-authenticate")).click();
  (await slot.findByText("Sign in with Claude")).click();

  // Bound to the account that is already connected, so the credential lands on
  // it instead of adding a second row beside it.
  await vi.waitFor(() =>
    expect(beginReauth).toHaveBeenCalledWith({ accountId: "acct_1" }),
  );
  slot.lifecycle.unmount();
});
