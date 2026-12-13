// Cloudflare Worker: принимает заявку с сайта и пересылает её в Telegram-чат.
// Секреты (Settings → Variables and Secrets): BOT_TOKEN, CHAT_ID.
// Аналитика воронки (DEN-527), необязательно: D1-база с binding DB и секрет STATS_KEY.
// POST /event пишет событие (без персональных данных), GET /stats?key=… показывает сводку.

const ALLOWED_ORIGINS = ['https://vivante-life.eu'];

const FIELDS = [
  ['firstName', 'Имя'],
  ['lastName', 'Фамилия'],
  ['email', 'Email'],
  ['phone', 'Телефон'],
  ['telegram', 'Telegram'],
  ['whatsapp', 'WhatsApp'],
  ['viber', 'Viber'],
];

// Источник заявки: UTM-метки и сайт, с которого пришёл посетитель.
const SOURCE_FIELDS = [
  ['utm_source', 'utm_source'],
  ['utm_medium', 'utm_medium'],
  ['utm_campaign', 'utm_campaign'],
  ['utm_content', 'utm_content'],
  ['utm_term', 'utm_term'],
  ['referrer', 'Пришёл с сайта'],
];

const EVENTS = ['cta_click', 'telegram_click', 'form_view', 'form_start', 'form_submit', 'form_error'];

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const path = new URL(request.url).pathname;
    if (path === '/stats') return stats(request, env);
    if (path === '/event') {
      if (request.method !== 'POST' || !ALLOWED_ORIGINS.includes(origin)) return new Response(null, { status: 204, headers: cors });
      return logEvent(request, env, cors);
    }
    if (request.method !== 'POST') return reply({ ok: false, error: 'method' }, 405);
    if (!ALLOWED_ORIGINS.includes(origin)) return reply({ ok: false, error: 'origin' }, 403);

    let data;
    try { data = await request.json(); } catch { return reply({ ok: false, error: 'json' }, 400); }

    // Скрытое поле-ловушка: люди его не видят, боты заполняют.
    if (data.website) return reply({ ok: true });

    const clean = (v) => String(v ?? '').trim().slice(0, 200);
    const f = Object.fromEntries(FIELDS.map(([k]) => [k, clean(data[k])]));
    if (!f.firstName || !f.lastName || !f.email) return reply({ ok: false, error: 'required' }, 400);

    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const lines = FIELDS.filter(([k]) => f[k]).map(([k, label]) => `<b>${label}:</b> ${esc(f[k])}`);
    const src = SOURCE_FIELDS.map(([k, label]) => [label, clean(data[k])]).filter(([, v]) => v);
    const sourceLines = src.length
      ? ['<b>Источник:</b>', ...src.map(([label, v]) => `${label}: ${esc(v)}`)]
      : ['<b>Источник:</b> прямой заход'];
    const page = clean(data.page);
    const text = [
      '<b>Новая заявка — Vivante Maldives</b>',
      '',
      ...lines,
      '',
      ...sourceLines,
      page ? `Страница: ${esc(page)}` : '',
    ].filter((l, i, a) => l || a[i - 1]).join('\n').trim();

    const tg = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    if (!tg.ok) return reply({ ok: false, error: 'telegram' }, 502);
    return reply({ ok: true });
  },
};

async function logEvent(request, env, cors) {
  const done = new Response(null, { status: 204, headers: cors });
  if (!env.DB) return done;
  let e;
  try { e = JSON.parse(await request.text()); } catch { return done; }
  if (!EVENTS.includes(e.event)) return done;
  const c = (v) => String(v ?? '').trim().slice(0, 100);
  await ensureTable(env);
  await env.DB.prepare('INSERT INTO events (ts, event, place, source, medium, campaign) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(new Date().toISOString(), e.event, c(e.place), c(e.source) || 'direct', c(e.medium), c(e.campaign)).run();
  return done;
}

let tableReady = false;
async function ensureTable(env) {
  if (tableReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS events (ts TEXT, event TEXT, place TEXT, source TEXT, medium TEXT, campaign TEXT)').run();
  tableReady = true;
}

// Сводка воронки за 30 дней: события по источникам и по местам на странице.
async function stats(request, env) {
  const key = new URL(request.url).searchParams.get('key');
  if (!env.STATS_KEY || key !== env.STATS_KEY) return new Response('Not found', { status: 404 });
  if (!env.DB) return new Response('D1 binding DB is not configured', { status: 500 });
  await ensureTable(env);
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const q = (sql) => env.DB.prepare(sql).bind(since).all().then((r) => r.results);
  const bySource = await q('SELECT source, medium, campaign, event, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY 1,2,3,4 ORDER BY 1,2,3,4');
  const byPlace = await q('SELECT event, place, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY 1,2 ORDER BY 1,3 DESC');
  const byDay = await q('SELECT substr(ts,1,10) AS day, event, COUNT(*) AS n FROM events WHERE ts >= ? GROUP BY 1,2 ORDER BY 1 DESC,2');
  const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const table = (title, rows) => {
    if (!rows.length) return `<h2>${title}</h2><p>Пока нет данных.</p>`;
    const cols = Object.keys(rows[0]);
    return `<h2>${title}</h2><table><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr>` +
      rows.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('') + '</table>';
  };
  const html = `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Vivante Maldives · воронка</title>
<style>body{font:14px/1.4 system-ui,sans-serif;margin:24px}table{border-collapse:collapse;margin-bottom:24px}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left}</style>
<h1>Воронка Vivante Maldives, последние 30 дней</h1>
${table('По источникам', bySource)}${table('По местам на странице', byPlace)}${table('По дням', byDay)}`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
