// TEST-ONLY OpenID Connect issuer stub for the isolated test
// infrastructure. Never used at runtime: main.js only activates against an
// owner-configured external identity provider via discovery. This stub
// exists so the product's OIDC client, sync client and ledger service can
// be validated end to end without any real identity provider, real users
// or credentials. It keeps its signing key in memory only.
import {generateKeyPairSync, createHash, sign as cryptoSign, randomBytes} from "node:crypto";

const b64url = (buffer) => Buffer.from(buffer).toString("base64url");
const jwtEncode = (header, payload, key) => {
  const signingInput = b64url(JSON.stringify(header)) + "." + b64url(JSON.stringify(payload));
  const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput), key);
  return signingInput + "." + signature.toString("base64url");
};

export async function startTestIssuer({port = 0, log = () => {}} = {}) {
  const {publicKey, privateKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
  const initialJwk = {...publicKey.export({format: "jwk"}), kid: "test-key-1", use: "sig", alg: "RS256"};
  // The signing key is mutable so the JWKS-rotation behaviour of consumers
  // can be exercised: __rotate-keys swaps in a fresh key and the JWKS
  // endpoint then serves ONLY the new key (no overlap, like a hard
  // rotation).
  let signing = {privateKey, jwk: initialJwk};
  let claims = {sub: "learner-1", roles: ["student"], org: "studio-1", name: "Learner One"};
  const authorizations = new Map(); // state -> {challenge, nonce, claims, clientId, redirectUri}
  const codes = new Map(); // code -> authorization

  const issuer = (port2) => `http://127.0.0.1:${port2}/platform-test/oidc`;

  const serve = async (req, res) => {
    const url = new URL(req.url, issuer(req.socket.localPort));
    const path = url.pathname;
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
    try {
      if (path === "/platform-test/__config" && req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        claims = {sub: body.sub, roles: body.roles || ["student"], org: body.org || "studio-1", name: body.name || body.sub};
        return sendJson(200, {ok: true, claims});
      }
      if (path === "/platform-test/__config" && req.method === "GET") return sendJson(200, {claims});

      if (path === "/platform-test/__rotate-keys" && req.method === "POST") {
        const fresh = generateKeyPairSync("rsa", {modulusLength: 2048});
        const kid = "test-key-" + randomBytes(4).toString("hex");
        signing = {privateKey: fresh.privateKey, jwk: {...fresh.publicKey.export({format: "jwk"}), kid, use: "sig", alg: "RS256"}};
        return sendJson(200, {ok: true, kid: signing.jwk.kid});
      }

      if (path === "/platform-test/oidc/.well-known/openid-configuration") {
        const base = issuer(req.socket.localPort);
        return sendJson(200, {
          issuer: base,
          authorization_endpoint: base + "/authorize",
          token_endpoint: base + "/token",
          jwks_uri: base + "/jwks",
          end_session_endpoint: base + "/logout",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          id_token_signing_alg_values_supported: ["RS256"],
          scopes_supported: ["openid", "profile"]
        });
      }

      if (path === "/platform-test/oidc/authorize") {
        const params = url.searchParams;
        const state = params.get("state");
        const authorization = {
          challenge: params.get("code_challenge"),
          nonce: params.get("nonce"),
          claims: {...claims},
          clientId: params.get("client_id"),
          redirectUri: params.get("redirect_uri")
        };
        if (state) authorizations.set(state, authorization);
        // Simulates the provider's consent step: immediately returns the
        // authorization code to the redirect_uri.
        const code = randomBytes(16).toString("base64url");
        codes.set(code, {...authorization, state});
        const back = new URL(authorization.redirectUri);
        back.searchParams.set("code", code);
        if (state) back.searchParams.set("state", state);
        res.writeHead(302, {Location: back.toString()});
        return res.end();
      }

      if (path === "/platform-test/oidc/token" && req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const code = codes.get(form.get("code"));
        if (!code) return sendJson(400, {error: "invalid_grant"});
        codes.delete(form.get("code"));
        if (form.get("grant_type") !== "authorization_code") return sendJson(400, {error: "unsupported_grant_type"});
        if (form.get("redirect_uri") !== code.redirectUri || form.get("client_id") !== code.clientId) {
          return sendJson(400, {error: "invalid_request"});
        }
        const expectedChallenge = createHash("sha256").update(form.get("code_verifier") || "").digest("base64url");
        if (!code.challenge || expectedChallenge !== code.challenge) return sendJson(400, {error: "invalid_grant", error_description: "pkce-mismatch"});
        const now = Math.floor(Date.now() / 1000);
        const base = issuer(req.socket.localPort);
        const payload = {
          iss: base, aud: code.clientId, sub: code.claims.sub,
          roles: code.claims.roles, org: code.claims.org, name: code.claims.name,
          iat: now, exp: now + 3600
        };
        const header = {alg: "RS256", kid: signing.jwk.kid, typ: "JWT"};
        const idToken = jwtEncode(header, {...payload, nonce: code.nonce}, signing.privateKey);
        const accessToken = jwtEncode(header, payload, signing.privateKey);
        log("token-issued", payload.sub);
        return sendJson(200, {access_token: accessToken, id_token: idToken, token_type: "Bearer", expires_in: 3600});
      }

      if (path === "/platform-test/oidc/jwks") return sendJson(200, {keys: [signing.jwk]});

      if (path === "/platform-test/oidc/logout") {
        log("logout", url.searchParams.get("id_token_hint") ? "with-hint" : "without-hint");
        const target = url.searchParams.get("post_logout_redirect_uri");
        res.writeHead(target ? 302 : 204, target ? {Location: target} : {});
        return res.end();
      }

      res.writeHead(404, {"Content-Type": "text/plain"});
      res.end("not found");
    } catch (err) {
      log("issuer-error", err && err.message);
      sendJson(500, {error: String(err && err.message)});
    }
  };

  const server = await import("node:http").then((http) => http.createServer(serve));
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {server, port: server.address().port, issuer: issuer(server.address().port), jwks: {keys: [signing.jwk]}};
}
