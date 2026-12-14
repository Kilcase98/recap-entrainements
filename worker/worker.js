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
      'Access-Control-Allow-Headers': 'Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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
  };
}

function minus3d(local) {
  const d = new Date(local.replace(' ', 'T') + 'Z'); d.setUTCDate(d.getUTCDate() - 3);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

async function sync(env) {
  const state = (await env.DATA.get('state', 'json')) || {};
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
      const ids = new Set(cur.map(x => x.aid));
      const add = list.filter(x => !ids.has(x.aid));
      if (!add.length) continue;
      added += add.length;
      await env.DATA.put('m:' + m, JSON.stringify(cur.concat(add)));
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
