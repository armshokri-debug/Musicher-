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
| `public/platform/journal.js` | Reads the three local stores into per-record families (including the recorded assessment object); applies records through the same JSON shapes |
| `public/platform/scope.js` | Account-scoped local progress: snapshots, activation, guest restore, consent status |
| `public/platform/client.js` | Sync client: revision compare-and-set with bounded conflict rounds, content-diff pushes, durable acked revisions and tombstones, pending-apply, assignments, educator fetches — all keyed per account scope |
| `tests/platform/service.js` | **Test-only** ledger service (node:http, zero deps, excluded from dist): durable staged-transaction store, per-record revision CAS, server-side membership verification, tenant-scoped endpoints |
| `tests/platform/issuer.js` | **Test-only** OIDC issuer stub (RSA in-memory keys) — excluded from dist |
| `tests/platform/store.js` | Durable isolated store: staged transactions (atomic temp-file + rename + fsync), integrity digest verified fail-closed on load, digest-bound schema migrations with an unknown-version guard |
| `public/platform/ui.js`, `public/platform/main.js` | Browser presentation + glue; inactive without configuration |
| `locales/en.json`, `locales/fa.json` | Bilingual `platform.*` copy (including the consent flow) |
| `index.html` | Three additive hooks: a conditional platform-module loader (nothing is fetched without an owner configuration), the profile card injection, and the `platform-dashboard` render case |
| `tests/platform-merge.test.mjs` | Merge-policy fixtures (union, latest-review/same-day interval, best-score, LWW, tombstones, idempotency) |
| `tests/platform-scope.test.mjs` | Account scoping: consent, import/decline, switching without leakage, guest restore, per-account sync state |
| `tests/platform-service.test.mjs` | End-to-end on test infrastructure: unauthenticated 401, tampered/wrong-audience 401, no-membership denial, membership-over-claims in both directions, cross-device roundtrip with explicit apply and real assessment dates, CAS conflicts and stale-overwrite prevention, two-device convergence without churn, offline recovery, tombstone propagation, tenant isolation matrix, assignment flow, durable-store restart and tamper refusal, staged-transaction rollback |
| `tests/browser.mjs` (extended) | Real Chromium: no-config renders and fetches nothing; full OIDC redirect sign-in observed server-side; consent card for a new account (import) then sync with local progress untouched; student sees no dashboard; teacher declines the import (fresh start, guest snapshot untouched, learner ledger untouched); teacher dashboard lists own-studio learners with competency badges and recorded assessment dates; assignment creation; sign-out ends the IdP session and restores the guest scope |

The platform modules are plain native ES modules under `public/` (not `src/`) on purpose: they do not touch the Vite/TS pipeline, the audit gate, or any npm dependency. No new dependencies. The dist gate asserts `dist/platform` contains exactly the production modules and no test infrastructure.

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
- **Authorization (server-side membership):** every request is verified against the issuer's JWKS, then authorized from the ledger's durable membership registry — role and tenant are resolved server-side, and token `roles`/`org` claims are identity hints only, never trusted for authorization (tested in both directions). An authenticated identity without a membership is denied everything. Educator endpoints require a durable `teacher`/`studio-admin` membership in the same tenant; every read and write is scoped to the membership's tenant and the token subject. Membership provisioning is an owner action (token-guarded admin endpoint here; owner-run administration in production).
- **Account isolation:** the app's three local stores always hold the active account's content; switching accounts snapshots the previous scope and restores the next; a brand-new account is activated only after the learner consents (import this device's guest progress, or start fresh); declining keeps the guest data in its own scope and it never syncs under the account; sign-out restores the guest scope. Sync journals, acked revisions, cursors and stored assignments are keyed per account.
- **Data minimization:** sync payloads are progress evidence and settings only; no audio, no keystrokes, no telemetry; the profile name comes from the IdP claim.
- **Deletion/reset:** a local reset is pushed as a durable tombstone (derived from acked keys that vanish locally); tombstones propagate to replicas and are honoured by the merge policies and by the revision CAS (a stale live record never resurrects a tombstoned one).

## 5. Conflict recovery contract

- Server is the ledger; the local device is authoritative for unsynced local state.
- **Revision compare-and-set:** every accepted write is stamped with a monotonic revision number; a push carries the revision it is based on. A stale base revision is answered with `conflict` plus the current record and is never applied — no stale overwrite is possible. Absent base + absent record = create; identical revision + identical content = `unchanged` (safe replay after interruption).
- Pushes are content-diffs against the last acked push, so converged devices push nothing and unchanged content never re-sends (no write amplification).
- Conflict resolution: the client merges with the deterministic family policies against the returned current record inside ≤ 3 bounded rounds and re-pushes with the server's revision; unresolved conflicts keep local state and retry later (never block the learner).
- Pull by per-account cursor; this device's own push echoes are not held as pending changes.
- **Persistent pending queue:** a new pull merges into the durable pending queue instead of replacing it — previously pulled-but-unapplied changes are never discarded; a newer revision of the same key supersedes the queued entry, and the queue applies in revision order so the newest value of every key lands.
- Apply is explicit: the learner sees "Apply N server changes"; nothing writes to the local stores until then (assignments excepted). Applying acks the server revisions durably.
- Durable state: local writes live in the app's own stores (durable by construction), and the acked revisions, last-pushed content markers and pending-apply queue persist per account — offline writes recover on reconnect and interrupted pushes replay safely.
- Tombstones: derived from acked keys that vanish locally; server-side resets clear replicas, and devices offline during a reset merge into tombstones and drop stale records on apply.

## 5a. Multi-tab and interrupted-switch hardening (candidate freeze)

- **Scope hard-stop:** `sync()` and `applyServer()` verify that the live scope still belongs to their account before any network call or local write; another tab moving the scope cannot cause cross-account writes.
- **Sign-out ownership:** a tab may only hand the live stores back to the guest scope when it owns them (`signOutRestoresGuest`); another account's live content is left untouched.
- **Explicit re-activation:** an existing account snapshot is re-activated only by an explicit button in the profile ("use this account's progress on this device"), never automatically — two tabs cannot steal the live scope from each other or ping-pong. A cross-tab scope change re-evaluates the other tabs once.
- **Resumable activation:** activation journals its intent before touching any live store and every step is idempotent, so a tab closed mid-switch leaves a state `recoverSwitch()` completes deterministically (import, fresh start, and half-applied switches all recover; tested).
- **Import sourcing:** the consent import always sources the guest scope's own snapshot — never another account's live stores.

**Candidate freeze:** this revision (CI-verified) is the frozen Stage 6C platform candidate for owner review — no further platform changes in this cycle, no merge and no deployment without owner approval.

## 6. SFP reuse boundary (important)

SFP's verified modules are `internal-staging` with `publicTransferAuthorized: false`; their source may not be transferred into this public repository. This PR therefore:

- **Reuses verified capabilities at the protocol level:** record-CAS semantics aligned with project-persistence 0.2.0 (generational CAS, stale-write prevention), deny-by-default role checks aligned with authorization-contract 0.1.1 (server-identity binding, trusted-adapter-shaped membership resolution), tenancy-aligned membership records (one membership per tenant-user, tenant-scoped resolution) aligned with tenancy-contract's shape, and durable staged transactions with digest-bound migrations aligned with database-contract's shape — implemented independently here, validated on isolated test infrastructure.

## 7. Acceptance criteria status

| Capability | Deterministic (node) | Real browser (Chromium) |
|---|---|---|
| Authentication | ID-token claims, PKCE, signature verification end-to-end via the test issuer; tampered token 401; wrong-audience 401 | full redirect dance through the issuer stub; session restored on reload; redirect cleaned; sign-out ends the IdP session |
| Sync engine | merge-policy fixtures; CAS conflicts with stale bases never applied; two-device convergence without churn; offline recovery; interrupted replay; tombstone propagation; content-diff silence | consent → auto-sync with local stores untouched; cross-device pull → explicit apply |
| Account isolation | scope snapshots, consent import/decline, switching, guest restore; per-account journals/cursors/assignments | consent card for a new account; teacher declines import and starts fresh; guest progress restored on sign-out |
| Tenant isolation | memberships resolve role/tenant server-side; claims mismatched in both directions; no-membership denial; cross-org assignment 403; student writes 403 | teacher dashboard shows only own-studio learners |
| Durable store | atomic staged commits with rollback; integrity digest tamper refusal; unknown-version refusal; ledger survives restart | — |
| Educator reports | recorded assessment day carried through journal → ledger → reports (never fabricated) | students table shows recorded assessment dates |
| Regression | existing suite unchanged (59 curriculum items, audio engines, local progress, release safety); dist gate excludes test infrastructure | platform-free profile renders byte-identical without configuration |

## 8. Remaining blockers (explicit, none silent)

1. **Owner IdP configuration:** a production issuer (client id, redirect URIs, claim mapping) — the app activates only with it.
2. **Durable multi-tenant deployment:** the durable store and server-side membership verification here are a single-process test-infrastructure stand-in; production needs a real database with rate limiting, CORS allow-list and audit logging (SFP `database-contract`/`observability-contract` candidates, owner-gated).
3. **Membership provisioning:** memberships are owner-provisioned here via a token-guarded admin endpoint; production needs owner-run tenant administration (invitations, roster) before real use.
4. **Real-device matrix:** cross-device sync verified with simulated devices in node + one real browser profile; a two-real-device pass is pending.
5. **Educator validation:** dashboard copy, aggregates and assignment flow reviewed here are synthetic-evidence only; a real educator review is pending.
6. **Owner approvals:** no merge to `main`, no deployment, no cloud activation, no SFP module adoption without the owner's explicit approval. No real user data exists anywhere in this work.
