import { describe, expect, test } from "vitest";
import {
  barPercent,
  formatBarValue,
  formatResetHint,
  severityOf,
  sortAccounts,
  summarize,
  type AccountUsage,
} from "./usage";

function account(overrides: Partial<AccountUsage> = {}): AccountUsage {
  return {
    key: "default:host_1:claude",
    source: "default",
    kind: "claude",
    label: "Claude",
    hostId: "host_1",
    hostName: "MacBook",
    accountEmail: null,
    planLabel: null,
    status: "ok",
    message: null,
    windows: [],
    fetchedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("bar values", () => {
  test("used mode reports the provider's own percentage", () => {
    expect(barPercent(7.5, "used")).toBe(7.5);
    expect(formatBarValue(7.5, "used")).toBe("7.5% used");
  });

  test("remaining mode inverts it", () => {
    expect(barPercent(7.5, "remaining")).toBe(92.5);
    expect(formatBarValue(7.5, "remaining")).toBe("92.5% remaining");
  });

  test("out-of-range percentages clamp instead of overflowing the bar", () => {
    expect(barPercent(140, "used")).toBe(100);
    expect(barPercent(-4, "remaining")).toBe(100);
    expect(barPercent(Number.NaN, "used")).toBe(0);
  });

  test("whole percentages drop the decimal", () => {
    expect(formatBarValue(0, "used")).toBe("0% used");
    expect(formatBarValue(100, "used")).toBe("100% used");
  });
});

describe("severity", () => {
  test("crosses to warning at 75% and critical at 90% used", () => {
    expect(severityOf(74.9)).toBe("normal");
    expect(severityOf(75)).toBe("warning");
    expect(severityOf(89.9)).toBe("warning");
    expect(severityOf(90)).toBe("critical");
  });

  test("reads the used percentage regardless of display mode", () => {
    // 5% remaining is critical even though the bar renders a short fill.
    expect(severityOf(95)).toBe("critical");
  });
});

describe("reset hints", () => {
  const now = Date.parse("2026-08-18T10:00:00Z");

  test("formats minutes, hours, and days", () => {
    expect(formatResetHint("2026-08-18T10:30:00Z", now)).toBe("Resets in 30m");
    expect(formatResetHint("2026-08-18T13:20:00Z", now)).toBe("Resets in 3h 20m");
    expect(formatResetHint("2026-08-18T14:00:00Z", now)).toBe("Resets in 4h");
    expect(formatResetHint("2026-08-21T10:00:00Z", now)).toBe("Resets in 3d");
    expect(formatResetHint("2026-08-21T15:00:00Z", now)).toBe("Resets in 3d 5h");
  });

  test("past and unparsable timestamps degrade instead of throwing", () => {
    expect(formatResetHint("2026-08-18T09:00:00Z", now)).toBe("Resets now");
    expect(formatResetHint("not-a-date", now)).toBeNull();
    expect(formatResetHint(null, now)).toBeNull();
  });
});

describe("summarize", () => {
  test("reports the busiest window across connected accounts", () => {
    const summary = summarize(
      [
        account({
          windows: [{ label: "Weekly limit", usedPercent: 12, resetsAt: null }],
        }),
        account({
          key: "custom:acct_1",
          source: "custom",
          label: "Codex (work)",
          kind: "codex",
          windows: [
            { label: "Current session", usedPercent: 81, resetsAt: null },
            { label: "Weekly limit", usedPercent: 40, resetsAt: null },
          ],
        }),
      ],
      "used",
    );
    expect(summary).toBe("Codex (work) — Current session: 81% used");
  });

  test("ignores accounts that are not reporting", () => {
    expect(
      summarize([account({ status: "unauthenticated" })], "used"),
    ).toBe("No provider account is reporting usage.");
    expect(summarize([], "used")).toBe("No provider accounts connected.");
  });

  test("follows the remaining display mode", () => {
    const summary = summarize(
      [account({ windows: [{ label: "Weekly limit", usedPercent: 90, resetsAt: null }] })],
      "remaining",
    );
    expect(summary).toBe("Claude — Weekly limit: 10% remaining");
  });
});

describe("sortAccounts", () => {
  test("puts harness defaults before connected extras", () => {
    const sorted = sortAccounts([
      account({ key: "custom:2", source: "custom", label: "Zed account" }),
      account({ key: "custom:1", source: "custom", label: "Anthropic work" }),
      account({ key: "default:host_1:codex", label: "Codex" }),
    ]);
    expect(sorted.map((entry) => entry.label)).toEqual([
      "Codex",
      "Anthropic work",
      "Zed account",
    ]);
  });
});
