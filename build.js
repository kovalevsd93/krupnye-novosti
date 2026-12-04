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
  await Promise.race([
    pool(top, 8, async (n) => {
      if (n.summary) return;
      const a = await loadArticle(n.link);
      if (a.text) n.summary = a.text;
    }),
    new Promise((r) => setTimeout(r, 4 * 60 * 1000)),
  ]);
  console.log('С текстом:', top.filter((n) => n.summary).length, 'из', top.length);
  fs.writeFileSync(path.join(OUT, 'news.json'), JSON.stringify(data));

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
