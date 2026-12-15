// ====================================================================
// Agenda diaria -> ntfy. DOS modos (config agenda-diaria-config.json):
//  - mode "adb": lee los eventos desde el MOVIL por ADB (proveedor de
//    calendario Android, instancias ya resueltas). Requiere el telefono
//    enchufado con depuracion USB autorizada. Solo cuenta adb_account.
//  - mode "ics" (por defecto si no hay mode): direccion secreta iCal.
// Horario: L-V 07:30, S-D 09:00. El repaso de las 20:00 lo gestiona secretaria-telegram.js.
// Canal: vc-agenda-4k8tzp (sonido por canal en la app ntfy del movil).
// Uso:
//   node agenda-diaria-ntfy.js              -> calcula y envia
//   node agenda-diaria-ntfy.js --selftest   -> calcula y muestra, NO envia
//   node agenda-diaria-ntfy.js --enviar     -> envia aunque ya se mandara hoy
//   node agenda-diaria-ntfy.js --manana     -> modo 20h: agenda del dia SIGUIENTE
// ====================================================================

const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const CONFIG_FILE = path.join(__dirname, 'agenda-diaria-config.json');
const LOG_FILE = path.join(__dirname, 'logs', 'agenda-diaria.log');
const TZ = 'Europe/Madrid';
const MAX_ITER_RRULE = 400;

const SELFTEST = process.argv.includes('--selftest');
const FORZAR = process.argv.includes('--enviar');
const MANANA = process.argv.includes('--manana'); // modo 20h: agenda del dia siguiente

const DOW = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];

// ---------- colores: SOLO CIRCULOS (9) — vecino por RGB, hex en cada linea ----------
const CIRCULOS = [
  [234, 49, 63, '🔴'], [247, 140, 33, '🟠'], [255, 212, 0, '🟡'], [0, 205, 100, '🟢'],
  [25, 117, 242, '🔵'], [156, 39, 176, '🟣'], [141, 85, 36, '🟤'], [0, 0, 0, '⚫'], [255, 255, 255, '⚪']
];
function colorDe(colRaw) {
  let c = (colRaw || '').replace(/,$/, '').trim();
  if (!c || /^null$/i.test(c)) return { e: '⚪', hex: '' };
  const hex = c.startsWith('#') ? c.slice(1).toUpperCase() : (parseInt(c, 10) & 0xFFFFFF).toString(16).padStart(6, '0').toUpperCase();
  const rgb = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  let best = '⚪', bd = Infinity;
  for (const p of CIRCULOS) {
    const d = (rgb[0] - p[0]) ** 2 + (rgb[1] - p[1]) ** 2 + (rgb[2] - p[2]) ** 2;
    if (d < bd) { bd = d; best = p[3]; }
  }
  return { e: best, hex: '#' + hex };
}

// ---------- log ----------
function logLine(tag, msg) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, new Date().toISOString() + ' [' + tag + '] ' + msg + '\n');
  } catch (e) { /* silencioso */ }
  if (SELFTEST) console.log('[' + tag + '] ' + msg);
}

// ---------- reloj Europe/Madrid ----------
// Convierte componentes "hora de Madrid" a ms UTC (y al reves) sin depender
// de la zona horaria del equipo.
function tzOffsetMinutes(refMs) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
  const asUTC = (parts) => {
    return Date.UTC(+parts.y, +parts.mo - 1, +parts.d, +parts.H % 24, +parts.M, +parts.S);
  };
  const partsAt = (ms) => {
    const o = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type === 'year') o.y = p.value;
      else if (p.type === 'month') o.mo = p.value;
      else if (p.type === 'day') o.d = p.value;
      else if (p.type === 'hour') o.H = p.value;
      else if (p.type === 'minute') o.M = p.value;
      else if (p.type === 'second') o.S = p.value;
    }
    return o;
  };
  const first = partsAt(refMs);
  let off = (asUTC(first) - refMs) / 60000;
  // segunda pasada: se compara contra el instante DESPLAZADO (si no, se dobla el offset)
  off = (asUTC(partsAt(refMs + off * 60000)) - (refMs + off * 60000)) / 60000;
  return off;
}
function madridParts(refMs) {
  const fmt = new Intl.DateTimeFormat('es-ES', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  });
  const o = {};
  for (const p of fmt.formatToParts(new Date(refMs))) {
    if (p.type === 'year') o.y = p.value;
    else if (p.type === 'month') o.mo = p.value;
    else if (p.type === 'day') o.d = p.value;
    else if (p.type === 'hour') o.H = p.value;
    else if (p.type === 'minute') o.M = p.value;
  }
  return { y: +o.y, mo: +o.mo, d: +o.d, H: +o.H % 24, M: +o.M };
}
function madridDateFromUTC(y, mo, d, H, M, S) {
  // componentes de pared en Madrid -> instante UTC
  const naive = Date.UTC(y, mo - 1, d, H, M, S || 0);
  return naive - tzOffsetMinutes(naive) * 60000;
}

// ---------- fetch con reintentos ----------
function fetchUrl(url, intento) {
  intento = intento || 1;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 20000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(fetchUrl(res.headers.location, intento));
      }
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ code: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', (e) => {
      if (intento < 3) return setTimeout(() => resolve(fetchUrl(url, intento + 1)), 1000 * intento);
      reject(e);
    });
  });
}

// ---------- ICS ----------
function unfold(raw) {
  return raw.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '').split(/\r?\n/);
}
// Valor de fecha/hora ICS -> instante (ms UTC). Con 'Z' es UTC; flotante o
// TZID se interpreta como hora de Madrid (la del calendario).
function tzMs(val, tzid) {
  const m = val.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/);
  if (!m) return null;
  if (val.endsWith('Z')) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return madridDateFromUTC(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
}
function parseICS(raw) {
  const lines = unfold(raw);
  const evs = [];
  let cur = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (line === 'END:VEVENT') {
      if (cur && cur.DTSTART) evs.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    let name = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const base = name.replace(/;.*$/, '');
    if (['DTSTART', 'DTEND', 'SUMMARY', 'LOCATION', 'RRULE', 'EXDATE', 'STATUS', 'RECURRENCE-ID'].includes(base)) {
      if (base === 'EXDATE') {
        if (!cur.EXDATE) cur.EXDATE = [];
        for (const v of value.split(',')) cur.EXDATE.push({ tzid: (name.match(/TZID=([^:;]+)/) || [])[1], val: v });
      } else {
        cur[base] = { tzid: (name.match(/TZID=([^:;]+)/) || [])[1], val: value };
      }
    }
  }
  return evs;
}

const BYDAY_MS = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 0 };

// Expande RRULE basico (FREQ DAILY/WEEKLY, INTERVAL, COUNT, UNTIL, BYDAY)
// sobre el instante inicial, buscando ocurrencias dentro de la ventana.
function expandRRULE(startMs, rruleVal, winStartMs, winEndMs) {
  const parts = {};
  for (const kv of (rruleVal || '').split(';')) {
    const eq = kv.indexOf('=');
    if (eq > 0) parts[kv.slice(0, eq).toUpperCase()] = kv.slice(eq + 1);
  }
  const freq = (parts.FREQ || '').toUpperCase();
  if (freq !== 'DAILY' && freq !== 'WEEKLY') return [startMs]; // regla no soportada: incluyo el original
  const interval = Math.max(1, parseInt(parts.INTERVAL || '1', 10));
  const untilMs = parts.UNTIL ? (() => {
    const raw = parts.UNTIL;
    const m = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
    if (m) {
      if (raw.endsWith('Z')) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
      return madridDateFromUTC(+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]);
    }
    const md = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (md) return madridDateFromUTC(+md[1], +md[2], +md[3], 23, 59, 59);
    return Infinity;
  })() : Infinity;
  const count = parts.COUNT ? parseInt(parts.COUNT, 10) : null;
  const byday = (parts.BYDAY || '').split(',').filter(Boolean).map(d => BYDAY_MS[d.slice(-2)]).filter(d => d !== undefined);
  const out = [];
  const startD = new Date(startMs);
  let n = 0;
  if (freq === 'DAILY') {
    for (let i = 0; i < MAX_ITER_RRULE; i++) {
      const occ = startMs + i * interval * 86400000;
      if (occ > winEndMs) break;
      if (occ > untilMs) break;
      const dowOcc = new Date(occ + tzOffsetMinutes(occ) * 60000).getUTCDay();
      if (!byday.length || byday.includes(dowOcc)) {
        if (occ >= winStartMs) out.push(occ);
        n++;
        if (count !== null && n >= count) break;
      }
    }
  } else {
    const dows = byday.length ? byday : [new Date(startMs + tzOffsetMinutes(startMs) * 60000).getUTCDay()];
    const base = new Date(startMs + tzOffsetMinutes(startMs) * 60000);
    const week0 = Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() - base.getUTCDay());
    for (let w = 0; w * interval < MAX_ITER_RRULE; w += interval) {
      for (const dw of dows) {
        const occ = week0 + w * 7 * 86400000 + ((dw - 0 + 7) % 7) * 86400000;
        if (occ > winEndMs) break;
        if (occ <= untilMs && (count === null || n < count)) {
          const withTime = occ + (startMs % 86400000);
          if (withTime >= winStartMs && withTime <= winEndMs) out.push(withTime);
        }
      }
    }
  }
  return out.length ? out.sort((a, b) => a - b) : [];
}

function medianocheDe(ms) {
  const p = madridParts(ms);
  return madridDateFromUTC(p.y, p.mo, p.d, 0, 0, 0);
}

// Un evento pluridiario (barra de varios dias, even sin RRULE) aparece UNA vez
// por cada dia que cubre dentro de la ventana. Con 23h o mas de duracion se
// trata como "todo el dia" (igual criterio que el modo ADB). Los saltos de dia
// se recalculan con medianocheDe para no fallar en cambios de hora.
function eventsDeHoy(evs, winStartMs, winEndMs) {
  const lista = [];
  for (const ev of evs) {
    if (ev.STATUS && /CANCELLED/i.test(ev.STATUS.val)) continue;
    const ds = ev.DTSTART.val, de = ev.DTEND ? ev.DTEND.val : null;
    let startMs = null, endMs = null;
    if (ds.length === 8) {
      startMs = madridDateFromUTC(+ds.slice(0, 4), +ds.slice(4, 6), +ds.slice(6, 8), 0, 0, 0);
      endMs = de
        ? madridDateFromUTC(+de.slice(0, 4), +de.slice(4, 6), +de.slice(6, 8), 0, 0, 0)
        : startMs + 86400000;
    } else {
      startMs = tzMs(ds);
      endMs = de ? tzMs(de) : (startMs || 0) + 1800000;
    }
    if (startMs === null || startMs === undefined) continue;
    const ocurrencias = ev.RRULE ? expandRRULE(startMs, ev.RRULE.val, winStartMs, winEndMs) : [startMs];
    const exDates = (ev.EXDATE || []).map(x => tzMs(x.val) ).filter(v => v !== null);
    for (const occ of ocurrencias) {
      const finInst = (endMs && endMs > occ) ? endMs : occ + 1800000;
      // la barra cubre la ventana si los intervalos se cortan
      if (finInst <= winStartMs || occ > winEndMs) continue;
      if (exDates.some(ex => Math.abs(ex - occ) < 60000)) continue;
      const duracion = finInst - occ;
      const todo = ds.length === 8 || duracion >= 82800000; // >= 23h: barra de dias
      const diaIni = medianocheDe(occ);
      const diaFin = medianocheDe(finInst - 1);
      for (let d = diaIni; d <= diaFin; d = medianocheDe(d + 26 * 3600000)) {
        if (d < winStartMs || d > winEndMs) continue;
        const ms = d === diaIni ? occ : d;
        lista.push({
          ms,
          todo,
          hora: (() => { const p = madridParts(ms); return String(p.H).padStart(2, '0') + ':' + String(p.M).padStart(2, '0'); })(),
          titulo: (ev.SUMMARY ? ev.SUMMARY.val.replace(/\\n/g, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';') : '(sin titulo)'),
          lugar: ev.LOCATION ? ev.LOCATION.val.replace(/\\n/g, ' ') : '',
          color: { e: '⚪', hex: '' }
        });
      }
    }
  }
  return lista.sort((a, b) => a.ms - b.ms);
}

// ---------- ntfy ----------
function configCargar() {
  if (process.env.NTFY_AGENDA_TOPIC && process.env.ICS_URLS) { return { topic: process.env.NTFY_AGENDA_TOPIC, ics_urls: String(process.env.ICS_URLS).split('\n').filter(Boolean) }; }
  if (!fs.existsSync(CONFIG_FILE)) throw new Error('Falta ' + CONFIG_FILE);
  const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
  if (!c.topic || !Array.isArray(c.ics_urls)) throw new Error('Config invalida: faltan topic/ics_urls');
  // Las direcciones privadas iCal viven fuera del proyecto.
  const extraFile = path.join(os.homedir(), '.config', 'opencode', 'agenda-ics.json');
  if (fs.existsSync(extraFile)) {
    const extra = JSON.parse(fs.readFileSync(extraFile, 'utf8').replace(/^\uFEFF/, ''));
    if (extra && Array.isArray(extra.ics_urls)) c.ics_urls = extra.ics_urls;
  }
  return c;
}
function postNtfy(topic, title, msg) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(msg, 'utf8');
    const safeTitle = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '-').slice(0, 250);
    const req = https.request({
      hostname: 'ntfy.sh', path: '/' + topic, method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': data.length,
        'Title': safeTitle,
        'Priority': '3',
        'Tags': 'calendar',
        'Click': 'https://calendar.google.com/calendar/r'
      }
    }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => resolve({ code: res.statusCode, body }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}
function yaEnviadoHoy(topic, markerFecha, modoManana) {
  return new Promise(resolve => {
    https.get({ hostname: 'ntfy.sh', path: '/' + topic + '/json?poll=1&since=12h', timeout: 15000 }, res => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        let hit = false;
        for (const line of body.split('\n')) {
          try {
            const j = JSON.parse(line);
            const t = (j.title || '') + ' ' + (j.message || '');
            // modo 20h: solo cuenta el push "maana"; modo manana: solo el push sin "manana"
            const okPrev = modoManana
              ? (t.includes('Agenda manana') && t.includes(markerFecha))
              : (t.includes('Agenda') && !t.includes('manana') && t.includes(markerFecha));
            if (okPrev) { hit = true; break; }
          } catch (e) { /* linea no JSON */ }
        }
        resolve(hit);
      });
    }).on('error', () => resolve(false)); // si la cache no responde, permito reenvio
  });
}

// ---------- modo ADB ----------
// Lee las instancias del dia desde el proveedor de calendario del movil.
function adbQuery(cfg, winStart, winEnd) {
  return new Promise((resolve, reject) => {
    const u = 'content://com.android.calendar/instances/when/' + winStart + '/' + winEnd;
    execFile(cfg.adb_path || 'adb', ['shell', 'content', 'query', '--uri', u,
      '--projection', 'title:allDay:begin:end:calendar_displayName:account_name:deleted:eventLocation:displayColor'],
      { timeout: 25000, maxBuffer: 8000000 }, (err, stdout) => {
        if (err) return reject(new Error('adb: ' + (err.message || err).toString().slice(0, 200)));
        resolve((stdout || '').toString());
      });
  });
}
async function agendaAdb(cfg, winStart, winEnd) {
  const crudo = await adbQuery(cfg, winStart, winEnd);
  if (!crudo || !crudo.includes('Row:')) throw new Error('adb sin datos (telefono conectado y desbloqueado?)');
  const out = [];
  for (const linea of crudo.split('\n')) {
    if (!/^Row: /.test(linea)) continue;
    const campos = linea.replace(/^Row: \d+ /, '').split(/, (?=\w+=)/);
    const o = {};
    for (const c of campos) { const eq = c.indexOf('='); if (eq > 0) o[c.slice(0, eq)] = c.slice(eq + 1); }
    if (o.deleted && o.deleted !== '0') continue;
    if (cfg.adb_account && o.account_name !== cfg.adb_account) continue;
    const begin = parseInt(o.begin, 10), end = parseInt(o.end || o.begin, 10);
    if (!isFinite(begin)) continue;
    if (end < winStart || begin > winEnd) continue;
    const f = new Intl.DateTimeFormat('es-ES', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
    // eventos de 24h creados a medianoche: se tratan como todo el dia
    const diaCompleto = o.allDay === '1' || (end - begin >= 82800000);
    out.push({
      ms: begin, todo: diaCompleto,
      color: colorDe(o.displayColor),
      hora: f.format(new Date(begin)).replace('.', ':'),
      titulo: (o.title || '(sin titulo)').replace(/\s+/g, ' ').trim(),
      lugar: (o.eventLocation || '').trim()
    });
  }
  // dedupe: mismo instante + mismo titulo (evento duplicado en dos calendarios)
  const vistos = new Set();
  return out.filter(e => { const k = (e.todo ? 'T' : e.hora) + '|' + e.titulo; if (vistos.has(k)) return false; vistos.add(k); return true; })
    .sort((a, b) => a.ms - b.ms);
}

// ---------- main ----------
(async () => {
  let cfg;
  try { cfg = configCargar(); }
  catch (e) { logLine('config', 'ERROR: ' + e.message); process.exitCode = 1; return; }

  const nowMs = Date.now();
  const hoy = madridParts(nowMs);
  // modo --manana: dia siguiente (mediodia de hoy + 30h cae seguro en manana)
  const t = MANANA ? madridParts(madridDateFromUTC(hoy.y, hoy.mo, hoy.d, 12, 0, 0) + 30 * 3600000) : hoy;
  const winStart = madridDateFromUTC(t.y, t.mo, t.d, 0, 0, 0);
  const winEnd = madridDateFromUTC(t.y, t.mo, t.d, 23, 59, 59);
  const dow = DOW[new Date(winStart + tzOffsetMinutes(winStart) * 60000).getUTCDay()];
  const fechaCorta = String(t.d).padStart(2, '0') + '-' + String(t.mo).padStart(2, '0') + '-' + t.y;
  const titulo = 'Agenda ' + (MANANA ? 'manana ' : '') + dow + ' ' + fechaCorta;

  let agenda;
  if (cfg.mode === 'adb') {
    agenda = await agendaAdb(cfg, winStart, winEnd);
  } else {
    const evs = [];
    for (const url of cfg.ics_urls) {
      try {
        const r = await fetchUrl(url);
        if (r.code !== 200) { logLine('ics', 'HTTP ' + r.code + ' en un calendario; sigo con los demas'); continue; }
        evs.push(...parseICS(r.body));
      } catch (e) { logLine('ics', 'fallo descarga: ' + e.message); }
    }
    agenda = eventsDeHoy(evs, winStart, winEnd);
  }

  if (!agenda.length) logLine('agenda', 'sin eventos hoy');
  const lineas = agenda.length
    ? agenda.map(x => x.color.e + ' ' + (x.todo ? 'todo el dia — ' : x.hora + ' — ') + x.titulo + (x.lugar ? ' (' + x.lugar + ')' : '') + (x.color.hex ? ' [' + x.color.hex + ']' : ''))
    : ['Sin eventos. Dia libre.'];
  const msg = lineas.join('\n');

  if (SELFTEST) { console.log('\n--- ' + titulo + ' ---\n' + msg); return; }

  const yaEnviado = FORZAR ? false : await yaEnviadoHoy(cfg.topic, fechaCorta, MANANA);
  if (yaEnviado) { logLine('agenda', 'ya enviado hoy, no duplico'); return; }

  let sent = null;
  for (let i = 1; i <= 3 && !sent; i++) {
    try { sent = await postNtfy(cfg.topic, titulo, msg); }
    catch (e) { logLine('ntfy', 'intento ' + i + ' fallo: ' + e.message); await new Promise(r => setTimeout(r, 1000 * i)); }
  }
  if (sent && sent.code === 200) logLine('ntfy', 'enviado OK | eventos=' + agenda.length);
  else logLine('ntfy', 'FALLO envio: ' + (sent ? sent.code + ' ' + sent.body.slice(0, 150) : '3 intentos con error'));
})().catch(e => { logLine('fatal', 'ERROR: ' + (e.message || e)); process.exitCode = 1; });
