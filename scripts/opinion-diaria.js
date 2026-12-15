// ====================================================================
// Opinion personal diaria 20:00 — trafico VidaCampista
// Compara HOY vs EL MISMO DIA DEL ANO PASADO (GA4, Search Console, PrestaShop)
// Entrega: ntfy canal (topic en Secret). SIN UN SOLO NUMERO en el mensaje:
// solo opinion personal cualitativa.
// Portable: sin dependencias, listo para cron externo. Uso:
//   node opinion-diaria-ntfy.js              -> envia (o guarda, segun hora)
//   node opinion-diaria-ntfy.js --selftest   -> calcula y muestra, NO envia
//   node opinion-diaria-ntfy.js --enviar     -> envia incluso fuera de hora
// ====================================================================

let mysql = null; try { mysql = require('mysql2/promise'); } catch (_) { console.log('mysql2 no disponible (nube): DB desactivado).'); }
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
  EXCLUDED_STATES: '6,7,8,10,12,19,20,22,26,33,34,36,38,42,43,45,54,55,56,57,58,61,62,66,73,74,80',
  // Criterio de pedido = paid=1 en Vida 7 (23/11/2026): fantasmas UniversalPay (estado 0) y pendientes NO cuentan
  PAID_STATES: '3,4,5,9,17,21,55,67,78,79,81',
  GOOGLE_KEY_FILE: '',
  GOOGLE_KEY_LOCAL: path.join(__dirname, 'google-key.json'),
  GOOGLE_KEY_JSON_ENV: 'GOOGLE_KEY_JSON',
  GA4_PROPERTY: '362812846',
  GSC_SITE: 'https://vidacampista.com/',
  NTFY_TOPIC: process.env.NTFY_TOPIC,
  TIMEZONE: 'Europe/Madrid',
  SEND_HOUR: 20, // opinion oficial a las 20:00
  FETCH_TIMEOUT_MS: 20000,
  RETRIES: 3,
  LOG_DIR: path.join(__dirname, 'logs'),
  STATE_FILE: path.join(__dirname, 'opinion-state.json'),
  SELFTEST: process.argv.includes('--selftest'),
  SEND_NOW: process.argv.includes('--enviar')
};

const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// ---------- reloj Europe/Madrid ----------
const tfParts = Intl.DateTimeFormat('es-ES', {
  timeZone: CONFIG.TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false
});
function madridParts(ms) {
  const p = Object.fromEntries(tfParts.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  const h = ((parseInt(p.hour, 10) % 24) + 24) % 24;
  return { Y: p.year, Mo: p.month, D: p.day, H: h, M: parseInt(p.minute, 10) };
}
function madridISO(ms) { const p = madridParts(ms); return `${p.Y}-${p.Mo}-${p.D}`; }
function dowOfISO(iso) { return new Date(iso + 'T12:00:00Z').getUTCDay(); }
function addDaysISO(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// mismo dia del año pasado, con salto seguro por 29 de febrero
function sameDayLastYearISO(iso) {
  const y = String(parseInt(iso.slice(0, 4), 10) - 1);
  let cand = y + iso.slice(4);
  const d = new Date(cand + 'T12:00:00Z');
  if (d.getUTCMonth() + 1 !== parseInt(iso.slice(5, 7), 10)) cand = addDaysISO(cand, -1);
  return cand;
}
function logLine(tag, text) {
  const stamped = `[${new Date().toLocaleString('es-ES')}] [${tag}] ${text}`;
  try {
    if (!fs.existsSync(CONFIG.LOG_DIR)) fs.mkdirSync(CONFIG.LOG_DIR, { recursive: true });
    console.log(stamped);
    fs.appendFileSync(path.join(CONFIG.LOG_DIR, `opinion-${madridISO(Date.now()).slice(0, 7)}.log`), stamped + '\n');
  } catch (e) { console.error('log fail:', e.message); }
}

// ---------- HTTP con timeout y reintentos ----------
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function fetchWithRetry(url, options, label) {
  let lastErr = null;
  for (let i = 1; i <= CONFIG.RETRIES; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), CONFIG.FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal });
      clearTimeout(t);
      return res;
    } catch (e) {
      clearTimeout(t);
      lastErr = e;
      if (i < CONFIG.RETRIES) await sleep(800 * i);
    }
  }
  throw new Error(`${label}: ${lastErr ? lastErr.message : 'sin respuesta'}`);
}

// ---------- PrestaShop (solo lectura) ----------
const EXCLUDED_SET = new Set(CONFIG.EXCLUDED_STATES.split(',').map(s => parseInt(s, 10)));
const PAID_SET = new Set(CONFIG.PAID_STATES.split(',').map(s => parseInt(s, 10)));
// Web API fallback (como informe v3) — solo sirve para fechas recientes (limit 300)
async function psDayMetricsApi(dateISO, maxTimeOfDay) {
  const display = encodeURIComponent('[id,total_paid_tax_incl,date_add,current_state]');
  const url = `https://vidacampista.com/api/orders?ws_key=${process.env.WS_KEY_API}&output_format=JSON&display=${display}&sort=[id_DESC]&limit=300`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('API ' + res.status);
  const data = await res.json();
  const day = (data.orders || []).filter(r =>
    String(r.date_add).slice(0, 10) === dateISO && PAID_SET.has(parseInt(r.current_state, 10)) &&
    (!maxTimeOfDay || String(r.date_add).slice(11, 16) <= maxTimeOfDay));
  return { pedidos: day.length, cobrado: Math.round(day.reduce((s, r) => s + Number(r.total_paid_tax_incl), 0) * 100) / 100 };
}
async function psDayMetricsDb(dateISO, maxTimeOfDay) {
  const conn = await mysql.createConnection(CONFIG.DB);
  try {
    const states = CONFIG.PAID_STATES;
    let cond = `current_state IN (${states}) AND DATE(date_add) = '${dateISO}'`;
    if (maxTimeOfDay) cond += ` AND TIME(date_add) <= '${maxTimeOfDay}'`;
    const [rows] = await conn.query(
      `SELECT COUNT(*) AS pedidos, COALESCE(SUM(total_paid_tax_incl), 0) AS cobrado FROM ps_orders WHERE ${cond}`);
    return { pedidos: Number(rows[0].pedidos) || 0, cobrado: Number(rows[0].cobrado) || 0 };
  } finally {
    await conn.end().catch(() => {});
  }
}
async function psDay(dateISO, maxTimeOfDay) {
  if (process.env.CLOUD_SKIP_DB === '1') { return await psDayMetricsApi(dateISO, maxTimeOfDay); }
  try {
    return await psDayMetricsDb(dateISO, maxTimeOfDay);
  } catch (e) {
    logLine('ps', 'MySQL caído, uso vía web API: ' + e.message.slice(0, 60));
    return await psDayMetricsApi(dateISO, maxTimeOfDay);
  }
}

if (!CONFIG.NTFY_TOPIC) { console.error('FALLO: falta NTFY_TOPIC (Secret).'); process.exit(1); }

// ---------- Google auth (JWT service account) ----------
function loadGoogleKey() {
  const envKey = process.env[CONFIG.GOOGLE_KEY_JSON_ENV];
  if (envKey) { try { return JSON.parse(envKey); } catch (e) { throw new Error('clave env no es JSON: ' + e.message); } }
  for (const f of [CONFIG.GOOGLE_KEY_FILE, CONFIG.GOOGLE_KEY_LOCAL]) {
    if (fs.existsSync(f)) {
      try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
      catch (e) { throw new Error('Clave Google ilegible (' + f + '): ' + e.message); }
    }
  }
  throw new Error('Sin clave de Google');
}
async function getAccessToken(scopes) {
  const key = loadGoogleKey();
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key.client_email, scope: scopes.join(' '), aud: key.token_uri, iat: now, exp: now + 3600 })}`;
  const sig = Buffer.from(crypto.sign('RSA-SHA256', Buffer.from(unsigned), key.private_key)).toString('base64url');
  const res = await fetchWithRetry(key.token_uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(unsigned + '.' + sig)}`
  }, 'google-token');
  const d = await res.json();
  if (!d.access_token) throw new Error('Token Google: ' + JSON.stringify(d).slice(0, 150));
  return d.access_token;
}

// ---------- GA4 ----------
async function ga4HourlyChannels(token, dateISO) {
  // devuelve { porHora: number[24], canalesPorHora: {canal: number[24]} }
  const res = await fetchWithRetry(`https://analyticsdata.googleapis.com/v1beta/properties/${CONFIG.GA4_PROPERTY}:runReport`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dateRanges: [{ startDate: dateISO, endDate: dateISO }],
      dimensions: [{ name: 'hour' }, { name: 'sessionDefaultChannelGroup' }],
      metrics: [{ name: 'sessions' }],
      limit: 600
    })
  }, `ga4h-${dateISO}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`GA4 ${res.status}: ${((err.error && err.error.message) || '').slice(0, 120)}`);
  }
  const data = await res.json();
  const porHora = new Array(24).fill(0);
  const canales = {};
  (data.rows || []).forEach(r => {
    const h = parseInt(r.dimensionValues[0].value, 10) % 24;
    const ch = r.dimensionValues[1].value;
    const v = Number(r.metricValues[0].value) || 0;
    porHora[h] += v;
    if (!canales[ch]) canales[ch] = new Array(24).fill(0);
    canales[ch][h] += v;
  });
  return { porHora, canales };
}
function cumToHour(arr, h) { return arr.slice(0, h).reduce((s, v) => s + v, 0); }

// ---------- Search Console ----------
async function gscDailyRows(token, daysBack) {
  const res = await fetchWithRetry(`https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(CONFIG.GSC_SITE)}/searchAnalytics/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      startDate: addDaysISO(madridISO(Date.now()), -daysBack),
      endDate: addDaysISO(madridISO(Date.now()), -1),
      dimensions: ['date'], rowLimit: Math.ceil(daysBack / 30) * 31
    })
  }, 'gsc-daily');
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`GSC ${res.status}: ${((err.error && err.error.message) || '').slice(0, 120)}`);
  }
  const data = await res.json();
  return (data.rows || []).map(r => ({
    date: r.keys[0], clicks: Number(r.clicks) || 0, impressions: Number(r.impressions) || 0, ctr: Number(r.ctr) || 0, position: Number(r.position) || 0
  }));
}

// ====================================================================
// ENGINE DE OPINION — sin numeros, solo calificaciones
// ====================================================================
function tier(v, bands) { // bands: [[limite, frase], ...] descendente
  for (const [lim, frase] of bands) if (v > lim) return frase;
  return bands[bands.length - 1][1];
}
function buildOpinion(d) {
  const F = [];
  const T = DAY_NAMES[dowOfISO(d.hoyISO)];

  // 1) trafico global vs el mismo dia del año pasado
  F.push('Mi lectura de las visitas de hoy, puestas al lado de las del mismo día del año pasado:');

  // construccion de frases
  const ses = d.sesDelta; // null = no comparable
  if (ses === null) F.push('la comparación de tráfico me la dejo en el aire, porque hoy Analytics no me deja mirar limpia la misma fecha del año pasado — lo cual ya en sí me da un mal rollo.');
  else F.push(tier(ses, [
    [0.25, 'la gente me está entrando a más no poder, hay una cola notable frente al mismo día del año pasado y esa energía me encanta'],
    [0.06, 'entran más visitas que hace un año, sin ruido ni estruendo, pero la dirección me la gusta'],
    [-0.06, 'estamos prácticamente al mismo nivel que el mismo día del año pasado, un empate a mi favor ninguno pero tampoco para preocuparme'],
    [-0.25, 'voy a ser honesto: hoy entra menos gente que hace un año y ese bajón me deja con mala cara'],
    [-Infinity, 'hoy la tienda está desierta comparada con el mismo día del año pasado; esto me duele y no lo disfrazo']
  ]));

  // 2) mix organico vs anuncios vs IA
  if (d.mix !== null) {
    const m = d.mix;
    const shareHoy = m.seoNow / Math.max(1, m.totNow);
    const shareLY = m.seoLY / Math.max(1, m.totLY);
    const pts = (shareHoy - shareLY) * 100;
    let mixFrase;
    if (m.totNow < 10) mixFrase = 'el día ha sido tan tranquilo que ni mezcla de fuentes se puede opinar con base — mejor no filosofar hoy';
    else mixFrase = tier(pts, [
      [5, 'el orgánico está tirando del carro más fuerte que hace un año y eso me gusta de verdad: gente que llega por sí sola'],
      [-5, 'el equilibrio entre gente que llega por sí sola y gente que llega pagando se mantiene parecido al del año pasado'],
      [-Infinity, 'me veo más dependiente de la gente que llega pagando que hace un año, y eso me incomoda: es alquiler, no propiedad']
    ]);
    F.push(mixFrase);

    // IA
    if (m.aiNow > m.aiLY * 1.5 && m.aiNow >= 5) F.push('ah, y me he fijado en algo que me hace gracia: hoy hay más gente llegando desde los asistentes de inteligencia artificial que en aquel día del año pasado — ese público nuevo me ha encantado, aunque a veces me pregunte qué está buscando exactamente');
    else if (m.aiLY >= 5 && m.aiNow >= 5) F.push('los asistentes de IA siguen trayendo gente, parecido a lo que pasaba hace un año');
  }

  // 3) Search Console: visibilidad, clics, posicion — vs el mismo dia del año pasado
  if (d.gsc !== null) {
    const g = d.gsc;
    if (g.lag) F.push('en Search Console los datos van con su retraso de siempre, así que opino con lo último que tengo limpio.');
    if (g.lyClicks === null || g.lyClicks === undefined) {
      F.push('de Search Console no tengo el espejo del año pasado para comparar hoy, así que en ese apartado callo.');
    } else {
      // clics vs LY mismo dia
      if (typeof g.ctrClicks === 'number') F.push(tier(g.ctrClicks, [
        [0.25, 'los clics desde la búsqueda me llegan con una alegría rara: Google está enviando bastante más gente que en aquel mismo día'],
        [0.06, 'Google envía algo más de gente que aquel mismo día del año pasado, se nota y me gusta'],
        [-0.06, 'los clics desde Google van casi igual que hace un año, un empate tranquilo'],
        [-0.25, 'Google me está enviando menos gente que en el mismo día del año pasado, y ahí yo haría la vista gorda'],
        [-Infinity, 'hoy Google me envía bastante menos gente que aquel mismo día — la visibilidad me la están mermando y eso me enoja de verdad']
      ]));
      // posicion
      if (g.posLY) {
        const posDelta = g.posLY - g.posNow; // positivo = mejoramos
        F.push(tier(posDelta / Math.max(g.posLY, 1), [
          [0.08, 'el puesto medio de la tienda en los resultados mejora de forma clara respecto a aquel día: subimos'],
          [-0.08, 'el puesto medio en los resultados es básicamente el mismo que hace un año'],
          [-Infinity, 'y ojo: el puesto medio ha caído frente a aquel mismo día, Google nos deja atrás poco a poco — me tiene inquieto']
        ]));
      }
      // CTR
      if (g.ctrLY) {
        const ctrDelta = (g.ctrNow - g.ctrLY) / Math.max(g.ctrLY, 0.0001);
        if (ctrDelta > 0.1) F.push('lo que sí me saca una sonrisa es el titular: proporcionalmente, más gente que se encuentra la tienda acaba pinchando — la portada vende');
        else if (ctrDelta < -0.1) F.push('pero el puñado de gente que nos encuentra acaba pinchando menos proporcionalmente que hace un año — los titulares se nos están durmiendo, y eso es de lo más arreglable que hay');
      }
    }
  } else {
    F.push('hoy no he podido asomarme a Search Console, así que en ese capítulo quedo cojo — lo siento.');
  }

  // 4) conversion: la gente entra y compra?
  if (d.conv !== null) {
    F.push(tier(d.conv, [
      [0.25, 'y encima el público de hoy convierte mejor que el del mismo día del año pasado: entra gente decidida, no solo curiosos'],
      [0.06, 'y la conversión flota claramente por encima de aquel día del año pasado — la tienda convence a quien entra'],
      [-0.06, 'y en conversión vamos tan igual que hace un año: ni mejor ni peor'],
      [-0.25, 'y esto sí me quita el sueño: la gente entra pero compra menos que en el mismo día del año pasado'],
      [-Infinity, 'y lo peor del día: los visitantes de hoy compran muchísimo menos que los de aquel mismo día — algo del catálogo, del precio o del stock está espantando a la gente']
    ]));
  } else {
    F.push('y sobre si la gente de hoy compra, como no tengo una lectura limpia, prefiero no opinar hoy — ya lo miramos mañana.');
  }

  // 5) veredicto
  F.push(d.veredicto);
  F.push('— tu opinión de siempre, a corazón abierto.');
  const endS = s => { const c = s.slice(-1); return /[.!?…:]/.test(c) || c.charCodeAt(0) > 127 ? s : s + '.'; };
  return F.map(s => { const q = endS(s); return q.charAt(0).toUpperCase() + q.slice(1); }).join(' ');
}

// ====================================================================
// MAIN
// ====================================================================
async function main() {
  const t0 = Date.now();
  const m = madridParts(t0);
  const hoyISO = madridISO(t0);
  const hora = m.H;
  const minOfDay = m.H * 60 + m.M;

  let state = {};
  if (fs.existsSync(CONFIG.STATE_FILE)) {
    try {
      state = JSON.parse(fs.readFileSync(CONFIG.STATE_FILE, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      logLine('guard', 'state ilegible (' + e.message.slice(0, 60) + '); arranco con estado vacio');
      state = {};
    }
  }

  if (!CONFIG.SEND_NOW && !CONFIG.SELFTEST) {
    if (hora < CONFIG.SEND_HOUR) { logLine('guard', `aún no son las ${CONFIG.SEND_HOUR}:00 (son ${m.H}:${m.M}); no envío`); return; }
    if (state.last_sent === hoyISO) { logLine('guard', 'la opinion de hoy ya salió; no repito'); return; }
  }

  const frac = Math.max(0.05, Math.min(1, minOfDay / (24 * 60)));
  const errores = [];
  const d = {
    hoyISO, dia: hoyISO.slice(8, 10) + '/' + hoyISO.slice(5, 7),
    sesDelta: null, mix: null, gsc: null, conv: null,
    veredicto: ''
  };

  // 1) GA4 hoy vs mismo dia del año pasado — acumulado hasta horas COMPLETAS decretadas (lag GA4 tolerado)
  let sesHoy = null, sesLY = null, mixNow = null, mixLY = null;
  try {
    const token = await getAccessToken(['https://www.googleapis.com/auth/analytics.readonly']);
    const lyISO = sameDayLastYearISO(hoyISO);
    d.lyISO = lyISO;
    const hcHoy = await ga4HourlyChannels(token, hoyISO);
    const hcLY = await ga4HourlyChannels(token, lyISO);
    // horas fiables: completas y con margen de retraso GA4 -> últimas horaclock+1 descartadas
    const hMax = Math.max(1, m.H - 1); // acumula horas 0..hMax-1
    sesHoy = cumToHour(hcHoy.porHora, hMax);
    sesLY = cumToHour(hcLY.porHora, hMax);
    logLine('ga4', `hoy(0-${hMax - 1}h)=${sesHoy} | mismo dia del año pasado ${lyISO} (0-${hMax - 1}h)=${sesLY}`);
    if (sesLY >= 20 && sesHoy > 0) d.sesDelta = (sesHoy - sesLY) / sesLY;
    if (sesHoy >= 60 && sesLY >= 60) {
      const SEO = ['Organic Search'];
      const SEM = ['Paid Shopping', 'Paid Search', 'Paid Social', 'Cross-network'];
      const sum = (cm, ks) => ks.reduce((s, k) => s + (cm[k] ? cumToHour(cm[k], hMax) : 0), 0);
      mixNow = { seo: sum(hcHoy.canales, SEO), tot: sesHoy, ai: hcHoy.canales['AI Assistant'] ? cumToHour(hcHoy.canales['AI Assistant'], hMax) : 0 };
      mixLY = { seo: sum(hcLY.canales, SEO), tot: sesLY, ai: hcLY.canales['AI Assistant'] ? cumToHour(hcLY.canales['AI Assistant'], hMax) : 0 };
      d.mix = { seoNow: mixNow.seo, totNow: mixNow.tot, seoLY: mixLY.seo, totLY: mixLY.tot, aiNow: mixNow.ai, aiLY: mixLY.ai };
    }
  } catch (e) {
    errores.push('GA4: ' + e.message.slice(0, 100));
    logLine('ga4', 'ERROR: ' + e.message);
  }

  // 2) Search Console — mismo dia del año pasado vs ultimo dia completo
  try {
    const token = await getAccessToken(['https://www.googleapis.com/auth/webmasters.readonly']);
    const rows = await gscDailyRows(token, 420);
    const conDato = rows.filter(r => r.impressions > 0 || r.clicks > 0);
    const last = conDato.length ? conDato[conDato.length - 1] : null;
    const lyISO = sameDayLastYearISO(last ? last.date : hoyISO);
    const ly = rows.find(r => r.date === lyISO) || rows.find(r => r.date === sameDayLastYearISO(last ? last.date : hoyISO)) || null;
    if (last) {
      const lagDays = (new Date(hoyISO + 'T12:00:00Z') - new Date(last.date + 'T12:00:00Z')) / 86400000;
      d.gsc = {
        clicks: last.clicks, impressions: last.impressions, ctr: last.ctr, position: last.position,
        lyClicks: ly ? ly.clicks : null, lyImp: ly ? ly.impressions : null,
        ctrLY: ly && ly.impressions > 0 ? ly.ctr : null,
        posLY: ly ? ly.position : null, posNow: last.position, ctrNow: last.ctr,
        lag: lagDays >= 3
      };
      // clicks relativos
      if (ly && ly.clicks > 0) d.gsc.ctrClicks = (last.clicks - ly.clicks) / ly.clicks;
      logLine('gsc', `last=${last.date} clicks=${last.clicks} pos=${last.position.toFixed(1)} | mismo dia ${ly ? ly.date + ' clicks=' + ly.clicks + ' pos=' + ly.position.toFixed(1) : 'sin dato'}`);
    } else {
      logLine('gsc', 'sin datos');
    }
  } catch (e) {
    errores.push('Search Console: ' + e.message.slice(0, 100));
    logLine('gsc', 'ERROR: ' + e.message);
  }

  // 3) PrestaShop: conversion hoy vs mismo dia del año pasado dentro de la ventana fiable
  try {
    const hCut = Math.max(0, m.H - 2);
    const horaCut = String(hCut).padStart(2, '0') + ':59';
    const oyh = await psDay(hoyISO, horaCut);
    const lyISOps = sameDayLastYearISO(hoyISO);
    const lyh = await psDay(lyISOps, horaCut);
    logLine('ps', `hoy=${oyh.pedidos}/${oyh.cobrado.toFixed(2)} | ${lyISOps} hasta ${horaCut}=${lyh.pedidos}/${lyh.cobrado.toFixed(2)}`);
    if (sesHoy && sesLY && sesLY >= 60) {
      const convHoy = oyh.pedidos / Math.max(sesHoy, 1);
      const convLY = lyh.pedidos / sesLY;
      if (convLY > 0.0005) d.conv = (convHoy - convLY) / convLY;
    }
  } catch (e) {
    errores.push('PrestaShop: ' + e.message.slice(0, 100));
    logLine('ps', 'ERROR: ' + e.message);
  }

  // 4) veredicto ponderado
  const parts = [];
  if (d.sesDelta !== null) parts.push({ s: d.sesDelta, w: 0.35 });
  if (d.conv !== null) parts.push({ s: d.conv, w: 0.4 });
  if (d.gsc && d.gsc.ctrClicks !== undefined) parts.push({ s: d.gsc.ctrClicks, w: 0.25 });
  if (parts.length) {
    const wSum = parts.reduce((s, p) => s + p.w, 0);
    const mood = parts.reduce((s, p) => s + p.s * p.w, 0) / wSum;
    d.veredicto = tier(mood, [
      [0.2, 'En la balanza del día: **muy satisfecho**, me quedo con ganas de más días así. 🥂'],
      [0.05, 'En la balanza del día: **contento**, día positivo sin estridencias. 🙂'],
      [-0.05, 'En la balanza del día: **plano**, ni fiesta noruega ni funeral; día de mirar de reos. 😐'],
      [-0.2, 'En la balanza del día: **intrigado**, el día pide conversación y una revisión tranquila. 🤔'],
      [-Infinity, 'En la balanza del día: **cabeza gacha**, toca ponerse manos a la obra con lo que hoy no camina. 😬']
    ]);
  } else {
    d.veredicto = 'En la balanza del día: sin suficiente materia para dictar un veredicto — día oscuro en la sala de instrumentos. 🌫️';
  }

  const msg = buildOpinion(d);
  const finalMsg = errores.length ? msg + '\n⚠️ Ojo: no he podido ojear todo, así que la opinión va coja (' + errores.length + ' fuente(s) fallando hoy).' : msg;
  const esPrueba = hora < CONFIG.SEND_HOUR;
  const title = 'Mi opinión del día sobre tus visitas' + (esPrueba ? ' (vuelo de prueba)' : '');

  if (CONFIG.SELFTEST) {
    console.log('---MENSAJE---');
    console.log(finalMsg);
    logLine('selftest', 'deltas: ses=' + (d.sesDelta && d.sesDelta.toFixed(3)) + ' conv=' + (d.conv && d.conv.toFixed(3)) +
      ' gsc=' + (d.gsc ? JSON.stringify({ clicks: d.gsc.clicks, ly: d.gsc.lyClicks, pos: d.gsc.posNow, posLY: d.gsc.posLY, lag: d.gsc.lag }) : 'null') +
      ' mix=' + (d.mix ? JSON.stringify({ seoN: d.mix.seoNow, seoLY: d.mix.seoLY, aiN: d.mix.aiNow, aiLY: d.mix.aiLY }) : 'null'));
    logLine('selftest', 'ps: hoyOK | fuentes fallando: ' + (errores.join(' | ') || 'ninguna'));
    return;
  }

  // envio con reintento
  if (process.env.NTFY_DEDUP_CACHE !== '0' && !CONFIG.SELFTEST) {
    const yaCache = await new Promise(res => {
      https.get({
        hostname: 'ntfy.sh',
        path: '/' + CONFIG.NTFY_TOPIC + '/json?poll=1&since=23h',
        timeout: 15000
      }, r => {
        let b = '';
        r.on('data', c => { b += c; });
        r.on('end', () => {
          const msgs = b.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return null; } });
          const hit = msgs.some(m => m && m.event === 'message' && String(m.title || '').includes('opinion del dia'));
          res(hit);
        });
      }).on('error', () => res(false));
    });
    if (yaCache) { logLine('guard', 'ya hay opinion en el canal (cache 23h); no repito'); return; }
  }
  let sent = null;
  for (let i = 1; i <= 3 && !sent; i++) {
    try { sent = await postNtfy(title, finalMsg, 3); }
    catch (e) { logLine('ntfy', `intento ${i} falló: ${e.message}`); await sleep(1000 * i); }
  }
  if (sent && sent.code === 200) {
    if (esPrueba) {
      logLine('ntfy', 'prueba enviada OK (no marco el dia como enviado)');
    } else {
      state.last_sent = hoyISO;
      fs.writeFileSync(CONFIG.STATE_FILE, JSON.stringify(state, null, 2));
      logLine('ntfy', 'enviado OK');
    }
  } else {
    logLine('ntfy', 'FALLO envio: ' + (sent ? sent.code + ' ' + (sent.body || '').slice(0, 150) : '3 intentos con error'));
    process.exitCode = 1;
  }
}

// ---------- ntfy ----------
function postNtfy(title, msg, priority) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(msg, 'utf8');
    const safeTitle = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '-').slice(0, 250);
    const req = https.request({
      hostname: 'ntfy.sh', path: '/' + CONFIG.NTFY_TOPIC, method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': data.length,
        'Title': safeTitle,
        'Markdown': 'yes',
        'Priority': String(priority || 3),
        'Tags': 'mag'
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

main().catch(e => {
  logLine('fatal', e.message + ' | ' + (e.stack || '').split('\n')[1]);
  process.exit(1);
});
