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
