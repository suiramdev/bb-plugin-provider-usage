import { describe, expect, test } from "vitest";
import {
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_TOKEN_URLS,
  CODEX_OAUTH_CLIENT_ID,
  CODEX_TOKEN_URL,
  EXPIRY_SKEW_MS,
  isExpired,
  parseRefreshResponse,
  refreshRequest,
} from "./token-refresh";

describe("refresh requests", () => {
  test("Anthropic gets a form body, as its token endpoint expects", () => {
    const request = refreshRequest("claude", "sk-ant-ort01-old");
    expect(request.url).toBe(CLAUDE_TOKEN_URLS[0]);
    expect(request.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(Object.fromEntries(new URLSearchParams(request.body))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "sk-ant-ort01-old",
      client_id: CLAUDE_OAUTH_CLIENT_ID,
    });
  });

  test("Anthropic's second endpoint is offered for tokens minted before the move", () => {
    expect(refreshRequest("claude", "t", 1).url).toBe(CLAUDE_TOKEN_URLS[1]);
    // Out of range falls back rather than producing an undefined URL.
    expect(refreshRequest("claude", "t", 9).url).toBe(CLAUDE_TOKEN_URLS[0]);
  });

  test("OpenAI gets the JSON body the Codex CLI sends", () => {
    const request = refreshRequest("codex", "rt-old");
    expect(request.url).toBe(CODEX_TOKEN_URL);
    expect(request.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(request.body)).toEqual({
      client_id: CODEX_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: "rt-old",
      scope: "openid profile email",
    });
  });
});

describe("refresh responses", () => {
  const now = 1_700_000_000_000;

  test("reads the reissued set", () => {
    expect(
      parseRefreshResponse(
        { access_token: "at-new", refresh_token: "rt-new", expires_in: 60 },
        "rt-old",
        now,
      ),
    ).toEqual({
      accessToken: "at-new",
      refreshToken: "rt-new",
      expiresAt: now + 60_000,
    });
  });

  test("a response that omits the refresh token keeps the current one", () => {
    // It has not been revoked, it simply was not reissued; dropping it would
    // leave the account with no way to renew again.
    expect(
      parseRefreshResponse({ access_token: "at-new" }, "rt-old", now),
    ).toMatchObject({ refreshToken: "rt-old", expiresAt: now + 3_600_000 });
  });

  test("a body with no access token is a failure, not an empty credential", () => {
    expect(
      parseRefreshResponse({ error: "invalid_grant" }, "rt", now),
    ).toBeNull();
    expect(parseRefreshResponse({ access_token: "" }, "rt", now)).toBeNull();
    expect(parseRefreshResponse("not json", "rt", now)).toBeNull();
    expect(parseRefreshResponse(null, "rt", now)).toBeNull();
  });
});

describe("expiry", () => {
  const now = 1_700_000_000_000;

  test("a token is spent slightly before its stated expiry", () => {
    expect(isExpired(now + EXPIRY_SKEW_MS + 1_000, now)).toBe(false);
    expect(isExpired(now + EXPIRY_SKEW_MS - 1_000, now)).toBe(true);
    expect(isExpired(now - 1, now)).toBe(true);
  });

  test("no recorded expiry is never assumed to be expired", () => {
    // Only a live request can tell, and guessing would refresh a working token
    // on every poll.
    expect(isExpired(null, now)).toBe(false);
  });
});
