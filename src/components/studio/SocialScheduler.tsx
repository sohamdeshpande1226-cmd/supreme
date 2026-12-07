"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeftIcon,
  CalendarIcon,
  CheckIcon,
  CloseIcon,
  InfoIcon,
  PlusIcon,
  ShareIcon,
  TrashIcon,
} from "@/components/icons";
import { InstagramAccountPanel } from "./InstagramAccountPanel";
import { cn } from "@/lib/utils";
import {
  MAX_POST_LENGTH,
  TRACKED_STATUSES,
  accountLabel,
  buildCreateBody,
  buildUpdateBody,
  defaultScheduleLocal,
  describeConnectResult,
  describeDeleteFailure,
  isAccountTokenStale,
  describePostAccount,
  formatSchedule,
  platformLabel,
  selectableAccounts,
  statusMeta,
  summariseStatuses,
  toDateTimeLocal,
  type ConnectBanner,
  type PublishLog,
  type SocialAccount,
  type ScheduledPost,
} from "./schedulerLogic";

interface SocialSchedulerProps {
  onBack: () => void;
}

/** What the connect banner says, cleared explicitly by the user. */
interface Notice {
  kind: "success" | "error";
  text: string;
}

/* --- API helpers (module scope: shared by the effect and the handlers) -- */

/**
 * Fetches a scheduler API and throws the SERVER'S OWN message on failure,
 * so the UI always shows the real reason instead of a guessed one.
 */
async function fetchJson<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON body: fall through to the status-based message below.
  }

  const shape = payload as { success?: boolean; message?: string } | null;
  if (!response.ok || shape?.success === false) {
    throw new Error(shape?.message ?? `The request failed (status ${response.status}).`);
  }

  return payload as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function messageOf(caught: unknown): string {
  return caught instanceof Error && caught.message
    ? caught.message
    : "Something went wrong. Please try again.";
}

/* --- Small shared pieces ------------------------------------------------- */

function LoadingRow({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={label}
      className="mt-4 flex items-center gap-3 rounded-xl border border-line bg-elevated/60 px-4 py-3"
    >
      <span className="flex items-center gap-1.5" aria-hidden="true">
        {[0, 1, 2].map((index) => (
          <span
            key={index}
            className="typing-dot size-1.5 rounded-full"
            style={{ animationDelay: `${index * 200}ms` }}
          />
        ))}
      </span>
      <span className="text-[13px] text-muted">{label}</span>
    </div>
  );
}

function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className={cn(
        "mt-4 rounded-xl border px-4 py-3 text-[13px] leading-relaxed",
        notice.kind === "error"
          ? "border-red-500/30 bg-red-500/10 text-red-400"
          : "border-accent/40 bg-accent/10 text-accent",
      )}
    >
      {notice.text}
    </p>
  );
}

/**
 * The working Social Media Scheduler, reached from its card in Creator Studio.
 *
 * Everything on this screen comes from the real APIs: accounts are read
 * from /api/social-accounts, scheduling writes to /api/scheduled-posts,
 * logs are read per post from /api/publish-logs, and Connect Facebook is a
 * plain navigation to /api/auth/facebook. There is no mock data, no local
 * fake publishing and no token material anywhere in this file - failures
 * surface the server's own message, and the only honest path to "Published"
 * is the database row the server writes after Facebook confirms a post.
 */
export function SocialScheduler({ onBack }: SocialSchedulerProps) {
  /* --- data --- */
  const [banner, setBanner] = useState<ConnectBanner | null>(null);
  const [accounts, setAccounts] = useState<SocialAccount[] | null>(null); // null = loading
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [posts, setPosts] = useState<ScheduledPost[] | null>(null); // null = loading
  const [postsError, setPostsError] = useState<string | null>(null);

  /* --- composer --- */
  const [content, setContent] = useState("");
  const [accountId, setAccountId] = useState("");
  const [whenLocal, setWhenLocal] = useState("");
  const [composerNotice, setComposerNotice] = useState<Notice | null>(null);
  const [scheduling, setScheduling] = useState(false);

  /* --- edit --- */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editWhenLocal, setEditWhenLocal] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  /* --- delete --- */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  /* --- logs --- */
  const [logsFor, setLogsFor] = useState<{ id: string; content: string } | null>(null);
  const [logs, setLogs] = useState<PublishLog[] | null>(null); // null = loading
  const [logsError, setLogsError] = useState<string | null>(null);

  const [postsNotice, setPostsNotice] = useState<Notice | null>(null);

  /**
   * The account the composer will post to. Only Facebook rows are
   * schedulable (Instagram is connection-only in this phase), so the
   * fallback picks the first Facebook account - never an Instagram row.
   * Falling back means a first-time user can schedule without ever
   * touching the picker, while the select still shows what is chosen.
   */
  const publishableAccounts = selectableAccounts(accounts ?? []);
  const selectedAccountId = accountId || publishableAccounts[0]?.id || "";
  const counts = summariseStatuses(posts ?? []);

  /* --- loaders (stable via useCallback so the effect runs once) ---------- */

  const reloadAccounts = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchJson<{ success: boolean; accounts: SocialAccount[] }>(
        "/api/social-accounts",
      );
      setAccounts(Array.isArray(data.accounts) ? data.accounts : []);
      setAccountsError(null);
    } catch (caught) {
      setAccounts([]);
      setAccountsError(messageOf(caught));
    }
  }, []);

  const reloadPosts = useCallback(async (): Promise<void> => {
    try {
      const data = await fetchJson<{ success: boolean; posts: ScheduledPost[] }>(
        "/api/scheduled-posts",
      );
      setPosts(Array.isArray(data.posts) ? data.posts : []);
      setPostsError(null);
    } catch (caught) {
      setPosts([]);
      setPostsError(messageOf(caught));
    }
  }, []);

  /* --- initial load ------------------------------------------------------ */

  useEffect(() => {
    void (async () => {
      // The OAuth callback returns to /?fb=...: read its outcome once and
      // show the banner. The URL is NOT cleaned here - React's strict-mode
      // remount would otherwise consume the flags before the user saw
      // them. Cleaning happens when the banner is dismissed.
      const params = new URLSearchParams(window.location.search);
      const outcome = describeConnectResult(params);
      if (outcome) setBanner(outcome);

      // A sensible default slot means the first post takes two clicks.
      setWhenLocal(defaultScheduleLocal(new Date()));

      await Promise.all([reloadAccounts(), reloadPosts()]);
    })();
  }, [reloadAccounts, reloadPosts]);

  /* --- handlers ---------------------------------------------------------- */

  function dismissBanner() {
    setBanner(null);

    const params = new URLSearchParams(window.location.search);
    params.delete("fb");
    params.delete("n");
    params.delete("ig");
    params.delete("fb_error");
    const query = params.toString();
    window.history.replaceState(null, "", query ? `?${query}` : window.location.pathname);
  }

  function retryAccounts() {
    setAccountsError(null);
    setAccounts(null);
    void reloadAccounts();
  }

  function retryPosts() {
    setPostsError(null);
    setPosts(null);
    void reloadPosts();
  }

  async function submitSchedule(): Promise<void> {
    const built = buildCreateBody(
      { content, accountId: selectedAccountId, scheduledAtLocal: whenLocal },
      new Date(),
    );
    if (!built.ok) {
      setComposerNotice({ kind: "error", text: built.error });
      return;
    }

    setComposerNotice(null);
    setScheduling(true);
    try {
      const created = await fetchJson<{ success: boolean; post: ScheduledPost }>(
        "/api/scheduled-posts",
        jsonInit("POST", built.body),
      );
      setComposerNotice({
        kind: "success",
        text: `Scheduled for ${formatSchedule(created.post.scheduled_at)}.`,
      });
      setContent("");
      setWhenLocal(defaultScheduleLocal(new Date()));
      await reloadPosts();
    } catch (caught) {
      setComposerNotice({ kind: "error", text: messageOf(caught) });
    } finally {
      setScheduling(false);
    }
  }

  function startEdit(post: ScheduledPost) {
    setEditingId(post.id);
    setEditContent(post.content);
    setEditWhenLocal(toDateTimeLocal(post.scheduled_at));
    setEditError(null);
    setPostsNotice(null);
    setConfirmDeleteId(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setEditError(null);
  }

  async function saveEdit(post: ScheduledPost): Promise<void> {
    const built = buildUpdateBody(
      { content: editContent, scheduledAtLocal: editWhenLocal },
      new Date(),
    );
    if (!built.ok) {
      setEditError(built.error);
      return;
    }

    setEditError(null);
    setEditBusy(true);
    setPostsNotice(null);
    try {
      await fetchJson(`/api/scheduled-posts/${post.id}`, jsonInit("PATCH", built.body));
      setEditingId(null);
      setPostsNotice({ kind: "success", text: "Post updated." });
      await reloadPosts();
    } catch (caught) {
      setEditError(messageOf(caught));
    } finally {
      setEditBusy(false);
    }
  }

  async function deletePost(post: ScheduledPost): Promise<void> {
    setDeleteBusy(true);
    setPostsNotice(null);
    try {
      await fetchJson(`/api/scheduled-posts/${post.id}`, { method: "DELETE" });
      setPostsNotice({ kind: "success", text: "Post deleted." });
      setConfirmDeleteId(null);
      if (editingId === post.id) setEditingId(null);
      if (logsFor?.id === post.id) closeLogs();
      await reloadPosts();
    } catch (caught) {
      // The server sends one generic line; explain the common cause.
      setPostsNotice({ kind: "error", text: describeDeleteFailure(messageOf(caught)) });
      setConfirmDeleteId(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  async function openLogs(post: ScheduledPost): Promise<void> {
    if (logsFor?.id === post.id) {
      closeLogs();
      return;
    }

    setLogsFor({ id: post.id, content: post.content });
    setLogs(null);
    setLogsError(null);
    try {
      const data = await fetchJson<{ success: boolean; logs: PublishLog[] }>(
        `/api/publish-logs?postId=${encodeURIComponent(post.id)}`,
      );
      setLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch (caught) {
      setLogs([]);
      setLogsError(messageOf(caught));
    }
  }

  function closeLogs() {
    setLogsFor(null);
    setLogs(null);
    setLogsError(null);
  }

  /* --- view -------------------------------------------------------------- */

  return (
    <div className="animate-fade mx-auto w-full max-w-3xl px-4 py-9 sm:px-8 sm:py-12">
      <div className="flex items-start gap-4">
        <span className="silver-chip flex size-12 shrink-0 items-center justify-center rounded-2xl">
          <CalendarIcon width={22} height={22} strokeWidth={1.8} />
        </span>

        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-[0.2em] text-muted uppercase">
            Creator Studio
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
            Social Media Scheduler
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            Connect a Facebook Page, schedule text posts, and follow their publishing status.
          </p>
        </div>
      </div>

      {banner !== null && (
        <div
          className={cn(
            "mt-6 flex items-start gap-3 rounded-xl border px-4 py-3",
            banner.kind === "success"
              ? "border-accent/40 bg-accent/10"
              : "border-red-500/30 bg-red-500/10",
          )}
        >
          {banner.kind === "success" ? (
            <CheckIcon width={16} height={16} className="mt-0.5 shrink-0 text-accent" />
          ) : (
            <InfoIcon width={16} height={16} className="mt-0.5 shrink-0 text-red-400" />
          )}
          <p
            role={banner.kind === "error" ? "alert" : "status"}
            className={cn(
              "flex-1 text-[13px] leading-relaxed",
              banner.kind === "success" ? "text-accent" : "text-red-400",
            )}
          >
            {banner.message}
          </p>
          <button
            type="button"
            onClick={dismissBanner}
            aria-label="Dismiss message"
            className="shrink-0 rounded-md p-1 text-muted transition-colors hover:text-ink"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      )}

      {/* --- Connected accounts ------------------------------------------- */}

      <section
        aria-labelledby="accounts-heading"
        className="mt-8 rounded-2xl border border-line bg-surface p-5 sm:p-6"
      >
        <div className="flex items-center gap-2">
          <ShareIcon width={16} height={16} className="shrink-0 text-muted" />
          <h2 id="accounts-heading" className="text-sm font-semibold text-ink">
            Connected accounts
          </h2>
        </div>

        {accountsError !== null ? (
          <div role="alert" className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
            <p className="text-[13px] leading-relaxed text-red-400">{accountsError}</p>
            <button
              type="button"
              onClick={retryAccounts}
              className="mt-2.5 rounded-lg border border-red-500/40 px-3 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/15"
            >
              Try again
            </button>
          </div>
        ) : accounts === null ? (
          <LoadingRow label="Loading accounts..." />
        ) : accounts.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-5 text-center text-[13px] leading-relaxed text-muted">
            No accounts connected yet. Connect a Facebook Page to start scheduling - nothing is
            sent anywhere until you do.
          </p>
        ) : (
          <ul className="mt-4 list-none space-y-2.5 p-0">
            {accounts.map((account) => (
              <li
                key={account.id}
                className="flex items-center gap-3 rounded-xl border border-line bg-elevated/40 px-3.5 py-3"
              >
                <span className="silver-chip flex size-9 shrink-0 items-center justify-center rounded-lg">
                  <ShareIcon width={16} height={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-ink">
                    {accountLabel(account)}
                  </span>
                  <span className="block text-[12px] text-muted">
                    {account.platform === "facebook"
                      ? platformLabel(account.platform)
                      : `${platformLabel(account.platform)} - connection only, posting not available yet`}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium">
                  {account.platform === "facebook" && isAccountTokenStale(account) ? (
                    /* eslint-disable-next-line @next/next/no-html-link-for-pages -- API redirect, not a page */
                    <a
                      href="/api/auth/facebook"
                      aria-label="Reconnect your Facebook Page"
                      className="flex items-center gap-1 text-amber-400 hover:text-amber-300"
                    >
                      <ShareIcon width={13} height={13} />
                      <span>Reconnect</span>
                    </a>
                  ) : (
                    <>
                      <CheckIcon width={13} height={13} className="text-accent" />
                      <span className="text-accent">Connected</span>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}

        {/* OAuth start must be a full-page load (this URL 307-redirects to
            Facebook); <Link> would client-side-fetch it and break the flow.
            The rule below false-positives only since the /api/auth/[...all]
            catch-all handler (Task 20) wildcard-matches this API path — API
            routes are not navigable pages. */}
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- API redirect, not a page */}
        <a
          href="/api/auth/facebook"
          className="mt-4 flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 sm:w-auto"
        >
          <PlusIcon width={16} height={16} />
          Connect Facebook
        </a>
        <p className="mt-2.5 text-[12px] leading-relaxed text-muted">
          Opens Facebook to authorize your Page. When Instagram support is enabled on this
          server, a linked professional (Business or Creator) Instagram account is
          discovered and saved too - connection only. Posting to Instagram and YouTube is
          not available in this build.
        </p>
      </section>

      <InstagramAccountPanel
        accounts={accounts}
        accountsError={accountsError}
      />

      {/* --- Composer ------------------------------------------------------ */}

      <section
        aria-labelledby="composer-heading"
        className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6"
      >
        <div className="flex items-center gap-2">
          <CalendarIcon width={16} height={16} className="shrink-0 text-muted" />
          <h2 id="composer-heading" className="text-sm font-semibold text-ink">
            Schedule a post
          </h2>
        </div>

        <label className="mt-4 block">
          <span className="block text-sm text-ink">Content</span>
          <textarea
            value={content}
            onChange={(event) => {
              setContent(event.target.value);
              setComposerNotice(null);
            }}
            maxLength={MAX_POST_LENGTH}
            rows={4}
            placeholder="What do you want to share?"
            aria-label="Post content"
            className="mt-1.5 max-h-64 w-full resize-y rounded-lg border border-line bg-elevated/40 px-3 py-2 text-sm leading-relaxed text-ink outline-none transition-colors placeholder:text-muted focus:border-accent/50"
          />
          <span className="mt-1 block text-right text-[11px] text-muted">
            {content.length}/{MAX_POST_LENGTH}
          </span>
        </label>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="block text-sm text-ink">Account</span>
            <select
              value={selectedAccountId}
              onChange={(event) => {
                setAccountId(event.target.value);
                setComposerNotice(null);
              }}
              disabled={
                accounts === null || accountsError !== null || publishableAccounts.length === 0
              }
              aria-label="Account to post to"
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {accounts === null ? (
                <option value="">Loading accounts...</option>
              ) : accountsError !== null ? (
                <option value="">Accounts could not be loaded</option>
              ) : publishableAccounts.length === 0 ? (
                <option value="">No Facebook account connected yet</option>
              ) : (
                publishableAccounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {accountLabel(account)}
                  </option>
                ))
              )}
            </select>
            {selectedAccountId === "" && accounts !== null && accountsError === null && (
              <span className="mt-1.5 block text-[12px] leading-relaxed text-muted">
                Connect a Facebook account above to enable scheduling.
              </span>
            )}
          </label>

          <label className="block">
            <span className="block text-sm text-ink">Date and time</span>
            <input
              type="datetime-local"
              value={whenLocal}
              onChange={(event) => {
                setWhenLocal(event.target.value);
                setComposerNotice(null);
              }}
              aria-label="Date and time to publish"
              className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
            />
          </label>
        </div>

        {composerNotice !== null && <NoticeLine notice={composerNotice} />}

        <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="button"
            onClick={() => void submitSchedule()}
            disabled={scheduling || selectedAccountId === ""}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-white shadow-md shadow-accent/25 transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto"
          >
            <CalendarIcon width={16} height={16} />
            {scheduling ? "Scheduling..." : "Schedule Post"}
          </button>
          <p className="text-[12px] leading-relaxed text-muted">
            Text posts only - media uploads are not part of this build.
          </p>
        </div>
      </section>

      {/* --- Scheduled posts ----------------------------------------------- */}

      <section
        aria-labelledby="posts-heading"
        className="mt-6 rounded-2xl border border-line bg-surface p-5 sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <CalendarIcon width={16} height={16} className="shrink-0 text-muted" />
            <h2 id="posts-heading" className="text-sm font-semibold text-ink">
              Scheduled posts
            </h2>
          </div>

          {posts !== null && posts.length > 0 && (
            <div className="flex flex-wrap gap-1.5" aria-label="Publishing status summary">
              {TRACKED_STATUSES.map((status) => (
                <span
                  key={status}
                  className={cn(
                    "rounded-full border px-2.5 py-1 text-[11px] font-medium",
                    statusMeta(status).className,
                  )}
                >
                  {counts[status]} {statusMeta(status).label}
                </span>
              ))}
            </div>
          )}
        </div>

        <p className="mt-3 flex gap-2 text-[12px] leading-relaxed text-muted">
          <InfoIcon width={14} height={14} className="mt-0.5 shrink-0" />
          <span>
            Due posts are published when the server&apos;s publish endpoint runs. This build has
            no external scheduler connected, so posts stay pending until that endpoint is
            called.
          </span>
        </p>

        {postsNotice !== null && <NoticeLine notice={postsNotice} />}

        {postsError !== null ? (
          <div role="alert" className="mt-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3">
            <p className="text-[13px] leading-relaxed text-red-400">{postsError}</p>
            <button
              type="button"
              onClick={retryPosts}
              className="mt-2.5 rounded-lg border border-red-500/40 px-3 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/15"
            >
              Try again
            </button>
          </div>
        ) : posts === null ? (
          <LoadingRow label="Loading posts..." />
        ) : posts.length === 0 ? (
          <p className="mt-4 rounded-xl border border-dashed border-line bg-elevated/40 px-4 py-6 text-center text-[13px] leading-relaxed text-muted">
            No posts scheduled yet. Use the composer above to schedule your first one.
          </p>
        ) : (
          <ul className="mt-4 list-none space-y-3 p-0">
            {posts.map((post) => (
              <li key={post.id} className="rounded-xl border border-line bg-elevated/40 p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink">
                    {post.content}
                  </p>
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wider uppercase",
                      statusMeta(post.status).className,
                    )}
                  >
                    {statusMeta(post.status).label}
                  </span>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
                  <span>{formatSchedule(post.scheduled_at)}</span>
                  <span>{describePostAccount(post, accounts ?? [])}</span>
                </div>

                {post.media_url !== null && (
                  <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
                    Media attached - media posts are not published in this build.
                  </p>
                )}

                {editingId === post.id ? (
                  <div className="mt-3 space-y-3 rounded-lg border border-line bg-surface p-3">
                    <label className="block">
                      <span className="block text-[13px] text-ink">Content</span>
                      <textarea
                        value={editContent}
                        onChange={(event) => {
                          setEditContent(event.target.value);
                          setEditError(null);
                        }}
                        maxLength={MAX_POST_LENGTH}
                        rows={3}
                        aria-label="Edit content"
                        className="mt-1.5 w-full resize-y rounded-lg border border-line bg-elevated/40 px-3 py-2 text-sm leading-relaxed text-ink outline-none transition-colors focus:border-accent/50"
                      />
                    </label>
                    <label className="block">
                      <span className="block text-[13px] text-ink">Date and time</span>
                      <input
                        type="datetime-local"
                        value={editWhenLocal}
                        onChange={(event) => {
                          setEditWhenLocal(event.target.value);
                          setEditError(null);
                        }}
                        aria-label="Edit date and time"
                        className="mt-1.5 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink outline-none transition-colors focus:border-accent/50"
                      />
                    </label>

                    {editError !== null && (
                      <p role="alert" className="text-[12px] leading-relaxed text-red-400">
                        {editError}
                      </p>
                    )}

                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void saveEdit(post)}
                        disabled={editBusy}
                        className="rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {editBusy ? "Saving..." : "Save changes"}
                      </button>
                      <button
                        type="button"
                        onClick={cancelEdit}
                        disabled={editBusy}
                        className="rounded-lg border border-line bg-elevated px-4 py-2 text-[13px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void openLogs(post)}
                      aria-expanded={logsFor?.id === post.id}
                      className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong"
                    >
                      <InfoIcon width={13} height={13} />
                      {logsFor?.id === post.id ? "Hide logs" : "Logs"}
                    </button>

                    {post.status === "pending" && (
                      <button
                        type="button"
                        onClick={() => startEdit(post)}
                        className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong"
                      >
                        Edit
                      </button>
                    )}

                    {post.status !== "publishing" &&
                      (confirmDeleteId === post.id ? (
                        <span className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => void deletePost(post)}
                            disabled={deleteBusy}
                            className="rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-[12px] font-medium text-red-300 transition-colors hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {deleteBusy ? "Deleting..." : "Confirm delete"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={deleteBusy}
                            className="rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-line-strong disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(post.id)}
                          className="flex items-center gap-1.5 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-[12px] font-medium text-ink transition-colors hover:border-red-500/40 hover:text-red-300"
                        >
                          <TrashIcon width={13} height={13} />
                          Delete
                        </button>
                      ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {/* --- Publishing logs ------------------------------------------- */}

        {logsFor !== null && (
          <div className="mt-4 rounded-xl border border-line bg-elevated/40 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-[13px] font-semibold text-ink">Publishing logs</h3>
                <p className="mt-0.5 truncate text-[12px] text-muted">{logsFor.content}</p>
              </div>
              <button
                type="button"
                onClick={closeLogs}
                aria-label="Close publishing logs"
                className="shrink-0 rounded-md p-1 text-muted transition-colors hover:text-ink"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </div>

            {logsError !== null ? (
              <p
                role="alert"
                className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-[13px] leading-relaxed text-red-400"
              >
                {logsError}
              </p>
            ) : logs === null ? (
              <LoadingRow label="Loading logs..." />
            ) : logs.length === 0 ? (
              <p className="mt-3 rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12px] leading-relaxed text-muted">
                No publishing attempts recorded for this post yet.
              </p>
            ) : (
              <ul className="mt-3 list-none space-y-2 p-0">
                {logs.map((log) => (
                  <li key={log.id} className="rounded-lg border border-line bg-surface px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[10px] font-medium tracking-wider uppercase",
                          statusMeta(log.status).className,
                        )}
                      >
                        {statusMeta(log.status).label}
                      </span>
                      <span className="flex flex-wrap gap-x-2 text-[11px] text-muted">
                        <span>{platformLabel(log.platform)}</span>
                        <span>
                          {formatSchedule(log.published_at ?? log.created_at ?? "")}
                        </span>
                      </span>
                    </div>
                    <p className="mt-1.5 break-words text-[12px] leading-relaxed text-ink">
                      {log.response_message ?? "No message recorded."}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      <button
        type="button"
        onClick={onBack}
        className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-ink transition-colors hover:border-line-strong hover:bg-elevated active:scale-[0.99]"
      >
        <ArrowLeftIcon width={16} height={16} />
        Back to Creator Studio
      </button>
    </div>
  );
}
