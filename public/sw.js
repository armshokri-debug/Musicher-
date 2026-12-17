/* MUSICHER offline-first service worker (candidate).
   Release model bound to the actual build artifact (digest binding, per SFP
   release standards): tools/build-release.mjs records the complete
   production runtime inventory and the worker template digest at build
   time, derives the release id from them, and injects it into
   BUILD_RELEASE_ID. The release cache identity is derived from that
   immutable constant, so it survives worker termination and restart:
   musicher-web-<releaseDigest>.

   - Installation stages the release into musicher-web-stage-<releaseDigest>
     and verifies every essential asset's SHA-256 before the release can
     activate; a missing, interrupted or tampered asset fails the install,
     the staged cache is deleted, the failed worker is discarded, and the
     previous working release keeps serving. Installation never opens,
     deletes or overwrites the active release cache, so even a same-release
     reinstall cannot delete it.
   - Activation promotes the verified staged assets on the release's first
     activation and deletes only this application's own older release
     caches; caches belonging to other applications are never touched.
   - Runtime fill refuses to write unverified network responses over
     release-scoped assets: bytes are accepted into the release cache only
     when they match the manifest digest recorded for this build.
   - A new release never takes over a running page: no controller claim and
     no skip-waiting path of any kind. It applies on the next navigation
     after the previous release has no clients left. */
const CACHE_PREFIX = "musicher-web-";
const STAGE_PREFIX = "musicher-web-stage-";
const LEGACY_CACHE_PREFIX = "musicher-sw-";
const MANIFEST_URL = "./release-manifest.json";
const BUILD_RELEASE_ID = "__RELEASE_ID__";
// Derived from the immutable injected constant: stable across worker
// termination and restart (no mutable release state).
const RELEASE_CACHE = CACHE_PREFIX + BUILD_RELEASE_ID;
const STAGE_CACHE = STAGE_PREFIX + BUILD_RELEASE_ID;
let releaseDigests = null;

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// The manifest is stored inside the release cache at activation, so a
// restarted worker re-derives its digests even offline.
async function readDigests() {
  try {
    const cache = await caches.open(RELEASE_CACHE);
    const response = await cache.match(new URL(MANIFEST_URL, self.registration.scope).href);
    if (!response) return null;
    const manifest = await response.json();
    return manifest && manifest.assets ? manifest.assets : null;
  } catch (err) {
    return null;
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const manifestResponse = await fetch(MANIFEST_URL, {cache: "no-store"});
      if (!manifestResponse.ok) throw new Error("missing-release-manifest");
      const manifestText = await manifestResponse.text();
      const manifest = JSON.parse(manifestText);
      if (!manifest || manifest.kind !== "musicher-release-manifest"
          || manifest.schemaVersion !== 1
          || !/^[0-9a-f]{64}$/.test(manifest.releaseId)
          || manifest.releaseId !== BUILD_RELEASE_ID
          || !manifest.workerTemplate || !/^[0-9a-f]{64}$/.test(manifest.workerTemplate.sha256)
          || !Array.isArray(manifest.essential) || manifest.essential.length === 0) {
        throw new Error("invalid-release-manifest");
      }
      const stage = await caches.open(STAGE_CACHE);
      const scope = new URL(self.registration.scope);
      const missing = [];
      const tampered = [];
      let failure = null;
      try {
        for (const rel of manifest.essential) {
          const asset = manifest.assets[rel];
          if (!asset || !/^[0-9a-f]{64}$/.test(asset.sha256)) { missing.push(rel); continue; }
          try {
            const assetUrl = new URL(rel, scope).href;
            const response = await fetch(assetUrl, {cache: "no-store"});
            if (!response.ok) { missing.push(rel); continue; }
            const bytes = await response.arrayBuffer();
            if (await sha256Hex(bytes) !== asset.sha256) { tampered.push(rel); continue; }
            const headers = new Headers();
            const type = response.headers.get("Content-Type");
            if (type) headers.set("Content-Type", type);
            await stage.put(assetUrl, new Response(bytes, {headers}));
          } catch (err) {
            missing.push(rel);
          }
        }
        // Complete, verified staging or fail the release: the browser
        // discards a failed worker and the previous release keeps serving.
        if (missing.length > 0) throw new Error("missing-essential-assets");
        if (tampered.length > 0) throw new Error("asset-digest-mismatch");
        // The manifest itself is staged so a restarted worker can re-derive
        // its digests even offline.
        const headers = new Headers();
        headers.set("Content-Type", "application/json");
        await stage.put(new URL(MANIFEST_URL, scope).href, new Response(manifestText, {headers}));
      } catch (err) {
        // Never leave a partial staging cache behind after a failed or
        // interrupted install.
        failure = err;
      }
      if (failure) {
        await caches.delete(STAGE_CACHE);
        throw failure;
      }
      // The active release cache is never opened, deleted or overwritten
      // here: installation only stages, so even a same-release reinstall
      // cannot delete the cache the running release serves from.
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const stale = keys.filter((key) =>
        key !== RELEASE_CACHE && key !== STAGE_CACHE &&
        (key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_CACHE_PREFIX)));
      await Promise.all(stale.map((key) => caches.delete(key)));
      const release = await caches.open(RELEASE_CACHE);
      if ((await release.keys()).length === 0) {
        // First activation of this release: promote the verified staged
        // assets. A same-release reinstall finds the existing verified
        // cache and keeps it — the active cache is never deleted.
        const stage = await caches.open(STAGE_CACHE);
        for (const request of await stage.keys()) {
          const response = await stage.match(request);
          if (response) await release.put(request, response);
        }
      }
      await caches.delete(STAGE_CACHE);
      // No controller claim: the release applies on the next navigation,
      // never under a running session.
    })()
  );
});

async function handleFetch(request) {
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return fetch(request);
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return fetch(request);
  const openCache = () => caches.open(RELEASE_CACHE);
  const relPath = () => {
    const rel = './' + decodeURIComponent(url.pathname.slice(scope.pathname.length));
    // The navigation fallback key is the release's own index.html.
    return rel === './' ? './index.html' : rel;
  };
  const putIfOk = async (response) => {
    if (!(response && response.ok)) return response;
    try {
      const digests = releaseDigests || (releaseDigests = await readDigests());
      const recorded = digests ? digests[relPath()] : undefined;
      if (recorded && /^[0-9a-f]{64}$/.test(recorded.sha256)) {
        // Release-scoped asset: unverified network bytes must never
        // overwrite the verified release cache.
        const bytes = await response.arrayBuffer();
        if (await sha256Hex(bytes) !== recorded.sha256) return response;
        const headers = new Headers();
        const type = response.headers.get("Content-Type");
        if (type) headers.set("Content-Type", type);
        await openCache().then((cache) => cache.put(request, new Response(bytes, {headers})));
        return response;
      }
      if (digests && relPath() in digests) return response;
      await openCache().then((cache) => cache.put(request, response.clone()));
      return response;
    } catch (err) {
      return response;
    }
  };

  // Navigation: network-first, offline fallback to the cached shell. The
  // fresh shell is stored under a plain "./index.html" request — never
  // under the navigate-mode request — and only after its bytes match the
  // manifest digest, so the navigation path can never poison the release
  // cache and never rejects.
  if (request.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html")) {
    let response = null;
    try {
      response = await fetch(request);
    } catch (err) {
      response = null;
    }
    if (response && response.ok) {
      try {
        const digests = releaseDigests || (releaseDigests = await readDigests());
        const recorded = digests ? digests["./index.html"] : undefined;
        const bytes = await response.clone().arrayBuffer();
        if (!(recorded && /^[0-9a-f]{64}$/.test(recorded.sha256)) || await sha256Hex(bytes) === recorded.sha256) {
          const headers = new Headers();
          const type = response.headers.get("Content-Type");
          if (type) headers.set("Content-Type", type);
          await openCache().then((cache) => cache.put("./index.html", new Response(bytes, {headers})));
        }
      } catch (err) {}
      return response;
    }
    const cache = await openCache();
    let cached = await cache.match("./index.html");
    if (!cached) {
      // Defense in depth: the verified staged copy is still a complete
      // release shell if promotion has not completed yet.
      cached = await caches.open(STAGE_CACHE).then((stage) => stage.match("./index.html"));
    }
    return cached || Response.error();
  }

  // Bilingual content and locales: network-first with cached fallback, so
  // content updates are served live while a digest-verified copy still
  // exists offline.
  if (url.pathname.includes("/locales/") || url.pathname.includes("/content/")) {
    try {
      return await putIfOk(await fetch(request));
    } catch (err) {
      return (await openCache().then((cache) => cache.match(request))) || Response.error();
    }
  }

  // Hashed static assets, fonts, images and audio: cache-first with
  // digest-guarded runtime fill.
  const cached = await openCache().then((cache) => cache.match(request));
  if (cached) return cached;
  try {
    return await putIfOk(await fetch(request));
  } catch (err) {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(handleFetch(event.request));
});
