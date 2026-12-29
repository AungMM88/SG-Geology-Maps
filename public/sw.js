/* SG Geology Field Viewer — Lightweight Offline-First Service Worker */
const SHELL_CACHE = "sg-geology-shell-v1";
const DATA_CACHE = "sg-geology-data-v1";
const CDN_CACHE = "sg-geology-cdn-v1";
const TILE_CACHE = "sg-geology-tiles-v1";
const VALID_CACHES = [SHELL_CACHE, DATA_CACHE, CDN_CACHE, TILE_CACHE];
const MAX_TILE_ENTRIES = 300;

const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.svg",
  "./pwa-192x192.png",
  "./pwa-512x512.png",
  "./apple-touch-icon.png"
];

const GEOLOGY_DATA_ASSETS = [
  "./data/New_GeoMap_2021_Bedrock.json",
  "./data/New_GeoMap_2021_Superficial.json",
  "./data/New_GeoMap_2021_Fold.json",
  "./data/New_GeoMap_2021_Fault.json"
];

async function cacheIfValid(cache, url, expectJson) {
  try {
    const resp = await fetch(url);
    if (!resp || !resp.ok) return;
    if (expectJson) {
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) return;
    }
    await cache.put(url, resp);
  } catch (_) {
    // Fail silently if offline or file is absent during install
  }
}

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
      const excess = keys.length - maxEntries;
      for (let i = 0; i < excess; i++) {
        await cache.delete(keys[i]);
      }
    }
  } catch (_) {
    // Ignore storage trim errors
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const shellCache = await caches.open(SHELL_CACHE);
      await Promise.allSettled(
        APP_SHELL_ASSETS.map((url) => cacheIfValid(shellCache, url, false))
      );

      // Warm-cache the 4 Singapore geology GeoJSON files resiliently
      const dataCache = await caches.open(DATA_CACHE);
      await Promise.allSettled(
        GEOLOGY_DATA_ASSETS.map((url) => cacheIfValid(dataCache, url, true))
      );

      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.map((name) =>
          VALID_CACHES.includes(name) ? Promise.resolve() : caches.delete(name)
        )
      );
      await self.clients.claim();
    })()
  );
});

function isGeologyDataRequest(url) {
  return (
    url.origin === self.location.origin &&
    /\/data\/[^/]+\.(geo)?json$/i.test(url.pathname)
  );
}

function isCdnLibraryRequest(url) {
  return (
    url.hostname === "cdn.jsdelivr.net" ||
    url.hostname === "fonts.googleapis.com" ||
    url.hostname === "fonts.gstatic.com"
  );
}

function isMapTileRequest(url) {
  return (
    (url.hostname === "www.onemap.gov.sg" && url.pathname.startsWith("/maps/tiles/")) ||
    url.hostname === "server.arcgisonline.com" ||
    url.hostname === "tile.openstreetmap.org"
  );
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Never cache live geocoding search calls
  if (url.hostname === "nominatim.openstreetmap.org") return;

  // 1. HTML Navigation: Network-first with fast cache fallback for weak field signal
  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        try {
          const fresh = await fetch(req);
          if (fresh && fresh.ok) {
            cache.put("./index.html", fresh.clone());
          }
          return fresh;
        } catch (_) {
          return (
            (await cache.match(req)) ||
            (await cache.match("./index.html")) ||
            (await cache.match("./")) ||
            Response.error()
          );
        }
      })()
    );
    return;
  }

  // 2. Local Geology GeoJSON Files: Cache-first with background refresh (instant field load)
  if (isGeologyDataRequest(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(DATA_CACHE);
        const cached = await cache.match(req);

        const networkFetch = fetch(req)
          .then((resp) => {
            if (resp && resp.ok) {
              const ct = (resp.headers.get("content-type") || "").toLowerCase();
              if (!ct.includes("text/html")) {
                cache.put(req, resp.clone());
              }
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkFetch);
          return cached;
        }

        const fresh = await networkFetch;
        return fresh || Response.error();
      })()
    );
    return;
  }

  // 3. CDN Libraries (Leaflet, shpjs, proj4js) & Fonts: Cache-first
  if (isCdnLibraryRequest(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CDN_CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && (resp.ok || resp.type === "opaque")) {
            cache.put(req, resp.clone());
          }
          return resp;
        } catch (_) {
          return Response.error();
        }
      })()
    );
    return;
  }

  // 4. Basemap Tiles: Cache-first with capped storage for weak field signal
  if (isMapTileRequest(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(TILE_CACHE);
        const cached = await cache.match(req);
        if (cached) return cached;
        try {
          const resp = await fetch(req);
          if (resp && (resp.ok || resp.type === "opaque")) {
            cache.put(req, resp.clone());
            event.waitUntil(trimCache(TILE_CACHE, MAX_TILE_ENTRIES));
          }
          return resp;
        } catch (_) {
          return Response.error();
        }
      })()
    );
    return;
  }

  // 5. Same-Origin Static Shell Assets (manifest, icons): Cache-first with background refresh
  if (url.origin === self.location.origin) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match(req);
        const networkFetch = fetch(req)
          .then((resp) => {
            if (resp && resp.ok) {
              cache.put(req, resp.clone());
            }
            return resp;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkFetch);
          return cached;
        }
        return (await networkFetch) || Response.error();
      })()
    );
  }
});
