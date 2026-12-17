/* MUSICHER offline-first service worker (candidate).
   Versioned cache; network-first for navigation and content, cache-first for
   hashed static assets. Updates apply on the next visit; no telemetry. */
const VERSION = "musicher-sw-v1";
const CORE = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon.svg",
  "./locales/en.json",
  "./locales/fa.json"
];

self.addEventListener("install", (event) => {
  // cache.addAll() fails atomically: one missing resource would block the
  // whole install and leave the previous cache in place. Add individually
  // so a single failure cannot prevent a safe update.
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      await Promise.all(CORE.map((url) => cache.add(url).catch(() => {})));
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== VERSION).map((key) => caches.delete(key)));
      // No controller claim: an activated but unclaimed update must never
      // swap the controller under a running session (mixed asset versions).
      // The new version takes effect on the next navigation or reload.
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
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
