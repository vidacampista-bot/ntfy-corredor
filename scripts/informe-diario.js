// ====================================================================
// Informe web real 20:00 — VidaCampista v5
// Fuentes: GA4 (tiempo real + hoy), Search Console y PrestaShop.
// Entrega: ntfy, canal (topic en Secret).
// Sin valoraciones, sin opiniones y sin notas: solo datos medidos.
// Zona horaria: Europe/Madrid · reintentos · timeouts · dedupe diario.
// ====================================================================
'use strict';

let mysql = null; try { mysql = require('mysql2/promise'); } catch (_) { console.log('mysql2 no disponible (nube): DB desactivado);'.replace('))', ')')); }
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG = {
  DB: {
    host: process.env.DB_HOST || '', port: 3306,
    user: process.env.DB_USER || '', password: process.env.DB_PASS || '',
    database: 'avelinos_nueva2021', ssl: false,
    connectTimeout: 20000, dateStrings: true
  },
  PAID_STATES: '3,4,5,9,17,21,55,67,78,79,81',
  GOOGLE_KEY_FILE: '',
  GOOGLE_KEY_LOCAL: path.join(__dirname, 'google-key.json'),
  GOOGLE_KEY_JSON_ENV: 'GOOGLE_KEY_JSON',
  GA4_PROPERTY: '362812846',
  GSC_SITE: 'https://vidacampista.com/',
  NTFY_TOPIC: process.env.NTFY_TOPIC,
  TITLE_PREFIX: 'SEO/SEM VidaCampista DATOS REALES',
  TIMEZONE: 'Europe/Madrid',
  REPORT_HOUR: 21,
  FETCH_TIMEOUT_MS: 20000,
  RETRIES: 3,
  LOG_DIR: path.join(__dirname, 'logs'),
  TELEGRAM_FILE: path.join(require('os').homedir(), '.config', 'opencode', 'telegram.json'),
  SELFTEST: process.argv.includes('--selftest'),
  SEND_NOW: process.argv.includes('--enviar'),
  TG_TEST: process.argv.includes('--tg-test')
};

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const PAID_SET = new Set(CONFIG.PAID_STATES.split(',').map(s => parseInt(s, 10)));
if (!CONFIG.NTFY_TOPIC) { console.error('FALLO: falta NTFY_TOPIC (Secret).'); process.exit(1); }

// ---------- Reloj Europe/Madrid ----------
const tzCache = Intl.DateTimeFormat('es-ES', {
  timeZone: CONFIG.TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
});
function madridParts(refMs) {
  const p = {};
  for (const part of tzCache.formatToParts(new Date(refMs))) p[part.type] = part.value;
  return {
    y: parseInt(p.year, 10), mo: parseInt(p.month, 10), d: parseInt(p.day, 10),
    H: parseInt(p.hour === '24' ? '0' : p.hour, 10), M: parseInt(p.minute, 10)
  };
}
function madridISO(refMs) {
  const p = madridParts(refMs);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
function addDaysISO(iso, n) {
  const dt = new Date(Date.UTC(
    parseInt(iso.slice(0, 4), 10), parseInt(iso.slice(5, 7), 10) - 1, parseInt(iso.slice(8, 10), 10) + n
  ));
  return dt.toISOString().slice(0, 10);
}
function dowOfISO(iso) {
  return new Date(iso + 'T12:00:00Z').getUTCDay();
}

// ---------- Utilidades ----------
function num(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}
function fmtInt(n) {
  return Math.round(num(n)).toLocaleString('es-ES');
}
function fmtEUR(n) {
  return num(n).toLocaleString('es-ES', {
    style: 'currency', currency: 'EUR', minimumFractionDigits: 2, maximumFractionDigits: 2
  });
}
function fmtPct(v) {
  return (num(v) * 100).toFixed(1).replace('.', ',') + '%';
}
function fmtPos(v) {
  return num(v).toFixed(1).replace('.', ',');
}
function short(s, max) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function logLine(tag, text) {
  try {
    if (!fs.existsSync(CONFIG.LOG_DIR)) fs.mkdirSync(CONFIG.LOG_DIR, { recursive: true });
    const m = madridParts(Date.now());
    const stamp = `[${madridISO(Date.now())} ${String(m.H).padStart(2, '0')}:${String(m.M).padStart(2, '0')}]`;
    const line = `${stamp} [${tag}] ${text}`;
    console.log(line);
    fs.appendFileSync(path.join(CONFIG.LOG_DIR, `informe-${madridISO(Date.now()).slice(0, 7)}.log`), line + '\n');
  } catch (e) {
    console.error('log fail:', e.message);
  }
}
async function fetchWithRetry(url, options, label) {
  let lastErr;
  for (let i = 1; i <= CONFIG.RETRIES; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), CONFIG.FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal });
      clearTimeout(timer);
      return res;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      logLine('retry', `${label} intento ${i}/${CONFIG.RETRIES}: ${e.message}`);
      if (i < CONFIG.RETRIES) await sleep(800 * i);
    }
  }
  throw lastErr;
}

// ---------- PrestaShop ----------
async function psDayMetricsApi(dateISO) {
  const display = encodeURIComponent('[id,total_paid_tax_incl,date_add,current_state]');
  const url = `https://vidacampista.com/api/orders?ws_key=${process.env.WS_KEY_API}&output_format=JSON&display=${display}&sort=[id_DESC]&limit=300`;
  const res = await fetchWithRetry(url, {}, 'ps-api');
  if (!res.ok) throw new Error('API ' + res.status);
  const data = await res.json();
  const day = (data.orders || []).filter(r =>
    String(r.date_add).slice(0, 10) === dateISO && PAID_SET.has(parseInt(r.current_state, 10))
  );
  day.sort((a, b) => String(b.date_add).localeCompare(String(a.date_add)));
  return {
    pedidos: day.length,
    facturacion: Math.round(day.reduce((s, r) => s + num(r.total_paid_tax_incl), 0) * 100) / 100,
    ultimoPedido: day.length ? String(day[0].date_add).slice(11, 16) : null
  };
}
async function psDayMetricsDb(dateISO) {
  const conn = await mysql.createConnection(CONFIG.DB);
  try {
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS pedidos,
              COALESCE(ROUND(SUM(total_paid_tax_incl), 2), 0) AS facturacion,
              MAX(date_add) AS ultimoPedido
       FROM ps_orders
       WHERE current_state IN (${CONFIG.PAID_STATES})
         AND date_add BETWEEN ? AND ?`,
      [dateISO + ' 00:00:00', dateISO + ' 23:59:59']
    );
    if (!rows || !rows.length) throw new Error('PrestaShop sin filas');
    return {
      pedidos: num(rows[0].pedidos),
      facturacion: num(rows[0].facturacion),
      ultimoPedido: rows[0].ultimoPedido ? String(rows[0].ultimoPedido).slice(11, 16) : null
    };
  } finally {
    await conn.end().catch(() => {});
  }
}
async function psDayMetrics(dateISO) {
  if (process.env.CLOUD_SKIP_DB === '1') { return await psDayMetricsApi(dateISO); }
  try {
    return await psDayMetricsDb(dateISO);
  } catch (e) {
    logLine('ps', 'MySQL no disponible; uso API web: ' + e.message.slice(0, 70));
    return await psDayMetricsApi(dateISO);
  }
}

// ---------- Google auth ----------
function loadGoogleKey() {
  const envKey = process.env[CONFIG.GOOGLE_KEY_JSON_ENV];
  if (envKey) return JSON.parse(envKey);
  for (const file of [CONFIG.GOOGLE_KEY_FILE, CONFIG.GOOGLE_KEY_LOCAL]) {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  throw new Error('Sin clave de Google');
}
async function getAccessToken(scopes) {
  const key = loadGoogleKey();
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: key.client_email, scope: scopes.join(' '), aud: key.token_uri, iat: now, exp: now + 3600
  })}`;
  const sig = Buffer.from(crypto.sign('RSA-SHA256', Buffer.from(unsigned), key.private_key)).toString('base64url');
  const res = await fetchWithRetry(key.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(unsigned + '.' + sig)}`
  }, 'google-token');
  const data = await res.json();
  if (!data.access_token) throw new Error('Token Google: ' + JSON.stringify(data).slice(0, 140));
  return data.access_token;
}

// ---------- GA4 ----------
function metricObject(data) {
  const row = data.rows && data.rows[0];
  const out = {};
  (data.metricHeaders || []).forEach((h, i) => {
    out[h.name] = row && row.metricValues && row.metricValues[i] ? num(row.metricValues[i].value) : 0;
  });
  return out;
}
async function ga4Request(token, endpoint, body, label) {
  const res = await fetchWithRetry(
    `https://analyticsdata.googleapis.com/v1beta/properties/${CONFIG.GA4_PROPERTY}:${endpoint}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    label
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`GA4 ${res.status}: ${((data.error && data.error.message) || '').slice(0, 100)}`);
  }
  return data;
}
async function ga4Daily(token, dateISO) {
  const data = await ga4Request(token, 'runReport', {
    dateRanges: [{ startDate: dateISO, endDate: dateISO }],
    metrics: [
      { name: 'sessions' }, { name: 'activeUsers' }, { name: 'screenPageViews' },
      { name: 'ecommercePurchases' }, { name: 'totalRevenue' }
    ]
  }, 'ga4-hoy');
  return metricObject(data);
}
async function ga4Realtime(token) {
  const minuteRanges = [{ name: 'last30', startMinutesAgo: 29, endMinutesAgo: 0 }];
  const totals = await ga4Request(token, 'runRealtimeReport', {
    metrics: [{ name: 'activeUsers' }, { name: 'screenPageViews' }, { name: 'eventCount' }],
    minuteRanges
  }, 'ga4-realtime');
  const screensData = await ga4Request(token, 'runRealtimeReport', {
    dimensions: [{ name: 'unifiedScreenName' }],
    metrics: [{ name: 'activeUsers' }, { name: 'screenPageViews' }],
    minuteRanges,
    orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
    limit: 5
  }, 'ga4-realtime-screens');
  const eventsData = await ga4Request(token, 'runRealtimeReport', {
    dimensions: [{ name: 'eventName' }],
    metrics: [{ name: 'eventCount' }],
    minuteRanges,
    orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
    limit: 6
  }, 'ga4-realtime-events');
  const screens = (screensData.rows || []).map(r => ({
    name: r.dimensionValues[0].value,
    users: num(r.metricValues[0].value),
    views: num(r.metricValues[1].value)
  })).filter(r => r.name && r.name !== '(not set)').slice(0, 3);
  const events = (eventsData.rows || []).map(r => ({
    name: r.dimensionValues[0].value,
    count: num(r.metricValues[0].value)
  })).filter(r => r.name && r.name !== '(not set)').slice(0, 5);
  return { ...metricObject(totals), screens, events };
}
async function ga4Channels(token, dateISO) {
  const data = await ga4Request(token, 'runReport', {
    dateRanges: [{ startDate: dateISO, endDate: dateISO }],
    dimensions: [{ name: 'sessionDefaultChannelGroup' }],
    metrics: [{ name: 'sessions' }],
    orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
    limit: 15
  }, 'ga4-canales');
  const channels = {};
  for (const r of data.rows || []) {
    channels[r.dimensionValues[0].value] = num(r.metricValues[0].value);
  }
  const paid = ['Paid Search', 'Paid Shopping', 'Paid Social', 'Cross-network']
    .reduce((sum, key) => sum + num(channels[key]), 0);
  return {
    organico: num(channels['Organic Search']),
    pago: paid,
    directo: num(channels['Direct']),
    ia: num(channels['AI Assistant'])
  };
}

// ---------- Search Console ----------
async function gscQuery(token, body, label) {
  const res = await fetchWithRetry(
    `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(CONFIG.GSC_SITE)}/searchAnalytics/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    },
    label
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`GSC ${res.status}: ${((data.error && data.error.message) || '').slice(0, 100)}`);
  }
  return data;
}
async function gscLatest(token, todayISO) {
  const data = await gscQuery(token, {
    startDate: addDaysISO(todayISO, -400),
    endDate: addDaysISO(todayISO, -1),
    dimensions: ['date'],
    rowLimit: 420
  }, 'gsc-diario');
  const rows = (data.rows || []).map(r => ({
    date: r.keys[0], clicks: num(r.clicks), impressions: num(r.impressions), ctr: num(r.ctr), position: num(r.position)
  })).filter(r => r.impressions > 0 || r.clicks > 0).sort((a, b) => a.date.localeCompare(b.date));
  const last = rows.length ? rows[rows.length - 1] : null;
  let queries = [];
  if (last) {
    const q = await gscQuery(token, {
      startDate: last.date, endDate: last.date, dimensions: ['query'], rowLimit: 3
    }, 'gsc-consultas');
    queries = (q.rows || []).map(r => ({ query: r.keys[0], clicks: num(r.clicks) }));
  }
  return { last, queries };
}

// ---------- ntfy ----------
async function postNtfy(title, message, priority) {
  const res = await fetchWithRetry('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: CONFIG.NTFY_TOPIC,
      title,
      message,
      markdown: true,
      priority: priority || 3,
      tags: ['bar_chart']
    })
  }, 'ntfy');
  const body = await res.text();
  if (!res.ok) throw new Error(`ntfy ${res.status}: ${body.slice(0, 120)}`);
  return { code: res.status, body };
}
function ntfyAlreadySent(todayISO) {
  const ddmm = todayISO.slice(8, 10) + '/' + todayISO.slice(5, 7);
  return new Promise(resolve => {
    https.get({
      hostname: 'ntfy.sh',
      path: '/' + CONFIG.NTFY_TOPIC + '/json?poll=1&since=12h'
    }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        const hit = body.split('\n').filter(Boolean).map(line => {
          try { return JSON.parse(line); } catch (_) { return null; } 
        }).some(m => m && m.event === 'message' &&
          String(m.title || '').includes('DATOS REALES') &&
          String(m.title || '').includes(ddmm));
        resolve(hit);
      });
    }).on('error', () => resolve(false));
  });
}

// ---------- Telegram ----------
const TG = (() => {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG.TELEGRAM_FILE, 'utf8'));
    if (cfg && cfg.token && cfg.chat_id) return { ok: true, token: cfg.token, chatId: cfg.chat_id };
  } catch (_) {}
  return { ok: false };
})();

async function postTelegram(title, message) {
  if (!TG.ok) throw new Error('telegram: sin credenciales en ' + CONFIG.TELEGRAM_FILE);
  const text = title + '\n\n' + message;
  // ntfy usa **negrita**/`_cursiva_` (markdown propio); Telegram legacy usa *negrita*/_cursiva_.
  const md = text.replace(/\*\*/g, '*');
  let res = await fetchWithRetry('https://api.telegram.org/bot' + TG.token + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG.chatId, text: md, parse_mode: 'Markdown' })
  }, 'telegram');
  if (!res.ok) {
    // Fallback: texto plano si Telegram rechaza el markdown (asteriscos sueltos, etc.)
    const plain = text.replace(/\*/g, '').replace(/_/g, '');
    res = await fetchWithRetry('https://api.telegram.org/bot' + TG.token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TG.chatId, text: plain })
    }, 'telegram');
  }
  const out = await res.text();
  if (!res.ok) throw new Error(`telegram ${res.status}: ${out.slice(0, 120)}`);
  return { code: res.status };
}

// ---------- Informe ----------
function buildMessage(d) {
  const lines = [];
  lines.push(`📊 **INFORME WEB REAL · ${d.dd}/${d.mm}/${d.yyyy} · ${d.hhmm}**`);
  lines.push(`_Consulta: ${d.hhmm} (Europe/Madrid). Datos medidos, sin puntuación ni opinión._`);

  lines.push('');
  lines.push('**AHORA EN LA WEB · GA4, últimos 30 min**');
  if (d.realtime) {
    lines.push(`• Usuarios activos: **${fmtInt(d.realtime.activeUsers)}** · Vistas: **${fmtInt(d.realtime.screenPageViews)}** · Eventos: **${fmtInt(d.realtime.eventCount)}**`);
    if (d.realtime.screens.length) {
      lines.push('• Pantallas: ' + d.realtime.screens.map(s => `${short(s.name, 38)} (${fmtInt(s.users)})`).join(' · '));
    }
    if (d.realtime.events.length) {
      lines.push('• Actividad: ' + d.realtime.events.map(e => `${e.name} ${fmtInt(e.count)}`).join(' · '));
    }
  } else {
    lines.push('• GA4 tiempo real no disponible en esta consulta.');
  }

  lines.push('');
  lines.push(`**HOY, 00:00–${d.hhmm} · GA4**`);
  if (d.daily) {
    lines.push(`• Sesiones: **${fmtInt(d.daily.sessions)}** · Usuarios: **${fmtInt(d.daily.activeUsers)}** · Vistas: **${fmtInt(d.daily.screenPageViews)}**`);
    lines.push(`• Compras GA4: **${fmtInt(d.daily.ecommercePurchases)}** · Ingresos GA4: **${fmtEUR(d.daily.totalRevenue)}**`);
    if (d.channels) {
      lines.push(`• Sesiones por canal: orgánico ${fmtInt(d.channels.organico)} · pago ${fmtInt(d.channels.pago)} · directo ${fmtInt(d.channels.directo)} · IA ${fmtInt(d.channels.ia)}`);
    }
  } else {
    lines.push('• GA4 del día no disponible en esta consulta.');
  }

  lines.push('');
  lines.push('**VENTAS DE HOY · PrestaShop, pedidos pagados**');
  if (d.ps) {
    lines.push(`• Pedidos: **${fmtInt(d.ps.pedidos)}** · Facturación: **${fmtEUR(d.ps.facturacion)}**` +
      (d.ps.ultimoPedido ? ` · Último pedido: **${d.ps.ultimoPedido}**` : ''));
  } else {
    lines.push('• PrestaShop no disponible en esta consulta.');
  }

  lines.push('');
  if (d.gscLast) {
    const g = d.gscLast;
    lines.push(`**SEO · Search Console, datos del ${g.date.slice(8, 10)}/${g.date.slice(5, 7)}/${g.date.slice(0, 4)}**`);
    lines.push(`• Clics: **${fmtInt(g.clicks)}** · Impresiones: **${fmtInt(g.impressions)}** · CTR: **${fmtPct(g.ctr)}** · Posición media: **${fmtPos(g.position)}**`);
    if (d.gscQueries.length) {
      lines.push('• Consultas: ' + d.gscQueries.map(q => `«${short(q.query, 30)}» (${fmtInt(q.clicks)})`).join(' · '));
    }
    lines.push('_Search Console publica con retraso; se indica siempre la fecha real del dato._');
  } else {
    lines.push('**SEO · Search Console**');
    lines.push('• Sin datos disponibles en esta consulta.');
  }

  if (d.errors.length) {
    lines.push('');
    lines.push('⚠️ Incidencias de lectura: ' + d.errors.map(e => short(e, 100)).join(' | '));
  }
  lines.push('');
  lines.push(`_Fuentes: GA4 tiempo real y del día, Search Console y PrestaShop. Generado a las ${d.hhmm}._`);

  let message = lines.join('\n');
  if (Buffer.byteLength(message, 'utf8') > 3850) message = message.slice(0, 3850) + '\n…';
  return message;
}

// ---------- Main ----------
async function main() {
  const now = Date.now();
  const m = madridParts(now);
  const todayISO = madridISO(now);
  const hhmm = String(m.H).padStart(2, '0') + ':' + String(m.M).padStart(2, '0');
  const errors = [];
  const data = {
    yyyy: String(m.y), mm: String(m.mo).padStart(2, '0'), dd: String(m.d).padStart(2, '0'),
    hhmm, realtime: null, daily: null, channels: null, ps: null,
    gscLast: null, gscQueries: [], errors
  };

  // PrestaShop
  try {
    data.ps = await psDayMetrics(todayISO);
    logLine('ps', `hoy ${todayISO}: ${data.ps.pedidos} pedidos / ${data.ps.facturacion} €`);
  } catch (e) {
    errors.push('PrestaShop: ' + e.message);
    logLine('ps', 'ERROR: ' + e.message);
  }

  // GA4
  let gaToken = null;
  try {
    gaToken = await getAccessToken(['https://www.googleapis.com/auth/analytics.readonly']);
  } catch (e) {
    errors.push('GA4: ' + e.message);
    logLine('ga4', 'ERROR token: ' + e.message);
  }
  if (gaToken) {
    try {
      data.realtime = await ga4Realtime(gaToken);
      logLine('ga4', `realtime activos=${data.realtime.activeUsers} vistas=${data.realtime.screenPageViews}`);
    } catch (e) {
      errors.push('GA4 tiempo real: ' + e.message);
      logLine('ga4', 'ERROR realtime: ' + e.message);
    }
    try {
      data.daily = await ga4Daily(gaToken, todayISO);
      logLine('ga4', `hoy sesiones=${data.daily.sessions} usuarios=${data.daily.activeUsers}`);
    } catch (e) {
      errors.push('GA4 del día: ' + e.message);
      logLine('ga4', 'ERROR día: ' + e.message);
    }
    try {
      data.channels = await ga4Channels(gaToken, todayISO);
    } catch (e) {
      logLine('ga4', 'Canales no disponibles: ' + e.message);
    }
  }

  // Search Console
  try {
    const token = await getAccessToken(['https://www.googleapis.com/auth/webmasters.readonly']);
    const gsc = await gscLatest(token, todayISO);
    data.gscLast = gsc.last;
    data.gscQueries = gsc.queries;
    logLine('gsc', data.gscLast
      ? `fecha=${data.gscLast.date} clics=${data.gscLast.clicks} impresiones=${data.gscLast.impressions}`
      : 'sin datos');
  } catch (e) {
    errors.push('Search Console: ' + e.message);
    logLine('gsc', 'ERROR: ' + e.message);
  }

  const message = buildMessage(data);
  const dow = DAY_NAMES[dowOfISO(todayISO)];
  const title = `${CONFIG.TITLE_PREFIX} - ${dow} ${data.dd}/${data.mm} ${hhmm}`;

  if (CONFIG.TG_TEST) {
    try {
      await postTelegram(title + ' (test de canal Telegram)', message);
      logLine('telegram', 'TEST OK');
      console.log('TELEGRAM TEST OK');
    } catch (e) {
      logLine('telegram', 'TEST ERROR: ' + e.message);
      console.log('TELEGRAM TEST ERROR: ' + e.message);
      process.exitCode = 1;
    }
    return;
  }

  if (CONFIG.SELFTEST) {
    logLine('selftest', `GA4 realtime=${!!data.realtime} GA4 día=${!!data.daily} PS=${!!data.ps} GSC=${!!data.gscLast}`);
    console.log('---MENSAJE---');
    console.log(message);
    console.log('SELFTEST COMPLETO (sin envío ntfy)');
    return;
  }

  if (!CONFIG.SEND_NOW) {
    if (m.H < CONFIG.REPORT_HOUR) {
      logLine('guard', `candado: aún no son las ${CONFIG.REPORT_HOUR}:00 (son ${hhmm}); no envío`);
      return;
    }
    if (await ntfyAlreadySent(todayISO)) {
      logLine('ntfy', `Informe real ${todayISO} ya enviado: no duplico`);
      return;
    }
  }

  let sent = null;
  for (let i = 1; i <= 3 && !sent; i++) {
    try {
      sent = await postNtfy(title, message, 3);
    } catch (e) {
      logLine('ntfy', `post intento ${i} falló: ${e.message}`);
      await sleep(1000 * i);
    }
  }
  if (sent && sent.code === 200) {
    logLine('ntfy', `enviado OK | bytes=${Buffer.byteLength(message, 'utf8')} | datos reales`);
  } else {
    logLine('ntfy', `FALLO envío: ${sent ? sent.code + ' ' + sent.body.slice(0, 150) : '3 intentos con error'}`);
    process.exitCode = 1;
  }

  // Telegram: canal independiente del resultado ntfy
  try {
    await postTelegram(title, message);
    logLine('telegram', `enviado OK | bytes=${Buffer.byteLength(message, 'utf8')}`);
  } catch (e) {
    logLine('telegram', 'ERROR: ' + e.message);
    process.exitCode = 1;
  }
}

main().catch(e => {
  logLine('fatal', e.message + ' | ' + ((e.stack || '').split('\n')[1] || ''));
  const errText = 'Fallo del informe diario:\n' + e.message.slice(0, 800);
  Promise.allSettled([
    postNtfy('Informe web real - ERROR', errText, 3),
    postTelegram('Informe web real - ERROR', errText)
  ]).finally(() => process.exit(1));
});