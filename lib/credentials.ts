// Pure parsers for the credential files each provider's own harness writes.
//
// The plugin reads these files, it never writes them: the harness owns the
// tokens and refreshes them on its next run. Refreshing here would rotate a
// refresh token out from under the tool that owns it.
import { createHash } from "node:crypto";
import { z } from "zod";

export interface ClaudeCredential {
  accessToken: string;
  /** Epoch ms; null when the file omits it. */
  expiresAt: number | null;
  subscriptionType: string | null;
  rateLimitTier: string | null;
}

export interface CodexChatGptCredential {
  accessToken: string;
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
    expiresAt: z.number().nullish(),
    subscriptionType: z.string().nullish(),
    rateLimitTier: z.string().nullish(),
  }),
});

const claudeConfigSchema = z.object({
  oauthAccount: z
    .object({ emailAddress: z.string().nullish() })
    .nullish(),
});

const codexAuthFileSchema = z.object({
  auth_mode: z.string().nullish(),
  OPENAI_API_KEY: z.string().nullish(),
  tokens: z
    .object({
      access_token: z.string().nullish(),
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
): { accountId: string | null; accountEmail: string | null; isFedramp: boolean } {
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
