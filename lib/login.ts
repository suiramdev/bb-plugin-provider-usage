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

/** A phrase a CLI prints when its flow went wrong, and what to say about it. */
export interface LoginFailure {
  /** Matched against the CLI's output with spaces optional. */
  phrase: string;
  /**
   * Shown instead of echoing the phrase. Omitted when the CLI's own wording is
   * already the clearest thing to say.
   */
  message?: string;
}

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
  failurePhrases: readonly LoginFailure[];
}

/** Single-quote for POSIX shells: the profile path is ours, but never trust it. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export const PROVIDER_LOGIN: Record<ProviderKind, ProviderLoginSupport> = {
  claude: {
    // Claude Code's own account sign-in: OAuth with PKCE in the browser, then a
    // code pasted back, and the credential lands wherever the harness keeps it.
    //
    // Not `claude setup-token`. That mints a long-lived token, which is
    // tempting — it never needs refreshing — but it is granted `user:inference`
    // alone, and the usage endpoint answers 403 to anything without
    // `user:profile`. A sign-in asks for the full set Claude Code itself uses.
    command: (dir) =>
      `CLAUDE_CONFIG_DIR=${shellQuote(dir)} claude auth login --claudeai`,
    credentialPath: (dir) => `${dir}/.credentials.json`,
    pastesCodeBack: true,
    summary:
      "Opens Anthropic's sign-in page through Claude Code's own OAuth flow, then asks for the code it gives you. Claude Code also opens your default browser: if it is already signed in to Claude, the flow can finish there on its own and connect that account, so sign out or use a private window to add a different one.",
    urlHosts: ["claude.com", "claude.ai", "anthropic.com"],
    failurePhrases: [
      // Claude Code stays open and offers a retry, but its next prompt is a
      // fresh exchange the pasted code can no longer satisfy, so the attempt is
      // reported as over rather than silently asking for the same code again.
      {
        phrase: "oauth error",
        message:
          "Anthropic rejected that code. Copy the whole code from the browser — it includes the part after the `#` — and start the sign-in again.",
      },
      {
        phrase: "press enter to retry",
        message:
          "Anthropic rejected that code. Copy the whole code from the browser — it includes the part after the `#` — and start the sign-in again.",
      },
      { phrase: "invalid code" },
      { phrase: "login failed" },
      { phrase: "authentication failed" },
    ],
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
    failurePhrases: [
      { phrase: "login failed" },
      { phrase: "expired" },
      { phrase: "timed out" },
      { phrase: "cancelled" },
    ],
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
    failurePhrases: [
      { phrase: "login failed" },
      { phrase: "authentication failed" },
      { phrase: "timed out" },
    ],
  },
};

/**
 * BB serves a terminal's output only while its session runs, and Claude Code
 * prints its token milliseconds before exiting — so a flow read at the wrong
 * moment loses the very thing it was waiting for. The CLI therefore runs inside
 * a shell that outlives it: the session stays readable afterwards, and a marker
 * the shell prints, rather than the session's status, is what says the CLI is
 * done. The trailing sleep is a ceiling, not a schedule; the terminal is closed
 * as soon as the flow settles.
 */
export const LOGIN_KEEPALIVE_SECONDS = 900;

/**
 * Matched against the *rendered* marker, so a shell that echoes its own command
 * line cannot be mistaken for the CLI having exited.
 */
const EXIT_MARKER_PATTERN = /\[bb-login-exit:(\d{1,3})\]/u;

export function loginShellCommand(
  kind: ProviderKind,
  profileDirectory: string,
  keepAliveSeconds = LOGIN_KEEPALIVE_SECONDS,
): string {
  const command = PROVIDER_LOGIN[kind].command(profileDirectory);
  return `${command}; printf '\\n[bb-login-exit:%s]\\n' "$?"; sleep ${keepAliveSeconds}`;
}

export interface LoginProgress {
  /** The sign-in URL the CLI printed, once it has printed one. */
  url: string | null;
  /** Device code to type on the provider's site (OpenAI's flow). */
  userCode: string | null;
  /** The CLI is waiting for the code the browser handed the user. */
  needsCode: boolean;
  /** The CLI's exit status, once its keep-alive shell has reported one. */
  exitCode: number | null;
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

export interface ParseLoginOptions {
  /**
   * How much of the output a submitted code has already answered. A TUI's
   * prompt stays in the scrollback forever, so without this the flow would keep
   * asking for a code the user has already given.
   */
  answeredOffset?: number;
}

export function parseLoginOutput(
  kind: ProviderKind,
  rawOutput: string,
  options: ParseLoginOptions = {},
): LoginProgress {
  const support = PROVIDER_LOGIN[kind];
  const text = unwrapUrls(stripAnsi(rawOutput));
  const answeredOffset = options.answeredOffset ?? 0;
  // Only a prompt printed after the last submission is still unanswered.
  const unanswered =
    answeredOffset > 0 ? stripAnsi(rawOutput.slice(answeredOffset)) : text;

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

  const failure = support.failurePhrases.find((candidate) =>
    phrasePattern(candidate.phrase).test(text),
  );
  const exitMatch = EXIT_MARKER_PATTERN.exec(text);

  return {
    url,
    userCode: kind === "codex" ? (DEVICE_CODE_PATTERN.exec(text)?.[0] ?? null) : null,
    needsCode: support.pastesCodeBack && CODE_PROMPT_PATTERN.test(unanswered),
    exitCode: exitMatch ? Number(exitMatch[1]) : null,
    failureMessage: failure
      ? (failure.message ?? `The ${kind} CLI reported: ${failure.phrase}.`)
      : null,
  };
}

export interface LoginStateInput {
  progress: LoginProgress;
  /**
   * The credential the CLI writes has appeared — a file in the isolated
   * profile, or the keychain entry that profile maps to.
   */
  credentialReady: boolean;
  /** The login process has exited. */
  exited: boolean;
  /** A code has been handed to the CLI and no answer has come back yet. */
  codeSubmitted?: boolean;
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
  if (input.credentialReady) {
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
  if (input.codeSubmitted === true) {
    // The code is with the CLI, which has neither printed a token nor
    // complained yet.
    return "verifying";
  }
  return input.progress.url === null ? "starting" : "awaiting-approval";
}
