// Pure parsers for the credential files each provider's own harness writes.
//
// The plugin reads these files, it never writes them: the harness owns the
// tokens and refreshes them on its next run. Refreshing here would rotate a
// refresh token out from under the tool that owns it.
//
// The one exception is a profile this plugin created for its own sign-in, which
// no harness ever runs against and nothing else would ever renew. The rewriters
// at the bottom of this file serve that case alone; see token-refresh.ts.
import { createHash } from "node:crypto";
import { z } from "zod";

export interface ClaudeCredential {
  accessToken: string;
  /** Renews the access token; null when the file carries no refresh token. */
  refreshToken: string | null;
  /** Epoch ms; null when the file omits it. */
  expiresAt: number | null;
  subscriptionType: string | null;
  rateLimitTier: string | null;
}

export interface CodexChatGptCredential {
  accessToken: string;
  /** Renews the access token; null when the file carries no refresh token. */
  refreshToken: string | null;
  accountId: string;
  accountEmail: string | null;
  isFedramp: boolean;
}

/** Codex signs in either with a ChatGPT subscription or a raw API key. */
export type CodexCredential =
  | ({ mode: "chatgpt" } & CodexChatGptCredential)
  | { mode: "apiKey" };

const claudeCredentialsFileSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().nullish(),
    expiresAt: z.number().nullish(),
    subscriptionType: z.string().nullish(),
    rateLimitTier: z.string().nullish(),
  }),
});

const claudeConfigSchema = z.object({
  oauthAccount: z.object({ emailAddress: z.string().nullish() }).nullish(),
});

const codexAuthFileSchema = z.object({
  auth_mode: z.string().nullish(),
  OPENAI_API_KEY: z.string().nullish(),
  tokens: z
    .object({
      access_token: z.string().nullish(),
      refresh_token: z.string().nullish(),
      id_token: z.string().nullish(),
      account_id: z.string().nullish(),
    })
    .nullish(),
});

const cursorAuthFileSchema = z.object({
  accessToken: z.string().min(1).nullish(),
});

const CHATGPT_AUTH_CLAIM = "https://api.openai.com/auth";
const CHATGPT_PROFILE_CLAIM = "https://api.openai.com/profile";

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Decodes a JWT's payload without verifying it. The tokens come from a local
 * credential file the harness already trusts; the claims are only used for
 * display identity and the ChatGPT account id the usage API requires.
 */
export function decodeJwtPayload(
  token: string,
): Record<string, unknown> | null {
  const payload = token.split(".")[1];
  if (!payload) {
    return null;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(payload, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const parsed = parseJson(decoded);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function claimObject(
  payload: Record<string, unknown>,
  claim: string,
): Record<string, unknown> | null {
  const value = payload[claim];
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function parseClaudeCredentials(raw: string): ClaudeCredential | null {
  const parsed = claudeCredentialsFileSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    return null;
  }
  const oauth = parsed.data.claudeAiOauth;
  return {
    accessToken: oauth.accessToken,
    refreshToken: oauth.refreshToken ?? null,
    expiresAt: oauth.expiresAt ?? null,
    subscriptionType: oauth.subscriptionType ?? null,
    rateLimitTier: oauth.rateLimitTier ?? null,
  };
}

/** `Max (5x)` / `Team` / `Pro` — whatever the credential file can prove. */
export function claudePlanLabel(credential: ClaudeCredential): string | null {
  const maxMatch = (credential.rateLimitTier ?? "").match(/max_(\d+)x/u);
  if (maxMatch) {
    return `Max (${maxMatch[1]}x)`;
  }
  const subscription = credential.subscriptionType;
  if (!subscription) {
    return null;
  }
  return subscription.charAt(0).toUpperCase() + subscription.slice(1);
}

/** Reads the signed-in email out of a Claude Code `.claude.json` config. */
export function parseClaudeAccountEmail(raw: string): string | null {
  const parsed = claudeConfigSchema.safeParse(parseJson(raw));
  return parsed.success
    ? (parsed.data.oauthAccount?.emailAddress ?? null)
    : null;
}

export function parseCodexAuth(raw: string): CodexCredential | null {
  const parsed = codexAuthFileSchema.safeParse(parseJson(raw));
  if (!parsed.success) {
    return null;
  }
  const authMode = parsed.data.auth_mode ?? null;
  const apiKey = nonEmptyString(parsed.data.OPENAI_API_KEY);
  if (authMode === "apikey" || authMode === "apiKey") {
    return { mode: "apiKey" };
  }
  const accessToken = nonEmptyString(parsed.data.tokens?.access_token);
  if (!accessToken) {
    return apiKey ? { mode: "apiKey" } : null;
  }
  const idToken = nonEmptyString(parsed.data.tokens?.id_token);
  const identity = codexIdentity(accessToken, idToken);
  const accountId =
    nonEmptyString(parsed.data.tokens?.account_id) ?? identity.accountId;
  if (!accountId) {
    // Without a ChatGPT account id the usage API rejects the request, so this
    // credential cannot report a subscription — treat it as unusable.
    return null;
  }
  return {
    mode: "chatgpt",
    accessToken,
    refreshToken: nonEmptyString(parsed.data.tokens?.refresh_token),
    accountId,
    accountEmail: identity.accountEmail,
    isFedramp: identity.isFedramp,
  };
}

/**
 * Pulls the ChatGPT account id, email, and FedRAMP flag out of the access
 * token, falling back to the id token — Codex spreads them across both.
 */
export function codexIdentity(
  accessToken: string,
  idToken: string | null,
): {
  accountId: string | null;
  accountEmail: string | null;
  isFedramp: boolean;
} {
  let accountId: string | null = null;
  let accountEmail: string | null = null;
  let isFedramp = false;
  for (const token of [accessToken, idToken]) {
    if (!token) {
      continue;
    }
    const payload = decodeJwtPayload(token);
    if (!payload) {
      continue;
    }
    const auth = claimObject(payload, CHATGPT_AUTH_CLAIM);
    accountId ??= nonEmptyString(auth?.chatgpt_account_id);
    accountEmail ??=
      nonEmptyString(payload.email) ??
      nonEmptyString(claimObject(payload, CHATGPT_PROFILE_CLAIM)?.email);
    isFedramp = isFedramp || auth?.chatgpt_account_is_fedramp === true;
  }
  return { accountId, accountEmail, isFedramp };
}

export function parseCursorAuth(raw: string): { accessToken: string } | null {
  const parsed = cursorAuthFileSchema.safeParse(parseJson(raw));
  const accessToken = parsed.success
    ? nonEmptyString(parsed.data.accessToken)
    : null;
  return accessToken ? { accessToken } : null;
}

/**
 * When a Codex access token stops being valid, read from its own `exp` claim.
 * `auth.json` records no expiry of its own — the CLI re-reads the token each
 * run — so the token is the only thing that knows.
 */
export function codexAccessTokenExpiresAt(accessToken: string): number | null {
  const exp = decodeJwtPayload(accessToken)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 : null;
}

/** New tokens to fold into a credential file, as a refresh returns them. */
export interface RefreshedCredential {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

/**
 * The same credential document with new tokens in it.
 *
 * Both rewriters merge into whatever the file already held rather than
 * rebuilding it: these files carry fields this plugin never reads, and a
 * refresh must not be the thing that drops them. Only ever called for a profile
 * this plugin created — see the header of this file.
 */
export function withRefreshedClaudeCredentials(
  raw: string,
  tokens: RefreshedCredential,
): string | null {
  const parsed = parseJson(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const document = parsed as Record<string, unknown>;
  const existing = document.claudeAiOauth;
  const oauth =
    existing !== null &&
    typeof existing === "object" &&
    !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return `${JSON.stringify(
    {
      ...document,
      claudeAiOauth: {
        ...oauth,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      },
    },
    null,
    2,
  )}\n`;
}

export function withRefreshedCodexAuth(
  raw: string,
  tokens: RefreshedCredential,
  refreshedAt: Date,
): string | null {
  const parsed = parseJson(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const document = parsed as Record<string, unknown>;
  const existing = document.tokens;
  const current =
    existing !== null &&
    typeof existing === "object" &&
    !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  return `${JSON.stringify(
    {
      ...document,
      tokens: {
        ...current,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
      },
      // The Codex CLI stamps this on every refresh and reads it to decide when
      // the next one is due, so a refresh here keeps its clock honest.
      last_refresh: refreshedAt.toISOString(),
    },
    null,
    2,
  )}\n`;
}

/**
 * Where each harness keeps its credentials inside a profile directory, so a
 * user can point this plugin at a second `CLAUDE_CONFIG_DIR` / `CODEX_HOME`.
 */
export const CREDENTIAL_FILE_NAMES = {
  claude: ".credentials.json",
  codex: "auth.json",
  cursor: "auth.json",
} as const;

/** The macOS keychain service Claude Code uses for its default profile. */
export const CLAUDE_KEYCHAIN_SERVICE_PREFIX = "Claude Code-credentials";

/**
 * The keychain entry a `CLAUDE_CONFIG_DIR` maps to. On macOS Claude Code keeps
 * its tokens in the keychain rather than in the profile, one entry per profile,
 * named for the first eight hex digits of the SHA-256 of the directory path.
 * Without this a profile signed in through this plugin looks empty: no
 * `.credentials.json` is ever written beside it.
 */
export function claudeKeychainService(directory: string): string {
  const digest = createHash("sha256").update(directory).digest("hex");
  return `${CLAUDE_KEYCHAIN_SERVICE_PREFIX}-${digest.slice(0, 8)}`;
}
