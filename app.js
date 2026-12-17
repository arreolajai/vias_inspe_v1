/**
 * INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA — Lógica Principal de Aplicación (ES6+ Puro, Cero Node.js)
 * Módulos: Mapa GIS (Leaflet), Inventario Normativo (SICT/ARTF/AREMA),
 * Editor Canvas de Recuadros (Rojo/Amarillo), Tablero KPIs (Chart.js),
 * Reportes PDF (jsPDF + html2canvas), Respaldos (LZ-String) y Excel (SheetJS).
 */

(function () {
  'use strict';

  const {
    db,
    TRACK_CLASSES,
    NOMINAL_GAUGE,
    parseKmToNumeric,
    formatKm,
    formatGoogleEarthDMS,
    parseGoogleEarthLocation,
    evaluateGeometry,
    evaluateComponentRules,
    recalculateLocationStatus,
    seedDatabaseIfEmpty
  } = window.TrackDB;

  // =========================================================================
  // ESTADO GLOBAL DE LA APLICACIÓN
  // =========================================================================
  const state = {
    currentView: 'home',
    mapHasFitted: false,
    locations: [],
    inventory: [],
    photos: [],
    map: null,
    tileStreet: null,
    tileSatellite: null,
    currentBaseLayer: 'street',
    markersLayer: null,
    corridorLayer: null,
    gpsMarker: null,
    gpsCircle: null,
    lastGps: null,
    mapStatusFilter: 'all',
    mapSearchQuery: '',
    selectedLocationId: null,
    currentDrawerTab: 'geometry',
    photoFilter: 'all',
    charts: {},
    deferredInstallPrompt: null,
    preload: {
      active: false,
      cancelled: false
    },
    pendingBackupImport: null,
    // Estado del Editor Fotográfico Canvas
    editor: {
      photoId: null, // null = nueva foto, número = re-editar existente
      locationId: null,
      imageObj: null,
      originalDataUrl: '',
      boxes: [],
      selectedBoxId: null,
      tool: 'red', // 'red' | 'yellow' | 'select'
      interaction: null, // { type: 'draw'|'move'|'resize', handle?, startX, startY, origBox }
      fileQueue: []
    }
  };

  // =========================================================================
  // UTILIDADES GENERALES Y UI
  // =========================================================================
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function statusLabel(st) {
    if (st === 'critico') return 'Crítico';
    if (st === 'precaucion') return 'Precaución';
    return 'Óptimo';
  }

  function statusBadgeClass(st) {
    if (st === 'critico') return 'badge-critico';
    if (st === 'precaucion') return 'badge-precaucion';
    return 'badge-optimo';
  }

  function showToast(message, type = 'info', durationMs = 3600) {
    const container = $('#toast-container');
    const colors = {
      success: 'bg-emerald-700 border-emerald-500 text-white',
      error: 'bg-red-700 border-red-500 text-white',
      warning: 'bg-amber-600 border-amber-400 text-white',
      info: 'bg-slate-900 border-blue-500 text-white'
    };
    const el = document.createElement('div');
    el.className = `pointer-events-auto px-4 py-3 rounded-xl border-l-4 shadow-xl text-xs font-bold flex items-center justify-between gap-2 transition-all duration-300 ${colors[type] || colors.info}`;
    el.innerHTML = `<span>${escapeHtml(message)}</span>`;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateX(16px)';
      setTimeout(() => el.remove(), 260);
    }, durationMs);
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function todayStr() {
    return new Date().toISOString().slice(0, 10);
  }

  function openModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
    refreshIcons();
  }

  function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
  }

  // =========================================================================
  // CARGA DE DATOS DESDE INDEXEDDB
  // =========================================================================
  async function loadAllData() {
    state.locations = await db.locations.orderBy('kmNumeric').toArray();
    state.inventory = await db.inventory.toArray();
    state.photos = await db.photos.reverse().sortBy('timestamp');

    updateSidebarCounters();
    renderHomeStats();
    renderMapMarkers();
    populateLocationSelects();
    updateBackupStats();
    updateReportPreviewScope();

    if (state.selectedLocationId) {
      const stillExists = state.locations.some((l) => l.id === state.selectedLocationId);
      if (stillExists) {
        await renderLocationDrawer(state.selectedLocationId);
      } else {
        closeLocationDrawer();
      }
    }

    if (state.currentView === 'dashboard') {
      renderDashboard();
    } else if (state.currentView === 'photos') {
      renderGlobalPhotos();
    }
  }

  function updateSidebarCounters() {
    const opt = state.locations.filter((l) => l.status === 'optimo').length;
    const warn = state.locations.filter((l) => l.status === 'precaucion').length;
    const crit = state.locations.filter((l) => l.status === 'critico').length;
    $('#side-count-opt').textContent = opt;
    $('#side-count-warn').textContent = warn;
    $('#side-count-crit').textContent = crit;
  }

  function renderHomeStats() {
    const kpi = computeKPIs(state.locations, state.inventory, state.photos);
    const set = (sel, val) => {
      const el = $(sel);
      if (el) el.textContent = val;
    };
    set('#home-kpi-icv', `${kpi.icv}%`);
    set('#home-kpi-opt', kpi.opt);
    set('#home-kpi-warn', kpi.warn);
    set('#home-kpi-crit', kpi.crit);
    set('#home-kpi-inv', state.inventory.length);
    set('#home-kpi-photos', state.photos.length);
  }

  function populateLocationSelects() {
    // Selector para Fotos globales
    const photoSel = $('#photos-target-location');
    const prevPhotoLoc = photoSel.value;
    photoSel.innerHTML = state.locations.length
      ? state.locations
          .map((l) => `<option value="${l.id}">${escapeHtml(l.km)} — ${escapeHtml(l.linea)} (${statusLabel(l.status)})</option>`)
          .join('')
      : '<option value="">Sin ubicaciones registradas</option>';
    if (prevPhotoLoc && state.locations.some((l) => String(l.id) === prevPhotoLoc)) {
      photoSel.value = prevPhotoLoc;
    }

    // Selector para Reportes PDF
    const repSel = $('#rep-filter-location');
    const prevRepLoc = repSel.value;
    repSel.innerHTML =
      '<option value="all">Todas las ubicaciones</option>' +
      state.locations
        .map((l) => `<option value="${l.id}">${escapeHtml(l.km)} — ${escapeHtml(l.linea)} (${escapeHtml(l.subdivision || l.division)})</option>`)
        .join('');
    if (prevRepLoc && (prevRepLoc === 'all' || state.locations.some((l) => String(l.id) === prevRepLoc))) {
      repSel.value = prevRepLoc;
    }

    // Selectores de ubicación en formularios rápidos (Herrajes, Geometría, Captura Foto)
    const locOptionsHtml = state.locations.length
      ? state.locations
          .map((l) => `<option value="${l.id}">${escapeHtml(l.km)} — ${escapeHtml(l.linea)} (${statusLabel(l.status)})</option>`)
          .join('')
      : '<option value="">Sin ubicaciones registradas</option>';

    ['#comp-location-id', '#geom-location-id', '#quick-photo-location-id'].forEach((selId) => {
      const sel = $(selId);
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = locOptionsHtml;
      if (prev && state.locations.some((l) => String(l.id) === prev)) {
        sel.value = prev;
      }
    });

    // Selector de Líneas para Dashboard
    const lineSel = $('#dash-filter-linea');
    const prevLine = lineSel.value;
    const uniqueLines = [...new Set(state.locations.map((l) => `${l.linea} / ${l.division}`))];
    lineSel.innerHTML =
      '<option value="all">Todas las líneas</option>' +
      uniqueLines.map((ln) => `<option value="${escapeHtml(ln)}">${escapeHtml(ln)}</option>`).join('');
    if (prevLine && (prevLine === 'all' || uniqueLines.includes(prevLine))) {
      lineSel.value = prevLine;
    }
  }

  // =========================================================================
  // TEMA (MODO OSCURO / ALTO CONTRASTE) Y NAVEGACIÓN
  // =========================================================================
  function initTheme() {
    const saved = localStorage.getItem('trackinspect_theme');
    if (saved === 'dark') {
      document.documentElement.classList.add('dark');
    }
    syncThemeUI();
  }

  function toggleTheme() {
    document.documentElement.classList.toggle('dark');
    const isDark = document.documentElement.classList.contains('dark');
    localStorage.setItem('trackinspect_theme', isDark ? 'dark' : 'light');
    syncThemeUI();
    if (state.currentView === 'dashboard') {
      renderDashboard();
    }
  }

  function syncThemeUI() {
    const isDark = document.documentElement.classList.contains('dark');
    const label = $('#theme-label');
    if (label) label.textContent = isDark ? 'Modo Claro (Sol)' : 'Modo Oscuro';
    $$('.theme-icon-moon').forEach((el) => el.classList.toggle('hidden', isDark));
    $$('.theme-icon-sun').forEach((el) => el.classList.toggle('hidden', !isDark));
  }

  function switchView(viewName) {
    state.currentView = viewName;
    $$('.view-section').forEach((sec) => {
      sec.classList.toggle('hidden', sec.id !== `view-${viewName}`);
    });
    $$('.nav-item, .mobile-nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });

    if (viewName === 'home') {
      renderHomeStats();
    } else if (viewName === 'map' && state.map) {
      setTimeout(() => {
        state.map.invalidateSize();
        if (!state.mapHasFitted && state.locations.length) {
          fitMapToAllLocations();
          state.mapHasFitted = true;
        }
      }, 60);
    } else if (viewName === 'dashboard') {
      renderDashboard();
    } else if (viewName === 'photos') {
      renderGlobalPhotos();
    } else if (viewName === 'reports') {
      updateReportPreviewScope();
    } else if (viewName === 'backup') {
      updateBackupStats();
    }
    refreshIcons();
  }

  // =========================================================================
  // MÓDULO 2: MAPA GIS INTERACTIVO (LEAFLET) Y GEOLOCALIZACIÓN
  // =========================================================================
  function initMap() {
    state.map = L.map('map', {
      center: [26.25, -100.85],
      zoom: 8,
      minZoom: 3,
      maxZoom: 19,
      maxBounds: [[-85, -180], [85, 180]],
      maxBoundsViscosity: 0.9,
      zoomControl: true
    });

    // Capa Calle: Esri World Street Map (maxNativeZoom: 17 evita teselas "Map data not yet available" al acercar)
    state.tileStreet = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      {
        maxNativeZoom: 17,
        maxZoom: 19,
        noWrap: true,
        crossOrigin: true,
        attribution: '&copy; Esri &mdash; World Street Map',
        className: 'osm-dark-tiles'
      }
    );

    // Capa Satélite: Esri World Imagery (maxNativeZoom: 17 garantiza imagen continua incluso al zoom 19)
    state.tileSatellite = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      {
        maxNativeZoom: 17,
        maxZoom: 19,
        noWrap: true,
        crossOrigin: true,
        attribution: '&copy; Esri World Imagery'
      }
    );

    state.tileStreet.on('load', () => setTimeout(updateTileCacheBadge, 250));
    state.tileSatellite.on('load', () => setTimeout(updateTileCacheBadge, 250));
    state.tileStreet.addTo(state.map);
    state.corridorLayer = L.layerGroup().addTo(state.map);
    state.markersLayer = L.layerGroup().addTo(state.map);

    // Al hacer clic en cualquier punto del mapa, permitir registrar ubicación
    state.map.on('click', (e) => {
      const lat = e.latlng.lat.toFixed(6);
      const lon = e.latlng.lng.toFixed(6);
      const popupContent = `
        <div style="min-width:190px;font-family:Inter,sans-serif;">
          <div style="font-weight:800;font-size:12px;color:#0f172a;margin-bottom:4px;">Nuevo Punto Ferroviario</div>
          <div style="font-family:monospace;font-size:11px;color:#475569;margin-bottom:8px;">${lat}, ${lon}</div>
          <button id="popup-btn-create-loc" style="width:100%;background:#2563eb;color:#fff;border:none;border-radius:8px;padding:7px 10px;font-weight:700;font-size:12px;cursor:pointer;">
            + Registrar Ubicación Aquí
          </button>
        </div>
      `;
      const popup = L.popup()
        .setLatLng(e.latlng)
        .setContent(popupContent)
        .openOn(state.map);

      setTimeout(() => {
        const btn = document.getElementById('popup-btn-create-loc');
        if (btn) {
          btn.onclick = () => {
            state.map.closePopup(popup);
            openLocationModal(null, { lat: Number(lat), lon: Number(lon) });
          };
        }
      }, 20);
    });
  }

  function setMapBaseLayer(layerName) {
    state.currentBaseLayer = layerName;
    if (layerName === 'satellite') {
      if (state.map.hasLayer(state.tileStreet)) state.map.removeLayer(state.tileStreet);
      state.tileSatellite.addTo(state.map);
      $('#btn-layer-satellite').className = 'px-2.5 py-1 rounded-md bg-blue-600 text-white shadow-sm flex items-center gap-1';
      $('#btn-layer-street').className = 'px-2.5 py-1 rounded-md text-slate-600 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-slate-700 flex items-center gap-1';
    } else {
      if (state.map.hasLayer(state.tileSatellite)) state.map.removeLayer(state.tileSatellite);
      state.tileStreet.addTo(state.map);
      $('#btn-layer-street').className = 'px-2.5 py-1 rounded-md bg-blue-600 text-white shadow-sm flex items-center gap-1';
      $('#btn-layer-satellite').className = 'px-2.5 py-1 rounded-md text-slate-600 dark:text-slate-300 hover:bg-white/70 dark:hover:bg-slate-700 flex items-center gap-1';
    }
  }

  function renderMapMarkers() {
    if (!state.map || !state.markersLayer) return;
    state.markersLayer.clearLayers();
    state.corridorLayer.clearLayers();

    const q = state.mapSearchQuery.trim().toLowerCase();
    const filtered = state.locations.filter((loc) => {
      if (state.mapStatusFilter !== 'all' && loc.status !== state.mapStatusFilter) return false;
      if (q) {
        const hay = `${loc.km} ${loc.linea} ${loc.division} ${loc.subdivision} ${loc.trazado}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Trazar línea ferroviaria por cada Línea ordenando por KM
    const byLine = {};
    filtered.forEach((l) => {
      const key = `${l.linea}|${l.division}`;
      if (!byLine[key]) byLine[key] = [];
      byLine[key].push(l);
    });
    Object.values(byLine).forEach((pts) => {
      if (pts.length >= 2) {
        const sorted = pts.slice().sort((a, b) => a.kmNumeric - b.kmNumeric);
        const latlngs = sorted.map((p) => [p.lat, p.lon]);
        L.polyline(latlngs, {
          color: '#1e293b',
          weight: 5,
          opacity: 0.75
        }).addTo(state.corridorLayer);
        L.polyline(latlngs, {
          color: '#f8fafc',
          weight: 2,
          dashArray: '8, 8',
          opacity: 0.9
        }).addTo(state.corridorLayer);
      }
    });

    // Renderizar Pines de Color
    filtered.forEach((loc) => {
      const icon = L.divIcon({
        className: 'track-pin-wrapper',
        html: `
          <div class="track-pin">
            <div class="track-pin-badge">${escapeHtml(loc.km)}</div>
            <div class="track-pin-dot ${loc.status}"></div>
          </div>
        `,
        iconSize: [0, 0],
        iconAnchor: [0, 0]
      });

      const marker = L.marker([loc.lat, loc.lon], { icon }).addTo(state.markersLayer);
      marker.on('click', (ev) => {
        L.DomEvent.stopPropagation(ev);
        openLocationDrawer(loc.id);
      });
    });
  }

  function isValidLatLon(lat, lon) {
    const la = Number(lat);
    const lo = Number(lon);
    return !isNaN(la) && !isNaN(lo) && Math.abs(la) <= 85 && Math.abs(lo) <= 180;
  }

  function fitMapToAllLocations() {
    if (!state.map || !state.locations.length) return;
    const validLocs = state.locations.filter((l) => isValidLatLon(l.lat, l.lon));
    if (!validLocs.length) {
      state.map.setView([26.25, -100.85], 8);
      showToast('Hay ubicaciones con coordenadas fuera de rango (Lat debe estar entre -85 y 85). Edítalas para verlas en el mapa.', 'warning', 6000);
      return;
    }
    if (validLocs.length === 1) {
      state.map.setView([validLocs[0].lat, validLocs[0].lon], 14);
      return;
    }
    const bounds = L.latLngBounds(validLocs.map((l) => [l.lat, l.lon]));
    state.map.fitBounds(bounds, { padding: [55, 55], maxZoom: 15 });
  }

  function focusLocationOnMap(locationId, drawerTab = 'geometry') {
    const loc = state.locations.find((l) => l.id === locationId);
    if (!loc) return;
    state.mapHasFitted = true;
    switchView('map');
    setTimeout(() => {
      state.map.invalidateSize();
      if (isValidLatLon(loc.lat, loc.lon)) {
        state.map.setView([loc.lat, loc.lon], 15, { animate: true });
      } else {
        state.map.setView([26.25, -100.85], 8);
        showToast(`Coordenada inválida en ${loc.km} (Lat: ${loc.lat}, Lon: ${loc.lon}). Haz clic en el lápiz para corregirla.`, 'warning', 6000);
      }
      openLocationDrawer(loc.id, drawerTab);
    }, 100);
  }

  function locateUserGPS(silent = false) {
    if (!navigator.geolocation) {
      if (!silent) showToast('Geolocalización no soportada en este dispositivo.', 'warning');
      return;
    }
    if (!silent) showToast('Obteniendo señal GPS de alta precisión...', 'info');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        state.lastGps = { lat: latitude, lon: longitude, accuracy: Math.round(accuracy) };

        if (state.gpsMarker) state.map.removeLayer(state.gpsMarker);
        if (state.gpsCircle) state.map.removeLayer(state.gpsCircle);

        state.gpsCircle = L.circle([latitude, longitude], {
          radius: accuracy,
          color: '#2563eb',
          fillColor: '#3b82f6',
          fillOpacity: 0.14,
          weight: 1.5
        }).addTo(state.map);

        state.gpsMarker = L.marker([latitude, longitude], {
          icon: L.divIcon({
            className: '',
            html: '<div class="gps-pulse-dot"></div>',
            iconSize: [18, 18],
            iconAnchor: [9, 9]
          })
        }).addTo(state.map);

        state.map.setView([latitude, longitude], 15, { animate: true });

        $('#gps-status-card').classList.remove('hidden');
        $('#gps-coords-text').textContent = `Lat: ${latitude.toFixed(6)}, Lon: ${longitude.toFixed(6)}`;
        $('#gps-accuracy-text').textContent = `Precisión GPS: ±${Math.round(accuracy)} m`;
        showToast(`GPS fijado (±${Math.round(accuracy)} m)`, 'success');
      },
      (err) => {
        if (!silent) {
          showToast(`No se pudo obtener GPS (${err.message}). Puedes hacer clic directo en el mapa.`, 'warning');
        }
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
    );
  }

  // =========================================================================
  // DRAWER LATERAL / MODAL DE UBICACIÓN SELECCIONADA
  // =========================================================================
  async function openLocationDrawer(locationId, tab = 'geometry') {
    state.selectedLocationId = locationId;
    state.currentDrawerTab = tab;
    $('#location-drawer').classList.remove('hidden');
    await renderLocationDrawer(locationId);
    switchDrawerTab(tab);
  }

  function closeLocationDrawer() {
    state.selectedLocationId = null;
    $('#location-drawer').classList.add('hidden');
  }

  function switchDrawerTab(tab) {
    state.currentDrawerTab = tab;
    $$('.drawer-tab-btn').forEach((btn) => {
      const isActive = btn.dataset.drawerTab === tab;
      btn.className = isActive
        ? 'drawer-tab-btn py-1.5 rounded-lg bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
        : 'drawer-tab-btn py-1.5 rounded-lg text-slate-600 dark:text-slate-400';
    });
    $$('.drawer-tab-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.id !== `drawer-tab-${tab}`);
    });
  }

  async function renderLocationDrawer(locationId) {
    const loc = state.locations.find((l) => l.id === locationId);
    if (!loc) return;

    const invItems = state.inventory.filter((i) => i.locationId === locationId);
    const locPhotos = state.photos.filter((p) => p.locationId === locationId);
    const geom = evaluateGeometry(loc.escantillon, loc.peralte, loc.alabeo, loc.claseVia);

    // Header
    $('#drawer-km').textContent = loc.km;
    const badge = $('#drawer-status-badge');
    badge.textContent = statusLabel(loc.status);
    badge.className = `px-2.5 py-0.5 rounded-full text-xs font-extrabold uppercase tracking-wide ${statusBadgeClass(loc.status)}`;
    $('#drawer-subtitle').textContent = `${loc.linea} • ${loc.division}${loc.subdivision ? ' • ' + loc.subdivision : ''}`;
    const dmsText = loc.locationDMS || formatGoogleEarthDMS(loc.lat, loc.lon);
    const elevText = loc.elevation !== undefined && loc.elevation !== null && loc.elevation !== '' ? ` • Elev: ${loc.elevation} m` : '';
    const precText = loc.precision ? ` (±${loc.precision} m)` : '';
    $('#drawer-coords').innerHTML = `
      <span class="block text-emerald-700 dark:text-emerald-400 font-bold">Location (Google Earth): ${escapeHtml(dmsText)}</span>
      <span class="block">Decimal: ${Number(loc.lat).toFixed(6)}, ${Number(loc.lon).toFixed(6)}${escapeHtml(precText)}${escapeHtml(elevText)}</span>
    `;
    $('#drawer-inv-count').textContent = `(${invItems.length})`;
    $('#drawer-photo-count').textContent = `(${locPhotos.length})`;

    // Tab 1: Geometría
    const diff = Number(loc.escantillon) - NOMINAL_GAUGE;
    $('#drawer-val-gauge').textContent = `${loc.escantillon} mm`;
    $('#drawer-diff-gauge').textContent = `Desv: ${diff >= 0 ? '+' : ''}${diff} mm`;
    $('#drawer-diff-gauge').className =
      Math.abs(diff) >= 12 || loc.escantillon < 1422 || loc.escantillon > 1460
        ? 'text-[11px] font-extrabold text-red-600 dark:text-red-400'
        : 'text-[11px] font-bold text-emerald-600 dark:text-emerald-400';
    $('#drawer-val-peralte').textContent = `${loc.peralte || 0} mm`;
    $('#drawer-val-alabeo').textContent = `${loc.alabeo || 0} mm`;

    // Alertas normativas combinadas (geometría + componentes)
    const alertsHtml = [];
    geom.alerts.forEach((a) => {
      const isCrit = a.level === 'critico';
      alertsHtml.push(`
        <div class="p-2.5 rounded-xl border-l-4 text-xs font-semibold ${
          isCrit
            ? 'bg-red-50 dark:bg-red-950/40 border-red-600 text-red-900 dark:text-red-200'
            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-500 text-amber-900 dark:text-amber-200'
        }">
          <span class="font-extrabold uppercase">${isCrit ? '🔴 Alerta Crítica' : '🟡 Precaución'} (${escapeHtml(a.field)}):</span> ${escapeHtml(a.message)}
        </div>
      `);
    });

    invItems.forEach((it) => {
      const compEval = evaluateComponentRules(it.categoria, it.detalles, it.estado);
      compEval.alerts.forEach((msg) => {
        const isCrit = compEval.estado === 'critico';
        alertsHtml.push(`
          <div class="p-2.5 rounded-xl border-l-4 text-xs font-semibold ${
            isCrit
              ? 'bg-red-50 dark:bg-red-950/40 border-red-600 text-red-900 dark:text-red-200'
              : 'bg-amber-50 dark:bg-amber-950/40 border-amber-500 text-amber-900 dark:text-amber-200'
          }">
            <span class="font-extrabold uppercase">${isCrit ? '🔴' : '🟡'} ${escapeHtml(it.categoria)}:</span> ${escapeHtml(msg)}
          </div>
        `);
      });
    });

    $('#drawer-normative-alerts').innerHTML = alertsHtml.length
      ? alertsHtml.join('')
      : `<div class="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-xs font-bold">🟢 Todos los parámetros geométricos y herrajes se encuentran dentro de tolerancia SICT / AREMA.</div>`;

    $('#drawer-clase').textContent = `${geom.classInfo.label} (Tol. ${geom.classInfo.gaugeMin}–${geom.classInfo.gaugeMax} mm)`;
    $('#drawer-trazado').textContent = loc.trazado;
    $('#drawer-vmax').textContent = `${geom.classInfo.maxCargaKmh} km/h (Pasaj. ${geom.classInfo.maxPasajKmh})`;
    $('#drawer-fecha').textContent = loc.inspeccionFecha || 'N/A';
    $('#drawer-inspector').textContent = loc.inspector || 'Sin asignar';
    $('#drawer-notas').textContent = loc.notasGenerales || 'Sin notas generales registradas.';

    // Tab 2: Inventario
    const invList = $('#drawer-inventory-list');
    if (!invItems.length) {
      invList.innerHTML = `<div class="p-6 text-center rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500">No hay herrajes o componentes registrados en este punto. Haz clic en <strong>Agregar Componente</strong>.</div>`;
    } else {
      invList.innerHTML = invItems
        .map((item) => {
          const specs = formatComponentSpecs(item.categoria, item.detalles);
          return `
            <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/60 space-y-1.5">
              <div class="flex items-start justify-between gap-2">
                <div>
                  <div class="flex items-center gap-2">
                    <span class="font-extrabold text-xs text-slate-900 dark:text-white">${escapeHtml(item.categoria)}</span>
                    <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase ${statusBadgeClass(item.estado)}">${statusLabel(item.estado)}</span>
                  </div>
                  <div class="text-[11px] font-mono-tech text-slate-500">ID: ${escapeHtml(item.piezaId || 'N/A')} • Fab: ${escapeHtml(item.fabricante || 'N/A')} • Cant: ${item.cantidad || 1}</div>
                </div>
                <div class="flex items-center gap-1 shrink-0">
                  <button onclick="window.TrackApp.editComponent(${item.id})" class="p-1.5 rounded-lg bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 hover:text-blue-600" title="Editar"><i data-lucide="pencil" class="w-3.5 h-3.5"></i></button>
                  <button onclick="window.TrackApp.deleteComponent(${item.id})" class="p-1.5 rounded-lg bg-white dark:bg-slate-700 border border-slate-200 dark:border-slate-600 text-red-600" title="Eliminar"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
                </div>
              </div>
              <div class="text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed">${specs}</div>
              ${item.notas ? `<div class="text-[11px] italic text-slate-500 dark:text-slate-400 border-t border-slate-200 dark:border-slate-700 pt-1">${escapeHtml(item.notas)}</div>` : ''}
            </div>
          `;
        })
        .join('');
    }

    // Tab 3: Fotos y Notas
    const photosList = $('#drawer-photos-list');
    if (!locPhotos.length) {
      photosList.innerHTML = `<div class="p-6 text-center rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500">Sin fotografías aún. Toma una foto con la cámara o súbela desde galería para anotar recuadros rojos o amarillos.</div>`;
    } else {
      photosList.innerHTML = locPhotos.map((p) => renderPhotoCardHtml(p, loc, true)).join('');
    }

    refreshIcons();
  }

  function formatComponentSpecs(cat, d) {
    if (!d) return '';
    if (cat === 'Riel') {
      return `<strong>Calibre:</strong> ${escapeHtml(d.calibre)} • <strong>Unión:</strong> ${escapeHtml(d.tipoUnion)} • <strong>Desgaste V/L:</strong> ${d.desgasteVertical || 0} / ${d.desgasteLateral || 0} mm • <strong>Defecto:</strong> ${escapeHtml(d.defectosSuperficiales || 'Ninguno')}`;
    }
    if (cat === 'Durmiente') {
      return `<strong>Material:</strong> ${escapeHtml(d.material)} • <strong>Espaciamiento:</strong> ${d.espaciamientoCm || 60} cm • <strong>Defectuosos consecutivos:</strong> <strong class="${Number(d.defectuososConsecutivos) >= 2 ? 'text-red-600 dark:text-red-400' : ''}">${d.defectuososConsecutivos || 0}</strong>`;
    }
    if (cat === 'Sujecion') {
      return `<strong>Tipo:</strong> ${escapeHtml(d.tipoFijacion)} (${escapeHtml(d.modelo)}) • <strong>Aisladores:</strong> ${escapeHtml(d.aisladores)} • <strong>Faltantes/flojas:</strong> <strong>${d.porcentajeFaltantes || 0}%</strong>`;
    }
    if (cat === 'Balasto') {
      return `<strong>Roca:</strong> ${escapeHtml(d.tipoRoca)} (${escapeHtml(d.granulometria)}) • <strong>Espesor:</strong> ${d.espesorCm || 30} cm • <strong>Finos:</strong> ${escapeHtml(d.contaminacion)} • <strong>Drenaje:</strong> ${escapeHtml(d.drenaje)} • <strong>Bombeo lodo:</strong> ${escapeHtml(d.bombeoLodo)}`;
    }
    if (cat === 'Cambio') {
      return `<strong>Cambio:</strong> ${escapeHtml(d.numeroCambio)} • <strong>Agujas:</strong> ${escapeHtml(d.estadoAgujas)} • <strong>Sapo:</strong> ${escapeHtml(d.sapoCorazon)} • <strong>Contrarrieles:</strong> ${escapeHtml(d.contrarrieles)} • <strong>Mecanismo:</strong> ${escapeHtml(d.mecanismo)}`;
    }
    return '';
  }

  function renderPhotoCardHtml(photo, loc, compact = false) {
    const redCount = (photo.boxes || []).filter((b) => b.color === 'red').length;
    const yellowCount = (photo.boxes || []).filter((b) => b.color === 'yellow').length;
    return `
      <div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden shadow-sm">
        <div class="relative group cursor-pointer bg-slate-950" onclick="window.TrackApp.viewPhoto(${photo.id})">
          <img src="${photo.annotatedDataUrl || photo.originalDataUrl}" alt="Evidencia" class="w-full ${compact ? 'h-44' : 'h-52'} object-cover" />
          <div class="absolute top-2 left-2 flex items-center gap-1.5">
            <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase shadow ${statusBadgeClass(photo.severidad)}">${statusLabel(photo.severidad)}</span>
            ${redCount ? `<span class="px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px] font-bold">🔴 ${redCount}</span>` : ''}
            ${yellowCount ? `<span class="px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 text-[10px] font-bold">🟡 ${yellowCount}</span>` : ''}
          </div>
          ${!compact && loc ? `<div class="absolute bottom-2 left-2 px-2 py-0.5 rounded bg-slate-900/90 text-white font-mono-tech text-[10px] font-bold">${escapeHtml(loc.km)} • ${escapeHtml(loc.linea)}</div>` : ''}
        </div>
        <div class="p-3 text-xs space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <span class="font-extrabold text-slate-900 dark:text-white truncate">${escapeHtml(photo.componentLabel || 'Inspección general')}</span>
            <span class="text-[10px] font-mono-tech text-slate-400 shrink-0">${(photo.timestamp || '').slice(0, 10)}</span>
          </div>
          <p class="text-slate-700 dark:text-slate-300 line-clamp-2"><strong>Hallazgo:</strong> ${escapeHtml(photo.hallazgo || 'Sin descripción')}</p>
          ${photo.accionCorrectiva ? `<p class="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-1"><strong>Acción:</strong> ${escapeHtml(photo.accionCorrectiva)}</p>` : ''}
          <div class="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-slate-800">
            <span class="text-[10px] text-slate-500 truncate">${escapeHtml(photo.responsable || 'Sin responsable')}</span>
            <div class="flex items-center gap-1.5">
              <button onclick="window.TrackApp.reeditPhoto(${photo.id})" class="px-2 py-1 rounded-md bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-[11px] font-bold">Recuadros</button>
              ${!compact && loc ? `<button onclick="window.TrackApp.focusLocation(${loc.id})" class="px-2 py-1 rounded-md bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 text-[11px] font-bold">Mapa</button>` : ''}
              <button onclick="window.TrackApp.deletePhoto(${photo.id})" class="p-1 rounded-md text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40" title="Eliminar"><i data-lucide="trash-2" class="w-3.5 h-3.5"></i></button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // =========================================================================
  // MÓDULO 3: FORMULARIOS DE UBICACIÓN E INVENTARIO NORMATIVO
  // =========================================================================
  function syncGoogleEarthFromLatLon() {
    const lat = parseFloat($('#loc-lat').value);
    const lon = parseFloat($('#loc-lon').value);
    const geInput = $('#loc-google-earth');
    const geStatus = $('#loc-ge-status');
    if (!isNaN(lat) && !isNaN(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      const dms = formatGoogleEarthDMS(lat, lon);
      geInput.value = dms;
      geStatus.className = 'text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 mt-1';
      geStatus.textContent = `✓ Sincronizado: ${dms} ↔ (${lat.toFixed(6)}, ${lon.toFixed(6)})`;
    }
  }

  function syncLatLonFromGoogleEarth() {
    const raw = $('#loc-google-earth').value.trim();
    const geStatus = $('#loc-ge-status');
    if (!raw) {
      geStatus.className = 'text-[11px] text-slate-500 dark:text-slate-400 mt-1';
      geStatus.textContent = 'Pega el campo "Location" de Google Earth (DMS) o edita Latitud y Longitud decimales.';
      return;
    }
    const parsed = parseGoogleEarthLocation(raw);
    if (parsed) {
      $('#loc-lat').value = parsed.lat.toFixed(6);
      $('#loc-lon').value = parsed.lon.toFixed(6);
      geStatus.className = 'text-[11px] font-bold text-emerald-700 dark:text-emerald-400 mt-1';
      geStatus.textContent = `✓ Coordenada Google Earth reconocida → Lat: ${parsed.lat.toFixed(6)}, Lon: ${parsed.lon.toFixed(6)}`;
    } else {
      geStatus.className = 'text-[11px] font-semibold text-amber-700 dark:text-amber-400 mt-1';
      geStatus.textContent = 'Formato esperado: 26°54\'57.12"N 101°27\'44.74"W (o grados decimales)';
    }
  }

  function openLocationModal(locationId = null, presetCoords = null) {
    const form = $('#form-location');
    form.reset();

    if (locationId) {
      const loc = state.locations.find((l) => l.id === locationId);
      if (!loc) return;
      $('#modal-loc-title').textContent = `Editar Ubicación — ${loc.km}`;
      $('#loc-id').value = loc.id;
      $('#loc-linea').value = loc.linea || '';
      $('#loc-division').value = loc.division || '';
      $('#loc-subdivision').value = loc.subdivision || '';
      $('#loc-km').value = loc.km || '';
      $('#loc-clase').value = loc.claseVia || 4;
      $('#loc-trazado').value = loc.trazado || 'Tangente';
      $('#loc-lat').value = loc.lat;
      $('#loc-lon').value = loc.lon;
      $('#loc-google-earth').value = loc.locationDMS || formatGoogleEarthDMS(loc.lat, loc.lon);
      $('#loc-precision').value = loc.precision ?? '';
      $('#loc-elevation').value = loc.elevation ?? '';
      $('#loc-escantillon').value = loc.escantillon ?? 1435;
      $('#loc-peralte').value = loc.peralte ?? 0;
      $('#loc-alabeo').value = loc.alabeo ?? 0;
      $('#loc-inspector').value = loc.inspector || '';
      $('#loc-fecha').value = loc.inspeccionFecha || todayStr();
      $('#loc-notas').value = loc.notasGenerales || '';
    } else {
      $('#modal-loc-title').textContent = 'Registrar Nueva Ubicación Ferroviaria';
      $('#loc-id').value = '';
      $('#loc-linea').value = 'Línea M';
      $('#loc-division').value = 'División Norte';
      $('#loc-subdivision').value = 'Subdiv. Monterrey';
      $('#loc-km').value = 'KM 042+000';
      $('#loc-clase').value = '4';
      $('#loc-trazado').value = 'Tangente';
      const center = presetCoords || (state.map ? { lat: state.map.getCenter().lat, lon: state.map.getCenter().lng } : { lat: 25.60, lon: -100.55 });
      $('#loc-lat').value = Number(center.lat).toFixed(6);
      $('#loc-lon').value = Number(center.lon).toFixed(6);
      $('#loc-google-earth').value = formatGoogleEarthDMS(center.lat, center.lon);
      $('#loc-precision').value = state.lastGps ? state.lastGps.accuracy : '';
      $('#loc-elevation').value = '';
      $('#loc-escantillon').value = 1435;
      $('#loc-peralte').value = 0;
      $('#loc-alabeo').value = 2;
      $('#loc-inspector').value = 'Ing. Carlos Mendoza';
      $('#loc-fecha').value = todayStr();
    }

    syncGoogleEarthFromLatLon();
    updateLocationGeometryLiveAlert();
    openModal('modal-location');
  }

  function updateLocationGeometryLiveAlert() {
    const gauge = Number($('#loc-escantillon').value);
    const peralte = Number($('#loc-peralte').value);
    const alabeo = Number($('#loc-alabeo').value);
    const clase = Number($('#loc-clase').value);
    const res = evaluateGeometry(gauge, peralte, alabeo, clase);
    const box = $('#loc-geometry-live-alert');

    if (res.alerts.length === 0) {
      box.innerHTML = `<div class="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 font-bold">🟢 Geometría dentro de norma para ${res.classInfo.label} (Tol. trocha ${res.classInfo.gaugeMin}–${res.classInfo.gaugeMax} mm).</div>`;
    } else {
      box.innerHTML = res.alerts
        .map(
          (a) => `<div class="p-2 mb-1 rounded-lg font-bold ${
            a.level === 'critico'
              ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
              : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
          }">${a.level === 'critico' ? '🔴' : '🟡'} ${escapeHtml(a.message)}</div>`
        )
        .join('');
    }
  }

  async function saveLocationForm(e) {
    e.preventDefault();
    const idRaw = $('#loc-id').value;
    const kmFormatted = formatKm($('#loc-km').value);
    const kmNum = parseKmToNumeric(kmFormatted);
    const escantillon = Number($('#loc-escantillon').value);
    const peralte = Number($('#loc-peralte').value || 0);
    const alabeo = Number($('#loc-alabeo').value || 0);
    const claseVia = Number($('#loc-clase').value);
    const geom = evaluateGeometry(escantillon, peralte, alabeo, claseVia);

    // Si el usuario pegó una coordenada en Google Earth DMS, asegurar conversión final antes de guardar
    const geRaw = $('#loc-google-earth').value.trim();
    const geParsed = geRaw ? parseGoogleEarthLocation(geRaw) : null;
    let finalLat = geParsed ? geParsed.lat : Number($('#loc-lat').value);
    let finalLon = geParsed ? geParsed.lon : Number($('#loc-lon').value);

    // Si Latitud y Longitud fueron invertidas accidentalmente (ej. Lat = -101.46, Lon = 26.91), advertir
    if (!isValidLatLon(finalLat, finalLon)) {
      if (isValidLatLon(finalLon, finalLat)) {
        showToast('Parece que Latitud y Longitud están invertidas. Corrigiendo automáticamente...', 'warning', 4500);
        const tmp = finalLat;
        finalLat = finalLon;
        finalLon = tmp;
      } else {
        showToast('Coordenadas fuera de rango: Latitud debe estar entre -85 y 85, y Longitud entre -180 y 180.', 'error', 5500);
        return;
      }
    }

    const finalDMS = geParsed ? geParsed.dms : formatGoogleEarthDMS(finalLat, finalLon);
    const precInput = $('#loc-precision').value;
    const elevInput = $('#loc-elevation').value;

    const record = {
      code: `${($('#loc-linea').value || 'LN').slice(0, 3).toUpperCase()}-${kmFormatted.replace(/[^\d]/g, '')}`,
      linea: $('#loc-linea').value.trim(),
      division: $('#loc-division').value.trim(),
      subdivision: $('#loc-subdivision').value.trim(),
      km: kmFormatted,
      kmNumeric: kmNum,
      claseVia,
      trazado: $('#loc-trazado').value,
      lat: finalLat,
      lon: finalLon,
      locationDMS: finalDMS,
      precision: precInput !== '' ? Number(precInput) : state.lastGps ? state.lastGps.accuracy : 3.5,
      elevation: elevInput !== '' ? Number(elevInput) : null,
      status: geom.status,
      escantillon,
      peralte,
      alabeo,
      inspeccionFecha: $('#loc-fecha').value || todayStr(),
      inspector: $('#loc-inspector').value.trim(),
      notasGenerales: $('#loc-notas').value.trim(),
      updatedAt: new Date().toISOString()
    };

    let savedId;
    if (idRaw) {
      savedId = Number(idRaw);
      await db.locations.update(savedId, record);
      await recalculateLocationStatus(savedId);
      showToast(`Ubicación ${kmFormatted} actualizada correctamente.`, 'success');
    } else {
      record.createdAt = new Date().toISOString();
      savedId = await db.locations.add(record);
      await db.inspections.add({
        locationId: savedId,
        fecha: record.inspeccionFecha,
        inspector: record.inspector,
        statusResult: record.status,
        escantillon,
        peralte,
        alabeo,
        resumen: record.notasGenerales
      });
      showToast(`Ubicación ${kmFormatted} registrada en IndexedDB.`, 'success');
    }

    const action = (e.submitter && e.submitter.dataset.saveAction) || 'map';
    await loadAllData();

    if (action === 'another') {
      openLocationModal(null);
      showToast(`Ubicación ${kmFormatted} guardada. Puedes capturar el siguiente punto.`, 'info');
    } else {
      closeModal('modal-location');
      focusLocationOnMap(savedId, 'geometry');
    }
  }

  // --- FORMULARIO 2: INSPECCIÓN GEOMÉTRICA RÁPIDA ---
  function openGeometryModal(locationId = null) {
    if (!state.locations.length) {
      showToast('Primero registra al menos una ubicación ferroviaria.', 'warning');
      openLocationModal(null);
      return;
    }
    populateLocationSelects();
    const targetId = locationId || state.selectedLocationId || state.locations[0].id;
    $('#geom-location-id').value = String(targetId);
    loadGeometryModalFieldsForSelectedLocation();
    openModal('modal-geometry');
  }

  function loadGeometryModalFieldsForSelectedLocation() {
    const locId = Number($('#geom-location-id').value);
    const loc = state.locations.find((l) => l.id === locId);
    if (!loc) return;
    const cls = TRACK_CLASSES[Number(loc.claseVia)] || TRACK_CLASSES[4];
    $('#geom-class-info').textContent = `${cls.label} • Tol. ${cls.gaugeMin}–${cls.gaugeMax} mm`;
    $('#geom-escantillon').value = loc.escantillon ?? 1435;
    $('#geom-peralte').value = loc.peralte ?? 0;
    $('#geom-alabeo').value = loc.alabeo ?? 0;
    $('#geom-inspector').value = loc.inspector || 'Ing. Carlos Mendoza';
    $('#geom-fecha').value = todayStr();
    $('#geom-notas').value = '';
    updateGeometryModalLiveAlert();
  }

  function updateGeometryModalLiveAlert() {
    const locId = Number($('#geom-location-id').value);
    const loc = state.locations.find((l) => l.id === locId);
    const clase = loc ? loc.claseVia : 4;
    const res = evaluateGeometry(
      Number($('#geom-escantillon').value),
      Number($('#geom-peralte').value),
      Number($('#geom-alabeo').value),
      clase
    );
    const box = $('#geom-live-alert');
    if (!res.alerts.length) {
      box.innerHTML = `<div class="p-2 rounded-lg bg-emerald-100 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 font-bold">🟢 Geometría dentro de tolerancia para ${res.classInfo.label} (${res.classInfo.gaugeMin}–${res.classInfo.gaugeMax} mm).</div>`;
    } else {
      box.innerHTML = res.alerts
        .map(
          (a) => `<div class="p-2 mb-1 rounded-lg font-bold ${
            a.level === 'critico'
              ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
              : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
          }">${a.level === 'critico' ? '🔴' : '🟡'} ${escapeHtml(a.message)}</div>`
        )
        .join('');
    }
  }

  async function saveGeometryForm(e) {
    e.preventDefault();
    const locationId = Number($('#geom-location-id').value);
    const loc = state.locations.find((l) => l.id === locationId);
    if (!loc) return;

    const escantillon = Number($('#geom-escantillon').value);
    const peralte = Number($('#geom-peralte').value || 0);
    const alabeo = Number($('#geom-alabeo').value || 0);
    const inspector = $('#geom-inspector').value.trim();
    const fecha = $('#geom-fecha').value || todayStr();
    const notas = $('#geom-notas').value.trim();
    const geom = evaluateGeometry(escantillon, peralte, alabeo, loc.claseVia);

    await db.locations.update(locationId, {
      escantillon,
      peralte,
      alabeo,
      inspector: inspector || loc.inspector,
      inspeccionFecha: fecha,
      notasGenerales: notas || loc.notasGenerales,
      updatedAt: new Date().toISOString()
    });

    await db.inspections.add({
      locationId,
      fecha,
      inspector,
      statusResult: geom.status,
      escantillon,
      peralte,
      alabeo,
      resumen: notas || `Inspección geométrica: Escantillón ${escantillon} mm, Peralte ${peralte} mm, Alabeo ${alabeo} mm.`
    });

    await recalculateLocationStatus(locationId);
    await loadAllData();

    const action = (e.submitter && e.submitter.dataset.saveAction) || 'map';
    if (action === 'another') {
      // Avanzar al siguiente punto KM si existe para agilizar el recorrido
      const idx = state.locations.findIndex((l) => l.id === locationId);
      const nextLoc = state.locations[(idx + 1) % state.locations.length];
      if (nextLoc) $('#geom-location-id').value = String(nextLoc.id);
      loadGeometryModalFieldsForSelectedLocation();
      showToast(`Geometría de ${loc.km} guardada. Siguiente punto listo.`, 'success');
    } else {
      closeModal('modal-geometry');
      focusLocationOnMap(locationId, 'geometry');
      showToast(`Inspección geométrica de ${loc.km} guardada en IndexedDB.`, 'success');
    }
  }

  // --- FORMULARIO 4: CAPTURA FOTOGRÁFICA RÁPIDA ---
  function openQuickPhotoModal(locationId = null) {
    if (!state.locations.length) {
      showToast('Primero registra al menos una ubicación ferroviaria.', 'warning');
      openLocationModal(null);
      return;
    }
    populateLocationSelects();
    const targetId = locationId || state.selectedLocationId || state.locations[0].id;
    $('#quick-photo-location-id').value = String(targetId);
    openModal('modal-quick-photo');
  }

  // --- ACCESO RÁPIDO A LOS 4 FORMULARIOS (HOME Y FAB FLOTANTE) ---
  function toggleFabMenu(forceState = null) {
    const menu = $('#fab-menu');
    const btn = $('#fab-toggle');
    if (!menu || !btn) return;
    const isHidden = menu.classList.contains('hidden');
    const shouldOpen = forceState !== null ? forceState : isHidden;
    menu.classList.toggle('hidden', !shouldOpen);
    menu.classList.toggle('flex', shouldOpen);
    btn.style.transform = shouldOpen ? 'rotate(45deg)' : 'rotate(0deg)';
  }

  function openQuickForm(formType) {
    toggleFabMenu(false);
    if (formType === 'location') {
      openLocationModal(null);
    } else if (formType === 'geometry') {
      openGeometryModal();
    } else if (formType === 'component') {
      if (!state.locations.length) {
        showToast('Primero registra al menos una ubicación ferroviaria.', 'warning');
        openLocationModal(null);
        return;
      }
      openComponentModal(state.selectedLocationId || state.locations[0].id, null);
    } else if (formType === 'photo') {
      openQuickPhotoModal();
    }
  }

  async function deleteLocation(locationId) {
    const loc = state.locations.find((l) => l.id === locationId);
    if (!loc) return;
    if (!confirm(`¿Eliminar permanentemente la ubicación ${loc.km} junto con su inventario y fotografías?`)) return;

    await db.transaction('rw', db.locations, db.inventory, db.photos, db.inspections, async () => {
      await db.inventory.where('locationId').equals(locationId).delete();
      await db.photos.where('locationId').equals(locationId).delete();
      await db.inspections.where('locationId').equals(locationId).delete();
      await db.locations.delete(locationId);
    });

    closeLocationDrawer();
    await loadAllData();
    showToast(`Ubicación ${loc.km} eliminada.`, 'warning');
  }

  // --- COMPONENTE DE INVENTARIO ---
  function renderDynamicComponentFields(categoria, detalles = {}) {
    const d = detalles || {};
    const container = $('#comp-dynamic-fields');

    if (categoria === 'Riel') {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-bold mb-1">Calibre AREMA</label>
            <select id="cd-calibre" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['115 RE', '132 RE', '136 RE', '141 AB'].map((v) => `<option ${d.calibre === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Tipo de Unión</label>
            <select id="cd-union" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Soldadura eléctrica', 'Soldadura aluminotérmica', 'Eclisa/Junta empernada 4 barrenos', 'Eclisa/Junta empernada 6 barrenos'].map((v) => `<option ${d.tipoUnion === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Desgaste Vertical Corona (mm)</label>
            <input id="cd-desgaste-v" type="number" step="0.5" min="0" value="${d.desgasteVertical ?? 2}" class="comp-dyn-input w-full font-mono-tech rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold" />
          </div>
          <div>
            <label class="block font-bold mb-1">Desgaste Lateral (mm)</label>
            <input id="cd-desgaste-l" type="number" step="0.5" min="0" value="${d.desgasteLateral ?? 1.5}" class="comp-dyn-input w-full font-mono-tech rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold" />
          </div>
          <div class="sm:col-span-2">
            <label class="block font-bold mb-1">Defectos Superficiales</label>
            <select id="cd-defectos" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Ninguno', 'Corrugación leve', 'Descascaramiento (Spalling)', 'Quemadura de rueda', 'Fisura en alma junto a eclisa', 'Fractura en corona/patín'].map((v) => `<option ${d.defectosSuperficiales === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
        </div>
      `;
    } else if (categoria === 'Durmiente') {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div class="sm:col-span-3">
            <label class="block font-bold mb-1">Material del Durmiente</label>
            <select id="cd-material" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Concreto presforzado monolítico', 'Madera dura tratada', 'Acero'].map((v) => `<option ${d.material === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Espaciamiento (cm)</label>
            <input id="cd-espaciamiento" type="number" value="${d.espaciamientoCm ?? 60}" class="comp-dyn-input w-full font-mono-tech rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold" />
          </div>
          <div class="sm:col-span-2">
            <label class="block font-bold mb-1 text-red-700 dark:text-red-400">Durmientes Defectuosos Consecutivos (≥2 = Roja)</label>
            <input id="cd-consecutivos" type="number" min="0" value="${d.defectuososConsecutivos ?? 0}" class="comp-dyn-input w-full font-mono-tech rounded-lg border-2 border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-extrabold" />
          </div>
        </div>
      `;
    } else if (categoria === 'Sujecion') {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-bold mb-1">Tipo de Fijación</label>
            <select id="cd-tipo-fij" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Elástica', 'Rígida'].map((v) => `<option ${d.tipoFijacion === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Sistema / Modelo</label>
            <select id="cd-modelo" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${[
                'Pandrol e-Clip',
                'Pandrol Fastclip',
                'Nabla',
                'Vossloh SKL',
                'Placa de asiento AREMA doble hombro + Clavo de vía',
                'Placa de asiento AREMA doble hombro + Tirafondo'
              ].map((v) => `<option ${d.modelo === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Aisladores Eléctricos</label>
            <select id="cd-aisladores" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Óptimo', 'Desgastado', 'Roto/Faltante', 'N/A'].map((v) => `<option ${d.aisladores === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">% Piezas Faltantes / Flojas</label>
            <input id="cd-pct-falt" type="number" min="0" max="100" value="${d.porcentajeFaltantes ?? 0}" class="comp-dyn-input w-full font-mono-tech rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold" />
          </div>
        </div>
      `;
    } else if (categoria === 'Balasto') {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label class="block font-bold mb-1">Tipo de Roca</label>
            <select id="cd-roca" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Basalto', 'Granito', 'Caliza triturada', 'Escoria'].map((v) => `<option ${d.tipoRoca === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Granulometría AREMA</label>
            <select id="cd-granulometria" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['AREMA #4', 'AREMA #24', 'AREMA #4A', 'Fuera de norma'].map((v) => `<option ${d.granulometria === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Espesor bajo durmiente (cm)</label>
            <input id="cd-espesor" type="number" min="0" value="${d.espesorCm ?? 35}" class="comp-dyn-input w-full font-mono-tech rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold" />
          </div>
          <div>
            <label class="block font-bold mb-1">Contaminación Finos (Fouling)</label>
            <select id="cd-fouling" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Bajo (<10%)', 'Moderado (10-20%)', 'Alto (>20%)'].map((v) => `<option ${d.contaminacion === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Drenaje</label>
            <select id="cd-drenaje" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Adecuado', 'Deficiente', 'Obstruido'].map((v) => `<option ${d.drenaje === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Bombeo de Lodo</label>
            <select id="cd-bombeo" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['No', 'Leve', 'Severo'].map((v) => `<option ${d.bombeoLodo === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
        </div>
      `;
    } else if (categoria === 'Cambio') {
      container.innerHTML = `
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="block font-bold mb-1">Número de Cambio</label>
            <select id="cd-num-cambio" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-bold">
              ${['#8', '#10', '#11', '#15', '#20'].map((v) => `<option ${d.numeroCambio === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Mecanismo de Cambio</label>
            <select id="cd-mecanismo" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Manual arpa', 'Eléctrico motorizado', 'Resorte', 'Deficiente'].map((v) => `<option ${d.mecanismo === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Estado de Agujas</label>
            <select id="cd-agujas" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Óptimo', 'Desgaste moderado', 'Astillada/Crítica'].map((v) => `<option ${d.estadoAgujas === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="block font-bold mb-1">Sapo / Corazón</label>
            <select id="cd-sapo" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Óptimo', 'Desgaste moderado', 'Fracturado/Crítico'].map((v) => `<option ${d.sapoCorazon === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
          <div class="sm:col-span-2">
            <label class="block font-bold mb-1">Contrarrieles</label>
            <select id="cd-contrarrieles" class="comp-dyn-input w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 font-semibold">
              ${['Óptimo', 'Desajustado', 'Crítico'].map((v) => `<option ${d.contrarrieles === v ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </div>
        </div>
      `;
    }

    $$('.comp-dyn-input').forEach((el) => el.addEventListener('input', updateComponentLiveAlert));
    $$('.comp-dyn-input').forEach((el) => el.addEventListener('change', updateComponentLiveAlert));
    updateComponentLiveAlert();
  }

  function collectDynamicComponentDetails(categoria) {
    if (categoria === 'Riel') {
      return {
        calibre: $('#cd-calibre').value,
        tipoUnion: $('#cd-union').value,
        desgasteVertical: Number($('#cd-desgaste-v').value || 0),
        desgasteLateral: Number($('#cd-desgaste-l').value || 0),
        defectosSuperficiales: $('#cd-defectos').value
      };
    }
    if (categoria === 'Durmiente') {
      return {
        material: $('#cd-material').value,
        espaciamientoCm: Number($('#cd-espaciamiento').value || 60),
        defectuososConsecutivos: Number($('#cd-consecutivos').value || 0)
      };
    }
    if (categoria === 'Sujecion') {
      return {
        tipoFijacion: $('#cd-tipo-fij').value,
        modelo: $('#cd-modelo').value,
        aisladores: $('#cd-aisladores').value,
        porcentajeFaltantes: Number($('#cd-pct-falt').value || 0)
      };
    }
    if (categoria === 'Balasto') {
      return {
        tipoRoca: $('#cd-roca').value,
        granulometria: $('#cd-granulometria').value,
        espesorCm: Number($('#cd-espesor').value || 30),
        contaminacion: $('#cd-fouling').value,
        drenaje: $('#cd-drenaje').value,
        bombeoLodo: $('#cd-bombeo').value
      };
    }
    if (categoria === 'Cambio') {
      return {
        numeroCambio: $('#cd-num-cambio').value,
        mecanismo: $('#cd-mecanismo').value,
        estadoAgujas: $('#cd-agujas').value,
        sapoCorazon: $('#cd-sapo').value,
        contrarrieles: $('#cd-contrarrieles').value
      };
    }
    return {};
  }

  function updateComponentLiveAlert() {
    const cat = $('#comp-categoria').value;
    const detalles = collectDynamicComponentDetails(cat);
    const manual = $('#comp-estado').value;
    const evalRes = evaluateComponentRules(cat, detalles, manual);
    const box = $('#comp-live-alert');

    if (evalRes.alerts.length) {
      box.innerHTML = evalRes.alerts
        .map(
          (msg) => `<div class="p-2.5 rounded-xl font-bold text-xs ${
            evalRes.estado === 'critico'
              ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-400'
              : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-400'
          }">${escapeHtml(msg)}</div>`
        )
        .join('');
    } else {
      box.innerHTML = '';
    }
  }

  function openComponentModal(locationId, componentId = null) {
    populateLocationSelects();
    $('#form-component').reset();
    const targetLocId = locationId || state.selectedLocationId || (state.locations[0] && state.locations[0].id);
    if (targetLocId) $('#comp-location-id').value = String(targetLocId);

    if (componentId) {
      const item = state.inventory.find((i) => i.id === componentId);
      if (!item) return;
      $('#modal-comp-title').textContent = `Editar Componente (${item.categoria})`;
      $('#comp-id').value = item.id;
      $('#comp-categoria').value = item.categoria;
      $('#comp-estado').value = item.estado;
      $('#comp-pieza-id').value = item.piezaId || '';
      $('#comp-fabricante').value = item.fabricante || '';
      $('#comp-cantidad').value = item.cantidad || 1;
      $('#comp-notas').value = item.notas || '';
      renderDynamicComponentFields(item.categoria, item.detalles);
    } else {
      $('#modal-comp-title').textContent = 'Registrar Componente de Superestructura';
      $('#comp-id').value = '';
      $('#comp-categoria').value = 'Riel';
      $('#comp-estado').value = 'optimo';
      $('#comp-pieza-id').value = `PZ-${Math.floor(1000 + Math.random() * 9000)}`;
      $('#comp-fabricante').value = '';
      $('#comp-cantidad').value = 1;
      renderDynamicComponentFields('Riel', {});
    }

    openModal('modal-component');
  }

  async function saveComponentForm(e) {
    e.preventDefault();
    const idRaw = $('#comp-id').value;
    const locationId = Number($('#comp-location-id').value);
    const categoria = $('#comp-categoria').value;
    const detalles = collectDynamicComponentDetails(categoria);
    const evalRes = evaluateComponentRules(categoria, detalles, $('#comp-estado').value);

    const record = {
      locationId,
      categoria,
      piezaId: $('#comp-pieza-id').value.trim(),
      fabricante: $('#comp-fabricante').value.trim(),
      cantidad: Number($('#comp-cantidad').value || 1),
      estado: evalRes.estado,
      detalles,
      notas: $('#comp-notas').value.trim(),
      updatedAt: new Date().toISOString()
    };

    if (idRaw) {
      await db.inventory.update(Number(idRaw), record);
      showToast('Componente actualizado y evaluado según normativa.', 'success');
    } else {
      await db.inventory.add(record);
      showToast('Componente agregado al inventario normativo.', 'success');
    }

    await recalculateLocationStatus(locationId);
    await loadAllData();

    const action = (e.submitter && e.submitter.dataset.saveAction) || 'map';
    if (action === 'another') {
      openComponentModal(locationId, null);
      showToast('Componente guardado. Listo para registrar otro herraje.', 'info');
    } else {
      closeModal('modal-component');
      focusLocationOnMap(locationId, 'inventory');
    }
  }

  async function deleteComponent(componentId) {
    const item = state.inventory.find((i) => i.id === componentId);
    if (!item) return;
    if (!confirm(`¿Eliminar el componente ${item.categoria} (${item.piezaId})?`)) return;
    await db.inventory.delete(componentId);
    await recalculateLocationStatus(item.locationId);
    await loadAllData();
    showToast('Componente eliminado.', 'warning');
  }

  // =========================================================================
  // MÓDULO 4: CÁMARA, EDITOR CANVAS DE RECUADROS FLOTANTES (ROJO/AMARILLO) Y NOTAS
  // =========================================================================
  function handlePhotoFilesSelected(fileList, locationId) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (!locationId) {
      showToast('Primero selecciona o registra una ubicación ferroviaria.', 'warning');
      return;
    }
    state.editor.fileQueue = files.slice(1);
    openPhotoEditorFromFile(files[0], Number(locationId));
  }

  function compressImageFile(file, maxWidth = 1100, quality = 0.85) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxWidth) {
            h = Math.round((h * maxWidth) / w);
            w = maxWidth;
          }
          const c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve({ dataUrl: c.toDataURL('image/jpeg', quality), width: w, height: h });
        };
        img.onerror = reject;
        img.src = ev.target.result;
      };
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  async function openPhotoEditorFromFile(file, locationId) {
    try {
      const compressed = await compressImageFile(file);
      await setupPhotoEditor({
        photoId: null,
        locationId,
        originalDataUrl: compressed.dataUrl,
        boxes: [],
        notes: {
          componentId: '',
          severidad: 'critico',
          hallazgo: '',
          causaProbable: '',
          accionCorrectiva: '',
          responsable: ''
        }
      });
    } catch (err) {
      showToast('Error al procesar la fotografía seleccionada.', 'error');
    }
  }

  async function reeditExistingPhoto(photoId) {
    const ph = state.photos.find((p) => p.id === photoId);
    if (!ph) return;
    closeModal('modal-photo-viewer');
    await setupPhotoEditor({
      photoId: ph.id,
      locationId: ph.locationId,
      originalDataUrl: ph.originalDataUrl || ph.annotatedDataUrl,
      boxes: JSON.parse(JSON.stringify(ph.boxes || [])),
      notes: {
        componentId: ph.componentId || '',
        severidad: ph.severidad || 'critico',
        hallazgo: ph.hallazgo || '',
        causaProbable: ph.causaProbable || '',
        accionCorrectiva: ph.accionCorrectiva || '',
        responsable: ph.responsable || ''
      }
    });
  }

  async function setupPhotoEditor({ photoId, locationId, originalDataUrl, boxes, notes }) {
    const loc = state.locations.find((l) => l.id === locationId);
    state.editor.photoId = photoId;
    state.editor.locationId = locationId;
    state.editor.originalDataUrl = originalDataUrl;
    state.editor.boxes = boxes || [];
    state.editor.selectedBoxId = state.editor.boxes.length ? state.editor.boxes[0].id : null;
    state.editor.interaction = null;

    $('#editor-location-label').textContent = loc ? `${loc.km} — ${loc.linea} (${Number(loc.lat).toFixed(5)}, ${Number(loc.lon).toFixed(5)})` : 'Ubicación';

    // Poblar selector de componentes de esa ubicación
    const invItems = state.inventory.filter((i) => i.locationId === locationId);
    $('#photo-component').innerHTML =
      '<option value="">General de Vía / Tramo</option>' +
      invItems.map((i) => `<option value="${i.id}">${escapeHtml(i.categoria)} (${escapeHtml(i.piezaId)})</option>`).join('');

    $('#photo-component').value = notes.componentId || '';
    $('#photo-severidad').value = notes.severidad || 'critico';
    $('#photo-hallazgo').value = notes.hallazgo || '';
    $('#photo-causa').value = notes.causaProbable || '';
    $('#photo-accion').value = notes.accionCorrectiva || '';
    $('#photo-responsable').value = notes.responsable || '';

    setEditorTool('red');

    // Cargar imagen en el canvas
    const img = new Image();
    img.onload = () => {
      state.editor.imageObj = img;
      const canvas = $('#photo-canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      renderEditorCanvas();
      syncEditorBoxesUI();
      openModal('modal-photo-editor');
    };
    img.src = originalDataUrl;
  }

  function setEditorTool(tool) {
    state.editor.tool = tool;
    const canvas = $('#photo-canvas');
    canvas.classList.toggle('mode-select', tool === 'select');

    const styles = {
      red: {
        active: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-red-600 text-white flex items-center gap-1.5 shadow-md ring-2 ring-red-400',
        idle: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-300 border border-red-400 flex items-center gap-1.5'
      },
      yellow: {
        active: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 flex items-center gap-1.5 shadow-md ring-2 ring-amber-300',
        idle: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-amber-100 dark:bg-amber-900/40 text-amber-900 dark:text-amber-300 border border-amber-400 flex items-center gap-1.5'
      },
      select: {
        active: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-blue-600 text-white flex items-center gap-1.5 shadow-md ring-2 ring-blue-400',
        idle: 'editor-tool-btn px-3 py-1.5 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 flex items-center gap-1.5'
      }
    };

    $('#tool-box-red').className = tool === 'red' ? styles.red.active : styles.red.idle;
    $('#tool-box-yellow').className = tool === 'yellow' ? styles.yellow.active : styles.yellow.idle;
    $('#tool-select').className = tool === 'select' ? styles.select.active : styles.select.idle;
  }

  function getCanvasPointerPos(e) {
    const canvas = $('#photo-canvas');
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  function getResizeHandleAt(box, x, y) {
    const hs = Math.max(14, ($('#photo-canvas').width || 640) * 0.02);
    const corners = [
      { name: 'nw', cx: box.x, cy: box.y },
      { name: 'ne', cx: box.x + box.w, cy: box.y },
      { name: 'sw', cx: box.x, cy: box.y + box.h },
      { name: 'se', cx: box.x + box.w, cy: box.y + box.h }
    ];
    for (const c of corners) {
      if (Math.abs(x - c.cx) <= hs && Math.abs(y - c.cy) <= hs) return c.name;
    }
    return null;
  }

  function findBoxAt(x, y) {
    for (let i = state.editor.boxes.length - 1; i >= 0; i--) {
      const b = state.editor.boxes[i];
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
        return b;
      }
    }
    return null;
  }

  function initCanvasPointerEvents() {
    const canvas = $('#photo-canvas');

    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      const pos = getCanvasPointerPos(e);

      // 1. Verificar si toca un handle de redimensionamiento del recuadro seleccionado
      const selBox = state.editor.boxes.find((b) => b.id === state.editor.selectedBoxId);
      if (selBox) {
        const handle = getResizeHandleAt(selBox, pos.x, pos.y);
        if (handle) {
          state.editor.interaction = {
            type: 'resize',
            handle,
            startX: pos.x,
            startY: pos.y,
            origBox: { ...selBox }
          };
          return;
        }
      }

      // 2. Si está en modo seleccionar o hace clic sobre un recuadro existente en modo select
      if (state.editor.tool === 'select') {
        const hit = findBoxAt(pos.x, pos.y);
        if (hit) {
          state.editor.selectedBoxId = hit.id;
          state.editor.interaction = {
            type: 'move',
            startX: pos.x,
            startY: pos.y,
            origBox: { ...hit }
          };
          syncEditorBoxesUI();
          renderEditorCanvas();
        } else {
          state.editor.selectedBoxId = null;
          syncEditorBoxesUI();
          renderEditorCanvas();
        }
        return;
      }

      // 3. Dibujar nuevo recuadro (Rojo o Amarillo)
      const newBox = {
        id: 'box_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        x: pos.x,
        y: pos.y,
        w: 4,
        h: 4,
        color: state.editor.tool === 'yellow' ? 'yellow' : 'red',
        label: state.editor.tool === 'yellow' ? 'Observación preventiva' : 'Falla crítica'
      };
      state.editor.boxes.push(newBox);
      state.editor.selectedBoxId = newBox.id;
      state.editor.interaction = {
        type: 'draw',
        startX: pos.x,
        startY: pos.y,
        boxId: newBox.id
      };
      renderEditorCanvas();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!state.editor.interaction) return;
      e.preventDefault();
      const pos = getCanvasPointerPos(e);
      const inter = state.editor.interaction;

      if (inter.type === 'draw') {
        const box = state.editor.boxes.find((b) => b.id === inter.boxId);
        if (!box) return;
        box.x = Math.min(inter.startX, pos.x);
        box.y = Math.min(inter.startY, pos.y);
        box.w = Math.max(12, Math.abs(pos.x - inter.startX));
        box.h = Math.max(12, Math.abs(pos.y - inter.startY));
      } else if (inter.type === 'move') {
        const box = state.editor.boxes.find((b) => b.id === state.editor.selectedBoxId);
        if (!box) return;
        const dx = pos.x - inter.startX;
        const dy = pos.y - inter.startY;
        box.x = Math.max(0, Math.min(canvas.width - box.w, inter.origBox.x + dx));
        box.y = Math.max(0, Math.min(canvas.height - box.h, inter.origBox.y + dy));
      } else if (inter.type === 'resize') {
        const box = state.editor.boxes.find((b) => b.id === state.editor.selectedBoxId);
        if (!box) return;
        const o = inter.origBox;
        const dx = pos.x - inter.startX;
        const dy = pos.y - inter.startY;
        const minSize = 20;

        if (inter.handle === 'se') {
          box.w = Math.max(minSize, o.w + dx);
          box.h = Math.max(minSize, o.h + dy);
        } else if (inter.handle === 'sw') {
          const nw = Math.max(minSize, o.w - dx);
          box.x = o.x + (o.w - nw);
          box.w = nw;
          box.h = Math.max(minSize, o.h + dy);
        } else if (inter.handle === 'ne') {
          box.w = Math.max(minSize, o.w + dx);
          const nh = Math.max(minSize, o.h - dy);
          box.y = o.y + (o.h - nh);
          box.h = nh;
        } else if (inter.handle === 'nw') {
          const nw = Math.max(minSize, o.w - dx);
          const nh = Math.max(minSize, o.h - dy);
          box.x = o.x + (o.w - nw);
          box.y = o.y + (o.h - nh);
          box.w = nw;
          box.h = nh;
        }
      }

      renderEditorCanvas();
    });

    const finishPointer = () => {
      if (!state.editor.interaction) return;
      const inter = state.editor.interaction;
      if (inter.type === 'draw') {
        const box = state.editor.boxes.find((b) => b.id === inter.boxId);
        if (box && (box.w < 16 || box.h < 16)) {
          // Descartar clics accidentales diminutos
          state.editor.boxes = state.editor.boxes.filter((b) => b.id !== inter.boxId);
          state.editor.selectedBoxId = null;
        }
      }
      state.editor.interaction = null;
      syncEditorBoxesUI();
      renderEditorCanvas();
    };

    canvas.addEventListener('pointerup', finishPointer);
    canvas.addEventListener('pointercancel', finishPointer);
  }

  function renderEditorCanvas(includeHandles = true) {
    const canvas = $('#photo-canvas');
    const ctx = canvas.getContext('2d');
    const img = state.editor.imageObj;
    if (!img) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    const lw = Math.max(3, Math.round(canvas.width * 0.005));
    const fontSize = Math.max(13, Math.round(canvas.width * 0.022));

    state.editor.boxes.forEach((b) => {
      const isRed = b.color === 'red';
      const strokeColor = isRed ? '#ef4444' : '#facc15';
      const fillTint = isRed ? 'rgba(239, 68, 68, 0.16)' : 'rgba(250, 204, 21, 0.18)';
      const badgeBg = isRed ? '#dc2626' : '#ca8a04';
      const isSelected = includeHandles && b.id === state.editor.selectedBoxId;

      ctx.save();
      ctx.fillStyle = fillTint;
      ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = isSelected ? lw + 1.5 : lw;
      ctx.strokeRect(b.x, b.y, b.w, b.h);

      // Etiqueta flotante
      if (b.label) {
        ctx.font = `bold ${fontSize}px sans-serif`;
        const padX = 8;
        const textW = ctx.measureText(b.label).width;
        const boxH = fontSize + 10;
        const ly = b.y > boxH + 4 ? b.y - boxH - 2 : b.y + 4;
        ctx.fillStyle = badgeBg;
        ctx.fillRect(b.x, ly, textW + padX * 2, boxH);
        ctx.fillStyle = '#ffffff';
        ctx.textBaseline = 'middle';
        ctx.fillText(b.label, b.x + padX, ly + boxH / 2);
      }

      // Handles de redimensionamiento si está seleccionado
      if (isSelected) {
        const hs = Math.max(10, Math.round(canvas.width * 0.014));
        ctx.fillStyle = '#ffffff';
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 2.5;
        const pts = [
          [b.x, b.y],
          [b.x + b.w, b.y],
          [b.x, b.y + b.h],
          [b.x + b.w, b.y + b.h]
        ];
        pts.forEach(([cx, cy]) => {
          ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
          ctx.strokeRect(cx - hs / 2, cy - hs / 2, hs, hs);
        });
      }
      ctx.restore();
    });
  }

  function syncEditorBoxesUI() {
    const selBox = state.editor.boxes.find((b) => b.id === state.editor.selectedBoxId);
    const ctrl = $('#selected-box-controls');
    if (selBox) {
      ctrl.classList.remove('hidden');
      $('#box-label-input').value = selBox.label || '';
    } else {
      ctrl.classList.add('hidden');
    }

    const listEl = $('#editor-boxes-list');
    listEl.innerHTML = state.editor.boxes
      .map((b, idx) => {
        const active = b.id === state.editor.selectedBoxId;
        return `
          <button type="button" data-select-box="${b.id}" class="px-2.5 py-1 rounded-lg font-bold flex items-center gap-1.5 border ${
            b.color === 'red'
              ? 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200 border-red-400'
              : 'bg-amber-100 dark:bg-amber-900/40 text-amber-900 dark:text-amber-200 border-amber-400'
          } ${active ? 'ring-2 ring-blue-500' : ''}">
            <span>#${idx + 1}</span>
            <span>${escapeHtml(b.label || 'Sin etiqueta')}</span>
          </button>
        `;
      })
      .join('');

    $$('[data-select-box]').forEach((btn) => {
      btn.onclick = () => {
        state.editor.selectedBoxId = btn.dataset.selectBox;
        setEditorTool('select');
        syncEditorBoxesUI();
        renderEditorCanvas();
      };
    });
  }

  async function saveAnnotatedPhoto(e) {
    e.preventDefault();
    const loc = state.locations.find((l) => l.id === state.editor.locationId);

    // Renderizar imagen final SIN handles de selección + sello discreto de KM/Fecha
    renderEditorCanvas(false);
    const canvas = $('#photo-canvas');
    const ctx = canvas.getContext('2d');
    if (loc) {
      const stampH = Math.max(26, Math.round(canvas.height * 0.065));
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.78)';
      ctx.fillRect(0, canvas.height - stampH, canvas.width, stampH);
      ctx.fillStyle = '#f8fafc';
      ctx.font = `bold ${Math.max(9, Math.round(stampH * 0.4))}px monospace`;
      ctx.textBaseline = 'middle';
      ctx.fillText(
        `INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA | ${loc.km} | ${Number(loc.lat).toFixed(5)}, ${Number(loc.lon).toFixed(5)} | ${new Date().toLocaleDateString('es-MX')}`,
        12,
        canvas.height - stampH / 2
      );
      ctx.restore();
    }

    const annotatedDataUrl = canvas.toDataURL('image/jpeg', 0.86);

    // Si hay recuadros rojos, sugerir/asegurar severidad acorde si no eligió explícitamente
    const compSelect = $('#photo-component');
    const compId = compSelect.value ? Number(compSelect.value) : null;
    const compLabel = compSelect.options[compSelect.selectedIndex]?.text || 'General de Vía';

    const record = {
      locationId: state.editor.locationId,
      componentId: compId,
      componentLabel: compLabel,
      timestamp: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      originalDataUrl: state.editor.originalDataUrl,
      annotatedDataUrl,
      boxes: JSON.parse(JSON.stringify(state.editor.boxes)),
      hallazgo: $('#photo-hallazgo').value.trim(),
      causaProbable: $('#photo-causa').value.trim(),
      accionCorrectiva: $('#photo-accion').value.trim(),
      responsable: $('#photo-responsable').value.trim(),
      severidad: $('#photo-severidad').value
    };

    if (state.editor.photoId) {
      await db.photos.update(state.editor.photoId, record);
      showToast('Fotografía y recuadros actualizados en IndexedDB.', 'success');
    } else {
      await db.photos.add(record);
      showToast('Fotografía anotada guardada en IndexedDB.', 'success');
    }

    const savedLocId = state.editor.locationId;
    const action = (e.submitter && e.submitter.dataset.saveAction) || 'map';

    await recalculateLocationStatus(savedLocId);
    closeModal('modal-photo-editor');
    await loadAllData();

    // Si hay más fotos en cola (subida múltiple desde galería), abrir la siguiente
    if (state.editor.fileQueue.length > 0) {
      const nextFile = state.editor.fileQueue.shift();
      openPhotoEditorFromFile(nextFile, savedLocId);
      return;
    }

    if (action === 'another') {
      openQuickPhotoModal(savedLocId);
    } else {
      focusLocationOnMap(savedLocId, 'photos');
    }
  }

  function renderGlobalPhotos() {
    const grid = $('#global-photos-grid');
    const filtered = state.photos.filter((p) => state.photoFilter === 'all' || p.severidad === state.photoFilter);

    if (!filtered.length) {
      grid.innerHTML = `<div class="col-span-full p-10 text-center rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 text-sm text-slate-500">No hay evidencias fotográficas para el filtro seleccionado.</div>`;
      return;
    }

    grid.innerHTML = filtered
      .map((p) => {
        const loc = state.locations.find((l) => l.id === p.locationId);
        return renderPhotoCardHtml(p, loc, false);
      })
      .join('');
    refreshIcons();
  }

  function viewPhotoModal(photoId) {
    const ph = state.photos.find((p) => p.id === photoId);
    if (!ph) return;
    const loc = state.locations.find((l) => l.id === ph.locationId);

    $('#viewer-title').textContent = `${loc ? loc.km + ' — ' : ''}${ph.componentLabel || 'Evidencia Fotográfica'}`;
    $('#viewer-img').src = ph.annotatedDataUrl || ph.originalDataUrl;
    $('#viewer-details').innerHTML = `
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div><strong>Ubicación:</strong> ${loc ? escapeHtml(`${loc.km} (${loc.linea} / ${loc.division})`) : 'N/A'}</div>
        <div><strong>GPS:</strong> <span class="font-mono-tech">${loc ? `${Number(loc.lat).toFixed(6)}, ${Number(loc.lon).toFixed(6)}` : 'N/A'}</span></div>
        <div><strong>Severidad:</strong> <span class="px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase ${statusBadgeClass(ph.severidad)}">${statusLabel(ph.severidad)}</span></div>
        <div><strong>Responsable:</strong> ${escapeHtml(ph.responsable || 'Sin asignar')}</div>
      </div>
      <div class="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-1">
        <div><strong>Hallazgo:</strong> ${escapeHtml(ph.hallazgo || 'N/A')}</div>
        <div><strong>Causa Probable:</strong> ${escapeHtml(ph.causaProbable || 'N/A')}</div>
        <div><strong>Acción Correctiva:</strong> ${escapeHtml(ph.accionCorrectiva || 'N/A')}</div>
      </div>
    `;
    $('#viewer-btn-edit').onclick = () => reeditExistingPhoto(ph.id);
    $('#viewer-btn-map').onclick = () => {
      closeModal('modal-photo-viewer');
      if (loc) focusLocationOnMap(loc.id);
    };
    openModal('modal-photo-viewer');
  }

  async function deletePhoto(photoId) {
    const ph = state.photos.find((p) => p.id === photoId);
    if (!ph) return;
    if (!confirm('¿Eliminar esta fotografía y sus notas técnicas?')) return;
    await db.photos.delete(photoId);
    await recalculateLocationStatus(ph.locationId);
    await loadAllData();
    showToast('Fotografía eliminada.', 'warning');
  }

  // =========================================================================
  // MÓDULO 5: TABLERO EJECUTIVO (DASHBOARD KPIs Y 4 GRÁFICAS CHART.JS)
  // =========================================================================
  function getFilteredDashboardData() {
    const lineVal = $('#dash-filter-linea').value;
    const claseVal = $('#dash-filter-clase').value;
    const fromVal = $('#dash-filter-from').value;
    const toVal = $('#dash-filter-to').value;

    const locs = state.locations.filter((l) => {
      if (lineVal !== 'all' && `${l.linea} / ${l.division}` !== lineVal) return false;
      if (claseVal !== 'all' && String(l.claseVia) !== claseVal) return false;
      if (fromVal && l.inspeccionFecha && l.inspeccionFecha < fromVal) return false;
      if (toVal && l.inspeccionFecha && l.inspeccionFecha > toVal) return false;
      return true;
    });

    const locIds = new Set(locs.map((l) => l.id));
    const inv = state.inventory.filter((i) => locIds.has(i.locationId));
    const phs = state.photos.filter((p) => locIds.has(p.locationId));

    return { locs, inv, phs };
  }

  function computeKPIs(locs, inv, phs) {
    const total = locs.length;
    const opt = locs.filter((l) => l.status === 'optimo').length;
    const warn = locs.filter((l) => l.status === 'precaucion').length;
    const crit = locs.filter((l) => l.status === 'critico').length;

    // Índice de Calidad de Vía (ICV %): 100 por óptimo, 60 por precaución, 15 por crítico
    const icv = total ? Math.round(((opt * 100 + warn * 60 + crit * 15) / (total * 100)) * 100) : 0;

    // Integridad de Sujeción (%)
    const sujItems = inv.filter((i) => i.categoria === 'Sujecion');
    const avgMissing = sujItems.length
      ? sujItems.reduce((acc, s) => acc + Number(s.detalles?.porcentajeFaltantes || 0), 0) / sujItems.length
      : 0;
    const fasteningIntegrity = Math.max(0, Math.round((100 - avgMissing) * 10) / 10);

    // Cobertura KM (rango KM o conteo de tramos)
    let spanKm = 0;
    if (locs.length >= 2) {
      const nums = locs.map((l) => l.kmNumeric);
      spanKm = Math.max(0.5, +(Math.max(...nums) - Math.min(...nums)).toFixed(1));
    } else if (locs.length === 1) {
      spanKm = 1.0;
    }

    return { total, opt, warn, crit, icv, fasteningIntegrity, spanKm, photosCount: phs.length };
  }

  function renderDashboard() {
    const { locs, inv, phs } = getFilteredDashboardData();
    const kpi = computeKPIs(locs, inv, phs);

    // KPI Cards
    $('#kpi-icv').textContent = `${kpi.icv}%`;
    $('#kpi-icv').className = `text-3xl font-extrabold font-mono-tech mt-2 ${
      kpi.icv >= 80 ? 'text-emerald-600 dark:text-emerald-400' : kpi.icv >= 55 ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400'
    }`;
    $('#kpi-icv-sub').textContent = `${kpi.opt} óptimos de ${kpi.total} puntos evaluados`;

    $('#kpi-critical').textContent = kpi.crit;
    $('#kpi-critical-sub').textContent = `${kpi.warn} en precaución preventiva`;

    $('#kpi-fastening').textContent = `${kpi.fasteningIntegrity}%`;
    $('#kpi-fastening-sub').textContent = `${inv.filter((i) => i.categoria === 'Sujecion').length} sistemas de fijación auditados`;

    $('#kpi-coverage').textContent = `${kpi.spanKm} km`;
    $('#kpi-coverage-sub').textContent = `${kpi.total} puntos GPS • ${kpi.photosCount} fotos anotadas`;

    // Colores según tema
    const isDark = document.documentElement.classList.contains('dark');
    const textColor = isDark ? '#cbd5e1' : '#334155';
    const gridColor = isDark ? 'rgba(148,163,184,0.14)' : 'rgba(15,23,42,0.08)';

    // Destruir instancias previas
    Object.values(state.charts).forEach((ch) => ch && ch.destroy());
    state.charts = {};

    const sortedLocs = locs.slice().sort((a, b) => a.kmNumeric - b.kmNumeric);

    // GRÁFICA 1: Distribución de Fallas por KM (Barras Apiladas - Interactiva)
    const kmLabels = sortedLocs.map((l) => l.km);
    const redPerKm = sortedLocs.map((l) => {
      const geomCrit = evaluateGeometry(l.escantillon, l.peralte, l.alabeo, l.claseVia).alerts.filter((a) => a.level === 'critico').length;
      const invCrit = inv.filter((i) => i.locationId === l.id && i.estado === 'critico').length;
      const boxCrit = phs.filter((p) => p.locationId === l.id).reduce((s, p) => s + (p.boxes || []).filter((b) => b.color === 'red').length, 0);
      return geomCrit + invCrit + boxCrit;
    });
    const yellowPerKm = sortedLocs.map((l) => {
      const geomWarn = evaluateGeometry(l.escantillon, l.peralte, l.alabeo, l.claseVia).alerts.filter((a) => a.level === 'precaucion').length;
      const invWarn = inv.filter((i) => i.locationId === l.id && i.estado === 'precaucion').length;
      const boxWarn = phs.filter((p) => p.locationId === l.id).reduce((s, p) => s + (p.boxes || []).filter((b) => b.color === 'yellow').length, 0);
      return geomWarn + invWarn + boxWarn;
    });

    state.charts.kmFaults = new Chart($('#chart-km-faults'), {
      type: 'bar',
      data: {
        labels: kmLabels,
        datasets: [
          { label: 'Hallazgos Críticos (🔴)', data: redPerKm, backgroundColor: '#dc2626', borderRadius: 4 },
          { label: 'Hallazgos Precaución (🟡)', data: yellowPerKm, backgroundColor: '#eab308', borderRadius: 4 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        onClick: (_, elements) => {
          if (elements && elements.length > 0) {
            const idx = elements[0].index;
            const targetLoc = sortedLocs[idx];
            if (targetLoc) focusLocationOnMap(targetLoc.id);
          }
        },
        plugins: {
          legend: { labels: { color: textColor, font: { weight: 'bold', size: 11 } } }
        },
        scales: {
          x: { stacked: true, ticks: { color: textColor, font: { weight: 'bold' } }, grid: { display: false } },
          y: { stacked: true, beginAtZero: true, ticks: { stepSize: 1, color: textColor }, grid: { color: gridColor } }
        }
      }
    });

    // GRÁFICA 2: Estado General de la Superestructura (Dona)
    state.charts.statusDonut = new Chart($('#chart-status-donut'), {
      type: 'doughnut',
      data: {
        labels: ['Óptimo (🟢)', 'Precaución (🟡)', 'Crítico (🔴)'],
        datasets: [
          {
            data: [kpi.opt, kpi.warn, kpi.crit],
            backgroundColor: ['#16a34a', '#eab308', '#dc2626'],
            borderColor: isDark ? '#0f172a' : '#ffffff',
            borderWidth: 3
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: '62%',
        plugins: {
          legend: { position: 'bottom', labels: { color: textColor, font: { weight: 'bold', size: 11 }, padding: 14 } }
        }
      }
    });

    // GRÁFICA 3: Incidencia por Categoría de Componente (Barras Horizontales)
    const categories = ['Riel', 'Durmiente', 'Sujecion', 'Balasto', 'Cambio'];
    const catLabels = ['Riel', 'Durmiente', 'Sujeción', 'Balasto', 'Cambios'];
    const catCounts = categories.map((c) => inv.filter((i) => i.categoria === c && i.estado !== 'optimo').length);

    state.charts.categoryRank = new Chart($('#chart-category-rank'), {
      type: 'bar',
      data: {
        labels: catLabels,
        datasets: [
          {
            label: 'Incidencias (Crítico + Precaución)',
            data: catCounts,
            backgroundColor: ['#2563eb', '#f97316', '#8b5cf6', '#0ea5e9', '#ef4444'],
            borderRadius: 6
          }
        ]
      },
      options: {
        indexAxis: 'y',
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { beginAtZero: true, ticks: { stepSize: 1, color: textColor }, grid: { color: gridColor } },
          y: { ticks: { color: textColor, font: { weight: 'bold' } }, grid: { display: false } }
        }
      }
    });

    // GRÁFICA 4: Perfil de Escantillón / Trocha (Línea con Bandas de Tolerancia)
    const gaugeData = sortedLocs.map((l) => Number(l.escantillon));
    state.charts.gaugeProfile = new Chart($('#chart-gauge-profile'), {
      type: 'line',
      data: {
        labels: kmLabels,
        datasets: [
          {
            label: 'Escantillón Medido (mm)',
            data: gaugeData,
            borderColor: '#2563eb',
            backgroundColor: 'rgba(37, 99, 235, 0.15)',
            borderWidth: 3,
            pointRadius: 6,
            pointBackgroundColor: sortedLocs.map((l) =>
              l.escantillon < 1422 || l.escantillon > 1460
                ? '#dc2626'
                : Math.abs(l.escantillon - 1435) >= 12
                ? '#eab308'
                : '#16a34a'
            ),
            pointBorderColor: '#ffffff',
            pointBorderWidth: 2,
            tension: 0.25
          },
          {
            label: 'Nominal (1,435 mm)',
            data: kmLabels.map(() => 1435),
            borderColor: '#16a34a',
            borderDash: [6, 4],
            borderWidth: 2,
            pointRadius: 0
          },
          {
            label: 'Límite Crítico Sup. (1,460 mm)',
            data: kmLabels.map(() => 1460),
            borderColor: '#dc2626',
            borderDash: [4, 4],
            borderWidth: 1.5,
            pointRadius: 0
          },
          {
            label: 'Límite Crítico Inf. (1,422 mm)',
            data: kmLabels.map(() => 1422),
            borderColor: '#dc2626',
            borderDash: [4, 4],
            borderWidth: 1.5,
            pointRadius: 0
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: textColor, font: { size: 10, weight: 'bold' } } }
        },
        scales: {
          x: { ticks: { color: textColor, font: { weight: 'bold' } }, grid: { display: false } },
          y: { min: 1412, max: 1472, ticks: { color: textColor }, grid: { color: gridColor } }
        }
      }
    });

    // TABLA DE ATENCIÓN PRIORITARIA (Top 5 Críticos / Precaución recientes)
    const priorityRows = sortedLocs
      .filter((l) => l.status === 'critico' || l.status === 'precaucion')
      .sort((a, b) => {
        const rank = { critico: 2, precaucion: 1, optimo: 0 };
        if (rank[b.status] !== rank[a.status]) return rank[b.status] - rank[a.status];
        return (b.inspeccionFecha || '').localeCompare(a.inspeccionFecha || '');
      })
      .slice(0, 5);

    const tbody = $('#priority-table-body');
    if (!priorityRows.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="px-4 py-6 text-center text-slate-500 font-semibold">Sin hallazgos críticos ni de precaución para los filtros seleccionados.</td></tr>`;
    } else {
      tbody.innerHTML = priorityRows
        .map((loc) => {
          const photo = phs.find((p) => p.locationId === loc.id);
          const thumb = photo
            ? `<img src="${photo.annotatedDataUrl}" onclick="window.TrackApp.viewPhoto(${photo.id})" class="w-20 h-14 object-cover rounded-lg border-2 border-red-500/60 cursor-pointer shadow-sm" alt="Miniatura" />`
            : `<div class="w-20 h-14 rounded-lg bg-slate-200 dark:bg-slate-800 flex items-center justify-center text-[10px] text-slate-400 font-bold">Sin foto</div>`;
          const desc = photo?.hallazgo || loc.notasGenerales || 'Revisar geometría e inventario fuera de tolerancia.';
          return `
            <tr class="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition">
              <td class="px-4 py-2.5">${thumb}</td>
              <td class="px-4 py-2.5">
                <div class="font-mono-tech font-extrabold text-slate-900 dark:text-white">${escapeHtml(loc.km)}</div>
                <div class="text-[11px] text-slate-500">${escapeHtml(loc.linea)} • Clase ${loc.claseVia}</div>
                <span class="inline-block mt-1 px-2 py-0.5 rounded-full text-[10px] font-extrabold uppercase ${statusBadgeClass(loc.status)}">${statusLabel(loc.status)}</span>
              </td>
              <td class="px-4 py-2.5 font-mono-tech">
                <div class="font-bold">${loc.escantillon} mm</div>
                <div class="text-[11px] text-slate-500">Alabeo: ${loc.alabeo || 0} mm</div>
              </td>
              <td class="px-4 py-2.5 max-w-md">
                <p class="text-slate-800 dark:text-slate-200 font-medium line-clamp-2">${escapeHtml(desc)}</p>
                ${photo?.accionCorrectiva ? `<p class="text-[11px] text-blue-600 dark:text-blue-400 mt-0.5 line-clamp-1"><strong>Acción:</strong> ${escapeHtml(photo.accionCorrectiva)}</p>` : ''}
              </td>
              <td class="px-4 py-2.5 text-right">
                <button onclick="window.TrackApp.focusLocation(${loc.id})" class="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs inline-flex items-center gap-1 shadow-sm">
                  <i data-lucide="map-pin" class="w-3.5 h-3.5"></i> Ver en Mapa
                </button>
              </td>
            </tr>
          `;
        })
        .join('');
    }
    refreshIcons();
  }

  // =========================================================================
  // MÓDULO 6: GENERADOR DE REPORTES PROFESIONALES EN PDF (jsPDF + html2canvas)
  // =========================================================================
  function getFilteredReportData(overrideLocationId = null) {
    const locFilter = overrideLocationId ? String(overrideLocationId) : $('#rep-filter-location').value;
    const statusFilter = overrideLocationId ? 'all' : $('#rep-filter-status').value;
    const kmMin = overrideLocationId ? NaN : parseFloat($('#rep-km-min').value);
    const kmMax = overrideLocationId ? NaN : parseFloat($('#rep-km-max').value);
    const dateFrom = overrideLocationId ? '' : $('#rep-date-from').value;
    const dateTo = overrideLocationId ? '' : $('#rep-date-to').value;

    const locs = state.locations.filter((l) => {
      if (locFilter !== 'all' && String(l.id) !== locFilter) return false;
      if (statusFilter === 'critico' && l.status !== 'critico') return false;
      if (statusFilter === 'optimo' && l.status !== 'optimo') return false;
      if (statusFilter === 'warn_crit' && l.status === 'optimo') return false;
      if (!isNaN(kmMin) && l.kmNumeric < kmMin) return false;
      if (!isNaN(kmMax) && l.kmNumeric > kmMax) return false;
      if (dateFrom && l.inspeccionFecha && l.inspeccionFecha < dateFrom) return false;
      if (dateTo && l.inspeccionFecha && l.inspeccionFecha > dateTo) return false;
      return true;
    });

    const ids = new Set(locs.map((l) => l.id));
    const inv = state.inventory.filter((i) => ids.has(i.locationId));
    const phs = state.photos.filter((p) => ids.has(p.locationId));
    return { locs, inv, phs };
  }

  function updateReportPreviewScope() {
    const { locs, inv, phs } = getFilteredReportData();
    const el = $('#rep-scope-text');
    if (el) {
      el.textContent = `${locs.length} ubicaciones ferroviarias • ${inv.length} registros de inventario normativo • ${phs.length} fotografías anotadas`;
    }
  }

  async function generatePDFReport(overrideLocationId = null) {
    if (!window.jspdf || !window.jspdf.jsPDF) {
      showToast('Librería jsPDF no disponible. Verifica la carga de scripts.', 'error');
      return;
    }

    const { locs, inv, phs } = getFilteredReportData(overrideLocationId);
    if (!locs.length) {
      showToast('No hay ubicaciones que coincidan con los filtros del reporte.', 'warning');
      return;
    }

    showToast('Generando dictamen técnico PDF...', 'info');

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'letter' });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 14;
    let y = 14;

    const reportTitle = overrideLocationId
      ? `Dictamen Técnico de Punto Ferroviario — ${locs[0].km}`
      : $('#rep-title').value.trim() || 'Dictamen Técnico de Inspección Ferroviaria';
    const incCharts = overrideLocationId ? true : $('#rep-inc-charts').checked;
    const incInv = overrideLocationId ? true : $('#rep-inc-inventory').checked;
    const incPhotos = overrideLocationId ? true : $('#rep-inc-photos').checked;

    // 1. Encabezado Técnico Profesional
    doc.setFillColor(15, 23, 42);
    doc.rect(0, 0, pageW, 30, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11.5);
    doc.text('INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA', margin, 12);
    doc.setFontSize(9.5);
    doc.setTextColor(147, 197, 253);
    doc.text(reportTitle, margin, 19);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(8);
    doc.setTextColor(203, 213, 225);
    doc.text('Normativa Aplicable: SICT / ARTF (México) & Manual AREMA', margin, 25);

    const folio = `FOL-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.floor(100 + Math.random() * 899)}`;
    doc.text(`Folio: ${folio}`, pageW - margin, 12, { align: 'right' });
    doc.text(`Fecha emisión: ${new Date().toLocaleString('es-MX')}`, pageW - margin, 18, { align: 'right' });
    doc.text(`Puntos incluidos: ${locs.length}`, pageW - margin, 24, { align: 'right' });

    y = 37;

    // 2. Resumen de KPIs
    const kpi = computeKPIs(locs, inv, phs);
    const kpiBoxes = [
      { title: 'INDICE CALIDAD (ICV)', value: `${kpi.icv}%`, color: [37, 99, 235] },
      { title: 'PUNTOS CRITICOS', value: String(kpi.crit), color: [220, 38, 38] },
      { title: 'INTEGRIDAD SUJECION', value: `${kpi.fasteningIntegrity}%`, color: [22, 163, 74] },
      { title: 'COBERTURA / FOTOS', value: `${kpi.spanKm} km / ${kpi.photosCount}`, color: [217, 119, 6] }
    ];
    const boxW = (pageW - margin * 2 - 9) / 4;
    kpiBoxes.forEach((b, i) => {
      const bx = margin + i * (boxW + 3);
      doc.setFillColor(248, 250, 252);
      doc.setDrawColor(203, 213, 225);
      doc.roundedRect(bx, y, boxW, 18, 2, 2, 'FD');
      doc.setFillColor(...b.color);
      doc.rect(bx, y, 2, 18, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.5);
      doc.setTextColor(100, 116, 139);
      doc.text(b.title, bx + 4.5, y + 6);
      doc.setFontSize(12);
      doc.setTextColor(15, 23, 42);
      doc.text(b.value, bx + 4.5, y + 14);
    });
    y += 24;

    // 3. Captura de Gráficas del Tablero (via Chart.js + html2canvas si están visibles, o render offscreen)
    if (incCharts && locs.length > 0) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(15, 23, 42);
      doc.text('1. ANALITICA GRAFICA DE CALIDAD DE VIA Y ESCANTILLON', margin, y);
      y += 4;

      // Asegurar que las gráficas estén renderizadas (si el dashboard no se ha visitado, renderizar temporalmente)
      let chartImg1 = null;
      let chartImg2 = null;
      if (state.charts.kmFaults && state.charts.gaugeProfile) {
        chartImg1 = state.charts.kmFaults.toBase64Image();
        chartImg2 = state.charts.gaugeProfile.toBase64Image();
      } else {
        // Renderizar con canvas temporal offscreen usando Chart.js
        const tmpCanvas = document.createElement('canvas');
        tmpCanvas.width = 560;
        tmpCanvas.height = 260;
        const sorted = locs.slice().sort((a, b) => a.kmNumeric - b.kmNumeric);
        const ch = new Chart(tmpCanvas.getContext('2d'), {
          type: 'line',
          data: {
            labels: sorted.map((l) => l.km),
            datasets: [
              { label: 'Escantillón (mm)', data: sorted.map((l) => l.escantillon), borderColor: '#2563eb', borderWidth: 3 },
              { label: 'Nominal 1435', data: sorted.map(() => 1435), borderColor: '#16a34a', borderDash: [5, 5], pointRadius: 0 },
              { label: 'Máx 1460', data: sorted.map(() => 1460), borderColor: '#dc2626', borderDash: [4, 4], pointRadius: 0 },
              { label: 'Mín 1422', data: sorted.map(() => 1422), borderColor: '#dc2626', borderDash: [4, 4], pointRadius: 0 }
            ]
          },
          options: { animation: false, responsive: false, scales: { y: { min: 1412, max: 1472 } } }
        });
        chartImg2 = ch.toBase64Image();
        ch.destroy();
      }

      if (chartImg1 && chartImg2) {
        const halfW = (pageW - margin * 2 - 4) / 2;
        doc.setDrawColor(226, 232, 240);
        doc.rect(margin, y, halfW, 44);
        doc.addImage(chartImg1, 'PNG', margin + 1, y + 1, halfW - 2, 42);
        doc.rect(margin + halfW + 4, y, halfW, 44);
        doc.addImage(chartImg2, 'PNG', margin + halfW + 5, y + 1, halfW - 2, 42);
        y += 50;
      } else if (chartImg2) {
        doc.setDrawColor(226, 232, 240);
        doc.rect(margin, y, pageW - margin * 2, 46);
        doc.addImage(chartImg2, 'PNG', margin + 2, y + 1, pageW - margin * 2 - 4, 44);
        y += 52;
      }
    }

    // 4. Tabla de Ubicaciones GPS y Geometría Normativa
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(15, 23, 42);
    doc.text('2. GEORREFERENCIACION GPS Y MEDICIONES GEOMETRICAS (SICT / AREMA)', margin, y);
    y += 3;

    const locTableRows = locs.map((l) => {
      const dms = l.locationDMS || formatGoogleEarthDMS(l.lat, l.lon);
      const elevStr = l.elevation !== undefined && l.elevation !== null && l.elevation !== '' ? `\nElev: ${l.elevation} m` : '';
      return [
        l.km,
        `${l.linea}\n${l.division}`,
        `Cl. ${l.claseVia}\n${l.trazado}`,
        `${dms}\n(${Number(l.lat).toFixed(5)}, ${Number(l.lon).toFixed(5)})${elevStr}`,
        `${l.escantillon} mm`,
        `${l.peralte || 0} / ${l.alabeo || 0}`,
        statusLabel(l.status).toUpperCase()
      ];
    });

    if (typeof doc.autoTable === 'function') {
      doc.autoTable({
        startY: y,
        head: [['KM', 'Línea / Div.', 'Clase / Trazado', 'Location (Google Earth) / GPS', 'Trocha', 'Per / Alab', 'Estado']],
        body: locTableRows,
        margin: { left: margin, right: margin },
        styles: { fontSize: 7.5, cellPadding: 2.2 },
        headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold' },
        didParseCell: (data) => {
          if (data.section === 'body' && data.column.index === 6) {
            if (data.cell.raw === 'CRÍTICO') data.cell.styles.textColor = [220, 38, 38];
            else if (data.cell.raw === 'PRECAUCIÓN') data.cell.styles.textColor = [180, 83, 9];
            else data.cell.styles.textColor = [22, 163, 74];
            data.cell.styles.fontStyle = 'bold';
          }
        }
      });
      y = doc.lastAutoTable.finalY + 8;
    }

    // 5. Tabla de Inventario Normativo
    if (incInv && inv.length > 0) {
      if (y > pageH - 45) {
        doc.addPage();
        y = 18;
      }
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(10);
      doc.setTextColor(15, 23, 42);
      doc.text('3. INVENTARIO NORMATIVO DE SUPERESTRUCTURA Y HERRAJES', margin, y);
      y += 3;

      const invRows = inv.map((it) => {
        const loc = locs.find((l) => l.id === it.locationId);
        const plainSpecs = formatComponentSpecs(it.categoria, it.detalles).replace(/<[^>]+>/g, '');
        return [
          loc ? loc.km : '-',
          it.categoria,
          `${it.piezaId || '-'}\n(${it.fabricante || '-'})`,
          String(it.cantidad || 1),
          plainSpecs,
          statusLabel(it.estado).toUpperCase()
        ];
      });

      if (typeof doc.autoTable === 'function') {
        doc.autoTable({
          startY: y,
          head: [['KM', 'Categoría', 'ID / Fab.', 'Cant.', 'Especificación Técnica', 'Estado']],
          body: invRows,
          margin: { left: margin, right: margin },
          styles: { fontSize: 7, cellPadding: 2 },
          headStyles: { fillColor: [30, 41, 59], textColor: 255 },
          columnStyles: { 4: { cellWidth: 72 } },
          didParseCell: (data) => {
            if (data.section === 'body' && data.column.index === 5) {
              if (data.cell.raw === 'CRÍTICO') data.cell.styles.textColor = [220, 38, 38];
              else if (data.cell.raw === 'PRECAUCIÓN') data.cell.styles.textColor = [180, 83, 9];
              else data.cell.styles.textColor = [22, 163, 74];
              data.cell.styles.fontStyle = 'bold';
            }
          }
        });
        y = doc.lastAutoTable.finalY + 10;
      }
    }

    // 6. Anexo Fotográfico con Recuadros Rojos/Amarillos y Notas Técnicas
    if (incPhotos && phs.length > 0) {
      doc.addPage();
      y = 18;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(15, 23, 42);
      doc.text('4. ANEXO FOTOGRAFICO ANOTADO (RECUADROS ROJOS / AMARILLOS) Y NOTAS TECNICAS', margin, y);
      y += 6;

      for (let i = 0; i < phs.length; i++) {
        const ph = phs[i];
        const loc = locs.find((l) => l.id === ph.locationId);
        if (y > pageH - 92) {
          doc.addPage();
          y = 18;
        }

        // Tarjeta de evidencia
        doc.setDrawColor(203, 213, 225);
        doc.setFillColor(248, 250, 252);
        doc.roundedRect(margin, y, pageW - margin * 2, 76, 2, 2, 'FD');

        // Foto anotada izquierda
        const imgData = ph.annotatedDataUrl || ph.originalDataUrl;
        if (imgData) {
          try {
            doc.addImage(imgData, 'JPEG', margin + 3, y + 3, 86, 60);
          } catch (err) {
            // fallback si imagen es PNG
            try { doc.addImage(imgData, 'PNG', margin + 3, y + 3, 86, 60); } catch (_) {}
          }
        }

        // Recuadros badge bajo imagen
        const rCnt = (ph.boxes || []).filter((b) => b.color === 'red').length;
        const yCnt = (ph.boxes || []).filter((b) => b.color === 'yellow').length;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(7.5);
        doc.setTextColor(71, 85, 105);
        doc.text(`Recuadros: ${rCnt} Rojo(s) Crítico • ${yCnt} Amarillo(s) Preventivo`, margin + 3, y + 69);

        // Detalles técnicos a la derecha
        const tx = margin + 93;
        const maxTw = pageW - margin - tx - 3;
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(9);
        doc.setTextColor(15, 23, 42);
        doc.text(`${loc ? loc.km : 'N/A'} — ${ph.componentLabel || 'Evidencia'}`, tx, y + 8);

        doc.setFontSize(7.5);
        doc.setTextColor(ph.severidad === 'critico' ? 220 : ph.severidad === 'precaucion' ? 180 : 22, ph.severidad === 'critico' ? 38 : ph.severidad === 'precaucion' ? 83 : 163, ph.severidad === 'critico' ? 38 : ph.severidad === 'precaucion' ? 9 : 74);
        doc.text(`SEVERIDAD: ${statusLabel(ph.severidad).toUpperCase()}  |  GPS: ${loc ? `${Number(loc.lat).toFixed(5)}, ${Number(loc.lon).toFixed(5)}` : 'N/A'}`, tx, y + 14);

        doc.setTextColor(30, 41, 59);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        const notesBlock = [
          `Hallazgo: ${ph.hallazgo || 'Sin registro'}`,
          `Causa probable: ${ph.causaProbable || 'No especificada'}`,
          `Accion correctiva: ${ph.accionCorrectiva || 'No especificada'}`,
          `Responsable: ${ph.responsable || 'No asignado'}  |  Fecha: ${(ph.timestamp || '').slice(0, 10)}`
        ].join('\n');
        const lines = doc.splitTextToSize(notesBlock, maxTw);
        doc.text(lines, tx, y + 21);

        y += 82;
      }
    }

    // Pies de página numerados
    const pageCount = doc.internal.getNumberOfPages();
    for (let p = 1; p <= pageCount; p++) {
      doc.setPage(p);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text('INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA — Inspección Ferroviaria SICT / ARTF / AREMA', margin, pageH - 8);
      doc.text(`Página ${p} de ${pageCount}`, pageW - margin, pageH - 8, { align: 'right' });
    }

    const filename = `Inspeccion_Vias_Greembier_Gimsa_Dictamen_${overrideLocationId ? locs[0].km.replace(/\s+/g, '') : todayStr()}.pdf`;
    doc.save(filename);
    showToast(`Dictamen PDF descargado: ${filename}`, 'success');
  }

  // =========================================================================
  // MÓDULO 7: RESPALDOS COMPRIMIDOS (LZ-STRING) Y EXCEL (SheetJS)
  // =========================================================================
  function updateBackupStats() {
    $('#stat-locs').textContent = state.locations.length;
    $('#stat-inv').textContent = state.inventory.length;
    $('#stat-photos').textContent = state.photos.length;
  }

  async function exportFullCompressedBackup() {
    try {
      const payload = {
        locations: await db.locations.toArray(),
        inventory: await db.inventory.toArray(),
        photos: await db.photos.toArray(),
        inspections: await db.inspections.toArray()
      };
      const rawJson = JSON.stringify(payload);
      const compressed = window.LZString.compressToBase64(rawJson);

      const envelope = {
        app: 'INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA',
        version: 1,
        compressed: true,
        algorithm: 'LZString-Base64',
        exportedAt: new Date().toISOString(),
        counts: {
          locations: payload.locations.length,
          inventory: payload.inventory.length,
          photos: payload.photos.length
        },
        data: compressed
      };

      const blob = new Blob([JSON.stringify(envelope)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Inspeccion_Vias_Greembier_Gimsa_Respaldo_${todayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Respaldo comprimido (.json) exportado con éxito.', 'success');
    } catch (err) {
      showToast('Error al generar respaldo: ' + err.message, 'error');
    }
  }

  function getRecordUpdatedTimestamp(rec) {
    if (!rec) return 0;
    const raw = rec.updatedAt || rec.timestamp || rec.createdAt || rec.inspeccionFecha || rec.fecha || '';
    const parsed = Date.parse(raw);
    return isNaN(parsed) ? 0 : parsed;
  }

  /**
   * Fusión inteligente por tabla usando Dexie bulkPut:
   * - Conserva todos los registros existentes que no vengan en el respaldo.
   * - Agrega los registros nuevos cuyo ID no exista localmente.
   * - Actualiza registros coincidentes por ID ÚNICAMENTE si el respaldo tiene fecha más reciente.
   */
  async function smartMergeTable(table, incomingRecords) {
    const existing = await table.toArray();
    const existingMap = new Map(existing.map((r) => [r.id, r]));
    const toPut = [];
    let added = 0;
    let updated = 0;
    let skipped = 0;

    for (const rec of incomingRecords || []) {
      if (rec && rec.id !== undefined && rec.id !== null && existingMap.has(rec.id)) {
        const currentRec = existingMap.get(rec.id);
        const incomingTs = getRecordUpdatedTimestamp(rec);
        const currentTs = getRecordUpdatedTimestamp(currentRec);
        if (incomingTs > currentTs) {
          toPut.push(rec);
          updated++;
        } else {
          skipped++;
        }
      } else if (rec) {
        toPut.push(rec);
        added++;
      }
    }

    if (toPut.length > 0) {
      await table.bulkPut(toPut);
    }

    return { added, updated, skipped };
  }

  /**
   * Lee el archivo .json seleccionado y abre el modal de confirmación previa
   * sin modificar IndexedDB hasta que el usuario elija Fusionar o Reemplazar.
   */
  async function openBackupImportModal(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      let payload;

      if (parsed.compressed && parsed.data) {
        const decompressed = window.LZString.decompressFromBase64(parsed.data);
        if (!decompressed) throw new Error('No se pudo descomprimir el archivo de respaldo.');
        payload = JSON.parse(decompressed);
      } else if (parsed.locations) {
        payload = parsed;
      } else {
        throw new Error('Formato de respaldo no reconocido.');
      }

      const normalizedPayload = {
        locations: Array.isArray(payload.locations) ? payload.locations : [],
        inventory: Array.isArray(payload.inventory) ? payload.inventory : [],
        photos: Array.isArray(payload.photos) ? payload.photos : [],
        inspections: Array.isArray(payload.inspections) ? payload.inspections : []
      };

      state.pendingBackupImport = {
        filename: file.name,
        exportedAt: parsed.exportedAt || null,
        payload: normalizedPayload
      };

      $('#import-preview-filename').textContent = file.name;
      $('#import-preview-date').textContent = parsed.exportedAt
        ? new Date(parsed.exportedAt).toLocaleString('es-MX')
        : 'No especificada';
      $('#import-preview-locs').textContent = normalizedPayload.locations.length;
      $('#import-preview-inv').textContent = normalizedPayload.inventory.length;
      $('#import-preview-photos').textContent = normalizedPayload.photos.length;
      $('#import-preview-current-note').textContent = `Actualmente en este equipo: ${state.locations.length} ubicaciones, ${state.inventory.length} piezas de inventario y ${state.photos.length} fotografías.`;

      // Reiniciar vista del modal al paso de selección
      $('#import-step-choose').classList.remove('hidden');
      $('#import-step-replace-confirm').classList.add('hidden');

      openModal('modal-backup-import');
    } catch (err) {
      state.pendingBackupImport = null;
      showToast('Error al leer el archivo de respaldo: ' + err.message, 'error', 5000);
    }
  }

  /**
   * Ejecuta la importación confirmada ('merge' o 'replace'), actualiza todas las vistas
   * (Mapa, Inventario y Tablero de gráficas) y notifica el resumen exacto.
   */
  async function executeBackupImport(mode) {
    if (!state.pendingBackupImport) return;
    const { payload } = state.pendingBackupImport;

    try {
      let summaryMsg = '';

      if (mode === 'replace') {
        await db.transaction('rw', db.locations, db.inventory, db.photos, db.inspections, async () => {
          await db.locations.clear();
          await db.inventory.clear();
          await db.photos.clear();
          await db.inspections.clear();

          if (payload.locations.length) await db.locations.bulkPut(payload.locations);
          if (payload.inventory.length) await db.inventory.bulkPut(payload.inventory);
          if (payload.photos.length) await db.photos.bulkPut(payload.photos);
          if (payload.inspections.length) await db.inspections.bulkPut(payload.inspections);
        });

        summaryMsg = `Base de datos reemplazada: ${payload.locations.length} ubicaciones, ${payload.inventory.length} piezas de inventario y ${payload.photos.length} fotos restauradas.`;
      } else {
        let locRes, invRes, phRes;
        await db.transaction('rw', db.locations, db.inventory, db.photos, db.inspections, async () => {
          locRes = await smartMergeTable(db.locations, payload.locations);
          invRes = await smartMergeTable(db.inventory, payload.inventory);
          phRes = await smartMergeTable(db.photos, payload.photos);
          await smartMergeTable(db.inspections, payload.inspections);
        });

        const totalPhotosImported = phRes.added + phRes.updated;
        const totalInvImported = invRes.added + invRes.updated;
        summaryMsg = `Fusión completada: ${locRes.added} ubicaciones agregadas, ${locRes.updated} actualizadas, ${totalInvImported} piezas de inventario procesadas y ${totalPhotosImported} fotos importadas.`;
      }

      closeModal('modal-backup-import');
      state.pendingBackupImport = null;

      // Refrescar automáticamente mapa, inventario, evidencias y gráficas del tablero
      await loadAllData();
      fitMapToAllLocations();
      renderDashboard();
      renderGlobalPhotos();

      showToast(summaryMsg, 'success', 6500);
    } catch (err) {
      showToast('Error al procesar el respaldo: ' + err.message, 'error', 5500);
    }
  }

  function exportExcelWorkbook() {
    if (!window.XLSX) {
      showToast('Librería SheetJS (xlsx) no cargada.', 'error');
      return;
    }

    const wb = XLSX.utils.book_new();

    // Hoja 1: Ubicaciones_Via
    const sheetLocs = state.locations.map((l) => ({
      Codigo: l.code,
      Linea: l.linea,
      Division: l.division,
      Subdivision: l.subdivision || '',
      Cadenamiento_KM: l.km,
      Clase_Via: l.claseVia,
      Tipo_Trazado: l.trazado,
      Location_Google_Earth: l.locationDMS || formatGoogleEarthDMS(l.lat, l.lon),
      Latitud: l.lat,
      Longitud: l.lon,
      Precision_m: l.precision ?? '',
      Elevacion_m: l.elevation ?? '',
      Escantillon_mm: l.escantillon,
      Peralte_mm: l.peralte || 0,
      Alabeo_mm: l.alabeo || 0,
      Estado_Normativo: statusLabel(l.status),
      Fecha_Inspeccion: l.inspeccionFecha || '',
      Inspector: l.inspector || '',
      Notas_Generales: l.notasGenerales || ''
    }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetLocs), 'Ubicaciones_Via');

    // Hoja 2: Inventario_Herrajes
    const sheetInv = state.inventory.map((i) => {
      const loc = state.locations.find((l) => l.id === i.locationId);
      return {
        Cadenamiento_KM: loc ? loc.km : '',
        Linea: loc ? loc.linea : '',
        Categoria: i.categoria,
        ID_Pieza: i.piezaId || '',
        Fabricante: i.fabricante || '',
        Cantidad: i.cantidad || 1,
        Estado: statusLabel(i.estado),
        Especificaciones: formatComponentSpecs(i.categoria, i.detalles).replace(/<[^>]+>/g, ''),
        Detalles_JSON: JSON.stringify(i.detalles || {}),
        Notas: i.notas || ''
      };
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheetInv), 'Inventario_Herrajes');

    // Hoja 3: Hallazgos_Criticos
    const critRows = [];
    state.locations
      .filter((l) => l.status !== 'optimo')
      .forEach((l) => {
        const locPhotos = state.photos.filter((p) => p.locationId === l.id);
        if (locPhotos.length) {
          locPhotos.forEach((p) => {
            critRows.push({
              Cadenamiento_KM: l.km,
              Linea: l.linea,
              Clase_Via: l.claseVia,
              Latitud: l.lat,
              Longitud: l.lon,
              Severidad: statusLabel(p.severidad),
              Componente: p.componentLabel || '',
              Recuadros_Rojos: (p.boxes || []).filter((b) => b.color === 'red').length,
              Recuadros_Amarillos: (p.boxes || []).filter((b) => b.color === 'yellow').length,
              Hallazgo: p.hallazgo || '',
              Causa_Probable: p.causaProbable || '',
              Accion_Correctiva: p.accionCorrectiva || '',
              Responsable: p.responsable || ''
            });
          });
        } else {
          critRows.push({
            Cadenamiento_KM: l.km,
            Linea: l.linea,
            Clase_Via: l.claseVia,
            Latitud: l.lat,
            Longitud: l.lon,
            Severidad: statusLabel(l.status),
            Componente: 'Geometría de Vía',
            Recuadros_Rojos: 0,
            Recuadros_Amarillos: 0,
            Hallazgo: l.notasGenerales || `Escantillón ${l.escantillon} mm, Alabeo ${l.alabeo} mm`,
            Causa_Probable: '',
            Accion_Correctiva: '',
            Responsable: l.inspector || ''
          });
        }
      });

    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(critRows.length ? critRows : [{ Mensaje: 'Sin hallazgos críticos ni de precaución' }]),
      'Hallazgos_Criticos'
    );

    const fname = `Inspeccion_Vias_Greembier_Gimsa_Inventario_${todayStr()}.xlsx`;
    XLSX.writeFile(wb, fname);
    showToast(`Libro Excel exportado: ${fname}`, 'success');
  }

  function downloadEmptyExcelTemplate() {
    if (!window.XLSX) return;
    const wb = XLSX.utils.book_new();

    const tplLocs = [
      {
        Linea: 'Línea M',
        Division: 'División Norte',
        Subdivision: 'Subdiv. Saltillo',
        Cadenamiento_KM: 'KM 045+500',
        Clase_Via: 4,
        Tipo_Trazado: 'Tangente',
        Location_Google_Earth: '26°54\'57.12"N 101°27\'44.74"W',
        Latitud: 26.915867,
        Longitud: -101.462428,
        Precision_m: 4,
        Elevacion_m: 604.32,
        Escantillon_mm: 1435,
        Peralte_mm: 0,
        Alabeo_mm: 2,
        Fecha_Inspeccion: todayStr(),
        Inspector: 'Nombre Inspector',
        Notas_Generales: 'Fila de ejemplo (puede editarla o agregar más filas)'
      }
    ];
    const tplInv = [
      {
        Cadenamiento_KM: 'KM 045+500',
        Categoria: 'Riel',
        ID_Pieza: 'RL-136-0455',
        Fabricante: 'ArcelorMittal',
        Cantidad: 2,
        Estado: 'Óptimo',
        Detalles_JSON: JSON.stringify({ calibre: '136 RE', tipoUnion: 'Soldadura eléctrica', desgasteVertical: 2, desgasteLateral: 1, defectosSuperficiales: 'Ninguno' }),
        Notas: 'Ejemplo de carga masiva'
      }
    ];

    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(tplLocs), 'Ubicaciones_Via');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(tplInv), 'Inventario_Herrajes');
    XLSX.writeFile(wb, 'Inspeccion_Vias_Greembier_Gimsa_Plantilla_Carga.xlsx');
    showToast('Plantilla Excel vacía descargada.', 'success');
  }

  async function importFromExcelFile(file) {
    if (!file || !window.XLSX) return;
    try {
      const data = await file.arrayBuffer();
      const wb = XLSX.read(data, { type: 'array' });

      let locsAdded = 0;
      let invAdded = 0;
      const kmToLocId = new Map();
      state.locations.forEach((l) => kmToLocId.set(formatKm(l.km), l.id));

      // 1. Importar Ubicaciones_Via
      if (wb.Sheets['Ubicaciones_Via']) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets['Ubicaciones_Via']);
        for (const r of rows) {
          if (!r.Cadenamiento_KM && !r.Latitud && !r.Location_Google_Earth) continue;
          const km = formatKm(r.Cadenamiento_KM || 'KM 000+000');
          const geParsed = r.Location_Google_Earth ? parseGoogleEarthLocation(String(r.Location_Google_Earth)) : null;
          const latVal = r.Latitud !== undefined && r.Latitud !== '' ? Number(r.Latitud) : geParsed ? geParsed.lat : 25.55;
          const lonVal = r.Longitud !== undefined && r.Longitud !== '' ? Number(r.Longitud) : geParsed ? geParsed.lon : -100.65;
          const escantillon = Number(r.Escantillon_mm || 1435);
          const peralte = Number(r.Peralte_mm || 0);
          const alabeo = Number(r.Alabeo_mm || 0);
          const claseVia = Number(r.Clase_Via || 4);
          const geom = evaluateGeometry(escantillon, peralte, alabeo, claseVia);

          const newId = await db.locations.add({
            code: r.Codigo || `IMP-${km.replace(/[^\d]/g, '')}`,
            linea: String(r.Linea || 'Línea M'),
            division: String(r.Division || 'División Norte'),
            subdivision: String(r.Subdivision || ''),
            km,
            kmNumeric: parseKmToNumeric(km),
            claseVia,
            trazado: String(r.Tipo_Trazado || 'Tangente'),
            lat: latVal,
            lon: lonVal,
            locationDMS: geParsed ? geParsed.dms : formatGoogleEarthDMS(latVal, lonVal),
            precision: r.Precision_m !== undefined && r.Precision_m !== '' ? Number(r.Precision_m) : 5,
            elevation: r.Elevacion_m !== undefined && r.Elevacion_m !== '' ? Number(r.Elevacion_m) : null,
            status: geom.status,
            escantillon,
            peralte,
            alabeo,
            inspeccionFecha: String(r.Fecha_Inspeccion || todayStr()),
            inspector: String(r.Inspector || 'Carga Excel'),
            notasGenerales: String(r.Notas_Generales || ''),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString()
          });
          kmToLocId.set(km, newId);
          locsAdded++;
        }
      }

      // 2. Importar Inventario_Herrajes
      if (wb.Sheets['Inventario_Herrajes']) {
        const rows = XLSX.utils.sheet_to_json(wb.Sheets['Inventario_Herrajes']);
        for (const r of rows) {
          const km = formatKm(r.Cadenamiento_KM);
          const locId = kmToLocId.get(km);
          if (!locId) continue;

          let detalles = {};
          try {
            if (r.Detalles_JSON) detalles = JSON.parse(r.Detalles_JSON);
          } catch (_) {}

          const stRaw = String(r.Estado || 'optimo').toLowerCase();
          const manualStatus = stRaw.includes('cr') ? 'critico' : stRaw.includes('pre') ? 'precaucion' : 'optimo';
          const cat = String(r.Categoria || 'Riel');
          const evalRes = evaluateComponentRules(cat, detalles, manualStatus);

          await db.inventory.add({
            locationId: locId,
            categoria: cat,
            piezaId: String(r.ID_Pieza || 'IMP-001'),
            fabricante: String(r.Fabricante || ''),
            cantidad: Number(r.Cantidad || 1),
            estado: evalRes.estado,
            detalles,
            notas: String(r.Notas || ''),
            updatedAt: new Date().toISOString()
          });
          await recalculateLocationStatus(locId);
          invAdded++;
        }
      }

      await loadAllData();
      fitMapToAllLocations();
      showToast(`Importación Excel completada: ${locsAdded} ubicaciones y ${invAdded} herrajes.`, 'success');
    } catch (err) {
      showToast('Error al importar Excel: ' + err.message, 'error');
    }
  }

  // =========================================================================
  // PRECARGA DE TESELAS OFFLINE (ZOOM 13 AL 16) Y GESTIÓN DE CACHÉ DE MAPAS
  // =========================================================================
  const MAP_TILES_CACHE = 'trackinspect-map-tiles-v1';
  const PRELOAD_MIN_ZOOM = 13;
  const PRELOAD_MAX_ZOOM = 16;
  const MAX_PRELOAD_BATCH = 1200;

  function latLonToTile(lat, lon, zoom) {
    const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
    const latRad = (clampedLat * Math.PI) / 180;
    const n = Math.pow(2, zoom);
    const x = Math.floor(((lon + 180) / 360) * n);
    const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
    return {
      x: Math.max(0, Math.min(n - 1, x)),
      y: Math.max(0, Math.min(n - 1, y))
    };
  }

  function resolvePreloadLayers(choice) {
    if (choice === 'both') return ['street', 'satellite'];
    if (choice === 'street') return ['street'];
    if (choice === 'satellite') return ['satellite'];
    return [state.currentBaseLayer === 'satellite' ? 'satellite' : 'street'];
  }

  function buildTileUrl(layer, z, x, y) {
    if (layer === 'satellite') {
      return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
    }
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`;
  }

  function calculateBoundsTilePlan(bounds, layerChoice) {
    const layers = resolvePreloadLayers(layerChoice);
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    const perZoom = {};
    let totalCount = 0;

    for (let z = PRELOAD_MIN_ZOOM; z <= PRELOAD_MAX_ZOOM; z++) {
      const nwTile = latLonToTile(ne.lat, sw.lng, z);
      const seTile = latLonToTile(sw.lat, ne.lng, z);
      const minX = Math.min(nwTile.x, seTile.x);
      const maxX = Math.max(nwTile.x, seTile.x);
      const minY = Math.min(nwTile.y, seTile.y);
      const maxY = Math.max(nwTile.y, seTile.y);
      const countZoom = (maxX - minX + 1) * (maxY - minY + 1) * layers.length;
      perZoom[z] = { minX, maxX, minY, maxY, count: countZoom };
      totalCount += countZoom;
    }

    return { layers, perZoom, totalCount };
  }

  function buildTileUrlsFromPlan(plan, cap = MAX_PRELOAD_BATCH) {
    const urls = [];
    for (let z = PRELOAD_MIN_ZOOM; z <= PRELOAD_MAX_ZOOM; z++) {
      const r = plan.perZoom[z];
      for (const layer of plan.layers) {
        for (let x = r.minX; x <= r.maxX; x++) {
          for (let y = r.minY; y <= r.maxY; y++) {
            urls.push(buildTileUrl(layer, z, x, y));
            if (urls.length >= cap) return urls;
          }
        }
      }
    }
    return urls;
  }

  function updatePreloadModalSummary() {
    if (!state.map) return;
    const choice = $('#preload-layer-choice').value;
    const bounds = state.map.getBounds();
    const plan = calculateBoundsTilePlan(bounds, choice);
    const layerDesc =
      plan.layers.length === 2
        ? 'Calle + Satélite'
        : plan.layers[0] === 'satellite'
        ? 'Satélite (Esri World Imagery)'
        : 'Calle (Esri World Street Map)';
    const estMb = ((Math.min(plan.totalCount, MAX_PRELOAD_BATCH) * 22) / 1024).toFixed(1);
    const isLarge = plan.totalCount > 500;

    $('#preload-modal-summary').innerHTML = `
      <div class="flex items-center justify-between">
        <span class="font-bold text-slate-600 dark:text-slate-400">Zoom actual / Niveles a descargar:</span>
        <span class="font-mono-tech font-extrabold text-slate-900 dark:text-white">Z${state.map.getZoom()} → Z13–Z16</span>
      </div>
      <div class="flex items-center justify-between">
        <span class="font-bold text-slate-600 dark:text-slate-400">Capa seleccionada:</span>
        <span class="font-bold text-slate-900 dark:text-white">${escapeHtml(layerDesc)}</span>
      </div>
      <div class="flex items-center justify-between">
        <span class="font-bold text-slate-600 dark:text-slate-400">Teselas en área visible (Z13–Z16):</span>
        <span class="font-mono-tech font-extrabold ${isLarge ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}">${plan.totalCount.toLocaleString('es-MX')} teselas (~${estMb} MB)</span>
      </div>
      <div class="grid grid-cols-4 gap-1 pt-1 text-center font-mono-tech text-[10px]">
        ${[13, 14, 15, 16]
          .map((z) => `<div class="rounded bg-white dark:bg-slate-900 py-1 border border-slate-200 dark:border-slate-700"><div class="text-slate-400">Z${z}</div><div class="font-bold">${plan.perZoom[z].count}</div></div>`)
          .join('')}
      </div>
      ${
        isLarge
          ? `<div class="mt-1 p-2 rounded-lg bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 text-[11px] font-semibold">Área muy amplia: se limitará a ${MAX_PRELOAD_BATCH} teselas si descargas todo, o puedes acercar a Zoom 13 para precargar exactamente tu tramo.</div>`
          : ''
      }
    `;

    $('#btn-preload-zoom-center').classList.toggle('hidden', state.map.getZoom() >= 13);
    $('#btn-preload-start-label').textContent =
      plan.totalCount > MAX_PRELOAD_BATCH
        ? `Precargar Área Visible (hasta ${MAX_PRELOAD_BATCH} teselas)`
        : `Iniciar Precarga (${plan.totalCount} teselas Z13–Z16)`;
  }

  function openPreloadMapModal() {
    if (!state.map) return;
    if (state.preload.active) {
      showToast('Ya hay una precarga de mapa en progreso.', 'warning');
      return;
    }
    if (!('caches' in window)) {
      showToast('La API de Caché offline requiere abrir la app desde http://localhost o HTTPS.', 'warning');
      return;
    }
    $('#preload-layer-choice').value = 'current';
    updatePreloadModalSummary();
    openModal('modal-preload-map');
  }

  async function startMapZonePreload(bounds, layerChoice) {
    if (!('caches' in window)) {
      showToast('CacheStorage no disponible en este contexto (usa http/https para precarga offline).', 'warning');
      return;
    }

    const plan = calculateBoundsTilePlan(bounds, layerChoice);
    const urls = buildTileUrlsFromPlan(plan, MAX_PRELOAD_BATCH);
    if (!urls.length) {
      showToast('No se calcularon teselas para esta zona.', 'warning');
      return;
    }

    closeModal('modal-preload-map');
    state.preload.active = true;
    state.preload.cancelled = false;

    const card = $('#preload-progress-card');
    const bar = $('#preload-progress-bar');
    const countsEl = $('#preload-progress-counts');
    const pctEl = $('#preload-progress-pct');
    const detailEl = $('#preload-progress-detail');
    card.classList.remove('hidden');

    let done = 0;
    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    const total = urls.length;

    const updateUI = () => {
      const pct = Math.round((done / total) * 100);
      bar.style.width = `${pct}%`;
      countsEl.textContent = `${done} / ${total} teselas (Z13–Z16)`;
      pctEl.textContent = `${pct}%`;
      detailEl.textContent = `Nuevas: ${downloaded} • Ya cacheadas: ${skipped}${failed ? ` • Error: ${failed}` : ''}`;
    };
    updateUI();

    try {
      const cache = await caches.open(MAP_TILES_CACHE);
      let cursor = 0;
      const concurrency = 6;

      const worker = async () => {
        while (cursor < total && !state.preload.cancelled) {
          const url = urls[cursor++];
          try {
            const existing = await cache.match(url);
            if (existing) {
              skipped++;
            } else {
              let res;
              try {
                res = await fetch(url, { mode: 'cors' });
              } catch (_) {
                res = await fetch(url, { mode: 'no-cors' });
              }
              if (res && (res.ok || res.type === 'opaque')) {
                await cache.put(url, res);
                downloaded++;
              } else {
                failed++;
              }
            }
          } catch (_) {
            failed++;
          }
          done++;
          updateUI();
        }
      };

      await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));

      await updateTileCacheBadge();

      if (state.preload.cancelled) {
        showToast(`Precarga cancelada (${downloaded} nuevas teselas guardadas en caché).`, 'warning');
      } else {
        showToast(`Mapa de zona listo offline: ${downloaded} descargadas y ${skipped} ya en caché (Z13–Z16).`, 'success');
      }
    } catch (err) {
      showToast('Error al precargar teselas de mapa: ' + err.message, 'error');
    } finally {
      state.preload.active = false;
      setTimeout(() => {
        if (!state.preload.active) card.classList.add('hidden');
      }, 1600);
    }
  }

  async function updateTileCacheBadge() {
    const badge = $('#badge-cached-tiles');
    const infoEl = $('#backup-tile-cache-info');
    if (!('caches' in window)) {
      if (badge) badge.textContent = '0';
      if (infoEl) infoEl.textContent = 'Caché de teselas disponible al ejecutar en servidor local/HTTPS.';
      return;
    }
    try {
      const cache = await caches.open(MAP_TILES_CACHE);
      const keys = await cache.keys();
      const count = keys.length;
      if (badge) badge.textContent = String(count);
      if (infoEl) {
        const approxMb = ((count * 22) / 1024).toFixed(1);
        infoEl.textContent = `${count.toLocaleString('es-MX')} teselas de mapa guardadas offline (~${approxMb} MB). Limpiar teselas nunca borra IndexedDB.`;
      }
    } catch (_) {}
  }

  async function clearMapTileCacheOnly() {
    if (!('caches' in window)) return;
    if (!confirm('¿Limpiar únicamente las teselas de mapa cacheadas? Tus ubicaciones, inventarios y fotografías en IndexedDB permanecerán 100% intactos.')) return;
    await caches.delete(MAP_TILES_CACHE);
    await updateTileCacheBadge();
    showToast('Caché de teselas limpiada. IndexedDB intacto.', 'info');
  }

  // =========================================================================
  // PWA: SERVICE WORKER Y BOTÓN DE INSTALACIÓN
  // =========================================================================
  function initPWA() {
    // Solicitar almacenamiento persistente para proteger IndexedDB (Dexie) y caché de teselas
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }

    // Registrar Service Worker SOLO bajo http/https (evita errores en consola al abrir con file://)
    if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
      navigator.serviceWorker
        .register('./sw.js')
        .then((reg) => {
          // Detectar actualizaciones del Service Worker sin borrar ni reiniciar IndexedDB
          reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'activated' && navigator.serviceWorker.controller) {
                showToast('App actualizada offline (tus datos en IndexedDB están intactos).', 'info');
              }
            });
          });
        })
        .catch(() => {});
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      const btn = $('#btn-install-pwa');
      if (btn) btn.classList.remove('hidden');
    });

    const installBtn = $('#btn-install-pwa');
    if (installBtn) {
      installBtn.addEventListener('click', async () => {
        if (!state.deferredInstallPrompt) return;
        state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          showToast('INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA instalada como aplicación.', 'success');
        }
        state.deferredInstallPrompt = null;
        installBtn.classList.add('hidden');
      });
    }

    const updateOnlineBadge = () => {
      const online = navigator.onLine;
      const badge = $('#sidebar-offline-badge');
      const mob = $('#mobile-net-badge');
      if (badge) {
        badge.innerHTML = online
          ? '<span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span> Local + Red'
          : '<span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span> 100% Offline';
      }
      if (mob) mob.textContent = online ? 'Online' : 'Offline';
    };
    window.addEventListener('online', updateOnlineBadge);
    window.addEventListener('offline', updateOnlineBadge);
    updateOnlineBadge();
  }

  // =========================================================================
  // REGISTRO DE EVENTOS DOM Y ARRANQUE
  // =========================================================================
  function bindEvents() {
    // Navegación
    $$('[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    // Menú Principal y Botón Flotante (+) de Accesos Rápidos a Formularios
    const homePdfBtn = $('#home-btn-quick-pdf');
    if (homePdfBtn) homePdfBtn.addEventListener('click', () => switchView('reports'));

    $$('[data-quick-form]').forEach((btn) => {
      btn.addEventListener('click', () => openQuickForm(btn.dataset.quickForm));
    });

    $('#fab-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFabMenu();
    });
    document.addEventListener('click', (e) => {
      const fab = $('#fab-container');
      if (fab && !fab.contains(e.target)) toggleFabMenu(false);
    });

    // Formulario 2: Inspección Geométrica Rápida
    $('#geom-location-id').addEventListener('change', loadGeometryModalFieldsForSelectedLocation);
    ['#geom-escantillon', '#geom-peralte', '#geom-alabeo'].forEach((sel) => {
      $(sel).addEventListener('input', updateGeometryModalLiveAlert);
      $(sel).addEventListener('change', updateGeometryModalLiveAlert);
    });
    $('#btn-geom-new-loc').addEventListener('click', () => {
      closeModal('modal-geometry');
      openLocationModal(null);
    });
    $('#form-geometry').addEventListener('submit', saveGeometryForm);

    // Formulario 4: Selector Rápido de Captura Fotográfica
    $('#input-camera-quick').addEventListener('change', (e) => {
      const locId = $('#quick-photo-location-id').value;
      closeModal('modal-quick-photo');
      handlePhotoFilesSelected(e.target.files, locId);
      e.target.value = '';
    });
    $('#input-gallery-quick').addEventListener('change', (e) => {
      const locId = $('#quick-photo-location-id').value;
      closeModal('modal-quick-photo');
      handlePhotoFilesSelected(e.target.files, locId);
      e.target.value = '';
    });

    // Tema
    $('#btn-theme-toggle').addEventListener('click', toggleTheme);
    $('#btn-theme-toggle-mobile').addEventListener('click', toggleTheme);

    // Controles del Mapa
    $('#btn-layer-street').addEventListener('click', () => setMapBaseLayer('street'));
    $('#btn-layer-satellite').addEventListener('click', () => setMapBaseLayer('satellite'));
    $('#btn-gps-locate').addEventListener('click', () => locateUserGPS(false));
    $('#btn-gps-register-here').addEventListener('click', () => {
      if (state.lastGps) openLocationModal(null, state.lastGps);
    });
    $('#btn-preload-map').addEventListener('click', openPreloadMapModal);
    $('#preload-layer-choice').addEventListener('change', updatePreloadModalSummary);
    $('#btn-preload-start-visible').addEventListener('click', () => {
      startMapZonePreload(state.map.getBounds(), $('#preload-layer-choice').value);
    });
    $('#btn-preload-zoom-center').addEventListener('click', () => {
      const choice = $('#preload-layer-choice').value;
      closeModal('modal-preload-map');
      state.map.setZoom(13, { animate: false });
      setTimeout(() => startMapZonePreload(state.map.getBounds(), choice), 180);
    });
    $('#btn-cancel-preload').addEventListener('click', () => {
      state.preload.cancelled = true;
    });
    $('#btn-clear-tile-cache').addEventListener('click', clearMapTileCacheOnly);
    $('#btn-new-location').addEventListener('click', () => openLocationModal(null));
    $('#btn-fit-bounds').addEventListener('click', fitMapToAllLocations);

    $('#map-search').addEventListener('input', (e) => {
      state.mapSearchQuery = e.target.value;
      renderMapMarkers();
    });

    $$('.map-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.mapStatusFilter = btn.dataset.mapFilter;
        $$('.map-filter-btn').forEach((b) => b.classList.remove('bg-white', 'dark:bg-slate-700', 'shadow-sm'));
        btn.classList.add('bg-white', 'dark:bg-slate-700', 'shadow-sm');
        renderMapMarkers();
      });
    });

    // Drawer de Ubicación
    $('#drawer-btn-close').addEventListener('click', closeLocationDrawer);
    $('#drawer-btn-edit').addEventListener('click', () => {
      if (state.selectedLocationId) openLocationModal(state.selectedLocationId);
    });
    $('#drawer-btn-delete').addEventListener('click', () => {
      if (state.selectedLocationId) deleteLocation(state.selectedLocationId);
    });
    $('#drawer-btn-pdf').addEventListener('click', () => {
      if (state.selectedLocationId) generatePDFReport(state.selectedLocationId);
    });
    $('#drawer-btn-add-comp').addEventListener('click', () => {
      if (state.selectedLocationId) openComponentModal(state.selectedLocationId, null);
    });
    $$('.drawer-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchDrawerTab(btn.dataset.drawerTab));
    });

    // Inputs de Cámara y Galería (Drawer + Vista Global)
    $('#input-camera-drawer').addEventListener('change', (e) => {
      handlePhotoFilesSelected(e.target.files, state.selectedLocationId);
      e.target.value = '';
    });
    $('#input-gallery-drawer').addEventListener('change', (e) => {
      handlePhotoFilesSelected(e.target.files, state.selectedLocationId);
      e.target.value = '';
    });
    $('#input-camera-global').addEventListener('change', (e) => {
      handlePhotoFilesSelected(e.target.files, $('#photos-target-location').value);
      e.target.value = '';
    });
    $('#input-gallery-global').addEventListener('change', (e) => {
      handlePhotoFilesSelected(e.target.files, $('#photos-target-location').value);
      e.target.value = '';
    });

    // Filtros de Vista Global de Fotos
    $$('.photo-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.photoFilter = btn.dataset.photoFilter;
        $$('.photo-filter-btn').forEach((b) => {
          b.className = 'photo-filter-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700';
        });
        btn.className = 'photo-filter-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600 text-white';
        renderGlobalPhotos();
      });
    });

    // Modal Ubicación (incluye sincronización bidireccional Google Earth DMS <-> Lat/Lon)
    $('#form-location').addEventListener('submit', saveLocationForm);
    $('#loc-google-earth').addEventListener('input', syncLatLonFromGoogleEarth);
    $('#loc-google-earth').addEventListener('paste', () => setTimeout(syncLatLonFromGoogleEarth, 10));
    $('#loc-lat').addEventListener('input', syncGoogleEarthFromLatLon);
    $('#loc-lon').addEventListener('input', syncGoogleEarthFromLatLon);
    ['#loc-escantillon', '#loc-peralte', '#loc-alabeo', '#loc-clase'].forEach((sel) => {
      $(sel).addEventListener('input', updateLocationGeometryLiveAlert);
      $(sel).addEventListener('change', updateLocationGeometryLiveAlert);
    });
    $('#btn-loc-use-gps').addEventListener('click', () => {
      if (state.lastGps) {
        $('#loc-lat').value = state.lastGps.lat.toFixed(6);
        $('#loc-lon').value = state.lastGps.lon.toFixed(6);
        $('#loc-precision').value = state.lastGps.accuracy;
        syncGoogleEarthFromLatLon();
        showToast('Coordenadas GPS cargadas en el formulario.', 'success');
      } else if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            $('#loc-lat').value = pos.coords.latitude.toFixed(6);
            $('#loc-lon').value = pos.coords.longitude.toFixed(6);
            $('#loc-precision').value = Math.round(pos.coords.accuracy);
            syncGoogleEarthFromLatLon();
            showToast(`GPS fijado (±${Math.round(pos.coords.accuracy)} m)`, 'success');
          },
          () => showToast('GPS no disponible. Ingresa coordenadas o pega Location de Google Earth.', 'warning')
        );
      }
    });

    // Modal Componente
    $('#comp-categoria').addEventListener('change', (e) => renderDynamicComponentFields(e.target.value, {}));
    $('#comp-estado').addEventListener('change', updateComponentLiveAlert);
    $('#form-component').addEventListener('submit', saveComponentForm);

    // Editor Canvas de Fotos
    initCanvasPointerEvents();
    $('#tool-box-red').addEventListener('click', () => setEditorTool('red'));
    $('#tool-box-yellow').addEventListener('click', () => setEditorTool('yellow'));
    $('#tool-select').addEventListener('click', () => setEditorTool('select'));
    $('#tool-undo').addEventListener('click', () => {
      state.editor.boxes.pop();
      state.editor.selectedBoxId = state.editor.boxes.length ? state.editor.boxes[state.editor.boxes.length - 1].id : null;
      syncEditorBoxesUI();
      renderEditorCanvas();
    });
    $('#tool-clear').addEventListener('click', () => {
      state.editor.boxes = [];
      state.editor.selectedBoxId = null;
      syncEditorBoxesUI();
      renderEditorCanvas();
    });
    $('#box-label-input').addEventListener('input', (e) => {
      const b = state.editor.boxes.find((x) => x.id === state.editor.selectedBoxId);
      if (b) {
        b.label = e.target.value;
        renderEditorCanvas();
      }
    });
    $('#btn-box-toggle-color').addEventListener('click', () => {
      const b = state.editor.boxes.find((x) => x.id === state.editor.selectedBoxId);
      if (b) {
        b.color = b.color === 'red' ? 'yellow' : 'red';
        syncEditorBoxesUI();
        renderEditorCanvas();
      }
    });
    $('#btn-box-delete').addEventListener('click', () => {
      state.editor.boxes = state.editor.boxes.filter((x) => x.id !== state.editor.selectedBoxId);
      state.editor.selectedBoxId = null;
      syncEditorBoxesUI();
      renderEditorCanvas();
    });
    $('#form-photo-notes').addEventListener('submit', saveAnnotatedPhoto);

    // Filtros Dashboard
    ['#dash-filter-linea', '#dash-filter-clase', '#dash-filter-from', '#dash-filter-to'].forEach((sel) => {
      $(sel).addEventListener('change', renderDashboard);
    });
    $('#dash-filter-reset').addEventListener('click', () => {
      $('#dash-filter-linea').value = 'all';
      $('#dash-filter-clase').value = 'all';
      $('#dash-filter-from').value = '';
      $('#dash-filter-to').value = '';
      renderDashboard();
    });

    // Reportes PDF
    ['#rep-filter-location', '#rep-filter-status', '#rep-km-min', '#rep-km-max', '#rep-date-from', '#rep-date-to'].forEach((sel) => {
      $(sel).addEventListener('change', updateReportPreviewScope);
      $(sel).addEventListener('input', updateReportPreviewScope);
    });
    $('#btn-generate-pdf').addEventListener('click', () => generatePDFReport(null));

    // Respaldos y Excel
    $('#btn-export-backup').addEventListener('click', exportFullCompressedBackup);
    $('#input-import-backup').addEventListener('change', (e) => {
      openBackupImportModal(e.target.files[0]);
      e.target.value = '';
    });
    $('#btn-confirm-import-merge').addEventListener('click', () => executeBackupImport('merge'));
    $('#btn-request-import-replace').addEventListener('click', () => {
      $('#import-step-choose').classList.add('hidden');
      $('#import-step-replace-confirm').classList.remove('hidden');
      refreshIcons();
    });
    $('#btn-cancel-replace-step').addEventListener('click', () => {
      $('#import-step-replace-confirm').classList.add('hidden');
      $('#import-step-choose').classList.remove('hidden');
    });
    $('#btn-confirm-import-replace').addEventListener('click', () => executeBackupImport('replace'));
    $('#btn-export-excel').addEventListener('click', exportExcelWorkbook);
    $('#btn-download-template').addEventListener('click', downloadEmptyExcelTemplate);
    $('#input-import-excel').addEventListener('change', (e) => {
      importFromExcelFile(e.target.files[0]);
      e.target.value = '';
    });
    $('#btn-reset-seed').addEventListener('click', async () => {
      if (!confirm('¿Restablecer los 5 puntos ferroviarios de prueba (Línea M / División Norte)? Se reemplazarán los datos actuales.')) return;
      await db.transaction('rw', db.locations, db.inventory, db.photos, db.inspections, async () => {
        await db.locations.clear();
        await db.inventory.clear();
        await db.photos.clear();
        await db.inspections.clear();
      });
      await seedDatabaseIfEmpty();
      await loadAllData();
      fitMapToAllLocations();
      showToast('Datos semilla restablecidos correctamente.', 'success');
    });

    // Cierre de modales
    $$('.modal-close-btn').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
  }

  // Exponer acciones usadas en botones dinámicos inline
  window.TrackApp = {
    editComponent: (compId) => {
      const it = state.inventory.find((i) => i.id === compId);
      if (it) openComponentModal(it.locationId, compId);
    },
    deleteComponent,
    viewPhoto: viewPhotoModal,
    reeditPhoto: reeditExistingPhoto,
    deletePhoto,
    focusLocation: focusLocationOnMap
  };

  // Arranque principal
  async function bootstrap() {
    initTheme();
    initPWA();
    initMap();
    bindEvents();

    const seeded = await seedDatabaseIfEmpty();
    await loadAllData();
    switchView('home');
    updateTileCacheBadge();
    refreshIcons();

    if (seeded) {
      showToast('Datos semilla cargados: 5 puntos de Línea M / División Norte.', 'info');
    }
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
