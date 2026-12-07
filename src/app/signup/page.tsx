import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/AuthCard";

export const metadata: Metadata = {
  title: "Create account - Supreme AI",
  description: "Create a Supreme AI account with your Google account.",
};

/** Same blocking-route rationale as /login - see src/app/login/page.tsx. */
export const instant = false;

/**
 * Sign-up page (Task 27).
 *
 * Google sign-in doubles as sign-up: Better Auth creates the account on the
 * first successful Google sign-in, so this page frames the same flow rather
 * than offering fields the authentication architecture does not have.
 */
export default async function SignupPage(props: PageProps<"/signup">) {
  const searchParams = await props.searchParams;
  const error = typeof searchParams.error === "string" ? searchParams.error : null;

  return <AuthCard mode="signup" oauthError={error} />;
}
