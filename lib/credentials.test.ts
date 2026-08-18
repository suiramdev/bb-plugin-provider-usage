import { describe, expect, test } from "vitest";
import {
  claudeKeychainService,
  claudePlanLabel,
  parseClaudeAccountEmail,
  parseClaudeCredentials,
  parseCodexAuth,
  parseCursorAuth,
} from "./credentials";

function jwt(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `header.${body}.signature`;
}

describe("Claude credentials", () => {
  const raw = JSON.stringify({
    claudeAiOauth: {
      accessToken: "sk-ant-oat01-token",
      refreshToken: "sk-ant-ort01-token",
      expiresAt: 1_786_981_571_543,
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_5x",
    },
  });

  test("reads the OAuth block a Claude Code profile writes", () => {
    expect(parseClaudeCredentials(raw)).toEqual({
      accessToken: "sk-ant-oat01-token",
      expiresAt: 1_786_981_571_543,
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_5x",
    });
  });

  test("derives the plan from the rate limit tier, then the subscription", () => {
    expect(claudePlanLabel(parseClaudeCredentials(raw)!)).toBe("Max (5x)");
    expect(
      claudePlanLabel({
        accessToken: "t",
        expiresAt: null,
        subscriptionType: "team",
        rateLimitTier: "default_raven",
      }),
    ).toBe("Team");
    expect(
      claudePlanLabel({
        accessToken: "t",
        expiresAt: null,
        subscriptionType: null,
        rateLimitTier: null,
      }),
    ).toBeNull();
  });

  test("rejects a file without usable OAuth material", () => {
    expect(parseClaudeCredentials("{}")).toBeNull();
    expect(parseClaudeCredentials("not json")).toBeNull();
    expect(
      parseClaudeCredentials(JSON.stringify({ claudeAiOauth: { accessToken: "" } })),
    ).toBeNull();
  });

  test("reads the signed-in email out of the profile config", () => {
    expect(
      parseClaudeAccountEmail(
        JSON.stringify({ oauthAccount: { emailAddress: "me@example.com" } }),
      ),
    ).toBe("me@example.com");
    expect(parseClaudeAccountEmail("{}")).toBeNull();
  });
});

describe("Claude keychain entries", () => {
  test("a profile directory names the keychain entry it writes", () => {
    // The rule was read off a live macOS install, where the entry Claude Code
    // had written for a profile matched this digest of its path. It is what
    // makes a profile signed in through this plugin findable at all: no
    // `.credentials.json` is written beside it.
    expect(claudeKeychainService("/Users/me/.claude")).toBe(
      "Claude Code-credentials-0bd83d07",
    );
    expect(claudeKeychainService("/p/claude-1")).toBe(
      "Claude Code-credentials-c555ef15",
    );
  });
});

describe("Codex auth", () => {
  test("takes the account id from the token claims when the file omits it", () => {
    const accessToken = jwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-123",
        chatgpt_account_is_fedramp: true,
      },
      email: "me@example.com",
    });
    expect(
      parseCodexAuth(JSON.stringify({ tokens: { access_token: accessToken } })),
    ).toEqual({
      mode: "chatgpt",
      accessToken,
      accountId: "acct-123",
      accountEmail: "me@example.com",
      isFedramp: true,
    });
  });

  test("falls back to the id token for identity the access token lacks", () => {
    const accessToken = jwt({ sub: "user" });
    const idToken = jwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-456" },
      "https://api.openai.com/profile": { email: "other@example.com" },
    });
    expect(
      parseCodexAuth(
        JSON.stringify({ tokens: { access_token: accessToken, id_token: idToken } }),
      ),
    ).toMatchObject({
      accountId: "acct-456",
      accountEmail: "other@example.com",
      isFedramp: false,
    });
  });

  test("an explicit account id in the file wins", () => {
    const accessToken = jwt({
      "https://api.openai.com/auth": { chatgpt_account_id: "from-token" },
    });
    expect(
      parseCodexAuth(
        JSON.stringify({
          tokens: { access_token: accessToken, account_id: "from-file" },
        }),
      ),
    ).toMatchObject({ accountId: "from-file" });
  });

  test("API-key logins are reported as such, since they have no limits", () => {
    expect(
      parseCodexAuth(
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-proj-x" }),
      ),
    ).toEqual({ mode: "apiKey" });
    expect(parseCodexAuth(JSON.stringify({ OPENAI_API_KEY: "sk-proj-x" }))).toEqual({
      mode: "apiKey",
    });
  });

  test("a ChatGPT token with no resolvable account id is unusable", () => {
    expect(
      parseCodexAuth(JSON.stringify({ tokens: { access_token: jwt({ sub: "u" }) } })),
    ).toBeNull();
    expect(parseCodexAuth("{}")).toBeNull();
  });
});

describe("Cursor auth", () => {
  test("reads the access token", () => {
    expect(parseCursorAuth(JSON.stringify({ accessToken: "cur-token" }))).toEqual({
      accessToken: "cur-token",
    });
    expect(parseCursorAuth(JSON.stringify({ accessToken: null }))).toBeNull();
  });
});
