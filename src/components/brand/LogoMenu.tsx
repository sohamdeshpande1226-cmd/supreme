"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowRightIcon, CreatorMarkIcon, SparkIcon } from "@/components/icons";
import { LOGOUT_FALLBACK_MESSAGE, hasServerSession, logoutOutcome } from "@/lib/authUi";
import type { ThemeId } from "@/lib/settings";
import { cn } from "@/lib/utils";
import { SupremeLogo } from "./SupremeLogo";

interface LogoMenuProps {
  /** Picks the colourway of the supplied mark for the active theme. */
  theme: ThemeId;
  /** Opens the Creator Studio dashboard in the app shell. */
  onOpenCreatorStudio: () => void;
  /**
   * The header logo button itself. The app holds this ref so it can put
   * focus back here when the Creator Studio closes (focus restoration).
   */
  buttonRef: React.RefObject<HTMLButtonElement | null>;
}

/** What the server last confirmed about the reader's session (Task 19B). */
type SessionState = "checking" | "signed-out" | "signed-in";

/**
 * Progress of the current sign-out attempt — the same idle/working/
 * failed shape AuthCard uses for sign-in, so both flows read alike.
 */
type SignOutPhase =
  | { phase: "idle" }
  | { phase: "working" }
  | { phase: "failed"; message: string };

/**
 * The supplied Supreme AI mark in the header, doubling as the Creator Studio
 * popover trigger.
 *
 * The artwork itself is untouched — this only wraps it in a button and a
 * floating popover. The popover stays mounted while closed so its exit
 * transition can finish; `.logo-popover` handles that with a delayed
 * `visibility`, which is what keeps a closed menu out of the tab order and
 * out of the accessibility tree.
 *
 * It closes on outside click, on Escape, and as soon as its action is
 * chosen, which is what a menu is expected to do.
 *
 * Task 19B makes it session-aware: the menu probes the official
 * /api/auth/get-session endpoint once on mount and swaps the "Sign in"
 * entry for a "Sign out" control only while the server reports a real
 * session. A probe that cannot be answered (pre-migration tables,
 * network trouble) shows the sign-in entry exactly as before — an
 * invented identity is never rendered. Sign-out posts to the existing
 * /api/auth/logout route with plain fetch: while working the control is
 * disabled, success flips the UI and leaves for /login, and a failure
 * stays on screen with the server's honest message while the reader is
 * still signed in.
 */
export function LogoMenu({ theme, onOpenCreatorStudio, buttonRef }: LogoMenuProps) {
  const [isOpen, setOpen] = useState(false);

  /*
    Task 19B — session-aware sign-out. `session` holds only what the
    SERVER last confirmed (probed below; never read from storage, a
    cookie or any client-side guess), and `signOut` tracks the current
    attempt so a failure can never be displayed as a completed one.
  */
  const [session, setSession] = useState<SessionState>("checking");
  const [signOut, setSignOut] = useState<SignOutPhase>({ phase: "idle" });

  // Internal navigation goes through the router (the lint-blessed path
  // for client event handlers); AuthCard only uses location.assign for
  // the external Google URL, which leaves the app entirely.
  const router = useRouter();

  const containerRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);

  // A menu button hands focus to its item when it opens. Waiting one frame
  // lets the `is-open` class land first, so the element is already visible
  // when focus is applied.
  useEffect(() => {
    if (!isOpen) return;
    const frame = window.requestAnimationFrame(() => actionRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [isOpen]);

  // Outside click and Escape both close the popover. Escape also returns
  // focus to the logo, so a keyboard user is never left on a hidden node.
  useEffect(() => {
    if (!isOpen) return;

    function handlePointerDown(event: PointerEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen, buttonRef]);

  /*
    Task 19B — probe the official Better Auth session endpoint once on
    mount, so the menu can offer sign-out only while the server reports
    a real session. Fail-closed: any unverifiable answer (pre-migration
    tables, a 500, an unreachable server) resolves to "signed-out",
    which renders the same "Sign in" entry the menu has always shown —
    never a sign-out control for an invented session. The cancelled
    flag keeps an unmounted menu from writing state.
  */
  useEffect(() => {
    let cancelled = false;

    async function probeSession(): Promise<void> {
      let payload: unknown = null;

      try {
        const response = await fetch("/api/auth/get-session", {
          headers: { Accept: "application/json" },
        });
        payload = response.status === 200 ? await response.json() : null;
      } catch {
        payload = null;
      }

      if (!cancelled) {
        setSession(hasServerSession(payload) ? "signed-in" : "signed-out");
      }
    }

    void probeSession();
    return () => {
      cancelled = true;
    };
  }, []);

  function handleOpenStudio() {
    setOpen(false);
    buttonRef.current?.focus();
    onOpenCreatorStudio();
  }

  /*
    Sign-out (Task 19B): plain fetch to the route that already exists —
    no second auth implementation and no client-side session logic.
    Every verdict comes from the tested logoutOutcome() helper and its
    exported fallback: only the server's confirmed 200 flips the UI;
    anything else keeps the reader signed in with an honest, on-screen
    message.
  */
  async function handleSignOut() {
    setSignOut({ phase: "working" });

    let status = 0;
    let payload: unknown = null;

    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      status = response.status;
      payload = await response.json();
    } catch {
      // No response at all: the helper's exported fallback (byte-identical
      // to the route's copy) says so honestly and the reader stays signed
      // in — never a false "signed out".
      setSignOut({ phase: "failed", message: LOGOUT_FALLBACK_MESSAGE });
      return;
    }

    const outcome = logoutOutcome(status, payload);

    if (!outcome.ok) {
      // The server did not confirm sign-out: keep showing the control
      // (still signed in) with the server's own message — never a false
      // "signed out".
      setSignOut({ phase: "failed", message: outcome.message });
      return;
    }

    // Confirmed: update the UI first, then leave for /login.
    setSession("signed-out");
    setSignOut({ phase: "idle" });
    router.push("/login");
  }

  // One gate decides which single auth entry the menu shows: the
  // existing sign-in link, or the sign-out control — never both.
  const showSignIn = session !== "signed-in";

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((open) => !open)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls="header-logo-menu"
        aria-label="Supreme AI menu"
        title="Supreme AI"
        className="flex size-10 shrink-0 items-center justify-center rounded-full border border-line bg-surface/70 transition-colors hover:border-line-strong hover:bg-elevated active:scale-95"
      >
        <SupremeLogo theme={theme} size={20} />
      </button>

      {/*
        Always mounted. Width is clamped to the viewport so the popover can
        never run past the right-hand edge of a narrow phone.
      */}
      <div
        id="header-logo-menu"
        role="menu"
        aria-label="Creator Studio"
        className={cn(
          "logo-popover absolute top-[calc(100%+0.625rem)] right-0 z-50 w-[min(19rem,calc(100vw-2rem))] overflow-hidden rounded-2xl p-3.5",
          "border border-[#c9c9d8]/25 bg-canvas/85 backdrop-blur-xl",
          // Soft depth plus one hairline of light along the top edge.
          "shadow-[0_24px_60px_-16px_rgba(0,0,0,0.72)]",
          isOpen && "is-open",
        )}
      >
        {/* Restrained accent bloom, clipped to the rounded surface. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -top-9 -right-7 size-24 rounded-full bg-accent/25 blur-2xl"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-4 top-0 h-px bg-gradient-to-r from-transparent via-[#e8e8f0]/45 to-transparent"
        />

        <div className="relative">
          <div className="flex items-start gap-3">
            <span className="silver-chip flex size-11 shrink-0 items-center justify-center rounded-xl shadow-lg shadow-black/25">
              <CreatorMarkIcon width={24} height={24} />
            </span>

            <div className="min-w-0 pt-0.5">
              <p className="text-[11px] font-semibold tracking-[0.18em] text-ink uppercase">
                Creator Studio
              </p>
              <p className="mt-1 text-[13px] leading-snug text-muted">
                Create something extraordinary
              </p>
            </div>
          </div>

          {/* Miniature canvas: a decorative hint of what the studio makes. */}
          <div className="mt-3.5 flex items-center gap-2.5 rounded-xl border border-[#c9c9d8]/20 bg-elevated/60 p-2.5">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-accent/75 to-accent/25">
              <SparkIcon width={15} height={15} className="text-ink" />
            </span>
            <span className="min-w-0 flex-1 space-y-1.5">
              <span className="block h-1.5 w-full rounded-full bg-ink/15" />
              <span className="block h-1.5 w-3/5 rounded-full bg-ink/10" />
            </span>
          </div>

          <button
            ref={actionRef}
            type="button"
            role="menuitem"
            onClick={handleOpenStudio}
            className="group mt-3 flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-[13px] font-semibold text-ink transition-colors duration-200 hover:bg-ink/[0.09] focus-visible:bg-ink/[0.09] active:scale-[0.98]"
          >
            <span>Open Studio</span>
            <ArrowRightIcon
              width={16}
              height={16}
              className="shrink-0 text-muted transition-all duration-200 group-hover:translate-x-0.5 group-hover:text-ink"
            />
          </button>

          {showSignIn ? (
            /* Real link, so it works with or without JavaScript and can be
                opened in a new tab. This is the app's entry point to the
                sign-in flow — shown while the server reports no session. */
            <Link
              href="/login"
              role="menuitem"
              className="mt-1 flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-[13px] font-medium text-muted transition-colors duration-200 hover:bg-ink/[0.09] hover:text-ink focus-visible:bg-ink/[0.09] focus-visible:text-ink"
            >
              <span>Sign in</span>
              <ArrowRightIcon width={16} height={16} className="shrink-0" />
            </Link>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={handleSignOut}
                disabled={signOut.phase === "working"}
                aria-busy={signOut.phase === "working"}
                className="group mt-1 flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-[13px] font-medium text-muted transition-colors duration-200 hover:bg-ink/[0.09] hover:text-ink focus-visible:bg-ink/[0.09] focus-visible:text-ink active:scale-[0.98] disabled:opacity-60"
              >
                <span>
                  {signOut.phase === "working" ? "Signing out..." : "Sign out"}
                </span>
                <ArrowRightIcon width={16} height={16} className="shrink-0" />
              </button>

              {signOut.phase === "failed" && (
                <p
                  role="alert"
                  className="mt-1 rounded-xl border border-line bg-elevated px-3 py-2 text-[12px] leading-snug text-ink"
                >
                  {signOut.message}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
