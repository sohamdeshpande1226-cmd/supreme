"use client";

import { useState } from "react";
import Link from "next/link";
import { SupremeLogo } from "@/components/brand/SupremeLogo";
import { describeOAuthError } from "@/lib/authError";

interface AuthCardProps {
  /** "login" and "signup" are the same Google flow with different framing. */
  mode: "login" | "signup";
  /** The `?error=` code left behind by a failed Google callback, if any. */
  oauthError: string | null;
}

type Phase =
  | { state: "idle" }
  | { state: "working" }
  | { state: "failed"; message: string };

/** Google's standard four-colour mark. Decorative: the label carries the name. */
function GoogleGlyph() {
  return (
    <svg viewBox="0 0 18 18" aria-hidden="true" focusable="false" className="size-[18px]">
      <path
        fill="#4285F4"
        d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z"
      />
      <path
        fill="#34A853"
        d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z"
      />
      <path
        fill="#FBBC05"
        d="M3.97 10.72A5.41 5.41 0 0 1 3.68 9c0-.6.1-1.18.28-1.72V4.95H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.05l3.01-2.33Z"
      />
      <path
        fill="#EA4335"
        d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59C13.46.9 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z"
      />
    </svg>
  );
}

/**
 * The sign-in / sign-up card (Task 27).
 *
 * Google-only by design: the authentication architecture has no password
 * provider (see authConfig - `emailAndPassword: { enabled: false }`), so
 * there are no credential fields here to invent. One button starts the
 * official flow through POST /api/auth/login/google, which answers with the
 * Google authorization URL; the browser then leaves for Google's own consent
 * screen. Every failure - configuration, pre-migration state storage, or a
 * callback error riding in as `?error=` - is shown with the server's own
 * honest message instead of being hidden or reworded into a claim that
 * sign-in works when it does not.
 */
export function AuthCard({ mode, oauthError }: AuthCardProps) {
  const [phase, setPhase] = useState<Phase>({ state: "idle" });

  const isLogin = mode === "login";
  // A failure from the current attempt wins over the one in the URL: it is
  // the freshest thing that just happened to the reader.
  const errorMessage =
    phase.state === "failed" ? phase.message : describeOAuthError(oauthError);

  async function beginGoogleSignIn() {
    setPhase({ state: "working" });

    let payload: { success?: boolean; url?: string; message?: string } | null = null;
    let status = 0;

    try {
      const response = await fetch("/api/auth/login/google", {
        method: "POST",
        headers: { Accept: "application/json" },
      });
      status = response.status;
      payload = await response.json();
    } catch {
      setPhase({ state: "failed", message: "Sign-in is temporarily unavailable" });
      return;
    }

    if (status === 200 && payload?.success && typeof payload.url === "string" && payload.url) {
      // The URL is the server's, built by Better Auth; navigation hands the
      // reader to Google and its own sign-in page.
      window.location.assign(payload.url);
      return;
    }

    setPhase({
      state: "failed",
      message: payload?.message ?? "Sign-in is temporarily unavailable",
    });
  }

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="rounded-3xl border border-line bg-surface p-6 shadow-[0_24px_60px_-16px_rgba(0,0,0,0.72)] sm:p-8">
          <div className="flex flex-col items-center text-center">
            <span className="silver-chip flex size-12 items-center justify-center rounded-2xl">
              <SupremeLogo theme="dark" size={26} />
            </span>

            <h1 className="mt-5 text-2xl font-semibold tracking-tight text-ink">
              {isLogin ? "Sign in to Supreme AI" : "Create your account"}
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              {isLogin
                ? "Continue with Google - every account keeps its own private chats and connected channels."
                : "Signing in with Google creates your account. There is no password to choose or remember."}
            </p>
          </div>

          {errorMessage && (
            <p
              role="alert"
              className="mt-5 rounded-xl border border-line bg-elevated px-3.5 py-3 text-center text-[13px] leading-relaxed text-ink"
            >
              {errorMessage}
            </p>
          )}

          <button
            type="button"
            onClick={beginGoogleSignIn}
            disabled={phase.state === "working"}
            aria-busy={phase.state === "working"}
            className="mt-6 flex min-h-11 w-full items-center justify-center gap-2.5 rounded-xl border border-line-strong bg-elevated px-4 py-3 text-sm font-semibold text-ink transition-colors hover:bg-surface active:scale-[0.99] disabled:opacity-60"
          >
            {phase.state === "working" ? (
              "Redirecting to Google..."
            ) : (
              <>
                <GoogleGlyph />
                <span>Continue with Google</span>
              </>
            )}
          </button>

          <p className="mt-4 text-center text-[12px] leading-relaxed text-muted">
            {isLogin ? "New to Supreme AI?" : "Already have an account?"}{" "}
            <Link
              href={isLogin ? "/signup" : "/login"}
              className="font-medium text-ink underline-offset-4 hover:underline"
            >
              {isLogin ? "Create an account" : "Sign in"}
            </Link>
          </p>
        </div>

        <p className="mt-5 text-center text-[13px]">
          <Link
            href="/"
            className="text-muted transition-colors hover:text-ink underline-offset-4 hover:underline"
          >
            Back to Supreme AI
          </Link>
        </p>

        <p className="mt-4 text-center text-[11px] leading-relaxed text-muted/80">
          Google handles your password - this app never sees it.
        </p>
      </div>
    </main>
  );
}
