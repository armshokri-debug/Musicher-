// Platform glue (Stage 6C): standard OIDC sign-in, offline-first sync, and
// the educator dashboard entry points. Inactive by default: nothing here
// runs until the owner has configured an identity provider in
// localStorage["musicher_platform_config"] = {issuer, clientId, syncEndpoint}.
// Local progress is isolated per authenticated account (scope.js): the app's
// three stores always hold the active scope's content, a new account is
// activated only after the learner consents to import guest progress or
// start fresh, and sync never runs for an account whose scope is not
// active. Sync never writes the local stores without the learner's
// explicit "Apply" (assignments excepted, being a server-authoritative
// family with no local data to overwrite).
import {discover, randomToken, pkcePair, buildAuthorizeUrl, getJwks, validateIdToken, exchangeCode, endSessionUrl} from "./oidc.js";
import {createJournal} from "./journal.js";
import {createSyncClient} from "./client.js";
import {profileHtml, dashboardHtml, fillDashboardBody} from "./ui.js";
import {currentScope, scopeStatusFor, activateScope, GUEST_SCOPE} from "./scope.js";

const CONFIG_KEY = "musicher_platform_config";
const SESSION_KEY = "musicher_platform_session";
const FLOW_KEY = "musicher_platform_flow";

const readJson = (storage, key) => {
  try {
    return JSON.parse(storage.getItem(key) || "null");
  } catch (err) {
    return null;
  }
};

const assignmentsKey = (sub) => `musicher_platform_assignments:${sub || GUEST_SCOPE}`;

const config = readJson(window.localStorage, CONFIG_KEY);
let session = readJson(window.sessionStorage, SESSION_KEY);
let client = null;
let journal = null;
let metadata = null;
let lastSyncError = null;
let consentPending = false;
let activeSub = null;
let assignments = [];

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
const loadAssignments = (sub) => {
  assignments = readJson(window.localStorage, assignmentsKey(sub)) || [];
};
const saveAssignments = () => window.localStorage.setItem(assignmentsKey(activeSub), JSON.stringify(assignments));

// Ensures the live stores belong to the signed-in account before anything
// syncs. Returns true when the caller may create the sync client.
function ensureScope() {
  if (!config) return false;
  const sub = signedIn() ? session.claims.sub : null;
  consentPending = false;
  if (!sub) {
    if (currentScope(window.localStorage) !== GUEST_SCOPE) {
      activateScope(window.localStorage, {target: GUEST_SCOPE});
      window.location.reload();
      return false;
    }
    activeSub = null;
    assignments = [];
    return false;
  }
  const status = scopeStatusFor(window.localStorage, sub);
  if (status.state === "switch") {
    activateScope(window.localStorage, {target: sub, importGuest: false});
    window.location.reload();
    return false;
  }
  if (status.state === "consent") {
    consentPending = true;
    return false;
  }
  activeSub = sub;
  loadAssignments(sub);
  return true;
}

const ensureClient = () => {
  if (!config || client || !activeSub) return;
  journal = createJournal(window.localStorage, () => {
    const syncState = readJson(window.localStorage, `musicher_sync_state:${activeSub}`);
    return (syncState && syncState.deviceId) || "local";
  });
  client = createSyncClient({
    endpoint: config.syncEndpoint,
    storage: window.localStorage,
    journal,
    getAccessToken: () => getAccessToken(),
    scope: activeSub,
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
  saveSession();
  // Restore the guest scope before leaving: the app must never keep an
  // account's stores live without that account's session.
  if (currentScope(window.localStorage) !== GUEST_SCOPE) {
    activateScope(window.localStorage, {target: GUEST_SCOPE});
  }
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
  else window.location.reload();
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
      else if (action === "platform-signout") await signOut();
      else if (action === "platform-sync-now") await syncNow();
      else if (action === "platform-apply") applyServer();
      else if (action === "platform-consent-import" || action === "platform-consent-fresh") {
        if (!signedIn()) return;
        const sub = session.claims.sub;
        trace("consent", action === "platform-consent-import" ? "import" : "fresh");
        activateScope(window.localStorage, {target: sub, importGuest: action === "platform-consent-import"});
        window.location.reload();
      } else if (action === "platform-dashboard") {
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
    if (signedIn() && !consentPending) syncNow().catch(() => {});
  }, 90000);

  completeRedirectIfAny().then((completed) => {
    // The account's scope must be active before anything syncs; a needed
    // switch or consent reloads the page and the boot path continues.
    if (!ensureScope()) return;
    ensureClient();
    if (signedIn() && !consentPending) syncNow().catch(() => {});
  }).catch((err) => {
    trace("redirect-error", String((err && err.message) || err));
  });
} else {
  ensureScope();
}

window.__platformHasSession = signedIn();
window.MusicherPlatform = {
  profileHtml: () => profileHtml({
    configured: Boolean(config),
    signedIn: signedIn(),
    consentPending,
    claims: session ? session.claims : null,
    pendingServer: client ? client.pendingServer() : [],
    lastSyncAt: client ? client.lastSyncAt() : null,
    syncError: lastSyncError,
    assignments
  }),
  dashboardHtml: () => (config && signedIn() && !consentPending && isEducator() ? dashboardHtml() : ""),
  fillDashboard,
  hasRole: (role) => Boolean(signedIn() && ((session.claims.roles || []).includes(role) || (role === "teacher" && isEducator())))
};
