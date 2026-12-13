// Cloudflare Worker: принимает заявку с сайта и пересылает её в Telegram-чат.
// Секреты (Settings → Variables and Secrets): BOT_TOKEN, CHAT_ID.
// Аналитика воронки (DEN-527), необязательно: D1-база с binding DB и секрет STATS_KEY.
// POST /event пишет событие (без персональных данных), GET /stats?key=… показывает сводку.
// Клиентский бот (DEN-533): тот же BOT_TOKEN, вебхук POST /bot, секрет BOT_SECRET, состояние в D1 (DB).
// GET /bot/setup?key=STATS_KEY один раз подключает вебхук. Подробности — в разделе «Бот» ниже.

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
    if (path === '/bot') return botWebhook(request, env);
    if (path === '/bot/setup') return botSetup(request, env);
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
  await ensureBotTables(env);
  const botStarts = (await q("SELECT label, COUNT(*) AS starts, COUNT(DISTINCT user_id) AS people FROM bot_starts WHERE ts >= ? AND label != 'mld_test' GROUP BY 1 ORDER BY 2 DESC"))
    .map((r) => ({ 'источник': sourceName(r.label), 'метка': r.label || '—', 'Start': r.starts, 'людей': r.people }));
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
${table('По источникам', bySource)}${table('По местам на странице', byPlace)}${table('По дням', byDay)}${table('Бот: Start по меткам', botStarts)}`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

// ───────────────────────── Бот (DEN-533) ─────────────────────────
// Ссылки ведут в бота с меткой: t.me/<username бота>?start=mld_<канал>_<место>. Код от username не зависит.
// Бот говорит от лица Натальи, собирает вопрос, размер группы и контакт и шлёт карточку лида в CHAT_ID,
// туда же, куда приходят заявки с формы. Наталья пишет клиенту сама, со своего аккаунта.
// О каждом Start бот сообщает в CHAT_ID: у Telegram нет списка пользователей бота.

const SITE_URL = 'https://vivante-life.eu/maldives/';
const PROGRAM_URL = `${SITE_URL}?utm_source=telegram&utm_medium=bot#rhythm`;
// Политика конфиденциальности (DEN-534). Пустая строка скрывает строку согласия в приветствии.
const PRIVACY_URL = 'https://vivante-life.eu/maldives/privacy/';
const TEST_LABEL = 'mld_test';

// Тарифы, как на странице. until — последний день тарифа включительно (по Москве).
const TIERS = [
  { name: 'Early Bird', until: '2027-01-17', period: 'до 17 января', price: '2 090 €', note: 'бронь места 500 €, возвратная' },
  { name: 'Standard', until: '2027-01-31', period: '18–31 января', price: '2 290 €', note: 'бронь места 500 €, невозвратная' },
  { name: 'Last Price', until: '2027-02-23', period: 'с 1 февраля, пока есть места', price: '2 490 €', note: 'оплата 100%' },
];

// Читаемые названия для меток mld_<канал>_<место>. Неизвестные части показываются как есть.
const CHANNELS = {
  site: 'Сайт', ig: 'Instagram', instagram: 'Instagram', meta: 'Реклама Meta', fb: 'Facebook', tg: 'Telegram',
  telegram: 'Telegram', ads: 'Реклама', partner: 'Партнёр', event: 'Мероприятие', qr: 'QR-код (печать)',
  email: 'Email-рассылка', google: 'Google', yt: 'YouTube', test: 'Тест',
};
const PLACES = {
  hero: 'первый экран', nav: 'меню', tier_eb: 'тариф Early Bird', tier_std: 'тариф Standard', tier_last: 'тариф Last Price',
  contact: 'блок «Контакты»', footer: 'подвал', bio: 'ссылка в профиле', stories: 'сторис', channel: 'канал',
  post: 'пост', reels: 'reels',
};
// Своё предложение под метку, как у Bizon. Пример: mld_event_20270115: 'Участникам вечера — скидка 200 €'.
const OFFERS = {};

const GROUP_SIZES = { g1: 'один / одна', g2: 'вдвоём', g34: '3–4 человека', g5: '5 и больше' };

function sourceName(label) {
  if (!label) return 'Прямой вход, без метки';
  if (label === TEST_LABEL) return 'Тест';
  if (!label.startsWith('mld_')) return `Другая метка: ${label}`;
  const rest = label.slice(4);
  const i = rest.indexOf('_');
  const ch = i < 0 ? rest : rest.slice(0, i);
  const place = i < 0 ? '' : rest.slice(i + 1);
  return (CHANNELS[ch] || ch) + (place ? ` · ${PLACES[place] || place}` : '');
}

function currentTier(now = new Date()) {
  const day = new Date(now.getTime() + 3 * 36e5).toISOString().slice(0, 10); // дата по Москве
  return TIERS.find((t) => day <= t.until) || null;
}

const h = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function tgApi(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => ({ ok: false }));
}
const send = (env, chat_id, text, extra = {}) =>
  tgApi(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

let botTablesReady = false;
async function ensureBotTables(env) {
  if (botTablesReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_users (user_id INTEGER PRIMARY KEY, first_name TEXT, last_name TEXT,
      username TEXT, label TEXT, first_label TEXT, first_seen TEXT, last_seen TEXT, step TEXT, question TEXT,
      group_size TEXT, phone TEXT, lead_at TEXT)`),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS bot_starts (ts TEXT, user_id INTEGER, label TEXT)'),
  ]);
  botTablesReady = true;
}

// Один раз после деплоя: GET /bot/setup?key=STATS_KEY подключает вебхук к этому воркеру.
async function botSetup(request, env) {
  const url = new URL(request.url);
  if (!env.STATS_KEY || url.searchParams.get('key') !== env.STATS_KEY) return new Response('Not found', { status: 404 });
  if (!env.BOT_SECRET) return new Response('Secret BOT_SECRET is not set', { status: 500 });
  if (!env.DB) return new Response('D1 binding DB is not configured', { status: 500 });
  await ensureBotTables(env);
  const webhook = await tgApi(env, 'setWebhook', {
    url: `${url.origin}/bot`,
    secret_token: env.BOT_SECRET,
    allowed_updates: ['message', 'callback_query'],
  });
  await tgApi(env, 'setMyCommands', { commands: [{ command: 'start', description: 'О поездке Vivante Maldives' }] });
  const me = await tgApi(env, 'getMe', {});
  const info = await tgApi(env, 'getWebhookInfo', {});
  const body = { webhook, bot: me.result && `@${me.result.username}`, test_link: me.result && `https://t.me/${me.result.username}?start=${TEST_LABEL}`, webhook_info: info.result };
  return new Response(JSON.stringify(body, null, 2), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
}

async function botWebhook(request, env) {
  const ok = new Response('ok');
  if (request.method !== 'POST' || !env.BOT_SECRET ||
      request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.BOT_SECRET) return new Response('Not found', { status: 404 });
  let update;
  try { update = await request.json(); } catch { return ok; }
  try {
    if (!env.DB) throw new Error('D1 binding DB is not configured');
    await ensureBotTables(env);
    if (update.callback_query) await onCallback(env, update.callback_query);
    else if (update.message) await onMessage(env, update.message);
  } catch (e) {
    console.log('bot error', e && e.stack || e); // Telegram не повторяет запрос, если ответить 200
  }
  return ok;
}

async function getUser(env, id) {
  return env.DB.prepare('SELECT * FROM bot_users WHERE user_id = ?').bind(id).first();
}
async function saveUser(env, id, fields) {
  const keys = Object.keys(fields);
  await env.DB.prepare(`UPDATE bot_users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ?`)
    .bind(...keys.map((k) => fields[k]), id).run();
}

async function onMessage(env, msg) {
  if (!msg.chat || msg.chat.type !== 'private' || !msg.from || msg.from.is_bot) return; // чат заявок и группы не трогаем
  const from = msg.from;
  const text = (msg.text || '').trim();

  if (text.startsWith('/start')) return onStart(env, msg.chat.id, from, text.split(/\s+/)[1] || '');

  let u = await getUser(env, from.id);
  if (!u) { await onStart(env, msg.chat.id, from, ''); u = await getUser(env, from.id); }
  await saveUser(env, from.id, { first_name: from.first_name || '', last_name: from.last_name || '', username: from.username || '', last_seen: new Date().toISOString() });
  u = { ...u, username: from.username || '' };

  if (msg.contact) {
    const phone = String(msg.contact.phone_number || '').slice(0, 32);
    await saveUser(env, from.id, { phone });
    return afterContact(env, msg.chat.id, { ...u, phone });
  }
  if (!text) return send(env, msg.chat.id, 'Напишите, пожалуйста, ваш вопрос текстом — я отвечу вам лично.');
  if (text.startsWith('/')) return sendWelcome(env, msg.chat.id, from, u.label);

  if (u.step === 'contact' && /^\+?[\d\s()-]{7,20}$/.test(text)) {
    const phone = text.slice(0, 32);
    await saveUser(env, from.id, { phone });
    return afterContact(env, msg.chat.id, { ...u, phone });
  }

  // Любой другой текст — вопрос Наталье.
  const question = text.slice(0, 1500);
  await saveUser(env, from.id, { question });
  return nextStep(env, msg.chat.id, { ...u, question });
}

async function onStart(env, chatId, from, payload) {
  const label = /^[A-Za-z0-9_-]{1,64}$/.test(payload) ? payload : '';
  const now = new Date().toISOString();
  const prev = await getUser(env, from.id);
  if (prev) {
    await saveUser(env, from.id, { first_name: from.first_name || '', last_name: from.last_name || '', username: from.username || '',
      label: label || prev.label || '', last_seen: now, step: '' });
  } else {
    await env.DB.prepare(`INSERT INTO bot_users (user_id, first_name, last_name, username, label, first_label, first_seen, last_seen, step)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')`)
      .bind(from.id, from.first_name || '', from.last_name || '', from.username || '', label, label, now, now).run();
  }
  await env.DB.prepare('INSERT INTO bot_starts (ts, user_id, label) VALUES (?, ?, ?)').bind(now, from.id, label).run();

  const effLabel = label || (prev && prev.label) || '';
  const notice = [
    `${effLabel === TEST_LABEL ? '[ТЕСТ] ' : ''}👋 <b>${prev ? 'Повторный вход в бота' : 'Новый вход в бота'}</b>`,
    whoLines(from, prev && prev.phone),
    `<b>Источник:</b> ${h(sourceName(label))}${label ? ` (${h(label)})` : ''}`,
  ].join('\n');
  await send(env, env.CHAT_ID, notice);
  await sendWelcome(env, chatId, from, effLabel);
}

function whoLines(from, phone) {
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || 'без имени';
  return [
    `<b>Имя:</b> <a href="tg://user?id=${Number(from.id)}">${h(name)}</a>`,
    `<b>Telegram:</b> ${from.username ? '@' + h(from.username) : 'нет username'}`,
    phone ? `<b>Телефон:</b> ${h(phone)}` : '',
  ].filter(Boolean).join('\n');
}

async function sendWelcome(env, chatId, from, label) {
  const tier = currentTier();
  const offer = OFFERS[label];
  const lines = [
    `Здравствуйте${from.first_name ? ', ' + h(from.first_name) : ''}! Я Наталья, основатель Vivante 🌿`,
    '',
    '<b>Vivante Maldives</b> — трансформационное путешествие для предпринимателей и руководителей.',
    '',
    '📅 24 февраля – 3 марта 2027, 8 дней, остров Диффуши',
    tier ? `💰 Сейчас тариф <b>${tier.name}</b> (${tier.period}): <b>${tier.price}</b>, ${tier.note}` : '',
    offer ? `🎁 ${h(offer)}` : '',
    '',
    '<b>Что входит:</b> трансфер Мале — Диффуши — Мале, проживание в 2-местном номере, трёхразовое питание, 5 экскурсий, фото- и видеосъёмка.',
    '',
    'Запишитесь или задайте вопрос — я отвечу вам лично.',
    PRIVACY_URL ? `\n<i>Продолжая общение в боте, вы соглашаетесь с обработкой ваших данных согласно <a href="${PRIVACY_URL}">политике конфиденциальности</a>.</i>` : '',
  ];
  const text = lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').trim();
  return send(env, chatId, text, {
    reply_markup: { inline_keyboard: [
      [{ text: '📖 Программа', url: PROGRAM_URL }],
      [{ text: '✍️ Записаться', callback_data: 'signup' }, { text: '💬 Задать вопрос', callback_data: 'ask' }],
    ] },
  });
}

async function onCallback(env, cb) {
  await tgApi(env, 'answerCallbackQuery', { callback_query_id: cb.id });
  const chatId = cb.message && cb.message.chat.id;
  if (!chatId || cb.message.chat.type !== 'private') return;
  let u = await getUser(env, cb.from.id);
  if (!u) { await onStart(env, chatId, cb.from, ''); u = await getUser(env, cb.from.id); }
  u = { ...u, username: cb.from.username || '' };
  await saveUser(env, cb.from.id, { username: u.username, last_seen: new Date().toISOString() });

  if (cb.data === 'signup') {
    const question = 'Хочет записаться';
    await saveUser(env, cb.from.id, { question });
    return nextStep(env, chatId, { ...u, question });
  }
  if (cb.data === 'ask') {
    await saveUser(env, cb.from.id, { step: 'question' });
    return send(env, chatId, 'Напишите ваш вопрос одним сообщением — я отвечу вам лично.');
  }
  if (GROUP_SIZES[cb.data]) {
    const group_size = GROUP_SIZES[cb.data];
    await saveUser(env, cb.from.id, { group_size });
    return nextStep(env, chatId, { ...u, group_size });
  }
}

// Вопрос есть → узнаём размер группы → нужен контакт → отправляем карточку лида.
async function nextStep(env, chatId, u) {
  if (!u.group_size) {
    await saveUser(env, u.user_id, { step: 'group' });
    return send(env, chatId, 'Сколько вас будет в поездке?', {
      reply_markup: { inline_keyboard: [
        [{ text: 'Я один / одна', callback_data: 'g1' }, { text: 'Вдвоём', callback_data: 'g2' }],
        [{ text: '3–4 человека', callback_data: 'g34' }, { text: '5 и больше', callback_data: 'g5' }],
      ] },
    });
  }
  if (!u.username && !u.phone) {
    await saveUser(env, u.user_id, { step: 'contact' });
    return send(env, chatId,
      'Чтобы я могла вам написать, поделитесь, пожалуйста, номером телефона — нажмите кнопку ниже.', {
        reply_markup: { keyboard: [[{ text: '📱 Поделиться контактом', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true },
      });
  }
  return sendLead(env, chatId, u);
}

async function afterContact(env, chatId, u) {
  if (!u.question) {
    await saveUser(env, u.user_id, { step: '' });
    return send(env, chatId, 'Спасибо! Напишите ваш вопрос или нажмите «Записаться» в сообщении выше.', { reply_markup: { remove_keyboard: true } });
  }
  return nextStep(env, chatId, u);
}

async function sendLead(env, chatId, u) {
  const from = { id: u.user_id, first_name: u.first_name, last_name: u.last_name, username: u.username };
  const card = [
    `${u.label === TEST_LABEL ? '[ТЕСТ] ' : ''}🔥 <b>${u.lead_at ? 'Новое сообщение из бота' : 'Новая заявка из бота'} — Vivante Maldives</b>`,
    '',
    whoLines(from, u.phone),
    `<b>Сколько человек:</b> ${h(u.group_size || '—')}`,
    `<b>Вопрос:</b> ${h(u.question || '—')}`,
    '',
    `<b>Источник:</b> ${h(sourceName(u.label))}${u.label ? ` (${h(u.label)})` : ''}`,
    u.first_label && u.first_label !== u.label ? `<b>Первый вход:</b> ${h(sourceName(u.first_label))} (${h(u.first_label)})` : '',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  await send(env, env.CHAT_ID, card);
  await saveUser(env, u.user_id, { step: '', question: '', lead_at: new Date().toISOString() });
  const contact = u.username ? 'в Telegram' : 'по номеру, который вы оставили';
  const thanks = u.lead_at
    ? 'Спасибо, я всё получила и отвечу вам лично.'
    : `Спасибо! Я получила ваше сообщение и в ближайшее время напишу вам лично ${contact}.\n\nЕсли захотите что-то добавить, просто напишите сюда.`;
  return send(env, chatId, thanks, { reply_markup: { remove_keyboard: true } });
}
