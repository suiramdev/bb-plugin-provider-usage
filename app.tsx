// bb-plugin-provider-usage — frontend entry.
//
// The plugin page is split per provider: a small display section, then one
// section for Claude, Codex, and Cursor. Each provider section lists its own
// accounts and owns an "Add new account" button that runs that provider's own
// sign-in flow (see lib/login.ts for why the provider's CLI performs it).
//
// The sidebar footer strip is registered at the bottom as a content script,
// because BB's footer slot is host-rendered chrome rather than a component.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  rpcContract,
  UsageCandidate,
  UsageCredential,
  UsageSnapshot,
} from "./server";
import { FOOTER_REFRESH_EVENT, type FooterBarsMode } from "./lib/footer-strip";
import { PROVIDER_LOGIN, type LoginState } from "./lib/login";
import { mountSidebarFooterBars } from "./sidebar-footer-bars";
import {
  PROVIDER_KINDS,
  PROVIDER_LABELS,
  barPercent,
  formatBarValue,
  formatResetHint,
  isAccountVisible,
  severityOf,
  statusHint,
  statusLabel,
  summarize,
  type AccountUsage,
  type DisplayMode,
  type ProviderKind,
  type UsageWindow,
} from "./lib/usage";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type CredentialType = UsageCredential["type"];

const LOGIN_POLL_INTERVAL_MS = 1_500;

const CREDENTIAL_FIELDS: Record<
  CredentialType,
  { label: string; placeholder: string; hint: string }
> = {
  // Each label names the value being typed, never the source it came from: the
  // source is what the select above already says, and repeating it there and
  // here read as a stutter ("Profile directory / Profile directory").
  "profile-dir": {
    label: "Directory path",
    placeholder: "/Users/me/.claude-work",
    hint: "A harness config directory (CLAUDE_CONFIG_DIR, CODEX_HOME, or a Cursor config folder). Its credentials are re-read on every refresh, so the harness keeps owning the tokens.",
  },
  keychain: {
    label: "Keychain service",
    placeholder: "Claude Code-credentials-7af6b1a1",
    hint: "A keychain entry on the machine running BB. Claude Code writes one per signed-in profile.",
  },
  token: {
    label: "Access token",
    placeholder: "sk-ant-oat01-…",
    hint: "Used as-is and never refreshed, so the account reports as expired once the token ages out.",
  },
};

const PROVIDER_SECTIONS: Record<
  ProviderKind,
  { title: string; description: string }
> = {
  claude: {
    title: "Claude",
    description:
      "Claude Code's account on each machine, plus any extra Anthropic account you sign into here.",
  },
  codex: {
    title: "Codex",
    description:
      "Codex CLI's ChatGPT account on each machine, plus any extra OpenAI account you sign into here.",
  },
  cursor: {
    title: "Cursor",
    description:
      "Cursor's session on each machine. Cursor keeps one session per machine, so a new sign-in replaces it.",
  },
};

function barToneClass(usedPercent: number): string {
  switch (severityOf(usedPercent)) {
    case "critical":
      return "bg-destructive";
    case "warning":
      return "bg-amber-500";
    case "normal":
      return "bg-primary";
  }
}

function UsageBar({
  window: usageWindow,
  mode,
  generatedAt,
}: {
  window: UsageWindow;
  mode: DisplayMode;
  generatedAt: number;
}) {
  const value = barPercent(usageWindow.usedPercent, mode);
  const reset = formatResetHint(usageWindow.resetsAt, generatedAt);
  const cost = usageWindow.cost
    ? `$${(usageWindow.cost.usedUsdCents / 100).toFixed(2)} of $${(usageWindow.cost.limitUsdCents / 100).toFixed(2)}`
    : null;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{usageWindow.label}</span>
        <span className="font-medium tabular-nums">
          {formatBarValue(usageWindow.usedPercent, mode)}
        </span>
      </div>
      <div
        role="meter"
        aria-label={`${usageWindow.label}: ${formatBarValue(usageWindow.usedPercent, mode)}`}
        aria-valuenow={Math.round(value)}
        aria-valuemin={0}
        aria-valuemax={100}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={`h-full rounded-full transition-[width] duration-300 ${barToneClass(usageWindow.usedPercent)}`}
          style={{ width: `${value}%` }}
        />
      </div>
      {(reset ?? cost) ? (
        <p className="text-[11px] text-muted-foreground">
          {[cost, reset].filter(Boolean).join(" · ")}
        </p>
      ) : null}
    </div>
  );
}

function AccountRow({
  account,
  mode,
  onDisconnect,
  onReauth,
}: {
  account: AccountUsage;
  mode: DisplayMode;
  onDisconnect: (() => void) | null;
  onReauth: (() => void) | null;
}) {
  const identity = [account.planLabel, account.accountEmail, account.hostName]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const hint = statusHint(account);
  return (
    // No box of its own: BB wraps every settings section in a bordered surface,
    // so a bordered row here would be a card inside a card. The list's dividers
    // separate accounts instead.
    <li className="py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="truncate text-sm font-medium">{account.label}</p>
            {account.source === "custom" ? (
              <Badge variant="secondary">Added</Badge>
            ) : null}
            {account.status === "ok" ? null : (
              <Badge variant="outline" className="text-muted-foreground">
                {statusLabel(account)}
              </Badge>
            )}
          </div>
          {identity ? (
            <p className="truncate text-xs text-muted-foreground">{identity}</p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onReauth ? (
            <Button size="sm" variant="outline" onClick={onReauth}>
              Re-authenticate
            </Button>
          ) : null}
          {onDisconnect ? (
            <Button size="sm" variant="ghost" onClick={onDisconnect}>
              Remove
            </Button>
          ) : null}
        </div>
      </div>
      {account.status === "ok" ? (
        account.windows.length > 0 ? (
          <div className="mt-3 space-y-2.5">
            {account.windows.map((usageWindow) => (
              <UsageBar
                key={`${account.key}:${usageWindow.label}`}
                window={usageWindow}
                mode={mode}
                generatedAt={account.fetchedAt}
              />
            ))}
          </div>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">
            This account reports no usage windows.
          </p>
        )
      ) : (account.message ?? hint) ? (
        <p className="mt-2 text-xs text-muted-foreground">
          {account.message ?? hint}
        </p>
      ) : null}
    </li>
  );
}

/**
 * One snapshot reader per mounted section. The sections stay in step through
 * BB's realtime signal rather than by lifting state into a shared store the
 * host would have to own.
 */
function useSnapshot(): {
  snapshot: UsageSnapshot | null;
  reload: (refresh: boolean) => Promise<void>;
  apply: (next: UsageSnapshot) => void;
  reportError: (error: unknown) => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null);

  // Also nudges the sidebar footer strip, which is a content script with no
  // access to plugin hooks.
  const apply = useCallback((next: UsageSnapshot) => {
    setSnapshot(next);
    window.dispatchEvent(new Event(FOOTER_REFRESH_EVENT));
  }, []);

  const reload = useCallback(
    async (refresh: boolean) => {
      apply(await rpc.call("snapshot", refresh ? { refresh: true } : {}));
    },
    [apply, rpc],
  );

  const reportError = useCallback((error: unknown) => {
    toast.error(error instanceof Error ? error.message : String(error));
  }, []);

  useEffect(() => {
    void reload(false).catch(reportError);
  }, [reload, reportError]);

  useRealtime("usage", () => {
    void reload(false).catch(reportError);
  });

  return { snapshot, reload, apply, reportError };
}

function CopyableUrl({ url }: { url: string }) {
  return (
    <div className="flex items-center gap-2">
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="min-w-0 flex-1 truncate text-xs text-foreground underline underline-offset-2"
      >
        {url}
      </a>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          void navigator.clipboard
            .writeText(url)
            .then(() => toast.success("Sign-in link copied."))
            .catch(() => toast.error("Could not copy the link."));
        }}
      >
        Copy
      </Button>
    </div>
  );
}

/** The provider's own sign-in flow, driven by its CLI and reported back here. */
function ProviderSignIn({
  kind,
  label,
  reauthAccountId,
  onConnected,
}: {
  kind: ProviderKind;
  label: string;
  /**
   * Renews an account that is already connected, instead of adding one. The
   * flow is identical; only the account the credential lands on differs.
   */
  reauthAccountId?: string;
  onConnected: (snapshot: UsageSnapshot) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [loginId, setLoginId] = useState<string | null>(null);
  const [state, setState] = useState<LoginState>("starting");
  const [url, setUrl] = useState<string | null>(null);
  const [userCode, setUserCode] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [profileDirectory, setProfileDirectory] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [isStarting, setIsStarting] = useState(false);
  const activeLogin = useRef<string | null>(null);
  const settled = useRef(false);
  // The rpc handle is not referentially stable across renders, and cancelling
  // is an unmount concern only: reading it through a ref keeps a re-render from
  // tearing down the sign-in that just started.
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;

  // Closing the dialog mid-flow must not leave a login process running.
  useEffect(
    () => () => {
      const pending = activeLogin.current;
      if (pending !== null) {
        void rpcRef.current
          .call("cancelLogin", { loginId: pending })
          .catch(() => {
            // The plugin may already have settled or dropped it.
          });
      }
    },
    [],
  );

  useEffect(() => {
    if (loginId === null) {
      return;
    }
    let stopped = false;
    const poll = async () => {
      const status = await rpcRef.current.call("loginStatus", { loginId });
      if (stopped) {
        return;
      }
      setState(status.state);
      setUrl(status.url);
      setUserCode(status.userCode);
      setMessage(status.message);
      if (status.state === "connected" || status.state === "failed") {
        settled.current = true;
        activeLogin.current = null;
      }
      if (status.state === "connected" && status.snapshot !== null) {
        onConnected(status.snapshot);
      }
    };
    void poll().catch(() => undefined);
    const timer = window.setInterval(() => {
      if (settled.current) {
        return;
      }
      void poll().catch(() => undefined);
    }, LOGIN_POLL_INTERVAL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [loginId, onConnected]);

  const start = useCallback(() => {
    setIsStarting(true);
    setState("starting");
    setUrl(null);
    setUserCode(null);
    setMessage(null);
    settled.current = false;
    void (
      reauthAccountId === undefined
        ? rpcRef.current.call("beginLogin", { kind, label, hostId: null })
        : rpcRef.current.call("beginReauth", { accountId: reauthAccountId })
    )
      .then((begun) => {
        activeLogin.current = begun.loginId;
        setLoginId(begun.loginId);
        setProfileDirectory(begun.profileDirectory);
      })
      .catch((error: unknown) => {
        setState("failed");
        setMessage(error instanceof Error ? error.message : String(error));
      })
      .finally(() => setIsStarting(false));
  }, [kind, label, reauthAccountId]);

  if (loginId === null) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">
          {PROVIDER_LOGIN[kind].summary}
        </p>
        <Button size="sm" disabled={isStarting} onClick={start}>
          {isStarting ? "Starting…" : `Sign in with ${PROVIDER_LABELS[kind]}`}
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {state === "starting" ? (
        <p className="text-xs text-muted-foreground">
          Starting {PROVIDER_LABELS[kind]}'s sign-in…
        </p>
      ) : null}

      {url !== null &&
      (state === "awaiting-approval" || state === "awaiting-code") ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Open this link and approve the sign-in:
          </p>
          <CopyableUrl url={url} />
          {userCode !== null ? (
            <p className="text-xs text-muted-foreground">
              Enter this one-time code:{" "}
              <span className="font-medium tracking-widest text-foreground">
                {userCode}
              </span>
            </p>
          ) : null}
        </div>
      ) : null}

      {state === "awaiting-code" ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Paste the whole code the browser shows, including the part after the
            “#”.
          </p>
          <div className="flex items-center gap-2">
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder="Paste the code from the browser"
              aria-label="Sign-in code"
            />
            <Button
              size="sm"
              disabled={code.trim().length === 0}
              onClick={() => {
                void rpc
                  .call("submitLoginCode", { loginId, code })
                  .then((result) => {
                    if (!result.ok) {
                      toast.error(result.message ?? "Could not send the code.");
                      return;
                    }
                    setCode("");
                    setState("verifying");
                  })
                  .catch((error: unknown) => {
                    toast.error(
                      error instanceof Error ? error.message : String(error),
                    );
                  });
              }}
            >
              Submit
            </Button>
          </div>
        </div>
      ) : null}

      {state === "awaiting-approval" && url === null ? (
        <p className="text-xs text-muted-foreground">
          Waiting for {PROVIDER_LABELS[kind]} to print its sign-in link…
        </p>
      ) : null}

      {state === "verifying" ? (
        <p className="text-xs text-muted-foreground">
          Checking the sign-in with {PROVIDER_LABELS[kind]}…
        </p>
      ) : null}

      {state === "failed" ? (
        <div className="space-y-2">
          <p className="text-xs text-destructive">
            {message ?? "The sign-in did not complete."}
          </p>
          <Button size="sm" variant="outline" onClick={start}>
            Try again
          </Button>
        </div>
      ) : null}

      {profileDirectory !== null && state !== "failed" ? (
        <p className="text-[11px] text-muted-foreground">
          Credentials stay in {profileDirectory}, separate from this machine's
          own {PROVIDER_LABELS[kind]} sign-in.
        </p>
      ) : null}
    </div>
  );
}

/** The manual paths: a detected profile, or a credential typed by hand. */
function ManualConnect({
  kind,
  label,
  onConnected,
}: {
  kind: ProviderKind;
  label: string;
  onConnected: (snapshot: UsageSnapshot) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [candidates, setCandidates] = useState<UsageCandidate[] | null>(null);
  const [credentialType, setCredentialType] =
    useState<CredentialType>("profile-dir");
  const [credentialValue, setCredentialValue] = useState("");
  const [accountId, setAccountId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void rpc
      .call("discoverCandidates")
      .then((result) =>
        setCandidates(
          result.candidates.filter((candidate) => candidate.kind === kind),
        ),
      )
      .catch(() => setCandidates([]));
  }, [kind, rpc]);

  const connect = useCallback(
    async (input: {
      label: string;
      hostId: string | null;
      credential: UsageCredential;
    }) => {
      setBusy(true);
      try {
        const result = await rpc.call("connectAccount", { kind, ...input });
        if (!result.ok || result.snapshot === null) {
          toast.error(result.error ?? "Could not read usage for that account.");
          return;
        }
        onConnected(result.snapshot);
        toast.success("Account connected.");
        setCredentialValue("");
        setAccountId("");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [kind, onConnected, rpc],
  );

  const field = CREDENTIAL_FIELDS[credentialType];
  // Ids, not indexes: three provider sections mount their own copy of this
  // form, and a duplicated id would point every label at the first one.
  const credentialFieldId = useId();
  const accountIdFieldId = useId();
  const sourceLabelId = useId();
  const sourceTriggerId = useId();

  return (
    <div className="space-y-3">
      <section className="space-y-2">
        <h4 className="text-xs font-medium text-muted-foreground">
          Detected on your machines
        </h4>
        {candidates === null ? (
          <p className="text-xs text-muted-foreground">Scanning…</p>
        ) : candidates.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No other {PROVIDER_LABELS[kind]} profile found.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {candidates.map((candidate) => (
              <li
                key={`${candidate.kind}:${candidate.detail}`}
                className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
              >
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium">
                    {candidate.label}
                  </p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {candidate.detail}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || candidate.alreadyTracked}
                  onClick={() => {
                    void connect({
                      label: candidate.label,
                      hostId: candidate.hostId,
                      credential: candidate.credential,
                    });
                  }}
                >
                  {candidate.alreadyTracked ? "Tracked" : "Connect"}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2 border-t border-border pt-3">
        <h4 className="text-xs font-medium text-muted-foreground">
          Use an existing credential
        </h4>
        <div className="space-y-1.5">
          <span
            id={sourceLabelId}
            className="block text-xs font-medium text-foreground"
          >
            Credential source
          </span>
          <Select
            value={credentialType}
            onValueChange={(next) => {
              setCredentialType(next as CredentialType);
              setCredentialValue("");
            }}
          >
            {/* The trigger names its own content as well as its label, so a
                reader hears the chosen source and not just the field: an
                `aria-label` alone would replace the value it is meant to
                describe. */}
            <SelectTrigger
              id={sourceTriggerId}
              aria-labelledby={`${sourceLabelId} ${sourceTriggerId}`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="profile-dir">Profile directory</SelectItem>
              <SelectItem value="keychain">macOS keychain</SelectItem>
              <SelectItem value="token">Pasted token</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <label
            htmlFor={credentialFieldId}
            className="block text-xs font-medium text-foreground"
          >
            {field.label}
          </label>
          <Input
            id={credentialFieldId}
            value={credentialValue}
            onChange={(event) => setCredentialValue(event.target.value)}
            placeholder={field.placeholder}
            type={credentialType === "token" ? "password" : "text"}
          />
        </div>
        {credentialType === "token" && kind === "codex" ? (
          <div className="space-y-1.5">
            <label
              htmlFor={accountIdFieldId}
              className="block text-xs font-medium text-foreground"
            >
              ChatGPT account id (optional)
            </label>
            <Input
              id={accountIdFieldId}
              value={accountId}
              onChange={(event) => setAccountId(event.target.value)}
              placeholder="acct_…"
            />
          </div>
        ) : null}
        <p className="text-[11px] text-muted-foreground">{field.hint}</p>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || credentialValue.trim().length === 0}
          onClick={() => {
            const trimmed = credentialValue.trim();
            const credential: UsageCredential =
              credentialType === "profile-dir"
                ? { type: "profile-dir", path: trimmed }
                : credentialType === "keychain"
                  ? { type: "keychain", service: trimmed }
                  : {
                      type: "token",
                      accessToken: trimmed,
                      accountId: accountId.trim() || null,
                    };
            void connect({ label, hostId: null, credential });
          }}
        >
          Connect credential
        </Button>
      </section>
    </div>
  );
}

function AddAccountDialog({
  kind,
  open,
  onOpenChange,
  suggestedLabel,
  onConnected,
}: {
  kind: ProviderKind;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  suggestedLabel: string;
  onConnected: (snapshot: UsageSnapshot) => void;
}) {
  const [label, setLabel] = useState(suggestedLabel);
  const [showManual, setShowManual] = useState(false);
  const labelFieldId = useId();

  useEffect(() => {
    if (open) {
      setLabel(suggestedLabel);
      setShowManual(false);
    }
  }, [open, suggestedLabel]);

  const connected = useCallback(
    (snapshot: UsageSnapshot) => {
      onConnected(snapshot);
      onOpenChange(false);
    },
    [onConnected, onOpenChange],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a {PROVIDER_LABELS[kind]} account</DialogTitle>
          <DialogDescription>
            Track another {PROVIDER_LABELS[kind]} subscription beside the one
            this machine's harness is signed into.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor={labelFieldId}
              className="block text-xs font-medium text-foreground"
            >
              Account label
            </label>
            <Input
              id={labelFieldId}
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={suggestedLabel}
            />
          </div>
          <ProviderSignIn
            kind={kind}
            label={label.trim() || suggestedLabel}
            onConnected={connected}
          />
          {showManual ? (
            <div className="border-t border-border pt-3">
              <ManualConnect
                kind={kind}
                label={label.trim() || suggestedLabel}
                onConnected={connected}
              />
            </div>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className="px-0 text-xs text-muted-foreground"
              onClick={() => setShowManual(true)}
            >
              Or connect an existing credential instead
            </Button>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Signing an existing account back in. Deliberately not the add dialog with a
 * different title: there is no label to choose and no manual-credential path,
 * because the account already knows what it is — only its credential is stale.
 */
function ReauthDialog({
  account,
  open,
  onOpenChange,
  onConnected,
}: {
  account: AccountUsage | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onConnected: (snapshot: UsageSnapshot) => void;
}) {
  const connected = useCallback(
    (snapshot: UsageSnapshot) => {
      onConnected(snapshot);
      onOpenChange(false);
    },
    [onConnected, onOpenChange],
  );

  if (account === null) {
    return null;
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Reconnect {account.label}</DialogTitle>
          <DialogDescription>
            Sign in to {PROVIDER_LABELS[account.kind]} again for this account.
            It keeps its name and its place in this list.
          </DialogDescription>
        </DialogHeader>

        <ProviderSignIn
          kind={account.kind}
          label={account.label}
          reauthAccountId={account.key.slice("custom:".length)}
          onConnected={connected}
        />

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProviderSection({ kind }: { kind: ProviderKind }) {
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot, apply, reportError } = useSnapshot();
  const [isAdding, setIsAdding] = useState(false);
  const [reauthing, setReauthing] = useState<AccountUsage | null>(null);

  const accounts = useMemo(
    () =>
      (snapshot?.accounts ?? []).filter(
        (account) =>
          account.kind === kind &&
          isAccountVisible(account, snapshot?.showDisconnected ?? false),
      ),
    [kind, snapshot],
  );

  const mode: DisplayMode = snapshot?.displayMode ?? "used";
  const addedCount = (snapshot?.connectedAccounts ?? []).filter(
    (account) => account.kind === kind,
  ).length;
  const suggestedLabel = `${PROVIDER_LABELS[kind]} account ${addedCount + 2}`;

  return (
    <div className="space-y-3">
      {accounts.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {snapshot === null
            ? "Loading usage…"
            : `No ${PROVIDER_LABELS[kind]} account is reporting usage. Sign in below, or on a connected machine with its CLI.`}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {accounts.map((account) => (
            <AccountRow
              key={account.key}
              account={account}
              mode={mode}
              onDisconnect={
                account.source === "custom"
                  ? () => {
                      void rpc
                        .call("disconnectAccount", {
                          id: account.key.slice("custom:".length),
                        })
                        .then((result) => apply(result.snapshot))
                        .catch(reportError);
                    }
                  : null
              }
              onReauth={
                // Only accounts connected here: a default row is the machine's
                // own harness session, and signing that in again belongs to
                // that machine's CLI, not to this page.
                account.source === "custom" && account.status !== "ok"
                  ? () => setReauthing(account)
                  : null
              }
            />
          ))}
        </ul>
      )}

      <Button size="sm" variant="outline" onClick={() => setIsAdding(true)}>
        Add new account
      </Button>

      <AddAccountDialog
        kind={kind}
        open={isAdding}
        onOpenChange={setIsAdding}
        suggestedLabel={suggestedLabel}
        onConnected={apply}
      />

      <ReauthDialog
        account={reauthing}
        open={reauthing !== null}
        onOpenChange={(next) => {
          if (!next) {
            setReauthing(null);
          }
        }}
        onConnected={apply}
      />
    </div>
  );
}

function DisplaySection() {
  const { snapshot, reload, apply, reportError } = useSnapshot();
  const rpc = useRpc<typeof rpcContract>();
  const [isRefreshing, setIsRefreshing] = useState(false);

  const mode: DisplayMode = snapshot?.displayMode ?? "used";
  const footerBars: FooterBarsMode = snapshot?.footerBars ?? "account";

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-xs text-muted-foreground">
        {snapshot ? summarize(snapshot.accounts, mode) : "Loading usage…"}
      </p>
      <div className="flex items-center gap-2">
        <Select
          value={footerBars}
          onValueChange={(next) => {
            void rpc
              .call("updateDisplay", { footerBars: next as FooterBarsMode })
              .then((result) => apply(result.snapshot))
              .catch(reportError);
          }}
        >
          <SelectTrigger
            className="h-8 w-[10.5rem]"
            aria-label="Footer bars mode"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="account">Footer: per account</SelectItem>
            <SelectItem value="window">Footer: per window</SelectItem>
            <SelectItem value="off">Footer: off</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={mode}
          onValueChange={(next) => {
            void rpc
              .call("updateDisplay", { displayMode: next as DisplayMode })
              .then((result) => apply(result.snapshot))
              .catch(reportError);
          }}
        >
          <SelectTrigger
            className="h-8 w-[9.5rem]"
            aria-label="Bar display mode"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="used">Show % used</SelectItem>
            <SelectItem value="remaining">Show % remaining</SelectItem>
          </SelectContent>
        </Select>
        <Button
          size="sm"
          variant="outline"
          disabled={isRefreshing}
          onClick={() => {
            setIsRefreshing(true);
            void reload(true)
              .catch(reportError)
              .finally(() => setIsRefreshing(false));
          }}
        >
          {isRefreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "display",
    title: "Provider usage",
    description:
      "How usage reads across this page and the sidebar footer, for every provider below.",
    component: DisplaySection,
  });

  for (const kind of PROVIDER_KINDS) {
    app.slots.settingsSection({
      id: kind,
      title: PROVIDER_SECTIONS[kind].title,
      description: PROVIDER_SECTIONS[kind].description,
      component: () => <ProviderSection kind={kind} />,
    });
  }

  app.slots.sidebarFooterAction({
    id: "usage",
    title: "AI provider usage",
    icon: "ChartColumn",
    run: ({ openSettings }) => openSettings(),
  });

  // The footer slot itself is host-rendered chrome, so the live bars are drawn
  // by a content script that owns its own DOM inside BB's sidebar footer.
  app.contentScripts.register({
    id: "sidebar-footer-bars",
    mount: ({ pluginId, signal }) =>
      mountSidebarFooterBars({ pluginId, signal }),
  });
});
