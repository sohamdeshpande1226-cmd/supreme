# Deployment verification plan — Supreme AI scheduler

**STATUS: NOT EXECUTED — NO DEPLOYMENT HAS EVER BEEN PERFORMED.**

No production URL exists; no hosting provider's project is configured;
no deployment, build artifact upload, smoke test or health-check
monitoring exists. Nothing in this repository has ever served a live
request; this document exists to enumerate what the operator must do,
in the order in which they must do it, before any claim of "the
Supreme AI scheduler is live" can be made.

The scheduler application itself is in a state where a *deployment
itself* (the code running somewhere public) is technically achievable
— `next build` succeeds today — but the surrounding prerequisites are
not in place. This file does not claim those prerequisites are met.

---

## 1. What has actually been verified

| Item | Status | Evidence |
|---|---|---|
| `next build` compiles | ✅ | exit 0, `next build` produces 20 routed entries |
| Production build produces static + dynamic routes | ✅ | `npm.cmd run build` |
| Unit tests | ✅ | **843/843** |
| TypeScript | ✅ | `tsc --noEmit` |
| ESLint | ✅ | zero problems |
| `.gitignore` excludes `.env*` | ✅ | line 34; example re-included only at line 37 |
| No deployment URL or artifact in repo | ✅ | no `.vercel/`, no `vercel.json`, no `netlify.toml`, no deploy config |

Nothing in the project has ever been executed as a production server.
The `npm run start` command exists but has not been launched against a
live port with any production env.

## 2. Hosting configuration found (none)

Every deployment-relevant item was checked and is absent:

- No software-as-a-service config (Vercel, Netlify, Railway, Render,
  Fly.io) — no `vercel.json`, `netlify.toml`, `railway.json`,
  `render.yaml`, `fly.toml`.
- No standalone server config — no `Dockerfile`, no `docker-compose.yml`,
  no `systemd` unit, no reverse-proxy snippet checked in.
- No serverless config — no `output: "standalone"` in `next.config.ts`;
  `cacheComponents: true` + turbopack current default.
- No CI workflow under `.github/` — directory does not exist.
- No environment example for a deployed runtime (`.env.production` is
  ignored — `.gitignore` line 34 blocks all `.env*`).
- No `next.config.ts` entries for `output`, `images`, or `redirects`.
- `README.md` remains the default `create-next-app` boilerplate.

## 3. Runtime prerequisites the operator must arrange

The application is *not* a stateless static site. Before any hosted URL
answers honestly, every one of these must be in place and verifiable:

1. **Hosting project** connected to this repository — however the
   operator chooses to link it, and whatever provider they choose.
2. **Production secrets** (12 distinct values beyond the three build-time
   flags): `DATABASE_URL`, `BETTER_AUTH_SECRET`,
   `BETTER_AUTH_URL`, `NEXT_PUBLIC_SITE_URL`, `TOKEN_ENCRYPTION_KEY`,
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `FACEBOOK_APP_ID`, `FACEBOOK_APP_SECRET`, `FACEBOOK_REDIRECT_URI`,
   `CRON_SECRET` (only if this host will accept cron pings),
   `ALLOWED_ORIGINS` (only if the domain differs from default).
3. **Neon Postgres** reachable from the deployment region. The
   application's `db/index.ts` opens a lazy pool; a migration must
   have been reviewed and run before any route that touches the DB
   answers honestly.
4. **Better Auth migration executed** — the proposal in
   `docs/better-auth-migration-proposal.md` has not been run. Without
   it `/api/auth/[...all]` answers 503 for every request.
5. **Build-time check** — on the chosen host, `next build` must succeed
   *without* `.env.local` (it does today, on this machine). The host's
   build environment must not inject secrets at build time.
6. **Runtime env** supplied by the host (e.g. Vercel's *Environment
   Variables* pane): values must match the operator's live origins; a
   secret pasted with a trailing newline breaks perfectly-keyed
   Better Auth.
7. **Production `baseURL`** in `BETTER_AUTH_URL` — must match the host's
   public origin exactly, or cookies and callbacks are silently broken.
8. **A smoke-test account** exists on the deployment and can sign in —
   no sign-in has ever been performed against any deployment (there is
   no deployment).

## 4. Verification a deployment must pass before "launched" is claimed

These are the exact gates, in order. The operator runs them, not the
assistant:

1. `GET https://<deployed-origin>/` → HTTP 200, HTML renders.
2. `GET https://<deployed-origin>/login` → HTTP 200, Google button visible.
3. `POST https://<deployed-origin>/api/auth/login/google` → HTTP 200
   with a Google authorization URL returned (credentials valid, or
   503-not-configured if operator chose to defer sign-in).
4. Sign in with a real Google account → `user`, `session`, `account`
   rows written (against the production Neon branch, after migration
   runs).
5. `GET https://<deployed-origin>/api/auth/get-session` with the
   returned cookie → HTTP 200 with session payload.
6. Scheduler dashboard loads: `GET https://<deployed-origin>/` (via
   whatever route equivalent the operator's deployment exposes) →
   authenticated shell renders; no console errors.
7. `GET https://<deployed-origin>/api/scheduled-posts` → HTTP 200
   `{ success: true, posts: [] }` with a valid session cookie; 401
   without.
8. `POST /api/cron/publish` without secret → 401; with secret → counts
   object (0 is honest when no posts due).
9. Leave a post due in the past; call cron with the secret → the post
   is either pending→fail with an honest message (pre-FB connect) or
   publishes if connected.

## 5. What this repository does NOT contain that a production deployment needs

- **README content** — still `create-next-app` boilerplate. Nothing about
  *Supreme AI* is documented. Not a prerequisite for deploying, but an
  embarrassment for launch.
- **LICENSE** — absent.
- **A `vercel.json` (or equivalent) defining region, function runtime,
  memory, and `maxDuration`** — required for anything calling 15s
  upstream timeouts.
- **Cron configuration** — required for `/api/cron/publish` to ever run;
  not set up on any host.
- **Logging / error reporting** — `console.error` and `console.warn`
  only; no Sentry, no Logtail, no host-native structured logging. Not
  strictly required for deploy, but makes Task 77 unevidenced.
- **Rollback runbook** — not documented (Task 77/78 territory).

## 6. Operator action checklist (before this task can be marked COMPLETE)

- [ ] Pick a host (Vercel default for Next.js 16; or equivalent).
- [ ] Link repository — note the exact project slug and production URL.
- [ ] Set every variable in §3.2 in the host's *production* environment —
      no others; nothing plaintext into this file.
- [ ] Provision Neon in the same region as the host (us-east-1 default).
- [ ] Run the migration from `docs/better-auth-migration-proposal.md`
      against the production Neon branch (approved path: Neon SQL editor).
- [ ] Deploy; verify `next build` output matches the local build
      (same 20 routes; same page count).
- [ ] Run the nine checks in §4 against the deployed origin.
- [ ] Close this document by replacing the **STATUS** header with the
      actual date, URL and SHA-verified signoff.

## 7. Honest limitations of this plan

- **No step here has been executed.** Every claim about behavior is a
  property of the code, not a deployed observation.
- **Next.js 16 and `@next/mdx`/turbopack semantics** in this project are
  the latest released before today; whether the host's runtime
  matches the local machine's Node is unverified.
- **Better Auth's production cookie path** (`__Secure-better-auth.session_token`)
  requires HTTPS. Any host without TLS breaks login silently — which is
  visible only in the browser's cookie jar.
- **Better Auth migration has not been run.** Until it is, `npm start`
  on any production port is guaranteed to answer 503 for `/api/auth/*`,
  fail-closed but fully non-functional for sign-in.
- **Instagram / Facebook / Google connected-account flows have never
  been exercised.** The first live OAuth callback against a real account
  is unscheduled.
- **§4 is a checklist for an operator, not an automated suite.** None
  of it can run in this workspace. Any claim of completion made against
  §4 counts as fabricated verification.

---

*Task 76. Prepared by the agent as an operator plan; not an execution.
Every prerequisite named here is real and read through directly; nothing
on this list has been verified against a deployed environment.*
