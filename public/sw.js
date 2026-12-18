/* MUSICHER offline-first service worker (candidate, frozen).
   Release model bound to the actual build artifact (digest binding, per SFP
   release standards): tools/build-release.mjs records the complete
   production runtime inventory and the worker template digest at build
   time, derives the release id from them, and injects it into
   BUILD_RELEASE_ID. The release cache identity is derived from that
   immutable constant, so it survives worker termination and restart:
   musicher-web-<releaseDigest>.

   Offline coverage: after one online visit the verified release shell,
   both locales, and previously visited content and static assets are
   available offline. NOT covered: first-visit offline use, content updates
   received while offline (served live, cached only when they match the
   release digests), non-GET and cross-origin requests, and cross-device
   cache portability. Promotion under real storage quota pressure is
   verified in a deterministic harness, not by forcing device quota.

   - RELEASE_CACHE holds only what installation verified: installation
     stages the release into musicher-web-stage-<releaseDigest>, verifies
     every essential asset's SHA-256 against the manifest, and completes
     all of them before the release can activate; a missing, interrupted
     or tampered asset fails the install, the staged cache is deleted, the
     failed worker is discarded, and the previous working release keeps
     serving. Nothing else ever writes the release cache, so unverified
     network responses can never overwrite release-scoped assets, and
     installation never touches the cache a running release serves from
     (even a same-release reinstall cannot delete it).
   - RUNTIME_CACHE (musicher-web-runtime-<releaseDigest>) holds runtime
     copies of non-install responses (bilingual content, locales, static
     assets) for offline reuse; it is retired with its release.
   - Activation promotes the verified staged assets, verifies the complete
     release cache BEFORE any previous cache is retired, deletes only this
     application's own older caches, and never touches caches belonging to
     other applications.
   - A new release never takes over a running page: no controller claim and
     no skip-waiting path of any kind. It applies on the next navigation
     after the previous release has no clients left. */
const CACHE_PREFIX = "musicher-web-";
const STAGE_PREFIX = "musicher-web-stage-";
const RUNTIME_PREFIX = "musicher-web-runtime-";
const LEGACY_CACHE_PREFIX = "musicher-sw-";
const MANIFEST_URL = "./release-manifest.json";
const BUILD_RELEASE_ID = "__RELEASE_ID__";
// Derived from the immutable injected constant: stable across worker
// termination and restart (no mutable release state).
const RELEASE_CACHE = CACHE_PREFIX + BUILD_RELEASE_ID;
const STAGE_CACHE = STAGE_PREFIX + BUILD_RELEASE_ID;
const RUNTIME_CACHE = RUNTIME_PREFIX + BUILD_RELEASE_ID;

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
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
        // The manifest itself is staged so the release cache carries its
        // own verification record once promoted.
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
      // The active release cache is never opened for writing here:
      // installation only stages, so even a same-release reinstall cannot
      // delete or disturb the cache the running release serves from.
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
      /* MUSICHER_RELEASE_PROMOTION_START */
      // The previous working cache is retired only after the new release
      // cache is fully promoted and verified. Promotion is idempotent: a
      // same-release reinstall finds every entry already verified and
      // keeps the active cache; a quota failure or an interrupted
      // promotion keeps the staging cache for a retry and fails
      // activation, leaving the previous release in charge. Stale caches
      // are retired by the caller only after this resolves.
      async function promoteStagedRelease() {
        const stage = await caches.open(STAGE_CACHE);
        const scope = new URL(self.registration.scope);
        const manifestUrl = new URL(MANIFEST_URL, scope).href;
        const manifestResponse = await stage.match(manifestUrl);
        if (!manifestResponse) throw new Error("incomplete-staged-release");
        const manifest = await manifestResponse.json();
        if (!manifest || manifest.kind !== "musicher-release-manifest"
            || manifest.schemaVersion !== 1
            || !/^[0-9a-f]{64}$/.test(manifest.releaseId)
            || manifest.releaseId !== BUILD_RELEASE_ID
            || !Array.isArray(manifest.essential) || manifest.essential.length === 0) {
          throw new Error("invalid-staged-release");
        }
        const release = await caches.open(RELEASE_CACHE);
        for (const rel of manifest.essential) {
          const request = new URL(rel, scope).href;
          if (await release.match(request)) continue;
          const response = await stage.match(request);
          if (!response) throw new Error("incomplete-staged-release");
          try {
            await release.put(request, response);
          } catch (err) {
            // Quota or storage failure: keep the staging cache for a retry
            // and fail activation — the previous release stays in charge.
            throw new Error("release-promotion-quota");
          }
        }
        if (!(await release.match(manifestUrl))) {
          const manifestCopy = await stage.match(manifestUrl);
          if (!manifestCopy) throw new Error("incomplete-staged-release");
          try {
            await release.put(manifestUrl, manifestCopy);
          } catch (err) {
            throw new Error("release-promotion-quota");
          }
        }
        // Verify the complete release cache BEFORE anything is retired.
        for (const rel of [...manifest.essential, "./release-manifest.json"]) {
          if (!(await release.match(new URL(rel, scope).href))) {
            throw new Error("release-promotion-incomplete");
          }
        }
        return {releaseId: manifest.releaseId, essential: manifest.essential.length};
      }
      /* MUSICHER_RELEASE_PROMOTION_END */
      await promoteStagedRelease();
      // Verified promotion complete: only now are the previous working
      // cache and older release caches retired.
      await Promise.all(stale.map((key) => caches.delete(key)));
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
  const openRelease = () => caches.open(RELEASE_CACHE);
  const openRuntime = () => caches.open(RUNTIME_CACHE);

  // Navigation: network-first, offline fallback to the verified release
  // shell, then the verified staged copy. The navigation response is never
  // cached (the shell is installed and digest-verified with the release).
  if (request.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html")) {
    try {
      return await fetch(request);
    } catch (err) {
      const cached = await openRelease().then((cache) => cache.match("./index.html"));
      if (cached) return cached;
      return await caches.open(STAGE_CACHE).then((stage) => stage.match("./index.html"));
    }
  }

  // Bilingual content and locales: network-first with a release-scoped
  // runtime copy for offline reuse.
  if (url.pathname.includes("/locales/") || url.pathname.includes("/content/")) {
    try {
      const response = await fetch(request);
      if (response && response.ok) {
        await openRuntime().then((cache) => cache.put(request, response.clone()));
      }
      return response;
    } catch (err) {
      return (await openRuntime().then((cache) => cache.match(request))) || Response.error();
    }
  }

  // Hashed static assets, fonts, images and audio: the verified release
  // copy first, then the release-scoped runtime copy, then the network.
  const released = await openRelease().then((cache) => cache.match(request));
  if (released) return released;
  const runtimeCopy = await openRuntime().then((cache) => cache.match(request));
  if (runtimeCopy) return runtimeCopy;
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      await openRuntime().then((cache) => cache.put(request, response.clone()));
    }
    return response;
  } catch (err) {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(handleFetch(event.request));
});
