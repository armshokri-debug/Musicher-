/* MUSICHER offline-first service worker (candidate).
   Release model bound to the actual build artifact (digest binding, per SFP
   release standards): tools/build-release.mjs computes the essential-asset
   manifest at build time and injects this build's release digest into
   BUILD_RELEASE_ID, so genuinely different builds always produce genuinely
   different worker bytes and cache identities (musicher-web-<releaseDigest>).
   - Installation verifies every essential asset's SHA-256 against the
     manifest and completes all of them before the release can activate; a
     missing, interrupted or tampered asset fails the install, the browser
     discards the failed worker, and the previous working release keeps
     serving (no mixed-release resources can ever enter a release cache).
   - Activation deletes only this application's own older release caches;
     caches belonging to other applications are never touched.
   - A new release never takes over a running page: no controller claim and
     no skip-waiting path of any kind. It applies on the next navigation
     after the previous release has no clients left. */
const CACHE_PREFIX = "musicher-web-";
const LEGACY_CACHE_PREFIX = "musicher-sw-";
const MANIFEST_URL = "./release-manifest.json";
const BUILD_RELEASE_ID = "__RELEASE_ID__";
let releaseId = null;

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const manifestResponse = await fetch(MANIFEST_URL, {cache: "no-store"});
      if (!manifestResponse.ok) throw new Error("missing-release-manifest");
      const manifest = await manifestResponse.json();
      if (!manifest || manifest.kind !== "musicher-release-manifest"
          || manifest.schemaVersion !== 1
          || !/^[0-9a-f]{64}$/.test(manifest.releaseId)
          || manifest.releaseId !== BUILD_RELEASE_ID
          || !Array.isArray(manifest.essential)
          || manifest.essential.length === 0) {
        throw new Error("invalid-release-manifest");
      }
      const version = CACHE_PREFIX + manifest.releaseId;
      // A previous failed attempt of this same release must not leave a
      // partial cache behind: every attempt starts clean.
      await caches.delete(version);
      const cache = await caches.open(version);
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
            const hex = await sha256Hex(bytes);
            if (hex !== asset.sha256) { tampered.push(rel); continue; }
            const headers = new Headers();
            const type = response.headers.get("Content-Type");
            if (type) headers.set("Content-Type", type);
            await cache.put(assetUrl, new Response(bytes, {headers}));
          } catch (err) {
            missing.push(rel);
          }
        }
        // Complete, verified installation or fail the release: the browser
        // discards a failed worker and the previous release keeps serving.
        if (missing.length > 0) throw new Error("missing-essential-assets");
        if (tampered.length > 0) throw new Error("asset-digest-mismatch");
      } catch (err) {
        // Never leave a partial release cache behind after a failed or
        // interrupted install.
        failure = err;
      }
      if (failure) {
        await caches.delete(version);
        throw failure;
      }
      releaseId = manifest.releaseId;
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (!releaseId) return;
      const version = CACHE_PREFIX + releaseId;
      const keys = await caches.keys();
      const stale = keys.filter((key) =>
        key !== version &&
        (key.startsWith(CACHE_PREFIX) || key.startsWith(LEGACY_CACHE_PREFIX)));
      await Promise.all(stale.map((key) => caches.delete(key)));
      // No controller claim: the release applies on the next navigation,
      // never under a running session.
    })()
  );
});

self.addEventListener("fetch", (event) => {
  if (!releaseId) return;
  const request = event.request;
  if (request.method !== "GET") return;
  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  const openCache = () => caches.open(CACHE_PREFIX + releaseId);
  const putIfOk = async (response) => {
    if (response && response.ok) {
      await openCache().then((cache) => cache.put(request, response.clone()));
    }
    return response;
  };

  // Navigation: network-first, offline fallback to the cached shell.
  if (request.mode === "navigate" || path.endsWith("/") || path.endsWith("/index.html")) {
    event.respondWith(
      (async () => {
        try {
          return await putIfOk(await fetch(request));
        } catch (err) {
          const cached = await openCache().then((cache) => cache.match("./index.html"));
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  // Bilingual content and locales: network-first with cached fallback, so
  // content updates are never served stale while a cached copy still exists.
  if (path.includes("/locales/") || path.includes("/content/")) {
    event.respondWith(
      (async () => {
        try {
          return await putIfOk(await fetch(request));
        } catch (err) {
          return (await openCache().then((cache) => cache.match(request))) || Response.error();
        }
      })()
    );
    return;
  }

  // Hashed static assets, fonts, images and audio: cache-first with runtime fill.
  event.respondWith(
    (async () => {
      const cached = await openCache().then((cache) => cache.match(request));
      if (cached) return cached;
      try {
        return await putIfOk(await fetch(request));
      } catch (err) {
        return Response.error();
      }
    })()
  );
});
