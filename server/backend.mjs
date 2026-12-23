// MUSICHER production-capable backend. PostgreSQL/Supabase-compatible data
// layer (server/pg.mjs + server/schema.sql) with digest-bound migrations,
// row-level security tenant isolation, an established-authentication OIDC
// identity (verified against the owner-configured issuer's JWKS), and
// server-side membership resolution — token role claims are never trusted.
// The sync protocol is compatible with the product's sync client, so the
// existing app works against this backend purely by configuration.
//
// Reuse boundary: SFP's verified and candidate modules stay private
// (publicTransferAuthorized: false), so nothing is imported; the shapes
// align with what SFP's own acceptances validated — digest-bound migrations
// and staged transactions (database-contract), single-use digest
// invitations and one membership per school-user (tenancy-contract),
// deny-by-default server identity binding (authorization-contract),
// checksummed backup manifests with staged restore (backup-primitives) and
// a hash-chained append-only audit log (observability-contract).
//
// Isolated only: no paid service, no live cloud activation, no deployment.
// CI runs this against a disposable PostgreSQL service container.
import {createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify} from "node:crypto";
import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import http from "node:http";
import {connect as pgConnect, lit, jsonLit, transaction} from "./pg.mjs";

const here = dirname(fileURLToPath(import.meta.url));

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
const canonical = (value) => JSON.stringify(value);
const safeEqual = (a, b) => timingSafeEqual(createHash("sha256").update(String(a)).digest(), createHash("sha256").update(String(b)).digest());
const isTrue = (value) => value === "t" || value === true;
const educators = (role) => role === "teacher" || role === "studio-admin";

// ------------------------------------------------------------------ config
export function loadConfig(env) {
  const required = ["DATABASE_URL", "APP_DATABASE_URL", "ISSUER", "AUDIENCE", "OWNER_TOKEN"];
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error("backend: missing configuration: " + missing.join(", "));
  // Transport security is fail-closed: database connections must use TLS
  // (sslmode=require/verify-full) unless the operator explicitly accepts
  // plaintext transport for a disposable environment.
  const allowPlaintext = env.ALLOW_PLAINTEXT_DATABASE === "true";
  for (const [name, url] of [["DATABASE_URL", env.DATABASE_URL], ["APP_DATABASE_URL", env.APP_DATABASE_URL]]) {
    const mode = new URL(url).searchParams.get("sslmode");
    if (!(mode === "require" || mode === "verify-full") && !allowPlaintext) {
      throw new Error("backend: " + name + " must use sslmode=require (TLS) unless ALLOW_PLAINTEXT_DATABASE=true (got sslmode=" + (mode || "unset") + ")");
    }
  }
  return {
    databaseUrl: env.DATABASE_URL,
    appDatabaseUrl: env.APP_DATABASE_URL,
    issuer: env.ISSUER.replace(/\/+$/, ""),
    audience: env.AUDIENCE,
    ownerToken: env.OWNER_TOKEN,
    corsOrigins: (env.CORS_ORIGINS || "").split(",").map((origin) => origin.trim()).filter(Boolean),
    rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MINUTE) || 240,
    maxBodyBytes: Number(env.MAX_BODY_BYTES) || 1_000_000,
    port: Number(env.PORT) || 0
  };
}

function appRolePasswordOf(appDatabaseUrl) {
  try {
    return decodeURIComponent(new URL(appDatabaseUrl).password || "");
  } catch (err) {
    throw new Error("backend: APP_DATABASE_URL is not a valid PostgreSQL URL");
  }
}

// -------------------------------------------------------------- migrations
const MIGRATIONS = [
  {name: "001-schema.sql", file: "schema.sql"},
  {name: "002-hardening.sql", file: "002-hardening.sql"}
];

function splitStatements(sql) {
  // Statements end at a semicolon that closes the line. Dollar-quoted
  // plpgsql bodies contain semicolons, so their lines accumulate until the
  // closing `$$;`.
  const statements = [];
  let current = "";
  let inDollar = false;
  for (const line of sql.split("\n")) {
    current += line + "\n";
    if (line.includes("$$")) inDollar = !inDollar;
    if (inDollar) continue;
    if (/;\s*$/.test(line.trimEnd())) {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
    }
  }
  if (current.trim().length > 0) statements.push(current.trim());
  return statements;
}

// Digest-bound migrations: each applied definition is recorded with its
// SHA-256; an edited, tampered or downgraded definition is refused.
export async function runMigrations(owner) {
  await owner.query("create schema if not exists musicher");
  // The migration bookkeeping table exists before the first migration and
  // is (re)created idempotently here.
  await owner.query(
    "create table if not exists musicher.migrations (name text primary key, digest text not null, applied_at timestamptz not null default now())"
  );
  const applied = new Map();
  for (const row of (await owner.query("select name, digest from musicher.migrations")).rows) {
    applied.set(row[0], row[1]);
  }
  for (const migration of MIGRATIONS) {
    const sql = readFileSync(join(here, migration.file), "utf8");
    const digest = sha256Hex(sql);
    const recorded = applied.get(migration.name);
    if (recorded !== undefined) {
      if (recorded !== digest) throw new Error("backend: migration " + migration.name + " was edited after it was applied (digest-bound refusal)");
      continue;
    }
    await transaction(owner, async (tx) => {
      for (const statement of splitStatements(sql)) {
        await tx.query(statement);
      }
      await tx.query("insert into musicher.migrations (name, digest) values (" + lit(migration.name) + ", " + lit(digest) + ")");
    });
    applied.set(migration.name, digest);
  }
  return {applied: [...applied.keys()]};
}

export async function ensureAppRole(owner, {password}) {
  const existing = (await owner.query("select 1 from pg_roles where rolname = 'musicher_app'")).rows;
  if (existing.length === 0) {
    await owner.query("create role musicher_app login password " + lit(password));
  } else {
    await owner.query("alter role musicher_app password " + lit(password) + " login");
  }
}

export async function grantAppRole(owner) {
  await owner.query("grant usage on schema musicher to musicher_app");
  await owner.query("grant select, insert, update, delete on all tables in schema musicher to musicher_app");
  await owner.query("grant usage, select on all sequences in schema musicher to musicher_app");
  await owner.query("grant execute on all functions in schema musicher to musicher_app");
  // The migration bookkeeping table is owner-only: the app role must never
  // read or alter it.
  await owner.query("revoke all on musicher.migrations from musicher_app");
  // The audit log is append-only through the owner connection: the app
  // role may read (policy-scoped) but never write, edit or purge it.
  await owner.query("revoke insert, update, delete on musicher.audit_log from musicher_app");
}

// Transport security: the database connections must use TLS unless the
// operator explicitly accepts plaintext for a disposable environment.
function assertTransportSecurity(config) {
  const allowPlaintext = config.allowPlaintextDatabase === true;
  for (const [name, url] of [["DATABASE_URL", config.databaseUrl], ["APP_DATABASE_URL", config.appDatabaseUrl]]) {
    const mode = new URL(url).searchParams.get("sslmode");
    if (!(mode === "require" || mode === "verify-full") && !allowPlaintext) {
      throw new Error("backend: " + name + " must use sslmode=require (TLS) unless ALLOW_PLAINTEXT_DATABASE=true (got sslmode=" + (mode || "unset") + ")");
    }
  }
}

// ---------------------------------------------------------------- auth
async function loadJwks(issuer, cache) {
  if (cache.jwks) return cache.jwks;
  const metadata = await (await fetch(issuer.replace(/\/+$/, "") + "/.well-known/openid-configuration")).json();
  cache.jwks = await (await fetch(metadata.jwks_uri)).json();
  return cache.jwks;
}

function verifyJwt(token, jwks, {issuer, audience}) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("malformed-token");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw new Error("unknown-signing-key");
  const ok = cryptoVerify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), createPublicKey({key: jwk, format: "jwk"}), Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("bad-signature");
  if (payload.iss !== issuer) throw new Error("bad-issuer");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) throw new Error("bad-audience");
  if (!payload.sub) throw new Error("missing-subject");
  const now = Date.now();
  if (typeof payload.nbf === "number" && payload.nbf * 1000 > now + 60000) throw new Error("token-not-yet-valid");
  if (typeof payload.exp !== "number" || payload.exp * 1000 < now - 60000) throw new Error("expired-token");
  return payload;
}

// ------------------------------------------------------------- audit chain
const AUDIT_CHAIN_SEED = "genesis";
function auditHash(prevHash, entry) {
  return createHash("sha256").update(
    [prevHash, entry.actor, entry.action, sha256Hex(canonical(entry.detail)), entry.school || ""].join("|")
  ).digest("hex");
}

async function appendAudit(connection, entry) {
  return transaction(connection, async (tx) => {
    await tx.query("select pg_advisory_xact_lock(hashtext('musicher-audit'))");
    const last = (await tx.query("select hash from musicher.audit_log order by id desc limit 1")).rows;
    const prevHash = last.length > 0 ? last[0][0] : AUDIT_CHAIN_SEED;
    const hash = auditHash(prevHash, entry);
    await tx.query(
      "insert into musicher.audit_log (school_id, actor, action, detail, prev_hash, hash) values (" +
      (entry.school ? lit(entry.school) : "null") + ", " + lit(entry.actor) + ", " + lit(entry.action) + ", " +
      jsonLit(entry.detail) + ", " + lit(prevHash) + ", " + lit(hash) + ")"
    );
    return hash;
  });
}

async function verifyAuditChain(owner) {
  const chain = (await owner.query("select school_id::text, actor, action, detail::text, prev_hash, hash from musicher.audit_log order by id")).rows;
  let prev = AUDIT_CHAIN_SEED;
  for (const row of chain) {
    const expected = auditHash(prev, {actor: row[1], action: row[2], detail: JSON.parse(row[3] || "{}"), school: row[0]});
    prev = row[5];
    if (row[4] !== expected || row[5] !== expected) return false;
  }
  return true;
}

// ------------------------------------------------------------------ service
export async function startBackend(config, overrides = {}) {
  assertTransportSecurity(config);
  const jwksCache = {};
  const issuer = config.issuer;
  const audience = config.audience;
  const corsOrigins = new Set(config.corsOrigins || []);
  const rateWindowMs = 60000;
  const rateLimit = Number(config.rateLimitPerMinute) || 240;
  const rateState = new Map();
  const appPassword = config.appRolePassword || appRolePasswordOf(config.appDatabaseUrl);
  const owner = await pgConnect(config.databaseUrl);
  await ensureAppRole(owner, {password: appPassword});
  await runMigrations(owner);
  await grantAppRole(owner);
  const app = await pgConnect(config.appDatabaseUrl);

  const parseBody = async (req, res) => {
    const declared = Number(req.headers["content-length"] || 0);
    if (declared > (config.maxBodyBytes || 1_000_000)) {
      sendJson(res, 413, {error: "payload-too-large"}, corsHeaders(req));
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > (config.maxBodyBytes || 1_000_000)) {
        sendJson(res, 413, {error: "payload-too-large"}, corsHeaders(req));
        return null;
      }
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text.length === 0 ? {} : JSON.parse(text);
  };

  const corsHeaders = (req) => {
    // Explicit origin allow-list only: a wildcard origin would hand any
    // site the ability to read authenticated responses. Unlisted origins
    // (and no-Origin same-origin clients) get no CORS headers at all.
    const origin = req.headers.origin;
    if (!origin || !corsOrigins.has(origin)) return {};
    return {"Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Allow-Credentials": "false"};
  };
  const sendJson = (res, status, body, extraHeaders = {}, req = null) => {
    res.writeHead(status, {"Content-Type": "application/json", ...(req ? corsHeaders(req) : {}), ...extraHeaders});
    res.end(JSON.stringify(body));
  };

  // Fixed-window in-memory rate limiter, keyed by authenticated subject
  // (abuse protection for sync, invitation redemption and management
  // routes; the health probe is exempt).
  const allowRequest = (key) => {
    const nowMs = Date.now();
    const entry = rateState.get(key);
    if (!entry || nowMs - entry.start >= rateWindowMs) {
      if (rateState.size > 10000) {
        for (const [k, v] of rateState) if (nowMs - v.start >= rateWindowMs) rateState.delete(k);
      }
      rateState.set(key, {start: nowMs, count: 1});
      return true;
    }
    entry.count += 1;
    return entry.count <= rateLimit;
  };

  async function verifyTokenWithRotation(req, res) {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return verifyJwt(token, await loadJwks(issuer, jwksCache), {issuer, audience});
      } catch (err) {
        // Key rotation: an unknown signing key triggers exactly one JWKS
        // refetch so rotated issuer keys are picked up without restart;
        // every other failure is final.
        if (attempt === 0 && String(err && err.message) === "unknown-signing-key") {
          delete jwksCache.jwks;
          continue;
        }
        sendJson(res, 401, {error: "unauthorized", reason: String(err && err.message)});
        return null;
      }
    }
    return null;
  }

  async function resolveCaller(req, res) {
    const claims = await verifyTokenWithRotation(req, res);
    if (!claims) return null;
    // Membership resolution is the authorization decision itself: it runs
    // with full visibility on the owner connection (server-side, audited)
    // and is enforced in code — the RLS policies remain as defense in depth
    // for the data queries.
    const memberships = (await owner.query(
      "select school_id::text, role from musicher.memberships where sub = " + lit(claims.sub)
    )).rows.map((row) => ({school_id: row[0], role: row[1]}));
    if (memberships.length === 0) {
      sendJson(res, 403, {error: "forbidden", reason: "no-membership"});
      return null;
    }
    await transaction(owner, async (tx) => {
      await tx.query(
        "insert into musicher.profiles (sub, name) values (" + lit(claims.sub) + ", " + lit(claims.name || claims.sub) + ") " +
        "on conflict (sub) do update set name = coalesce(nullif(musicher.profiles.name, ''), excluded.name), updated_at = now()"
      );
    });
    return {claims, memberships};
  }

  const gucs = (school, sub, role) =>
    "select set_config('app.school_id', " + lit(school) + ", true), set_config('app.sub', " + lit(sub) + ", true), set_config('app.role', " + lit(role) + ", true)";

  const ownerGuard = (req, res) => {
    if (!config.ownerToken || !safeEqual(req.headers["x-owner-token"], config.ownerToken)) {
      sendJson(res, 403, {error: "forbidden", reason: "owner-token-required"});
      return false;
    }
    return true;
  };

  const serve = async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...corsHeaders(req),
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Owner-Token"
        });
        return res.end();
      }

      if (req.method === "GET" && url.pathname === "/healthz") {
        const checks = {};
        try {
          checks["migrations-current"] = (await owner.query("select count(*) from musicher.migrations")).rows[0][0] === String(MIGRATIONS.length);
          checks["db-writable"] = (await owner.query("select 1")).rows.length === 1;
          checks["audit-chain-ok"] = await verifyAuditChain(owner);
        } catch (err) {
          checks["error"] = String(err && err.message);
        }
        const ok = checks["migrations-current"] === true && checks["db-writable"] === true && checks["audit-chain-ok"] === true;
        return sendJson(res, ok ? 200 : 503, {status: ok ? "ok" : "fail", checks});
      }

      // --- owner provisioning (bootstrap; tenant administration UI is a
      // later deliverable) ----------------------------------------------
      if (url.pathname.startsWith("/admin/")) {
        if (!ownerGuard(req, res)) return;
        if (!allowRequest("owner")) {
          return sendJson(res, 429, {error: "rate-limited", retryAfterSeconds: 10}, {"Retry-After": "10"}, req);
        }
        if (req.method === "POST" && url.pathname === "/admin/schools") {
          const body = await parseBody(req, res);
          if (body === null) return;
          const name = String(body.name || "").slice(0, 120);
          if (!name) return sendJson(res, 400, {error: "invalid-request"});
          const id = (await owner.query("insert into musicher.schools (name) values (" + lit(name) + ") returning id::text")).rows[0][0];
          await appendAudit(owner, {actor: "owner", action: "school-created", detail: {school: id, name}, school: id});
          return sendJson(res, 200, {schoolId: id});
        }
        if (req.method === "POST" && url.pathname === "/admin/memberships") {
          const body = await parseBody(req, res);
          if (body === null) return;
          if (!body.schoolId || !body.sub || !["student", "teacher", "studio-admin"].includes(body.role)) {
            return sendJson(res, 400, {error: "invalid-request"});
          }
          // The last-active-admin invariant only constrains REMOVING or
          // demoting an existing administrator — a school may be created
          // before its first administrator joins.
          const existing = (await owner.query(
            "select role from musicher.memberships where school_id = " + lit(body.schoolId) + "::uuid and sub = " + lit(body.sub)
          )).rows;
          if (existing.length > 0 && existing[0][0] === "studio-admin" && body.role !== "studio-admin") {
            const others = (await owner.query(
              "select count(*) from musicher.memberships where school_id = " + lit(body.schoolId) + "::uuid and role = 'studio-admin' and sub <> " + lit(body.sub)
            )).rows;
            if (Number(others[0][0]) === 0) {
              return sendJson(res, 403, {error: "forbidden", reason: "last-active-admin"});
            }
          }
          await owner.query(
            "insert into musicher.memberships (school_id, sub, role) values (" + lit(body.schoolId) + "::uuid, " + lit(body.sub) + ", " + lit(body.role) + ") " +
            "on conflict (school_id, sub) do update set role = excluded.role"
          );
          await owner.query(
            "insert into musicher.profiles (sub, name) values (" + lit(body.sub) + ", " + lit(body.name || body.sub) + ") on conflict (sub) do nothing"
          );
          await appendAudit(owner, {actor: "owner", action: "membership-updated", detail: {school: body.schoolId, sub: body.sub, role: body.role}, school: body.schoolId});
          return sendJson(res, 200, {ok: true});
        }
        return sendJson(res, 404, {error: "not-found"});
      }

      // --- authenticated surface ----------------------------------------
      const caller = await resolveCaller(req, res);
      if (!caller) return;
      // Abuse protection: fixed-window limit per authenticated subject on
      // every state-changing or read route (the health probe is exempt).
      if (!allowRequest("subject:" + caller.claims.sub)) {
        return sendJson(res, 429, {error: "rate-limited", retryAfterSeconds: 10}, {"Retry-After": "10"}, req);
      }
      const requestedSchool = url.searchParams.get("school");
      const membership = caller.memberships.find((m) => m.school_id === requestedSchool) || caller.memberships[0];
      const school = membership.school_id;
      const role = membership.role;
      const sub = caller.claims.sub;

      if (req.method === "POST" && url.pathname === "/sync/push") {
        const body = await parseBody(req, res);
        if (body === null) return;
        const records = Array.isArray(body.records) ? body.records : [];
        const results = [];
        await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          for (const record of records) {
            if (!record || !record.key || !record.family) {
              results.push({key: record && record.key, status: "rejected", reason: "malformed-record"});
              continue;
            }
            if (record.family === "assignment" && !educators(role)) {
              results.push({key: record.key, status: "rejected", reason: "assignment-write-requires-educator"});
              continue;
            }
            // Educator assignment records are stored under the learner's
            // subject — but only for learners of the educator's own school;
            // anything else is refused so no orphaned cross-tenant records
            // can be created.
            const ownerSub = record.family === "assignment" && educators(role) && typeof record.sub === "string" && record.sub.length > 0
              ? record.sub.slice(0, 128) : sub;
            if (record.family === "assignment" && educators(role) && ownerSub !== sub) {
              const learner = (await tx.query(
                "select 1 from musicher.memberships where school_id = " + lit(school) + "::uuid and sub = " + lit(ownerSub) + " and role = 'student'"
              )).rows;
              if (learner.length === 0) {
                results.push({key: record.key, status: "rejected", reason: "learner-not-in-this-school"});
                continue;
              }
            }
            const current = (await tx.query(
              "select seq, rev::text, data::text, deleted from musicher.sync_records " +
              "where school_id = " + lit(school) + "::uuid and sub = " + lit(ownerSub) + " and key = " + lit(record.key)
            )).rows;
            if (current.length === 0) {
              const inserted = (await tx.query(
                "insert into musicher.sync_records (school_id, sub, key, family, rev, data, deleted) values (" +
                lit(school) + "::uuid, " + lit(ownerSub) + ", " + lit(record.key) + ", " + lit(record.family) + ", " +
                jsonLit(record.rev) + ", " + jsonLit(record.data === undefined ? null : record.data) + ", " + lit(!!record.deleted) + ") returning seq"
              )).rows;
              results.push({key: record.key, status: "applied", seq: Number(inserted[0][0])});
              continue;
            }
            const currentRow = {
              seq: Number(current[0][0]),
              rev: JSON.parse(current[0][1]),
              data: current[0][2] === null ? null : JSON.parse(current[0][2]),
              deleted: isTrue(current[0][3])
            };
            if (record.baseSeq !== currentRow.seq) {
              results.push({key: record.key, status: "conflict", current: {key: record.key, family: record.family, rev: currentRow.rev, data: currentRow.data, deleted: currentRow.deleted, seq: currentRow.seq}});
              continue;
            }
            const identical =
              canonical(record.rev) === canonical(currentRow.rev) &&
              canonical(record.data === undefined ? null : record.data) === canonical(currentRow.data) &&
              !!record.deleted === currentRow.deleted;
            if (identical) {
              results.push({key: record.key, status: "unchanged", seq: currentRow.seq});
              continue;
            }
            const updated = (await tx.query(
              "update musicher.sync_records set rev = " + jsonLit(record.rev) + ", data = " + jsonLit(record.data === undefined ? null : record.data) +
              ", deleted = " + lit(!!record.deleted) + ", updated_at = now(), seq = nextval('musicher.sync_record_seq') " +
              "where school_id = " + lit(school) + "::uuid and sub = " + lit(ownerSub) + " and key = " + lit(record.key) +
              " and seq = " + lit(currentRow.seq) + " returning seq"
            )).rows;
            if (updated.length === 0) {
              results.push({key: record.key, status: "conflict", current: {key: record.key, family: record.family, rev: currentRow.rev, data: currentRow.data, deleted: currentRow.deleted, seq: currentRow.seq}});
              continue;
            }
            results.push({key: record.key, status: "applied", seq: Number(updated[0][0])});
          }
        });
        return sendJson(res, 200, {results});
      }

      if (req.method === "GET" && url.pathname === "/sync/pull") {
        const since = Number(url.searchParams.get("since")) || 0;
        const records = await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select key, family, rev::text, data::text, deleted, seq from musicher.sync_records " +
            "where school_id = " + lit(school) + "::uuid and sub = " + lit(sub) + " and seq > " + lit(since) + " order by seq"
          )).rows.map((row) => ({key: row[0], family: row[1], rev: JSON.parse(row[2]), data: row[3] === null ? null : JSON.parse(row[3]), deleted: isTrue(row[4]), seq: Number(row[5])}));
        });
        const cursor = records.reduce((max, record) => Math.max(max, record.seq), since);
        return sendJson(res, 200, {cursor, records});
      }

      if (req.method === "GET" && url.pathname === "/learners") {
        if (!educators(role)) return sendJson(res, 403, {error: "forbidden"});
        const data = (await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          const members = (await tx.query(
            "select m.sub, coalesce(nullif(p.name, ''), m.sub) from musicher.memberships m left join musicher.profiles p on p.sub = m.sub " +
            "where m.school_id = " + lit(school) + "::uuid and m.role = 'student'"
          )).rows;
          const records = (await tx.query(
            "select sub, key, family, data::text, deleted from musicher.sync_records where school_id = " + lit(school) + "::uuid and deleted = false"
          )).rows;
          return {members, records};
        }));
        const learners = data.members.map((member) => {
          const completed = new Set();
          const reviewData = [];
          let lastAssessmentPct = null;
          for (const row of data.records) {
            if (row[0] !== member[0]) continue;
            const payload = row[3] === null ? {} : JSON.parse(row[3]);
            if (row[2] === "completed") completed.add(row[1]);
            else if (row[2] === "review") {
              reviewData.push({
                courseKey: String(row[1]).replace(/^review:/, ""),
                lastAssessmentPct: Number.isFinite(payload.lastAssessmentPct) ? payload.lastAssessmentPct : null,
                lastAssessmentDay: typeof payload.lastAssessmentDay === "string" ? payload.lastAssessmentDay : null,
                lastAssessment: payload.lastAssessment && typeof payload.lastAssessment === "object" ? payload.lastAssessment : null,
                intervalIdx: payload.intervalIdx || 0,
                lastReviewed: payload.lastReviewed || null
              });
              if (Number.isFinite(payload.lastAssessmentPct)) lastAssessmentPct = Math.max(lastAssessmentPct || 0, payload.lastAssessmentPct);
            }
          }
          return {sub: member[0], name: member[1], completedKeys: [...completed], reviews: reviewData.length, lastAssessmentPct, reviewData};
        });
        return sendJson(res, 200, {learners});
      }

      if (req.method === "GET" && url.pathname === "/assignments") {
        if (!educators(role)) return sendJson(res, 403, {error: "forbidden"});
        const learnerSub = url.searchParams.get("learner");
        const rows = await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select sub, key, data::text, rev::text, seq from musicher.sync_records where school_id = " + lit(school) + "::uuid and family = 'assignment' and deleted = false" +
            (learnerSub ? " and sub = " + lit(learnerSub) : " and data->>'assignedBy' = " + lit(sub))
          )).rows.map((row) => ({learner: row[0], key: row[1], ...(row[2] === null ? {} : JSON.parse(row[2])), rev: JSON.parse(row[3]), seq: Number(row[4])}));
        });
        return sendJson(res, 200, {assignments: rows});
      }

      if (req.method === "POST" && url.pathname === "/assignments") {
        if (!educators(role)) return sendJson(res, 403, {error: "forbidden"});
        const body = await parseBody(req, res);
        if (body === null) return;
        if (!body.learner || !Number.isInteger(body.lessonId) || body.lessonId < 1) return sendJson(res, 400, {error: "invalid-request"});
        const target = (await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select 1 from musicher.memberships where school_id = " + lit(school) + "::uuid and sub = " + lit(body.learner) + " and role = 'student'"
          )).rows;
        }));
        if (target.length === 0) return sendJson(res, 403, {error: "forbidden", reason: "not-a-student-of-this-school"});
        const key = "assignment:" + body.lessonId + ":" + randomBytes(6).toString("base64url");
        const rev = {updatedAt: Date.now(), deviceId: "educator:" + sub};
        await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          await tx.query(
            "insert into musicher.sync_records (school_id, sub, key, family, rev, data, deleted) values (" +
            lit(school) + "::uuid, " + lit(body.learner) + ", " + lit(key) + ", 'assignment', " + jsonLit(rev) + ", " +
            jsonLit({lessonId: body.lessonId, title: String(body.title || "").slice(0, 200), dueAt: body.dueAt || null, assignedBy: sub, assignedAt: rev.updatedAt}) + ", false)"
          );
        });
        await appendAudit(owner, {actor: sub, action: "assignment-created", detail: {school, learner: body.learner, lessonId: body.lessonId}, school});
        return sendJson(res, 200, {ok: true, key});
      }

      if (req.method === "POST" && url.pathname === "/invites") {
        if (!educators(role)) return sendJson(res, 403, {error: "forbidden"});
        const body = await parseBody(req, res);
        if (body === null) return;
        if (!["student", "teacher", "studio-admin"].includes(body.role)) return sendJson(res, 400, {error: "invalid-request"});
        if (body.role === "studio-admin" && role !== "studio-admin") return sendJson(res, 403, {error: "forbidden", reason: "admin-invite-requires-admin"});
        const code = "musicher-" + randomBytes(18).toString("base64url");
        const digest = sha256Hex(code);
        await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          await tx.query(
            "insert into musicher.invites (school_id, code_digest, role, created_by) values (" +
            lit(school) + "::uuid, " + lit(digest) + ", " + lit(body.role) + ", " + lit(sub) + ")"
          );
        });
        await appendAudit(owner, {actor: sub, action: "invitation-created", detail: {school, role, digestPrefix: digest.slice(0, 12)}, school});
        return sendJson(res, 200, {code, role});
      }

      if (req.method === "POST" && url.pathname === "/invites/redeem") {
        const body = await parseBody(req, res);
        if (body === null) return;
        let schoolId;
        try {
          schoolId = (await app.query(
            "select musicher.redeem_invite(" + lit(String(body.code || "")) + ", " + lit(sub) + ", " + lit(caller.claims.name || sub) + ")"
          )).rows[0][0];
        } catch (err) {
          const reason = String(err && err.message);
          const kind = reason.includes("invite-already-used") ? "invite-already-used" : reason.includes("invite-not-found") ? "invite-not-found" : "invalid-invite";
          return sendJson(res, 403, {error: "forbidden", reason: kind});
        }
        await appendAudit(owner, {actor: sub, action: "invitation-redeemed", detail: {school: schoolId}, school: schoolId});
        return sendJson(res, 200, {ok: true, schoolId});
      }

      if (req.method === "GET" && url.pathname === "/schools") {
        return sendJson(res, 200, {memberships: caller.memberships});
      }

      if (req.method === "POST" && url.pathname === "/account/export") {
        const records = await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select key, family, rev::text, data::text, deleted, seq from musicher.sync_records where school_id = " + lit(school) + "::uuid and sub = " + lit(sub) + " order by key"
          )).rows.map((row) => ({key: row[0], family: row[1], rev: JSON.parse(row[2]), data: row[3] === null ? null : JSON.parse(row[3]), deleted: isTrue(row[4]), seq: Number(row[5])}));
        });
        const manifest = {
          kind: "musicher-account-export", sub, school, exportedAt: new Date().toISOString(), records,
          digest: sha256Hex(canonical(records))
        };
        await appendAudit(owner, {actor: sub, action: "account-exported", detail: {school, records: records.length}, school});
        return sendJson(res, 200, manifest);
      }

      if (req.method === "POST" && url.pathname === "/account/delete") {
        // The last-active-admin invariant is checked server-side on the
        // owner connection (an administrative, audited determination).
        const others = (await owner.query(
          "select count(*) from musicher.memberships where school_id = " + lit(school) + "::uuid and role = 'studio-admin' and sub <> " + lit(sub)
        )).rows;
        if (role === "studio-admin" && Number(others[0][0]) === 0) {
          return sendJson(res, 403, {error: "forbidden", reason: "last-active-admin"});
        }
        await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          // Tombstones first so the learner's other devices pull the removal.
          const keys = (await tx.query(
            "select key, family from musicher.sync_records where school_id = " + lit(school) + "::uuid and sub = " + lit(sub) + " and deleted = false"
          )).rows;
          for (const row of keys) {
            await tx.query(
              "update musicher.sync_records set deleted = true, data = " + jsonLit(null) + ", updated_at = now() " +
              "where school_id = " + lit(school) + "::uuid and sub = " + lit(sub) + " and key = " + lit(row[0])
            );
          }
          await tx.query("delete from musicher.memberships where school_id = " + lit(school) + "::uuid and sub = " + lit(sub));
          await tx.query("delete from musicher.profiles where sub = " + lit(sub));
        });
        await appendAudit(owner, {actor: sub, action: "account-deleted", detail: {school}, school});
        return sendJson(res, 200, {ok: true});
      }

      if (req.method === "POST" && url.pathname === "/backup") {
        if (role !== "studio-admin") return sendJson(res, 403, {error: "forbidden"});
        const records = await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select sub, key, family, rev::text, data::text, deleted, seq from musicher.sync_records where school_id = " + lit(school) + "::uuid order by sub, key"
          )).rows.map((row) => ({sub: row[0], key: row[1], family: row[2], rev: JSON.parse(row[3]), data: row[4] === null ? null : JSON.parse(row[4]), deleted: isTrue(row[5]), seq: Number(row[6])}));
        });
        const manifest = {
          kind: "musicher-school-backup", school, createdAt: new Date().toISOString(), records,
          digest: sha256Hex(canonical(records))
        };
        await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          await tx.query("insert into musicher.backups (school_id, manifest, created_by) values (" + lit(school) + "::uuid, " + jsonLit(manifest) + ", " + lit(sub) + ")");
        });
        await appendAudit(owner, {actor: sub, action: "backup-created", detail: {school, records: records.length}, school});
        return sendJson(res, 200, manifest);
      }

      if (req.method === "POST" && url.pathname === "/restore") {
        if (role !== "studio-admin") return sendJson(res, 403, {error: "forbidden"});
        const body = await parseBody(req, res);
        if (body === null) return;
        const manifest = body.manifest;
        if (!manifest || manifest.kind !== "musicher-school-backup" || !Array.isArray(manifest.records)) {
          return sendJson(res, 400, {error: "invalid-manifest"});
        }
        if (sha256Hex(canonical(manifest.records)) !== manifest.digest) {
          await appendAudit(owner, {actor: sub, action: "restore-refused", detail: {school, reason: "digest-mismatch"}, school});
          return sendJson(res, 400, {error: "manifest-digest-mismatch"});
        }
        // Staged restore: the school dataset is replaced inside one
        // transaction; a failure rolls the whole stage back. Executed on the
        // owner connection (an administrator-approved, audited operation
        // spanning learner records the RLS self-policies do not grant).
        await transaction(owner, async (tx) => {
          await tx.query("delete from musicher.sync_records where school_id = " + lit(school) + "::uuid");
          for (const record of manifest.records) {
            await tx.query(
              "insert into musicher.sync_records (school_id, sub, key, family, rev, data, deleted, seq) values (" +
              lit(school) + "::uuid, " + lit(record.sub) + ", " + lit(record.key) + ", " + lit(record.family) + ", " +
              jsonLit(record.rev) + ", " + jsonLit(record.data) + ", " + lit(!!record.deleted) + ", " + lit(record.seq) + ")"
            );
          }
        });
        await appendAudit(owner, {actor: sub, action: "school-restored", detail: {school, records: manifest.records.length}, school});
        return sendJson(res, 200, {ok: true, records: manifest.records.length});
      }

      if (req.method === "GET" && url.pathname === "/audit") {
        if (!educators(role)) return sendJson(res, 403, {error: "forbidden"});
        const rows = (await transaction(app, async (tx) => {
          await tx.query(gucs(school, sub, role));
          return (await tx.query(
            "select id, school_id::text, actor, action, detail::text, prev_hash, hash from musicher.audit_log where school_id = " + lit(school) + "::uuid order by id"
          )).rows;
        })).rows;
        let prev = AUDIT_CHAIN_SEED;
        const entries = [];
        let chainOk = true;
        for (const row of rows) {
          const expected = auditHash(prev, {actor: row[2], action: row[3], detail: JSON.parse(row[4] || "{}"), school: row[1]});
          prev = row[6];
          const ok = row[5] === expected && row[6] === expected;
          if (!ok) chainOk = false;
          entries.push({id: row[0], actor: row[2], action: row[3], chainOk: ok});
        }
        return sendJson(res, 200, {chainOk, entries});
      }

      return sendJson(res, 404, {error: "not-found"});
    } catch (err) {
      return sendJson(res, 500, {error: "backend-error", reason: String(err && err.message)});
    }
  };

  const server = http.createServer(serve);
  await new Promise((resolve) => server.listen(config.port, "127.0.0.1", resolve));
  return {
    server, port: server.address().port,
    endpoint: "http://127.0.0.1:" + server.address().port,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await app.end();
      await owner.end();
    }
  };
}
