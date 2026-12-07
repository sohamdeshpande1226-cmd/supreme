/**
 * Browser-side Better Auth helper (Task 20 — initial setup).
 *
 * Created but deliberately NOT imported by any component yet: live login
 * stays disabled until a later approval. The client only talks to the
 * same-origin /api/auth/* endpoints and holds no secrets — no env reads,
 * no keys, nothing environment-derived shipped to the browser. Session
 * cookies are httpOnly and are never visible to JavaScript.
 */

import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient();
