# MUSICHER — SFP integration architecture (prepared, not activated)

No SFP module has been imported into this public repository, and no cloud
service is activated. This document defines the boundary and the activation
gates so future accounts, synchronization and educator dashboards can reuse
verified SFP capabilities without re-architecting.

## Boundary design

- **Local-first store behind an adapter.** All durable state already flows
  through three audited entry points (`STORAGE_KEY`, `HABIT_STORAGE_KEY`,
  `SCORE_PROGRESS_STORAGE_KEY`) with guarded readers/writers
  (`readProgress`/`writeProgress`), a recovery journal and a backup
  schema. A future sync layer wraps exactly these adapters; engines never
  talk to the network.
- **Versioned records.** Every record family already carries a version
  (`reviewVersion`, assessment `version`, backup `schemaVersion`,
  skill/competency/placement `version`). Sync payloads reuse these versions;
  no second schema is introduced.
- **Conflict rules reuse the existing guards.** External-change detection,
  corrupt-record preservation and the restore journal define the conflict
  semantics; a sync layer must implement the same "never overwrite silently"
  rule per key, with last-writer-wins only per field-level record that
  supports it.

## What SFP would have to provide (gates before any activation)

1. Demonstrated benefit over the existing local store (measured, not argued).
2. Compatibility with the three keys and the backup/restore format.
3. Authorization and rights review for any private platform module; private
   SFP source never enters this repository.
4. A privacy plan approved by the owner (what leaves the device, retention,
   deletion) before any account or sync feature is enabled.
5. Educator dashboards read aggregate evidence only, behind consent.

## Candidate mapping (future)

| Need | Existing local implementation | Possible SFP capability | Status |
|---|---|---|---|
| Accounts | Local profile (explicitly not authentication) | Identity service | Not started; needs privacy plan |
| Sync | Backup file, versioned records | Offline-first sync with conflict tests | Not started |
| Backup | `createLocalProgressBackup`, restore journal | Cloud backup opt-in | Not started |
| Educator workflows | Skill/competency/placement evidence locally | Dashboards over synced records | Not started |

Until every gate passes, the roadmap rule stands: no accounts, no sync, no
cloud transfer, no telemetry.

## Musicher integration packet (SFP audit at `fb86f27`)

Method: this packet was derived deterministically from the committed
`tools/adoption_packet.py` logic and its committed inputs (registry,
evidence and consumer records) because no shell is available in this
environment to execute it. Every cited receipt, digest and revision is read
directly from `Software-Foundation-Platform` at main `fb86f27`
(`registry/private-releases.json` schemaVersion 2, `registry/modules.json`
schemaVersion 3, `registry/product-watch.json`). No private SFP source was
transferred into this repository.

Packet state: `prepared-pending-owner-approval`; `integrationAuthorized`,
`productionAuthorized` and `publicTransferAuthorized` are all false.

**Pinned consumption (4 asset receipts, all internal-staging):**

| Module | Version | Artifact SHA-256 | Capability | Recorded recommendation |
|---|---|---|---|---|
| project-persistence | 0.2.0 | `fb562903198c1439dbe94dd31932cd1d0c4c0c470a72688fac84ab2a73f229b3` | project-persistence | **keep-native** |
| backup-primitives | 0.2.0 | `ac46943ca75423258369e5be59912b459b893346725e60edae23ce155330fa47` | backup | reuse pending approval |
| session-contract | 0.2.0 | `03a5a9f97b41e728505b9fbd7c6ff26572b40318bb5ffb3d7e84a7b7ee390e40` | session-lifecycle | reuse pending approval |
| email-contract | 0.1.1 | `03594d992a9eb24e6bdc97cb800549468b1835c0ff50b3cb7e2ae8b3f79e616c` | email | reuse pending approval |

Pinned workflow: `quality-gates` consumed via
`armshokri-debug/Software-Foundation-Platform/.github/workflows/quality-gates.yml@98c6fbbf7edab4d935a12070f3049f664d323b16`
(workflow SHA-256 `4f9c8e0c18186c98d0bd899f49ac1f8751ebb156a72f3916e69c81f55d93db94`).

Compatibility rows (6 requirements): five `verified`
(quality-gates, project-persistence, backup-primitives, session-contract,
email-contract) and one honest `gap` (`req-music` → `music-education` has no
module; it stays product-owned, as it must).

**Recorded keep-native evidence** (binds the persistence decision):
`browser-persistence-0274353.json` — synthetic two-tab Chromium fixture at SFP
`0274353` (CI 48594607607): native and SFP both passed 12 contested saves,
stale rejection, abort, corruption and reload checks; native 67 vs SFP 91
adapter calls; `incrementalCorrectnessAdvantageEstablished: false`;
`actualMusicherMigrationTested: false`. Native persistence is preserved
unless measurable product-level superiority is established.

**Acceptance rehearsal entry points:** platform fixture
`tests/persistence_browser.mjs`; recorded evidence
`docs/evidence/browser-persistence-0274353.json` and
`docs/evidence/musicher-learning-reliability.md`; the consumer workflow
observation is Musicher main `8a95f66` (reviewed baseline, not a live claim).
No consumer acceptance script is wired for Musicher yet — that is a gap to
close before any adoption review.

**Upgrade/rollback rehearsal (offline):** reconstruct pinned assets and
verify recorded digests → snapshot the dependency-closed lock →
`compare` against the previous lock with breaking detection → adoption only
inside a reviewed consumer change. Rollback today fails closed (one
published version per module); the verified fallback is the recorded
`empty-vendor-restored` baseline restore, then re-verify. Measured line
inventory covers the four pinned modules' source and test lines plus the
factory fixture-reuse measurements (field-notes 0.7767, ledger-desk 0.7554
reuse coverage); no development-time reduction is established and none is
claimed for Musicher.

### Integration plan per capability (all pending owner approval)

1. **Identity / sessions** — `session-contract` 0.2.0 is the only verified
   session primitive (rotation-preserving lifetime, replay rejection,
   non-atomic-store rejection). The consumer owns the durable session
   adapter, rate limiting and the actual identity provider. Musicher has no
   approved account roadmap; the "Local profile" wording stays. First step
   if accounts are ever approved: write the durable adapter against the
   pinned contract in an isolated consumer change, with the acceptance
   rehearsal's checks, then owner approval.
2. **Email** — `email-contract` 0.1.1 provides validation, explicit-sender
   rendering and a delivery contract with an isolated catcher. Transport,
   templates, branding and credentials stay consumer-owned. No approved
   transactional-email need exists; deferred.
3. **Authorization** — `authorization-contract` 0.1.1 (roles, permissions,
   server-identity-binding) is verified but *not yet published* as an
   internal-staging asset receipt for Musicher's requirement set (no
   Musicher requirement declares roles today). Database enforcement and the
   identity provider remain consumer-owned; deferred with accounts.
4. **Backup / recovery** — `backup-primitives` 0.2.0 (checksummed manifests,
   tamper detection, staged restore; depends on `storage-contract` 0.1.1)
   requires exclusive staging and consumer-owned archives/encryption.
   Musicher's native export/import and recovery journal are preserved; adopt
   only if a real restore requirement plus measured advantage exists.
5. **Security** — supply-chain screening and digest binding are platform CI
   responsibilities; the consumer keeps `npm audit` and product-owned gates.
   No secrets, no cloud activation.
6. **Deployment** — deployment stays the product's Pages pipeline; the
   pinned `quality-gates` workflow is the only cross-repo consumption shape
   that fits a public repository today, and invoking it is a reviewed
   consumer change gated on owner approval (the receipt's consumer evidence
   is an SFP-side fixture, not a Musicher run).
7. **Recovery** — the hosting-recovery reference is rehearsal evidence, not a
   receipt for any product (recorded `appliesToThisProduct: false`); each of
   the 6 recorded production gaps needs its own verified closure.

### Required owner approvals before any adoption

`release-promotion` (7 distribution records), `source-rights` (3 snapshots),
`musicher-integration` (this packet, including keep-native persistence),
`production-adoption` (6 gaps), `live-dispatch` — per
`docs/owner-approval.md` at `fb86f27`. Nothing here authorizes anything.

### Remaining gaps

- No wired Musicher consumer acceptance script for pinned modules.
- `music-education` is an honest platform gap and stays product-owned.
- `authorization-contract` has no published Musicher-facing receipt row.
- Source rights for the three product snapshots remain `review-required`;
  extraction candidates stay blocked.
- SFP release promotion of all 7 distribution records is still awaiting
  fresh-readiness CI plus owner approval.
