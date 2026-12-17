/**
 * INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA - Capa de Datos Local (Dexie.js / IndexedDB) y Motor Normativo SICT / ARTF / AREMA
 * Cero dependencias de Node.js - Compatible con file:// y servidores web estáticos.
 */

(function (global) {
  'use strict';

  // =========================================================================
  // 1. MOTOR NORMATIVO SICT / ARTF / AREMA
  // =========================================================================
  const TRACK_CLASSES = {
    1: { label: 'Clase 1', maxCargaKmh: 16, maxPasajKmh: 24, gaugeMin: 1422, gaugeMax: 1460, alabeoWarn: 14, alabeoCrit: 20, peralteMax: 152 },
    2: { label: 'Clase 2', maxCargaKmh: 40, maxPasajKmh: 48, gaugeMin: 1422, gaugeMax: 1460, alabeoWarn: 12, alabeoCrit: 18, peralteMax: 152 },
    3: { label: 'Clase 3', maxCargaKmh: 64, maxPasajKmh: 96, gaugeMin: 1422, gaugeMax: 1460, alabeoWarn: 10, alabeoCrit: 16, peralteMax: 152 },
    4: { label: 'Clase 4', maxCargaKmh: 96, maxPasajKmh: 128, gaugeMin: 1422, gaugeMax: 1460, alabeoWarn: 9,  alabeoCrit: 14, peralteMax: 152 },
    5: { label: 'Clase 5', maxCargaKmh: 128, maxPasajKmh: 145, gaugeMin: 1422, gaugeMax: 1454, alabeoWarn: 8,  alabeoCrit: 12, peralteMax: 152 },
    6: { label: 'Clase 6', maxCargaKmh: 177, maxPasajKmh: 177, gaugeMin: 1422, gaugeMax: 1448, alabeoWarn: 6,  alabeoCrit: 10, peralteMax: 152 }
  };

  const NOMINAL_GAUGE = 1435; // mm estándar internacional / SICT / AREMA

  function parseKmToNumeric(kmStr) {
    if (typeof kmStr === 'number') return kmStr;
    if (!kmStr) return 0;
    const cleaned = String(kmStr).toUpperCase().replace('KM', '').trim();
    const parts = cleaned.split('+');
    if (parts.length === 2) {
      const k = parseFloat(parts[0]) || 0;
      const m = parseFloat(parts[1]) || 0;
      return +(k + m / 1000).toFixed(3);
    }
    const n = parseFloat(cleaned.replace(/[^\d.]/g, ''));
    return isNaN(n) ? 0 : n;
  }

  function formatKm(input) {
    if (!input) return 'KM 000+000';
    const str = String(input).trim().toUpperCase();
    const match = str.match(/(\d+)\s*\+\s*(\d+)/);
    if (match) {
      const km = String(parseInt(match[1], 10)).padStart(3, '0');
      const m = String(parseInt(match[2], 10)).padStart(3, '0').slice(0, 3);
      return `KM ${km}+${m}`;
    }
    const num = parseFloat(str.replace(/[^\d.]/g, ''));
    if (!isNaN(num)) {
      const km = Math.floor(num);
      const m = Math.round((num - km) * 1000);
      return `KM ${String(km).padStart(3, '0')}+${String(m).padStart(3, '0')}`;
    }
    return str;
  }

  /**
   * Convierte Latitud/Longitud decimal al formato "Location" de Google Earth (DMS).
   * Ejemplo: 26.915867, -101.462428 -> 26°54'57.12"N 101°27'44.74"W
   */
  function decimalToDmsPart(value, posHem, negHem) {
    const num = Number(value);
    if (isNaN(num)) return '';
    const hem = num >= 0 ? posHem : negHem;
    const abs = Math.abs(num);
    let deg = Math.floor(abs);
    const minFloat = (abs - deg) * 60;
    let min = Math.floor(minFloat);
    let sec = Number(((minFloat - min) * 60).toFixed(2));
    if (sec >= 60) {
      sec = 0;
      min += 1;
    }
    if (min >= 60) {
      min = 0;
      deg += 1;
    }
    const minStr = String(min).padStart(2, '0');
    const secStr = sec.toFixed(2).padStart(5, '0');
    return `${deg}°${minStr}'${secStr}"${hem}`;
  }

  function formatGoogleEarthDMS(lat, lon) {
    const la = Number(lat);
    const lo = Number(lon);
    if (isNaN(la) || isNaN(lo)) return '';
    return `${decimalToDmsPart(la, 'N', 'S')} ${decimalToDmsPart(lo, 'E', 'W')}`;
  }

  /**
   * Interpreta una coordenada en formato Google Earth DMS (ej. 26°54'57.12"N 101°27'44.74"W),
   * grados-minutos decimales, o grados decimales (ej. 26.915867, -101.462428).
   * Retorna { lat, lon, dms } o null si el formato es inválido.
   */
  function parseGoogleEarthLocation(input) {
    if (!input || typeof input !== 'string') return null;
    const normalized = input
      .trim()
      .replace(/[º]/g, '°')
      .replace(/[′’`´]/g, "'")
      .replace(/[″“”]/g, '"')
      .replace(/\s+/g, ' ');

    if (!normalized) return null;

    // 1. Formato Google Earth DMS (soporta N/S/E/W y O de Oeste, antes o después del número)
    const dmsPattern = /([NSWEOnsewo])?\s*(\d{1,3})\s*°\s*(\d{1,2})\s*'\s*(\d{1,2}(?:[.,]\d+)?)\s*"?\s*([NSWEOnsewo])?/g;
    const matches = [...normalized.matchAll(dmsPattern)];

    if (matches.length >= 2) {
      let lat = null;
      let lon = null;

      for (const m of matches.slice(0, 2)) {
        const dir = (m[5] || m[1] || '').toUpperCase();
        const deg = parseFloat(m[2]);
        const min = parseFloat(m[3]);
        const sec = parseFloat(String(m[4]).replace(',', '.'));
        if (isNaN(deg) || isNaN(min) || isNaN(sec) || min >= 60 || sec >= 60) return null;

        let dec = deg + min / 60 + sec / 3600;
        if (dir === 'S' || dir === 'W' || dir === 'O') dec = -dec;

        if (dir === 'N' || dir === 'S') {
          lat = dec;
        } else if (dir === 'E' || dir === 'W' || dir === 'O') {
          lon = dec;
        } else if (lat === null) {
          lat = dec;
        } else {
          lon = dec;
        }
      }

      if (lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        const latR = Number(lat.toFixed(6));
        const lonR = Number(lon.toFixed(6));
        return { lat: latR, lon: lonR, dms: formatGoogleEarthDMS(latR, lonR) };
      }
    }

    // 2. Fallback: par decimal directo (ej. "26.915867, -101.462428" o "26.915867N 101.462428W")
    const decPattern = /^([+-]?\d{1,2}(?:\.\d+)?)\s*°?\s*([NSns])?[\s,;]+([+-]?\d{1,3}(?:\.\d+)?)\s*°?\s*([EWOewo])?$/;
    const dm = normalized.match(decPattern);
    if (dm) {
      let lat = parseFloat(dm[1]);
      let lon = parseFloat(dm[3]);
      if (dm[2] && dm[2].toUpperCase() === 'S') lat = -Math.abs(lat);
      if (dm[4] && ['W', 'O'].includes(dm[4].toUpperCase())) lon = -Math.abs(lon);
      if (!isNaN(lat) && !isNaN(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
        const latR = Number(lat.toFixed(6));
        const lonR = Number(lon.toFixed(6));
        return { lat: latR, lon: lonR, dms: formatGoogleEarthDMS(latR, lonR) };
      }
    }

    return null;
  }

  /**
   * Evalúa las mediciones geométricas conforme a SICT / ARTF / AREMA.
   * Retorna { status: 'optimo'|'precaucion'|'critico', alerts: [{ level, field, message }] }
   */
  function evaluateGeometry(escantillon, peralte, alabeo, claseVia) {
    const cls = TRACK_CLASSES[Number(claseVia)] || TRACK_CLASSES[4];
    const alerts = [];
    let severity = 0; // 0: optimo, 1: precaucion, 2: critico

    const gauge = Number(escantillon);
    const cant = Number(peralte || 0);
    const warp = Number(alabeo || 0);

    // 1. Escantillón / Trocha (1,435 mm)
    if (!isNaN(gauge) && gauge > 0) {
      const diff = gauge - NOMINAL_GAUGE;
      if (gauge < 1422 || gauge > 1460 || gauge < cls.gaugeMin || gauge > cls.gaugeMax) {
        severity = Math.max(severity, 2);
        alerts.push({
          level: 'critico',
          field: 'Escantillón',
          message: `Trocha fuera de límite de seguridad (${gauge} mm; desv. ${diff >= 0 ? '+' : ''}${diff} mm). Límite ${cls.label}: ${cls.gaugeMin}–${cls.gaugeMax} mm.`
        });
      } else if (Math.abs(diff) >= 12) {
        severity = Math.max(severity, 1);
        alerts.push({
          level: 'precaucion',
          field: 'Escantillón',
          message: `Desviación de trocha ≥ ±12 mm (${gauge} mm; ${diff >= 0 ? '+' : ''}${diff} mm respecto a 1,435 mm). Requiere corrección preventiva.`
        });
      }
    }

    // 2. Sobreelevación (Peralte)
    if (!isNaN(cant)) {
      if (Math.abs(cant) > cls.peralteMax) {
        severity = Math.max(severity, 2);
        alerts.push({
          level: 'critico',
          field: 'Peralte',
          message: `Sobreelevación excede el máximo normativo AREMA (${cant} mm > ${cls.peralteMax} mm).`
        });
      } else if (Math.abs(cant) > 125) {
        severity = Math.max(severity, 1);
        alerts.push({
          level: 'precaucion',
          field: 'Peralte',
          message: `Peralte elevado (${cant} mm). Verificar velocidad de equilibrio en curva.`
        });
      }
    }

    // 3. Alabeo / Nivelación transversal
    if (!isNaN(warp)) {
      if (Math.abs(warp) >= cls.alabeoCrit) {
        severity = Math.max(severity, 2);
        alerts.push({
          level: 'critico',
          field: 'Alabeo',
          message: `Alabeo / nivelación transversal crítico (${warp} mm ≥ ${cls.alabeoCrit} mm para ${cls.label}). Riesgo de descarrilamiento.`
        });
      } else if (Math.abs(warp) >= cls.alabeoWarn) {
        severity = Math.max(severity, 1);
        alerts.push({
          level: 'precaucion',
          field: 'Alabeo',
          message: `Alabeo en umbral de mantenimiento (${warp} mm ≥ ${cls.alabeoWarn} mm). Programar bateo y nivelación.`
        });
      }
    }

    const status = severity === 2 ? 'critico' : severity === 1 ? 'precaucion' : 'optimo';
    return { status, alerts, classInfo: cls };
  }

  /**
   * Evalúa reglas normativas automáticas de un componente de inventario.
   */
  function evaluateComponentRules(categoria, detalles, manualEstado) {
    const d = detalles || {};
    const alerts = [];
    let autoSeverity = 0;

    if (categoria === 'Durmiente') {
      const consec = Number(d.defectuososConsecutivos || 0);
      if (consec >= 2) {
        autoSeverity = 2;
        alerts.push(`Alerta Roja Automática: ${consec} durmientes consecutivos inservibles (máx. permitido: 1).`);
      } else if (consec === 1) {
        autoSeverity = Math.max(autoSeverity, 1);
        alerts.push('1 durmiente defectuoso aislado. Monitorear en siguiente recorrido.');
      }
    }

    if (categoria === 'Riel') {
      const vWear = Number(d.desgasteVertical || 0);
      const lWear = Number(d.desgasteLateral || 0);
      if (vWear >= 12 || lWear >= 12 || (d.defectosSuperficiales && /fisura|fractura/i.test(d.defectosSuperficiales))) {
        autoSeverity = 2;
        alerts.push(`Desgaste o defecto crítico en riel (Vert: ${vWear} mm, Lat: ${lWear} mm, Defecto: ${d.defectosSuperficiales || 'N/A'}).`);
      } else if (vWear >= 7 || lWear >= 7 || (d.defectosSuperficiales && d.defectosSuperficiales !== 'Ninguno')) {
        autoSeverity = Math.max(autoSeverity, 1);
        alerts.push(`Desgaste moderado / defecto superficial detectado en riel.`);
      }
    }

    if (categoria === 'Sujecion') {
      const pct = Number(d.porcentajeFaltantes || 0);
      if (pct >= 15 || d.aisladores === 'Roto/Faltante') {
        autoSeverity = 2;
        alerts.push(`Integridad de sujeción comprometida (${pct}% faltantes/flojas, aisladores: ${d.aisladores || 'N/A'}).`);
      } else if (pct >= 5 || d.aisladores === 'Desgastado') {
        autoSeverity = Math.max(autoSeverity, 1);
        alerts.push(`Fijaciones flojas o faltantes (${pct}%). Reapretar/reponer.`);
      }
    }

    if (categoria === 'Balasto') {
      const esp = Number(d.espesorCm || 30);
      if (esp < 25 || d.bombeoLodo === 'Severo' || d.contaminacion === 'Alto (>20%)') {
        autoSeverity = 2;
        alerts.push(`Deficiencia crítica de balasto/subrasante (Espesor: ${esp} cm, Bombeo: ${d.bombeoLodo || 'No'}).`);
      } else if (esp < 30 || d.bombeoLodo === 'Leve' || d.contaminacion === 'Moderado (10-20%)' || d.drenaje !== 'Adecuado') {
        autoSeverity = Math.max(autoSeverity, 1);
        alerts.push(`Espesor bajo durmiente < 30 cm o contaminación/drenaje deficiente.`);
      }
    }

    if (categoria === 'Cambio') {
      const critStr = `${d.estadoAgujas || ''} ${d.sapoCorazon || ''} ${d.contrarrieles || ''}`;
      if (/cr[ií]tic|fractur|astillad/i.test(critStr)) {
        autoSeverity = 2;
        alerts.push('Aparato de vía con daño crítico en agujas, sapo o contrarrieles.');
      } else if (/desgaste|desajustado|deficiente/i.test(critStr)) {
        autoSeverity = Math.max(autoSeverity, 1);
        alerts.push('Aparato de vía requiere ajuste o esmerilado preventivo.');
      }
    }

    const rank = { optimo: 0, precaucion: 1, critico: 2 };
    const finalRank = Math.max(autoSeverity, rank[manualEstado] || 0);
    const estado = finalRank === 2 ? 'critico' : finalRank === 1 ? 'precaucion' : 'optimo';
    return { estado, alerts };
  }

  // =========================================================================
  // 2. GENERADOR DE FOTOS DE CAMPO SINTÉTICAS CON RECUADROS PARA SEED DATA
  // =========================================================================
  function createSeedAnnotatedPhoto(config) {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 420;
      const ctx = canvas.getContext('2d');

      // Fondo tipo fotografía de vía férrea (balasto + durmientes + rieles en perspectiva)
      const skyGrad = ctx.createLinearGradient(0, 0, 0, 420);
      skyGrad.addColorStop(0, config.bgTop || '#334155');
      skyGrad.addColorStop(0.28, config.bgMid || '#64748b');
      skyGrad.addColorStop(1, config.bgBot || '#475569');
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, 640, 420);

      // Textura de balasto (grava triturada)
      for (let i = 0; i < 420; i++) {
        const x = (i * 73) % 640;
        const y = 90 + ((i * 137) % 330);
        const r = 2 + (i % 4);
        ctx.fillStyle = i % 3 === 0 ? '#78716c' : i % 3 === 1 ? '#57534e' : '#a8a29e';
        ctx.fillRect(x, y, r * 1.5, r);
      }

      // Durmientes en perspectiva
      for (let t = 0; t < 8; t++) {
        const y = 115 + t * 38;
        const spread = 130 + t * 24;
        const h = 11 + t * 2.1;
        ctx.fillStyle = config.tieColor || '#7c5338';
        if (config.brokenTies && config.brokenTies.includes(t)) {
          ctx.fillStyle = '#451a03';
        }
        ctx.fillRect(320 - spread, y, spread * 2, h);
        ctx.strokeStyle = 'rgba(0,0,0,0.35)';
        ctx.strokeRect(320 - spread, y, spread * 2, h);
      }

      // Dos rieles metálicos en perspectiva
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 10;
      ctx.beginPath();
      ctx.moveTo(245, 95);
      ctx.lineTo(135, 420);
      ctx.moveTo(395, 95);
      ctx.lineTo(505, 420);
      ctx.stroke();

      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(245, 95);
      ctx.lineTo(135, 420);
      ctx.moveTo(395, 95);
      ctx.lineTo(505, 420);
      ctx.stroke();

      // Si es aparato de vía, dibujar aguja y sapo
      if (config.isSwitch) {
        ctx.strokeStyle = '#94a3b8';
        ctx.lineWidth = 8;
        ctx.beginPath();
        ctx.moveTo(320, 140);
        ctx.lineTo(560, 410);
        ctx.stroke();
      }

      // Sello de cámara de campo
      ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
      ctx.fillRect(10, 10, 470, 44);
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 11px monospace';
      ctx.fillText(`INSPECCION Y MONITOREO VIAS GREEMBIER GIMSA • ${config.km}`, 18, 28);
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '11px monospace';
      ctx.fillText(`${config.coords} • ${config.date}`, 18, 45);

      const originalDataUrl = canvas.toDataURL('image/jpeg', 0.85);

      // Dibujar recuadros flotantes (Rojo / Amarillo)
      (config.boxes || []).forEach((b) => {
        const color = b.color === 'red' ? '#ef4444' : '#facc15';
        const textBg = b.color === 'red' ? '#dc2626' : '#ca8a04';
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 4;
        ctx.fillStyle = b.color === 'red' ? 'rgba(239, 68, 68, 0.16)' : 'rgba(250, 204, 21, 0.18)';
        ctx.fillRect(b.x, b.y, b.w, b.h);
        ctx.strokeRect(b.x, b.y, b.w, b.h);

        if (b.label) {
          ctx.font = 'bold 13px sans-serif';
          const tw = ctx.measureText(b.label).width + 14;
          const ly = b.y > 26 ? b.y - 24 : b.y + 4;
          ctx.fillStyle = textBg;
          ctx.fillRect(b.x, ly, tw, 22);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(b.label, b.x + 7, ly + 15);
        }
        ctx.restore();
      });

      const annotatedDataUrl = canvas.toDataURL('image/jpeg', 0.85);
      return { originalDataUrl, annotatedDataUrl };
    } catch (e) {
      return { originalDataUrl: '', annotatedDataUrl: '' };
    }
  }

  // =========================================================================
  // 3. BASE DE DATOS DEXIE (IndexedDB)
  // =========================================================================
  const db = new Dexie('TrackInspectGIS_DB');

  db.version(1).stores({
    locations: '++id, code, linea, division, subdivision, km, kmNumeric, claseVia, trazado, status, inspeccionFecha, createdAt',
    inventory: '++id, locationId, categoria, piezaId, estado, updatedAt',
    photos: '++id, locationId, componentId, severidad, timestamp',
    inspections: '++id, locationId, fecha, statusResult'
  });

  /**
   * Recalcula el estado integral de una ubicación a partir de su geometría + inventario + fotos.
   */
  async function recalculateLocationStatus(locationId) {
    const loc = await db.locations.get(locationId);
    if (!loc) return null;

    const geom = evaluateGeometry(loc.escantillon, loc.peralte, loc.alabeo, loc.claseVia);
    const items = await db.inventory.where('locationId').equals(locationId).toArray();
    const photos = await db.photos.where('locationId').equals(locationId).toArray();

    const rank = { optimo: 0, precaucion: 1, critico: 2 };
    let worst = rank[geom.status] || 0;

    items.forEach((it) => {
      worst = Math.max(worst, rank[it.estado] || 0);
    });
    photos.forEach((ph) => {
      worst = Math.max(worst, rank[ph.severidad] || 0);
    });

    const newStatus = worst === 2 ? 'critico' : worst === 1 ? 'precaucion' : 'optimo';
    await db.locations.update(locationId, { status: newStatus, updatedAt: new Date().toISOString() });
    return newStatus;
  }

  /**
   * Datos Semilla realistas (5 puntos en Línea M / División Norte)
   */
  async function seedDatabaseIfEmpty() {
    const count = await db.locations.count();
    if (count > 0) return false;

    const now = new Date();
    const dayStr = (daysAgo) => {
      const d = new Date(now.getTime() - daysAgo * 86400000);
      return d.toISOString().slice(0, 10);
    };

    const seedLocations = [
      {
        code: 'LM-DN-012450',
        linea: 'Línea M',
        division: 'División Norte',
        subdivision: 'Subdiv. Monterrey',
        km: 'KM 012+450',
        kmNumeric: 12.45,
        claseVia: 4,
        trazado: 'Tangente',
        lat: 25.6866,
        lon: -100.3161,
        precision: 3.2,
        status: 'optimo',
        escantillon: 1436,
        peralte: 0,
        alabeo: 2,
        inspeccionFecha: dayStr(6),
        inspector: 'Ing. Carlos Mendoza',
        notasGenerales: 'Tramo rehabilitado recientemente. Geometría y balasto dentro de especificación AREMA Clase 4.',
        createdAt: new Date(now.getTime() - 6 * 86400000).toISOString(),
        updatedAt: new Date(now.getTime() - 6 * 86400000).toISOString()
      },
      {
        code: 'LM-DN-018200',
        linea: 'Línea M',
        division: 'División Norte',
        subdivision: 'Subdiv. Monterrey',
        km: 'KM 018+200',
        kmNumeric: 18.2,
        claseVia: 4,
        trazado: 'Curva circular',
        lat: 25.6542,
        lon: -100.4125,
        precision: 4.1,
        status: 'precaucion',
        escantillon: 1449,
        peralte: 78,
        alabeo: 9,
        inspeccionFecha: dayStr(4),
        inspector: 'Ing. Laura Salinas',
        notasGenerales: 'Ensanchamiento moderado de trocha (+14 mm) en riel alto de curva circular. Programar ajuste de sujeción y esmerilado.',
        createdAt: new Date(now.getTime() - 4 * 86400000).toISOString(),
        updatedAt: new Date(now.getTime() - 4 * 86400000).toISOString()
      },
      {
        code: 'LM-DN-024800',
        linea: 'Línea M',
        division: 'División Norte',
        subdivision: 'Subdiv. Ramos Arizpe',
        km: 'KM 024+800',
        kmNumeric: 24.8,
        claseVia: 3,
        trazado: 'Puente',
        lat: 25.6098,
        lon: -100.5382,
        precision: 2.8,
        status: 'critico',
        escantillon: 1464,
        peralte: 10,
        alabeo: 17,
        inspeccionFecha: dayStr(2),
        inspector: 'Ing. Carlos Mendoza',
        notasGenerales: 'BOLETÍN DE PRECAUCIÓN RECOMENDADO (16 km/h). Trocha fuera de límite (1,464 mm), 3 durmientes consecutivos inservibles y bombeo severo en aproximación de estribo oeste.',
        createdAt: new Date(now.getTime() - 2 * 86400000).toISOString(),
        updatedAt: new Date(now.getTime() - 2 * 86400000).toISOString()
      },
      {
        code: 'LM-DN-031150',
        linea: 'Línea M',
        division: 'División Norte',
        subdivision: 'Subdiv. Ramos Arizpe',
        km: 'KM 031+150',
        kmNumeric: 31.15,
        claseVia: 5,
        trazado: 'Espiral',
        lat: 25.5615,
        lon: -100.6740,
        precision: 3.5,
        status: 'optimo',
        escantillon: 1434,
        peralte: 52,
        alabeo: 3,
        inspeccionFecha: dayStr(3),
        inspector: 'Ing. Roberto Garza',
        notasGenerales: 'Transición en espiral con alineamiento y nivelación óptimos. Fijación elástica Vossloh SKL íntegra al 100%.',
        createdAt: new Date(now.getTime() - 3 * 86400000).toISOString(),
        updatedAt: new Date(now.getTime() - 3 * 86400000).toISOString()
      },
      {
        code: 'LM-DN-038600',
        linea: 'Línea M',
        division: 'División Norte',
        subdivision: 'Subdiv. Saltillo',
        km: 'KM 038+600',
        kmNumeric: 38.6,
        claseVia: 2,
        trazado: 'Escape/Ladero',
        lat: 25.4980,
        lon: -100.8120,
        precision: 4.6,
        status: 'critico',
        escantillon: 1419,
        peralte: 0,
        alabeo: 19,
        inspeccionFecha: dayStr(1),
        inspector: 'Ing. Laura Salinas',
        notasGenerales: 'Estrechamiento crítico de trocha (1,419 mm) en punta de aguja de Cambio #10. Sapo fracturado en punta teórica. Restricción de paso en ladero.',
        createdAt: new Date(now.getTime() - 1 * 86400000).toISOString(),
        updatedAt: new Date(now.getTime() - 1 * 86400000).toISOString()
      }
    ];

    const locIds = await db.locations.bulkAdd(seedLocations, { allKeys: true });

    const seedInventory = [
      // Ubicación 1: KM 012+450 (Óptimo)
      {
        locationId: locIds[0], categoria: 'Riel', piezaId: 'RL-136RE-0124', fabricante: 'ArcelorMittal', cantidad: 2, estado: 'optimo',
        detalles: { calibre: '136 RE', tipoUnion: 'Soldadura eléctrica', desgasteVertical: 1.5, desgasteLateral: 1.0, defectosSuperficiales: 'Ninguno' },
        notas: 'Perfil de corona uniforme, sin corrugación.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[0], categoria: 'Durmiente', piezaId: 'DU-CON-0124', fabricante: 'ITISA', cantidad: 60, estado: 'optimo',
        detalles: { material: 'Concreto presforzado monolítico', espaciamientoCm: 60, defectuososConsecutivos: 0 },
        notas: 'Sin fisuras en hombro ni despostillamientos.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[0], categoria: 'Sujecion', piezaId: 'SJ-PE-0124', fabricante: 'Pandrol', cantidad: 240, estado: 'optimo',
        detalles: { tipoFijacion: 'Elástica', modelo: 'Pandrol e-Clip', aisladores: 'Óptimo', porcentajeFaltantes: 0 },
        notas: '100% de clips asentados correctamente.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[0], categoria: 'Balasto', piezaId: 'BL-BAS-0124', fabricante: 'Triturados del Norte', cantidad: 1, estado: 'optimo',
        detalles: { tipoRoca: 'Basalto', granulometria: 'AREMA #4', espesorCm: 36, contaminacion: 'Bajo (<10%)', drenaje: 'Adecuado', bombeoLodo: 'No' },
        notas: 'Hombro de balasto completo (45 cm) y limpio.', updatedAt: now.toISOString()
      },

      // Ubicación 2: KM 018+200 (Precaución)
      {
        locationId: locIds[1], categoria: 'Riel', piezaId: 'RL-132RE-0182', fabricante: 'Evraz Pueblo', cantidad: 2, estado: 'precaucion',
        detalles: { calibre: '132 RE', tipoUnion: 'Soldadura aluminotérmica', desgasteVertical: 5.5, desgasteLateral: 8.5, defectosSuperficiales: 'Corrugación leve' },
        notas: 'Desgaste lateral en cara interna de riel exterior por paso de trenes cargueros.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[1], categoria: 'Durmiente', piezaId: 'DU-CON-0182', fabricante: 'ITISA', cantidad: 60, estado: 'precaucion',
        detalles: { material: 'Concreto presforzado monolítico', espaciamientoCm: 60, defectuososConsecutivos: 1 },
        notas: '1 durmiente con fisura capilar en asiento exterior.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[1], categoria: 'Sujecion', piezaId: 'SJ-PE-0182', fabricante: 'Pandrol', cantidad: 240, estado: 'precaucion',
        detalles: { tipoFijacion: 'Elástica', modelo: 'Pandrol e-Clip', aisladores: 'Desgastado', porcentajeFaltantes: 7 },
        notas: 'Aisladores poliméricos aplastados en 16 fijaciones; 7% clips flojos.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[1], categoria: 'Balasto', piezaId: 'BL-BAS-0182', fabricante: 'Cantera Monterrey', cantidad: 1, estado: 'precaucion',
        detalles: { tipoRoca: 'Basalto', granulometria: 'AREMA #4', espesorCm: 29, contaminacion: 'Moderado (10-20%)', drenaje: 'Deficiente', bombeoLodo: 'Leve' },
        notas: 'Cuneta lateral con azolve parcial.', updatedAt: now.toISOString()
      },

      // Ubicación 3: KM 024+800 (Crítico - Puente)
      {
        locationId: locIds[2], categoria: 'Riel', piezaId: 'RL-115RE-0248', fabricante: 'Steel Dynamics', cantidad: 2, estado: 'critico',
        detalles: { calibre: '115 RE', tipoUnion: 'Eclisa/Junta empernada 6 barrenos', desgasteVertical: 11.0, desgasteLateral: 13.0, defectosSuperficiales: 'Fisura en alma junto a eclisa' },
        notas: 'Fisura incipiente de 22 mm desde primer barreno de junta. Requiere reemplazo inmediato de cupón.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[2], categoria: 'Durmiente', piezaId: 'DU-MAD-0248', fabricante: 'Impregnadora Durango', cantidad: 55, estado: 'critico',
        detalles: { material: 'Madera dura tratada', espaciamientoCm: 52, defectuososConsecutivos: 3 },
        notas: '3 durmientes consecutivos podridos y partidos en zona de aproximación al estribo.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[2], categoria: 'Sujecion', piezaId: 'SJ-RIG-0248', fabricante: 'L.B. Foster', cantidad: 220, estado: 'critico',
        detalles: { tipoFijacion: 'Rígida', modelo: 'Placa de asiento AREMA doble hombro + Clavo de vía', aisladores: 'N/A', porcentajeFaltantes: 19 },
        notas: 'Clavos levantados y agujeros degollados en madera deteriorada.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[2], categoria: 'Balasto', piezaId: 'BL-GRA-0248', fabricante: 'Local', cantidad: 1, estado: 'critico',
        detalles: { tipoRoca: 'Granito', granulometria: 'AREMA #24', espesorCm: 21, contaminacion: 'Alto (>20%)', drenaje: 'Obstruido', bombeoLodo: 'Severo' },
        notas: 'Bombeo severo de finos en estribo oeste provocando asentamiento diferencial.', updatedAt: now.toISOString()
      },

      // Ubicación 4: KM 031+150 (Óptimo)
      {
        locationId: locIds[3], categoria: 'Riel', piezaId: 'RL-136RE-0311', fabricante: 'Nippon Steel', cantidad: 2, estado: 'optimo',
        detalles: { calibre: '136 RE', tipoUnion: 'Soldadura eléctrica', desgasteVertical: 2.0, desgasteLateral: 1.5, defectosSuperficiales: 'Ninguno' },
        notas: 'Acero endurecido de cabeza (HH) en excelente condición.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[3], categoria: 'Durmiente', piezaId: 'DU-CON-0311', fabricante: 'ITISA', cantidad: 60, estado: 'optimo',
        detalles: { material: 'Concreto presforzado monolítico', espaciamientoCm: 60, defectuososConsecutivos: 0 },
        notas: 'Alineamiento y soporte uniformes.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[3], categoria: 'Sujecion', piezaId: 'SJ-VSK-0311', fabricante: 'Vossloh', cantidad: 240, estado: 'optimo',
        detalles: { tipoFijacion: 'Elástica', modelo: 'Vossloh SKL', aisladores: 'Óptimo', porcentajeFaltantes: 1 },
        notas: 'Torque de tirafondos verificado conforme a manual.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[3], categoria: 'Balasto', piezaId: 'BL-GRA-0311', fabricante: 'Triturados Coahuila', cantidad: 1, estado: 'optimo',
        detalles: { tipoRoca: 'Granito', granulometria: 'AREMA #4', espesorCm: 38, contaminacion: 'Bajo (<10%)', drenaje: 'Adecuado', bombeoLodo: 'No' },
        notas: 'Excelente permeabilidad.', updatedAt: now.toISOString()
      },

      // Ubicación 5: KM 038+600 (Crítico - Cambio #10)
      {
        locationId: locIds[4], categoria: 'Cambio', piezaId: 'CB-N10-0386', fabricante: 'voestalpine Nortrak', cantidad: 1, estado: 'critico',
        detalles: { numeroCambio: '#10', estadoAgujas: 'Astillada/Crítica', sapoCorazon: 'Fracturado/Crítico', contrarrieles: 'Desajustado', mecanismo: 'Manual arpa' },
        notas: 'Astillamiento de 45 mm en aguja izquierda y fisura transversal en punta de sapo de acero al manganeso.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[4], categoria: 'Durmiente', piezaId: 'DU-MAD-0386', fabricante: 'Impregnadora Durango', cantidad: 48, estado: 'critico',
        detalles: { material: 'Madera dura tratada', espaciamientoCm: 50, defectuososConsecutivos: 2 },
        notas: '2 durmientes largos de cambio consecutivos aplastados bajo placa deslizadera.', updatedAt: now.toISOString()
      },
      {
        locationId: locIds[4], categoria: 'Sujecion', piezaId: 'SJ-RIG-0386', fabricante: 'voestalpine', cantidad: 192, estado: 'critico',
        detalles: { tipoFijacion: 'Rígida', modelo: 'Placa de asiento AREMA doble hombro + Tirafondo', aisladores: 'N/A', porcentajeFaltantes: 16 },
        notas: 'Tirafondos barridos en placas de apoyo del sapo.', updatedAt: now.toISOString()
      }
    ];

    await db.inventory.bulkAdd(seedInventory);

    // Fotos anotadas semilla (con recuadros rojos y amarillos)
    const photo1 = createSeedAnnotatedPhoto({
      km: 'KM 018+200',
      coords: '25.6542, -100.4125',
      date: dayStr(4),
      tieColor: '#94a3b8',
      boxes: [
        { id: 'b1', x: 115, y: 215, w: 155, h: 115, color: 'yellow', label: 'Desgaste lateral 8.5mm' },
        { id: 'b2', x: 375, y: 255, w: 145, h: 95, color: 'yellow', label: 'Clips flojos (7%)' }
      ]
    });

    const photo2 = createSeedAnnotatedPhoto({
      km: 'KM 024+800',
      coords: '25.6098, -100.5382',
      date: dayStr(2),
      tieColor: '#7c5338',
      brokenTies: [3, 4, 5],
      boxes: [
        { id: 'b3', x: 135, y: 195, w: 360, h: 115, color: 'red', label: '3 durmientes consecutivos inservibles' },
        { id: 'b4', x: 120, y: 315, w: 160, h: 85, color: 'red', label: 'Fisura alma + bombeo lodo' }
      ]
    });

    const photo3 = createSeedAnnotatedPhoto({
      km: 'KM 038+600',
      coords: '25.4980, -100.8120',
      date: dayStr(1),
      tieColor: '#713f12',
      brokenTies: [4, 5],
      isSwitch: true,
      boxes: [
        { id: 'b5', x: 265, y: 155, w: 185, h: 115, color: 'red', label: 'Sapo #10 fracturado' },
        { id: 'b6', x: 410, y: 280, w: 175, h: 105, color: 'yellow', label: 'Contrarriel desajustado' }
      ]
    });

    await db.photos.bulkAdd([
      {
        locationId: locIds[1],
        componentId: null,
        componentLabel: 'Riel 132 RE / Sujeción Pandrol',
        timestamp: new Date(now.getTime() - 4 * 86400000).toISOString(),
        originalDataUrl: photo1.originalDataUrl,
        annotatedDataUrl: photo1.annotatedDataUrl,
        boxes: [
          { id: 'b1', x: 115, y: 215, w: 155, h: 115, color: 'yellow', label: 'Desgaste lateral 8.5mm' },
          { id: 'b2', x: 375, y: 255, w: 145, h: 95, color: 'yellow', label: 'Clips flojos (7%)' }
        ],
        hallazgo: 'Desgaste lateral progresivo en riel alto de curva y relajamiento de 7% de clips elásticos.',
        causaProbable: 'Falta de lubricación de pestaña y fatiga en aisladores poliméricos.',
        accionCorrectiva: 'Sustituir aisladores desgastados, reajustar trocha a 1,435 mm y programar esmerilado preventivo.',
        responsable: 'Cuadrilla Mantenimiento Norte B',
        severidad: 'precaucion'
      },
      {
        locationId: locIds[2],
        componentId: null,
        componentLabel: 'Durmientes / Junta Riel 115 RE',
        timestamp: new Date(now.getTime() - 2 * 86400000).toISOString(),
        originalDataUrl: photo2.originalDataUrl,
        annotatedDataUrl: photo2.annotatedDataUrl,
        boxes: [
          { id: 'b3', x: 135, y: 195, w: 360, h: 115, color: 'red', label: '3 durmientes consecutivos inservibles' },
          { id: 'b4', x: 120, y: 315, w: 160, h: 85, color: 'red', label: 'Fisura alma + bombeo lodo' }
        ],
        hallazgo: 'Tres durmientes de madera consecutivos inservibles con ensanchamiento de trocha a 1,464 mm y fisura en junta empernada.',
        causaProbable: 'Drenaje obstruido en estribo de puente con bombeo severo de finos y degradación acelerada de madera.',
        accionCorrectiva: 'Emitir boletín de precaución a 16 km/h. Reemplazar cupón de riel, sustituir 6 durmientes, sanear balasto y desazolvar drenaje.',
        responsable: 'Ing. Carlos Mendoza / Brigada Emergencia',
        severidad: 'critico'
      },
      {
        locationId: locIds[4],
        componentId: null,
        componentLabel: 'Aparato de Vía Cambio #10',
        timestamp: new Date(now.getTime() - 1 * 86400000).toISOString(),
        originalDataUrl: photo3.originalDataUrl,
        annotatedDataUrl: photo3.annotatedDataUrl,
        boxes: [
          { id: 'b5', x: 265, y: 155, w: 185, h: 115, color: 'red', label: 'Sapo #10 fracturado' },
          { id: 'b6', x: 410, y: 280, w: 175, h: 105, color: 'yellow', label: 'Contrarriel desajustado' }
        ],
        hallazgo: 'Fractura en punta de corazón (sapo #10), astillamiento en aguja y estrechamiento de trocha a 1,419 mm.',
        causaProbable: 'Impacto dinámico por contrarriel desajustado y pérdida de soporte en durmientes de cambio.',
        accionCorrectiva: 'Clausurar vía de escape hasta sustituir sapo #10, aguja izquierda y recalibrar contrarriel y trocha.',
        responsable: 'Jefatura de Vía Subdiv. Saltillo',
        severidad: 'critico'
      }
    ]);

    // Historial de inspecciones
    await db.inspections.bulkAdd(
      seedLocations.map((loc, idx) => ({
        locationId: locIds[idx],
        fecha: loc.inspeccionFecha,
        inspector: loc.inspector,
        statusResult: loc.status,
        escantillon: loc.escantillon,
        peralte: loc.peralte,
        alabeo: loc.alabeo,
        resumen: loc.notasGenerales
      }))
    );

    return true;
  }

  // Exponer API global
  global.TrackDB = {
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
    seedDatabaseIfEmpty,
    createSeedAnnotatedPhoto
  };
})(window);
