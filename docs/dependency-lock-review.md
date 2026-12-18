# Dependency lock review — vite 8.3.5 → 8.3.7 (commit 23e4624)

Scope: `package-lock.json` only. `package.json` ranges were already correct
(`vite: ^8.3.0` admits the fix); `bun.lock` is untouched (CI installs via
`npm ci` only).

## Reason

`npm audit --omit=dev --audit-level=high` (the product-validation gate) began
failing on **GHSA-p4f5-76q4-ffq7** (critical: network-exposed Vite development
server permits remote code execution) for vite 8.3.0–8.3.6. Vite is a
build-tool-only dependency — it never ships in the product bundle — but it is
declared under `dependencies`, so the production audit is right to flag it;
the fix is the lockfile bump, not a gate relaxation.

## Exact changes (all verified against the npm registry before editing)

| Package | From | To | Why |
|---|---|---|---|
| vite | 8.3.5 | 8.3.7 | fixed release for GHSA-p4f5-76q4-ffq7 (registry-verified integrity + provenance) |
| rolldown | 1.2.15 | 1.2.18 | vite 8.3.7 requires `~1.2.18` |
| @rolldown/binding-linux-x64-gnu / -musl | 1.2.15 | 1.2.18 | rolldown pins bindings to its exact version |
| @oxc-project/types | 0.155.0 | 0.156.0 | rolldown 1.2.18 requires `=0.156.0` |
| postcss | 8.5.31 | 8.5.32 | vite 8.3.7 requires `^8.5.32` |

Unchanged: `picomatch 4.0.7`, `tinyglobby 0.2.17`, `lightningcss 1.33.0`
(already satisfied vite 8.3.7's ranges), all other lock entries, and every
`package.json` range.

## Verification

- CI run 154117552239 (PR #6, commit 23e4624): `npm audit --omit=dev
  --audit-level=high` passes, `npm ci` installs the exact pinned set, the
  full build and every product gate pass on the rebuilt artifact.
- The dependency manifests remain byte-identical to the committed state
  afterward (`git diff --exit-code -- package.json package-lock.json
  bun.lock` gate).

No other dependency changes were made in PR #6.
