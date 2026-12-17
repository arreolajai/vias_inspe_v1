/**
 * INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA — Service Worker Offline-First
 *
 * Estrategias de caché:
 * 1. Teselas de mapas Leaflet (CartoDB Voyager / Esri World Imagery Satélite):
 *    Cache-First dinámico en caché dedicado (`trackinspect-map-tiles-v1`) con
 *    respaldo de red y almacenamiento automático conforme el usuario navega o precarga zonas.
 * 2. Librerías CDN: Cache-First con actualización en segundo plano.
 * 3. Archivos locales de la app: Network-First con fallback inmediato a caché.
 *
 * GARANTÍA DE INTEGRIDAD DE DATOS:
 * Al actualizar este Service Worker únicamente se eliminan cachés obsoletos
 * del app shell (`trackinspect-gis-*`). NUNCA se borra IndexedDB (Dexie) ni
 * se elimina la caché de teselas offline descargadas (`trackinspect-map-tiles-v1`).
 */

const APP_CACHE_PREFIX = 'trackinspect-gis-';
const APP_CACHE = 'trackinspect-gis-v8';
const MAP_TILES_CACHE = 'trackinspect-map-tiles-v1';
const MAX_CACHED_TILES = 3500; // Límite de seguridad para no saturar cuota del dispositivo

const LOCAL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './db.js',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

const CDN_ASSETS = [
  'https://cdn.tailwindcss.com',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js',
  'https://cdn.jsdelivr.net/npm/lucide@latest/dist/umd/lucide.min.js',
  'https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.min.js',
  'https://cdn.jsdelivr.net/npm/dexie@4.0.10/dist/dexie.min.js',
  'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js',
  'https://cdn.jsdelivr.net/npm/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js',
  'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js',
  'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
  'https://cdn.jsdelivr.net/npm/lz-string@1.5.0/libs/lz-string.min.js'
];

/**
 * Identifica si una URL corresponde a una tesela (tile) de mapa Leaflet.
 */
function isMapTileUrl(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  const path = urlObj.pathname.toLowerCase();

  // Esri World Street Map y World Imagery Satélite
  if (
    host === 'server.arcgisonline.com' &&
    (path.includes('/world_street_map/mapserver/tile/') ||
      path.includes('/world_imagery/mapserver/tile/') ||
      path.includes('/tile/'))
  ) {
    return true;
  }
  // CartoDB Voyager (por si el usuario configura una API key en el futuro)
  if ((host === 'basemaps.cartocdn.com' || host.endsWith('.basemaps.cartocdn.com')) && path.includes('/rastertiles/')) {
    return true;
  }
  // Fallback genérico para otras teselas raster de Leaflet
  if (
    (host.endsWith('.basemaps.cartocdn.com') ||
      host === 'tile.openstreetmap.org' ||
      host.endsWith('.tile.openstreetmap.org') ||
      (host === 'server.arcgisonline.com' && path.includes('/tile/'))) &&
    (/\.(png|jpg|jpeg|webp)$/i.test(path) || path.includes('/tile/'))
  ) {
    return true;
  }
  return false;
}

/**
 * Recorta el caché de teselas si excede MAX_CACHED_TILES eliminando las más antiguas (FIFO).
 * Nunca afecta APP_CACHE ni IndexedDB.
 */
async function trimTileCacheIfNeeded(cache) {
  try {
    const keys = await cache.keys();
    if (keys.length > MAX_CACHED_TILES) {
      const excess = keys.length - MAX_CACHED_TILES;
      await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
    }
  } catch (_) {}
}

/**
 * Genera una tesela SVG liviana de respaldo si el usuario está sin internet
 * y navega hacia una zona que no fue precargada ni visitada previamente.
 */
function createOfflineTileFallback() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">
    <rect width="256" height="256" fill="#e2e8f0"/>
    <path d="M0 0L256 256M256 0L0 256" stroke="#cbd5e1" stroke-width="1"/>
    <rect x="0" y="0" width="256" height="256" fill="none" stroke="#cbd5e1" stroke-width="1"/>
    <text x="128" y="124" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="#64748b">SIN CONEXIÓN</text>
    <text x="128" y="142" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#94a3b8">Zona no precargada</text>
  </svg>`;
  return new Response(svg, {
    status: 200,
    headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }
  });
}

// =========================================================================
// INSTALACIÓN
// =========================================================================
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then(async (cache) => {
      await cache.addAll(LOCAL_ASSETS).catch(() => {});
      await Promise.allSettled(
        CDN_ASSETS.map((url) =>
          fetch(url, { mode: 'cors' })
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) {
                return cache.put(url, res);
              }
            })
            .catch(() => {})
        )
      );
    })
  );
  self.skipWaiting();
});

// =========================================================================
// ACTIVACIÓN (Preserva SIEMPRE IndexedDB y caché de teselas de mapas)
// =========================================================================
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => {
            // Conservar versión actual del app shell Y conservar SIEMPRE el caché de teselas de mapas
            if (key === APP_CACHE || key === MAP_TILES_CACHE) return false;
            // Limpiar únicamente versiones antiguas del app shell
            return key.startsWith(APP_CACHE_PREFIX);
          })
          .map((oldKey) => caches.delete(oldKey))
      )
    )
  );
  // Nota: IndexedDB (TrackInspectGIS_DB / Dexie) nunca se toca en actualizaciones del SW.
  self.clients.claim();
});

// =========================================================================
// INTERCEPCIÓN DE RED (FETCH)
// =========================================================================
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 1. TESELAS DE MAPA LEAFLET: Cache-First dinámico con respaldo de red
  if (isMapTileUrl(url)) {
    event.respondWith(
      caches.open(MAP_TILES_CACHE).then(async (cache) => {
        const cachedTile = await cache.match(req, { ignoreSearch: false });
        if (cachedTile) {
          return cachedTile;
        }

        try {
          const networkRes = await fetch(req);
          if (networkRes && (networkRes.ok || networkRes.type === 'opaque')) {
            cache.put(req, networkRes.clone()).then(() => trimTileCacheIfNeeded(cache));
          }
          return networkRes;
        } catch (_) {
          // Respaldo offline elegante si la tesela nunca se visitó ni precargó
          return createOfflineTileFallback();
        }
      })
    );
    return;
  }

  // 2. ARCHIVOS LOCALES DE LA APP: Network-First con fallback inmediato a caché
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(APP_CACHE).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || caches.match('./index.html')))
    );
    return;
  }

  // 3. LIBRERÍAS CDN: Cache-First con actualización en segundo plano
  event.respondWith(
    caches.match(req).then((cached) => {
      const networkFetch = fetch(req)
        .then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            const clone = res.clone();
            caches.open(APP_CACHE).then((cache) => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});

// =========================================================================
// MENSAJERÍA CON LA APLICACIÓN (Estado de caché de teselas sin tocar IndexedDB)
// =========================================================================
self.addEventListener('message', (event) => {
  if (!event.data || !event.data.type) return;

  if (event.data.type === 'GET_TILE_CACHE_COUNT') {
    caches
      .open(MAP_TILES_CACHE)
      .then((cache) => cache.keys())
      .then((keys) => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ count: keys.length });
        }
      })
      .catch(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ count: 0 });
        }
      });
  }
});
