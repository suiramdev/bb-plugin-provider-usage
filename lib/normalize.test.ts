import { describe, expect, test } from "vitest";
import {
  normalizeClaudeUsage,
  normalizeCodexUsage,
  normalizeCursorUsage,
} from "./normalize";

describe("Claude usage", () => {
  // Shape captured from api.anthropic.com/api/oauth/usage.
  const response = {
    five_hour: { utilization: 7, resets_at: "2026-08-18T12:39:59.807972+00:00" },
    seven_day: { utilization: 3, resets_at: "2026-08-23T05:59:59.808001+00:00" },
    seven_day_opus: null,
    limits: [
      { kind: "session", group: "session", percent: 7, scope: null },
      { kind: "weekly_all", group: "weekly", percent: 3, scope: null },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 22,
        resets_at: "2026-08-23T05:59:59Z",
        scope: { model: { display_name: "Opus" }, surface: null },
      },
      {
        kind: "weekly_scoped",
        percent: 5,
        scope: { model: { display_name: "opus" }, surface: null },
      },
    ],
  };

  test("maps session, weekly, and per-model windows", () => {
    const result = normalizeClaudeUsage(response, "Max (5x)", "me@example.com");
    expect(result.status).toBe("ok");
    expect(result.planLabel).toBe("Max (5x)");
    expect(result.accountEmail).toBe("me@example.com");
    expect(result.windows).toEqual([
      {
        label: "Current session",
        usedPercent: 7,
        resetsAt: "2026-08-18T12:39:59.807Z",
      },
      {
        label: "Weekly limit",
        usedPercent: 3,
        resetsAt: "2026-08-23T05:59:59.808Z",
      },
      { label: "Opus", usedPercent: 22, resetsAt: "2026-08-23T05:59:59.000Z" },
    ]);
  });

  test("skips windows the account has no data for", () => {
    const result = normalizeClaudeUsage(
      { five_hour: { utilization: null }, seven_day: null },
      null,
      null,
    );
    expect(result.status).toBe("ok");
    expect(result.windows).toEqual([]);
  });

  test("reports malformed payloads instead of inventing zeros", () => {
    const result = normalizeClaudeUsage({ five_hour: "nope" }, null, null);
    expect(result.status).toBe("error");
    expect(result.windows).toEqual([]);
  });
});

describe("Codex usage", () => {
  // Shape captured from chatgpt.com/backend-api/wham/usage.
  const response = {
    plan_type: "plus",
    rate_limit: {
      primary_window: {
        used_percent: 14,
        reset_at: 1_785_922_072,
        limit_window_seconds: 300,
      },
      secondary_window: {
        used_percent: 62.5,
        reset_at: 1_786_000_000,
        limit_window_seconds: 604_800,
      },
    },
  };

  test("labels the weekly window by its window length", () => {
    const result = normalizeCodexUsage(response, "me@example.com");
    expect(result.planLabel).toBe("Plus");
    expect(result.windows).toEqual([
      {
        label: "Current session",
        usedPercent: 14,
        resetsAt: new Date(1_785_922_072_000).toISOString(),
      },
      {
        label: "Weekly limit",
        usedPercent: 62.5,
        resetsAt: new Date(1_786_000_000_000).toISOString(),
      },
    ]);
  });

  test("a weekly-length primary window is not mislabeled as a session", () => {
    const result = normalizeCodexUsage(
      {
        plan_type: "pro",
        rate_limit: {
          primary_window: { used_percent: 3, limit_window_seconds: 604_800 },
        },
      },
      null,
    );
    expect(result.windows).toEqual([
      { label: "Weekly limit", usedPercent: 3, resetsAt: null },
    ]);
  });

  test("unknown plan types are still shown", () => {
    expect(normalizeCodexUsage({ plan_type: "startup" }, null).planLabel).toBe(
      "Startup",
    );
  });
});

describe("Cursor usage", () => {
  test("derives a percentage from the spend limit and keeps the money figures", () => {
    const result = normalizeCursorUsage(
      {
        billingCycleEnd: 1_786_000_000_000,
        planUsage: { totalPercentUsed: 44 },
        spendLimitUsage: { overallLimit: 5000, overallUsed: 1250 },
      },
      { planInfo: { planName: "Ultra" } },
      "me@example.com",
    );
    expect(result.planLabel).toBe("Ultra");
    expect(result.windows).toEqual([
      {
        label: "Plan usage",
        usedPercent: 44,
        resetsAt: new Date(1_786_000_000_000).toISOString(),
      },
      {
        label: "On-demand spend",
        usedPercent: 25,
        resetsAt: new Date(1_786_000_000_000).toISOString(),
        cost: { usedUsdCents: 1250, limitUsdCents: 5000 },
      },
    ]);
  });

  test("Connect's omitted zero still yields a plan window", () => {
    const result = normalizeCursorUsage({ planUsage: {} }, {}, null);
    expect(result.windows).toEqual([
      { label: "Plan usage", usedPercent: 0, resetsAt: null },
    ]);
  });

  test("a zero spend limit produces no spend bar", () => {
    const result = normalizeCursorUsage(
      { planUsage: { totalPercentUsed: 10 }, spendLimitUsage: { overallLimit: 0 } },
      {},
      null,
    );
    expect(result.windows.map((window) => window.label)).toEqual(["Plan usage"]);
  });
});
