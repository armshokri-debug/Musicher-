# MUSICHER production backend — architecture and validation

Status: **draft PR (platform/production-backend → main) — CI-verified against a disposable PostgreSQL 17 service container. No paid service, no live cloud activation, no merge, no deployment without owner approval.**

## 1. What it is

`server/` is a Node backend (zero new npm dependencies — the PostgreSQL client is `server/pg.mjs`, a minimal wire-protocol implementation on node:net + node:crypto) that provides:

- **Durable, multi-tenant progress synchronization** with the same protocol the product's sync client already speaks (revision compare-and-set push, cursor pull) — the existing app works against this backend purely by configuration (`musicher_platform_config.syncEndpoint`).
- **Schools, memberships and single-use invitations** (tenancy-shaped: one membership per school-user, invitations stored as SHA-256 digests only, redeemed exactly once, the last-active-admin invariant preserved).
- **Backup and staged restore** per school (checksummed manifests, tamper refusal, verified restore) and **per-account export / delete-my-account** (tombstones then purge, audited) — privacy controls.
- **A hash-chained append-only audit log** (observability-shaped: prev_hash → hash under an advisory lock, chain verification, fail-closed health) for authentication-adjacent events, membership and invitation changes, educator reads, backups and privacy operations.
- **Fail-closed configuration** from the environment (`DATABASE_URL`, `APP_DATABASE_URL`, `ISSUER`, `AUDIENCE`, `OWNER_TOKEN`); missing configuration refuses to start.

## 2. Data layer and isolation

`server/schema.sql` (migration 1, digest-bound: the migrator records each applied definition's SHA-256 and refuses edited, tampered or downgraded definitions) creates the `musicher` schema:

- `schools`, `memberships` (role: student / teacher / studio-admin), `profiles`, `invites`, `sync_records` (per-record CAS with a server-stamped monotonic revision), `backups`, `audit_log`.
- **Row-level security enabled on every data table** with per-operation policies keyed on request-scoped settings (`app.school_id`, `app.sub`, `app.role`, set per request with `set_config(..., true)`). The backend connects as the **non-superuser role `musicher_app`** (owner connection reserved for migrations, provisioning and audited restores), so tenant and user isolation hold even against an application bug — the pattern SFP's postgres-persistence acceptance validated.
- Supabase-compatible: plain PostgreSQL 14+ semantics, pgcrypto only (bundled/preinstalled), so the same schema runs on a Supabase project when the owner activates one.

## 3. Authentication and authorization

- The identity provider stays **established and external** (OIDC discovery + JWKS; RS256 Bearer verification with `iss`/`aud`/`exp` checks). No custom authentication system; no passwords are stored.
- **Authorization is resolved server-side from durable memberships on the owner connection** (the authorization decision itself): token `roles`/`org` claims are identity hints only; an authenticated identity without a membership is denied everything. The RLS policies remain as defense in depth for the data queries.
- Owner provisioning (schools, memberships) is token-guarded and audited.

## 4. Verification (tests/backend.test.mjs, real PostgreSQL in CI)

Multiple users, tenants and devices: two schools provisioned; students, a teacher and an administrator each in their own scope; two devices per student converging through CAS conflicts with silent replays; authentication failures (tampered token, wrong audience, identity without membership); cross-tenant invisibility including at the RLS level on the real non-superuser connection; invitations with replay and unknown-code refusal plus the admin-invite flow; school backup → tamper refusal → restore, and restore of one school's manifest into another school by its own administrator; audit chain verification and tamper detection with fail-closed health; privacy export (digest-verified) and account deletion with tombstones; last-active-admin protection; digest-bound migration refusal on a disposable scratch database.

The full product gate also stays green: the existing platform suites, the curriculum/audio/dist gates and the real-Chromium acceptance (learning functionality, guest/offline mode, the Stage 6C consent and account-switching flows) are unchanged.

## 5. SFP reuse boundary

SFP's verified modules (session/authorization contracts, backup-primitives, storage-contract, email-contract, project-persistence) and candidate modules (database/tenancy/observability/api/config contracts) are `internal-staging` with `publicTransferAuthorized: false` — nothing is imported or copied. This backend aligns its shapes with what SFP's own acceptances validated (notably the postgres-persistence adapter acceptance: real PostgreSQL, RLS tenant isolation, digest-bound migrations, CAS commits, non-superuser roles) and keeps concrete module adoption owner-gated per the acceptance standard.

## 6. Remaining blockers (owner decisions / later work — none silent)

1. No UI yet for school management, invitations, backup/restore or privacy — the API is complete and the product's sync client works by configuration.
2. Supabase/production deployment (project creation, pooling, secrets, TLS certificates) is owner-gated; the schema is Supabase-ready but nothing is activated.
3. A real identity provider must be configured by the owner; the test-only issuer stub remains test infrastructure (excluded from the web bundle).
4. Rate limiting, CORS allow-list hardening and an email transport for invitation delivery are later deliverables.
5. Connection pooling (one serialized connection per backend instance today) and horizontal scaling come with a real deployment.
6. Adoption of the matching SFP candidate modules stays gated per the acceptance standard.
