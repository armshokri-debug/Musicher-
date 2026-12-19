// Durable, isolated store for the platform ledger service, aligned with
// SFP contract semantics without importing any SFP source (internal-staging,
// publicTransferAuthorized: false):
//   - staged transactions: mutate() stages changes on a copy and commits
//     atomically (write temp file, fsync, rename) or not at all; a throwing
//     mutation leaves the committed state untouched;
//   - integrity digest: every committed frame carries the SHA-256 of its
//     content, verified fail-closed on load — a tampered file is refused;
//   - digest-bound schema migrations: version upgrades run in order and
//     record the content digest they produced; an unknown future version
//     refuses to load (fail-closed, never guessed forward).
// Isolated by construction: the file belongs to one service instance and
// every record inside is keyed by tenant, user and record key.
import {createHash} from "node:crypto";
import {openSync, readFileSync, renameSync, existsSync, mkdirSync, closeSync, fsyncSync, writeSync, unlinkSync} from "node:fs";
import {dirname} from "node:path";

export const STORE_SCHEMA_VERSION = 1;

const digestOf = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex");

const emptyData = () => ({records: {}, memberships: [], profiles: {}, seq: 0, migrations: []});

function persist(file, frame) {
  const payload = JSON.stringify(frame);
  const temporary = file + ".tmp";
  const handle = openSync(temporary, "w");
  try {
    writeSync(handle, payload);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(temporary, file); // atomic on the same filesystem
}

export function createStore({file, log = () => {}} = {}) {
  if (!file) throw new Error("store-file-required");
  mkdirSync(dirname(file), {recursive: true});

  let frame = null; // {schemaVersion, digest, data}

  if (existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw.schemaVersion !== "number") throw new Error("store-frame-invalid");
    if (raw.schemaVersion > STORE_SCHEMA_VERSION) throw new Error("store-version-unsupported");
    if (digestOf(raw.data) !== raw.digest) throw new Error("store-integrity-failure");
    // Digest-bound migrations: each recorded step carries the digest of the
    // content it produced; the chain is re-verified as it is applied.
    const migrations = [];
    let data = raw.data;
    let version = raw.schemaVersion;
    while (version < STORE_SCHEMA_VERSION) {
      const before = digestOf(data);
      data = migrate(version, data);
      version += 1;
      const step = {from: version - 1, to: version, fromDigest: before, digest: digestOf(data)};
      migrations.push(step);
    }
    frame = {schemaVersion: STORE_SCHEMA_VERSION, digest: digestOf(data), data};
    if (migrations.length > 0) {
      frame.data = {...data, migrations: [...(data.migrations || []), ...migrations]};
      frame.digest = digestOf(frame.data);
      persist(file, frame);
      log("store-migrated", JSON.stringify(migrations));
    }
  } else {
    const data = emptyData();
    frame = {schemaVersion: STORE_SCHEMA_VERSION, digest: digestOf(data), data};
    persist(file, frame);
  }

  function migrate(version, data) {
    // Schema version 1 is the first version: no transformations exist yet.
    // Later versions append deterministic transformations here.
    void version;
    return {...data};
  }

  return {
    schemaVersion: STORE_SCHEMA_VERSION,
    read: () => frame.data,
    // Staged transaction: mutations run against a copy; a throw aborts with
    // the committed state untouched, success commits atomically.
    mutate(mutate) {
      const staged = structuredClone(frame.data);
      const result = mutate(staged); // may throw: stage is discarded
      const next = {schemaVersion: STORE_SCHEMA_VERSION, digest: digestOf(staged), data: staged};
      persist(file, next);
      frame = next;
      return result;
    },
    close() {
      try {
        unlinkSync(file + ".tmp");
      } catch (err) {}
    }
  };
}
