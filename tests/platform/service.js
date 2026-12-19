// Platform ledger service for the isolated test infrastructure (zero
// dependencies, node:http). Test-only: never shipped (see the dist gate in
// tests/dist.test.mjs). Aligned with SFP contract semantics without
// importing SFP source (internal-staging, publicTransferAuthorized: false):
//   - authorization is deny-by-default and resolved SERVER-SIDE from
//     durable membership records; role/org claims in tokens are identity
//     hints only and are never trusted for authorization;
//   - writes are revision compare-and-set: a push carries the revision the
//     client is based on; a stale base revision is answered with a
//     conflict carrying the current record, never applied;
//   - every accepted write is stamped with a monotonic revision number;
//   - records are isolated per tenant and per user;
//   - state lives in the durable staged-transaction store (store.js).
// Production would need the same semantics over a real database, rate
// limiting, CORS allow-listing and an audit chain.
import {verify} from "node:crypto";
import {createPublicKey} from "node:crypto";
import {randomBytes} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createStore} from "./store.js";

const tsOf = (rev) => {
  if (!rev) return 0;
  const value = rev.updatedAt;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

function verifyJwt(token, jwks, {issuer, audience}) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("malformed-token");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw new Error("unknown-signing-key");
  const ok = verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), createPublicKey({key: jwk, format: "jwk"}), Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("bad-signature");
  if (payload.iss !== issuer) throw new Error("bad-issuer");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) throw new Error("bad-audience");
  if (!payload.sub) throw new Error("missing-subject");
  if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now() - 60000) throw new Error("expired-token");
  return payload;
}

const EDUCATOR_ROLES = ["teacher", "studio-admin"];
const sameRecord = (a, b) =>
  JSON.stringify([a.rev, a.data === undefined ? null : a.data, !!a.deleted]) ===
  JSON.stringify([b.rev, b.data === undefined ? null : b.data, !!b.deleted]);

export async function startPlatformService({issuer, audience, port = 0, dataFile, adminToken, log = () => {}} = {}) {
  const file = dataFile || join(tmpdir(), `musicher-ledger-${randomBytes(8).toString("hex")}.json`);
  const store = createStore({file, log});
  let jwks = null;

  const membershipOf = (data, sub) => data.memberships.find((m) => m.sub === sub) || null;
  const isEducatorMembership = (membership) => membership && EDUCATOR_ROLES.includes(membership.role);
  const learnerMemberships = (data, tenant) => data.memberships.filter((m) => m.tenant === tenant && m.role === "student");
  const learnerTenantOf = (data, sub) => {
    const membership = membershipOf(data, sub);
    return membership ? membership.tenant : null;
  };

  // Compare-and-set: accept only when the client's base revision matches
  // the current revision (absent base + absent record = create; absent
  // record + present base = recreate after loss). Returns
  // {status, record?} — record carries the monotonic revision number.
  function applyPushRecord(data, sub, tenant, input) {
    const id = `${tenant}|${sub}|${input.key}`;
    const current = data.records[id];
    if (current) {
      if (input.baseSeq !== current.seq) {
        return {status: "conflict", current: {...current.record, seq: current.seq}};
      }
      if (sameRecord(input, current.record)) {
        return {status: "unchanged", seq: current.seq};
      }
    } else if (input.baseSeq !== undefined && input.baseSeq !== null) {
      // The client believes a record exists that the store lost: treat the
      // push as a recreate with a fresh revision (never silently applied as
      // an update of something the server still holds — that path is the
      // conflict above).
    }
    const seq = data.seq + 1;
    data.seq = seq;
    data.records[id] = {
      seq,
      record: {
        key: input.key, family: input.family,
        rev: input.rev, data: input.data === undefined ? null : input.data,
        deleted: !!input.deleted
      },
      tenant, sub
    };
    return {status: "applied", seq};
  }

  const serve = async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const sendJson = (status, body) => {
      res.writeHead(status, {"Content-Type": "application/json", "Access-Control-Allow-Origin": "*"});
      res.end(JSON.stringify(body));
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token"
      });
      return res.end();
    }

    // Owner-gated provisioning of memberships and profiles (test
    // infrastructure stand-in for owner-run tenant administration).
    if (req.method === "POST" && url.pathname === "/platform-test/__memberships") {
      if (!adminToken || req.headers["x-admin-token"] !== adminToken) return sendJson(403, {error: "forbidden"});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      store.mutate((data) => {
        for (const membership of input.memberships || []) {
          const existing = data.memberships.find((m) => m.tenant === membership.tenant && m.sub === membership.sub);
          if (existing) existing.role = membership.role;
          else data.memberships.push({tenant: membership.tenant, sub: membership.sub, role: membership.role});
        }
        for (const profile of input.profiles || []) {
          data.profiles[profile.sub] = {sub: profile.sub, name: profile.name || profile.sub};
        }
      });
      return sendJson(200, {ok: true});
    }

    let claims;
    try {
      claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), await loadJwks(), {issuer, audience});
    } catch (err) {
      log("auth-reject", err && err.message);
      return sendJson(401, {error: "unauthorized", reason: err && err.message});
    }

    // Server-side membership verification: role and tenant come from the
    // durable registry, never from token claims. Without a membership,
    // every request is denied.
    const membership = store.read().memberships.find((m) => m.sub === claims.sub) || null;
    if (!membership) return sendJson(403, {error: "forbidden", reason: "no-membership"});
    const educator = isEducatorMembership(membership);

    // Identity profile snapshot (display name only).
    store.mutate((data) => {
      data.profiles[claims.sub] = {sub: claims.sub, name: claims.name || claims.sub};
    });

    const body = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    };

    try {
      if (req.method === "POST" && url.pathname === "/sync/push") {
        const {records = []} = await body();
        const results = [];
        for (const record of records) {
          if (!record || !record.key || !record.family) {
            results.push({key: record && record.key, status: "rejected", reason: "malformed-record"});
            continue;
          }
          if (record.family === "assignment" && !educator) {
            results.push({key: record.key, status: "rejected", reason: "assignment-write-requires-educator"});
            continue;
          }
          const applied = store.mutate((data) => applyPushRecord(data, claims.sub, membership.tenant, record));
          const result = {key: record.key, status: applied.status};
          if (applied.seq !== undefined) result.seq = applied.seq;
          if (applied.current) result.current = applied.current;
          results.push(result);
        }
        return sendJson(200, {results});
      }

      if (req.method === "GET" && url.pathname === "/sync/pull") {
        const since = Number(url.searchParams.get("since")) || 0;
        const data = store.read();
        const records = [];
        let cursor = since;
        for (const [id, stored] of Object.entries(data.records)) {
          void id;
          if (stored.tenant !== membership.tenant || stored.sub !== claims.sub) continue;
          if (stored.seq <= since) continue;
          records.push({...stored.record, seq: stored.seq});
          cursor = Math.max(cursor, stored.seq);
        }
        return sendJson(200, {cursor, records});
      }

      if (req.method === "GET" && url.pathname === "/learners") {
        if (!educator) return sendJson(403, {error: "forbidden"});
        const data = store.read();
        const learners = [];
        for (const learner of learnerMemberships(data, membership.tenant)) {
          const completed = new Set();
          const reviewData = [];
          let lastAssessmentPct = null;
          for (const stored of Object.values(data.records)) {
            if (stored.tenant !== membership.tenant || stored.sub !== learner.sub || stored.record.deleted) continue;
            const record = stored.record;
            if (record.family === "completed") completed.add(record.key);
            else if (record.family === "review") {
              const reviewRecord = record.data || {};
              reviewData.push({
                courseKey: String(record.key).replace(/^review:/, ""),
                lastAssessmentPct: Number.isFinite(reviewRecord.lastAssessmentPct) ? reviewRecord.lastAssessmentPct : null,
                lastAssessmentDay: typeof reviewRecord.lastAssessmentDay === "string" ? reviewRecord.lastAssessmentDay : null,
                lastAssessment: reviewRecord.lastAssessment && typeof reviewRecord.lastAssessment === "object" ? reviewRecord.lastAssessment : null,
                intervalIdx: reviewRecord.intervalIdx || 0,
                lastReviewed: reviewRecord.lastReviewed || null
              });
              if (Number.isFinite(reviewRecord.lastAssessmentPct)) {
                lastAssessmentPct = Math.max(lastAssessmentPct || 0, reviewRecord.lastAssessmentPct);
              }
            }
          }
          learners.push({
            sub: learner.sub, name: (data.profiles[learner.sub] || {}).name || learner.sub,
            completedKeys: [...completed], reviews: reviewData.length, lastAssessmentPct, reviewData
          });
        }
        return sendJson(200, {learners});
      }

      if (req.method === "GET" && url.pathname === "/assignments") {
        if (!educator) return sendJson(403, {error: "forbidden"});
        const data = store.read();
        const learnerSub = url.searchParams.get("learner");
        const assignments = [];
        for (const stored of Object.values(data.records)) {
          if (stored.record.family !== "assignment" || stored.record.deleted) continue;
          if (stored.tenant !== membership.tenant) continue;
          const assignedBy = (stored.record.data || {}).assignedBy;
          if (learnerSub) {
            if (stored.sub !== learnerSub) continue;
          } else if (assignedBy !== claims.sub) {
            continue;
          }
          assignments.push({learner: stored.sub, ...stored.record.data, key: stored.record.key, rev: stored.record.rev, seq: stored.seq});
        }
        return sendJson(200, {assignments});
      }

      if (req.method === "POST" && url.pathname === "/assignments") {
        if (!educator) return sendJson(403, {error: "forbidden"});
        const input = await body();
        const learnerTenant = learnerTenantOf(store.read(), input.learner);
        if (!learnerTenant) return sendJson(404, {error: "unknown-learner"});
        if (learnerTenant !== membership.tenant) return sendJson(403, {error: "forbidden", reason: "cross-tenant-learner"});
        const key = `assignment:${input.lessonId}:${randomBytes(6).toString("base64url")}`;
        const rev = {updatedAt: Date.now(), deviceId: `educator:${claims.sub}`};
        store.mutate((data) => {
          const seq = data.seq + 1;
          data.seq = seq;
          data.records[`${learnerTenant}|${input.learner}|${key}`] = {
            seq,
            record: {
              key, family: "assignment", rev,
              data: {lessonId: input.lessonId, title: input.title || "", dueAt: input.dueAt || null, assignedBy: claims.sub, assignedAt: rev.updatedAt},
              deleted: false
            },
            tenant: learnerTenant, sub: input.learner
          };
        });
        return sendJson(200, {ok: true, key});
      }

      return sendJson(404, {error: "not-found"});
    } catch (err) {
      log("service-error", err && err.message);
      return sendJson(500, {error: String(err && err.message)});
    }
  };

  async function loadJwks() {
    if (jwks) return jwks;
    const base = String(issuer || "").replace(/\/+$/, "");
    const metadata = await (await fetch(base + "/.well-known/openid-configuration")).json();
    jwks = await (await fetch(metadata.jwks_uri)).json();
    return jwks;
  }

  const http = await import("node:http");
  const server = http.createServer(serve);
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    server, port: server.address().port,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    dataFile: file,
    store,
    tsOf, // exposed for tests that need the same revision ordering
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      store.close();
    }
  };
}
