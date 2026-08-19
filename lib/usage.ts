// Pure usage domain: the shapes the backend produces and the frontend paints,
// plus the formatting rules both sides share. No BB or Node imports here, so
// this module is unit-testable and safe to import from app.tsx.

/** Providers with a subscription usage surface BB can read. */
export type ProviderKind = "claude" | "codex" | "cursor";

export const PROVIDER_KINDS: readonly ProviderKind[] = [
  "claude",
  "codex",
  "cursor",
];

export const PROVIDER_LABELS: Record<ProviderKind, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
};

/** Which number the bars carry. `used` is the default; `remaining` is opt-in. */
export type DisplayMode = "used" | "remaining";

/** Reported statuses, mirroring BB's own provider-usage vocabulary. */
export type UsageStatus =
  | "ok"
  | "not_installed"
  | "unauthenticated"
  | "expired"
  | "error";

export interface UsageWindow {
  /** Provider-supplied window name, e.g. "Current session", "Weekly limit". */
  label: string;
  /** Always stored as percent USED; the display mode flips it at paint time. */
  usedPercent: number;
  /** ISO timestamp the window resets at, when the provider reports one. */
  resetsAt: string | null;
  /** Spend-based windows also carry their money figures. */
  cost?: { usedUsdCents: number; limitUsdCents: number };
}

/**
 * The window every provider reports for its short rolling budget. BB's own
 * probe and this plugin's normalizers both emit this exact label, so it is a
 * shared name rather than a per-provider guess.
 */
export const SESSION_WINDOW_LABEL = "Current session";

/**
 * One account's usage. `default` accounts are the ones the provider's own
 * harness (Codex CLI, Claude Code, Cursor) is signed into on a BB machine;
 * `custom` accounts are the extra ones the user connected in this plugin.
 */
export interface AccountUsage {
  /** Stable across refreshes: `default:<hostId>:<kind>` or `custom:<id>`. */
  key: string;
  source: "default" | "custom";
  kind: ProviderKind;
  /** Row title: the harness name for defaults, the user's label for extras. */
  label: string;
  hostId: string | null;
  hostName: string | null;
  accountEmail: string | null;
  planLabel: string | null;
  status: UsageStatus;
  /** Present for `error`; the reason to show instead of bars. */
  message: string | null;
  windows: UsageWindow[];
  /** Epoch ms of the sample these windows came from. */
  fetchedAt: number;
}

/** A window's own reading of "this is fine" vs "this is nearly gone". */
export type UsageSeverity = "normal" | "warning" | "critical";

export const WARNING_USED_PERCENT = 75;
export const CRITICAL_USED_PERCENT = 90;

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, value));
}

export function severityOf(usedPercent: number): UsageSeverity {
  const used = clampPercent(usedPercent);
  if (used >= CRITICAL_USED_PERCENT) {
    return "critical";
  }
  if (used >= WARNING_USED_PERCENT) {
    return "warning";
  }
  return "normal";
}

/** The number the bar fills to, in the user's chosen reading. */
export function barPercent(usedPercent: number, mode: DisplayMode): number {
  const used = clampPercent(usedPercent);
  return mode === "remaining" ? 100 - used : used;
}

/** Percent text without trailing noise: 7, 7.5, 100. */
export function formatPercent(value: number): string {
  const clamped = clampPercent(value);
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
}

/** The bar's own label, e.g. `7% used` or `93% remaining`. */
export function formatBarValue(usedPercent: number, mode: DisplayMode): string {
  return `${formatPercent(barPercent(usedPercent, mode))}% ${mode === "remaining" ? "remaining" : "used"}`;
}

/** `Resets in 3h 20m`, or null when the provider reported no reset time. */
export function formatResetHint(
  resetsAt: string | null,
  nowMs: number,
): string | null {
  if (!resetsAt) {
    return null;
  }
  const resetMs = Date.parse(resetsAt);
  if (Number.isNaN(resetMs)) {
    return null;
  }
  const deltaMinutes = Math.round((resetMs - nowMs) / 60_000);
  if (deltaMinutes <= 0) {
    return "Resets now";
  }
  if (deltaMinutes < 60) {
    return `Resets in ${deltaMinutes}m`;
  }
  const hours = Math.floor(deltaMinutes / 60);
  if (hours < 24) {
    const minutes = deltaMinutes % 60;
    return minutes === 0
      ? `Resets in ${hours}h`
      : `Resets in ${hours}h ${minutes}m`;
  }
  const days = Math.floor(hours / 24);
  const remainderHours = hours % 24;
  return remainderHours === 0
    ? `Resets in ${days}d`
    : `Resets in ${days}d ${remainderHours}h`;
}

/**
 * The window that speaks for an account in a single bar: its session window, or
 * its first when the provider reports none — Cursor has only a billing-cycle
 * total, and that is the truest "right now" it offers.
 *
 * Deliberately not "whichever window is closest to running out". That made one
 * unlabelled bar mean a different window per account, so a footer row could
 * report a weekly limit while reading as the account's live usage.
 */
export function sessionWindow(account: AccountUsage): UsageWindow | null {
  return (
    account.windows.find((window) => window.label === SESSION_WINDOW_LABEL) ??
    account.windows[0] ??
    null
  );
}

/**
 * The single worst window across every connected account — what a one-line
 * summary should report.
 */
export function peakWindow(
  accounts: readonly AccountUsage[],
): { account: AccountUsage; window: UsageWindow } | null {
  let peak: { account: AccountUsage; window: UsageWindow } | null = null;
  for (const account of accounts) {
    for (const window of account.windows) {
      if (peak === null || window.usedPercent > peak.window.usedPercent) {
        peak = { account, window };
      }
    }
  }
  return peak;
}

/** One-line status for the CLI and the section header. */
export function summarize(
  accounts: readonly AccountUsage[],
  mode: DisplayMode,
): string {
  const connected = accounts.filter((account) => account.status === "ok");
  if (connected.length === 0) {
    return accounts.length === 0
      ? "No provider accounts connected."
      : "No provider account is reporting usage.";
  }
  const peak = peakWindow(connected);
  if (!peak) {
    return `${connected.length} account${connected.length === 1 ? "" : "s"} connected, no usage windows reported.`;
  }
  return `${peak.account.label} — ${peak.window.label}: ${formatBarValue(peak.window.usedPercent, mode)}`;
}

export function statusLabel(account: AccountUsage): string {
  switch (account.status) {
    case "ok":
      return "Connected";
    case "not_installed":
      return "CLI not installed";
    case "unauthenticated":
      return "Not signed in";
    case "expired":
      return "Session expired";
    case "error":
      return account.message ?? "Unavailable";
  }
}

/**
 * What to do about a row that is not reporting. A `custom` account was
 * connected here, so this plugin can sign it in again; a `default` row is the
 * machine's own harness session, which only that machine's CLI should touch.
 */
export function statusHint(account: AccountUsage): string | null {
  if (account.status === "ok") {
    return null;
  }
  if (account.status === "error") {
    // The probe's own message is more specific than anything generic here, and
    // the row already prints it.
    return null;
  }
  if (account.source === "default") {
    return account.status === "not_installed"
      ? "This provider's CLI is not installed on that machine."
      : `Sign in again with the ${PROVIDER_LABELS[account.kind]} CLI on ${account.hostName ?? "that machine"}.`;
  }
  return account.status === "expired"
    ? "This account's sign-in has aged out and could not be renewed automatically."
    : "This account is no longer signed in.";
}

/**
 * Whether a row belongs on screen.
 *
 * An account connected in this plugin always shows, whatever it is reporting:
 * hiding it strands the record, since removing or re-authenticating it are
 * things only its own row offers. A harness row that has *lost* a working
 * session (`expired`, or a probe that errored) also shows, because that is a
 * change worth surfacing rather than a row quietly going missing.
 *
 * The setting keeps its original job: hiding providers that were never signed
 * in here, where there is nothing to report and nothing was lost.
 */
export function isAccountVisible(
  account: AccountUsage,
  showDisconnected: boolean,
): boolean {
  return (
    showDisconnected ||
    account.source === "custom" ||
    account.status === "ok" ||
    account.status === "expired" ||
    account.status === "error"
  );
}

/** Defaults first, then customs; both alphabetical by label within a host. */
export function sortAccounts(accounts: AccountUsage[]): AccountUsage[] {
  return [...accounts].sort((left, right) => {
    if (left.source !== right.source) {
      return left.source === "default" ? -1 : 1;
    }
    const hostCompare = (left.hostName ?? "").localeCompare(
      right.hostName ?? "",
    );
    if (hostCompare !== 0) {
      return hostCompare;
    }
    return left.label.localeCompare(right.label);
  });
}
