// Pure projection of a usage snapshot into the compact rows the sidebar footer
// strip draws. Kept free of DOM and BB imports so the layout rules are
// unit-testable without a browser.
import {
  barPercent,
  clampPercent,
  formatBarValue,
  formatPercent,
  formatResetHint,
  SESSION_WINDOW_LABEL,
  sessionWindow,
  severityOf,
  type AccountUsage,
  type DisplayMode,
  type UsageSeverity,
} from "./usage";

/**
 * In-page signal from this plugin's React surfaces to its footer strip: the
 * content script cannot use `useRealtime`, so a settings change repaints the
 * footer immediately instead of waiting for the next poll.
 */
export const FOOTER_REFRESH_EVENT = "bb-provider-usage:refresh";

/** How much the footer strip draws: nothing, one bar per account, or every window. */
export type FooterBarsMode = "off" | "account" | "window";

export interface FooterBarRow {
  /** Stable across refreshes, so a repaint can reuse existing nodes. */
  key: string;
  /** Account name, e.g. `Claude` or `Codex (work)`. */
  label: string;
  /** Abbreviated window name that survives a narrow sidebar. */
  windowLabel: string;
  /**
   * What the strip prints beside the bar: the account in per-account mode,
   * where each account owns exactly one row, and the window in per-window
   * mode, where the account repeats across adjacent rows.
   */
  displayLabel: string;
  /** Always percent used, for tone and for the accessible description. */
  usedPercent: number;
  /** The number the bar fills to, in the user's display mode. */
  fillPercent: number;
  /** Short value text, e.g. `7%`. */
  valueText: string;
  tone: UsageSeverity;
  /** Full sentence for the tooltip and the accessible label. */
  title: string;
}

export interface FooterBarStrip {
  rows: FooterBarRow[];
  /** Rows dropped because the footer only has room for so many. */
  hiddenCount: number;
}

/**
 * The footer is chrome, not a dashboard: past this many bars it stops being
 * glanceable and starts pushing the thread list around.
 */
export const MAX_FOOTER_ROWS = 6;

const WINDOW_LABEL_ABBREVIATIONS: Record<string, string> = {
  [SESSION_WINDOW_LABEL]: "Session",
  "Weekly limit": "Week",
  "Plan usage": "Plan",
  "On-demand spend": "Spend",
};

/** Provider window names are verbose; the strip has ~4rem for them. */
export function shortWindowLabel(label: string): string {
  return WINDOW_LABEL_ABBREVIATIONS[label] ?? label;
}

export function footerBarStrip(args: {
  accounts: readonly AccountUsage[];
  mode: FooterBarsMode;
  displayMode: DisplayMode;
  nowMs: number;
}): FooterBarStrip {
  if (args.mode === "off") {
    return { rows: [], hiddenCount: 0 };
  }

  const rows: FooterBarRow[] = [];
  for (const account of args.accounts) {
    // A null session window means the account reported no windows at all.
    const session = sessionWindow(account);
    if (account.status !== "ok" || session === null) {
      continue;
    }
    const windows =
      args.mode === "window"
        ? account.windows
        : // One bar per account, and always the same window behind it: a row
          // labelled only with the account name has to mean one thing.
          [session];
    for (const usageWindow of windows) {
      const reset = formatResetHint(usageWindow.resetsAt, args.nowMs);
      rows.push({
        key: `${account.key}:${usageWindow.label}`,
        label: account.label,
        windowLabel: shortWindowLabel(usageWindow.label),
        displayLabel:
          args.mode === "account"
            ? account.label
            : shortWindowLabel(usageWindow.label),
        usedPercent: clampPercent(usageWindow.usedPercent),
        fillPercent: barPercent(usageWindow.usedPercent, args.displayMode),
        valueText: `${formatPercent(barPercent(usageWindow.usedPercent, args.displayMode))}%`,
        tone: severityOf(usageWindow.usedPercent),
        title: `${account.label} — ${usageWindow.label}: ${formatBarValue(usageWindow.usedPercent, args.displayMode)}${reset ? ` · ${reset}` : ""}`,
      });
    }
  }

  if (rows.length <= MAX_FOOTER_ROWS) {
    return { rows, hiddenCount: 0 };
  }
  // Over the cap, the busiest windows are the ones worth the space; account
  // order is preserved so bars do not jump around between refreshes.
  const kept = new Set(
    [...rows]
      .sort((left, right) => right.usedPercent - left.usedPercent)
      .slice(0, MAX_FOOTER_ROWS)
      .map((row) => row.key),
  );
  return {
    rows: rows.filter((row) => kept.has(row.key)),
    hiddenCount: rows.length - MAX_FOOTER_ROWS,
  };
}
