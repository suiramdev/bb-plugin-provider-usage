// Renewing the tokens inside a profile this plugin owns.
//
// Everywhere else this plugin only reads credentials, because each harness owns
// its own refresh token and rotating it would break the tool that wrote it —
// see the note at the top of credentials.ts.
//
// The isolated profiles this plugin creates for its own sign-ins have no such
// owner. No CLI ever runs against them again, so nothing renews them: their
// access tokens simply age out, the account stops reporting, and the row goes
// quiet a few hours after it was connected. Those profiles are the only
// credentials that are ever refreshed, and the only ones ever written back.
//
// Pure request shapes and response parsing. The fetch, the file write, and the
// check that a profile really is this plugin's own live in server.ts.
import type { ProviderKind } from "./usage";

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

export interface RefreshRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * A refresh renews an access token in place. Neither provider documents these
 * endpoints, so both request shapes deliberately mirror the official CLI's own
 * refresh byte for byte, including the public client id it authenticates with.
 */
export const CLAUDE_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/**
 * Anthropic moved this host in Claude Code 2.1.81 and kept the old one serving
 * tokens minted before the move, so both are tried in turn.
 */
export const CLAUDE_TOKEN_URLS = [
  "https://console.anthropic.com/v1/oauth/token",
  "https://platform.claude.com/v1/oauth/token",
] as const;

export const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

/** OpenAI reissues the same set the CLI's own login asked for. */
const CODEX_SCOPE = "openid profile email";

/** Anthropic's token endpoint takes a form body, as OAuth 2.0 specifies. */
export function claudeRefreshRequest(
  url: string,
  refreshToken: string,
): RefreshRequest {
  return {
    url,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLAUDE_OAUTH_CLIENT_ID,
    }).toString(),
  };
}

/** OpenAI's takes JSON, which is what the Codex CLI sends. */
export function codexRefreshRequest(refreshToken: string): RefreshRequest {
  return {
    url: CODEX_TOKEN_URL,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: CODEX_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      scope: CODEX_SCOPE,
    }),
  };
}

export function refreshRequest(
  kind: Exclude<ProviderKind, "cursor">,
  refreshToken: string,
  urlIndex = 0,
): RefreshRequest {
  return kind === "claude"
    ? claudeRefreshRequest(
        CLAUDE_TOKEN_URLS[urlIndex] ?? CLAUDE_TOKEN_URLS[0],
        refreshToken,
      )
    : codexRefreshRequest(refreshToken);
}

/** Providers reissue an access token and may leave the rest of the set alone. */
const DEFAULT_EXPIRES_IN_SECONDS = 3600;

/**
 * A refresh response, or null when it carried no access token — which is what
 * an `invalid_grant` body looks like once the refresh token itself has died.
 *
 * A response that omits `refresh_token` has not revoked the old one; it is
 * still current, so it is carried forward rather than dropped.
 */
export function parseRefreshResponse(
  raw: unknown,
  previousRefreshToken: string,
  nowMs: number,
): RefreshedTokens | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const body = raw as Record<string, unknown>;
  const accessToken = body.access_token;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    return null;
  }
  const refreshToken =
    typeof body.refresh_token === "string" && body.refresh_token.length > 0
      ? body.refresh_token
      : previousRefreshToken;
  const expiresIn =
    typeof body.expires_in === "number" && Number.isFinite(body.expires_in)
      ? body.expires_in
      : DEFAULT_EXPIRES_IN_SECONDS;
  return {
    accessToken,
    refreshToken,
    expiresAt: nowMs + expiresIn * 1000,
  };
}

/**
 * A token is treated as spent slightly before it truly expires, so a refresh
 * happens instead of a request that would come back 401.
 */
export const EXPIRY_SKEW_MS = 60_000;

export function isExpired(expiresAt: number | null, nowMs: number): boolean {
  // No expiry on record means the file never carried one; only a live request
  // can tell, so it is not pre-emptively refreshed.
  return expiresAt !== null && nowMs >= expiresAt - EXPIRY_SKEW_MS;
}
