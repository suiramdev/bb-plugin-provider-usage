// bb-plugin-provider-usage — frontend entry.
//
// The sidebar footer action is host-rendered chrome (icon, tooltip, and `run`
// only), so activating it opens this plugin's page in Tools, where the
// settingsSection below paints the percentage bars for every tracked account.
import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type {
  rpcContract,
  UsageCandidate,
  UsageCredential,
  UsageSnapshot,
} from "./server";
import {
  FOOTER_REFRESH_EVENT,
  type FooterBarsMode,
} from "./lib/footer-strip";
import { mountSidebarFooterBars } from "./sidebar-footer-bars";
import {
  PROVIDER_LABELS,
  barPercent,
  formatBarValue,
  formatResetHint,
  severityOf,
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

interface ConnectAccountInput {
  kind: ProviderKind;
  label: string;
  hostId: string | null;
  credential: UsageCredential;
}

const CREDENTIAL_FIELDS: Record<
  CredentialType,
  { label: string; placeholder: string; hint: string }
> = {
  "profile-dir": {
    label: "Profile directory",
    placeholder: "/Users/me/.claude-work",
    hint: "A harness config directory (CLAUDE_CONFIG_DIR, CODEX_HOME, or a Cursor config folder). Its credentials are re-read on every refresh, so the harness keeps owning the tokens.",
  },
  keychain: {
    label: "macOS keychain service",
    placeholder: "Claude Code-credentials-7af6b1a1",
    hint: "A keychain entry on the machine running BB. Claude Code writes one per signed-in profile.",
  },
  token: {
    label: "OAuth access token",
    placeholder: "sk-ant-oat01-…",
    hint: "Used as-is and never refreshed, so the account reports as expired once the token ages out.",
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
}: {
  account: AccountUsage;
  mode: DisplayMode;
  onDisconnect: (() => void) | null;
}) {
  const identity = [account.planLabel, account.accountEmail, account.hostName]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium">{account.label}</span>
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
        {onDisconnect ? (
          <Button size="sm" variant="ghost" onClick={onDisconnect}>
            Remove
          </Button>
        ) : null}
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
      ) : account.message ? (
        <p className="mt-2 text-xs text-muted-foreground">{account.message}</p>
      ) : null}
    </div>
  );
}

function ConnectDialog({
  open,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onConnected: (snapshot: UsageSnapshot) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [candidates, setCandidates] = useState<UsageCandidate[] | null>(null);
  const [kind, setKind] = useState<ProviderKind>("claude");
  const [label, setLabel] = useState("");
  const [credentialType, setCredentialType] =
    useState<CredentialType>("profile-dir");
  const [credentialValue, setCredentialValue] = useState("");
  const [accountId, setAccountId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    setCandidates(null);
    void rpc
      .call("discoverCandidates")
      .then((result) => setCandidates(result.candidates))
      .catch(() => setCandidates([]));
  }, [open, rpc]);

  const connect = useCallback(
    async (input: ConnectAccountInput) => {
      setBusy(true);
      try {
        const result = await rpc.call("connectAccount", input);
        if (!result.ok || result.snapshot === null) {
          toast.error(result.error ?? "Could not read usage for that account.");
          return;
        }
        onConnected(result.snapshot);
        toast.success("Account connected.");
        onOpenChange(false);
        setLabel("");
        setCredentialValue("");
        setAccountId("");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [onConnected, onOpenChange, rpc],
  );

  const field = CREDENTIAL_FIELDS[credentialType];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Connect a provider account</DialogTitle>
          <DialogDescription>
            Track another subscription beside the accounts your harnesses are
            already signed into.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              Detected on your machines
            </h3>
            {candidates === null ? (
              <p className="text-xs text-muted-foreground">Scanning…</p>
            ) : candidates.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                No extra provider profiles found.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {candidates.map((candidate) => (
                  <li
                    key={`${candidate.kind}:${candidate.detail}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5"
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
                          kind: candidate.kind,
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

          <section className="space-y-2 border-t border-border pt-4">
            <h3 className="text-xs font-medium text-muted-foreground">
              Add manually
            </h3>
            <div className="grid grid-cols-2 gap-2">
              <Select
                value={kind}
                onValueChange={(next) => setKind(next as ProviderKind)}
              >
                <SelectTrigger aria-label="Provider">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(PROVIDER_LABELS) as ProviderKind[]).map(
                    (option) => (
                      <SelectItem key={option} value={option}>
                        {PROVIDER_LABELS[option]}
                      </SelectItem>
                    ),
                  )}
                </SelectContent>
              </Select>
              <Select
                value={credentialType}
                onValueChange={(next) => {
                  setCredentialType(next as CredentialType);
                  setCredentialValue("");
                }}
              >
                <SelectTrigger aria-label="Credential source">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="profile-dir">Profile directory</SelectItem>
                  <SelectItem value="keychain">macOS keychain</SelectItem>
                  <SelectItem value="token">Access token</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <Input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Label, e.g. Claude (work)"
              aria-label="Label"
            />
            <Input
              value={credentialValue}
              onChange={(event) => setCredentialValue(event.target.value)}
              placeholder={field.placeholder}
              aria-label={field.label}
              type={credentialType === "token" ? "password" : "text"}
            />
            {credentialType === "token" && kind === "codex" ? (
              <Input
                value={accountId}
                onChange={(event) => setAccountId(event.target.value)}
                placeholder="ChatGPT account id (optional)"
                aria-label="ChatGPT account id"
              />
            ) : null}
            <p className="text-[11px] text-muted-foreground">{field.hint}</p>
          </section>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={
              busy || label.trim().length === 0 || credentialValue.trim().length === 0
            }
            onClick={() => {
              const trimmed = credentialValue.trim();
              const credential =
                credentialType === "profile-dir"
                  ? { type: "profile-dir" as const, path: trimmed }
                  : credentialType === "keychain"
                    ? { type: "keychain" as const, service: trimmed }
                    : {
                        type: "token" as const,
                        accessToken: trimmed,
                        accountId: accountId.trim() || null,
                      };
              void connect({
                kind,
                label: label.trim(),
                hostId: null,
                credential,
              });
            }}
          >
            Connect
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function UsageSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);

  /**
   * Also nudges the sidebar footer strip: it is a content script with no
   * access to plugin hooks, so this in-page event is how it learns that the
   * user just changed something here.
   */
  const applySnapshot = useCallback((next: UsageSnapshot) => {
    setSnapshot(next);
    window.dispatchEvent(new Event(FOOTER_REFRESH_EVENT));
  }, []);

  const load = useCallback(
    async (refresh: boolean) => {
      applySnapshot(await rpc.call("snapshot", refresh ? { refresh: true } : {}));
    },
    [applySnapshot, rpc],
  );

  const reportError = useCallback((error: unknown) => {
    toast.error(error instanceof Error ? error.message : String(error));
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  useRealtime("usage", () => {
    void load(false);
  });

  const mode: DisplayMode = snapshot?.displayMode ?? "used";
  const footerBars: FooterBarsMode = snapshot?.footerBars ?? "account";
  const visible = (snapshot?.accounts ?? []).filter(
    (account) => account.status === "ok" || (snapshot?.showDisconnected ?? false),
  );

  return (
    <div className="space-y-3">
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
                .then((result) => applySnapshot(result.snapshot))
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
                .then((result) => applySnapshot(result.snapshot))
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
              void load(true)
                .catch(reportError)
                .finally(() => setIsRefreshing(false));
            }}
          >
            {isRefreshing ? "Refreshing…" : "Refresh"}
          </Button>
        </div>
      </div>

      {visible.length === 0 ? (
        <p className="rounded-lg border border-border p-3 text-xs text-muted-foreground">
          No provider account is reporting usage. Sign in with Codex CLI, Claude
          Code, or Cursor on a connected machine, or connect an account below.
        </p>
      ) : (
        <div className="space-y-2">
          {visible.map((account) => (
            <AccountRow
              key={account.key}
              account={account}
              mode={mode}
              onDisconnect={
                account.source === "custom"
                  ? () => {
                      const id = account.key.slice("custom:".length);
                      void rpc
                        .call("disconnectAccount", { id })
                        .then((result) => applySnapshot(result.snapshot))
                        .catch(reportError);
                    }
                  : null
              }
            />
          ))}
        </div>
      )}

      <Button
        size="sm"
        variant="outline"
        onClick={() => setIsConnecting(true)}
      >
        Connect another account
      </Button>

      <ConnectDialog
        open={isConnecting}
        onOpenChange={setIsConnecting}
        onConnected={applySnapshot}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "usage",
    title: "Provider usage",
    description:
      "Subscription windows for every AI provider account BB can see, including the ones you connect here.",
    component: UsageSection,
  });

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
