// Platform glue (Stage 6C): standard OIDC sign-in, offline-first sync, and
// the educator dashboard entry points. Inactive by default: nothing here
// runs until the owner has configured an identity provider in
// localStorage["musicher_platform_config"] = {issuer, clientId, syncEndpoint}.
// The local progress stores remain authoritative; sync never writes them
// without the learner's explicit "Apply" (assignments excepted, being a
// server-authoritative family with no local data to overwrite).
import {discover, randomToken, pkcePair, buildAuthorizeUrl, getJwks, validateIdToken, exchangeCode, endSessionUrl} from "./oidc.js";
import {createJournal} from "./journal.js";
import {createSyncClient} from "./client.js";
import {profileHtml, dashboardHtml, fillDashboardBody} from "./ui.js";

const CONFIG_KEY = "musicher_platform_config";
const SESSION_KEY = "musicher_platform_session";
const FLOW_KEY = "musicher_platform_flow";
const ASSIGNMENTS_KEY = "musicher_platform_assignments";

const readJson = (storage, key) => {
  try {
    return JSON.parse(storage.getItem(key) || "null");
  } catch (err) {
    return null;
  }
};

const config = readJson(window.localStorage, CONFIG_KEY);
let session = readJson(window.sessionStorage, SESSION_KEY);
let client = null;
let journal = null;
let metadata = null;
let lastSyncError = null;
let assignments = readJson(window.localStorage, ASSIGNMENTS_KEY) || [];

const signedIn = () => Boolean(session && session.claims && session.expiresAt > Date.now());
const isEducator = () => {
  const roles = (signedIn() && session.claims.roles) || [];
  return roles.includes("teacher") || roles.includes("studio-admin");
};
const saveSession = () => {
  if (session) window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  else window.sessionStorage.removeItem(SESSION_KEY);
  window.__platformHasSession = signedIn();
};
const saveAssignments = () => window.localStorage.setItem(ASSIGNMENTS_KEY, JSON.stringify(assignments));

const ensureClient = () => {
  if (!config || client) return;
  journal = createJournal(window.localStorage, () => {
    const syncState = readJson(window.localStorage, "musicher_sync_state");
    return (syncState && syncState.deviceId) || "local";
  });
  client = createSyncClient({
    endpoint: config.syncEndpoint,
    storage: window.localStorage,
    journal,
    getAccessToken: () => getAccessToken(),
    now: () => Date.now()
  });
};

const render = () => {
  if (typeof window.render === "function") window.render();
};

// Diagnosable stages for the isolated test infrastructure; the trace is
// only written when something reads it.
const trace = (event, detail) => {
  try {
    (window.__platformTrace = window.__platformTrace || []).push(detail ? event + ":" + detail : event);
  } catch (err) {}
};

const redirectUri = () => window.location.origin + window.location.pathname;

export async function login() {
  if (!config) return;
  trace("login-start");
  metadata = await discover(config.issuer);
  trace("login-metadata");
  const {verifier, challenge} = await pkcePair();
  const state = randomToken();
  const nonce = randomToken();
  window.sessionStorage.setItem(FLOW_KEY, JSON.stringify({verifier, state, nonce, redirectUri: redirectUri(), at: Date.now()}));
  const authorizeUrl = buildAuthorizeUrl(metadata, {clientId: config.clientId, redirectUri: redirectUri(), state, nonce, codeChallenge: challenge});
  trace("login-redirect", authorizeUrl);
  window.location.assign(authorizeUrl);
}

export async function completeRedirectIfAny() {
  if (!config) return false;
  const url = new URL(window.location.href);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return false;
  trace("redirect-detected");
  const flow = readJson(window.sessionStorage, FLOW_KEY);
  window.sessionStorage.removeItem(FLOW_KEY);
  window.history.replaceState(null, "", window.location.pathname);
  if (!flow || flow.state !== state || Date.now() - (flow.at || 0) > 600000) {
    trace("redirect-flow-missing", flow ? "state-mismatch" : "no-flow");
    return false;
  }
  trace("redirect-flow-ok");
  metadata = await discover(config.issuer);
  const tokens = await exchangeCode(metadata, {clientId: config.clientId, redirectUri: flow.redirectUri, code, codeVerifier: flow.verifier});
  trace("redirect-token-exchanged");
  const claims = await validateIdToken(tokens.id_token, {metadata, clientId: config.clientId, jwks: await getJwks(metadata), nonce: flow.nonce});
  trace("redirect-token-validated");
  session = {claims, accessToken: tokens.access_token, idToken: tokens.id_token, expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000 - 60000};
  saveSession();
  trace("redirect-session-stored", claims.sub);
  ensureClient();
  syncNow().catch(() => {});
  render();
  return true;
}

export function getAccessToken() {
  if (!signedIn()) return null;
  return session.accessToken;
}

async function syncNow() {
  if (!client || !signedIn()) return;
  try {
    await client.sync();
    const incoming = client.applyAssignments();
    if (incoming.length > 0) {
      assignments = assignments.concat(incoming.map((record) => ({...record.data, learner: record.key, appliedAt: Date.now()})));
      saveAssignments();
    }
    lastSyncError = null;
  } catch (err) {
    lastSyncError = String((err && err.message) || err);
  }
  render();
}

function applyServer() {
  if (!client) return;
  client.applyServer();
  render();
}

async function signOut() {
  const idTokenHint = session && session.idToken;
  session = null;
  assignments = [];
  saveAssignments();
  saveSession();
  // End the identity-provider session when discovery is reachable; offline
  // or unreachable, the local sign-out above is the whole effect.
  let url = null;
  try {
    metadata = metadata || await discover(config.issuer);
    url = endSessionUrl(metadata, {idTokenHint, postLogoutRedirectUri: redirectUri()});
  } catch (err) {
    metadata = null;
  }
  if (url) window.location.assign(url);
  else render();
}

export function fillDashboard(el) {
  const body = el || document.getElementById("musicher-dashboard-body");
  if (!body) return;
  if (!client || !signedIn()) return;
  if (!isEducator()) {
    fillDashboardBody(body, {error: "forbidden"});
    return;
  }
  (async () => {
    const graph = (function () {
      try {
        // COURSES / COURSE_LESSONS are app globals (top-level let in the
        // classic script); they are visible here through the shared global
        // lexical environment, initialized before any module runs.
        return window.buildSkillGraph(COURSES, COURSE_LESSONS);
      } catch (err) {
        return {version: 0, skills: []};
      }
    })();
    try {
      const {learners, assignments: educatorAssignments} = await client.fetchEducatorData();
      const learnerNames = {};
      for (const learner of learners) learnerNames[learner.sub] = learner.name;
      fillDashboardBody(body, {learners, assignments: educatorAssignments, learnerNames, graph, error: null});
    } catch (err) {
      fillDashboardBody(body, {error: String((err && err.message) || err)});
    }
  })();
}

if (config) {
  trace("module-loaded");
  document.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest && e.target.closest('[data-action^="platform-"]');
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    (async () => {
      if (action === "platform-signin") await login();
      else if (action === "platform-signout") signOut();
      else if (action === "platform-sync-now") await syncNow();
      else if (action === "platform-apply") applyServer();
      else if (action === "platform-dashboard") {
        // ui is the app's top-level binding (global lexical environment);
        // the render() switch maps "platform-dashboard" to the dashboard.
        ui.screen = "platform-dashboard";
        render();
      } else if (action === "platform-back") {
        ui.screen = "profile";
        render();
      } else if (action === "platform-assign" && client && isEducator()) {
        const learnerEl = document.getElementById("platform-learner");
        const lessonEl = document.getElementById("platform-lesson");
        const learner = learnerEl && learnerEl.value;
        const lessonId = Number(lessonEl && lessonEl.value);
        if (learner && Number.isInteger(lessonId) && lessonId > 0) {
          try {
            await client.createAssignment({learner, lessonId});
            fillDashboard();
          } catch (err) {
            lastSyncError = String((err && err.message) || err);
          }
        }
      }
    })();
  });

  window.addEventListener("online", () => {
    syncNow().catch(() => {});
  });
  setInterval(() => {
    if (signedIn()) syncNow().catch(() => {});
  }, 90000);

  completeRedirectIfAny().then((completed) => {
    ensureClient();
    if (!completed && signedIn()) syncNow().catch(() => {});
  }).catch((err) => {
    trace("redirect-error", String((err && err.message) || err));
  });
}

window.__platformHasSession = signedIn();
window.MusicherPlatform = {
  profileHtml: () => profileHtml({
    configured: Boolean(config),
    signedIn: signedIn(),
    claims: session ? session.claims : null,
    pendingServer: client ? client.pendingServer() : [],
    lastSyncAt: client ? client.lastSyncAt() : null,
    syncError: lastSyncError,
    assignments
  }),
  dashboardHtml: () => (config && signedIn() && isEducator() ? dashboardHtml() : ""),
  fillDashboard,
  hasRole: (role) => Boolean(signedIn() && ((session.claims.roles || []).includes(role) || (role === "teacher" && isEducator())))
};
