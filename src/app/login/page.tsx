import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/AuthCard";

export const metadata: Metadata = {
  title: "Sign in - Supreme AI",
  description: "Sign in to Supreme AI with your Google account.",
};

/**
 * Login is a blocking route (Next 16 Cache Components): the page reads
 * `searchParams` to show a failed callback's `?error=`, and an auth page
 * is request-bound by nature. `instant = false` opts it out of static-shell
 * prerendering instead of forcing the read behind a Suspense skeleton.
 */
export const instant = false;

/**
 * Sign-in page (Task 27).
 *
 * Server component for metadata and for reading `?error=` - better-auth
 * redirects a failed Google callback here (errorCallbackURL set in
 * authActions) - with the interactive card rendered by AuthCard below.
 */
export default async function LoginPage(props: PageProps<"/login">) {
  const searchParams = await props.searchParams;
  const error = typeof searchParams.error === "string" ? searchParams.error : null;

  return <AuthCard mode="login" oauthError={error} />;
}
