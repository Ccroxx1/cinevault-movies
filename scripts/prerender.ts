import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FALLBACK_FEATURED_MOVIES } from '../src/data/fallbackMovies.js';
import { CURATED_SERIES } from '../src/data/fallbackSeries.js';
import {
  buildHomepageHtml,
  buildSeriesHubHtml,
  getMovieSlug
} from '../src/utils/htmlBuilder.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIRRORS = [
  'https://yts.am/api/v2/list_movies.json',
  'https://yts.bz/api/v2/list_movies.json',
  'https://yts.lt/api/v2/list_movies.json',
  'https://yts.gg/api/v2/list_movies.json'
];

const FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; CineVaultPrerender/1.0; +https://www.moviesandseries.xyz)',
  'Accept': 'application/json, text/plain, */*'
};

async function fetchQuickMovies(params: Record<string, string>): Promise<any[]> {
  const qs = new URLSearchParams(params).toString();
  try {
    const data = await Promise.any(
      MIRRORS.map(async (mirror) => {
        const res = await fetch(`${mirror}?${qs}`, {
          headers: FETCH_HEADERS,
          signal: AbortSignal.timeout(4500),
          redirect: 'follow'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json: any = await res.json();
        const movies = json?.data?.movies;
        if (!Array.isArray(movies) || movies.length === 0) {
          throw new Error('Empty catalog slice');
        }
        return movies;
      })
    );
    return data;
  } catch {
    return [];
  }
}

async function fetchQuickSeries(): Promise<any[]> {
  try {
    const res = await fetch('https://api.tvmaze.com/shows?page=0', {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(4500)
    });
    if (!res.ok) return [];
    const raw: any[] = await res.json();
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((s) => s?.name && s?.externals?.imdb && /^tt\d{5,9}$/i.test(s.externals.imdb))
      .sort((a, b) => (b.weight || 0) - (a.weight || 0))
      .slice(0, 24)
      .map((s) => ({
        id: s.id,
        name: s.name,
        imdb_code: s.externals.imdb,
        imdb_id: s.externals.imdb.replace(/^tt/i, ''),
        year: s.premiered ? s.premiered.slice(0, 4) : '',
        rating: s.rating?.average || undefined,
        image: s.image?.medium || s.image?.original,
        genres: s.genres || []
      }));
  } catch {
    return [];
  }
}

async function main() {
  console.log('Starting CineVault Safe Homepage & Series Hub Prerendering...');
  const distDir = path.resolve(__dirname, '../dist');
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    console.error('dist/index.html not found! Run vite build first.');
    process.exit(1);
  }

  const baseHtmlTemplate = fs.readFileSync(indexHtmlPath, 'utf-8');

  const [downloadedMovies, latestMovies, liveSeries] = await Promise.all([
    fetchQuickMovies({ sort_by: 'download_count', limit: '24' }),
    fetchQuickMovies({ sort_by: 'date_added', limit: '24' }),
    fetchQuickSeries()
  ]);

  const movieMap = new Map<string, any>();
  for (const m of [...downloadedMovies, ...latestMovies, ...FALLBACK_FEATURED_MOVIES]) {
    if (!m || !m.title) continue;
    const slug = getMovieSlug(m);
    if (slug && !movieMap.has(slug)) {
      movieMap.set(slug, m);
    }
  }

  const seriesMap = new Map<string, any>();
  for (const s of [...CURATED_SERIES, ...liveSeries]) {
    if (!s || !s.name || !s.imdb_code) continue;
    const key = s.imdb_code.toLowerCase();
    if (!seriesMap.has(key)) seriesMap.set(key, s);
  }

  const moviesArray = Array.from(movieMap.values());
  const seriesArray = Array.from(seriesMap.values());

  // 1. Prerender homepage dist/index.html cleanly (preserving Vite bundle scripts and markers)
  const homeHtml = buildHomepageHtml(baseHtmlTemplate, moviesArray, seriesArray, Math.max(moviesArray.length, 2500));
  fs.writeFileSync(indexHtmlPath, homeHtml, 'utf-8');

  // 2. Prerender /series hub at dist/series/index.html (without overwriting full public/sitemap.xml)
  const seriesDir = path.join(distDir, 'series');
  if (!fs.existsSync(seriesDir)) fs.mkdirSync(seriesDir, { recursive: true });
  const seriesHubHtml = buildSeriesHubHtml(baseHtmlTemplate, seriesArray);
  fs.writeFileSync(path.join(seriesDir, 'index.html'), seriesHubHtml, 'utf-8');

  // Preserve full sitemap from public/sitemap.xml if Vite copied it
  const publicSitemap = path.resolve(__dirname, '../public/sitemap.xml');
  const distSitemap = path.join(distDir, 'sitemap.xml');
  if (fs.existsSync(publicSitemap)) {
    fs.copyFileSync(publicSitemap, distSitemap);
  }

  console.log(`Prerendering complete: dist/index.html (${moviesArray.length} movies, ${seriesArray.length} series) & dist/series/index.html`);
}

main().catch((err) => {
  console.warn('Prerender completed with fallback notice:', err?.message || err);
});
