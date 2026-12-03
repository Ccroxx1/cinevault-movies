import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FALLBACK_FEATURED_MOVIES } from '../src/data/fallbackMovies.js';
import { CURATED_SERIES } from '../src/data/fallbackSeries.js';
import { getMovieSlug, getSeriesSlug, SITE_BASE_URL } from '../src/utils/htmlBuilder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIRRORS = [
  'https://yts.am/api/v2/list_movies.json',
  'https://yts.bz/api/v2/list_movies.json',
  'https://yts.lt/api/v2/list_movies.json',
  'https://yts.ag/api/v2/list_movies.json',
  'https://yts.gg/api/v2/list_movies.json'
];

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9'
};

async function fetchMoviePage(params: Record<string, string>): Promise<any[]> {
  const qs = new URLSearchParams(params).toString();
  try {
    const movies = await Promise.any(
      MIRRORS.map(async (mirror) => {
        const res = await fetch(`${mirror}?${qs}`, {
          headers: FETCH_HEADERS,
          signal: AbortSignal.timeout(5000),
          redirect: 'follow'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!text || (!text.trim().startsWith('{') && !text.trim().startsWith('['))) {
          throw new Error('Invalid JSON');
        }
        const json = JSON.parse(text);
        const list = json?.data?.movies || json?.movies;
        if (!Array.isArray(list) || list.length === 0) throw new Error('Empty');
        return list;
      })
    );
    return movies;
  } catch {
    return [];
  }
}

async function fetchInBatches<T>(tasks: (() => Promise<T>)[], concurrency = 8): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const batchRes = await Promise.all(batch.map((fn) => fn()));
    results.push(...batchRes);
  }
  return results;
}

async function fetchTvMazePages(maxPages = 3): Promise<Array<{ slug: string; date?: string }>> {
  const results: Array<{ slug: string; date?: string }> = [];
  for (let page = 0; page < maxPages; page++) {
    try {
      const res = await fetch(`https://api.tvmaze.com/shows?page=${page}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) break;
      const shows: any[] = await res.json();
      if (!Array.isArray(shows) || shows.length === 0) break;

      for (const s of shows) {
        const imdb = s?.externals?.imdb;
        if (!s?.name || !imdb || !/^tt\d{5,9}$/i.test(imdb)) continue;
        // Include popular/well-known TV series cleanly (skip obscure zero-weight entries)
        if (typeof s.weight === 'number' && s.weight < 30 && !s.rating?.average) continue;
        const slug = getSeriesSlug(s.name, imdb);
        const updatedDate = typeof s.updated === 'number' && s.updated > 0
          ? new Date(s.updated * 1000).toISOString().split('T')[0]
          : undefined;
        results.push({ slug, date: updatedDate });
      }
    } catch {
      // continue to next page or keep curated
    }
  }
  return results;
}

function readExistingSitemapMovies(sitemapPath: string): Array<{ slug: string; date: string }> {
  if (!fs.existsSync(sitemapPath)) return [];
  const xml = fs.readFileSync(sitemapPath, 'utf-8');
  const urlBlocks = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
  const preserved: Array<{ slug: string; date: string }> = [];
  for (const block of urlBlocks) {
    const locMatch = block.match(/<loc>https:\/\/www\.moviesandseries\.xyz\/movies\/([^<]+)<\/loc>/);
    if (!locMatch) continue;
    const lastmodMatch = block.match(/<lastmod>([^<]+)<\/lastmod>/);
    preserved.push({
      slug: locMatch[1].trim(),
      date: lastmodMatch ? lastmodMatch[1].trim() : ''
    });
  }
  return preserved;
}

async function main() {
  console.log('Generating unified movie + TV series sitemap...');
  const targetPath = path.resolve(__dirname, '../public/sitemap.xml');

  const movieMap = new Map<string, { slug: string; date: string }>();
  const seenIds = new Set<number>();

  // Preserve verified existing movie slugs in case an upstream mirror skips a page
  for (const existing of readExistingSitemapMovies(targetPath)) {
    if (existing.slug && !movieMap.has(existing.slug)) {
      movieMap.set(existing.slug, existing);
    }
  }

  const processMovies = (movies: any[]) => {
    for (const m of movies) {
      if (!m || !m.title) continue;
      const id = Number(m.id);
      if (id && seenIds.has(id)) continue;
      if (id) seenIds.add(id);

      const slug = getMovieSlug(m);
      if (slug) {
        const date = m.date_uploaded ? String(m.date_uploaded).split(' ')[0] : '';
        const prev = movieMap.get(slug);
        movieMap.set(slug, { slug, date: date || prev?.date || '' });
      }
    }
  };

  processMovies(FALLBACK_FEATURED_MOVIES);

  const tasks: (() => Promise<any[]>)[] = [];
  for (let page = 1; page <= 12; page++) {
    tasks.push(() => fetchMoviePage({ sort_by: 'date_added', limit: '50', page: String(page) }));
  }
  for (let page = 1; page <= 10; page++) {
    tasks.push(() => fetchMoviePage({ sort_by: 'download_count', limit: '50', page: String(page) }));
  }
  for (let page = 1; page <= 8; page++) {
    tasks.push(() => fetchMoviePage({ sort_by: 'rating', minimum_rating: '6.5', limit: '50', page: String(page) }));
  }
  for (let page = 1; page <= 8; page++) {
    tasks.push(() => fetchMoviePage({ sort_by: 'like_count', limit: '50', page: String(page) }));
  }
  const genres = ['Action', 'Sci-Fi', 'Drama', 'Comedy', 'Thriller', 'Adventure', 'Animation', 'Horror', 'Romance', 'Crime', 'Mystery', 'Fantasy'];
  for (const genre of genres) {
    for (let page = 1; page <= 3; page++) {
      tasks.push(() => fetchMoviePage({ genre, limit: '50', page: String(page), sort_by: 'download_count' }));
    }
  }

  const [allMovieResults, tvMazeEntries] = await Promise.all([
    fetchInBatches(tasks, 8),
    fetchTvMazePages(3)
  ]);

  for (const res of allMovieResults) {
    if (res && res.length > 0) processMovies(res);
  }

  const seriesMap = new Map<string, { slug: string; date: string }>();
  for (const s of CURATED_SERIES) {
    const slug = getSeriesSlug(s.name, s.imdb_code);
    seriesMap.set(slug, { slug, date: s.premiered || '' });
  }
  for (const entry of tvMazeEntries) {
    if (entry.slug && !seriesMap.has(entry.slug)) {
      seriesMap.set(entry.slug, { slug: entry.slug, date: entry.date || '' });
    }
  }

  const xmlLines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <url>',
    `    <loc>${SITE_BASE_URL}/</loc>`,
    '    <changefreq>daily</changefreq>',
    '    <priority>1.0</priority>',
    '  </url>',
    '  <url>',
    `    <loc>${SITE_BASE_URL}/series</loc>`,
    '    <changefreq>daily</changefreq>',
    '    <priority>0.9</priority>',
    '  </url>',
    '  <url>',
    `    <loc>${SITE_BASE_URL}/privacy-policy</loc>`,
    '    <changefreq>monthly</changefreq>',
    '    <priority>0.5</priority>',
    '  </url>'
  ];

  const sortedSeries = Array.from(seriesMap.values()).sort((a, b) => a.slug.localeCompare(b.slug));
  for (const { slug, date } of sortedSeries) {
    xmlLines.push('  <url>');
    xmlLines.push(`    <loc>${SITE_BASE_URL}/series/${slug}</loc>`);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      xmlLines.push(`    <lastmod>${date}</lastmod>`);
    }
    xmlLines.push('    <changefreq>weekly</changefreq>');
    xmlLines.push('    <priority>0.8</priority>');
    xmlLines.push('  </url>');
  }

  const sortedMovies = Array.from(movieMap.values()).sort((a, b) => a.slug.localeCompare(b.slug));
  for (const { slug, date } of sortedMovies) {
    xmlLines.push('  <url>');
    xmlLines.push(`    <loc>${SITE_BASE_URL}/movies/${slug}</loc>`);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      xmlLines.push(`    <lastmod>${date}</lastmod>`);
    }
    xmlLines.push('    <changefreq>weekly</changefreq>');
    xmlLines.push('    <priority>0.8</priority>');
    xmlLines.push('  </url>');
  }

  xmlLines.push('</urlset>');
  xmlLines.push('');

  const xmlContent = xmlLines.join('\n');
  fs.writeFileSync(targetPath, xmlContent, 'utf-8');

  const distSitemap = path.resolve(__dirname, '../dist/sitemap.xml');
  if (fs.existsSync(path.dirname(distSitemap))) {
    fs.writeFileSync(distSitemap, xmlContent, 'utf-8');
  }

  console.log(
    `Generated sitemap at ${targetPath}: ${sortedMovies.length} movies + ${sortedSeries.length} TV series + 3 core pages (${sortedMovies.length + sortedSeries.length + 3} total URLs).`
  );
}

main().catch((err) => {
  console.error('Error generating sitemap:', err);
  process.exit(1);
});
