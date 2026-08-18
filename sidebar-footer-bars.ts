// The usage bars drawn inside BB's sidebar footer.
//
// BB's `sidebarFooterAction` slot is host-rendered chrome — it takes an icon,
// a tooltip, and a `run` callback, not a component — so live bars in the footer
// have to come from a trusted content script that owns its own DOM. This module
// is that script: plain DOM (no second React root), and fully reversible.
//
// Styling has one hard rule. The plugin's own stylesheet wraps every utility in
// `@scope ([data-bb-plugin="provider-usage"], …)`, and these nodes live in BB's
// footer, outside that scope — so the plugin's utilities never reach them. Only
// classes BB's own stylesheet ships can be borrowed here; anything BB does not
// use itself, including a palette colour like `amber-500` or an arbitrary width
// like `w-[3.5rem]`, silently resolves to nothing and has to be set inline.
//
// Every node, observer, listener, timer, and in-flight request created here is
// released by the returned disposer or by the mount signal aborting.
import {
  FOOTER_REFRESH_EVENT,
  footerBarStrip,
  type FooterBarRow,
} from "./lib/footer-strip";
import type { UsageSnapshot } from "./server";

/** BB's sidebar footer: a stable, documented host container. */
const FOOTER_SELECTOR = '[data-sidebar="footer"]';

const POLL_INTERVAL_MS = 30_000;

/**
 * Theme tokens for the tones BB has a colour for, and a literal for the one it
 * does not: BB's stylesheet contains no amber, so the warning fill would render
 * transparent — a bar that reads as empty exactly when it matters most.
 * `oklch(76.9% 0.188 70.08)` is Tailwind's `amber-500`, the same warning colour
 * the plugin's own page uses.
 */
const TONE_COLORS = {
  normal: "var(--primary)",
  warning: "oklch(76.9% 0.188 70.08)",
  critical: "var(--destructive)",
} as const;

interface MountContext {
  pluginId: string;
  signal: AbortSignal;
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

/**
 * Opens the plugin's page by activating its own host-rendered footer button, so
 * navigation stays inside BB's router instead of hard-coding a route.
 */
function openPluginPage(pluginId: string): void {
  const button = document.querySelector<HTMLElement>(
    `[data-testid="plugin-sidebar-footer-action-${pluginId}-usage"]`,
  );
  if (button) {
    button.click();
    return;
  }
  window.location.assign(`/settings/plugins/${pluginId}`);
}

function renderRow(row: FooterBarRow, pluginId: string): HTMLElement {
  const button = element(
    "button",
    "flex w-full items-center gap-1.5 rounded-sm text-left transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
  );
  button.type = "button";
  button.title = row.title;
  button.setAttribute("aria-label", row.title);
  button.addEventListener("click", () => openPluginPage(pluginId));

  // Widths are inline for the same reason as the tone colour: `w-[3.5rem]` is
  // an arbitrary value BB never uses, so the class would resolve to nothing and
  // the columns would size to their text instead of lining up.
  const label = element(
    "span",
    "shrink-0 truncate text-[10px] leading-none text-muted-foreground",
  );
  label.style.width = "3.5rem";
  label.textContent = row.displayLabel;

  const track = element(
    "span",
    "h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted",
  );
  const fill = element(
    "span",
    "block h-full rounded-full transition-[width] duration-300",
  );
  fill.style.backgroundColor = TONE_COLORS[row.tone];
  fill.style.width = `${row.fillPercent}%`;
  track.append(fill);

  const value = element(
    "span",
    "shrink-0 text-right text-[10px] leading-none tabular-nums text-muted-foreground",
  );
  value.style.width = "2.5rem";
  value.textContent = row.valueText;

  // BB clamps its sidebar to 240–460px and collapses it offcanvas rather than
  // to an icon rail, so label + bar + value always has room; the label
  // truncates rather than reflowing.
  button.append(label, track, value);
  return button;
}

/**
 * Mounts the footer strip. Returns a disposer; the same teardown runs when the
 * host aborts `signal`.
 */
export function mountSidebarFooterBars({
  pluginId,
  signal,
}: MountContext): () => void {
  const strip = element("div", "flex w-full flex-col gap-1 px-1 pb-0.5");
  strip.dataset.providerUsageFooterBars = "";
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", "AI provider usage");
  strip.hidden = true;

  const requests = new AbortController();
  let snapshot: UsageSnapshot | null = null;
  let signature = "";
  let attachedFooter: Element | null = null;
  let reattachQueued = false;

  function paint(): void {
    const { rows, hiddenCount } =
      snapshot === null
        ? { rows: [], hiddenCount: 0 }
        : footerBarStrip({
            accounts: snapshot.accounts,
            mode: snapshot.footerBars,
            displayMode: snapshot.displayMode,
            nowMs: Date.now(),
          });

    const next = `${hiddenCount}|${rows
      .map((row) => `${row.key}:${row.fillPercent}:${row.tone}:${row.valueText}`)
      .join(",")}`;
    if (next === signature) {
      return;
    }
    signature = next;
    strip.replaceChildren(...rows.map((row) => renderRow(row, pluginId)));
    strip.hidden = rows.length === 0;
  }

  function attach(): void {
    const footer = document.querySelector(FOOTER_SELECTOR);
    if (!footer || footer === attachedFooter) {
      return;
    }
    // Above the host's action row: the strip is status, the row is controls.
    footer.prepend(strip);
    attachedFooter = footer;
    paint();
  }

  // The footer is remounted on viewport changes and when the mobile drawer
  // opens, so a detached strip has to find its way back.
  const documentMutations = new MutationObserver(() => {
    if (strip.isConnected || reattachQueued) {
      return;
    }
    reattachQueued = true;
    requestAnimationFrame(() => {
      reattachQueued = false;
      attachedFooter = null;
      attach();
    });
  });

  async function load(): Promise<void> {
    const response = await fetch(
      `/api/v1/plugins/${pluginId}/rpc/snapshot`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: requests.signal,
      },
    );
    if (!response.ok) {
      return;
    }
    const envelope = (await response.json()) as
      | { ok: true; result: UsageSnapshot }
      | { ok: false; error: string };
    if (!envelope.ok) {
      return;
    }
    snapshot = envelope.result;
    paint();
  }

  function refresh(): void {
    void load().catch(() => {
      // A failed poll keeps the last painted bars; the next one retries.
    });
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      refresh();
    }
  };
  // Dispatched by this plugin's own React surfaces when the user changes a
  // setting there, so the footer does not wait for the next poll.
  const onPluginRefresh = () => refresh();

  const timer = window.setInterval(refresh, POLL_INTERVAL_MS);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", onPluginRefresh);
  window.addEventListener(FOOTER_REFRESH_EVENT, onPluginRefresh);
  documentMutations.observe(document.body, { childList: true, subtree: true });
  attach();
  refresh();

  const dispose = () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("focus", onPluginRefresh);
    window.removeEventListener(FOOTER_REFRESH_EVENT, onPluginRefresh);
    documentMutations.disconnect();
    requests.abort();
    strip.remove();
    strip.replaceChildren();
    attachedFooter = null;
  };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
