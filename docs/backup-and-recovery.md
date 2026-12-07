# Database backup & recovery plan — Supreme AI scheduler

**STATUS: PLANNING ONLY — NO BACKUP EXECUTED.** No database was contacted,
no `pg_dump` was run, no restore was attempted, no dump artifact exists
in this repository. Until the operator performs verification against a
throwaway target, none of the steps in this document are known to work
end-to-end for this environment.

Scope is deliberately narrow: the scheduler's own application tables
(`scheduled_posts`, `social_accounts`, `publish_logs`) plus the Better
Auth core tables once they are approved and executed. Better Auth's own
storage is covered by the same backup — it is not a separate product.

---

## 1. Why this plan exists

Task 33 had a `pg_dump` command drafted in conversation only; it was
never written to disk, never run, and its prerequisites (a machine that
has both network access to Neon **and** a local `pg_dump` install) were
not satisfied. Task 74's requirement is a plan that is complete, safe
and usable — i.e. one that an operator with a fresh machine can follow
verbatim, and one that can be rehearsed without touching production.

## 2. The two complementary mechanisms

### 2a. Neon point-in-time recovery (PITR) — first line of defence

Neon Free Tier offers continuous WAL shipping with a restore-along-branch
mechanics. It needs no tooling on the operator's machine, no download,
no dedicated virtual appliance.

- **Trigger**: immediate, branch-level disaster (logical corruption,
  unexpected `DELETE`/`DROP`, bad migration, botched `TRUNCATE`).
- **Restore point**: a timestamp picked inside the retention window
  (Neon documents 6 hours for the Free plan; 7 days for paid plans).
- **Procedure (Console, operator-side)**:
  1. Open the Neon project → *Branches* → branch `main` (or the prod branch).
  2. *Restore* → choose **"Create a new branch from snapshot at [timestamp]"**.
     Do NOT restore-in-place by default; a new branch keeps old data intact.
     Only `main` itself is flipped back to the old point during a full cut-over,
     and only with explicit approval.
  3. Run smoke tests against the restore branch: `SELECT count(*) FROM scheduled_posts;`
     `SELECT count(*) FROM social_accounts;` — compare with today's known values.
     If counts are smaller or zero, the timestamp picked the wrong snapshot.
  4. If the restore branch is healthy: create a new `main` from it with the
     same migration's rewrite path, validate Better Auth session tables,
     then delete the quarantine branch.

**Why PITR is not enough alone.** It dies with the Neon project. If Neon
loses the region, the account, or the project, there is nothing to
restore *from*. That's what the manual dump covers.

### 2b. Manual logical dump (`pg_dump`) — second line of defence

A portable, plain-text SQL dump that can be reloaded into any
Postgres-compatible target (including a local Docker instance) with no
vendor lock-in.

**What it captures:** all current rows in the scoped tables.
**What it doesn't capture:** PITR — it is a snapshot as of when the dump ran.
It must be scheduled after each material change to the schema review path
(migration, large seeding) — which today is never, because migrations are
never auto-applied.

**Cadence target**: once per operator decision, plus before every
disruptive migration or manual cleanup.

---

## 3. Credential-safe invocation (the command this repository will use)

> Requires one local tool: `pg_dump` (PostgreSQL 16/17 client tools).
> Nothing in this repository contains it today; the installer was rejected
> earlier by the standard-user policy. Operator owns this step.

```powershell
# Never put a connection string in a file. Set it in the same shell only.
$env:DATABASE_URL = "postgresql://<REDACTED>:<REDACTED>@<neon-host>/<db>?sslmode=require"

# Resolve an output path outside the repository so artefacts can never be committed.
$out = Join-Path $env:USERPROFILE "Backups\scheduler-$(Get-Date -Format yyyyMMdd-HHmmss).sql"
New-Item -ItemType Directory -Force -Path (Split-Path $out) | Out-Null

# Plain-text SQL, no ownership markers, no privileges, no comments-with-data.
pg_dump --no-owner --no-privileges --clean --if-exists --file=$out

# Artefact sanity gates (all three must pass before calling this "done")
$len   = (Get-Item $out).Length
$hash  = Get-FileHash -Algorithm SHA256 $out | Select-Object -ExpandProperty Hash
Write-Host "DUMP_BYTES=$len SHA256=$hash"
```

Then:
1. Upload the dump file to an offsite location the operator controls
   (a private cloud bucket, an encrypted USB in a fire-safe, a second
   cheap VPS — anything but this laptop's single disk).
2. Record `SHA256=` and `DUMP_BYTES=` in an operator-controlled log,
   **never in this repository**.
3. `Remove-Item Env:DATABASE_URL` (or close the shell).

**Never:** commit the dump, commit `.pgpass`, commit the connection string,
print the secret — the git hook and `.gitignore` would catch `.env*` but not a
loose dump file. Validation step 8 below catches this.

---

## 4. Dump verification (mandatory before retention)

A dump without verification is worse than no dump — it creates false
confidence. After each dump:

1. **Size sanity** — reject anything below ~1 MB for an app with data in
   three tables; an unexpectedly tiny dump almost certainly means an auth
   failure that produced an empty file instead of an error.
2. **Integrity** — record `sha256` (command above). Any post-restore hash
   mismatch indicates transport corruption.
3. **Content spot-check** — open the artefact locally and confirm it
   contains: `CREATE TABLE` statements for the three scoped tables;
   `COPY` or `INSERT INTO` lines with actual row payloads; **zero** literal
   substrings of any access token, `appsecret_proof`, or encrypted payload
   (`v1:` or `:` hex chunks above 48 chars should never survive a sanitised
   read of the file). *Searching the dump for `v1:` is safe.*
4. **Round-trip rehearsal** — see §6. Until this succeeds, a `pg_dump`
   output file is *untrusted* regardless of size or hash.
5. **Retention** — keep at most N dumps (suggest 3–5). Older artefacts:
   delete. Never keep them in OneDrive sync.

---

## 5. Restore runbook (operator, manual, deliberate)

Only run after explicit approval. The operator picks one of these two paths.

### 5a. Full database restore from a previous dump

```powershell
$env:DATABASE_URL = "postgresql://<REDACTED>:<REDACTED>@<neon-host>/<db-or-new-branch>?sslmode=require"
$src = "C:\Users\...\Backups\scheduler-<timestamp>.sql"
psql $env:DATABASE_URL -v ON_ERROR_STOP=on -f $src
Remove-Item Env:DATABASE_URL
```

- `ON_ERROR_STOP=on` aborts on the first failing statement; half a restore
  is *not* a restore — leave the file alone and open an incident.
- This is for **empty target branches only**. Any pre-existing data is
  either captured by the dump (restored back) or deliberately wiped before.

### 5b. Logical rewind of one incident (PITR-style drill)

Per §2a. Create the restore branch from the snapshot; run §6 against it.
Do not flip `main` until §6 passes.

### 5c. Schema-only disaster (migration SQL went rogue)

This is the typical path for this repository: a migration file lands, the
tables go wrong, the app starts 500ing. Because `scheduled_posts`,
`social_accounts`, `publish_logs`, `user`, `session`, `account` are all in
this plan's scope, a snapshot restore brings them all back together in one
shot — that is the point of keeping them in the same database.

---

## 6. Recovery rehearsal (mandatory sign-off before launch)

A backup that has never been rehearsed is a hypothesis. Before any beta
traffic is accepted, the operator must run this once against a **disposable
Neon restore branch** (never `main`):

1. Create restore branch from the most recent healthy snapshot.
2. Restore-scoped smoke checks:
   - `SELECT count(*) FROM scheduled_posts;` — returns a number ≥ 0.
   - `SELECT count(*) FROM social_accounts;`
   - `SELECT count(*) FROM publish_logs;`
3. Better Auth gate (only after §2a restores `user`/`session`/`account`):
   - `SELECT id, email FROM "user" LIMIT 5;` — if the empty set comes back,
     the snapshot is from before migration and this login was never tested.
     That is an acceptable finding — it just means "login cannot be restored
     to a pre-migration state". Note it; do not mask it.
4. Restore the *seed* — re-insert one Row per table if the restore
   returned zero rows; verify `/api/auth/get-session` answers `null`
   (not a 500) with a fresh cookie jar.
5. Delete the rehearsal branch.
6. Record: date, snapshot timestamp, before/after counts, outcome. File it
   wherever the operator files incident notes. **Never in this repository.**

**This document is not evidence that rehearsal has happened.** It is not.

---

## 7. Known hard blockers (for this workspace today)

Confirmed, re-checked as of this audit:

| Item | State | Implication |
|---|---|---|
| `pg_dump` available on this machine | **NO** — no PATH hit, no install root, no `node_modules` hit (checked) | PITR is the only path the operator can run *here* today without installing anything |
| Standard user account (non-admin) | YES | Cannot install PostgreSQL client tools via Chocolatey/UAC without operator elevation |
| `C:\Users\...\Backups\` folder | **DOES NOT EXIST** | The `New-Item` in §3 creates it; until first run, no artefact path is known |
| Disk headroom (449 GB on D:, 337 GB on C:) | **AMPLE** | No capacity blocker to dumps being retained |
| Neon free-tier PITR window | **6 hours** default (paid branch: 7 days) | Anything older than 6 h needs §2b's manual dump — planned dumps must therefore be taken before any risky migration |
| `pg_restore` installed | **NO** | Restore rehearsal must happen on a machine that has it (or via Neon Console) — this workstation cannot rehearse |

None of these mean the plan is void; all of them mean §2b rehearsal must live elsewhere.

## 8. What this plan does NOT do

- No live database was contacted.
- No `.env.local` was read.
- No secrets, tokens, proofs or connection strings are embedded anywhere in this file.
- No dump was made, uploaded or transferred.
- No PITR restore was executed.
- No migration was applied.
- No Neon branch was created.

## 9. Operator action checklist (blocking, before any launch)

- [ ] Decide PITR retention window with Neon (Free = 6 h; Paid = 7 days) based on expected churn and incident tolerance.
- [ ] Identify the **restore branch** path (separate branch in the same project? separate project entirely?) — do not use `main` for rehearsal.
- [ ] Obtain `pg_dump` + `pg_restore` on *any* machine with Postgres client tools (this workstation cannot; a disposable VM or a collaborator's machine will do).
- [ ] Run §3 against the most recent known-healthy point and verify §4 + §5 once.
- [ ] Schedule §6 rehearsal before the migration in `docs/better-auth-migration-proposal.md` is approved.
- [ ] Define an owner for the retention policy: who stores the dumps, where, for how long, and who may delete them.
- [ ] Write down the contact/escalation path for "Neon project lost" — concrete names, emails and out-of-band comms; not "the team".
- [ ] Verify the migration file in the repo has not silently changed since it was last reviewed (`git diff docs/`).

## 10. Compatibility & drift notes

- `scheduled_posts`, `social_accounts`, `publish_logs`, and any future Better
  Auth tables are all in `public`. A dump of `public` captures all of them.
  No cross-schema work is required unless the project adds a separate
  schema for observability (none today).
- `pg_dump --clean --if-exists` adds `DROP TABLE IF EXISTS` statements; this
  is correct behaviour for a clean target but **destructive** for a non-empty
  target — the `ON_ERROR_STOP` in the restore line is the guard.
- Better Auth's own `user`/`session`/`account` row shape is opaque (tokens
  are signed hashes, not plaintext — but are still sensitive; the §4
  sanity check must not print them either way).

---

*Task 74. Produced by the agent as a documented plan; not an execution. Every blocker is real and re-verified; no command was run as part of authoring this file, beyond the tool availability checks listed in §7.*
