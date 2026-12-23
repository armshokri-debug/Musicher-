# Stage 7 — Production Security Audit and Hardening

Scope: the production backend (`server/`), its RLS schema and the authentication surface. Baseline: PR #8 HEAD `6a1b9d2`. Every finding below was confirmed against the code before any change; speculative items are listed separately.

## 1. Findings

| # | Area | Finding | Severity | Root cause | Disposition |
|---|------|---------|----------|------------|-------------|
| F1 | CORS | `Access-Control-Allow-Origin: *` on every response — any origin could read authenticated responses (authenticated-response disclosure) | High | sendJson/OPTIONS hardcoded the wildcard | Fixed: explicit `CORS_ORIGINS` allow-list; unlisted origins and same-origin clients get no CORS headers; OPTIONS preflight filtered identically; never a wildcard |
| F2 | Teacher/student authorization | The blanket RLS self policy granted UPDATE/DELETE on **all** families to the record owner — a student could overwrite or tombstone teacher-owned assignment records | High | `sync_records_self` was `FOR ALL` with only school+sub predicates | Fixed: split into read-self (all families), write-self (non-assignment families) and educator-only assignment management; regression test proves a student's UPDATE/DELETE on assignments is refused |
| F3 | API abuse | `parseBody` accepted unbounded request bodies | High | no size checks | Fixed: content-length and streamed-size cap (`MAX_BODY_BYTES`, default 1 MB) → 413 |
| F4 | API abuse | No rate limiting on any route | High | none existed | Fixed: per-subject fixed-window limiter (`RATE_LIMIT_PER_MINUTE`, default 240) with 429 + Retry-After; health probe exempt |
| F5 | PostgreSQL TLS | The pg client defaulted to `sslmode=prefer` with a silent plaintext fallback when the server refused TLS; the backend accepted plaintext URLs | Medium | the transport negotiation had a fallback path | Fixed: TLS is required by default; a server answering 'N' to SSLRequest fails the connection with an explicit no-downgrade error; `loadConfig`/`startBackend` refuse plaintext URLs unless `ALLOW_PLAINTEXT_DATABASE=true` (disposable environments only); certificate verification stays on (`rejectUnauthorized`) |
| F6 | Authentication | JWKS fetched once and cached forever — rotated issuer keys never validated | Medium | cache had no refresh path | Fixed: an unknown signing key triggers exactly one JWKS refetch; pre-rotation tokens are refused after rotation (exercised against the test issuer's rotation endpoint) |
| F7 | Audit log | The application role held INSERT on `audit_log` — a compromised app role could append forged chain rows | Medium | the blanket table grant included the audit table and an RLS append policy existed | Fixed: all audit appends go through the owner connection (server-side, audited context); the append policy is dropped and INSERT/UPDATE/DELETE are explicitly revoked from the app role — append-only now enforced end to end |
| F8 | Teacher/student authorization | An educator could push assignment records under ANY subject, creating orphaned cross-tenant records | Medium | the push handler trusted `record.sub` for educator assignment writes | Fixed: the target learner must hold a student membership in the educator's school, otherwise the record is rejected |
| F9 | Authentication | No `nbf` (not-before) claim check | Low | omission | Fixed: not-yet-valid tokens are refused (60 s skew, same as exp) |
| F10 | Database | One serialized connection per backend instance; production needs pooling | Low | single-instance design | Documented — deployment-gated, no speculative change |
| F11 | Audit log | Append-only guarantees, event authorization, hash-chain integrity | Info | — | Verified and now tested: chain verification + tamper detection + fail-closed health existed; the write path is owner-only, every event carries its authenticated actor |
| F12 | Backup/restore | Authorization (admin-only), tenant isolation (school-scoped), integrity (digest), rollback (single transaction) | Info | — | Verified, existing tests cover it |

## 2. Architecture decisions

- **CORS**: an explicit allow-list (`CORS_ORIGINS`, comma-separated) echoed per origin — never a wildcard; the product's own origin is an owner-configured value. Same-origin clients need no headers.
- **RLS policy split**: permissive policies are OR'ed in PostgreSQL, so a denial had to come from the policies themselves. The blanket self policy became: read-self (all families), write-self (own sub, non-assignment families for non-educators) and an educator-only assignment-management policy. Assignment records are therefore teacher-owned server-side.
- **Audit append-only**: the chain is written only by the owner connection under `pg_advisory_xact_lock`; the app role keeps policy-scoped SELECT and has INSERT/UPDATE/DELETE revoked — both by policy absence and explicit REVOKE. Details in audit rows carry counts and identifiers, never record data.
- **TLS**: `server/pg.mjs` requires TLS unless `sslmode=disable` is set explicitly; `loadConfig`/`startBackend` refuse plaintext URLs unless `ALLOW_PLAINTEXT_DATABASE=true`, which is reserved for disposable test environments (CI container ships without TLS).
- **JWKS rotation**: one refetch on an unknown signing key — no timers, no restart; a hard rotation (JWKS without the old key) invalidates pre-rotation tokens, which the test asserts.
- **Abuse limits**: in-memory fixed window keyed by authenticated subject (no new dependencies); a real deployment would add a shared store — noted as deployment-gated.

## 3. No-weakening check

No existing control was weakened: the RLS split *narrows* write access (students lose assignment writes; everything else keeps its access), the audit revoke *removes* a privilege, the TLS change *removes* a fallback, the CORS change *removes* a wildcard. The existing suites (curriculum, platform scopes/merge/sync, dist, real-Chromium) pass unchanged.

## 4. Restrictions honored

No production deployment, no Supabase activation or modification, no paid infrastructure, no real credentials or secrets in commits, no PR merges, no destructive database operations (migrations are additive policy changes; the restore path remains audited and transactional). SFP stays private — nothing imported or copied.
