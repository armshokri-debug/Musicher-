/* MUSICHER offline-first service worker (candidate).
   Release model: one application-scoped cache per release. Bump RELEASE for
   every product release; the cache identity is musicher-web-<RELEASE>.
   - A release activates only after every essential asset is installed; a
     missing or interrupted asset fails the install, the browser discards
     the failed worker, and the previous working release keeps serving.
   - Activation deletes only this application's own older release caches;
     caches belonging to other applications are never touched.
   - A new release never takes over a running page: no controller claim and
     no skip-waiting path of any kind. It applies on the next navigation
     after the previous release has no clients left. */
const APP_CACHE_PREFIX = "musicher-web-";
const LEGACY_CACHE_PREFIX = "musicher-sw-";
const RELEASE = "v1";
const VERSION = APP_CACHE_PREFIX + RELEASE;
const CORE = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon.svg",
  "./locales/en.json",
  "./locales/fa.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      const missing = [];
      await Promise.all(CORE.map((url) => cache.add(url).catch(() => missing.push(url))));
      // Complete essential installation or fail the release: the browser
      // discards a failed worker and the previous release keeps serving.
      if (missing.length > 0) throw new Error("missing-essential-assets");
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const stale = keys.filter((key) =>
        key !== VERSION &&
        (key.startsWith(APP_CACHE_PREFIX) || key.startsWith(LEGACY_CACHE_PREFIX)));
      await Promise.all(stale.map((key) => caches.delete(key)));
      // No controller claim: the release applies on the next navigation,
      // never under a running session.
    })()
  );
});

self.addEventListener("fetch", (event) => {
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
  const openCache = () => caches.open(VERSION);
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
