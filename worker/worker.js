/**
 * Récap entraînement — synchro Garmin (Cloudflare Worker, offre gratuite)
 *
 * Toutes les 3 h (Cron Trigger) : récupère les nouvelles activités via la clé API Garmin personnelle
 * et les stocke dans KV (une clé par mois : "m:YYYY-MM"). L'app les lit via GET /api/activities.
 *
 * Bindings à configurer dans le dashboard Cloudflare :
 *   - KV namespace  : DATA
 *   - Secret        : GARMIN_KEY  (clé API personnelle Garmin)
 *   - Secret        : APP_TOKEN   (code secret partagé avec l'app, 32+ caractères aléatoires)
 *   - Variable      : ALLOW_ORIGIN (ex. https://kilcase98.github.io)
 */
const G = 'https://personal.connectapi.garmin.com';
const TOKEN_URL = G + '/personalapitoken-service/personal-api/personal-api-key/token';
const LIST_URL = G + '/activitylist-service/activities/search/activities';
const PAGE = 50;            // activités par requête
const MAX_PAGES = 6;        // par exécution (limite de sous-requêtes de l'offre gratuite : 50)

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const cors = {
      'Access-Control-Allow-Origin': env.ALLOW_ORIGIN || '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    if (!url.pathname.startsWith('/api/')) return json({ ok: true, app: 'recap-sync' });
    if (!authorized(req, env)) return json({ error: 'unauthorized' }, 401);
    try {
      if (url.pathname === '/api/activities' && req.method === 'GET') {
        const since = /^\d{4}-\d{2}$/.test(url.searchParams.get('since') || '') ? url.searchParams.get('since') : '0000-00';
        const months = (await env.DATA.get('months', 'json')) || [];
        const want = months.filter(m => m >= since);
        const parts = await Promise.all(want.map(m => env.DATA.get('m:' + m, 'json')));
        const state = (await env.DATA.get('state', 'json')) || {};
        return json({ acts: parts.flatMap(p => p || []), state: publicState(state) });
      }
      if (url.pathname === '/api/sync' && req.method === 'POST') {
        return json(await sync(env));
      }
      if (url.pathname === '/api/user' && req.method === 'GET') return json(await userGet(env));
      if (url.pathname === '/api/user' && req.method === 'PUT') {
        const txt = await req.text();
        if (txt.length > 5e6) return json({ error: 'trop volumineux' }, 413);
        let body; try { body = JSON.parse(txt); } catch (e) { return json({ error: 'JSON invalide' }, 400); }
        const merged = userMerge(await userGet(env), userClean(body));
        await env.DATA.put('user', JSON.stringify(merged));
        return json(merged);
      }
      if (url.pathname.startsWith('/api/off/') && req.method === 'GET') return json(...await off(url));
      if (url.pathname === '/api/probe' && req.method === 'GET') return json(await probe(env));
      if (url.pathname === '/api/debug' && req.method === 'GET') {
        // Pour vérifier le format renvoyé par Garmin : clés et types de la 1re activité (sans les valeurs)
        const tok = await token(env);
        const r = await fetch(`${LIST_URL}?start=0&limit=1`, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/json' } });
        const body = await r.text();
        let shape = null;
        try { const a = [].concat(JSON.parse(body))[0] || {}; shape = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, Array.isArray(v) ? 'array' : typeof v])); } catch (e) { shape = body.slice(0, 200); }
        return json({ status: r.status, shape });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 502);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(sync(env).catch(e => console.log('sync error', e && e.message)));
  },
};

// Données perso de l'app (journal alimentaire, récents, profil, programme d'entraînement) : sauvegarde + fusion multi-appareils.
// Par jour, la version la plus récente (horodatage u[jour]) l'emporte ; idem pour les récents (ru), le profil (pu) et le programme (plu).
async function userGet(env) { return userClean(await env.DATA.get('user', 'json')); }
function userClean(o) {
  o = o && typeof o === 'object' ? o : {};
  const days = {}, u = {}, D = o.days && typeof o.days === 'object' ? o.days : {}, U = o.u && typeof o.u === 'object' ? o.u : {};
  for (const k of Object.keys(U)) if (/^\d{4}-\d{2}-\d{2}$/.test(k) && +U[k] > 0) { u[k] = +U[k]; days[k] = Array.isArray(D[k]) ? D[k].slice(0, 200) : []; }
  return { days, u, r: Array.isArray(o.r) ? o.r.slice(0, 50) : [], ru: +o.ru || 0, prof: o.prof && typeof o.prof === 'object' ? o.prof : null, pu: +o.pu || 0, plan: planOk(o.plan) ? o.plan : null, plu: +o.plu || 0, my: Array.isArray(o.my) ? o.my.slice(0, 500) : [], mu: +o.mu || 0 };
}
function planOk(p) {
  return !!p && typeof p === 'object' && Array.isArray(p.s) && p.s.length > 0 && p.s.length < 2000 && JSON.stringify(p).length < 1e6;
}
function userMerge(a, b) {
  const o = { days: { ...a.days }, u: { ...a.u }, r: a.r, ru: a.ru, prof: a.prof, pu: a.pu, plan: a.plan, plu: a.plu, my: a.my, mu: a.mu };
  for (const k of Object.keys(b.u)) if (!(o.u[k] >= b.u[k])) { o.u[k] = b.u[k]; o.days[k] = b.days[k]; }
  if (b.ru > o.ru) { o.r = b.r; o.ru = b.ru; }
  if (b.pu > o.pu) { o.prof = b.prof; o.pu = b.pu; }
  if (b.plu > o.plu) { o.plan = b.plan; o.plu = b.plu; }
  if (b.mu > o.mu) { o.my = b.my; o.mu = b.mu; }
  return o;
}

// Diagnostic : quelles données santé la clé Garmin donne-t-elle ? Renvoie uniquement le code HTTP
// et la structure (noms des champs, types) de chaque réponse — aucune valeur.
function shape(v, d = 0) {
  if (Array.isArray(v)) return v.length ? [shape(v[0], d)] : [];
  if (v && typeof v === 'object') return d >= 2 ? 'object' : Object.fromEntries(Object.keys(v).slice(0, 80).map(k => [k, shape(v[k], d + 1)]));
  return v === null ? 'null' : typeof v;
}
async function probe(env) {
  const tok = await token(env), H = { Authorization: 'Bearer ' + tok, Accept: 'application/json' };
  const day = new Date(Date.now() - 864e5).toISOString().slice(0, 10), wk = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const list = await (await fetch(`${LIST_URL}?start=0&limit=1`, { headers: H })).json().catch(() => []);
  const aid = [].concat(list)[0] && [].concat(list)[0].activityId;
  const P = {
    summaries: `/usersummary-service/v2/dailysummaries?startDate=${wk}&endDate=${day}`,
    sleep: `/sleep-service/sleep/dailySleep?date=${day}`,
    hrv: `/hrv-service/hrv/daily/${wk}/${day}`,
    bodyBattery: `/wellness-service/wellness/bodyBattery/reports/daily?startDate=${wk}&endDate=${day}&chunks=4`,
    heartRate: `/wellness-service/wellness/dailyHeartRate?date=${day}`,
    weight: `/weight-service/weight/range/${wk}/${day}`,
    vo2max: `/metrics-service/metrics/maxmet/daily/${wk}/${day}`,
    activity: aid ? `/activity-service/activity/${aid}` : null,
  };
  const out = {};
  for (const [k, path] of Object.entries(P)) {
    if (!path) { out[k] = 'aucune activité'; continue; }
    try { const r = await fetch(G + path, { headers: H }); const t = await r.text(); let sh; try { sh = shape(JSON.parse(t)); } catch (e) { sh = 'non-JSON (' + t.length + ' car.)'; } out[k] = { status: r.status, shape: sh }; }
    catch (e) { out[k] = { error: String(e && e.message || e) }; }
  }
  return out;
}

// Open Food Facts via le serveur (l'appel direct depuis Safari est bloqué). Réponses gardées 24 h dans le cache Cloudflare.
const OFF = 'https://world.openfoodfacts.org', OFF_F = 'code,product_name,product_name_fr,brands,nutriments,serving_quantity';
const OFF_S = 'https://search.openfoodfacts.org';
// Search-a-licious renvoie des étiquettes : ['xx:red-bull'] -> 'Red Bull'
function brandTxt(b) {
  return (Array.isArray(b) ? b : b ? [b] : []).map(t => {
    t = String(t).replace(/^[a-z]{2}:/, '').trim();
    return /\s/.test(t) || !t.includes('-') ? t : t.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }).filter(Boolean).join(',');
}
// GET JSON gardé 24 h dans le cache Cloudflare ; null si erreur
async function offGet(target) {
  try {
    const cache = typeof caches !== 'undefined' ? caches.default : null, key = new Request(target);
    let r = cache && await cache.match(key);
    if (!r) {
      r = await fetch(target, { headers: { 'User-Agent': 'RecapEntrainement/1.0 (usage personnel)', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return null;
      r = new Response(await r.text(), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } });
      if (cache) await cache.put(key, r.clone());
    }
    return JSON.parse(await r.text());
  } catch (e) { return null; }
}
async function off(url) {
  let target;
  if (url.pathname === '/api/off/product') {
    const code = (url.searchParams.get('code') || '').replace(/\D/g, '');
    if (code.length < 8 || code.length > 14) return [{ error: 'code invalide' }, 400];
    target = `${OFF}/api/v2/product/${code}.json?fields=${OFF_F}`;
  } else if (url.pathname === '/api/off/search') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
    if (!q) return [{ error: 'recherche vide' }, 400];
    // 1) Search-a-licious (moteur de recherche officiel d'Open Food Facts, tolérant aux fautes) ; 2) secours : ancienne recherche (10 req/min)
    const sal = await offGet(`${OFF_S}/search?q=${encodeURIComponent(q)}&langs=fr,en&page_size=30&fields=${OFF_F}`);
    if (sal && Array.isArray(sal.hits)) return [{ products: sal.hits.map(h => ({ ...h, brands: brandTxt(h.brands) })), via: 'search' }, 200];
    target = `${OFF}/cgi/search.pl?search_terms=${encodeURIComponent(q)}&search_simple=1&action=process&json=1&page_size=25&lc=fr&cc=fr&fields=${OFF_F}`;
  } else return [{ error: 'not found' }, 404];
  const cache = typeof caches !== 'undefined' ? caches.default : null, key = new Request(target);
  let r = cache && await cache.match(key);
  if (!r) {
    r = await fetch(target, { headers: { 'User-Agent': 'RecapEntrainement/1.0 (usage personnel)', Accept: 'application/json' } });
    if (!r.ok && r.status !== 404) return [{ error: 'Open Food Facts HTTP ' + r.status }, 502];
    r = new Response(await r.text(), { status: r.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' } });
    if (cache && r.ok) await cache.put(key, r.clone());
  }
  const body = await r.text();
  try { return [JSON.parse(body), 200]; } catch (e) { return [{ error: 'réponse Open Food Facts illisible' }, 502]; }
}

function authorized(req, env) {
  const h = req.headers.get('Authorization') || '';
  const got = h.startsWith('Bearer ') ? h.slice(7) : '';
  const exp = env.APP_TOKEN || '';
  if (!exp || got.length !== exp.length) return false;
  let d = 0; for (let i = 0; i < exp.length; i++) d |= got.charCodeAt(i) ^ exp.charCodeAt(i);
  return d === 0;
}

const publicState = s => ({ lastSync: s.lastSync || null, lastError: s.lastError || null, backfillDone: !!s.backfillDone, count: s.count || 0 });

// Jeton d'accès Garmin : valable 24 h, pas de refresh -> on le garde 23 h dans KV
async function token(env) {
  const cached = await env.DATA.get('tok');
  if (cached) return cached;
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { Authorization: 'ApiKey ' + env.GARMIN_KEY } });
  if (!r.ok) throw new Error('Garmin token HTTP ' + r.status);
  const t = (await r.text()).trim().replace(/^"|"$/g, '');
  if (!t.startsWith('eyJ')) throw new Error('Garmin token: format inattendu');
  await env.DATA.put('tok', t, { expirationTtl: 23 * 3600 });
  return t;
}

// Format compact stocké (la conversion date/sport est faite dans l'app, en heure locale)
function norm(a) {
  const local = a.startTimeLocal || a.startTime || null;
  const sec = +(a.duration ?? a.elapsedDuration ?? a.movingDuration ?? 0);
  if (!local || !(sec > 0)) return null;
  return {
    aid: String(a.activityId ?? a.id ?? local),
    local: String(local).replace('T', ' ').slice(0, 19),
    type: (a.activityType && (a.activityType.typeKey || a.activityType)) || a.activityTypeKey || '',
    name: String(a.activityName || '').slice(0, 120),
    sec: Math.round(sec),
    m: Math.max(0, +(a.distance ?? 0) || 0),
    ...extra(a),
  };
}
// Détails optionnels (gardés seulement s'ils existent) : FC, calories, dénivelé, puissance, cadence, Training Effect, zones FC
function extra(a) {
  const x = {}, num = (k, v, d = 0) => { const n = +v; if (v != null && isFinite(n) && n > 0) x[k] = +n.toFixed(d); };
  num('hr', a.averageHR); num('hrMax', a.maxHR); num('kcal', a.calories); num('elev', a.elevationGain);
  num('pw', a.avgPower); num('np', a.normPower); num('cad', a.averageRunningCadenceInStepsPerMinute ?? a.averageBikingCadenceInRevPerMinute);
  num('te', a.aerobicTrainingEffect, 1);
  const z = [1, 2, 3, 4, 5].map(i => +a['hrTimeInZone_' + i] || 0);
  if (z.some(v => v > 0)) x.z = z.map(v => Math.round(v));
  return x;
}

function minus3d(local) {
  const d = new Date(local.replace(' ', 'T') + 'Z'); d.setUTCDate(d.getUTCDate() - 3);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

async function sync(env) {
  const state = (await env.DATA.get('state', 'json')) || {};
  if (state.v !== 2) { state.v = 2; state.backfillDone = false; state.cursor = 0; }   // v2 : relit l'historique pour récupérer FC, zones…
  try {
    const tok = await token(env);
    const fresh = [];
    let start = state.backfillDone ? 0 : (state.cursor || 0), pages = 0, done = false;
    while (pages < MAX_PAGES && !done) {
      const r = await fetch(`${LIST_URL}?start=${start}&limit=${PAGE}`, { headers: { Authorization: 'Bearer ' + tok, Accept: 'application/json' } });
      if (r.status === 401) { await env.DATA.delete('tok'); throw new Error('Garmin HTTP 401 (clé expirée ?)'); }
      if (!r.ok) throw new Error('Garmin HTTP ' + r.status);
      const list = await r.json();
      if (!Array.isArray(list)) throw new Error('Garmin: réponse inattendue');
      pages++;
      for (const a of list) {
        const n = norm(a); if (!n) continue;
        // marge de 3 jours : rattrape une séance synchronisée en retard sur Garmin (doublons filtrés par id)
        if (state.backfillDone && state.newest && n.local < minus3d(state.newest)) { done = true; break; }
        fresh.push(n);
      }
      if (list.length < PAGE) { done = true; if (!state.backfillDone) state.backfillDone = true; }
      start += PAGE;
    }
    if (!state.backfillDone) state.cursor = start;      // l'historique continue au prochain passage
    // Fusion par mois (on n'écrit que les mois modifiés)
    const byMonth = {};
    for (const n of fresh) (byMonth[n.local.slice(0, 7)] ||= []).push(n);
    const months = new Set((await env.DATA.get('months', 'json')) || []);
    let added = 0;
    for (const [m, list] of Object.entries(byMonth)) {
      const cur = (await env.DATA.get('m:' + m, 'json')) || [];
      const byAid = new Map(cur.map(x => [x.aid, x]));
      let changed = false;
      for (const x of list) {
        const old = byAid.get(x.aid);
        if (!old) { added++; changed = true; byAid.set(x.aid, x); }
        else if (JSON.stringify(old) !== JSON.stringify(x)) { changed = true; byAid.set(x.aid, x); }   // ex. détails FC ajoutés
      }
      if (!changed) continue;
      await env.DATA.put('m:' + m, JSON.stringify([...byAid.values()]));
      months.add(m);
    }
    if (added) await env.DATA.put('months', JSON.stringify([...months].sort()));
    const newest = fresh.reduce((x, n) => (n.local > x ? n.local : x), state.newest || '');
    Object.assign(state, { newest, lastSync: new Date().toISOString(), lastError: null, count: (state.count || 0) + added });
    await env.DATA.put('state', JSON.stringify(state));
    return { ok: true, added, ...publicState(state) };
  } catch (e) {
    state.lastError = String(e && e.message || e); state.lastErrorAt = new Date().toISOString();
    await env.DATA.put('state', JSON.stringify(state));
    throw e;
  }
}
