// Сборка данных для статического сайта (GitHub Pages).
// Запускается в GitHub Actions по расписанию: node build.js
// Создаёт public/data/news.json и public/data/show.json
const fs = require('fs');
const path = require('path');
const { loadNews, loadShow, loadArticle } = require('./server.js');

const OUT = path.join(__dirname, 'public', 'data');

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (i < items.length) { const it = items[i++]; await fn(it).catch(() => {}); }
  }));
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const data = await loadNews();
  if (!data.news.length) { console.error('Не удалось получить ни одной новости'); process.exit(1); }
  console.log('Новостей:', data.news.length, '| не ответили:', data.failed.join(', ') || 'все ответили');

  // Краткий текст новости подгружаем заранее (на статичном сайте сервера уже нет)
  const top = data.news.slice(0, 40);
  const articles = {};
  await Promise.race([
    pool(top, 8, async (n) => {
      const a = await loadArticle(n.link);
      if (a.text && !n.summary) n.summary = a.text;
      if (a.blocks && a.blocks.length) articles[n.id] = a.blocks;
    }),
    new Promise((r) => setTimeout(r, 4 * 60 * 1000)),
  ]);
  // На сайт попадают только те новости, у которых удалось получить текст
  data.news = data.news.filter((n) => articles[n.id]);
  console.log('Полный текст:', Object.keys(articles).length, 'из', top.length);
  if (!data.news.length) { console.error('Не удалось получить тексты статей'); process.exit(1); }
  fs.writeFileSync(path.join(OUT, 'news.json'), JSON.stringify(data));
  fs.writeFileSync(path.join(OUT, 'articles.json'), JSON.stringify(articles));

  try {
    const show = await loadShow();
    fs.writeFileSync(path.join(OUT, 'show.json'), JSON.stringify(show));
    console.log('Выпусков передачи:', show.episodes.filter((e) => e.available).length);
  } catch (e) {
    console.error('Выпуски передачи не загрузились:', e.message);
    fs.writeFileSync(path.join(OUT, 'show.json'), JSON.stringify({ episodes: [] }));
  }
  process.exit(0);
})();
