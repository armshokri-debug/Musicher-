// Standard OpenID Connect relying-party client (RFC 6749/7636 + OIDC Core).
// The authentication authority is always an external, established identity
// provider configured by the owner via OIDC discovery; this module never
// handles credentials, so there is no custom authentication system here.
// Written against standard web APIs so the same module runs in the browser
// and in the node-based isolated test infrastructure.

const b64urlFromBytes = (bytes) => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const bytesFromB64url = (text) => {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};
const utf8 = (text) => new TextEncoder().encode(text);

export async function discover(issuer) {
  const base = String(issuer || "").replace(/\/+$/, "");
  const response = await fetch(base + "/.well-known/openid-configuration");
  if (!response.ok) throw new Error("issuer-discovery-failed");
  const metadata = await response.json();
  if (metadata.issuer !== base) throw new Error("issuer-mismatch");
  return metadata;
}

export function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64urlFromBytes(bytes);
}

export async function pkcePair() {
  const verifier = randomToken();
  const digest = await crypto.subtle.digest("SHA-256", utf8(verifier));
  return {verifier, challenge: b64urlFromBytes(new Uint8Array(digest))};
}

export function buildAuthorizeUrl(metadata, {clientId, redirectUri, state, nonce, codeChallenge}) {
  const params = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    scope: "openid profile", state, nonce,
    code_challenge: codeChallenge, code_challenge_method: "S256"
  });
  return metadata.authorization_endpoint + "?" + params.toString();
}

const jwtParts = (token) => {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("malformed-jwt");
  return {
    header: JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[0]))),
    payload: JSON.parse(new TextDecoder().decode(bytesFromB64url(parts[1]))),
    signature: bytesFromB64url(parts[2]),
    signingInput: parts[0] + "." + parts[1]
  };
};

const jwksCache = new Map();
export async function getJwks(metadata) {
  if (!jwksCache.has(metadata.jwks_uri)) {
    const response = await fetch(metadata.jwks_uri);
    if (!response.ok) throw new Error("jwks-unavailable");
    jwksCache.set(metadata.jwks_uri, await response.json());
  }
  return jwksCache.get(metadata.jwks_uri);
}

export async function validateIdToken(idToken, {metadata, clientId, jwks, nonce, now = Date.now()}) {
  const {header, payload, signature, signingInput} = jwtParts(idToken);
  if (header.alg !== "RS256") throw new Error("unsupported-id-token-alg");
  const jwk = (jwks.keys || []).find((key) => key.kid === header.kid);
  if (!jwk) throw new Error("unknown-signing-key");
  const key = await crypto.subtle.importKey("jwk", jwk, {name: "RSASSA-PKCS1-v1_5", hash: "SHA-256"}, false, ["verify"]);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, utf8(signingInput)))) {
    throw new Error("bad-id-token-signature");
  }
  const skew = 60000;
  if (payload.iss !== metadata.issuer) throw new Error("bad-issuer");
  const audienceOk = Array.isArray(payload.aud) ? payload.aud.includes(clientId) : payload.aud === clientId;
  if (!audienceOk) throw new Error("bad-audience");
  if (typeof payload.exp !== "number" || payload.exp * 1000 < now - skew) throw new Error("expired-id-token");
  if (payload.nonce !== nonce) throw new Error("bad-nonce");
  return payload;
}

export async function exchangeCode(metadata, {clientId, redirectUri, code, codeVerifier}) {
  const response = await fetch(metadata.token_endpoint, {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body: new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier})
  });
  if (!response.ok) throw new Error("token-exchange-failed");
  return response.json();
}

export function endSessionUrl(metadata, {idTokenHint, postLogoutRedirectUri}) {
  if (!metadata.end_session_endpoint) return null;
  const params = new URLSearchParams();
  if (idTokenHint) params.set("id_token_hint", idTokenHint);
  if (postLogoutRedirectUri) params.set("post_logout_redirect_uri", postLogoutRedirectUri);
  return metadata.end_session_endpoint + "?" + params.toString();
}
