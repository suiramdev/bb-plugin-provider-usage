// Pure normalization of each provider's usage response into UsageWindow rows.
//
// Window labels, percentages, and reset timestamps follow the same rules BB's
// own host daemon applies to the harness-detected accounts, so a connected
// extra account reads identically to a default one.
import { z } from "zod";
import {
  SESSION_WINDOW_LABEL,
  clampPercent,
  type UsageStatus,
  type UsageWindow,
} from "./usage";

export interface ProbeResult {
  status: UsageStatus;
  planLabel: string | null;
  accountEmail: string | null;
  message: string | null;
  windows: UsageWindow[];
}

const WEEKLY_WINDOW_SECONDS = 604_800;

const codexWindowSchema = z.object({
  used_percent: z.number(),
  reset_at: z.number().nullish(),
  limit_window_seconds: z.number().nullish(),
});

const codexUsageSchema = z.object({
  plan_type: z.string().nullish(),
  rate_limit: z
    .object({
      primary_window: codexWindowSchema.nullish(),
      secondary_window: codexWindowSchema.nullish(),
    })
    .nullish(),
});

const claudeWindowSchema = z.object({
  utilization: z.number().nullish(),
  resets_at: z.string().nullish(),
});

const claudeScopedLimitSchema = z.looseObject({
  kind: z.string(),
  scope: z
    .object({
      model: z.object({ display_name: z.string().nullish() }).nullish(),
      surface: z.null().optional(),
    })
    .nullish(),
  percent: z.number().nullish(),
  resets_at: z.string().nullish(),
});

const claudeUsageSchema = z.looseObject({
  five_hour: claudeWindowSchema.nullish(),
  seven_day: claudeWindowSchema.nullish(),
  limits: z
    .array(claudeScopedLimitSchema.nullable().catch(null))
    .nullish()
    .catch([]),
});

const cursorIntegerSchema = z
  .union([
    z.number().int().nonnegative(),
    z.string().regex(/^\d+$/u).transform(Number),
  ])
  .refine(Number.isSafeInteger);

const cursorUsageSchema = z.looseObject({
  billingCycleEnd: cursorIntegerSchema.nullish(),
  // Connect's JSON encoding omits scalar zero values.
  planUsage: z
    .object({ totalPercentUsed: z.number().nonnegative().default(0) })
    .nullish(),
  spendLimitUsage: z
    .object({
      overallLimit: cursorIntegerSchema.nullish(),
      overallUsed: cursorIntegerSchema.nullish(),
      individualLimit: cursorIntegerSchema.nullish(),
      individualUsed: cursorIntegerSchema.nullish(),
      pooledLimit: cursorIntegerSchema.nullish(),
      pooledUsed: cursorIntegerSchema.nullish(),
    })
    .nullish(),
});

const cursorPlanSchema = z.looseObject({
  planInfo: z.object({ planName: z.string().min(1) }).nullish(),
});

const CODEX_PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  education: "Education",
  edu: "Education",
  enterprise: "Enterprise",
};

export function codexPlanLabel(planType: string | null | undefined): string | null {
  if (!planType) {
    return null;
  }
  return (
    CODEX_PLAN_LABELS[planType] ??
    planType.charAt(0).toUpperCase() + planType.slice(1)
  );
}

function isoFromEpochSeconds(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds)) {
    return null;
  }
  return new Date(seconds * 1000).toISOString();
}

function isoFromEpochMilliseconds(
  milliseconds: number | null | undefined,
): string | null {
  if (milliseconds == null || !Number.isFinite(milliseconds)) {
    return null;
  }
  return new Date(milliseconds).toISOString();
}

function normalizedIso(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

function malformed(provider: string): ProbeResult {
  return {
    status: "error",
    planLabel: null,
    accountEmail: null,
    message: `${provider} usage response was malformed.`,
    windows: [],
  };
}

export function normalizeCodexUsage(
  raw: unknown,
  accountEmail: string | null,
): ProbeResult {
  const parsed = codexUsageSchema.safeParse(raw);
  if (!parsed.success) {
    return malformed("Codex");
  }
  const windows: UsageWindow[] = [];
  const rateLimit = parsed.data.rate_limit;
  for (const [window, fallbackLabel] of [
    [rateLimit?.primary_window, SESSION_WINDOW_LABEL],
    [rateLimit?.secondary_window, "Weekly limit"],
  ] as const) {
    if (!window) {
      continue;
    }
    windows.push({
      label:
        window.limit_window_seconds === WEEKLY_WINDOW_SECONDS
          ? "Weekly limit"
          : fallbackLabel,
      usedPercent: clampPercent(window.used_percent),
      resetsAt: isoFromEpochSeconds(window.reset_at),
    });
  }
  return {
    status: "ok",
    planLabel: codexPlanLabel(parsed.data.plan_type),
    accountEmail,
    message: null,
    windows,
  };
}

export function normalizeClaudeUsage(
  raw: unknown,
  planLabel: string | null,
  accountEmail: string | null,
): ProbeResult {
  const parsed = claudeUsageSchema.safeParse(raw);
  if (!parsed.success) {
    return malformed("Claude");
  }
  const windows: UsageWindow[] = [];
  for (const [window, label] of [
    [parsed.data.five_hour, SESSION_WINDOW_LABEL],
    [parsed.data.seven_day, "Weekly limit"],
  ] as const) {
    if (!window || window.utilization == null) {
      continue;
    }
    windows.push({
      label,
      usedPercent: clampPercent(window.utilization),
      resetsAt: normalizedIso(window.resets_at),
    });
  }
  // `limits` repeats the aggregate rows and adds per-model weekly buckets; only
  // the model-scoped weekly rows carry anything the top-level fields lack.
  const seenLabels = new Set<string>();
  for (const limit of parsed.data.limits ?? []) {
    const label = limit?.scope?.model?.display_name;
    if (
      limit == null ||
      limit.kind !== "weekly_scoped" ||
      label == null ||
      limit.percent == null ||
      seenLabels.has(label.toLowerCase())
    ) {
      continue;
    }
    seenLabels.add(label.toLowerCase());
    windows.push({
      label,
      usedPercent: clampPercent(limit.percent),
      resetsAt: normalizedIso(limit.resets_at),
    });
  }
  return { status: "ok", planLabel, accountEmail, message: null, windows };
}

export function normalizeCursorUsage(
  rawUsage: unknown,
  rawPlan: unknown,
  accountEmail: string | null,
): ProbeResult {
  const usage = cursorUsageSchema.safeParse(rawUsage);
  if (!usage.success) {
    return malformed("Cursor");
  }
  const plan = cursorPlanSchema.safeParse(rawPlan);
  const resetsAt = isoFromEpochMilliseconds(usage.data.billingCycleEnd);
  const windows: UsageWindow[] = [];
  const planPercent = usage.data.planUsage?.totalPercentUsed;
  if (planPercent != null) {
    windows.push({
      label: "Plan usage",
      usedPercent: clampPercent(planPercent),
      resetsAt,
    });
  }
  const spend = usage.data.spendLimitUsage;
  const spendPair =
    spend?.overallLimit != null
      ? { limit: spend.overallLimit, used: spend.overallUsed ?? 0 }
      : spend?.individualLimit != null
        ? { limit: spend.individualLimit, used: spend.individualUsed ?? 0 }
        : spend?.pooledLimit != null
          ? { limit: spend.pooledLimit, used: spend.pooledUsed ?? 0 }
          : null;
  if (spendPair && spendPair.limit > 0) {
    windows.push({
      label: "On-demand spend",
      usedPercent: clampPercent((spendPair.used / spendPair.limit) * 100),
      resetsAt,
      cost: {
        usedUsdCents: spendPair.used,
        limitUsdCents: spendPair.limit,
      },
    });
  }
  return {
    status: "ok",
    planLabel: plan.success ? (plan.data.planInfo?.planName ?? null) : null,
    accountEmail,
    message: null,
    windows,
  };
}
