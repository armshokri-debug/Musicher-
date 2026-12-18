// Isolated-test-infrastructure sync/ledger service (zero dependencies,
// node:http). Verifies RS256 Bearer tokens against the configured
// issuer's JWKS, enforces deny-by-default authorization and stores a
// per-record ledger keyed `${sub}#${key}` so records of different tenants
// and users never mix. Production would use a durable multi-tenant store;
// this in-memory service exists so the product's sync client, tenant
// isolation and conflict recovery can be validated before any deployment.
import {createVerify, createPublicKey, randomBytes} from "node:crypto";

const tsOf = (rev) => {
  if (!rev) return 0;
  const value = rev.updatedAt;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
const isNewer = (a, b) => {
  const ta = tsOf(a && a.rev);
  const tb = tsOf(b && b.rev);
  if (ta !== tb) return ta > tb;
  return ((a && a.rev && a.rev.deviceId) || "") > ((b && b.rev && b.rev.deviceId) || "");
};

const verifyJwt = (token, jwks, {issuer, audience}) => {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("malformed-token");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk || header.alg !== "RS256") throw new Error("unknown-signing-key");
  const ok = createVerify("RSA-SHA256")
    .update(Buffer.from(parts[0] + "." + parts[1]))
    .verify(createPublicKey({key: jwk, format: "jwk"}), Buffer.from(parts[2], "base64url"));
  if (!ok) throw new Error("bad-signature");
  if (payload.iss !== issuer) throw new Error("bad-issuer");
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) throw new Error("bad-audience");
  if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now() - 60000) throw new Error("expired-token");
  return payload;
};

const EDUCATOR_ROLES = ["teacher", "studio-admin"];
const isEducator = (claims) => (claims.roles || []).some((role) => EDUCATOR_ROLES.includes(role));
const sameOrg = (a, b) => a && b && a.org && a.org === b.org;

export async function startPlatformService({issuer, audience, port = 0, log = () => {}} = {}) {
  const ledger = new Map(); // `${sub}#${key}` -> {key, family, rev, data, deleted, sub, org, seq}
  const profiles = new Map(); // sub -> {sub, name, org, roles}
  let seq = 0;
  let jwks = null;

  async function loadJwks() {
    if (jwks) return jwks;
    const base = String(issuer || "").replace(/\/+$/, "");
    const metadata = await (await fetch(base + "/.well-known/openid-configuration")).json();
    jwks = await (await fetch(metadata.jwks_uri)).json();
    return jwks;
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
        "Access-Control-Allow-Headers": "Content-Type, Authorization"
      });
      return res.end();
    }
    let claims;
    try {
      claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""), await loadJwks(), {issuer, audience});
    } catch (err) {
      log("auth-reject", err && err.message);
      return sendJson(401, {error: "unauthorized", reason: err && err.message});
    }
    const profile = {sub: claims.sub, name: claims.name || claims.sub, org: claims.org || null, roles: claims.roles || []};
    profiles.set(claims.sub, profile);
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
          if (record.family === "assignment" && !isEducator(claims)) {
            results.push({key: record.key, status: "rejected", reason: "assignment-write-requires-educator"});
            continue;
          }
          const id = `${claims.sub}#${record.key}`;
          const current = ledger.get(id);
          if (current && !isNewer(record, current)) {
            if (!isNewer(current, record)) {
              results.push({key: record.key, status: "unchanged"});
            } else {
              results.push({key: record.key, status: "conflict", current: {
                key: current.key, family: current.family, rev: current.rev, data: current.data, deleted: current.deleted
              }});
            }
            continue;
          }
          seq += 1;
          const stored = {
            key: record.key, family: record.family, rev: record.rev, data: record.data || null,
            deleted: !!record.deleted, sub: claims.sub, org: claims.org || null, seq
          };
          ledger.set(id, stored);
          results.push({key: record.key, status: "applied"});
        }
        return sendJson(200, {results});
      }

      if (req.method === "GET" && url.pathname === "/sync/pull") {
        const since = Number(url.searchParams.get("since")) || 0;
        const records = [];
        let cursor = since;
        for (const stored of ledger.values()) {
          if (stored.sub !== claims.sub) continue; // tenant + user isolation
          if (stored.seq <= since) continue;
          records.push({key: stored.key, family: stored.family, rev: stored.rev, data: stored.data, deleted: stored.deleted});
          cursor = Math.max(cursor, stored.seq);
        }
        return sendJson(200, {cursor, records});
      }

      if (req.method === "GET" && url.pathname === "/learners") {
        if (!isEducator(claims)) return sendJson(403, {error: "forbidden"});
        const learners = [];
        for (const profile2 of profiles.values()) {
          if (profile2.sub === claims.sub || !sameOrg(profile2, profile)) continue;
          const completed = new Set();
          const reviewData = [];
          let lastAssessmentPct = null;
          for (const stored of ledger.values()) {
            if (stored.sub !== profile2.sub || stored.deleted) continue;
            if (stored.family === "completed") completed.add(stored.key);
            else if (stored.family === "review") {
              reviewData.push({
                courseKey: String(stored.key).replace(/^review:/, ""),
                lastAssessmentPct: stored.data && Number.isFinite(stored.data.lastAssessmentPct) ? stored.data.lastAssessmentPct : null,
                intervalIdx: stored.data ? stored.data.intervalIdx || 0 : 0,
                lastReviewed: stored.data ? stored.data.lastReviewed || null : null
              });
              if (stored.data && Number.isFinite(stored.data.lastAssessmentPct)) {
                lastAssessmentPct = Math.max(lastAssessmentPct || 0, stored.data.lastAssessmentPct);
              }
            }
          }
          learners.push({
            sub: profile2.sub, name: profile2.name,
            completedKeys: [...completed], reviews: reviewData.length, lastAssessmentPct, reviewData
          });
        }
        return sendJson(200, {learners});
      }

      if (req.method === "GET" && url.pathname === "/assignments") {
        if (!isEducator(claims)) return sendJson(403, {error: "forbidden"});
        const learnerSub = url.searchParams.get("learner");
        const assignments = [];
        for (const stored of ledger.values()) {
          if (stored.family !== "assignment" || stored.deleted) continue;
          const learnerProfile = profiles.get(stored.sub);
          if (!sameOrg(learnerProfile || {}, profile)) continue;
          if (learnerSub && stored.sub !== learnerSub) continue;
          if (!learnerSub && stored.data && stored.data.assignedBy !== claims.sub) continue;
          assignments.push({learner: stored.sub, ...stored.data, key: stored.key, rev: stored.rev});
        }
        return sendJson(200, {assignments});
      }

      if (req.method === "POST" && url.pathname === "/assignments") {
        if (!isEducator(claims)) return sendJson(403, {error: "forbidden"});
        const input = await body();
        const learnerProfile = profiles.get(input.learner);
        if (!learnerProfile) return sendJson(404, {error: "unknown-learner"});
        if (!sameOrg(learnerProfile, profile)) return sendJson(403, {error: "forbidden", reason: "cross-tenant-learner"});
        const key = `assignment:${input.lessonId}:${randomBytes(6).toString("base64url")}`;
        const rev = {updatedAt: Date.now(), deviceId: `educator:${claims.sub}`};
        seq += 1;
        ledger.set(`${input.learner}#${key}`, {
          key, family: "assignment", rev,
          data: {lessonId: input.lessonId, title: input.title || "", dueAt: input.dueAt || null, assignedBy: claims.sub, assignedAt: rev.updatedAt},
          deleted: false, sub: input.learner, org: claims.org, seq
        });
        return sendJson(200, {ok: true, key});
      }

      return sendJson(404, {error: "not-found"});
    } catch (err) {
      log("service-error", err && err.message);
      return sendJson(500, {error: String(err && err.message)});
    }
  };

  const server = await import("node:http").then((http) => http.createServer(serve));
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {server, port: server.address().port, endpoint: `http://127.0.0.1:${server.address().port}`};
}
