# MUSICHER — Stage 6C: secure authentication, cross-device progress sync, roles and educator dashboard

Status: **draft PR — CI-verified on isolated test infrastructure only. No merge, no deployment, no cloud activation, no real user data, and no merge of anything into `main` without owner approval.**

Branch: `product/stage-6c-platform`, cut from verified main `741a165` (the merge of PR #6, head `7986c23`).

## 1. What this PR delivers

1. **Secure authentication via an established identity provider.** The app is a standard OpenID Connect relying party (Authorization Code + PKCE, RS256 ID-token validation against the issuer's JWKS, `iss`/`aud`/`exp`/`nonce` checks). The client never handles credentials — there is no custom authentication system here. The owner configures the provider once:

   ```js
   localStorage.setItem("musicher_platform_config", JSON.stringify({
     issuer: "https://<owner-issuer>/...", clientId: "...", syncEndpoint: "https://<sync-service>"
   }));
   ```

   Without that key the platform is completely inactive: every platform UI entry point returns an empty string, no network call, no redirect, no state — the install renders and behaves exactly as before (asserted in the Chromium suite).

2. **Offline-first, cross-device progress synchronization with conflict recovery.** The three local stores (`musicher_app_state_v3`, `musicher_habit`, `musicher_score_progress`) remain authoritative and untouched by sync. Push is automatic and idempotent (per-record compare-and-set on the ledger). Pull results are held as *pending server changes* and applied only by the learner's explicit "Apply" action — a sync can never silently rewrite local progress. Assignments are the one server-authoritative family (there is no local assignment data to overwrite) and are applied automatically.

3. **Roles:** derived from the ID token `roles` claim — `student` (default), `teacher`, `studio-admin` (admin inherits teacher). Deny-by-default in the UI; the server re-checks every request.

4. **Educator dashboard:** tenant-scoped students table (name, completed count, last assessment pct), evidence-derived competency labels (`buildSkillGraph`/`skillCompetency`, explicitly not validated measures), and assignment creation. Educators read aggregates only; no raw keystroke or audio data leaves the client.

## 2. Files

| File | Role |
|---|---|
| `public/platform/oidc.js` | OIDC RP client: discovery, PKCE, authorize URL, RS256 ID-token validation via JWKS, code exchange, end-session |
| `public/platform/merge.js` | Pure deterministic merge policies per record family + `mergeFamilies` |
| `public/platform/journal.js` | Reads the three local stores into per-record families; applies records through the same JSON shapes |
| `public/platform/client.js` | Sync client: bounded-round conflict resolution, cursor pull, pending-apply, assignments, educator fetches |
| `public/platform/service.js` | Sync/ledger service for isolated test infrastructure (node:http, zero deps): RS256 Bearer verification, CAS ledger keyed `sub#key`, tenant-scoped pulls, educator-only endpoints |
| `public/platform/issuer.js` | **Test-only** OIDC issuer stub (RSA in-memory keys) — never used at runtime |
| `public/platform/ui.js`, `public/platform/main.js` | Browser presentation + glue; inactive without configuration |
| `locales/en.json`, `locales/fa.json` | Bilingual `platform.*` copy |
| `index.html` | Three additive hooks: a conditional platform-module loader (nothing is fetched without an owner configuration), the profile card injection, and the `platform-dashboard` render case |
| `tests/platform-merge.test.mjs` | Merge-policy fixtures (union, latest-review/same-day interval, best-score, LWW, tombstones, idempotency) |
| `tests/platform-service.test.mjs` | End-to-end on test infrastructure: unauthenticated 401, tampered-token 401, cross-device roundtrip with explicit apply, conflict → policy resolution, tombstone propagation, tenant isolation matrix, assignment flow, interrupted-push replay idempotency |
| `tests/browser.mjs` (extended) | Real Chromium: no-config renders nothing; full OIDC redirect sign-in; push with local progress untouched; student sees no dashboard; teacher dashboard lists own-studio learner with competency badges; assignment creation; sign-out clears the session |

The platform modules are plain native ES modules under `public/` (not `src/`) on purpose: they do not touch the Vite/TS pipeline, the audit gate, or any npm dependency. No new dependencies.

## 3. Record families and merge policies (`public/platform/merge.js`)

Each record: `{key, family, rev:{updatedAt, deviceId}, data, deleted}`.

- `completed:<course>:<lesson>` — union; a newer-revision tombstone removes one.
- `review:<courseKey>` — latest `lastReviewed` wins; the same day, higher `intervalIdx` wins.
- `score:<lessonId>` — higher `bestTest` wins; tie by later `lastPlayed`.
- `setting:<field>` — last writer wins by revision.
- `assignment:<…>` — server-authoritative; tombstones remove entries.
- Unknown families are ignored, never invented. Merging is idempotent and order-independent (tested).

These policies are the product-side alignment with verified SFP semantics (session-contract 0.2.0 session lifecycle, project-persistence 0.2.0 compare-and-set, authorization-contract deny-by-default). See §6.

## 4. Security and privacy

- **Authentication:** the authority is always the owner-configured external IdP via OIDC discovery; Authorization Code + PKCE means no client-side credential handling; ID tokens validated (RS256 signature, `iss`, `aud`, `exp` with 60 s skew, `nonce`). Sessions are per-tab `sessionStorage`; no refresh in v1 (re-login on expiry); tokens never enter the service worker or any cache.
- **Transport:** the sync API expects HTTPS in production; the isolated test service binds `127.0.0.1` only.
- **Authorization:** server-side verification of every request against the issuer's JWKS; educator endpoints require a `teacher`/`studio-admin` role claim; tenant scoping is by token `org` claim and per-user ledger keys (`sub#key`). Claims are untrusted input to authorization logic; production must re-verify membership server-side (see blockers).
- **Data minimization:** sync payloads are progress evidence and settings only; no audio, no keystrokes, no telemetry; the profile name comes from the IdP claim.
- **Deletion/reset:** a learner reset is represented as a tombstone record; tombstones propagate to replicas and are honoured by the merge policies (a stale live record never resurrects a tombstoned one).

## 5. Conflict recovery contract

- Server is the ledger; the local device is authoritative for unsynced local state.
- Push CAS: identical revision → `unchanged` (safe replay after interruption); older revision → `conflict` with the current record; the client merges with the policy and re-pushes (≤ 3 bounded rounds, then leaves local state intact — the learner is never blocked).
- Pull by per-device cursor; this device's own push echoes are not held as pending changes.
- Apply is explicit: the learner sees "Apply N server changes"; nothing writes to the local stores until then (assignments excepted).
- Tombstones: server-side reset clears replicas; devices offline during a reset push into tombstones and drop stale records on apply.

## 6. SFP reuse boundary (important)

SFP's verified modules are `internal-staging` with `publicTransferAuthorized: false`; their source may not be transferred into this public repository. This PR therefore:

- **Reuses verified capabilities at the protocol level:** record-CAS semantics aligned with project-persistence 0.2.0, deny-by-default role checks aligned with authorization-contract 0.1.1, session validation semantics aligned with session-contract 0.2.0 — implemented independently here, validated on isolated test infrastructure.
- **Keeps concrete SFP module consumption owner-gated:** adoption of `session-contract`, `authorization-contract`, `tenancy-contract` (candidate), `database-contract` (candidate), `observability-contract` (candidate) requires the owner decisions recorded in the Stage 6C preparation document and SFP `docs/owner-approval.md`. Candidates were reviewed but not adopted and not transferred.
- The review of SFP at `f058d26` (fb86f27 → #40 universal core → #47 CircleCI validation pilot) confirmed: no identity-provider module exists anywhere in SFP, so authentication is consumer-owned in every scenario — hence the standard-OIDC design.

## 7. Acceptance criteria status

| Capability | Deterministic (node) | Real browser (Chromium) |
|---|---|---|
| Authentication | ID-token claims, PKCE, signature verification exercised end-to-end via the test issuer; tampered token rejected (401) | full redirect dance through the issuer stub; session stored; redirect cleaned; sign-out clears |
| Sync engine | merge-policy fixtures; CAS conflict → merge → re-push; interrupted replay idempotent; tombstone propagation | push with local stores untouched; cross-device pull → explicit apply |
| Tenant isolation | learner A cannot pull B; teacher sees own org only; cross-org assignment → 403; student write → 403 | teacher dashboard shows only own-studio learner |
| Roles | educator-only endpoints enforced server-side | student sees no dashboard link |
| Regression | existing suite unchanged (59 curriculum items, audio engines, local progress, release safety) | platform-free profile renders byte-identical without configuration |

## 8. Remaining blockers (explicit, none silent)

1. **Owner IdP configuration:** a production issuer (client id, redirect URIs, org/role claim mapping) — the app activates only with it.
2. **Durable multi-tenant ledger:** `service.js` is in-memory, single-process, test-only. Production needs a durable store, rate limiting, CORS allow-list and audit logging (SFP `database-contract`/`observability-contract` candidates, owner-gated).
3. **Server-side membership re-verification:** `org`/`roles` claims come from the IdP token; production authorization should resolve membership from a trusted store (authorization-contract / tenancy-contract adoption).
4. **Real-device matrix:** cross-device sync verified with simulated devices in node + one real browser profile; a two-real-device pass is pending.
5. **Educator validation:** dashboard copy, aggregates and assignment flow reviewed here are synthetic-evidence only; a real educator review is pending.
6. **Owner approvals:** no merge to `main`, no deployment, no cloud activation, no SFP module adoption without the owner's explicit approval. No real user data exists anywhere in this work.
