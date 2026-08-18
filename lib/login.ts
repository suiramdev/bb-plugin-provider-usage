// Driving each provider's own sign-in flow.
//
// Nothing here re-implements an OAuth client: every provider that supports one
// already ships it in its official CLI, so the plugin runs that CLI against an
// isolated profile directory and reads back what it prints. The CLI keeps
// owning the token exchange, the refresh cycle, and the credential store, which
// is the same boundary the rest of this plugin respects.
//
// Pure text in, pure state out — the terminal I/O lives in server.ts.
import type { ProviderKind } from "./usage";

export type LoginState =
  | "starting"
  | "awaiting-approval"
  | "awaiting-code"
  | "verifying"
  | "connected"
  | "failed";

/** What a provider's login can offer, and what it needs from the user. */
export interface ProviderLoginSupport {
  /** The command that performs the provider's own OAuth flow. */
  command: (profileDirectory: string) => string;
  /** Where the CLI leaves credentials, relative to the isolated profile. */
  credentialPath: (profileDirectory: string) => string;
  /**
   * True when the browser hands the user a code to paste back (Anthropic's
   * flow). False when the CLI completes on its own (device code, local
   * callback).
   */
  pastesCodeBack: boolean;
  /** Shown before the flow starts, so the user knows what will happen. */
  summary: string;
  /** Host substrings a sign-in URL from this CLI must match. */
  urlHosts: readonly string[];
  failurePhrases: readonly string[];
}

/** Single-quote for POSIX shells: the profile path is ours, but never trust it. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export const PROVIDER_LOGIN: Record<ProviderKind, ProviderLoginSupport> = {
  claude: {
    // Anthropic's long-lived-token flow: OAuth with PKCE in the browser, then
    // a code pasted back. A one-year token needs no refresh, which keeps this
    // plugin out of Claude Code's token rotation.
    command: (dir) =>
      `CLAUDE_CONFIG_DIR=${shellQuote(dir)} claude setup-token`,
    credentialPath: (dir) => `${dir}/.credentials.json`,
    pastesCodeBack: true,
    summary:
      "Opens Anthropic's sign-in page through Claude Code's own OAuth flow, then asks for the code it gives you.",
    urlHosts: ["claude.com", "claude.ai", "anthropic.com"],
    failurePhrases: ["invalid code", "login failed", "authentication failed"],
  },
  codex: {
    // OpenAI's device-authorization flow: the CLI polls, so nothing has to
    // catch a browser redirect.
    command: (dir) =>
      `CODEX_HOME=${shellQuote(dir)} codex login --device-auth`,
    credentialPath: (dir) => `${dir}/auth.json`,
    pastesCodeBack: false,
    summary:
      "Shows a one-time device code to enter on OpenAI's site; Codex finishes the sign-in itself.",
    urlHosts: ["auth.openai.com", "openai.com", "chatgpt.com"],
    failurePhrases: ["login failed", "expired", "timed out", "cancelled"],
  },
  cursor: {
    // Cursor's CLI opens a browser session and waits. HOME is the only knob it
    // has for keeping a session out of the machine's default profile.
    command: (dir) =>
      `HOME=${shellQuote(dir)} NO_OPEN_BROWSER=1 cursor-agent login`,
    credentialPath: (dir) => `${dir}/.cursor/auth.json`,
    pastesCodeBack: false,
    summary:
      "Opens Cursor's sign-in page and waits for approval. Cursor keeps one session per machine, so this may replace the machine's current Cursor session.",
    urlHosts: ["cursor.com", "cursor.sh"],
    failurePhrases: ["login failed", "authentication failed", "timed out"],
  },
};

export interface LoginProgress {
  /** The sign-in URL the CLI printed, once it has printed one. */
  url: string | null;
  /** Device code to type on the provider's site (OpenAI's flow). */
  userCode: string | null;
  /** The CLI is waiting for the code the browser handed the user. */
  needsCode: boolean;
  /** A long-lived token printed on success (Anthropic's flow). */
  token: string | null;
  failureMessage: string | null;
}

/* eslint-disable no-control-regex -- terminal output is escape codes. */
/**
 * OSC strings first: a hyperlink (`OSC 8`) carries a second copy of the URL
 * inside the escape, and dropping only the introducer would splice that copy
 * into the visible text.
 */
const OSC_PATTERN = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu;
const CSI_PATTERN =
  /[\u001B\u009B][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]/gu;
/** Stray bells and other C0 controls a TUI emits while drawing. */
const CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
/* eslint-enable no-control-regex */

/**
 * Escapes out, rows in. A TUI ends a row with a bare carriage return as often
 * as with CRLF — Claude Code wraps its authorize URL that way — so CR becomes a
 * line break rather than being treated as whitespace inside the URL.
 */
export function stripAnsi(value: string): string {
  return value
    .replace(OSC_PATTERN, "")
    .replace(CSI_PATTERN, "")
    .replace(CONTROL_PATTERN, "")
    .replace(/\r\n?/gu, "\n");
}

/**
 * `OSC 8` hyperlink targets, in order. This is the authoritative copy of a
 * sign-in link: Claude Code prints the full URL inside the escape and only a
 * width-wrapped, colour-interleaved copy as visible text, so the escape is what
 * gets read rather than reassembled rows.
 *
 * Shape: `ESC ] 8 ; <params> ; <uri> BEL` (or ST).
 */
export function hyperlinkTargets(rawOutput: string): string[] {
  // eslint-disable-next-line no-control-regex -- terminal output is escape codes.
  const pattern = /\u001B\]8;[^;\u0007\u001B]*;([^\u0007\u001B]+)(?:\u0007|\u001B\\)/gu;
  return Array.from(rawOutput.matchAll(pattern), (match) => match[1] ?? "").filter(
    (target) => target.length > 0,
  );
}

/**
 * Width of the sign-in terminals this plugin opens. Shared with server.ts so
 * the wrap detection below can never drift from the terminal it reads.
 */
export const LOGIN_TERMINAL_COLUMNS = 120;

/**
 * A TUI hard-wraps a long URL across lines with no hyphen and no indent, so the
 * pieces are rejoined before anything tries to read them.
 *
 * A continuation is recognized by the preceding *physical* line having filled
 * the terminal. Judging by the merged length instead would keep swallowing
 * lines — the text after a rejoined URL is longer than one terminal row — so
 * each row's own width is what decides.
 */
export function unwrapUrls(
  text: string,
  columns = LOGIN_TERMINAL_COLUMNS,
): string {
  // Stripping escapes can shave a character or two off a filled row.
  const wrapLength = columns - 2;
  const rows: { text: string; physicalLength: number }[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const previous = rows.at(-1);
    if (
      previous !== undefined &&
      previous.physicalLength >= wrapLength &&
      /https?:\/\/\S*$/u.test(previous.text) &&
      /^\S/u.test(line)
    ) {
      previous.text += line;
      previous.physicalLength = line.length;
      continue;
    }
    rows.push({ text: line, physicalLength: line.length });
  }
  return rows.map((row) => row.text).join("\n");
}

const DEVICE_CODE_PATTERN = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/u;
const ANTHROPIC_TOKEN_PATTERN = /\bsk-ant-[A-Za-z0-9_-]{20,}\b/u;
/**
 * Claude Code's TUI positions text with cursor moves instead of spaces, so
 * stripped output reads "Pastecodehereifprompted". Every phrase this module
 * matches therefore treats spaces as optional.
 */
function phrasePattern(phrase: string): RegExp {
  return new RegExp(phrase.replaceAll(" ", "\\s*"), "iu");
}

const CODE_PROMPT_PATTERN = phrasePattern(
  "paste code|enter the code|paste it here",
);

export function parseLoginOutput(
  kind: ProviderKind,
  rawOutput: string,
): LoginProgress {
  const support = PROVIDER_LOGIN[kind];
  const text = unwrapUrls(stripAnsi(rawOutput));

  // Hyperlink escapes hold the URL exactly as printed; the visible rows are the
  // fallback for CLIs that print a plain link. Later prints supersede earlier
  // ones, so a retried flow shows its newest URL.
  const fromHyperlinks = hyperlinkTargets(rawOutput).filter((candidate) =>
    support.urlHosts.some((host) => candidate.includes(host)),
  );
  const fromText = (text.match(/https?:\/\/[^\s"'<>]+/gu) ?? [])
    .filter((candidate) => support.urlHosts.some((host) => candidate.includes(host)))
    .map((candidate) => candidate.replace(/[.,);]+$/u, ""));
  const url =
    fromHyperlinks.at(-1) ??
    // Only trust reassembled text when no escape carried the link.
    fromText.at(-1) ??
    null;

  const failurePhrase = support.failurePhrases.find((phrase) =>
    phrasePattern(phrase).test(text),
  );

  return {
    url,
    userCode: kind === "codex" ? (DEVICE_CODE_PATTERN.exec(text)?.[0] ?? null) : null,
    needsCode: support.pastesCodeBack && CODE_PROMPT_PATTERN.test(text),
    token:
      kind === "claude" ? (ANTHROPIC_TOKEN_PATTERN.exec(text)?.[0] ?? null) : null,
    failureMessage: failurePhrase
      ? `The ${kind} CLI reported: ${failurePhrase}.`
      : null,
  };
}

export interface LoginStateInput {
  kind: ProviderKind;
  progress: LoginProgress;
  /** The CLI's credential file has appeared in the isolated profile. */
  credentialReady: boolean;
  /** The login process has exited. */
  exited: boolean;
}

/**
 * The state the dialog paints. `verifying` means the credential is in hand and
 * the account is being probed; only a successful probe reaches `connected`,
 * which the server decides.
 */
export function resolveLoginState(input: LoginStateInput): LoginState {
  if (input.progress.failureMessage !== null) {
    return "failed";
  }
  if (input.kind === "claude" ? input.progress.token !== null : input.credentialReady) {
    return "verifying";
  }
  if (input.exited) {
    // Exited without leaving anything behind: the user cancelled, or the CLI
    // gave up. Either way there is nothing to connect.
    return "failed";
  }
  if (input.progress.needsCode) {
    return "awaiting-code";
  }
  return input.progress.url === null ? "starting" : "awaiting-approval";
}
