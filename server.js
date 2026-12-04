// Сервер «Новости для дедушки». Без внешних зависимостей, нужен только Node 18+.
// Запуск: node server.js   →   http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const CACHE_MS = 3 * 60 * 1000;

// Источники новостей.
const FEEDS = [
  { id: 'ria', name: 'РИА Новости', url: 'https://ria.ru/export/rss2/archive/index.xml' },
  // ТАСС закрыл страницы статей защитой от ботов, поэтому вместо него — Интерфакс
  { id: 'interfax', name: 'Интерфакс', url: 'https://www.interfax.ru/rss.asp' },
  { id: 'lenta', name: 'Lenta.ru', url: 'https://lenta.ru/rss/news' },
];
const ALLOWED_HOSTS = ['vesti.ru', 'ria.ru', 'tass.ru', 'lenta.ru', 'interfax.ru'];
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };
function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}
const clean = (s) => decode(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

async function fetchText(url, ms = 8000, ua = UA) {
  const res = await fetch(url, { headers: { 'User-Agent': ua, Accept: '*/*' }, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = new Uint8Array(await res.arrayBuffer());
  const head = new TextDecoder('latin1').decode(buf.slice(0, 300));
  const m = /charset=([\w-]+)/i.exec(res.headers.get('content-type') || '') || /encoding=["']([\w-]+)/i.exec(head);
  let enc = (m && m[1].toLowerCase()) || 'utf-8';
  if (enc === 'windows-1251' || enc === 'cp1251') enc = 'windows-1251';
  try { return new TextDecoder(enc).decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}

function tag(block, name) {
  const m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(block);
  return m ? m[1] : '';
}

function parseFeed(xml, src) {
  const items = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const b = m[0];
    const title = clean(tag(b, 'title'));
    const link = clean(tag(b, 'link')) || clean(tag(b, 'guid'));
    if (!title || !/^https?:\/\//.test(link)) continue;
    const t = Date.parse(clean(tag(b, 'pubDate'))) || 0;
    const img = /<enclosure[^>]*url=["']([^"']+)["']/i.exec(b) || /<media:content[^>]*url=["']([^"']+)["']/i.exec(b);
    let desc = clean(tag(b, 'description'));
    if (desc === title) desc = '';
    items.push({
      id: Buffer.from(link).toString('base64url'),
      title,
      link,
      time: t,
      image: img ? decode(img[1]) : '',
      category: clean(tag(b, 'category')) || '',
      summary: desc.slice(0, 400),
      source: src.name,
    });
  }
  return items;
}

let cache = { at: 0, data: null };

async function loadNews() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const results = await Promise.allSettled(
    FEEDS.map(async (f) => parseFeed(await fetchText(f.url), f).slice(0, 40))
  );
  const ok = [];
  const failed = [];
  results.forEach((r, i) => (r.status === 'fulfilled' && r.value.length ? ok.push(r.value) : failed.push(FEEDS[i].name)));

  // Перемешиваем источники по очереди, чтобы в начале ленты были все СМИ,
  // а внутри каждого — самое свежее.
  const merged = [];
  const maxLen = Math.max(0, ...ok.map((a) => a.length));
  for (let i = 0; i < maxLen; i++) for (const a of ok) if (a[i]) merged.push(a[i]);
  const seen = new Set();
  const news = merged.filter((n) => !seen.has(n.title) && seen.add(n.title));

  if (!news.length && cache.data) return cache.data; // сеть пропала — показываем старое
  cache = { at: Date.now(), data: { updated: Date.now(), failed, news } };
  return cache.data;
}

async function loadArticle(url) {
  const u = new URL(url);
  if (!ALLOWED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) throw new Error('forbidden');
  if (articleCache.has(url)) return articleCache.get(url);
  const html = await fetchText(url, 25000, 'Mozilla/5.0');
  const meta = (prop) => {
    const m = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', 'i').exec(html)
      || new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i').exec(html);
    return m ? clean(m[1]) : '';
  };
  const out = { text: meta('og:description') || meta('description'), blocks: extractBlocks(html, u.hostname) };
  if (out.text || out.blocks.length) articleCache.set(url, out);
  return out;
}

// Достаём из страницы статьи абзацы и картинки в порядке чтения.
// {p: 'текст абзаца'} или {i: 'адрес картинки'}
const JUNK = /^(читайте также|подписывайтесь|смотрите также|подробнее|фото:|реклама|©)/i;
function extractBlocks(html, host) {
  const blocks = [];
  const add = (t) => { t = clean(t); if (t.length > 1 && !JUNK.test(t)) blocks.push({ p: t }); };
  const img = (u, base) => {
    if (!u) return;
    try { u = new URL(decode(u), base).href; } catch { return; }
    if (/^https?:/.test(u) && !/(logo|icon|avatar|pixel|counter|1x1)/i.test(u)) blocks.push({ i: u });
  };
  const walk = (seg, re, base) => { for (const m of seg.matchAll(re)) m[1] != null ? add(m[1]) : img(m[2], base); };

  if (host.endsWith('ria.ru')) {
    for (const m of html.matchAll(/<div class="article__text">([\s\S]*?)<\/div>/g)) add(m[1]);
  } else if (host.endsWith('lenta.ru')) {
    const i = html.indexOf('topic-body__content js-topic-body-content');
    if (i >= 0) {
      const end = html.indexOf('topic-body__origins', i);
      walk(html.slice(i, end > 0 ? end : i + 80000), /<p class="topic-body__content-text">([\s\S]*?)<\/p>|<img[^>]+src="(https:\/\/icdn\.lenta\.ru\/images\/[^"]+)"/g, 'https://lenta.ru');
    }
  } else {
    const i = html.indexOf('itemprop="articleBody"');
    if (i >= 0) {
      const end = html.indexOf('</article>', i);
      walk(html.slice(i, end > 0 ? end : i + 80000), /<p[^>]*>([\s\S]*?)<\/p>|<img[^>]+src="([^"]+)"/g, 'https://' + host);
    }
  }
  return blocks.slice(0, 80);
}
const articleCache = new Map();

// ---------- «Вечер с Владимиром Соловьёвым»: выпуски Пн–Чт ----------
const SHOW_BRAND = 'https://smotrim.ru/brand/21385';
let showCache = { at: 0, data: null };
const metaOf = (html, prop) => {
  const m = new RegExp('<meta[^>]+property=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', 'i').exec(html);
  return m ? clean(m[1]) : '';
};
const pad = (n) => String(n).padStart(2, '0');

async function loadShow() {
  if (showCache.data && Date.now() - showCache.at < 30 * 60 * 1000) return showCache.data;
  // «сегодня» по Москве; неделя считается от вчерашнего дня, чтобы в понедельник показывалась прошедшая неделя
  const [y, m, d] = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Moscow' }).split('-').map(Number);
  const anchor = new Date(Date.UTC(y, m - 1, d - 1));
  const monday = new Date(anchor.getTime() - ((anchor.getUTCDay() + 6) % 7) * 86400000);
  const pageUrl = SHOW_BRAND + '/year-' + monday.getUTCFullYear();
  const page = await fetchText(pageUrl, 20000, 'Mozilla/5.0').catch(() => fetchText(pageUrl, 20000, 'Mozilla/5.0'));
  const ids = {};
  for (const x of page.matchAll(/href="\/video\/(\d+)"[^>]*>\s*Эфир (\d\d\.\d\d\.\d{4})/g)) ids[x[2]] = x[1];

  const episodes = await Promise.all([0, 1, 2, 3].map(async (i) => {
    const dt = new Date(monday.getTime() + i * 86400000);
    const key = pad(dt.getUTCDate()) + '.' + pad(dt.getUTCMonth() + 1) + '.' + dt.getUTCFullYear();
    let label = dt.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    label = label.charAt(0).toUpperCase() + label.slice(1);
    const ep = { date: key, label, available: false };
    if (ids[key]) {
      ep.link = 'https://smotrim.ru/video/' + ids[key];
      try {
        const html = await fetchText(ep.link, 15000, 'Mozilla/5.0');
        ep.summary = metaOf(html, 'og:description');
        ep.image = metaOf(html, 'og:image');
        ep.available = true;
      } catch { ep.available = true; ep.summary = ''; }
    }
    return ep;
  }));
  const data = { episodes };
  if (episodes.some((e) => e.available) && episodes.every((e) => !e.available || e.summary)) showCache = { at: Date.now(), data };
  return data;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };

const server = http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      // На сайте в интернете эти же файлы готовит build.js; локально отдаём «вживую»
      if (u.pathname === '/api/news' || u.pathname === '/data/news.json') return json(200, await loadNews());
      if (u.pathname === '/api/show' || u.pathname === '/data/show.json') return json(200, await loadShow());
      if (u.pathname === '/data/articles.json') return json(200, {}); // локально статьи грузятся по одной
      if (u.pathname === '/api/article') return json(200, await loadArticle(u.searchParams.get('url') || ''));
      let p = u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname);
      const file = path.join(__dirname, 'public', path.normalize(p));
      if (!file.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    } catch (e) {
      json(502, { error: String(e.message || e) });
    }
  });

function start() {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('Новости: http://localhost:' + PORT);
    // Прогреваем кэш заранее, чтобы первое нажатие не ждало медленные сайты
    const warm = () => { loadNews().catch(() => {}); loadShow().catch(() => {}); };
    warm();
    setInterval(warm, 25 * 60 * 1000);
  });
}

if (require.main === module) start();
module.exports = { loadNews, loadShow, loadArticle };
