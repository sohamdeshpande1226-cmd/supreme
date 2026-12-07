"use client";

import { useCallback, useEffect, useState } from "react";
import { ImageIcon, RefreshIcon, CheckIcon, InfoIcon } from "@/components/icons";
import { cn } from "@/lib/utils";
import type { SocialAccount } from "./schedulerLogic";
import {
  dedicatedVerdict,
  mappingVerdicts,
  type DedicatedVerdict,
  type MappingState,
} from "./instagramSelectionLogic";

interface InstagramAccountPanelProps {
  /** Rows the scheduler already fetched — this panel never refetches them. */
  accounts: SocialAccount[] | null;
  accountsError: string | null;
}

/** Simple skeleton row matching the scheduler's visual language. */
function LoadingRow({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-elevated/40 px-4 py-3"
    >
      <span className="size-9 animate-pulse rounded-lg bg-ink/10" aria-hidden="true" />
      <span className="text-sm text-muted">{label}</span>
    </div>
  );
}

/**
 * Instagram connection and selection panel (Task 46).
 *
 * Renders exactly what the existing endpoints answer:
 *   - /api/instagram/discover → the dedicated connection's verdict
 *   - /api/instagram/mapping  → per-Page linkage verdicts
 *   - /api/social-accounts   → rows (read by the parent; this panel never
 *                             calls it directly)
 *
 * Facebook and Instagram are always shown as separate flows with
 * different trust semantics: Facebook is the established publishing
 * target; Instagram is simply not available yet. Reconnect goes through
 * the existing /api/auth/instagram flow — nothing new is invented.
 *
 * Eligibility is never inferred. Every label here comes from the
 * server's own status strings via pure functions in
 * instagramSelectionLogic.ts; the client cannot upgrade a verdict.
 */
export function InstagramAccountPanel({
  accounts,
  accountsError,
}: InstagramAccountPanelProps) {
  const [dedicated, setDedicated] = useState<DedicatedVerdict | null>(null);
  const [dedicatedLoading, setDedicatedLoading] = useState(true);
  const [dedicatedError, setDedicatedError] = useState<string | null>(null);

  const [mapping, setMapping] = useState<MappingState | null>(null);
  const [mappingLoading, setMappingLoading] = useState(true);
  const [mappingError, setMappingError] = useState<string | null>(null);

  const [useInstagram, setUseInstagram] = useState(false);

  /* --- loaders ------------------------------------------------------------ */

  const load = useCallback(async (): Promise<void> => {
    // Called from the initial effect (where synchronous setState would
    // fire within the effect itself) and from retry buttons (which do
    // their own synchronous resets), so this function only does
    // network work and asynchronous state updates.
    try {
      const data: unknown = await fetch("/api/instagram/discover", {
        headers: { Accept: "application/json" },
      }).then((response) =>
        response.ok ? response.json() : Promise.reject(new Error("Request failed")),
      );
      setDedicated(dedicatedVerdict(data));
    } catch {
      setDedicated(null);
      setDedicatedError("Instagram connection could not be loaded. Please try again below.");
    } finally {
      setDedicatedLoading(false);
    }

    try {
      const data: unknown = await fetch("/api/instagram/mapping", {
        headers: { Accept: "application/json" },
      }).then((response) =>
        response.ok ? response.json() : Promise.reject(new Error("Request failed")),
      );
      setMapping(mappingVerdicts(data));
    } catch {
      setMapping(null);
      setMappingError("Page-to-Instagram lookup could not be loaded. Please try again below.");
    } finally {
      setMappingLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  function retryDedicated() {
    setDedicated(null);
    setDedicatedLoading(true);
    setDedicatedError(null);
    void load();
  }

  function retryMapping() {
    setMapping(null);
    setMappingLoading(true);
    setMappingError(null);
    void load();
  }

  const instagramRows = (accounts ?? []).filter(
    (account) => account.platform === "instagram",
  );

  const instagramNames = instagramRows
    .map((account) => account.account_name?.trim())
    .filter((name): name is string => typeof name === "string" && name.length > 0);

  const checkingDedicated = dedicatedLoading || dedicatedError !== null;
  const canToggleDedicated = !checkingDedicated && dedicated?.professional === true;

  /* --- view ---------------------------------------------------------------- */

  return (
    <section
      aria-labelledby="instagram-heading"
      className="mt-8 rounded-2xl border border-line bg-surface p-5 sm:p-6"
    >
      <div className="flex items-center gap-2">
        <ImageIcon width={16} height={16} className="shrink-0 text-muted" />
        <h2 id="instagram-heading" className="text-sm font-semibold text-ink">
          Instagram
        </h2>
      </div>
      <p className="mt-2 text-[13px] leading-relaxed text-muted">
        Facebook and Instagram are separate backends here — Facebook is the
        only platform with publishing work in this build. Instagram is listed
        for honesty and future enablement.
      </p>

      {/* --- dedicated connection ----------------------------------------- */}
      {dedicatedLoading ? (
        <LoadingRow label="Checking your Instagram connection..." />
      ) : dedicatedError !== null || dedicated === null ? (
        <div role="alert" className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
          <p className="text-[13px] leading-relaxed text-red-400">{dedicatedError}</p>
          <button
            type="button"
            onClick={retryDedicated}
            className="mt-2.5 rounded-lg border border-red-500/40 px-3 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/15"
          >
            Try again
          </button>
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-line bg-elevated/40 px-4 py-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
                Dedicated connection
              </p>
              <p
                role={
                  dedicated.status === "eligible"
                    ? "status"
                    : dedicated.professional
                      ? "status"
                      : "alert"
                }
                className={cn(
                  "mt-1.5 text-[13px] leading-relaxed",
                  dedicated.professional ? "text-ink" : "text-muted",
                )}
              >
                {dedicated.summary}
              </p>
              {dedicated.professional && (
                <p className="mt-1 text-[12px] leading-relaxed text-muted">
                  {dedicated.accountType
                    ? `Account type reported by Instagram: ${dedicated.accountType.toUpperCase()}`
                    : "Account type verified by the server."}
                </p>
              )}
            </div>

            {dedicated.professional ? (
              <span className="flex shrink-0 items-center gap-1 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] font-medium text-accent">
                <CheckIcon width={12} height={12} />
                Eligible
              </span>
            ) : (
              <span className="flex shrink-0 items-center gap-1 rounded-full border border-line bg-elevated px-2.5 py-1 text-[11px] font-medium text-muted">
                <InfoIcon width={12} height={12} />
                Not eligible
              </span>
            )}
          </div>

          {!checkingDedicated && (
            <label
              className={cn(
                "mt-3 flex items-start gap-3 border-t border-line pt-3 text-[13px] leading-relaxed",
                canToggleDedicated ? "text-ink" : "text-muted",
              )}
            >
              <input
                type="checkbox"
                checked={useInstagram && canToggleDedicated}
                disabled={!canToggleDedicated}
                onChange={(event) => setUseInstagram(event.target.checked)}
                className="mt-0.5 size-4 accent-[#8b8b8b]"
                aria-label="Use this Instagram account for future Instagram publishing"
              />
              <span>
                Use this account to publish to Instagram when Instagram
                publishing ships.
                {!canToggleDedicated &&
                  " Connect or reconnect an eligible Instagram Business or Creator account to enable this."}
                {useInstagram && canToggleDedicated && (
                  <span className="mt-1 block text-[12px] text-muted">
                    Note: nothing is posted until Instagram publishing exists —
                    this only records your preference.
                  </span>
                )}
              </span>
            </label>
          )}
        </div>
      )}

      {/* --- reconnect CTA ------------------------------------------------- */}
      {/* OAuth start must be a full-page load (this URL redirects to
          Instagram); <Link> would client-side-fetch it and break the flow. */}
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- API redirect, not a page */}
      <a
        href="/api/auth/instagram"
        className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 sm:w-auto"
      >
        <RefreshIcon width={16} height={16} />
        {dedicated?.professional
          ? "Reconnect Instagram"
          : dedicated?.status === "not-connected"
            ? "Connect Instagram"
            : "Reconnect Instagram"}
      </a>
      <p className="mt-2 text-[12px] leading-relaxed text-muted">
        Instagram connects through its own dedicated Meta app — Facebook
        credentials are not used, and Facebook’s connection is left untouched.
      </p>

      {/* --- stored Instagram rows (what's actually connected) ----------- */}
      {accounts !== null && (
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
            Stored Instagram connections
          </p>
          {accountsError !== null ? (
            <p className="mt-2 text-[13px] text-muted">
              The account list could not be loaded — stored Instagram
              connections are hidden for now.
            </p>
          ) : instagramNames.length === 0 ? (
            <p className="mt-2 text-[13px] text-muted">
              No Instagram accounts stored yet. Once a connection completes,
              it will appear here.
            </p>
          ) : (
            <ul className="mt-2 list-none space-y-1.5 p-0">
              {instagramNames.map((name, index) => (
                <li
                  key={`${name}-${index}`}
                  className="flex items-center gap-2 text-[13px] text-ink"
                >
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-muted"
                  />
                  <span>@{name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* --- FB-linked Instagram mapping --------------------------------- */}
      {mappingLoading ? (
        <LoadingRow label="Checking which Pages link to Instagram..." />
      ) : mappingError !== null || mapping === null ? (
        <div role="alert" className="mt-5 border-t border-line pt-4">
          <p className="text-[13px] leading-relaxed text-red-400">{mappingError}</p>
          <button
            type="button"
            onClick={retryMapping}
            className="mt-2 rounded-lg border border-red-500/40 px-3 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/15"
          >
            Try again
          </button>
        </div>
      ) : mapping.pages.length === 0 ? (
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
            Linked Facebook Pages
          </p>
          <p className="mt-2 text-[13px] text-muted">
            No Facebook Pages connected — connect Facebook above to see
            whether their Instagram account is eligible to publish.
          </p>
        </div>
      ) : (
        <div className="mt-5 border-t border-line pt-4">
          <p className="text-[11px] font-semibold tracking-[0.18em] text-muted uppercase">
            Linked Facebook Pages
          </p>
          <ul className="mt-2 list-none space-y-2 p-0">
            {mapping.pages.map((entry) => (
              <li
                key={entry.pageAccountId}
                className="rounded-xl border border-line bg-elevated/40 px-3.5 py-2.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <span className="block text-[13px] font-medium text-ink">
                      {entry.pageName ?? "Facebook Page"}
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-relaxed text-muted">
                      {entry.label}
                    </span>
                  </div>
                  {entry.professional ? (
                    <span className="shrink-0 text-[11px] font-medium text-accent">
                      Eligible
                    </span>
                  ) : (
                    <span className="shrink-0 text-[11px] font-medium text-muted">
                      Not eligible
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
