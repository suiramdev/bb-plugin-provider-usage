// bb-plugin-provider-usage — backend entry.
//
// Collects subscription usage for every AI provider account BB can see and
// serves it as percentage windows:
//
//   * Default accounts come from BB's own provider-usage probe
//     (`sdk.system.usageLimits`), which reads the credentials the official
//     harnesses already wrote — Codex CLI, Claude Code, Cursor — on every
//     connected machine.
//   * Extra accounts are connected in this plugin: a second profile directory
//     (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` / Cursor config), a macOS keychain
//     entry, or a pasted OAuth access token. Their usage is fetched from the
//     same provider endpoints and normalized into the same window shape.
//
// Tokens are read, never written: each harness owns its refresh token and
// rotates it on its own next run.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  CLAUDE_KEYCHAIN_SERVICE_PREFIX,
  CREDENTIAL_FILE_NAMES,
  claudeKeychainService,
  claudePlanLabel,
  codexAccessTokenExpiresAt,
  parseClaudeAccountEmail,
  parseClaudeCredentials,
  parseCodexAuth,
  parseCursorAuth,
  withRefreshedClaudeCredentials,
  withRefreshedCodexAuth,
} from "./lib/credentials";
import {
  CLAUDE_TOKEN_URLS,
  isExpired,
  parseRefreshResponse,
  refreshRequest,
  type RefreshedTokens,
} from "./lib/token-refresh";
import {
  normalizeClaudeUsage,
  normalizeCodexUsage,
  normalizeCursorUsage,
  type ProbeResult,
} from "./lib/normalize";
import {
  LOGIN_TERMINAL_COLUMNS,
  PROVIDER_LOGIN,
  loginShellCommand,
  parseLoginOutput,
  resolveLoginState,
  type LoginProgress,
  type LoginState,
} from "./lib/login";
import {
  PROVIDER_KINDS,
  PROVIDER_LABELS,
  isAccountVisible,
  sortAccounts,
  summarize,
  formatBarValue,
  formatResetHint,
  statusHint,
  statusLabel,
  type AccountUsage,
  type DisplayMode,
  type ProviderKind,
} from "./lib/usage";

const execFileAsync = promisify(execFile);

const USAGE_FETCH_TIMEOUT_MS = 15_000;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_OAUTH_BETA_HEADER = "oauth-2025-04-20";
const CLAUDE_USER_AGENT = "claude-code/2.1.0";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CURSOR_DASHBOARD_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService";
const CURSOR_KEYCHAIN_SERVICE = "cursor-access-token";
/** Isolated sign-in profiles live under the host's home, out of the way. */
const PROFILE_PARENT_DIRECTORY = ".bb-provider-usage";

const ACCOUNT_KEY_PREFIX = "account:";
const SNAPSHOT_KEY = "snapshot";
const REALTIME_CHANNEL = "usage";

// ---------------------------------------------------------------------------
// Stored accounts
// ---------------------------------------------------------------------------

const credentialSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("profile-dir"), path: z.string().min(1) })
    .strict(),
  z
    .object({ type: z.literal("keychain"), service: z.string().min(1) })
    .strict(),
  z
    .object({
      type: z.literal("token"),
      accessToken: z.string().min(1),
      accountId: z.string().min(1).nullable(),
    })
    .strict(),
]);

const providerKindSchema = z.enum(["claude", "codex", "cursor"]);

const storedAccountSchema = z
  .object({
    id: z.string().min(1),
    kind: providerKindSchema,
    label: z.string().min(1),
    /** null routes file reads to BB's primary host. */
    hostId: z.string().min(1).nullable(),
    credential: credentialSchema,
    createdAt: z.number(),
  })
  .strict();

type StoredAccount = z.infer<typeof storedAccountSchema>;

/** How a connected account's credentials are located. Shared with app.tsx. */
export type UsageCredential = z.infer<typeof credentialSchema>;

// ---------------------------------------------------------------------------
// RPC contract
// ---------------------------------------------------------------------------

const usageWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
  cost: z
    .object({ usedUsdCents: z.number(), limitUsdCents: z.number() })
    .optional(),
});

const accountUsageSchema = z.object({
  key: z.string(),
  source: z.enum(["default", "custom"]),
  kind: providerKindSchema,
  label: z.string(),
  hostId: z.string().nullable(),
  hostName: z.string().nullable(),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
  status: z.enum([
    "ok",
    "not_installed",
    "unauthenticated",
    "expired",
    "error",
  ]),
  message: z.string().nullable(),
  windows: z.array(usageWindowSchema),
  fetchedAt: z.number(),
});

const snapshotSchema = z.object({
  generatedAt: z.number(),
  displayMode: z.enum(["used", "remaining"]),
  showDisconnected: z.boolean(),
  /** What the sidebar footer strip draws, so page code needs no extra call. */
  footerBars: z.enum(["off", "account", "window"]),
  accounts: z.array(accountUsageSchema),
  connectedAccounts: z.array(
    z.object({
      id: z.string(),
      kind: providerKindSchema,
      label: z.string(),
      hostId: z.string().nullable(),
      credentialType: z.enum(["profile-dir", "keychain", "token"]),
      credentialHint: z.string(),
    }),
  ),
});

const candidateSchema = z.object({
  kind: providerKindSchema,
  label: z.string(),
  hostId: z.string().nullable(),
  hostName: z.string().nullable(),
  credential: credentialSchema,
  /** Already connected here, or already covered by the default row. */
  alreadyTracked: z.boolean(),
  detail: z.string(),
});

export const rpcContract = defineRpcContract({
  snapshot: {
    input: z.object({ refresh: z.boolean().optional() }).strict(),
    output: snapshotSchema,
  },
  discoverCandidates: {
    input: z.null(),
    output: z.object({ candidates: z.array(candidateSchema) }),
  },
  connectAccount: {
    input: z
      .object({
        kind: providerKindSchema,
        label: z.string().min(1).max(60),
        hostId: z.string().min(1).nullable(),
        credential: credentialSchema,
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
      error: z.string().nullable(),
      snapshot: snapshotSchema.nullable(),
    }),
  },
  disconnectAccount: {
    input: z.object({ id: z.string().min(1) }).strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  /** Writes this plugin's own presentation settings from its UI. */
  updateDisplay: {
    input: z
      .object({
        displayMode: z.enum(["used", "remaining"]).optional(),
        footerBars: z.enum(["off", "account", "window"]).optional(),
      })
      .strict(),
    output: z.object({ snapshot: snapshotSchema }),
  },
  /**
   * Starts the provider's own sign-in flow in an isolated profile directory.
   * The provider's CLI performs the OAuth exchange; this plugin only shows what
   * it prints and registers the credential it leaves behind.
   */
  beginLogin: {
    input: z
      .object({
        kind: providerKindSchema,
        label: z.string().min(1).max(60),
        hostId: z.string().min(1).nullable(),
      })
      .strict(),
    output: z.object({
      loginId: z.string(),
      profileDirectory: z.string(),
      summary: z.string(),
    }),
  },
  /**
   * The same sign-in, pointed at an account that is already connected. The
   * account keeps its id, its label, and its place in the list; only the
   * credential behind it is replaced, so a re-auth reads as the row recovering
   * rather than as a new account appearing beside a dead one.
   */
  beginReauth: {
    input: z.object({ accountId: z.string().min(1) }).strict(),
    output: z.object({
      loginId: z.string(),
      profileDirectory: z.string(),
      summary: z.string(),
    }),
  },
  loginStatus: {
    input: z.object({ loginId: z.string().min(1) }).strict(),
    output: z.object({
      state: z.enum([
        "starting",
        "awaiting-approval",
        "awaiting-code",
        "verifying",
        "connected",
        "failed",
      ]),
      /** Sign-in URL the CLI printed, once it has printed one. */
      url: z.string().nullable(),
      /** Device code to enter on the provider's site, when it uses one. */
      userCode: z.string().nullable(),
      message: z.string().nullable(),
      snapshot: snapshotSchema.nullable(),
    }),
  },
  /** Hands the browser's code back to a CLI that is waiting for it. */
  submitLoginCode: {
    input: z
      .object({ loginId: z.string().min(1), code: z.string().min(1).max(4096) })
      .strict(),
    output: z.object({ ok: z.boolean(), message: z.string().nullable() }),
  },
  cancelLogin: {
    input: z.object({ loginId: z.string().min(1) }).strict(),
    output: z.object({ cancelled: z.boolean() }),
  },
});

/** One collection of every tracked account, as the UI and CLI consume it. */
export type UsageSnapshot = z.infer<typeof snapshotSchema>;
/** A provider profile detected on a connected machine, offered for one-click connect. */
export type UsageCandidate = z.infer<typeof candidateSchema>;

// ---------------------------------------------------------------------------
// Provider fetches
// ---------------------------------------------------------------------------

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function probeError(message: string): ProbeResult {
  return {
    status: "error",
    planLabel: null,
    accountEmail: null,
    message,
    windows: [],
  };
}

async function fetchClaudeUsage(
  accessToken: string,
  planLabel: string | null,
  accountEmail: string | null,
): Promise<ProbeResult> {
  const response = await fetch(CLAUDE_USAGE_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "anthropic-beta": CLAUDE_OAUTH_BETA_HEADER,
      "User-Agent": CLAUDE_USER_AGENT,
    },
    signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
  });
  if (response.status === 401) {
    return {
      status: "expired",
      planLabel,
      accountEmail,
      message: null,
      windows: [],
    };
  }
  if (response.status === 429) {
    return {
      ...probeError(
        "Claude usage is rate limited right now. Try again shortly.",
      ),
      planLabel,
      accountEmail,
    };
  }
  if (!response.ok) {
    return {
      ...probeError(`Claude usage request failed (HTTP ${response.status}).`),
      planLabel,
      accountEmail,
    };
  }
  return normalizeClaudeUsage(await response.json(), planLabel, accountEmail);
}

async function fetchCodexUsage(
  accessToken: string,
  accountId: string | null,
  accountEmail: string | null,
  isFedramp: boolean,
): Promise<ProbeResult> {
  const headers = new Headers({
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    originator: "bb-plugin-provider-usage",
    "User-Agent": "bb-plugin-provider-usage",
  });
  if (accountId) {
    headers.set("chatgpt-account-id", accountId);
  }
  if (isFedramp) {
    headers.set("X-OpenAI-Fedramp", "true");
  }
  const response = await fetch(CODEX_USAGE_URL, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
  });
  if (response.status === 401) {
    return {
      status: "expired",
      planLabel: null,
      accountEmail,
      message: null,
      windows: [],
    };
  }
  if (
    response.status === 403 &&
    response.headers.get("cf-mitigated")?.toLowerCase() === "challenge"
  ) {
    return probeError(
      "ChatGPT answered with a Cloudflare challenge. Open chatgpt.com in a browser on this machine, then refresh.",
    );
  }
  if (!response.ok) {
    return probeError(`Codex usage request failed (HTTP ${response.status}).`);
  }
  return normalizeCodexUsage(await response.json(), accountEmail);
}

async function fetchCursorDashboard(
  method: "GetCurrentPeriodUsage" | "GetPlanInfo",
  accessToken: string,
): Promise<Response> {
  // Cursor exposes no public individual-usage API; these are the authenticated
  // Connect RPCs its own CLI dashboard calls.
  return fetch(`${CURSOR_DASHBOARD_URL}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-cursor-client-type": "cli",
      "x-cursor-client-version": "cli-bb-plugin-provider-usage",
    },
    body: "{}",
    signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
  });
}

async function fetchCursorUsage(accessToken: string): Promise<ProbeResult> {
  const [usageResponse, planResponse] = await Promise.all([
    fetchCursorDashboard("GetCurrentPeriodUsage", accessToken),
    fetchCursorDashboard("GetPlanInfo", accessToken),
  ]);
  if (usageResponse.status === 401 || planResponse.status === 401) {
    return {
      status: "expired",
      planLabel: null,
      accountEmail: null,
      message: null,
      windows: [],
    };
  }
  if (!usageResponse.ok) {
    return probeError(
      `Cursor usage request failed (HTTP ${usageResponse.status}).`,
    );
  }
  const rawPlan: unknown = planResponse.ok ? await planResponse.json() : {};
  return normalizeCursorUsage(await usageResponse.json(), rawPlan, null);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    displayMode: {
      type: "select",
      label: "Bar values",
      description:
        "Bars report percent used by default. Switch to remaining to read what is still left in each window.",
      options: ["used", "remaining"],
      default: "used",
    },
    footerBars: {
      type: "select",
      label: "Sidebar footer bars",
      description:
        "Draw usage bars in the app sidebar footer: one per account, one per window, or none.",
      options: ["account", "window", "off"],
      default: "account",
    },
    refreshMinutes: {
      type: "select",
      label: "Refresh interval",
      description: "How often usage is re-read from the providers.",
      options: ["2", "5", "15", "60"],
      default: "5",
    },
    showDisconnected: {
      type: "boolean",
      label: "Show unavailable accounts",
      description:
        "List providers that are installed but not signed in, instead of hiding them.",
      default: false,
    },
  });

  // -------------------------------------------------------------------------
  // Credential material
  // -------------------------------------------------------------------------

  async function readHostFile(
    filePath: string,
    hostId: string | null,
  ): Promise<string | null> {
    try {
      const file = await bb.sdk.files.read(
        hostId === null ? { path: filePath } : { path: filePath, hostId },
      );
      return file.contentEncoding === "base64"
        ? Buffer.from(file.content, "base64").toString("utf8")
        : file.content;
    } catch {
      return null;
    }
  }

  /** macOS keychain read; only ever the BB server's own machine. */
  async function readKeychainSecret(service: string): Promise<string | null> {
    if (process.platform !== "darwin") {
      return null;
    }
    for (const args of [
      [
        "find-generic-password",
        "-s",
        service,
        "-a",
        process.env.USER ?? "",
        "-w",
      ],
      ["find-generic-password", "-s", service, "-w"],
    ]) {
      try {
        const { stdout } = await execFileAsync("security", args, {
          timeout: 10_000,
        });
        const trimmed = stdout.trim();
        if (trimmed.length > 0) {
          return trimmed;
        }
      } catch {
        // Try the next lookup shape.
      }
    }
    return null;
  }

  /**
   * True when an account's files live on the machine running the BB server —
   * the only machine whose keychain this plugin can read. `null` already means
   * that machine; an explicit id has to match BB's primary host.
   */
  async function isServerHost(hostId: string | null): Promise<boolean> {
    if (hostId === null) {
      return true;
    }
    try {
      return (await bb.sdk.system.config()).primaryHostId === hostId;
    } catch {
      return false;
    }
  }

  function credentialFilePath(kind: ProviderKind, directory: string): string {
    const separator = directory.includes("\\") ? "\\" : "/";
    const trimmed = directory.endsWith(separator)
      ? directory.slice(0, -1)
      : directory;
    return `${trimmed}${separator}${CREDENTIAL_FILE_NAMES[kind]}`;
  }

  async function readCredentialPayload(
    account: StoredAccount,
  ): Promise<{ raw: string | null; directory: string | null }> {
    const credential = account.credential;
    if (credential.type === "token") {
      return { raw: null, directory: null };
    }
    if (credential.type === "keychain") {
      return {
        raw: await readKeychainSecret(credential.service),
        directory: null,
      };
    }
    const raw = await readHostFile(
      credentialFilePath(account.kind, credential.path),
      account.hostId,
    );
    return { raw, directory: credential.path };
  }

  /** `~/.claude`, the profile Claude Code uses when CLAUDE_CONFIG_DIR is unset. */
  function isDefaultClaudeProfile(directory: string): boolean {
    return /[\\/]\.claude[\\/]?$/u.test(directory);
  }

  /**
   * Claude keeps the signed-in email in its config file: `<dir>/.claude.json`
   * for an explicit `CLAUDE_CONFIG_DIR`, but `~/.claude.json` — beside the
   * directory, not inside it — for the default profile.
   */
  async function readClaudeEmail(
    directory: string | null,
    hostId: string | null,
  ): Promise<string | null> {
    if (directory === null) {
      return null;
    }
    const separator = directory.includes("\\") ? "\\" : "/";
    const parent = directory.slice(0, directory.lastIndexOf(separator));
    const inside = `${directory}${separator}.claude.json`;
    const beside =
      parent.length > 0 ? `${parent}${separator}.claude.json` : null;
    const order = isDefaultClaudeProfile(directory)
      ? [beside, inside]
      : [inside, beside];
    for (const candidate of order) {
      if (candidate === null) {
        continue;
      }
      const raw = await readHostFile(candidate, hostId);
      const email = raw === null ? null : parseClaudeAccountEmail(raw);
      if (email) {
        return email;
      }
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Probing a connected account
  // -------------------------------------------------------------------------

  /**
   * Keychain entries are not always JSON: Claude Code stores a credential
   * document, while token-only entries (Cursor's, or one a user created) hold
   * the bare access token. A non-JSON payload is therefore used as the token.
   */
  function rawKeychainToken(
    credential: UsageCredential,
    raw: string,
  ): string | null {
    return credential.type === "keychain" && !raw.trimStart().startsWith("{")
      ? raw.trim()
      : null;
  }

  /**
   * Where a credential was read from, so a renewed one can be put back exactly
   * there. Claude on macOS keeps the live copy in the keychain and the file
   * beside it goes stale, so the two are not interchangeable.
   */
  type CredentialLocation =
    | { type: "file"; path: string; hostId: string | null }
    | { type: "keychain"; service: string };

  interface CredentialCandidate {
    raw: string;
    location: CredentialLocation;
  }

  /**
   * Where a Claude profile's live token could be, best first. On macOS the
   * profile's `.credentials.json` is at most a stale copy of what the keychain
   * holds, so the keychain is read the way the harness reads it, instead of
   * reporting a live account as expired. The default profile predates the
   * per-profile naming and still answers to the bare service name.
   */
  async function claudeCredentialCandidates(
    account: StoredAccount,
    payload: { raw: string | null; directory: string | null },
  ): Promise<CredentialCandidate[]> {
    const directory = payload.directory;
    const services =
      directory === null || !(await isServerHost(account.hostId))
        ? []
        : isDefaultClaudeProfile(directory)
          ? [CLAUDE_KEYCHAIN_SERVICE_PREFIX, claudeKeychainService(directory)]
          : [claudeKeychainService(directory)];
    const fromKeychain = await Promise.all(
      services.map(async (service): Promise<CredentialCandidate | null> => {
        const raw = await readKeychainSecret(service);
        return raw === null
          ? null
          : { raw, location: { type: "keychain", service } };
      }),
    );
    const fromFile: CredentialCandidate | null =
      payload.raw === null || directory === null
        ? null
        : {
            raw: payload.raw,
            location: {
              type: "file",
              path: credentialFilePath("claude", directory),
              hostId: account.hostId,
            },
          };
    return [...fromKeychain, fromFile].filter(
      (candidate): candidate is CredentialCandidate => candidate !== null,
    );
  }

  // -------------------------------------------------------------------------
  // Renewing a token this plugin owns
  // -------------------------------------------------------------------------

  /**
   * Puts a renewed credential back where it was read from.
   *
   * Only ever called for a profile this plugin created, which is checked by the
   * caller: every other credential belongs to the harness that wrote it.
   */
  async function writeCredentialMaterial(
    location: CredentialLocation,
    content: string,
  ): Promise<boolean> {
    try {
      if (location.type === "file") {
        // Tokens, so the same permissions the harnesses use. `null` already
        // means BB's primary host, which the args omit rather than name.
        const write = { path: location.path, content, mode: 0o600 };
        await bb.sdk.files.write(
          location.hostId === null
            ? write
            : { ...write, hostId: location.hostId },
        );
        return true;
      }
      // `-U` updates the entry in place rather than failing on a duplicate.
      // The secret goes on argv, which is what every tool driving `security`
      // does; it is briefly visible to a process listing on this machine, which
      // already holds the credential this is renewing.
      await execFileAsync(
        "security",
        [
          "add-generic-password",
          "-U",
          "-s",
          location.service,
          "-a",
          process.env.USER ?? "",
          "-w",
          content,
        ],
        { timeout: 10_000 },
      );
      return true;
    } catch (error) {
      bb.log.warn(
        `could not store the renewed credential: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  /**
   * Trades a refresh token for a fresh access token at the provider's own OAuth
   * endpoint. Anthropic moved hosts and still serves tokens minted before the
   * move on the old one, so its endpoints are tried in turn.
   */
  async function requestRefreshedTokens(
    kind: "claude" | "codex",
    refreshToken: string,
  ): Promise<RefreshedTokens | null> {
    const attempts = kind === "claude" ? CLAUDE_TOKEN_URLS.length : 1;
    for (let index = 0; index < attempts; index += 1) {
      const request = refreshRequest(kind, refreshToken, index);
      try {
        const response = await fetch(request.url, {
          method: "POST",
          headers: { ...request.headers, Accept: "application/json" },
          body: request.body,
          signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
          bb.log.warn(
            `${kind} token refresh rejected by ${request.url} (HTTP ${response.status})`,
          );
          continue;
        }
        const tokens = parseRefreshResponse(
          await response.json(),
          refreshToken,
          Date.now(),
        );
        if (tokens !== null) {
          return tokens;
        }
      } catch (error) {
        bb.log.warn(`${kind} token refresh failed: ${errorMessage(error)}`);
      }
    }
    return null;
  }

  /**
   * Renews an aged-out token, but only inside a profile this plugin created for
   * one of its own sign-ins.
   *
   * That restriction is the whole point. A harness's profile belongs to the tool
   * that wrote it, and these providers rotate the refresh token on every use, so
   * renewing one here would invalidate the copy Claude Code or the Codex CLI
   * still holds and sign that tool out. Those accounts report `expired` instead
   * and offer a re-auth. This plugin's own profiles have no such owner: nothing
   * else will ever renew them, so without this they go quiet within hours.
   *
   * The new token is stored before it is used — both providers invalidate the
   * old refresh token immediately, so one that is not persisted is one the next
   * refresh cannot use.
   */
  async function renewOwnedCredential(args: {
    account: StoredAccount;
    kind: "claude" | "codex";
    refreshToken: string | null;
    candidate: CredentialCandidate;
  }): Promise<RefreshedTokens | null> {
    if (
      args.refreshToken === null ||
      !isPluginOwnedProfile(args.account.credential)
    ) {
      return null;
    }
    const tokens = await requestRefreshedTokens(args.kind, args.refreshToken);
    if (tokens === null) {
      return null;
    }
    const updated =
      args.kind === "claude"
        ? withRefreshedClaudeCredentials(args.candidate.raw, tokens)
        : withRefreshedCodexAuth(args.candidate.raw, tokens, new Date());
    if (updated === null) {
      bb.log.warn(
        "renewed a token but its credential file could not be rewritten",
      );
      return null;
    }
    if (!(await writeCredentialMaterial(args.candidate.location, updated))) {
      // The rotated refresh token could not be stored, so using the access
      // token now would strand the account on the next refresh.
      return null;
    }
    bb.log.info(`renewed the ${args.kind} token for ${args.account.label}`);
    return tokens;
  }

  async function probeClaude(
    account: StoredAccount,
    payload: { raw: string | null; directory: string | null },
  ): Promise<ProbeResult> {
    let accessToken: string | null = null;
    let planLabel: string | null = null;
    let expiredPlanLabel: string | null = null;

    if (account.credential.type === "token") {
      accessToken = account.credential.accessToken;
    } else {
      const candidates = await claudeCredentialCandidates(account, payload);
      if (candidates.length === 0) {
        return probeError("No Claude credentials found for this account.");
      }
      for (const candidate of candidates) {
        const credential = parseClaudeCredentials(candidate.raw);
        if (!credential) {
          const bare = rawKeychainToken(account.credential, candidate.raw);
          if (bare) {
            accessToken = bare;
            break;
          }
          continue;
        }
        if (isExpired(credential.expiresAt, Date.now())) {
          // Renewable only inside a profile this plugin owns. Claude Code owns
          // its own, and refreshes it on its next run.
          const renewed = await renewOwnedCredential({
            account,
            kind: "claude",
            refreshToken: credential.refreshToken,
            candidate,
          });
          if (renewed === null) {
            expiredPlanLabel ??= claudePlanLabel(credential);
            continue;
          }
          accessToken = renewed.accessToken;
          planLabel = claudePlanLabel(credential);
          break;
        }
        accessToken = credential.accessToken;
        planLabel = claudePlanLabel(credential);
        break;
      }
      if (accessToken === null) {
        return expiredPlanLabel === null
          ? probeError("Claude credentials could not be parsed.")
          : {
              status: "expired",
              planLabel: expiredPlanLabel,
              accountEmail: null,
              message: null,
              windows: [],
            };
      }
    }
    const accountEmail = await readClaudeEmail(
      payload.directory,
      account.hostId,
    );
    return fetchClaudeUsage(accessToken, planLabel, accountEmail);
  }

  async function probeCodex(
    account: StoredAccount,
    payload: { raw: string | null; directory: string | null },
  ): Promise<ProbeResult> {
    if (account.credential.type === "token") {
      return fetchCodexUsage(
        account.credential.accessToken,
        account.credential.accountId,
        null,
        false,
      );
    }
    if (payload.raw === null) {
      return probeError("No Codex credentials found for this account.");
    }
    const credential = parseCodexAuth(payload.raw);
    if (!credential) {
      const bare = rawKeychainToken(account.credential, payload.raw);
      return bare
        ? fetchCodexUsage(bare, null, null, false)
        : probeError("Codex credentials could not be parsed.");
    }
    if (credential.mode === "apiKey") {
      return probeError(
        "This Codex account signs in with an API key, which has no subscription limits.",
      );
    }

    // `auth.json` records no expiry of its own, so the token's `exp` claim is
    // what says whether it is still good.
    let accessToken = credential.accessToken;
    if (
      payload.directory !== null &&
      isExpired(codexAccessTokenExpiresAt(accessToken), Date.now())
    ) {
      const renewed = await renewOwnedCredential({
        account,
        kind: "codex",
        refreshToken: credential.refreshToken,
        candidate: {
          raw: payload.raw,
          location: {
            type: "file",
            path: credentialFilePath("codex", payload.directory),
            hostId: account.hostId,
          },
        },
      });
      if (renewed !== null) {
        accessToken = renewed.accessToken;
      }
    }

    return fetchCodexUsage(
      accessToken,
      credential.accountId,
      credential.accountEmail,
      credential.isFedramp,
    );
  }

  async function probeCursor(
    account: StoredAccount,
    payload: { raw: string | null },
  ): Promise<ProbeResult> {
    if (account.credential.type === "token") {
      return fetchCursorUsage(account.credential.accessToken);
    }
    if (payload.raw === null) {
      return probeError("No Cursor credentials found for this account.");
    }
    const accessToken =
      parseCursorAuth(payload.raw)?.accessToken ??
      rawKeychainToken(account.credential, payload.raw);
    if (accessToken === null) {
      return probeError("Cursor credentials could not be parsed.");
    }
    return fetchCursorUsage(accessToken);
  }

  async function probeAccount(account: StoredAccount): Promise<ProbeResult> {
    try {
      const payload = await readCredentialPayload(account);
      switch (account.kind) {
        case "claude":
          return await probeClaude(account, payload);
        case "codex":
          return await probeCodex(account, payload);
        case "cursor":
          return await probeCursor(account, payload);
      }
    } catch (error) {
      return probeError(errorMessage(error));
    }
  }

  // -------------------------------------------------------------------------
  // Account store
  // -------------------------------------------------------------------------

  async function listStoredAccounts(): Promise<StoredAccount[]> {
    const keys = await bb.storage.kv.list(ACCOUNT_KEY_PREFIX);
    const accounts: StoredAccount[] = [];
    for (const key of keys) {
      const stored = await bb.storage.kv.get<unknown>(key);
      const parsed = storedAccountSchema.safeParse(stored);
      if (parsed.success) {
        accounts.push(parsed.data);
      } else {
        bb.log.warn(`dropping unreadable account record ${key}`);
      }
    }
    return accounts.sort((left, right) => left.createdAt - right.createdAt);
  }

  function credentialHint(credential: UsageCredential): string {
    switch (credential.type) {
      case "profile-dir":
        return credential.path;
      case "keychain":
        return `keychain: ${credential.service}`;
      case "token":
        // Never return token material to the frontend or the CLI.
        return `pasted token …${credential.accessToken.slice(-4)}`;
    }
  }

  interface ConnectRequest {
    kind: ProviderKind;
    label: string;
    hostId: string | null;
    credential: UsageCredential;
  }

  interface ConnectOutcome {
    ok: boolean;
    error: string | null;
    accountId: string | null;
    status: ProbeResult["status"] | null;
  }

  /**
   * The one path that stores an account, shared by the UI, the CLI, and the
   * sign-in flows. A credential is probed first: one that cannot report usage is
   * a configuration mistake to surface now, not a broken row to store.
   */
  async function connectStoredAccount(
    request: ConnectRequest,
  ): Promise<ConnectOutcome> {
    const account: StoredAccount = {
      id: `acct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      kind: request.kind,
      label: request.label,
      hostId: request.hostId,
      credential: request.credential,
      createdAt: Date.now(),
    };
    const probe = await probeAccount(account);
    if (probe.status === "error") {
      return { ok: false, error: probe.message, accountId: null, status: null };
    }
    await bb.storage.kv.set(`${ACCOUNT_KEY_PREFIX}${account.id}`, account);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "connected" });
    return {
      ok: true,
      error: null,
      accountId: account.id,
      status: probe.status,
    };
  }

  /**
   * True for an isolated profile this plugin created for one of its own
   * sign-ins. Only these are ever deleted or written to: everything else is a
   * harness's own directory, which this plugin only reads.
   */
  function isPluginOwnedProfile(credential: UsageCredential): boolean {
    return (
      credential.type === "profile-dir" &&
      credential.path.split(/[\\/]/u).includes(PROFILE_PARENT_DIRECTORY)
    );
  }

  interface ReauthOutcome {
    ok: boolean;
    error: string | null;
    status: ProbeResult["status"] | null;
    /** The profile the account just stopped using, when it is ours to remove. */
    staleProfile: { path: string; hostId: string | null } | null;
  }

  /**
   * Points an account that is already connected at a freshly signed-in
   * credential. The record keeps its id, label, and creation time, so the row
   * recovers in place rather than being replaced by a second row beside a dead
   * one — which is what disconnect-then-reconnect would leave behind.
   */
  async function reauthStoredAccount(
    accountId: string,
    credential: UsageCredential,
    hostId: string,
  ): Promise<ReauthOutcome> {
    const stored = await listStoredAccounts();
    const existing = stored.find((account) => account.id === accountId);
    if (!existing) {
      return {
        ok: false,
        error: "That account is no longer connected.",
        status: null,
        staleProfile: null,
      };
    }
    const updated: StoredAccount = { ...existing, credential, hostId };
    const probe = await probeAccount(updated);
    if (probe.status === "error") {
      return {
        ok: false,
        error: probe.message,
        status: null,
        staleProfile: null,
      };
    }
    await bb.storage.kv.set(`${ACCOUNT_KEY_PREFIX}${updated.id}`, updated);
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "reauthenticated" });

    const previous = existing.credential;
    // Only a profile this plugin made, that the account has actually stopped
    // using, and that no other account still points at.
    const stale =
      isPluginOwnedProfile(previous) &&
      previous.type === "profile-dir" &&
      !(
        credential.type === "profile-dir" && credential.path === previous.path
      ) &&
      !stored.some(
        (account) =>
          account.id !== accountId &&
          account.credential.type === "profile-dir" &&
          account.credential.path === previous.path,
      )
        ? { path: previous.path, hostId: existing.hostId }
        : null;

    return { ok: true, error: null, status: probe.status, staleProfile: stale };
  }

  // -------------------------------------------------------------------------
  // Collecting a snapshot
  // -------------------------------------------------------------------------

  /** BB's own probe of the accounts each official harness is signed into. */
  async function collectDefaultAccounts(now: number): Promise<AccountUsage[]> {
    const hosts = await bb.sdk.hosts.list();
    const online = hosts.filter((host) => host.status === "connected");
    const perHost = await Promise.all(
      online.map(async (host) => {
        try {
          const usage = await bb.sdk.system.usageLimits({ hostId: host.id });
          const byKind: Record<ProviderKind, (typeof usage)["codex"]> = {
            claude: usage.claudeCode,
            codex: usage.codex,
            cursor: usage.cursor,
          };
          return PROVIDER_KINDS.map((kind): AccountUsage => {
            const entry = byKind[kind];
            return {
              key: `default:${host.id}:${kind}`,
              source: "default",
              kind,
              label: PROVIDER_LABELS[kind],
              hostId: host.id,
              hostName: host.name,
              accountEmail:
                "accountEmail" in entry ? (entry.accountEmail ?? null) : null,
              planLabel:
                "planLabel" in entry ? (entry.planLabel ?? null) : null,
              status: entry.status,
              message: "message" in entry ? entry.message : null,
              windows: "windows" in entry ? entry.windows : [],
              fetchedAt: now,
            };
          });
        } catch (error) {
          bb.log.warn(
            `usage limits unavailable on host ${host.name}: ${errorMessage(error)}`,
          );
          return [];
        }
      }),
    );
    return perHost.flat();
  }

  async function collectCustomAccounts(now: number): Promise<AccountUsage[]> {
    const stored = await listStoredAccounts();
    const hosts = await bb.sdk.hosts.list();
    return Promise.all(
      stored.map(async (account): Promise<AccountUsage> => {
        const result = await probeAccount(account);
        return {
          key: `custom:${account.id}`,
          source: "custom",
          kind: account.kind,
          label: account.label,
          hostId: account.hostId,
          hostName:
            hosts.find((host) => host.id === account.hostId)?.name ?? null,
          accountEmail: result.accountEmail,
          planLabel: result.planLabel,
          status: result.status,
          message: result.message,
          windows: result.windows,
          fetchedAt: now,
        };
      }),
    );
  }

  /**
   * The presentation settings every snapshot carries, narrowed from the plain
   * strings a `select` descriptor stores.
   */
  async function displaySettings(): Promise<
    Pick<UsageSnapshot, "displayMode" | "showDisconnected" | "footerBars">
  > {
    const values = await settings.get();
    return {
      displayMode: values.displayMode === "remaining" ? "remaining" : "used",
      showDisconnected: values.showDisconnected,
      footerBars:
        values.footerBars === "off" || values.footerBars === "window"
          ? values.footerBars
          : "account",
    };
  }

  async function collectSnapshot(): Promise<UsageSnapshot> {
    const now = Date.now();
    const [display, defaults, customs, stored] = await Promise.all([
      displaySettings(),
      collectDefaultAccounts(now),
      collectCustomAccounts(now),
      listStoredAccounts(),
    ]);
    const snapshot: UsageSnapshot = {
      generatedAt: now,
      ...display,
      accounts: sortAccounts([...defaults, ...customs]),
      connectedAccounts: stored.map((account) => ({
        id: account.id,
        kind: account.kind,
        label: account.label,
        hostId: account.hostId,
        credentialType: account.credential.type,
        credentialHint: credentialHint(account.credential),
      })),
    };
    await bb.storage.kv.set(SNAPSHOT_KEY, snapshot);
    return snapshot;
  }

  /** Cached snapshot, re-reading the live presentation settings on top of it. */
  async function readSnapshot(): Promise<UsageSnapshot | null> {
    const cached = await bb.storage.kv.get<unknown>(SNAPSHOT_KEY);
    const parsed = snapshotSchema.safeParse(cached);
    if (!parsed.success) {
      return null;
    }
    return { ...parsed.data, ...(await displaySettings()) };
  }

  let inFlight: Promise<UsageSnapshot> | null = null;

  /** One collection at a time: the UI, the poller, and the CLI share it. */
  async function refreshSnapshot(): Promise<UsageSnapshot> {
    inFlight ??= collectSnapshot().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  // -------------------------------------------------------------------------
  // Discovering additional harness accounts
  // -------------------------------------------------------------------------

  /** The directory each harness uses by default, relative to a host's home. */
  const DEFAULT_PROFILE_DIRECTORIES: Record<ProviderKind, string> = {
    claude: ".claude",
    codex: ".codex",
    cursor: ".cursor",
  };

  /**
   * Provider profiles this plugin can reach: each harness's standard directory
   * on every connected host, plus the per-profile Claude keychain entries macOS
   * accumulates when a user signs into more than one account.
   *
   * BB's host listing APIs deliberately skip dot-entries, so directories are
   * probed by reading their credential file rather than enumerated. A profile
   * directory under a non-standard name is connected by typing its path.
   */
  async function discoverCandidates(): Promise<UsageCandidate[]> {
    const [hosts, stored] = await Promise.all([
      bb.sdk.hosts.list(),
      listStoredAccounts(),
    ]);
    const trackedServices = new Set(
      stored.flatMap((account) =>
        account.credential.type === "keychain"
          ? [account.credential.service]
          : [],
      ),
    );
    const candidates: UsageCandidate[] = [];

    for (const host of hosts.filter((entry) => entry.status === "connected")) {
      let home: string;
      try {
        // Only for its resolved home path; the entries omit dot-directories.
        home = (await bb.sdk.hosts.directory({ hostId: host.id })).directory;
      } catch (error) {
        bb.log.warn(
          `cannot resolve home on host ${host.name}: ${errorMessage(error)}`,
        );
        continue;
      }
      const separator = home.includes("\\") ? "\\" : "/";
      for (const kind of PROVIDER_KINDS) {
        const directory = `${home}${separator}${DEFAULT_PROFILE_DIRECTORIES[kind]}`;
        const raw = await readHostFile(
          credentialFilePath(kind, directory),
          host.id,
        );
        if (raw === null) {
          continue;
        }
        candidates.push({
          kind,
          label: `${PROVIDER_LABELS[kind]} (${DEFAULT_PROFILE_DIRECTORIES[kind]})`,
          hostId: host.id,
          hostName: host.name,
          credential: { type: "profile-dir", path: directory },
          // This is the harness's own default location, so BB's default row for
          // the host already reports it; connecting it would duplicate a row.
          alreadyTracked: true,
          detail: `${host.name}: ${directory} (harness default)`,
        });
      }
    }

    if (process.platform === "darwin") {
      for (const service of await listClaudeKeychainServices()) {
        candidates.push({
          kind: "claude",
          label: `Claude (${service.replace(`${CLAUDE_KEYCHAIN_SERVICE_PREFIX}-`, "")})`,
          hostId: null,
          hostName: null,
          credential: { type: "keychain", service },
          alreadyTracked:
            trackedServices.has(service) ||
            service === CLAUDE_KEYCHAIN_SERVICE_PREFIX,
          detail: `macOS keychain: ${service}`,
        });
      }
    }

    return candidates;
  }

  /** Claude Code writes one keychain entry per signed-in profile. */
  async function listClaudeKeychainServices(): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync("security", ["dump-keychain"], {
        timeout: 20_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const services = new Set<string>();
      for (const match of stdout.matchAll(/"svce"<blob>="([^"]*)"/gu)) {
        const service = match[1];
        if (service?.startsWith(CLAUDE_KEYCHAIN_SERVICE_PREFIX)) {
          services.add(service);
        }
      }
      return [...services].sort();
    } catch (error) {
      bb.log.warn(`keychain scan failed: ${errorMessage(error)}`);
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Provider sign-in
  // -------------------------------------------------------------------------

  interface PendingLogin {
    id: string;
    kind: ProviderKind;
    label: string;
    hostId: string;
    profileDirectory: string;
    terminalId: string;
    startedAt: number;
    settled: boolean;
    /**
     * Everything the terminal has printed, kept here rather than re-read on
     * demand: BB serves a session's output only while it runs, and the token
     * this flow is waiting for is printed moments before the CLI exits.
     */
    output: string;
    /** Cursor into the terminal's chunk stream, so each read is incremental. */
    nextSeq: number;
    /** The terminal is gone — closed by the user, or its session dropped. */
    terminalGone: boolean;
    /** How much output the last submitted code answered. */
    answeredOffset: number;
    /**
     * Set when this flow is renewing an account that is already connected,
     * rather than adding one. On success the stored record keeps its id and
     * label and only its credential changes.
     */
    reauthAccountId: string | null;
  }

  /**
   * Sign-ins in flight. Deliberately in memory: a login is a short interactive
   * exchange, and a reload closes its terminal rather than resuming a flow the
   * user can no longer see.
   */
  const pendingLogins = new Map<string, PendingLogin>();

  /** Terminals are host-explicit, so a login needs a real host id up front. */
  async function resolveLoginHostId(hostId: string | null): Promise<string> {
    if (hostId !== null) {
      return hostId;
    }
    const primary = (await bb.sdk.system.config()).primaryHostId;
    if (primary === null) {
      throw new Error(
        "No machine is connected to BB, so a sign-in cannot run.",
      );
    }
    return primary;
  }

  async function closeLoginTerminal(login: PendingLogin): Promise<void> {
    try {
      // The login process is ours and has no unsaved state worth keeping.
      await bb.sdk.terminals.close({
        terminalId: login.terminalId,
        mode: "force",
      });
    } catch (error) {
      bb.log.warn(`could not close login terminal: ${errorMessage(error)}`);
    }
  }

  /**
   * Removes an isolated profile this plugin created — an abandoned sign-in, or
   * one a re-auth has replaced. Guarded on the parent directory so a bug here
   * can never reach a harness's own profile, which this plugin only reads.
   */
  async function removeIsolatedProfile(
    path: string,
    hostId: string | null,
  ): Promise<void> {
    if (!path.split(/[\\/]/u).includes(PROFILE_PARENT_DIRECTORY)) {
      bb.log.warn(
        `refusing to remove a profile this plugin does not own: ${path}`,
      );
      return;
    }
    try {
      const remove = { path, recursive: true };
      await bb.sdk.files.remove(
        hostId === null ? remove : { ...remove, hostId },
      );
    } catch (error) {
      bb.log.warn(`could not remove sign-in profile: ${errorMessage(error)}`);
    }
  }

  /**
   * A sign-in that connected nothing leaves nothing behind. Only ever the
   * directory this plugin just created for that attempt.
   */
  async function discardLoginProfile(login: PendingLogin): Promise<void> {
    await removeIsolatedProfile(login.profileDirectory, login.hostId);
  }

  /**
   * Drains whatever the terminal has printed since the last read into the
   * login's own buffer. A terminal that has gone away is not an error here: the
   * output already collected is what the flow gets to work with.
   */
  async function pumpLoginOutput(login: PendingLogin): Promise<void> {
    try {
      const output = await bb.sdk.terminals.output({
        terminalId: login.terminalId,
        sinceSeq: login.nextSeq,
      });
      login.output += output.chunks
        .map((chunk) =>
          Buffer.from(chunk.dataBase64, "base64").toString("utf8"),
        )
        .join("");
      login.nextSeq = output.nextSeq;
    } catch (error) {
      login.terminalGone = true;
      bb.log.warn(`login terminal output unavailable: ${errorMessage(error)}`);
    }
  }

  /**
   * The credential a finished sign-in left behind. Every CLI writes one rather
   * than printing it: a file in the isolated profile, or — on macOS, for Claude
   * Code — the keychain entry that profile maps to. Cursor keeps one session
   * per machine, so its file may never appear and the machine's own keychain
   * entry is what the login actually produced.
   */
  async function loginCredential(
    login: PendingLogin,
  ): Promise<UsageCredential | null> {
    const path = PROVIDER_LOGIN[login.kind].credentialPath(
      login.profileDirectory,
    );
    if ((await readHostFile(path, login.hostId)) !== null) {
      return { type: "profile-dir", path: login.profileDirectory };
    }
    if (!(await isServerHost(login.hostId))) {
      return null;
    }
    if (login.kind === "claude") {
      // The profile directory is still what gets stored: it is where the email
      // is read from, and probing resolves the keychain entry from it.
      const service = claudeKeychainService(login.profileDirectory);
      return (await readKeychainSecret(service)) === null
        ? null
        : { type: "profile-dir", path: login.profileDirectory };
    }
    if (
      login.kind === "cursor" &&
      (await readKeychainSecret(CURSOR_KEYCHAIN_SERVICE)) !== null
    ) {
      return { type: "keychain", service: CURSOR_KEYCHAIN_SERVICE };
    }
    return null;
  }

  async function beginProviderLogin(request: {
    kind: ProviderKind;
    label: string;
    hostId: string | null;
    reauthAccountId?: string;
  }): Promise<{ loginId: string; profileDirectory: string; summary: string }> {
    const support = PROVIDER_LOGIN[request.kind];
    const hostId = await resolveLoginHostId(request.hostId);
    const home = (await bb.sdk.hosts.directory({ hostId })).directory;
    const separator = home.includes("\\") ? "\\" : "/";
    const id = `login_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    // An isolated profile keeps this account's credentials out of the harness's
    // own directory, so the machine's existing sign-in stays untouched.
    const profileDirectory = `${home}${separator}${PROFILE_PARENT_DIRECTORY}${separator}${request.kind}-${id}`;
    await bb.sdk.files.mkdir({
      path: profileDirectory,
      hostId,
      recursive: true,
    });

    const terminal = await bb.sdk.terminals.create({
      cols: LOGIN_TERMINAL_COLUMNS,
      rows: 40,
      scope: { kind: "host_path", hostId, cwd: home },
      start: {
        mode: "command",
        command: loginShellCommand(request.kind, profileDirectory),
      },
      title: `Sign in to ${PROVIDER_LABELS[request.kind]}`,
    });

    pendingLogins.set(id, {
      id,
      kind: request.kind,
      label: request.label,
      hostId,
      profileDirectory,
      terminalId: terminal.id,
      startedAt: Date.now(),
      settled: false,
      output: "",
      nextSeq: 0,
      terminalGone: false,
      answeredOffset: 0,
      reauthAccountId: request.reauthAccountId ?? null,
    });
    return { loginId: id, profileDirectory, summary: support.summary };
  }

  interface LoginStatusResult {
    state: LoginState;
    url: string | null;
    userCode: string | null;
    message: string | null;
    snapshot: UsageSnapshot | null;
  }

  async function readLoginStatus(loginId: string): Promise<LoginStatusResult> {
    const login = pendingLogins.get(loginId);
    if (!login) {
      return {
        state: "failed",
        url: null,
        userCode: null,
        message:
          "This sign-in is no longer running. Start it again from the provider's section.",
        snapshot: null,
      };
    }

    await pumpLoginOutput(login);
    const progress = parseLoginOutput(login.kind, login.output, {
      answeredOffset: login.answeredOffset,
    });
    const credential = await loginCredential(login);
    const state = resolveLoginState({
      progress,
      credentialReady: credential !== null,
      // The keep-alive shell outlives the CLI, so the marker it prints — or the
      // terminal disappearing under us — is what ends the flow, never the
      // session's own status.
      exited: progress.exitCode !== null || login.terminalGone,
      codeSubmitted: login.answeredOffset > 0,
    });

    if (state === "verifying" && credential !== null) {
      login.settled = true;
      pendingLogins.delete(loginId);
      await closeLoginTerminal(login);

      if (login.reauthAccountId !== null) {
        const outcome = await reauthStoredAccount(
          login.reauthAccountId,
          credential,
          login.hostId,
        );
        if (!outcome.ok) {
          // The account keeps the credential it had; this attempt leaves
          // nothing behind.
          await discardLoginProfile(login);
          return {
            state: "failed",
            url: progress.url,
            userCode: progress.userCode,
            message: `Signed in, but the account could not report usage: ${outcome.error}`,
            snapshot: null,
          };
        }
        if (outcome.staleProfile !== null) {
          await removeIsolatedProfile(
            outcome.staleProfile.path,
            outcome.staleProfile.hostId,
          );
        }
        return {
          state: "connected",
          url: null,
          userCode: null,
          message:
            outcome.status === "ok"
              ? null
              : `Reconnected, and the provider currently reports "${outcome.status}".`,
          snapshot: await refreshSnapshot(),
        };
      }

      const outcome = await connectStoredAccount({
        kind: login.kind,
        label: login.label,
        hostId: login.hostId,
        credential,
      });
      if (!outcome.ok) {
        // The credential exists but reports no usage, so nothing is tracked and
        // the isolated profile has no reason to stay.
        await discardLoginProfile(login);
        return {
          state: "failed",
          url: progress.url,
          userCode: progress.userCode,
          message: `Signed in, but the account could not report usage: ${outcome.error}`,
          snapshot: null,
        };
      }
      return {
        state: "connected",
        url: null,
        userCode: null,
        message:
          outcome.status === "ok"
            ? null
            : `Connected, and the provider currently reports "${outcome.status}".`,
        snapshot: await refreshSnapshot(),
      };
    }

    if (state === "failed") {
      pendingLogins.delete(loginId);
      await closeLoginTerminal(login);
      await discardLoginProfile(login);
      return {
        state,
        url: progress.url,
        userCode: progress.userCode,
        message:
          progress.failureMessage ??
          `The ${PROVIDER_LABELS[login.kind]} sign-in ended before an account was connected.`,
        snapshot: null,
      };
    }

    return {
      state,
      url: progress.url,
      userCode: progress.userCode,
      message: null,
      snapshot: null,
    };
  }

  bb.onDispose(async () => {
    // A reload leaves no orphaned PTY, and no directory for a sign-in the user
    // can no longer see.
    for (const login of [...pendingLogins.values()]) {
      pendingLogins.delete(login.id);
      await closeLoginTerminal(login);
      await discardLoginProfile(login);
    }
  });

  // -------------------------------------------------------------------------
  // RPC
  // -------------------------------------------------------------------------

  bb.rpc.register(rpcContract, {
    async snapshot({ refresh }) {
      if (refresh === true) {
        return refreshSnapshot();
      }
      return (await readSnapshot()) ?? (await refreshSnapshot());
    },
    async discoverCandidates() {
      return { candidates: await discoverCandidates() };
    },
    async connectAccount(request) {
      const outcome = await connectStoredAccount(request);
      return {
        ok: outcome.ok,
        error: outcome.error,
        snapshot: outcome.ok ? await refreshSnapshot() : null,
      };
    },
    async beginLogin(request) {
      return beginProviderLogin(request);
    },
    async beginReauth({ accountId }) {
      const account = (await listStoredAccounts()).find(
        (candidate) => candidate.id === accountId,
      );
      if (!account) {
        throw new Error("That account is no longer connected.");
      }
      return beginProviderLogin({
        kind: account.kind,
        label: account.label,
        hostId: account.hostId,
        reauthAccountId: account.id,
      });
    },
    async loginStatus({ loginId }) {
      return readLoginStatus(loginId);
    },
    async submitLoginCode({ loginId, code }) {
      const login = pendingLogins.get(loginId);
      if (!login) {
        return { ok: false, message: "This sign-in is no longer running." };
      }
      // Draining first fixes the prompt this code answers: a TUI never erases
      // it from the scrollback, so anything printed afterwards is what decides
      // whether the CLI is still asking.
      await pumpLoginOutput(login);
      login.answeredOffset = login.output.length;
      await bb.sdk.terminals.input({
        terminalId: login.terminalId,
        dataBase64: Buffer.from(`${code.trim()}\r`, "utf8").toString("base64"),
      });
      return { ok: true, message: null };
    },
    async cancelLogin({ loginId }) {
      const login = pendingLogins.get(loginId);
      if (!login) {
        return { cancelled: false };
      }
      pendingLogins.delete(loginId);
      await closeLoginTerminal(login);
      await discardLoginProfile(login);
      return { cancelled: true };
    },
    async disconnectAccount({ id }) {
      await bb.storage.kv.delete(`${ACCOUNT_KEY_PREFIX}${id}`);
      const snapshot = await refreshSnapshot();
      bb.realtime.publish(REALTIME_CHANNEL, { reason: "disconnected" });
      return { snapshot };
    },
    async updateDisplay(values) {
      await bb.sdk.plugins.updateSettings({
        pluginId: bb.pluginId,
        values: { ...values },
      });
      // Settings are stored, so the cached snapshot re-reads them on the way
      // out; only a cold cache needs a full collection.
      const snapshot = (await readSnapshot()) ?? (await refreshSnapshot());
      bb.realtime.publish(REALTIME_CHANNEL, { reason: "display" });
      return { snapshot };
    },
  });

  settings.onChange(() => {
    bb.realtime.publish(REALTIME_CHANNEL, { reason: "settings" });
  });

  // -------------------------------------------------------------------------
  // Background refresh
  // -------------------------------------------------------------------------

  bb.background.service("usage-poller", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          await refreshSnapshot();
          bb.realtime.publish(REALTIME_CHANNEL, { reason: "poll" });
        } catch (error) {
          bb.log.warn(`usage refresh failed: ${errorMessage(error)}`);
        }
        const { refreshMinutes } = await settings.get();
        // Sleeps must wake on abort, or a reload reports "service did not stop".
        const sleep = Promise.withResolvers<void>();
        const timer = setTimeout(
          sleep.resolve,
          Number(refreshMinutes) * 60_000,
        );
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            sleep.resolve();
          },
          { once: true },
        );
        await sleep.promise;
      }
    },
  });

  // -------------------------------------------------------------------------
  // CLI
  // -------------------------------------------------------------------------

  function renderBar(usedPercent: number, mode: DisplayMode): string {
    const filled = Math.round(
      (mode === "remaining" ? 100 - usedPercent : usedPercent) / 5,
    );
    return `[${"#".repeat(filled)}${"-".repeat(20 - filled)}]`;
  }

  function renderSnapshot(snapshot: UsageSnapshot, mode: DisplayMode): string {
    const lines: string[] = [summarize(snapshot.accounts, mode), ""];
    for (const account of snapshot.accounts) {
      if (!isAccountVisible(account, snapshot.showDisconnected)) {
        continue;
      }
      const identity = [
        account.planLabel,
        account.accountEmail,
        account.hostName,
      ]
        .filter((part): part is string => Boolean(part))
        .join(" · ");
      lines.push(
        `${account.label}${identity ? ` — ${identity}` : ""}${account.source === "custom" ? " (connected here)" : ""}`,
      );
      if (account.status !== "ok") {
        lines.push(`  ${statusLabel(account)}`);
        const hint = statusHint(account);
        if (hint !== null) {
          lines.push(`  ${hint}`);
        }
        if (account.source === "custom") {
          lines.push(
            `  Re-authenticate from the plugin's page, or: bb usage disconnect ${account.key.slice("custom:".length)}`,
          );
        }
        lines.push("");
        continue;
      }
      if (account.windows.length === 0) {
        lines.push("  No usage windows reported.");
      }
      for (const window of account.windows) {
        const reset = formatResetHint(window.resetsAt, snapshot.generatedAt);
        lines.push(
          `  ${window.label.padEnd(18)} ${renderBar(window.usedPercent, mode)} ${formatBarValue(window.usedPercent, mode)}${reset ? ` · ${reset}` : ""}`,
        );
      }
      lines.push("");
    }
    return lines.join("\n").trimEnd();
  }

  function flagValue(argv: string[], flag: string): string | null {
    const index = argv.indexOf(flag);
    return index >= 0 ? (argv[index + 1] ?? null) : null;
  }

  /**
   * A CLI path argument names a file on the INVOKING machine, so resolve that
   * host rather than reading the server's own disk.
   */
  async function resolveInvokingHostId(
    argv: string[],
    ctx: { threadId?: string },
  ): Promise<string | null> {
    const explicit = flagValue(argv, "--host");
    if (explicit) {
      return explicit;
    }
    if (!ctx.threadId) {
      return null;
    }
    try {
      const thread = await bb.sdk.threads.get({ threadId: ctx.threadId });
      if (!thread.environmentId) {
        return null;
      }
      const environment = await bb.sdk.environments.get({
        environmentId: thread.environmentId,
      });
      return environment.hostId ?? null;
    } catch {
      return null;
    }
  }

  bb.cli.register({
    name: "usage",
    summary: "Show AI provider subscription usage across connected accounts",
    commands: [
      {
        name: "show",
        summary: "Print usage bars for every tracked account",
        usage: "bb usage show [--json] [--remaining] [--used]",
      },
      {
        name: "refresh",
        summary: "Re-read usage from the providers now",
        usage: "bb usage refresh [--json]",
      },
      {
        name: "accounts",
        summary: "List the extra accounts connected in this plugin",
        usage: "bb usage accounts [--json]",
      },
      {
        name: "discover",
        summary: "Find additional provider profiles on connected machines",
        usage: "bb usage discover [--json]",
      },
      {
        name: "connect",
        summary: "Connect an extra provider account",
        usage:
          "bb usage connect --kind claude|codex|cursor --label <name> (--dir <profile-dir> | --keychain <service> | --token <access-token> [--account-id <id>]) [--host <hostId>]",
      },
      {
        name: "disconnect",
        summary: "Remove an extra account by id",
        usage: "bb usage disconnect <accountId>",
      },
    ],
    async run(argv, ctx) {
      const wantsJson = argv.includes("--json");
      const command = argv[0] ?? "show";

      if (command === "show" || command === "refresh") {
        const snapshot =
          command === "refresh"
            ? await refreshSnapshot()
            : ((await readSnapshot()) ?? (await refreshSnapshot()));
        const mode: DisplayMode = argv.includes("--remaining")
          ? "remaining"
          : argv.includes("--used")
            ? "used"
            : snapshot.displayMode;
        return {
          exitCode: 0,
          stdout: wantsJson
            ? JSON.stringify({ ...snapshot, displayMode: mode }, null, 2)
            : renderSnapshot(snapshot, mode),
        };
      }

      if (command === "accounts") {
        const stored = await listStoredAccounts();
        if (wantsJson) {
          return {
            exitCode: 0,
            stdout: JSON.stringify(
              stored.map((account) => ({
                id: account.id,
                kind: account.kind,
                label: account.label,
                hostId: account.hostId,
                credential: credentialHint(account.credential),
              })),
              null,
              2,
            ),
          };
        }
        if (stored.length === 0) {
          return {
            exitCode: 0,
            stdout:
              "No extra accounts connected. Harness defaults are tracked automatically — see `bb usage show`.",
          };
        }
        return {
          exitCode: 0,
          stdout: stored
            .map(
              (account) =>
                `${account.id}  ${account.kind.padEnd(7)} ${account.label} — ${credentialHint(account.credential)}`,
            )
            .join("\n"),
        };
      }

      if (command === "discover") {
        const candidates = await discoverCandidates();
        if (wantsJson) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ candidates }, null, 2),
          };
        }
        if (candidates.length === 0) {
          return {
            exitCode: 0,
            stdout: "No additional provider profiles found.",
          };
        }
        return {
          exitCode: 0,
          stdout: candidates
            .map(
              (candidate) =>
                `${candidate.alreadyTracked ? "[tracked]" : "[new]    "} ${candidate.kind.padEnd(7)} ${candidate.detail}`,
            )
            .join("\n"),
        };
      }

      if (command === "connect") {
        const kind = providerKindSchema.safeParse(flagValue(argv, "--kind"));
        const label = flagValue(argv, "--label");
        if (!kind.success || !label) {
          return {
            exitCode: 2,
            stderr:
              "Usage: bb usage connect --kind claude|codex|cursor --label <name> (--dir <profile-dir> | --keychain <service> | --token <access-token>)",
          };
        }
        const directory = flagValue(argv, "--dir");
        const keychain = flagValue(argv, "--keychain");
        const token = flagValue(argv, "--token");
        let credential: UsageCredential;
        if (directory) {
          credential = { type: "profile-dir", path: directory };
        } else if (keychain) {
          credential = { type: "keychain", service: keychain };
        } else if (token) {
          credential = {
            type: "token",
            accessToken: token,
            accountId: flagValue(argv, "--account-id"),
          };
        } else {
          return {
            exitCode: 2,
            stderr: "Pass one of --dir, --keychain, or --token.",
          };
        }
        const hostId =
          credential.type === "profile-dir"
            ? await resolveInvokingHostId(argv, ctx)
            : null;
        const outcome = await connectStoredAccount({
          kind: kind.data,
          label,
          hostId,
          credential,
        });
        if (!outcome.ok) {
          return {
            exitCode: 1,
            stderr: `Could not read usage for this account: ${outcome.error}`,
          };
        }
        await refreshSnapshot();
        return {
          exitCode: 0,
          stdout: `Connected ${label} (${outcome.accountId}), status ${outcome.status}.`,
        };
      }

      if (command === "disconnect") {
        const id = argv[1];
        if (!id) {
          return {
            exitCode: 2,
            stderr: "Usage: bb usage disconnect <accountId>",
          };
        }
        const stored = await listStoredAccounts();
        if (!stored.some((account) => account.id === id)) {
          return { exitCode: 1, stderr: `No connected account with id ${id}.` };
        }
        await bb.storage.kv.delete(`${ACCOUNT_KEY_PREFIX}${id}`);
        await refreshSnapshot();
        bb.realtime.publish(REALTIME_CHANNEL, { reason: "disconnected" });
        return { exitCode: 0, stdout: `Disconnected ${id}.` };
      }

      return {
        exitCode: 2,
        stderr: `Unknown command "${command}". Try: show, refresh, accounts, discover, connect, disconnect.`,
      };
    },
  });

  bb.log.info("provider usage tracking registered");
}
