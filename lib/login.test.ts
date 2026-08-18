import { describe, expect, test } from "vitest";
import {
  PROVIDER_LOGIN,
  hyperlinkTargets,
  loginShellCommand,
  parseLoginOutput,
  resolveLoginState,
  shellQuote,
  stripAnsi,
  unwrapUrls,
} from "./login";

// Captured from `CODEX_HOME=… codex login --device-auth`.
const CODEX_OUTPUT = `
Welcome to Codex [v0.147.0]
OpenAI's command-line coding agent

Follow these steps to sign in with ChatGPT using device code authorization:

1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   YLSF-7YM03

Continue only if you started this login in Codex.
`;

// Captured from `CLAUDE_CONFIG_DIR=… claude setup-token`, whose TUI hard-wraps
// the authorize URL across lines.
const CLAUDE_OUTPUT = `
This will guide you through long-lived auth token setup.
Browser didn't open? Use the url below to sign in (c to copy)

https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redir
ect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=3c1n6Wdc1F7KnN
6UMrUYoViDJ&code_challenge_method=S256&state=Q9gozUewd0YQ

Paste code here if prompted >
`;

const CURSOR_OUTPUT = `
Starting login process...
Waiting for browser authentication...
Open a browser and navigate to this link: https://cursor.com/loginDeepControl?challenge=JxPb&uuid=d1f888e5&mode=login&redirectTarget=cli
`;

describe("terminal text handling", () => {
  test("ANSI escapes are removed", () => {
    expect(stripAnsi("\u001B[32mdone\u001B[0m")).toBe("done");
  });

  test("a URL hard-wrapped at the terminal width is rejoined", () => {
    // A filled 120-column line breaks mid-URL with no indent on the next line.
    const head = `https://example.com/authorize?${"a".repeat(90)}`;
    expect(head.length).toBeGreaterThanOrEqual(118);
    expect(unwrapUrls(`${head}\ntail=1&b=2 now`)).toBe(`${head}tail=1&b=2 now`);
  });

  test("a short line ending in a URL keeps the text that follows it", () => {
    expect(unwrapUrls("https://example.com/a\nPastecodehere >")).toBe(
      "https://example.com/a\nPastecodehere >",
    );
    expect(unwrapUrls("https://example.com/a\n\nnext")).toBe(
      "https://example.com/a\n\nnext",
    );
  });

  test("profile paths are shell-quoted, including quotes", () => {
    expect(shellQuote("/Users/me/.bb-provider-usage/codex-1")).toBe(
      "'/Users/me/.bb-provider-usage/codex-1'",
    );
    expect(shellQuote("/tmp/it's here")).toBe(`'/tmp/it'\\''s here'`);
  });
});

describe("real Claude TUI output", () => {
  // Captured live: the TUI wraps the URL, renders it again inside an OSC 8
  // hyperlink escape, and positions words with cursor moves instead of spaces.
  const AUTHORIZE_URL =
    "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&code_challenge=ftondBDy&state=lQsKeIc8";
  const OSC_OUTPUT = `Browserdidn'topen?Usetheurlbelowtosignin\r\n\u001B]8;;${AUTHORIZE_URL}\u0007${AUTHORIZE_URL}\u001B]8;;\u0007\r\nPastecodehereifprompted>`;

  test("an OSC hyperlink does not splice a second copy into the URL", () => {
    const progress = parseLoginOutput("claude", OSC_OUTPUT);
    expect(progress.url).toBe(AUTHORIZE_URL);
  });

  test("the code prompt is recognized even with the spaces collapsed", () => {
    expect(parseLoginOutput("claude", OSC_OUTPUT).needsCode).toBe(true);
  });

  test("a failure phrase is recognized without spaces too", () => {
    expect(
      parseLoginOutput("claude", "Invalidcode,tryagain").failureMessage,
    ).toContain("invalid code");
  });

  test("stripping removes OSC strings, CSI sequences, and stray bells", () => {
    expect(stripAnsi("\u001B]0;title\u0007\u001B[1mbold\u001B[0m\u0007ok")).toBe(
      "boldok",
    );
  });

  test("a row ended by a bare carriage return still wraps, not truncates", () => {
    // Claude Code ends the URL row with CR and no LF.
    const url =
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=x";
    const progress = parseLoginOutput(
      "claude",
      `${url.slice(0, 119)}\r${url.slice(119)}\nPastecodehereifprompted>`,
    );
    expect(progress.url).toBe(url);
    expect(progress.needsCode).toBe(true);
  });

  test("the URL comes from the hyperlink escape, not the wrapped visible copy", () => {
    // Raw bytes captured from a live sign-in: an OSC 8 hyperlink carrying the
    // full URL, then a coloured, width-wrapped copy of it as visible text.
    const url =
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=dyuSKNmL_RneinH75LEeXFhLSArar5D3jGwyvYMucQo&code_challenge_method=S256&state=Tu-Scl76L3MHS3k_ikqmuTfEpZ0FhyYxxzQ8PYc8dpw";
    const raw = `\u001B]8;id=103a9yl;${url}\u0007\u001B[38;2;153;153;153m${url.slice(0, 119)}\r${url.slice(119, 238)}\r${url.slice(238)}\u001B[39m\u001B]8;;\u0007\nPastecodehereifprompted>`;

    expect(hyperlinkTargets(raw)).toEqual([url]);
    expect(parseLoginOutput("claude", raw).url).toBe(url);
  });
});

describe("login commands", () => {
  test("each provider runs its own CLI against an isolated profile", () => {
    // A sign-in, not `setup-token`: the long-lived token that mints is scoped
    // to inference alone, and the usage endpoint refuses it.
    expect(PROVIDER_LOGIN.claude.command("/p/claude-1")).toBe(
      "CLAUDE_CONFIG_DIR='/p/claude-1' claude auth login --claudeai",
    );
    expect(PROVIDER_LOGIN.codex.command("/p/codex-1")).toBe(
      "CODEX_HOME='/p/codex-1' codex login --device-auth",
    );
    expect(PROVIDER_LOGIN.cursor.command("/p/cursor-1")).toBe(
      "HOME='/p/cursor-1' NO_OPEN_BROWSER=1 cursor-agent login",
    );
  });

  test("credential paths match where each CLI writes", () => {
    expect(PROVIDER_LOGIN.codex.credentialPath("/p/codex-1")).toBe(
      "/p/codex-1/auth.json",
    );
    expect(PROVIDER_LOGIN.cursor.credentialPath("/p/cursor-1")).toBe(
      "/p/cursor-1/.cursor/auth.json",
    );
  });
});

describe("parsing provider output", () => {
  test("Codex device flow yields its URL and one-time code", () => {
    const progress = parseLoginOutput("codex", CODEX_OUTPUT);
    expect(progress).toMatchObject({
      url: "https://auth.openai.com/codex/device",
      userCode: "YLSF-7YM03",
      needsCode: false,
      failureMessage: null,
    });
  });

  test("Claude's wrapped authorize URL is recovered and the code prompt seen", () => {
    const progress = parseLoginOutput("claude", CLAUDE_OUTPUT);
    expect(progress.url).toBe(
      "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference&code_challenge=3c1n6Wdc1F7KnN6UMrUYoViDJ&code_challenge_method=S256&state=Q9gozUewd0YQ",
    );
    expect(progress.needsCode).toBe(true);
  });

  test("Cursor's deep-control link is recognized", () => {
    expect(parseLoginOutput("cursor", CURSOR_OUTPUT).url).toContain(
      "https://cursor.com/loginDeepControl?",
    );
  });

  test("a URL from another host is ignored", () => {
    expect(
      parseLoginOutput("codex", "See https://example.com/docs for help").url,
    ).toBeNull();
  });

  test("provider failure wording is reported", () => {
    expect(
      parseLoginOutput("codex", "Device code expired, please retry")
        .failureMessage,
    ).toContain("expired");
  });
});

/** A flow that has printed nothing yet. */
const idle = {
  url: null,
  userCode: null,
  needsCode: false,
  exitCode: null,
  failureMessage: null,
};

describe("login state", () => {
  test("waits for the CLI to print a link, then for approval", () => {
    expect(
      resolveLoginState({
        progress: idle,
        credentialReady: false,
        exited: false,
      }),
    ).toBe("starting");
    expect(
      resolveLoginState({
        progress: { ...idle, url: "https://auth.openai.com/codex/device" },
        credentialReady: false,
        exited: false,
      }),
    ).toBe("awaiting-approval");
  });

  test("Anthropic's flow asks for the code before anything is written", () => {
    expect(
      resolveLoginState({
        progress: { ...idle, url: "https://claude.com/x", needsCode: true },
        credentialReady: false,
        exited: false,
      }),
    ).toBe("awaiting-code");
  });

  test("a written credential moves a CLI-completed flow to verifying", () => {
    expect(
      resolveLoginState({
        progress: idle,
        credentialReady: true,
        exited: true,
      }),
    ).toBe("verifying");
  });

  test("exiting with nothing to show, or a reported failure, both fail", () => {
    expect(
      resolveLoginState({
        progress: idle,
        credentialReady: false,
        exited: true,
      }),
    ).toBe("failed");
    expect(
      resolveLoginState({
        progress: { ...idle, failureMessage: "nope" },
        credentialReady: true,
        exited: false,
      }),
    ).toBe("failed");
  });
});

describe("outliving the CLI", () => {
  test("the CLI runs inside a shell that keeps the terminal readable", () => {
    const command = loginShellCommand("claude", "/p/claude-1", 60);
    expect(command).toContain(
      "CLAUDE_CONFIG_DIR='/p/claude-1' claude auth login --claudeai",
    );
    // BB serves output only while a session runs, and the token is printed
    // moments before the CLI exits.
    expect(command).toContain("sleep 60");
  });

  test("the printed marker, not the session, reports the CLI's status", () => {
    expect(
      parseLoginOutput("claude", "done\n[bb-login-exit:0]\n").exitCode,
    ).toBe(0);
    expect(parseLoginOutput("claude", "still running").exitCode).toBeNull();
    // A shell that echoes its own command line has not exited.
    expect(
      parseLoginOutput(
        "claude",
        `claude setup-token; printf '\\n[bb-login-exit:%s]\\n' "$?"`,
      ).exitCode,
    ).toBeNull();
  });

  test("a prompt the user already answered stops being a question", () => {
    const prompt = "Pastecodehereifprompted>";
    expect(parseLoginOutput("claude", prompt).needsCode).toBe(true);
    expect(
      parseLoginOutput("claude", `${prompt}\nworking…`, {
        answeredOffset: prompt.length,
      }).needsCode,
    ).toBe(false);
    // Asking twice is a real question again.
    expect(
      parseLoginOutput("claude", `${prompt}\n${prompt}`, {
        answeredOffset: prompt.length,
      }).needsCode,
    ).toBe(true);
  });

  test("a submitted code waits on the CLI instead of being asked for again", () => {
    expect(
      resolveLoginState({
        progress: { ...idle, url: "https://claude.com/x" },
        credentialReady: false,
        exited: false,
        codeSubmitted: true,
      }),
    ).toBe("verifying");
  });

  test("Anthropic's rejection is explained, not echoed", () => {
    const message = parseLoginOutput(
      "claude",
      "OAuth error: Request failed with status code 400\nPress Enter to retry.",
    ).failureMessage;
    expect(message).toContain("rejected that code");
    expect(message).toContain("#");
  });
});
