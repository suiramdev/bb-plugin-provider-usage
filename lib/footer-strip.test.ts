import { describe, expect, test } from "vitest";
import {
  MAX_FOOTER_ROWS,
  footerBarStrip,
  shortWindowLabel,
} from "./footer-strip";
import type { AccountUsage, UsageWindow } from "./usage";

function account(
  key: string,
  label: string,
  windows: UsageWindow[],
  overrides: Partial<AccountUsage> = {},
): AccountUsage {
  return {
    key,
    source: "default",
    kind: "claude",
    label,
    hostId: "host_1",
    hostName: "MacBook",
    accountEmail: null,
    planLabel: null,
    status: "ok",
    message: null,
    windows,
    fetchedAt: 0,
    ...overrides,
  };
}

const NOW = Date.parse("2026-08-18T10:00:00Z");

describe("footer strip", () => {
  const accounts = [
    account("default:h:claude", "Claude", [
      { label: "Current session", usedPercent: 7, resetsAt: "2026-08-18T13:00:00Z" },
      { label: "Weekly limit", usedPercent: 42, resetsAt: null },
    ]),
    account("default:h:cursor", "Cursor", [
      { label: "Plan usage", usedPercent: 1, resetsAt: null },
    ]),
  ];

  test("one bar per account stands on the session window", () => {
    const { rows, hiddenCount } = footerBarStrip({
      accounts,
      mode: "account",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(hiddenCount).toBe(0);
    // Not the busiest window: Claude's weekly sits at 42% and the session at
    // 7%, and a row labelled only "Claude" has to mean the same thing on every
    // account. Cursor reports no session window, so its only window stands in.
    expect(
      rows.map((row) => [row.label, row.windowLabel, row.valueText]),
    ).toEqual([
      ["Claude", "Session", "7%"],
      ["Cursor", "Plan", "1%"],
    ]);
  });

  test("an account whose provider reports no session window falls back", () => {
    const { rows } = footerBarStrip({
      accounts: [
        account("default:h:codex", "Codex", [
          // A Codex plan whose primary window spans a full week reports the
          // weekly limit and nothing shorter.
          { label: "Weekly limit", usedPercent: 30, resetsAt: null },
        ]),
      ],
      mode: "account",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(rows.map((row) => [row.windowLabel, row.valueText])).toEqual([
      ["Week", "30%"],
    ]);
  });

  test("per-window mode draws every window in account order", () => {
    const { rows } = footerBarStrip({
      accounts,
      mode: "window",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(rows.map((row) => row.windowLabel)).toEqual([
      "Session",
      "Week",
      "Plan",
    ]);
  });

  test("off draws nothing", () => {
    expect(
      footerBarStrip({
        accounts,
        mode: "off",
        displayMode: "used",
        nowMs: NOW,
      }).rows,
    ).toEqual([]);
  });

  test("remaining mode inverts the fill but not the tone", () => {
    const { rows } = footerBarStrip({
      accounts: [
        account("k", "Claude", [
          { label: "Weekly limit", usedPercent: 95, resetsAt: null },
        ]),
      ],
      mode: "account",
      displayMode: "remaining",
      nowMs: NOW,
    });
    expect(rows[0]).toMatchObject({
      fillPercent: 5,
      valueText: "5%",
      tone: "critical",
      title: "Claude — Weekly limit: 5% remaining",
    });
  });

  test("the tooltip carries the reset hint when the provider reports one", () => {
    const { rows } = footerBarStrip({
      accounts: [accounts[0]!],
      mode: "window",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(rows[0]?.title).toBe(
      "Claude — Current session: 7% used · Resets in 3h",
    );
  });

  test("accounts with no usage to report are skipped", () => {
    const { rows } = footerBarStrip({
      accounts: [
        account("a", "Codex", [], { status: "unauthenticated" }),
        account("b", "Claude", []),
      ],
      mode: "window",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(rows).toEqual([]);
  });

  test("past the row cap the busiest windows keep the space, in account order", () => {
    const many = Array.from({ length: 4 }, (_, index) =>
      account(`acct-${index}`, `Account ${index}`, [
        { label: "Current session", usedPercent: index * 10, resetsAt: null },
        { label: "Weekly limit", usedPercent: index * 10 + 5, resetsAt: null },
      ]),
    );
    const { rows, hiddenCount } = footerBarStrip({
      accounts: many,
      mode: "window",
      displayMode: "used",
      nowMs: NOW,
    });
    expect(rows).toHaveLength(MAX_FOOTER_ROWS);
    expect(hiddenCount).toBe(2);
    // The two least-used windows (0% and 5%, on Account 0) were dropped, and
    // what remains is still ordered by account rather than by percentage.
    expect(rows.map((row) => row.usedPercent)).toEqual([10, 15, 20, 25, 30, 35]);
  });
});

describe("shortWindowLabel", () => {
  test("abbreviates the known provider windows and passes others through", () => {
    expect(shortWindowLabel("Current session")).toBe("Session");
    expect(shortWindowLabel("On-demand spend")).toBe("Spend");
    expect(shortWindowLabel("Opus")).toBe("Opus");
  });
});
