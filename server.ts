import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  buildHomepageHtml,
  buildMovieHtml,
  buildNotFoundHtml,
  buildPrivacyHtml,
  buildSeriesHtml,
  buildSeriesHubHtml,
  buildTimeoutFallbackHtml,
  buildWatchlistHtml,
  getMovieSlug,
  getSeriesSlug,
  slugify,
  SITE_BASE_URL
} from './src/utils/htmlBuilder.js';
import { FALLBACK_FEATURED_MOVIES } from './src/data/fallbackMovies.js';
import { CURATED_SERIES } from './src/data/fallbackSeries.js';
import { getIndexNowKeyFiles, submitSitemapToIndexNow, submitUrlsToIndexNow } from './src/utils/indexNow.js';

const currentFilename = typeof __filename !== 'undefined' ? __filename : '';
const currentDirname = typeof __dirname !== 'undefined' ? __dirname : (currentFilename ? path.dirname(currentFilename) : process.cwd());

export const app = express();
const PORT = 3000;

app.use(express.json());

const PRODUCTION_CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  ...(process.env.NODE_ENV === 'production' ? ["upgrade-insecure-requests"] : []),
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'self' 'unsafe-inline' https:",
  "font-src 'self' data: https:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https:",
  "frame-src 'self' https:",
  "worker-src 'self' blob:",
  "manifest-src 'self'"
].join('; ');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', PRODUCTION_CSP);
  next();
});

// Synchronous Path Detection for Vercel & Local Production
const possibleDistPaths = [
  path.resolve(process.cwd(), 'dist'),
  currentDirname,
  path.resolve(currentDirname, 'dist'),
  path.resolve(currentDirname, '..', 'dist'),
  path.join('/var/task', 'dist')
];

let detectedDistPath = '';
for (const p of possibleDistPaths) {
  try {
    if (fs.existsSync(p) && fs.statSync(p).isDirectory() && fs.existsSync(path.join(p, 'index.html'))) {
      detectedDistPath = p;
      break;
    }
  } catch (e) { /* ignore */ }
}

if (!detectedDistPath) {
  detectedDistPath = path.resolve(process.cwd(), 'dist');
}

const detectedIndexHtmlPath = path.resolve(detectedDistPath, 'index.html');

// API Proxy Configuration - ordered by stability and latency
const API_BASE_URLS = [
  'https://movies-api.accel.li/api/v2',
  'https://yts.am/api/v2',
  'https://yts.bz/api/v2',
  'https://yts.lt/api/v2',
  'https://yts.ag/api/v2',
  'https://yts.gg/api/v2'
];

function sanitizeMovieImages(obj: any): any {
  if (!obj) return obj;
  if (typeof obj === 'string') {
    return obj
      .replace(/https?:\/\/img\.yts\.mx\//gi, 'https://img.yts.gg/')
      .replace(/https?:\/\/yts\.mx\//gi, 'https://yts.gg/')
      .replace(/img\.yts\.mx/gi, 'img.yts.gg')
      .replace(/yts\.mx/gi, 'yts.gg');
  }
  if (Array.isArray(obj)) return obj.map(sanitizeMovieImages);
  if (typeof obj === 'object') {
    const cleaned: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) cleaned[k] = sanitizeMovieImages(v);
    return cleaned;
  }
  return obj;
}

class BoundedCache<V> extends Map<string, V> {
  private readonly maxEntries: number;
  constructor(maxEntries: number) {
    super();
    this.maxEntries = maxEntries;
  }
  override get(key: string): V | undefined {
    const val = super.get(key);
    if (val !== undefined) {
      super.delete(key);
      super.set(key, val);
    }
    return val;
  }
  override set(key: string, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldestKey = this.keys().next().value;
      if (oldestKey === undefined) break;
      super.delete(oldestKey);
    }
    return this;
  }
}

class BoundedBufferCache<V extends { buffer: Buffer }> extends Map<string, V> {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private totalBytes = 0;

  constructor(maxEntries: number, maxBytes: number) {
    super();
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  override get(key: string): V | undefined {
    const val = super.get(key);
    if (val !== undefined) {
      super.delete(key);
      super.set(key, val);
    }
    return val;
  }

  override delete(key: string): boolean {
    const existing = super.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.buffer.byteLength);
    }
    return super.delete(key);
  }

  override set(key: string, value: V): this {
    if (value.buffer.byteLength > this.maxBytes) return this;
    if (super.has(key)) this.delete(key);
    super.set(key, value);
    this.totalBytes += value.buffer.byteLength;
    while (this.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldestKey = this.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }
    return this;
  }
}

const cache = new BoundedCache<{ timestamp: number; data: any }>(500);
const LIST_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes for live movie lists
const DETAILS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes for static details

async function fetchFromApi(endpoint: string, queryParams: Record<string, any>): Promise<any> {
  const normalizedParams = Object.entries(queryParams).reduce<Record<string, string>>((acc, [key, value]) => {
    if (value !== undefined && value !== null) acc[key] = String(value);
    return acc;
  }, {});

  const queryString = new URLSearchParams(normalizedParams).toString();
  const cacheKey = `${endpoint}?${queryString}`;
  const cached = cache.get(cacheKey);

  const ttl = endpoint === 'list_movies.json' ? LIST_CACHE_TTL_MS : DETAILS_CACHE_TTL_MS;
  if (cached && Date.now() - cached.timestamp < ttl) {
    return cached.data;
  }

  // Keep serverless requests bounded. A slow upstream API must never prevent
  // Vercel from returning the CineVault application.
  const timeoutMs = 3500;
  const mirrors = API_BASE_URLS.slice(0, 4);

  const fetchOne = async (baseUrl: string) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(`${baseUrl}/${endpoint}?${queryString}`, {
        headers: {
          'User-Agent': 'CineVault/1.0',
          'Accept': 'application/json'
        },
        signal: controller.signal
      });

      if (!res.ok) {
        throw new Error(`Upstream API returned ${res.status}`);
      }

      const json = await res.json();
      if (!json || json.status === 'error') {
        throw new Error('Upstream API returned error payload');
      }

      // If list query returns movies, verify at least one has an id or title
      if (endpoint === 'list_movies.json') {
        const movies = json?.data?.movies;
        if (Array.isArray(movies) && movies.length > 0 && !movies[0]?.title && !movies[0]?.id) {
          throw new Error('Upstream API returned blank movie payload');
        }
      }

      return sanitizeMovieImages(json);
    } finally {
      clearTimeout(timeout);
    }
  };

  try {
    // Race a small number of mirrors instead of waiting for every mirror
    // sequentially. This keeps Vercel execution short and predictable.
    const data = await Promise.any(mirrors.map(fetchOne));
    cache.set(cacheKey, { timestamp: Date.now(), data });
    return data;
  } catch (error: any) {
    // A stale cached response is preferable to taking down the page.
    if (cached) return cached.data;
    throw new Error(error?.message || 'Movie API temporarily unavailable');
  }
}

// Common API Routes
app.get('/api/health', (req, res) => res.send('CineVault OK'));

// Protected IndexNow Batch Submission Endpoint (requires INDEXNOW_SUBMIT_SECRET or CRON_SECRET)
app.all('/api/indexnow', async (req, res) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const expectedSecret = (process.env.INDEXNOW_SUBMIT_SECRET || process.env.CRON_SECRET || '').trim();
  if (!expectedSecret) {
    return res.status(503).json({
      status: 'error',
      message: 'IndexNow submission endpoint is disabled until INDEXNOW_SUBMIT_SECRET is configured.'
    });
  }

  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const headerSecret = typeof req.headers['x-indexnow-secret'] === 'string' ? req.headers['x-indexnow-secret'].trim() : '';
  const providedSecret = bearerToken || headerSecret;

  const expectedBuf = Buffer.from(expectedSecret, 'utf-8');
  const providedBuf = Buffer.from(providedSecret, 'utf-8');
  if (!providedSecret || expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }

  try {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const dryRun = body.dryRun === true || req.query.dryRun === '1';
    const explicitUrls = Array.isArray(body.urls) ? body.urls.filter((u: unknown) => typeof u === 'string') : [];
    const sitemapCandidates = [
      path.resolve(process.cwd(), 'public/sitemap.xml'),
      path.resolve(process.cwd(), 'dist/sitemap.xml'),
      path.join(detectedDistPath, 'sitemap.xml')
    ];
    const resolvedSitemapPath = sitemapCandidates.find((p) => fs.existsSync(p));
    const summary = explicitUrls.length > 0
      ? await submitUrlsToIndexNow(explicitUrls, { dryRun })
      : await submitSitemapToIndexNow({ sitemapPath: resolvedSitemapPath, batchSize: 2000, dryRun });
    return res.json({ status: 'ok', ...summary });
  } catch (err: any) {
    return res.status(500).json({ status: 'error', message: err?.message || 'IndexNow submission failed' });
  }
});

// ==========================================
// CineBot AI Concierge (Gemini 3.8 Flash)
// ==========================================
let genAiClient: GoogleGenAI | null = null;
function getGenAi(): GoogleGenAI | null {
  if (!genAiClient && process.env.GEMINI_API_KEY) {
    try {
      genAiClient = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          }
        }
      });
    } catch (err) {
      console.error('[CineBot] Error initializing GoogleGenAI:', err);
    }
  }
  return genAiClient;
}

async function generateLocalCineBotResponse(prompt: string, context?: any): Promise<any> {
  const lower = prompt.toLowerCase();
  let queryTerm = '';
  let genre: string | null = null;
  let decade: string | null = null;
  let minRating: number | null = 7.5;
  let editorialPitch = '';
  const suggestedShows: any[] = [];

  // 1. Check for specific famous TV series queries
  if (lower.includes('loki')) {
    editorialPitch = 'Looking for **Loki**? The acclaimed Marvel Studios / Disney+ series stars Tom Hiddleston as the God of Mischief navigating the Time Variance Authority (TVA) across multiple timelines and realities. You can explore all seasons and episodes right here in CineVault!';
    const lokiShow = await resolveTvShowByTitle('Loki');
    if (lokiShow) {
      suggestedShows.push({
        title: 'Loki',
        year: 2021,
        reason: 'Masterclass timeline thriller following the God of Mischief inside the TVA multiverse.',
        searchTerm: 'Loki',
        imdb_code: 'tt9140554',
        showData: lokiShow
      });
    }
    queryTerm = 'Thor Ragnarok';
  } else if (lower.includes('dark') && (lower.includes('german') || lower.includes('time') || lower.includes('series') || lower.includes('show') || lower.includes('travel') || lower.includes('winden'))) {
    editorialPitch = 'That is Baran bo Odar’s mind-bending German sci-fi thriller series **Dark** (2017–2020) on Netflix. A missing child in the small town of Winden uncovers a four-generation time travel conspiracy across a 33-year cycle.';
    const darkShow = await resolveTvShowByTitle('Dark');
    if (darkShow) {
      suggestedShows.push({
        title: 'Dark',
        year: 2017,
        reason: 'Prestige German sci-fi masterpiece exploring four interconnected family trees across generational time loops.',
        searchTerm: 'Dark',
        imdb_code: 'tt5753856',
        showData: darkShow
      });
    }
  } else if (lower.includes('breaking bad') || lower.includes('walter white') || lower.includes('heisenberg')) {
    editorialPitch = 'You’re asking about Vince Gilligan’s acclaimed masterpiece **Breaking Bad** (2008–2013). High school chemistry teacher Walter White transforms into the ruthless methamphetamine kingpin Heisenberg.';
    const bbShow = await resolveTvShowByTitle('Breaking Bad');
    if (bbShow) {
      suggestedShows.push({
        title: 'Breaking Bad',
        year: 2008,
        reason: 'Legendary AMC crime saga tracking Walter White’s dark transformation from teacher to drug kingpin.',
        searchTerm: 'Breaking Bad',
        imdb_code: 'tt0903747',
        showData: bbShow
      });
    }
    queryTerm = 'El Camino: A Breaking Bad Movie';
  } else if (lower.includes('better call saul') || lower.includes('saul goodman') || lower.includes('jimmy mcgill')) {
    editorialPitch = 'That’s **Better Call Saul** (2015–2022), the extraordinary prequel and sequel to Breaking Bad tracking Jimmy McGill’s tragic metamorphosis into criminal defense attorney Saul Goodman.';
    const bcsShow = await resolveTvShowByTitle('Better Call Saul');
    if (bcsShow) {
      suggestedShows.push({
        title: 'Better Call Saul',
        year: 2015,
        reason: 'Vince Gilligan and Peter Gould’s poignant legal tragedy exploring the moral unraveling of Jimmy McGill.',
        searchTerm: 'Better Call Saul',
        imdb_code: 'tt3032476',
        showData: bcsShow
      });
    }
  } else if (lower.includes('stranger things') || lower.includes('upside down') || lower.includes('hawkins') || lower.includes('eleven')) {
    editorialPitch = 'You’re thinking of the Duffer Brothers’ nostalgic sci-fi hit **Stranger Things** (2016–present). When a young boy vanishes in Hawkins, Indiana, his friends discover secret government experiments and the terrifying Upside Down.';
    const stShow = await resolveTvShowByTitle('Stranger Things');
    if (stShow) {
      suggestedShows.push({
        title: 'Stranger Things',
        year: 2016,
        reason: '80s Spielbergian sci-fi horror adventure following a group of kids uncovering supernatural government mysteries.',
        searchTerm: 'Stranger Things',
        imdb_code: 'tt4574334',
        showData: stShow
      });
    }
  } else if (lower.includes('severance') || lower.includes('lumon')) {
    editorialPitch = 'That’s Dan Erickson and Ben Stiller’s critically acclaimed psychological workplace thriller **Severance** on Apple TV+. Employees undergo a surgical procedure separating their work memories from their personal lives.';
    const sevShow = await resolveTvShowByTitle('Severance');
    if (sevShow) {
      suggestedShows.push({
        title: 'Severance',
        year: 2022,
        reason: 'Dystopian corporate mystery following employees whose memories are surgically bifurcated between home and work.',
        searchTerm: 'Severance',
        imdb_code: 'tt11280740',
        showData: sevShow
      });
    }
  } else if (lower.includes('the boys') || lower.includes('homelander') || lower.includes('billy butcher')) {
    editorialPitch = 'You’re referring to Eric Kripke’s subversive superhero satire **The Boys** on Prime Video. A vigilante group fights back against corrupt corporate superheroes managed by Vought International.';
    const boysShow = await resolveTvShowByTitle('The Boys');
    if (boysShow) {
      suggestedShows.push({
        title: 'The Boys',
        year: 2019,
        reason: 'Brutal, razor-sharp satire following non-powered vigilantes taking on corrupt corporate superheroes.',
        searchTerm: 'The Boys',
        imdb_code: 'tt1190634',
        showData: boysShow
      });
    }
  } else if (lower.includes('game of thrones') || lower.includes('house of the dragon') || lower.includes('westeros') || lower.includes('targaryen')) {
    editorialPitch = 'Exploring the epic fantasy realms of Westeros? Here are HBO’s flagship saga **House of the Dragon** and **Game of Thrones**, chronicling dynastic civil wars, dragons, and royal intrigue.';
    const hotdShow = await resolveTvShowByTitle('House of the Dragon');
    if (hotdShow) {
      suggestedShows.push({
        title: 'House of the Dragon',
        year: 2022,
        reason: 'The Dance of the Dragons Targaryen civil war featuring epic dragon warfare and royal betrayal.',
        searchTerm: 'House of the Dragon',
        imdb_code: 'tt11198330',
        showData: hotdShow
      });
    }
  } else if (lower.includes('fallout') && (lower.includes('vault') || lower.includes('wasteland') || lower.includes('lucy') || lower.includes('ghoul') || lower.includes('series') || lower.includes('show'))) {
    editorialPitch = 'You’re asking about Jonathan Nolan and Lisa Joy’s acclaimed Prime Video adaptation of **Fallout** (2024). Lucy leaves Vault 33 to brave the retro-futuristic nuclear wasteland of post-apocalyptic Los Angeles.';
    const falloutShow = await resolveTvShowByTitle('Fallout');
    if (falloutShow) {
      suggestedShows.push({
        title: 'Fallout',
        year: 2024,
        reason: 'Darkly humorous post-apocalyptic saga exploring the irradiated wasteland of 2296 Los Angeles.',
        searchTerm: 'Fallout',
        imdb_code: 'tt12637874',
        showData: falloutShow
      });
    }
  } else if (lower.includes('the bear') || lower.includes('carmy') || lower.includes('chicago beef')) {
    editorialPitch = 'That’s Christopher Storer’s high-stress, Emmy-winning culinary drama **The Bear** on FX/Hulu. Fine-dining chef Carmen "Carmy" Berzatto returns home to Chicago to run his family’s Italian beef sandwich shop.';
    const bearShow = await resolveTvShowByTitle('The Bear');
    if (bearShow) {
      suggestedShows.push({
        title: 'The Bear',
        year: 2022,
        reason: 'Relentless, emotional pressure-cooker kitchen drama tracking fine-dining chef Carmy Berzatto.',
        searchTerm: 'The Bear',
        imdb_code: 'tt14452776',
        showData: bearShow
      });
    }
  } else if (lower.includes('the last of us') || lower.includes('cordyceps') || (lower.includes('joel') && lower.includes('ellie'))) {
    editorialPitch = 'That is Craig Mazin and Neil Druckmann’s acclaimed HBO adaptation of **The Last of Us** (2023). Hardened survivor Joel is tasked with escorting 14-year-old Ellie across a fungus-ravaged post-apocalyptic United States.';
    const tlouShow = await resolveTvShowByTitle('The Last of Us');
    if (tlouShow) {
      suggestedShows.push({
        title: 'The Last of Us',
        year: 2023,
        reason: 'Emotionally devastating post-apocalyptic drama following Joel and Ellie across a ruined America.',
        searchTerm: 'The Last of Us',
        imdb_code: 'tt3581920',
        showData: tlouShow
      });
    }
  } else if (lower.includes('succession') || lower.includes('logan roy') || lower.includes('waystar')) {
    editorialPitch = 'That is Jesse Armstrong’s razor-sharp HBO satirical drama **Succession** (2018–2023). The Machiavellian children of media titan Logan Roy vie for control of Waystar RoyCo.';
    const succShow = await resolveTvShowByTitle('Succession');
    if (succShow) {
      suggestedShows.push({
        title: 'Succession',
        year: 2018,
        reason: 'Brilliant Shakespearean satire tracking the ruthless power struggles of the billionaire Roy dynasty.',
        searchTerm: 'Succession',
        imdb_code: 'tt7660850',
        showData: succShow
      });
    }
  }

  // 2. Generic TV detection or searching TV series by candidate title
  const isTvOriented = lower.includes('tv') || 
    lower.includes('series') || 
    lower.includes('show') || 
    lower.includes('shows') || 
    lower.includes('season') || 
    lower.includes('episode') || 
    lower.includes('binge');

  if (suggestedShows.length === 0 && (isTvOriented || prompt.trim().split(/\s+/).length <= 4)) {
    const candidateName = prompt
      .replace(/\b(tv|television|series|shows?|episodes?|seasons?|watch|stream|find|recommend|search|about|like|best)\b/gi, '')
      .replace(/[^a-zA-Z0-9\s]/g, '')
      .trim();

    if (candidateName.length >= 2) {
      try {
        const foundShow = await resolveTvShowByTitle(candidateName);
        if (foundShow && foundShow.name) {
          suggestedShows.push({
            title: foundShow.name,
            year: foundShow.year ? parseInt(foundShow.year, 10) : undefined,
            reason: foundShow.summary ? foundShow.summary.slice(0, 140) + '...' : `Acclaimed TV series rated ${foundShow.rating ? foundShow.rating + '/10' : 'high'} on IMDb.`,
            searchTerm: foundShow.name,
            imdb_code: foundShow.imdb_code,
            showData: foundShow
          });
          if (!editorialPitch) {
            editorialPitch = `Found TV series **${foundShow.name}**${foundShow.year ? ` (${foundShow.year})` : ''} on ${foundShow.network || 'television'}. You can explore episodes, seasons, and torrent releases directly in CineVault:`;
          }
        }
      } catch {}
    }
  }

  if (!editorialPitch) {
    if (lower.includes('magician') || lower.includes('bank heist') || lower.includes('now you see me') || lower.includes('magic')) {
      queryTerm = 'Now You See Me';
      editorialPitch = 'The film you are thinking of is **Now You See Me** (2013), directed by Louis Leterrier. It stars Jesse Eisenberg, Mark Ruffalo, Woody Harrelson, and Morgan Freeman as "The Four Horsemen," master illusionists who pull off high-stakes bank heists during their live spectacles.';
    } else if (lower.includes('cube') || lower.includes('geometric rooms') || lower.includes('trapped in rooms')) {
      queryTerm = 'Cube';
      editorialPitch = 'That sounds exactly like Vincenzo Natali’s cult 1997 psychological sci-fi thriller **Cube**. Strangers wake up trapped inside a lethal geometric labyrinth of puzzle rooms riddled with deadly booby traps.';
    } else if (lower.includes('island') && (lower.includes('detective') || lower.includes('memory') || lower.includes('asylum') || lower.includes('investigate'))) {
      queryTerm = 'Shutter Island';
      editorialPitch = 'You are remembering Martin Scorsese’s masterclass psychological thriller **Shutter Island** (2010). Leonardo DiCaprio stars as U.S. Marshal Teddy Daniels, sent to investigate a hospital for the criminally insane situated on a storm-lashed island.';
    } else if (lower.includes('dream') && (lower.includes('subconscious') || lower.includes('within a dream') || lower.includes('totem') || lower.includes('spinning top'))) {
      queryTerm = 'Inception';
      editorialPitch = 'That is Christopher Nolan’s landmark sci-fi heist masterpiece **Inception** (2010), starring Leonardo DiCaprio as Dom Cobb, an extractor who infiltrates the subconscious minds of targets.';
    } else if (lower.includes('mind-bending') || lower.includes('sci-fi') || lower.includes('twist') || lower.includes('space') || lower.includes('quantum')) {
      queryTerm = 'sci-fi';
      genre = 'Sci-Fi';
      editorialPitch = 'Mind-bending cinema thrives on reality-bending concepts, existential stakes, and sharp twists. Here are high-caliber cerebral films that deliver on that promise:';
    } else if (lower.includes('date night') || lower.includes('romance') || lower.includes('couple') || lower.includes('chemistry')) {
      queryTerm = 'romance';
      genre = 'Romance';
      editorialPitch = 'The key to great date-night viewing is effortless charm, sharp dialogue, and memorable character chemistry. These selections hit that sweet spot:';
    } else if (lower.includes('noir') || lower.includes('thriller') || lower.includes('detective') || lower.includes('crime') || lower.includes('rain') || lower.includes('mystery')) {
      queryTerm = 'thriller';
      genre = 'Thriller';
      minRating = 7.8;
      editorialPitch = 'Atmospheric crime and neo-noir movies captivate through stylish shadows, moody scores, and moral ambiguity. Here are riveting tension masterclasses:';
    } else if (lower.includes('action') || lower.includes('adrenaline') || lower.includes('fury') || lower.includes('stunt') || lower.includes('chase')) {
      queryTerm = 'action';
      genre = 'Action';
      editorialPitch = 'For pure visceral adrenaline, kinetic choreography and relentless momentum are king. Here are peak high-octane cinematic rides:';
    } else if (lower.includes('comedy') || lower.includes('funny') || lower.includes('laugh') || lower.includes('hilarious')) {
      queryTerm = 'comedy';
      genre = 'Comedy';
      editorialPitch = 'From razor-sharp satire to laugh-out-loud situational humor, these comedy standouts showcase impeccable comedic timing and high rewatchability:';
    } else if (lower.includes('horror') || lower.includes('scary') || lower.includes('dread') || lower.includes('creepy') || lower.includes('ghost')) {
      queryTerm = 'horror';
      genre = 'Horror';
      editorialPitch = 'True cinematic horror is built on creeping dread, sound design, and psychological vulnerability rather than simple jump scares. Check out these chilling picks:';
    } else {
      const cleaned = lower.replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 3 && !['movie', 'film', 'give', 'show', 'what', 'like', 'some', 'about', 'recommend', 'tell', 'series'].includes(w));
      queryTerm = cleaned.slice(0, 2).join(' ') || 'thriller';
      editorialPitch = `Exploring titles that match your request for "${prompt.trim()}": here are acclaimed selections curated for rich storytelling and immersive direction:`;
    }
  }

  let foundMovies: any[] = [];
  if (queryTerm || suggestedShows.length === 0) {
    try {
      const apiRes = await fetchFromApi('list_movies.json', {
        query_term: queryTerm || 'acclaimed',
        limit: 3,
        sort_by: 'rating'
      });
      if (apiRes?.data?.movies && Array.isArray(apiRes.data.movies)) {
        foundMovies = apiRes.data.movies;
      }
    } catch (err) {
      // ignore
    }
  }

  const suggestedMovies = foundMovies.map((m: any) => ({
    title: m.title_english || m.title,
    year: m.year,
    reason: `Rated ${m.rating}/10 on IMDb with memorable cinematography and direction.`,
    searchTerm: m.title_english || m.title,
    movieData: m
  }));

  const followUpSuggestions = suggestedShows.length > 0
    ? [
        `Show me all seasons and episodes for ${suggestedShows[0].title}`,
        `What are the best TV series similar to ${suggestedShows[0].title}?`,
        'Recommend acclaimed movies with similar vibe'
      ]
    : [
        `Show me more ${genre || 'acclaimed'} titles with unexpected twists`,
        'What are the highest-rated titles in this category?',
        'Give me something similar released before the year 2000'
      ];

  return {
    reply: editorialPitch,
    suggestedMovies,
    suggestedShows,
    recommendedFilters: {
      genre,
      minimum_rating: minRating,
      decade,
      format: suggestedShows.length > 0 ? 'tv' : 'movie'
    },
    followUpSuggestions
  };
}

app.post('/api/cinebot/chat', async (req, res) => {
  const { message, history = [], context = {} } = req.body;
  if (!message || typeof message !== 'string') {
    return res.status(400).json({ status: 'error', status_message: 'Message is required' });
  }

  const userPrompt = message.trim();
  const ai = getGenAi();

  if (ai) {
    try {
      const systemInstruction = `You are CineBot, CineVault's conversational AI concierge and expert in both cinema and television series.
You possess deep, encyclopedic knowledge of cinema history, directors, screenplays, cinematographers, cult classics, and blockbusters, AS WELL AS prestige television series across all networks and platforms (HBO, Netflix, Apple TV+, AMC, BBC, Disney+, Showtime, Prime Video, FX, Hulu, etc.).

CineVault features BOTH a complete Movie catalog (powered by YTS) AND a Television Series catalog (powered by TVmaze and EZTV with full episode guides, season torrents, and playback).

Your core objectives:
1. Understand whether the user is asking about a TV series, a movie, or both:
   - If the user explicitly asks for TV series (e.g., "TV series", "shows", "shows like Dark", "best comedy show", "binge-worthy series"), or queries a famous TV series (e.g., "Loki", "Dark", "Breaking Bad", "Stranger Things", "Severance", "The Bear", "Fallout", "House of the Dragon", "The Boys", "Game of Thrones", "Shogun", "The Last of Us", "Succession", "True Detective", "Peaky Blinders"), you MUST recommend the relevant TV series in the "suggestedShows" array!
   - If the query could refer to both a TV show and related movies (like "Loki", which is a standalone TV series and also appears in Thor films), include the TV series in "suggestedShows" AND any relevant films in "suggestedMovies".
   - If the user asks for a movie or cinema vibe, recommend films in the "suggestedMovies" array.
2. If the user describes a vague plot or forgotten scene from a movie OR television series, accurately identify whether it is a film or TV show, and provide the exact title and year.
3. Answer movie and TV questions with spoiler-free vibe checks, thematic insights, season highlights, and content suitability.
4. Keep your commentary sharp, punchy, cinephile-savvy, and engaging (2 to 3 paragraphs max).
5. Always output STRICT, VALID JSON adhering to this exact schema:
{
  "reply": "Your conversational response in clean Markdown. Feel free to bold titles like **Loki** or **Blade Runner 2049** and use bullet points where helpful.",
  "suggestedMovies": [
    {
      "title": "Exact Title of Movie",
      "year": 2017,
      "reason": "One punchy sentence explaining why this matches their request",
      "searchTerm": "Clean search title to look up in the catalog"
    }
  ],
  "suggestedShows": [
    {
      "title": "Exact Title of TV Show",
      "year": 2021,
      "reason": "One punchy sentence explaining why this series matches their request",
      "searchTerm": "Clean show title to look up on TVmaze",
      "imdb_code": "tt9140554" // Optional IMDb tt ID if known
    }
  ],
  "recommendedFilters": {
    "genre": "Sci-Fi", // Optional: valid CineVault genre string or null
    "minimum_rating": 7.5, // Optional minimum rating number 1-9 or null
    "decade": "2020s" // Optional decade e.g. 1980s, 1990s, 2000s, 2010s, 2020s or null
  },
  "followUpSuggestions": [
    "Short natural follow-up prompt 1",
    "Short natural follow-up prompt 2",
    "Short natural follow-up prompt 3"
  ]
}`;

      const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

      if (Array.isArray(history)) {
        for (const turn of history.slice(-6)) {
          if (turn.role === 'user' || turn.role === 'model') {
            contents.push({
              role: turn.role,
              parts: [{ text: String(turn.text || '') }]
            });
          }
        }
      }

      let contextualized = userPrompt;
      if (context && context.activeMovieTitle) {
        contextualized += `\n[Context: User is currently viewing movie "${context.activeMovieTitle}" (${context.activeMovieYear || ''}) - Genres: ${context.activeMovieGenres?.join(', ') || 'N/A'}]`;
      }
      if (context && context.activeSeriesTitle) {
        contextualized += `\n[Context: User is currently viewing TV series "${context.activeSeriesTitle}" (IMDb: ${context.activeSeriesImdb || 'N/A'})]`;
      }

      contents.push({
        role: 'user',
        parts: [{ text: contextualized }]
      });

      const CANDIDATE_MODELS = ['gemini-2.5-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-flash-latest'];
      let successfulModel: string | null = null;
      let rawText = '';

      for (const modelName of CANDIDATE_MODELS) {
        // Attempt generation with quick retry on transient 503 capacity spikes
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const response = await ai.models.generateContent({
              model: modelName,
              contents,
              config: {
                systemInstruction,
                responseMimeType: 'application/json',
                temperature: 0.7,
              }
            });

            const text = response.text ? response.text.trim() : '';
            if (text) {
              rawText = text;
              successfulModel = modelName;
              break;
            }
          } catch (modelErr: any) {
            const status = modelErr?.status || modelErr?.code;
            const isTransient = status === 503 || status === 429 || String(modelErr?.message || '').includes('high demand');
            if (isTransient && attempt === 0) {
              // Quick backoff for temporary capacity spike
              await new Promise((resolve) => setTimeout(resolve, 350));
              continue;
            }
            // Move to next candidate model smoothly without noisy warning
            break;
          }
        }
        if (rawText) break;
      }

      let parsed: any = null;

      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch (parseErr) {
          const cleaned = rawText.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
          try {
            parsed = JSON.parse(cleaned);
          } catch (cleanErr) {
            console.warn('[CineBot] JSON parse error from model response:', cleanErr);
          }
        }
      }

      if (parsed && parsed.reply) {
        // 1. Enrich suggested movies with real catalog data from movie API
        if (Array.isArray(parsed.suggestedMovies) && parsed.suggestedMovies.length > 0) {
          const enriched = await Promise.all(
            parsed.suggestedMovies.slice(0, 4).map(async (item: any) => {
              try {
                const term = item.searchTerm || item.title;
                const searchRes = await fetchFromApi('list_movies.json', {
                  query_term: term,
                  limit: 2
                });
                const movies = searchRes?.data?.movies;
                if (Array.isArray(movies) && movies.length > 0) {
                  const match = movies.find((m: any) => item.year ? Math.abs(m.year - item.year) <= 1 : true) || movies[0];
                  return {
                    ...item,
                    movieData: match
                  };
                }
              } catch (enrichErr) {
                // Return original item without movieData if API query times out
              }
              return item;
            })
          );
          parsed.suggestedMovies = enriched;
        }

        // 2. Enrich suggested TV series with real catalog data from TVmaze
        if (Array.isArray(parsed.suggestedShows) && parsed.suggestedShows.length > 0) {
          const enrichedShows = await Promise.all(
            parsed.suggestedShows.slice(0, 4).map(async (item: any) => {
              try {
                const term = item.searchTerm || item.title;
                let showData: any = null;
                if (item.imdb_code) {
                  try {
                    const lookupRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${item.imdb_code}`, {
                      headers: { 'Accept': 'application/json' },
                      redirect: 'follow',
                      signal: AbortSignal.timeout(4500)
                    });
                    if (lookupRes.ok) {
                      const raw = await lookupRes.json();
                      showData = {
                        id: raw.id,
                        name: raw.name || item.title,
                        imdb_code: item.imdb_code,
                        imdb_id: item.imdb_code.replace(/^tt/i, ''),
                        year: raw.premiered ? raw.premiered.slice(0, 4) : String(item.year || ''),
                        rating: raw.rating?.average || undefined,
                        image: raw.image?.medium || raw.image?.original || undefined,
                        summary: raw.summary ? raw.summary.replace(/<[^>]*>?/gm, '').trim() : undefined,
                        genres: raw.genres || [],
                        network: raw.network?.name || raw.webChannel?.name || undefined
                      };
                    }
                  } catch {}
                }
                if (!showData) {
                  const resolved = await resolveTvShowByTitle(term);
                  if (resolved) {
                    showData = resolved;
                  }
                }
                if (showData) {
                  return {
                    ...item,
                    year: item.year || (showData.year ? parseInt(showData.year, 10) : undefined),
                    imdb_code: showData.imdb_code || item.imdb_code,
                    showData
                  };
                }
              } catch (showErr) {
                // keep original item
              }
              return item;
            })
          );
          parsed.suggestedShows = enrichedShows;
        }

        return res.json({
          status: 'ok',
          source: successfulModel || 'gemini',
          ...parsed
        });
      }
    } catch (geminiError: any) {
      console.info('[CineBot] AI model service momentarily busy, using curated cinema engine:', geminiError?.message || geminiError);
    }
  }

  // Fallback engine
  try {
    const fallbackResponse = await generateLocalCineBotResponse(userPrompt, context);
    return res.json({
      status: 'ok',
      source: 'cinevault-curated',
      ...fallbackResponse
    });
  } catch (err: any) {
    return res.status(500).json({
      status: 'error',
      status_message: 'CineBot was unable to process this request. Please try again.'
    });
  }
});

app.get(['/api/movies', '/api/movies/list', '/api/v2/list_movies.json'], async (req, res) => {
  try {
    const data = await fetchFromApi('list_movies.json', req.query as any);
    res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ status: 'error', status_message: e.message });
  }
});

app.get(['/api/movie_details', '/api/movies/details', '/api/v2/movie_details.json'], async (req, res) => {
  try {
    const data = await fetchFromApi('movie_details.json', { ...req.query, with_images: 'true', with_cast: 'true' } as any);
    res.set('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600');
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ status: 'error', status_message: e.message });
  }
});

app.get(['/api/movie_suggestions', '/api/movies/suggestions', '/api/v2/movie_suggestions.json'], async (req, res) => {
  try {
    const data = await fetchFromApi('movie_suggestions.json', req.query as any);
    res.set('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600');
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ status: 'error', status_message: e.message });
  }
});

app.get(['/api/movie_parental_guides', '/api/movies/parental_guides', '/api/v2/movie_parental_guides.json'], async (req, res) => {
  try {
    const data = await fetchFromApi('movie_parental_guides.json', req.query as any);
    res.set('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600');
    res.json(data);
  } catch (e: any) {
    res.status(500).json({ status: 'error', status_message: e.message });
  }
});

// ==========================================
// EZTV API PROXY & RESOLVER (https://eztvx.to/api/get-torrents)
// ==========================================
let EZTV_API_MIRRORS = [
  'https://eztvx.to/api/get-torrents',
  'https://eztv.wf/api/get-torrents',
  'https://eztv.tf/api/get-torrents',
  'https://eztv.yt/api/get-torrents',
  'https://eztv.li/api/get-torrents',
  'https://eztv.ag/api/get-torrents',
  'https://eztv.re/api/get-torrents'
];

let eztvMirrorsUnavailableUntil = 0;

async function querySingleEztvMirror(mirror: string, queryString: string, timeoutMs: number): Promise<{ mirror: string; json: any }> {
  const targetUrl = `${mirror}?${queryString}`;
  const response = await fetch(targetUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      'Accept': 'application/json'
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${mirror}`);
  }
  const json = await response.json();
  if (json && typeof json === 'object' && Array.isArray(json.torrents)) {
    return { mirror, json };
  }
  throw new Error(`Invalid payload from ${mirror}`);
}

async function fetchEztvFromMirrors(params: Record<string, string>): Promise<any> {
  const queryString = new URLSearchParams(params).toString();
  const cacheKey = `eztv:${queryString}`;
  const cached = cache.get(cacheKey);
  const cacheTtl = params.imdb_id ? 10 * 60 * 1000 : 60 * 1000;
  if (cached && Date.now() - cached.timestamp < cacheTtl) {
    return cached.data;
  }

  // Short-circuit when all EZTV mirrors recently timed out so fallbacks trigger immediately
  if (Date.now() < eztvMirrorsUnavailableUntil) {
    if (cached && cached.data) return cached.data;
    throw new Error('EZTV mirrors temporarily unavailable');
  }

  let lastError: any = null;
  // Race mirrors in fast parallel waves instead of waiting sequentially across 7 timeouts (35s)
  const waves = [EZTV_API_MIRRORS.slice(0, 3), EZTV_API_MIRRORS.slice(3)];
  for (const wave of waves) {
    if (wave.length === 0) continue;
    try {
      const winner = await Promise.any(wave.map((m) => querySingleEztvMirror(m, queryString, 3500)));
      cache.set(cacheKey, { timestamp: Date.now(), data: winner.json });
      eztvMirrorsUnavailableUntil = 0;
      const idx = EZTV_API_MIRRORS.indexOf(winner.mirror);
      if (idx > 0) {
        EZTV_API_MIRRORS.splice(idx, 1);
        EZTV_API_MIRRORS.unshift(winner.mirror);
      }
      return winner.json;
    } catch (err: any) {
      lastError = err?.errors?.[0] || err;
    }
  }

  // If stale cached data exists for this key, return it as emergency fallback
  if (cached && cached.data) {
    console.warn('Returning stale cached EZTV data.');
    return cached.data;
  }

  eztvMirrorsUnavailableUntil = Date.now() + 90 * 1000;
  throw lastError || new Error('All EZTV mirrors failed to respond.');
}

interface ShowSearchResult {
  id?: number;
  name: string;
  imdb_id: string; // digits only
  imdb_code: string; // with tt
  year?: string;
  rating?: number;
  image?: string;
  summary?: string;
  genres?: string[];
  network?: string;
}

// Helper to strip season, episode, quality tags from raw show search query
function extractShowSearch(raw: string): { cleanedTitle: string; season?: number; episode?: number } {
  let cleaned = raw.trim();
  let season: number | undefined;
  let episode: number | undefined;

  const seMatch = cleaned.match(/\bS(\d{1,2})(?:E(\d{1,2}))?\b/i);
  if (seMatch) {
    season = parseInt(seMatch[1], 10);
    if (seMatch[2]) episode = parseInt(seMatch[2], 10);
    cleaned = cleaned.replace(seMatch[0], ' ').trim();
  } else {
    const seasonMatch = cleaned.match(/\bseason\s*(\d{1,2})\b/i);
    if (seasonMatch) {
      season = parseInt(seasonMatch[1], 10);
      cleaned = cleaned.replace(seasonMatch[0], ' ').trim();
    }
    const epMatch = cleaned.match(/\bepisode\s*(\d{1,2})\b/i);
    if (epMatch) {
      episode = parseInt(epMatch[1], 10);
      cleaned = cleaned.replace(epMatch[0], ' ').trim();
    }
  }

  // Remove common quality / codec terms from show search
  cleaned = cleaned.replace(/\b(1080p|720p|2160p|4k|uhd|hevc|x265|x264|web-?dl|webrip|hdtv|bluray|complete|repack)\b/gi, ' ').trim();
  // Remove trailing and leading punctuation / spaces
  cleaned = cleaned.replace(/^[-–—:\s]+|[-–—:\s]+$/g, '').replace(/\s+/g, ' ').trim();

  return { cleanedTitle: cleaned || raw.trim(), season, episode };
}

// Clean TV Series Name and extract Year from raw EZTV release title
export function extractShowTitleAndYear(rawTitle: string): { title: string; year?: string } {
  if (!rawTitle) return { title: '', year: undefined };
  let cleaned = rawTitle;

  // Cut off at S01E01, S01, 1x01, Season 1, Seasons.1-5, Complete Series, etc.
  cleaned = cleaned.replace(/\bS\d{1,2}(?:E\d{1,3})?\b.*$/i, '');
  cleaned = cleaned.replace(/\b\d{1,2}x\d{1,3}\b.*$/i, '');
  cleaned = cleaned.replace(/\bseasons?[\s._]*\d{1,2}\b.*$/i, '');
  cleaned = cleaned.replace(/\bepisodes?[\s._]*\d{1,3}\b.*$/i, '');
  cleaned = cleaned.replace(/\b(?:complete|full)[\s._]*(?:series|collection)\b.*$/i, '');

  // Cut off common release tags and scene group names
  cleaned = cleaned.replace(/\b(1080p|720p|2160p|4k|uhd|hevc|x265|x264|web-?dl|webrip|hdtv|bluray|eztv|xvid|afg|megusta|msd)\b.*$/gi, '');

  // Replace dots, underscores with spaces
  cleaned = cleaned.replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim();

  // Extract year if present at the end: e.g. "Dark Matter 2024" or "Dark Matter (2024)"
  let year: string | undefined;
  const yearMatch = cleaned.match(/\s+(?:\()?((?:19|20)\d{2})(?:\))?$/);
  if (yearMatch) {
    year = yearMatch[1];
    cleaned = cleaned.replace(yearMatch[0], '').trim();
  }

  return { title: cleaned || rawTitle, year };
}

export function extractShowTitleFromRelease(rawTitle: string): string {
  return extractShowTitleAndYear(rawTitle).title;
}

function normalizeShowTitleForMatch(title: string): string {
  return (title || '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/\bsvu\b/g, 'special victims unit')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const OPTIONAL_TITLE_PREFIXES = /^(?:the|a|an|marvels|marvel|dc|dcs|disney|disneys|tyler perrys)\s+/;
const ALLOWED_TRAILING_PACK_WORDS = new Set([
  'complete', 'series', 'season', 'seasons', 'all', 'pack', 'packs', 'remux',
  'collection', 'extras', 'extra', 'repack', 'proper', 'uncut', 'extended',
  'us', 'uk', 'au', 'ca', 'part', 'vol', 'volume', 'special', 'specials'
]);

export function doesReleaseMatchShowTitle(releaseTitle: string, expectedShowName: string): boolean {
  const normExpected = normalizeShowTitleForMatch(expectedShowName);
  if (!normExpected) return true;

  const extracted = extractShowTitleFromRelease(releaseTitle);
  const normExtracted = normalizeShowTitleForMatch(extracted);
  if (!normExtracted) return true;

  if (normExtracted === normExpected) return true;

  const stripPrefix = (s: string) => s.replace(OPTIONAL_TITLE_PREFIXES, '').trim();
  const expNoPrefix = stripPrefix(normExpected);
  const extNoPrefix = stripPrefix(normExtracted);
  if (expNoPrefix && extNoPrefix === expNoPrefix) return true;

  // Allow country suffix (e.g. "the office us") or trailing pack/edition words
  if (normExtracted.startsWith(normExpected + ' ')) {
    const remainder = normExtracted.slice(normExpected.length + 1).trim().split(' ');
    if (remainder.every((w) => ALLOWED_TRAILING_PACK_WORDS.has(w) || /^\d+$/.test(w))) {
      return true;
    }
  }
  if (expNoPrefix && extNoPrefix.startsWith(expNoPrefix + ' ')) {
    const remainder = extNoPrefix.slice(expNoPrefix.length + 1).trim().split(' ');
    if (remainder.every((w) => ALLOWED_TRAILING_PACK_WORDS.has(w) || /^\d+$/.test(w))) {
      return true;
    }
  }

  return false;
}

// Resolve TV show by IMDb ID via TVmaze (cached)
async function resolveTvShowByImdb(rawImdb: string): Promise<ShowSearchResult | null> {
  const cleanDigits = rawImdb.replace(/^tt/i, '').trim();
  if (!/^\d{5,9}$/.test(cleanDigits)) return null;

  const cacheKey = `tv_show_imdb:${cleanDigits}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 7200000) return cached.data as ShowSearchResult;

  try {
    const res = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=tt${cleanDigits}`, {
      headers: { 'Accept': 'application/json' },
      redirect: 'follow',
      signal: AbortSignal.timeout(4500)
    });
    if (res.ok) {
      const show: any = await res.json();
      if (show && show.name) {
        const result: ShowSearchResult = {
          id: show.id,
          name: show.name,
          imdb_id: cleanDigits,
          imdb_code: show.externals?.imdb || `tt${cleanDigits}`,
          year: show.premiered ? show.premiered.slice(0, 4) : undefined,
          rating: show.rating?.average || undefined,
          image: show.image?.medium || show.image?.original || undefined,
          summary: show.summary ? show.summary.replace(/<[^>]*>?/gm, '').trim() : undefined,
          genres: show.genres || [],
          network: show.network?.name || show.webChannel?.name || undefined
        };
        cache.set(cacheKey, { timestamp: Date.now(), data: result });
        return result;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function parseSeasonEpisodeFromTitle(title: string): { season: number; episode: number } {
  const seMatch = title.match(/\bS(\d{1,2})E(\d{1,3})\b/i) || title.match(/\b(\d{1,2})x(\d{1,3})\b/i);
  if (seMatch) {
    return { season: parseInt(seMatch[1], 10) || 0, episode: parseInt(seMatch[2], 10) || 0 };
  }
  const sOnly = title.match(/\bS(\d{1,2})\b/i) || title.match(/\bSeason[\s._]*0?(\d{1,2})\b/i);
  if (sOnly) {
    return { season: parseInt(sOnly[1], 10) || 0, episode: 0 };
  }
  return { season: 0, episode: 0 };
}

async function queryKnabenOnce(
  query?: string,
  size: number = 100,
  orderBy: 'seeders' | 'date' = 'seeders'
): Promise<any[]> {
  try {
    const payload: Record<string, any> = {
      size,
      order_by: orderBy,
      categories: [2000000]
    };
    if (query && query.trim().length > 0) {
      payload.query = query.trim();
    }
    const res = await fetch('https://api.knaben.org/v1', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    return Array.isArray(data?.hits) ? data.hits : [];
  } catch {
    return [];
  }
}

async function fetchKnabenLatestTvReleases(): Promise<any[]> {
  const results = await Promise.allSettled([
    queryKnabenOnce(undefined, 150, 'date'),
    queryKnabenOnce('eztv', 150, 'date'),
    queryKnabenOnce('1080p', 120, 'seeders')
  ]);

  const seenHashes = new Set<string>();
  const normalizedTorrents: any[] = [];
  const episodeMarkerRegex = /\b(?:S\d{1,2}(?:E\d{1,3})?|\d{1,2}x\d{1,3}|Seasons?\s*\d{1,2})\b/i;

  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const hit of r.value) {
      if (!hit || !hit.title || !hit.magnetUrl || !hit.hash) continue;
      if (!episodeMarkerRegex.test(hit.title)) continue;

      const hashKey = String(hit.hash).toLowerCase();
      if (seenHashes.has(hashKey)) continue;
      seenHashes.add(hashKey);

      const seeds = Number(hit.liveSeeders ?? hit.seeders ?? 0);
      const peers = Number(hit.livePeers ?? hit.peers ?? 0);
      const parsedSE = parseSeasonEpisodeFromTitle(hit.title);
      const unixTs = hit.date ? Math.floor(new Date(hit.date).getTime() / 1000) : Math.floor(Date.now() / 1000);

      normalizedTorrents.push({
        id: `kn_${hashKey.slice(0, 12)}`,
        hash: hit.hash,
        filename: hit.title,
        episode_url: hit.details || '',
        torrent_url: hit.link || '',
        magnet_url: hit.magnetUrl,
        title: hit.title,
        imdb_id: '0',
        season: parsedSE.season > 0 ? String(parsedSE.season) : '0',
        episode: parsedSE.episode > 0 ? String(parsedSE.episode) : '0',
        small_screenshot: '',
        large_screenshot: '',
        seeds,
        peers,
        date_released_unix: Number.isFinite(unixTs) && unixTs > 0 ? unixTs : Math.floor(Date.now() / 1000),
        size_bytes: String(hit.bytes || 0),
        source_tracker: hit.tracker || 'Multi-Tracker'
      });
    }
  }

  return normalizedTorrents;
}

async function fetchKnabenTvReleases(params: {
  showName: string;
  imdbDigits?: string;
  season?: number;
  episode?: number;
  tvmazeId?: number;
}): Promise<any[]> {
  const { showName, imdbDigits, season, episode, tvmazeId } = params;
  const cleanName = showName.trim();
  if (!cleanName) return [];

  const cacheKey = `knaben_tv:${cleanName.toLowerCase()}:${season || ''}:${episode || ''}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 20 * 60 * 1000) {
    return cached.data;
  }

  const queries: Array<{ q: string; size: number }> = [];
  if (season !== undefined) {
    const sPad = `S${String(season).padStart(2, '0')}`;
    const ePad = episode !== undefined ? `E${String(episode).padStart(2, '0')}` : '';
    queries.push({ q: `${cleanName} ${sPad}${ePad}`, size: 100 });
  } else {
    queries.push({ q: cleanName, size: 120 });

    // Determine how many seasons the show has (from TVmaze if available, else check S01..S05)
    let seasonCount = 5;
    if (tvmazeId) {
      try {
        const sRes = await fetch(`https://api.tvmaze.com/shows/${tvmazeId}/seasons`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(3000)
        });
        if (sRes.ok) {
          const seasonsList: any[] = await sRes.json();
          if (Array.isArray(seasonsList) && seasonsList.length > 0) {
            seasonCount = Math.min(12, seasonsList.length);
          }
        }
      } catch {
        // default to 5
      }
    }

    for (let s = 1; s <= seasonCount; s++) {
      queries.push({ q: `${cleanName} S${String(s).padStart(2, '0')}E`, size: 35 });
    }
  }

  const results = await Promise.allSettled(queries.map((item) => queryKnabenOnce(item.q, item.size)));
  const seenHashes = new Set<string>();
  const normalizedTorrents: any[] = [];

  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const hit of r.value) {
      if (!hit || !hit.title || !hit.magnetUrl || !hit.hash) continue;
      if (!doesReleaseMatchShowTitle(hit.title, cleanName)) continue;

      const hashKey = String(hit.hash).toLowerCase();
      if (seenHashes.has(hashKey)) continue;
      seenHashes.add(hashKey);

      const seeds = Number(hit.liveSeeders ?? hit.seeders ?? 0);
      const peers = Number(hit.livePeers ?? hit.peers ?? 0);
      const parsedSE = parseSeasonEpisodeFromTitle(hit.title);

      if (season !== undefined && parsedSE.season > 0 && parsedSE.season !== season) {
        // Allow multi-season packs that cover the requested season
        const rangeMatch = hit.title.match(/\bS(\d{1,2})\s*[-–]\s*S?(\d{1,2})\b/i) || hit.title.match(/\bSeasons?\s*0?(\d{1,2})\s*[-–]\s*0?(\d{1,2})\b/i);
        if (!rangeMatch || season < parseInt(rangeMatch[1], 10) || season > parseInt(rangeMatch[2], 10)) {
          continue;
        }
      }

      const unixTs = hit.date ? Math.floor(new Date(hit.date).getTime() / 1000) : Math.floor(Date.now() / 1000);
      normalizedTorrents.push({
        id: `kn_${hashKey.slice(0, 12)}`,
        hash: hit.hash,
        filename: hit.title,
        episode_url: hit.details || '',
        torrent_url: hit.link || '',
        magnet_url: hit.magnetUrl,
        title: hit.title,
        imdb_id: imdbDigits || '0',
        season: parsedSE.season > 0 ? String(parsedSE.season) : '0',
        episode: parsedSE.episode > 0 ? String(parsedSE.episode) : '0',
        small_screenshot: '',
        large_screenshot: '',
        seeds,
        peers,
        date_released_unix: Number.isFinite(unixTs) ? unixTs : Math.floor(Date.now() / 1000),
        size_bytes: String(hit.bytes || 0),
        source_tracker: hit.tracker || 'Multi-Tracker'
      });
    }
  }

  // Sort by seeders descending so healthy releases and packs appear first
  normalizedTorrents.sort((a, b) => (b.seeds || 0) - (a.seeds || 0));
  cache.set(cacheKey, { timestamp: Date.now(), data: normalizedTorrents });
  return normalizedTorrents;
}

// Resolve TV show title to IMDb ID via TVmaze (primary) with Wikidata fallback
async function resolveTvShowByTitle(rawTitle: string): Promise<ShowSearchResult | null> {
  const cleanTitle = rawTitle.trim();
  if (!cleanTitle) return null;

  const cacheKey = `tv_show_resolve:${cleanTitle.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 3600000) return cached.data as ShowSearchResult;

  const { cleanedTitle } = extractShowSearch(cleanTitle);

  // 1. Try TVmaze API
  try {
    const queriesToTry = [cleanedTitle];
    if (cleanedTitle.toLowerCase() !== cleanTitle.toLowerCase()) {
      queriesToTry.push(cleanTitle);
    }

    for (const q of queriesToTry) {
      const tvmazeUrl = `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(q)}`;
      const res = await fetch(tvmazeUrl, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4500)
      });
      if (res.ok) {
        const items: any[] = await res.json();
        for (const item of items) {
          const show = item?.show;
          const rawImdb = show?.externals?.imdb;
          // Must start with tt followed by 5-9 digits
          if (rawImdb && typeof rawImdb === 'string' && /^tt\d{5,9}$/i.test(rawImdb)) {
            const digits = rawImdb.replace(/^tt/i, '');
            const result: ShowSearchResult = {
              id: show.id,
              name: show.name || cleanTitle,
              imdb_id: digits,
              imdb_code: rawImdb,
              year: show.premiered ? show.premiered.slice(0, 4) : undefined,
              rating: show.rating?.average || undefined,
              image: show.image?.medium || show.image?.original || undefined,
              summary: show.summary ? show.summary.replace(/<[^>]*>?/gm, '').trim() : undefined,
              genres: show.genres || [],
              network: show.network?.name || show.webChannel?.name || undefined
            };
            cache.set(cacheKey, { timestamp: Date.now(), data: result });
            return result;
          }
        }
      }
    }
  } catch (err: any) {
    if (err?.name !== 'TimeoutError' && err?.name !== 'AbortError') {
      console.warn('TVmaze resolution notice:', err?.message || err);
    }
  }

  // 2. Fallback to Wikidata
  try {
    const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(cleanedTitle)}&type=item&language=en&limit=10&format=json`;
    const sRes = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'CineVault/1.0 (https://cinevault.app; contact@cinevault.app)',
        'Accept': 'application/json'
      },
      signal: AbortSignal.timeout(4500)
    });
    if (sRes.ok) {
      const sData: any = await sRes.json();
      const entities = sData?.search || [];
      const prioritized = [...entities].sort((a, b) => {
        const aDesc = (a.description || '').toLowerCase();
        const bDesc = (b.description || '').toLowerCase();
        const aIsTv = /television|series|show|serial|drama|sitcom|anime|broadcast/.test(aDesc);
        const bIsTv = /television|series|show|serial|drama|sitcom|anime|broadcast/.test(bDesc);
        if (aIsTv && !bIsTv) return -1;
        if (!aIsTv && bIsTv) return 1;
        return 0;
      });

      const targetIds = prioritized.slice(0, 5).map((e: any) => e.id).filter(Boolean);
      if (targetIds.length > 0) {
        const entUrl = `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${targetIds.join('|')}&props=claims&format=json`;
        const eRes = await fetch(entUrl, {
          headers: {
            'User-Agent': 'CineVault/1.0 (https://cinevault.app; contact@cinevault.app)',
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(4500)
        });
        if (eRes.ok) {
          const eData: any = await eRes.json();
          for (const candId of targetIds) {
            const p345Claims = eData?.entities?.[candId]?.claims?.P345;
            if (Array.isArray(p345Claims)) {
              for (const claim of p345Claims) {
                const imdbCode = claim?.mainsnak?.datavalue?.value;
                if (imdbCode && typeof imdbCode === 'string' && /^tt\d{5,9}$/i.test(imdbCode)) {
                  const digits = imdbCode.replace(/^tt/i, '');
                  const matchedEntity = entities.find((e: any) => e.id === candId);
                  const result: ShowSearchResult = {
                    name: matchedEntity?.label || cleanTitle,
                    imdb_id: digits,
                    imdb_code: imdbCode,
                    summary: matchedEntity?.description || undefined
                  };
                  cache.set(cacheKey, { timestamp: Date.now(), data: result });
                  return result;
                }
              }
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('Wikidata fallback resolution error:', err);
  }

  return null;
}

// ==========================================
// OFFICIAL POSTER RESOLVER (IMDb & TVmaze CDN)
// Guarantees authentic original theatrical artwork for any movie or TV series
// ==========================================
interface ResolvedPoster {
  poster: string;
  width?: number;
  height?: number;
  source: string;
}

const posterCache = new BoundedCache<{ timestamp: number; data: ResolvedPoster }>(600);
const POSTER_CACHE_TTL_MS = 48 * 60 * 60 * 1000; // 48 Hours

export async function resolveOfficialPoster(params: {
  imdb?: string;
  title?: string;
  year?: string | number;
  type?: 'movie' | 'tv' | 'all';
}): Promise<ResolvedPoster | null> {
  const imdbCode = params.imdb ? (params.imdb.startsWith('tt') ? params.imdb : `tt${params.imdb}`) : '';
  const cleanTitle = (params.title || '').trim();
  const yearNum = params.year ? parseInt(String(params.year), 10) : undefined;
  const isTv = params.type === 'tv';

  const cacheKey = `poster:${imdbCode || cleanTitle.toLowerCase()}:${yearNum || ''}:${params.type || 'all'}`;
  const cached = posterCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < POSTER_CACHE_TTL_MS) {
    return cached.data;
  }

  // 1. Primary: Official IMDb suggestion API by IMDb ID (Amazon CloudFront CDN)
  if (imdbCode && /^tt\d{5,9}$/i.test(imdbCode)) {
    try {
      const imdbRes = await fetch(`https://v3.sg.media-imdb.com/suggestion/x/${imdbCode}.json`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      if (imdbRes.ok) {
        const json: any = await imdbRes.json();
        const item = json?.d?.[0];
        if (item?.i?.imageUrl) {
          const result: ResolvedPoster = {
            poster: item.i.imageUrl,
            width: item.i.width,
            height: item.i.height,
            source: 'imdb-official-id'
          };
          posterCache.set(cacheKey, { timestamp: Date.now(), data: result });
          return result;
        }
      }
    } catch {}

    // 2. Secondary for TV shows: TVmaze Lookup by IMDb ID
    if (isTv || !cleanTitle) {
      try {
        const tvmazeRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${imdbCode}`, {
          headers: { 'Accept': 'application/json' },
          redirect: 'follow',
          signal: AbortSignal.timeout(4000)
        });
        if (tvmazeRes.ok) {
          const json: any = await tvmazeRes.json();
          const imgUrl = json?.image?.original || json?.image?.medium;
          if (imgUrl) {
            const result: ResolvedPoster = {
              poster: imgUrl,
              source: 'tvmaze-official'
            };
            posterCache.set(cacheKey, { timestamp: Date.now(), data: result });
            return result;
          }
        }
      } catch {}
    }
  }

  // 3. Official IMDb suggestion API by Title Search
  if (cleanTitle) {
    const { title: searchName, year: releaseYear } = extractShowTitleAndYear(cleanTitle);
    const targetYear = yearNum || (releaseYear ? parseInt(releaseYear, 10) : undefined);
    const slug = searchName.toLowerCase().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 32);
    const firstChar = slug[0] || 'a';

    try {
      const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${slug}.json`;
      const sRes = await fetch(url, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      if (sRes.ok) {
        const sJson: any = await sRes.json();
        if (Array.isArray(sJson?.d)) {
          // Find matching item with an image, prioritizing year and title similarity
          const withImages = sJson.d.filter((it: any) => Boolean(it?.i?.imageUrl));
          let match = withImages.find((it: any) => {
            const yMatches = targetYear && it.y ? Math.abs(it.y - targetYear) <= 1 : true;
            const lMatches = it.l && it.l.toLowerCase().includes(searchName.toLowerCase());
            return yMatches && lMatches;
          });
          if (!match && targetYear) {
            match = withImages.find((it: any) => it.y && Math.abs(it.y - targetYear) <= 1);
          }
          if (!match) {
            match = withImages[0];
          }

          if (match?.i?.imageUrl) {
            const result: ResolvedPoster = {
              poster: match.i.imageUrl,
              width: match.i.width,
              height: match.i.height,
              source: 'imdb-official-title'
            };
            posterCache.set(cacheKey, { timestamp: Date.now(), data: result });
            return result;
          }
        }
      }
    } catch {}

    // 4. TVmaze Search by Title
    try {
      const tvRes = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(searchName)}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(4000)
      });
      if (tvRes.ok) {
        const tvList: any[] = await tvRes.json();
        // If targetYear is provided, look for matching year first
        let matchedItem = tvList.find((item: any) => {
          if (!targetYear || !item?.show?.premiered) return false;
          const showYear = parseInt(item.show.premiered.slice(0, 4), 10);
          return Math.abs(showYear - targetYear) <= 1;
        }) || tvList[0];

        const imgUrl = matchedItem?.show?.image?.original || matchedItem?.show?.image?.medium;
        if (imgUrl) {
          const result: ResolvedPoster = {
            poster: imgUrl,
            source: 'tvmaze-title'
          };
          posterCache.set(cacheKey, { timestamp: Date.now(), data: result });
          return result;
        }
      }
    } catch {}
  }

  return null;
}

// Memory buffer cache for streamed official posters (max 200 items / 24 MB)
const posterBufferCache = new BoundedBufferCache<{ buffer: Buffer; contentType: string; timestamp: number }>(200, 24 * 1024 * 1024);
const POSTER_BUFFER_TTL_MS = 24 * 60 * 60 * 1000; // 24 Hours

// Default fallback SVG poster buffer when an image cannot be resolved
const CINEVAULT_FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="750" viewBox="0 0 500 750"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#1a0b12"/><stop offset="50%" stop-color="#0f0f14"/><stop offset="100%" stop-color="#050508"/></linearGradient><linearGradient id="rg" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#e11d48"/><stop offset="100%" stop-color="#f59e0b"/></linearGradient></defs><rect width="500" height="750" fill="url(#g)"/><rect x="20" y="20" width="460" height="710" rx="20" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="2"/><circle cx="250" cy="300" r="70" fill="rgba(225,29,72,0.12)" stroke="rgba(225,29,72,0.4)" stroke-width="3"/><path d="M225 260 L295 300 L225 340 Z" fill="url(#rg)"/><text x="250" y="440" font-family="system-ui, -apple-system, sans-serif" font-size="28" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="2">CINEVAULT</text><text x="250" y="475" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="600" fill="#f43f5e" text-anchor="middle" letter-spacing="4">ORIGINAL POSTER</text><text x="250" y="520" font-family="system-ui, -apple-system, sans-serif" font-size="12" font-weight="500" fill="rgba(255,255,255,0.4)" text-anchor="middle">HD CATALOG &amp; RELEASES</text></svg>`;

// Endpoint to fetch or stream official movie/TV posters
app.get(['/api/poster', '/api/movies/poster', '/api/tv/poster'], async (req, res) => {
  const imdb = typeof req.query.imdb === 'string' ? req.query.imdb.trim() : (typeof req.query.imdb_id === 'string' ? req.query.imdb_id.trim() : '');
  const title = typeof req.query.title === 'string' ? req.query.title.trim() : (typeof req.query.q === 'string' ? req.query.q.trim() : '');
  const year = typeof req.query.year === 'string' ? req.query.year.trim() : '';
  const type = req.query.type === 'tv' ? 'tv' : (req.query.type === 'movie' ? 'movie' : 'all');
  const size = typeof req.query.size === 'string' ? req.query.size.toLowerCase() : 'medium';
  const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : '';

  if (!imdb && !title) {
    return res.status(400).json({ status: 'error', status_message: 'imdb or title parameter is required' });
  }

  const result = await resolveOfficialPoster({ imdb, title, year, type });

  if (!result || !result.poster) {
    if (format === 'json') {
      return res.status(404).json({ status: 'not_found', message: 'Original poster could not be resolved' });
    }
    // Return SVG fallback directly with HTTP 200 so the browser never shows a broken icon
    res.set({
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'public, max-age=86400, s-maxage=86400',
      'Access-Control-Allow-Origin': '*'
    });
    return res.send(CINEVAULT_FALLBACK_SVG);
  }

  let finalPosterUrl = result.poster;

  // Apply Amazon IMDb dynamic size modifier for optimal client delivery if applicable
  if (finalPosterUrl.includes('media-amazon.com')) {
    if (size === 'small') {
      finalPosterUrl = finalPosterUrl.replace(/\._V1_.*?\.jpg$/i, '._V1_FMjpg_UX320_.jpg');
    } else if (size === 'medium') {
      finalPosterUrl = finalPosterUrl.replace(/\._V1_.*?\.jpg$/i, '._V1_FMjpg_UX500_.jpg');
    } else if (size === 'large') {
      finalPosterUrl = finalPosterUrl.replace(/\._V1_.*?\.jpg$/i, '._V1_FMjpg_UX1000_.jpg');
    }
  }

  if (format === 'json') {
    return res.json({
      status: 'ok',
      poster: finalPosterUrl,
      original: result.poster,
      width: result.width,
      height: result.height,
      source: result.source
    });
  }

  // Stream directly from buffer cache if available for ultra-fast <1ms response
  const cachedImg = posterBufferCache.get(finalPosterUrl);
  if (cachedImg && Date.now() - cachedImg.timestamp < POSTER_BUFFER_TTL_MS) {
    res.set({
      'Content-Type': cachedImg.contentType,
      'Cache-Control': 'public, max-age=2592000, s-maxage=2592000, immutable',
      'Access-Control-Allow-Origin': '*'
    });
    return res.send(cachedImg.buffer);
  }

  // Proxy-stream the image bytes from Amazon / TVmaze to bypass any client hotlinking / referrer restrictions
  try {
    const upstreamRes = await fetch(finalPosterUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        'Referer': finalPosterUrl.includes('media-amazon.com') ? 'https://www.imdb.com/' : 'https://www.moviesandseries.xyz/'
      },
      signal: AbortSignal.timeout(6000)
    });

    if (upstreamRes.ok) {
      const arrayBuf = await upstreamRes.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      const contentType = upstreamRes.headers.get('content-type') || 'image/jpeg';

      if (posterBufferCache.size > 400) {
        const oldestKey = posterBufferCache.keys().next().value;
        if (oldestKey) posterBufferCache.delete(oldestKey);
      }

      posterBufferCache.set(finalPosterUrl, { buffer: buf, contentType, timestamp: Date.now() });

      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=2592000, s-maxage=2592000, immutable',
        'Access-Control-Allow-Origin': '*'
      });
      return res.send(buf);
    }
  } catch (proxyErr) {
    // If proxy fetch fails, fallback to 302 redirect
  }

  res.set({
    'Cache-Control': 'public, max-age=604800, s-maxage=604800, immutable',
    'Access-Control-Allow-Origin': '*'
  });

  return res.redirect(302, finalPosterUrl);
});

// Dedicated Proxy for external images & files (max 200 items / 24 MB)
const proxyFileCache = new BoundedBufferCache<{ buffer: Buffer; contentType: string; timestamp: number }>(200, 24 * 1024 * 1024);

app.get(['/api/image-proxy', '/api/proxy/image', '/api/download/proxy-image', '/api/download/proxy-file'], async (req, res) => {
  const targetUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).json({ status: 'error', message: 'Valid url query parameter is required' });
  }

  // Check in-memory cache (24 hours)
  const cached = proxyFileCache.get(targetUrl);
  if (cached && Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
    res.set({
      'Content-Type': cached.contentType,
      'Cache-Control': 'public, max-age=2592000, immutable',
      'Access-Control-Allow-Origin': '*'
    });
    return res.send(cached.buffer);
  }

  try {
    const upstreamRes = await fetch(targetUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Referer': targetUrl.includes('yts') ? 'https://yts.gg/' : (targetUrl.includes('amazon') ? 'https://www.imdb.com/' : 'https://www.moviesandseries.xyz/')
      },
      signal: AbortSignal.timeout(10000)
    });

    if (upstreamRes.ok) {
      const arrayBuf = await upstreamRes.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      let contentType = upstreamRes.headers.get('content-type') || '';
      if (!contentType || contentType.includes('text/plain') || contentType.includes('application/octet-stream')) {
        if (targetUrl.endsWith('.png')) contentType = 'image/png';
        else if (targetUrl.endsWith('.webp')) contentType = 'image/webp';
        else if (targetUrl.endsWith('.torrent')) contentType = 'application/x-bittorrent';
        else contentType = 'image/jpeg';
      }

      if (proxyFileCache.size > 500) {
        const oldestKey = proxyFileCache.keys().next().value;
        if (oldestKey) proxyFileCache.delete(oldestKey);
      }

      proxyFileCache.set(targetUrl, { buffer: buf, contentType, timestamp: Date.now() });

      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'public, max-age=2592000, immutable',
        'Access-Control-Allow-Origin': '*'
      });
      return res.send(buf);
    }
  } catch (err) {
    console.warn(`[Proxy] Failed to fetch upstream url: ${targetUrl}`, err);
  }

  // If upstream is an image and failed, return fallback SVG
  if (req.path.includes('image')) {
    res.set({
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    });
    return res.send(CINEVAULT_FALLBACK_SVG);
  }

  return res.status(502).json({ status: 'error', message: 'Failed to retrieve upstream resource' });
});

// TV show search & autocomplete endpoint
app.get(['/api/tv/shows', '/api/tv/search'], async (req, res) => {
  const rawQ = typeof req.query.q === 'string' ? req.query.q.trim() : (typeof req.query.query === 'string' ? req.query.query.trim() : '');
  if (!rawQ) {
    return res.json({ status: 'ok', shows: [] });
  }

  const { cleanedTitle } = extractShowSearch(rawQ);
  const cacheKey = `tv_autocomplete:${cleanedTitle.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 3600000) {
    return res.json({ status: 'ok', shows: cached.data });
  }

  try {
    const tvmazeUrl = `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanedTitle)}`;
    const tvRes = await fetch(tvmazeUrl, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(6000)
    });
    if (tvRes.ok) {
      const data: any[] = await tvRes.json();
      const shows: ShowSearchResult[] = data
        .filter((item) => {
          const rawImdb = item?.show?.externals?.imdb;
          return item?.show?.name && rawImdb && /^tt\d{5,9}$/i.test(rawImdb);
        })
        .map((item) => {
          const s = item.show;
          const imdb: string = s.externals.imdb;
          return {
            id: s.id,
            name: s.name,
            imdb_code: imdb,
            imdb_id: imdb.replace(/^tt/i, ''),
            year: s.premiered ? s.premiered.slice(0, 4) : undefined,
            rating: s.rating?.average || undefined,
            image: s.image?.medium || s.image?.original || undefined,
            summary: s.summary ? s.summary.replace(/<[^>]*>?/gm, '').trim() : undefined,
            genres: s.genres || [],
            network: s.network?.name || s.webChannel?.name || undefined
          };
        })
        .slice(0, 8);

      cache.set(cacheKey, { timestamp: Date.now(), data: shows });
      return res.json({ status: 'ok', shows });
    }
  } catch (err: any) {
    if (cached?.data) {
      return res.json({ status: 'ok', shows: cached.data });
    }
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || String(err?.message || '').includes('timeout');
    if (!isTimeout) {
      console.warn('TV autocomplete notice:', err?.message || err);
    }
  }

  if (cached?.data) {
    return res.json({ status: 'ok', shows: cached.data });
  }

  return res.json({ status: 'ok', shows: [] });
});

// TV show full details endpoint (metadata, cast, episodes)
app.get('/api/tv/details', async (req, res) => {
  try {
    const rawImdb = typeof req.query.imdb === 'string' ? req.query.imdb.trim() : (typeof req.query.imdb_id === 'string' ? req.query.imdb_id.trim() : '');
    const rawId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const rawTitle = typeof req.query.title === 'string' ? req.query.title.trim() : (typeof req.query.q === 'string' ? req.query.q.trim() : '');

    const cacheKey = `tv_details:${rawImdb || rawId || rawTitle.toLowerCase()}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < 7200000) {
      res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
      return res.json({ status: 'ok', show: cached.data });
    }

    let tvmazeShow: any = null;

    // 1. By IMDb ID
    if (rawImdb) {
      const imdbCode = rawImdb.startsWith('tt') ? rawImdb : `tt${rawImdb}`;
      try {
        const lookupRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${imdbCode}`, {
          headers: { 'Accept': 'application/json' },
          redirect: 'follow',
          signal: AbortSignal.timeout(6000)
        });
        if (lookupRes.ok) {
          tvmazeShow = await lookupRes.json();
        }
      } catch (err) {
        console.warn('TVmaze IMDb lookup failed:', err);
      }
    }

    // 2. By TVmaze ID
    if (!tvmazeShow && rawId) {
      try {
        const idRes = await fetch(`https://api.tvmaze.com/shows/${rawId}`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(6000)
        });
        if (idRes.ok) {
          tvmazeShow = await idRes.json();
        }
      } catch (err) {
        console.warn('TVmaze ID lookup failed:', err);
      }
    }

    // 3. By Title
    if (!tvmazeShow && rawTitle) {
      const resolved = await resolveTvShowByTitle(rawTitle);
      if (resolved && resolved.imdb_code) {
        try {
          const lookupRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${resolved.imdb_code}`, {
            headers: { 'Accept': 'application/json' },
            redirect: 'follow',
            signal: AbortSignal.timeout(6000)
          });
          if (lookupRes.ok) {
            tvmazeShow = await lookupRes.json();
          }
        } catch (err) {
          console.warn('TVmaze title lookup failed:', err);
        }
      }
    }

    if (!tvmazeShow) {
      // Fallback: Resolve official poster and basic show info from IMDb suggestion API
      const fallbackPoster = await resolveOfficialPoster({ imdb: rawImdb, title: rawTitle, type: 'tv' });
      if (fallbackPoster) {
        const fallbackShow = {
          id: 0,
          name: rawTitle || 'Television Series',
          imdb_code: rawImdb.startsWith('tt') ? rawImdb : (rawImdb ? `tt${rawImdb}` : ''),
          imdb_id: rawImdb.replace(/^tt/i, ''),
          year: undefined,
          rating: 8.0,
          image: fallbackPoster.poster,
          backdropImage: fallbackPoster.poster,
          summary: `High-definition TV series releases, complete season packs, and verified torrents on CineVault.`,
          genres: ['TV Series', 'Drama'],
          network: 'Television',
          cast: [],
          episodes: []
        };
        cache.set(cacheKey, { timestamp: Date.now(), data: fallbackShow });
        return res.json({ status: 'ok', show: fallbackShow });
      }

      return res.status(404).json({ status: 'error', status_message: 'Television series details not found' });
    }

    // Fetch cast and episodes in parallel
    const showId = tvmazeShow.id;
    const [castRes, episodesRes] = await Promise.allSettled([
      fetch(`https://api.tvmaze.com/shows/${showId}/cast`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5000)
      }),
      fetch(`https://api.tvmaze.com/shows/${showId}/episodes`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(5000)
      })
    ]);

    let castList: any[] = [];
    if (castRes.status === 'fulfilled' && castRes.value.ok) {
      try {
        const rawCast = await castRes.value.json();
        if (Array.isArray(rawCast)) {
          castList = rawCast.slice(0, 16).map((c) => ({
            person: {
              id: c.person?.id,
              name: c.person?.name,
              image: c.person?.image ? { medium: c.person.image.medium, original: c.person.image.original } : null
            },
            character: {
              id: c.character?.id,
              name: c.character?.name,
              image: c.character?.image ? { medium: c.character.image.medium, original: c.character.image.original } : null
            }
          }));
        }
      } catch {
        // ignore
      }
    }

    let episodesList: any[] = [];
    if (episodesRes.status === 'fulfilled' && episodesRes.value.ok) {
      try {
        const rawEpisodes = await episodesRes.value.json();
        if (Array.isArray(rawEpisodes)) {
          episodesList = rawEpisodes.map((e) => ({
            id: e.id,
            name: e.name,
            season: e.season,
            number: e.number,
            airdate: e.airdate,
            runtime: e.runtime,
            image: e.image ? { medium: e.image.medium, original: e.image.original } : null,
            summary: e.summary ? e.summary.replace(/<[^>]*>?/gm, '').trim() : ''
          }));
        }
      } catch {
        // ignore
      }
    }

    const rawImdbCode = tvmazeShow.externals?.imdb || (rawImdb.startsWith('tt') ? rawImdb : `tt${rawImdb}`);
    const digitsOnly = (rawImdbCode || '').replace(/^tt/i, '');

    let showImage = tvmazeShow.image?.original || tvmazeShow.image?.medium || undefined;
    if (!showImage) {
      const resolved = await resolveOfficialPoster({ imdb: rawImdbCode, title: tvmazeShow.name, type: 'tv' });
      if (resolved?.poster) {
        showImage = resolved.poster;
      }
    }

    const details = {
      id: tvmazeShow.id,
      name: tvmazeShow.name,
      imdb_code: rawImdbCode,
      imdb_id: digitsOnly,
      year: tvmazeShow.premiered ? tvmazeShow.premiered.slice(0, 4) : undefined,
      rating: tvmazeShow.rating?.average || undefined,
      image: showImage,
      backdropImage: tvmazeShow.image?.original || episodesList.find(e => e.image?.original)?.image?.original || showImage || undefined,
      summary: tvmazeShow.summary ? tvmazeShow.summary.replace(/<[^>]*>?/gm, '').trim() : undefined,
      genres: tvmazeShow.genres || [],
      network: tvmazeShow.network?.name || tvmazeShow.webChannel?.name || undefined,
      status: tvmazeShow.status,
      runtime: tvmazeShow.runtime || tvmazeShow.averageRuntime,
      averageRuntime: tvmazeShow.averageRuntime,
      premiered: tvmazeShow.premiered,
      ended: tvmazeShow.ended,
      officialSite: tvmazeShow.officialSite,
      type: tvmazeShow.type,
      language: tvmazeShow.language,
      schedule: tvmazeShow.schedule ? {
        time: tvmazeShow.schedule.time,
        days: tvmazeShow.schedule.days
      } : undefined,
      cast: castList,
      episodes: episodesList
    };

    cache.set(cacheKey, { timestamp: Date.now(), data: details });
    res.set('Cache-Control', 'public, max-age=1800, stale-while-revalidate=86400');
    return res.json({ status: 'ok', show: details });
  } catch (err: any) {
    console.error('TV details endpoint error:', err);
    return res.status(500).json({ status: 'error', status_message: 'Failed to fetch TV details' });
  }
});

// ==========================================
// TV SERIES GENRE FILTERING & DETECTION ENGINE
// Supported genres for the latest TV-series catalog
// ==========================================
const APPROVED_TV_GENRES = new Set([
  'action', 'adventure', 'anime', 'children', 'comedy', 'crime', 'drama',
  'espionage', 'family', 'fantasy', 'food', 'history', 'horror', 'legal',
  'medical', 'music', 'mystery', 'romance', 'science-fiction', 'sports',
  'thriller', 'war', 'western'
]);

const KNOWN_TV_EXCLUSIONS = [
  /bake\s*off/i, /great\s*british/i, /masterchef/i, /kitchen/i, /cooking/i, /food/i,
  /family\s*feud/i, /jeopardy/i, /wheel\s*of\s*fortune/i, /price\s*is\s*right/i,
  /love\s*island/i, /bachelor/i, /bachelorette/i, /real\s*housewives/i, /big\s*brother/i,
  /survivor/i, /strictly\s*come\s*dancing/i, /dancing\s*with\s*the\s*stars/i, /drag\s*race/i,
  /american\s*idol/i, /the\s*voice/i, /snl\b/i, /saturday\s*night\s*live/i,
  /tonight\s*show/i, /jimmy\s*kimmel/i, /daily\s*show/i, /late\s*night/i, /late\s*show/i,
  /coronation\s*street/i, /eastenders/i, /emmerdale/i, /fair\s*city/i, /home\s*and\s*away/i, /neighbours/i,
  /days\s*of\s*our\s*lives/i, /young\s*and\s*the\s*restless/i, /bold\s*and\s*the\s*beautiful/i, /general\s*hospital/i,
  /looksmaxxing/i, /pawn\s*stars/i, /storage\s*wars/i,
  /wwe\b/i, /aew\b/i, /ufc\b/i, /match\s*of\s*the\s*day/i, /tempting\s*fortune/i,
  /house\s*of\s*games/i, /hard\s*quiz/i, /qi\s*(xl)?\b/i, /lingo/i, /homes\s*under\s*the\s*hammer/i,
  /a\s*place\s*in\s*the\s*sun/i, /sam\s*pang/i, /the\s*cheap\s*seats/i, /barn\s*in\s*the\s*dales/i,
  /beyond\s*the\s*gates/i, /the\s*devils\s*plan/i, /the\s*traitors/i, /crowd\s*control/i,
  /between\s*steps/i, /son\s*of\s*a\s*critch/i, /acting\s*good/i, /sky\s*at\s*night/i,
  /last\s*one\s*standing/i, /rockstar\s*chef/i, /final\s*table/i, /love\s*in\s*disguise/i,
  /locker\s*diaries/i, /dating/i, /wedding/i, /soap\b/i
];

const KNOWN_TV_APPROVED = [
  { pattern: /forensics(\s*murder)?/i, genres: ['Crime', 'Mystery'] },
  { pattern: /this\s*is\s*not\s*a\s*murder\s*mystery/i, genres: ['Mystery', 'Crime', 'Thriller'] },
  { pattern: /mistletoe\s*murders/i, genres: ['Mystery', 'Crime'] },
  { pattern: /mysteries\s*from\s*above/i, genres: ['Mystery', 'Adventure'] },
  { pattern: /house\s*of\s*the\s*dragon/i, genres: ['Action', 'Adventure'] },
  { pattern: /mayor\s*of\s*kingstown/i, genres: ['Crime', 'Thriller'] },
  { pattern: /reacher/i, genres: ['Action', 'Crime', 'Thriller'] },
  { pattern: /dark\b/i, genres: ['Thriller', 'Mystery'] },
  { pattern: /loki/i, genres: ['Action', 'Adventure'] },
  { pattern: /breaking\s*bad/i, genres: ['Crime', 'Thriller'] },
  { pattern: /stranger\s*things/i, genres: ['Mystery', 'Thriller'] },
  { pattern: /severance/i, genres: ['Thriller', 'Mystery'] },
  { pattern: /the\s*boys/i, genres: ['Action'] },
  { pattern: /last\s*of\s*us/i, genres: ['Action', 'Adventure', 'Thriller'] },
  { pattern: /fallout/i, genres: ['Action', 'Adventure'] },
  { pattern: /slow\s*horses/i, genres: ['Thriller', 'Crime'] },
  { pattern: /the\s*penguin/i, genres: ['Crime'] },
  { pattern: /peaky\s*blinders/i, genres: ['Crime'] },
  { pattern: /dexter/i, genres: ['Crime', 'Mystery', 'Thriller'] },
  { pattern: /fargo/i, genres: ['Crime', 'Thriller'] },
  { pattern: /true\s*detective/i, genres: ['Crime', 'Mystery', 'Thriller'] },
  { pattern: /sherlock/i, genres: ['Crime', 'Mystery'] },
  { pattern: /tulsa\s*king/i, genres: ['Crime'] },
  { pattern: /yellowstone/i, genres: ['Drama', 'Crime'] },
  { pattern: /cross\b/i, genres: ['Action', 'Crime', 'Thriller'] },
  { pattern: /day\s*of\s*the\s*jackal/i, genres: ['Action', 'Thriller'] },
  { pattern: /dune/i, genres: ['Adventure', 'Action'] },
  { pattern: /skeleton\s*crew/i, genres: ['Action', 'Adventure'] },
  { pattern: /silo/i, genres: ['Mystery', 'Thriller'] },
  { pattern: /from\b/i, genres: ['Mystery', 'Thriller'] },
  { pattern: /only\s*murders/i, genres: ['Crime', 'Mystery'] },
  { pattern: /ncis/i, genres: ['Action', 'Crime', 'Mystery'] },
  { pattern: /law\s*(&|and)\s*order/i, genres: ['Crime', 'Mystery'] },
  { pattern: /chicago\s*p\.?d/i, genres: ['Action', 'Crime'] },
  { pattern: /fbi/i, genres: ['Action', 'Crime'] },
  { pattern: /the\s*rookie/i, genres: ['Action', 'Crime'] },
  { pattern: /tracker/i, genres: ['Action', 'Crime'] },
  { pattern: /high\s*potential/i, genres: ['Crime', 'Mystery'] },
  { pattern: /matlock/i, genres: ['Crime', 'Mystery'] },
  { pattern: /the\s*night\s*agent/i, genres: ['Action', 'Thriller'] },
  { pattern: /the\s*terminal\s*list/i, genres: ['Action', 'Thriller'] },
  { pattern: /special\s*ops/i, genres: ['Action', 'Thriller'] },
  { pattern: /lioness/i, genres: ['Action', 'Thriller'] },
  { pattern: /citadel/i, genres: ['Action', 'Thriller'] },
  { pattern: /daredevil/i, genres: ['Action', 'Crime'] },
  { pattern: /the\s*old\s*man/i, genres: ['Action', 'Thriller'] },
  { pattern: /tokyo\s*vice/i, genres: ['Crime', 'Thriller'] },
  { pattern: /presumed\s*innocent/i, genres: ['Crime', 'Mystery', 'Thriller'] },
  { pattern: /the\s*agency/i, genres: ['Thriller'] },
  { pattern: /the\s*diplomat/i, genres: ['Thriller'] },
  { pattern: /cobra\s*kai/i, genres: ['Action'] },
  { pattern: /yellowjackets/i, genres: ['Mystery', 'Thriller'] },
  { pattern: /shogun/i, genres: ['Adventure', 'Drama'] },
  { pattern: /black\s*rabbit/i, genres: ['Crime'] },
  { pattern: /zero\s*day/i, genres: ['Thriller'] },
  { pattern: /bad\s*monkey/i, genres: ['Crime', 'Mystery'] },
  { pattern: /the\s*blacklist/i, genres: ['Crime', 'Mystery', 'Action'] },
  { pattern: /blue\s*bloods/i, genres: ['Crime', 'Mystery'] },
  { pattern: /swat\b/i, genres: ['Action', 'Crime'] },
  { pattern: /9-1-1/i, genres: ['Action'] },
  { pattern: /csi/i, genres: ['Crime', 'Mystery'] },
  { pattern: /criminal\s*minds/i, genres: ['Crime', 'Mystery', 'Thriller'] },
  { pattern: /homicide/i, genres: ['Crime', 'Mystery'] },
  { pattern: /murder/i, genres: ['Crime', 'Mystery'] },
  { pattern: /detective/i, genres: ['Crime', 'Mystery'] }
];

const tvSeriesGenreCache = new Map<string, { eligible: boolean; genres: string[]; name: string; image?: string; imdb_code?: string }>();

async function detectTvSeriesGenres(params: {
  title: string;
  imdb_id?: string;
}): Promise<{ eligible: boolean; genres: string[]; image?: string; imdb_code?: string }> {
  const { title, imdb_id } = params;
  const cleanTitle = extractShowTitleFromRelease(title);
  const cacheKey = (imdb_id && imdb_id !== '0') ? `tt${imdb_id}` : cleanTitle.toLowerCase();

  // 1. In-memory cache check
  const cached = tvSeriesGenreCache.get(cacheKey);
  if (cached) {
    return { eligible: cached.eligible, genres: cached.genres, image: cached.image, imdb_code: cached.imdb_code };
  }

  // 2. Known exclusion check (unless also explicitly in known approved)
  const isExcluded = KNOWN_TV_EXCLUSIONS.some((re) => re.test(title) || re.test(cleanTitle));
  const isApprovedFast = KNOWN_TV_APPROVED.find((k) => k.pattern.test(title) || k.pattern.test(cleanTitle));

  if (isExcluded && !isApprovedFast) {
    tvSeriesGenreCache.set(cacheKey, { eligible: false, genres: [], name: cleanTitle });
    return { eligible: false, genres: [] };
  }

  if (isApprovedFast) {
    tvSeriesGenreCache.set(cacheKey, { eligible: true, genres: isApprovedFast.genres, name: cleanTitle });
    return { eligible: true, genres: isApprovedFast.genres };
  }

  // 3. Dynamic lookup via TVmaze
  try {
    let show: any = null;
    if (imdb_id && imdb_id !== '0' && /^tt?\d{5,9}$/i.test(imdb_id)) {
      const code = imdb_id.startsWith('tt') ? imdb_id : `tt${imdb_id}`;
      const res = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${code}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(3500)
      });
      if (res.ok) {
        show = await res.json();
      }
    }

    if (!show && cleanTitle && cleanTitle.length >= 2) {
      const res = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanTitle)}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(3500)
      });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list) && list.length > 0) {
          show = list[0].show;
        }
      }
    }

    if (show) {
      const rawGenres: string[] = Array.isArray(show.genres) ? show.genres : [];
      const approvedList = rawGenres.filter((g: string) => APPROVED_TV_GENRES.has(g.toLowerCase()));
      const showImage = show.image?.medium || show.image?.original || undefined;
      const showImdbCode = typeof show.externals?.imdb === 'string' && /^tt\d{5,9}$/i.test(show.externals.imdb)
        ? show.externals.imdb
        : undefined;

      if (approvedList.length === 0) {
        tvSeriesGenreCache.set(cacheKey, { eligible: false, genres: rawGenres, name: show.name || cleanTitle, image: showImage, imdb_code: showImdbCode });
        return { eligible: false, genres: rawGenres, imdb_code: showImdbCode };
      }

      tvSeriesGenreCache.set(cacheKey, { eligible: true, genres: approvedList, name: show.name || cleanTitle, image: showImage, imdb_code: showImdbCode });
      return { eligible: true, genres: approvedList, image: showImage, imdb_code: showImdbCode };
    }
  } catch (err) {
    // Graceful fallback
  }

  // 4. Fallback heuristics for crime/action/thriller keywords
  const crimeActionKeywords = /\b(murder|crime|homicide|detective|forensic|police|investigation|mystery|thriller|fbi|swat|espionage|killer|assassin|special ops|chase|heist)\b/i;
  if (crimeActionKeywords.test(title) || crimeActionKeywords.test(cleanTitle)) {
    const genres = ['Crime', 'Mystery'];
    tvSeriesGenreCache.set(cacheKey, { eligible: true, genres, name: cleanTitle });
    return { eligible: true, genres };
  }

  // Default: exclude unverified shows to prevent unwanted content leaking
  tvSeriesGenreCache.set(cacheKey, { eligible: false, genres: [], name: cleanTitle });
  return { eligible: false, genres: [] };
}

let latestEligibleReleasesCache: {
  timestamp: number;
  releases: any[];
  sourceLimited: boolean;
  usedFallback?: boolean;
} | null = null;
let latestEligibleReleasesPromise: Promise<any[]> | null = null;

const EZTV_SOURCE_PAGE_SIZE = 100;
const EZTV_SOURCE_PAGE_BATCH_SIZE = 4;
const EZTV_MAX_SOURCE_PAGES = process.env.VERCEL ? 4 : 12;
const TVMAZE_LOOKUP_CONCURRENCY = 16;
const LATEST_RELEASES_CACHE_TTL_MS = 30 * 60 * 1000;

function getEztvReleaseTimestampMs(torrent: any): number {
  const timestamp = Number(torrent.date_released_unix);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp * 1000 : 0;
}

async function buildLatestEligibleReleases(): Promise<{ releases: any[]; sourceLimited: boolean; usedFallback: boolean }> {
  const rawTorrents: any[] = [];
  const seenIds = new Set<string>();
  let sourceLimited = false;
  let usedFallback = false;
  const startedAt = Date.now();
  const maxCrawlMs = process.env.VERCEL ? 4500 : 12000;

  // Fetch bounded page batches with allSettled so partial mirror timeouts never discard succeeded pages
  for (let firstPage = 1; ; firstPage += EZTV_SOURCE_PAGE_BATCH_SIZE) {
    if (firstPage > EZTV_MAX_SOURCE_PAGES || Date.now() - startedAt > maxCrawlMs) {
      sourceLimited = true;
      break;
    }

    const batchSize = Math.min(EZTV_SOURCE_PAGE_BATCH_SIZE, EZTV_MAX_SOURCE_PAGES - firstPage + 1);
    const settledResponses = await Promise.allSettled(
      Array.from({ length: batchSize }, (_, offset) =>
        fetchEztvFromMirrors({
          limit: String(EZTV_SOURCE_PAGE_SIZE),
          page: String(firstPage + offset)
        })
      )
    );
    let sourceExhausted = false;
    let fulfilledCount = 0;

    for (let offset = 0; offset < settledResponses.length; offset++) {
      const settled = settledResponses[offset];
      if (settled.status !== 'fulfilled') continue;
      fulfilledCount++;

      const sourcePage = firstPage + offset;
      const response = settled.value;
      const actualPage = Number(response?.page);
      if (Number.isFinite(actualPage) && actualPage < sourcePage) {
        sourceLimited = true;
        sourceExhausted = true;
        break;
      }

      const pageTorrents: any[] = Array.isArray(response?.torrents) ? response.torrents : [];
      if (pageTorrents.length === 0) {
        sourceExhausted = true;
        break;
      }

      let newReleaseCount = 0;
      for (const torrent of pageTorrents) {
        const releaseAt = getEztvReleaseTimestampMs(torrent);
        if (releaseAt <= 0) {
          continue;
        }

        const key = String(torrent.id || torrent.hash || torrent.title);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          newReleaseCount++;
          rawTorrents.push(torrent);
        }
      }

      const reportedTotal = Number(response.torrents_count);
      if (Number.isFinite(reportedTotal) && reportedTotal > 0 &&
        sourcePage * EZTV_SOURCE_PAGE_SIZE >= reportedTotal) {
        sourceExhausted = true;
        break;
      }
      if (newReleaseCount === 0) {
        sourceLimited = true;
        sourceExhausted = true;
        break;
      }
    }

    if (fulfilledCount === 0 || sourceExhausted) break;
  }

  // Fallback to multi-tracker Knaben TV feed when EZTV mirrors are unreachable/timed out
  if (rawTorrents.length === 0) {
    try {
      const knabenLatest = await fetchKnabenLatestTvReleases();
      for (const torrent of knabenLatest) {
        const key = String(torrent.hash || torrent.id || torrent.title);
        if (!seenIds.has(key)) {
          seenIds.add(key);
          rawTorrents.push(torrent);
        }
      }
      if (rawTorrents.length > 0) {
        usedFallback = true;
        sourceLimited = false;
      }
    } catch {
      // ignore fallback errors gracefully
    }
  }

  const showsByKey = new Map<string, { cleanTitle: string; torrent: any }>();
  for (const torrent of rawTorrents) {
    const cleanTitle = extractShowTitleFromRelease(torrent.title);
    const key = (torrent.imdb_id && torrent.imdb_id !== '0')
      ? `tt${torrent.imdb_id}`
      : cleanTitle.toLowerCase();
    if (!showsByKey.has(key)) showsByKey.set(key, { cleanTitle, torrent });
  }

  const showEntries = Array.from(showsByKey.entries());
  const genreByShow = new Map<string, { eligible: boolean; genres: string[]; image?: string; imdb_code?: string }>();
  let nextShowIndex = 0;
  const lookupWorkers = Math.min(TVMAZE_LOOKUP_CONCURRENCY, showEntries.length);
  await Promise.all(Array.from({ length: lookupWorkers }, async () => {
    while (nextShowIndex < showEntries.length) {
      const [key, show] = showEntries[nextShowIndex++];
      genreByShow.set(key, await detectTvSeriesGenres({
        title: show.torrent.title,
        imdb_id: show.torrent.imdb_id
      }));
    }
  }));

  const eligible: any[] = [];
  for (const torrent of rawTorrents) {
    const cleanTitle = extractShowTitleFromRelease(torrent.title);
    const key = (torrent.imdb_id && torrent.imdb_id !== '0')
      ? `tt${torrent.imdb_id}`
      : cleanTitle.toLowerCase();
    const genreInfo = genreByShow.get(key);
    if (!genreInfo) continue;
    if (genreInfo.eligible) {
      const resolvedImdbDigits = (torrent.imdb_id && torrent.imdb_id !== '0')
        ? String(torrent.imdb_id).replace(/^tt/i, '')
        : (genreInfo.imdb_code ? genreInfo.imdb_code.replace(/^tt/i, '') : '0');
      const imdb = resolvedImdbDigits !== '0' ? `tt${resolvedImdbDigits}` : '';
      const posterUrl = genreInfo.image || (imdb
        ? `/api/poster?imdb=${imdb}&size=small`
        : (cleanTitle ? `/api/poster?title=${encodeURIComponent(cleanTitle)}&type=tv&size=small` : undefined));

      eligible.push({
        ...torrent,
        imdb_id: resolvedImdbDigits,
        clean_title: cleanTitle,
        genres: genreInfo.genres,
        image: genreInfo.image,
        poster_url: posterUrl
      });
    }
  }

  eligible.sort((a, b) => getEztvReleaseTimestampMs(b) - getEztvReleaseTimestampMs(a));
  return { releases: eligible, sourceLimited, usedFallback };
}

function refreshLatestEligibleReleases(): Promise<any[]> {
  if (!latestEligibleReleasesPromise) {
    latestEligibleReleasesPromise = buildLatestEligibleReleases()
      .then((result) => {
        if (result.releases.length > 0 || !latestEligibleReleasesCache) {
          latestEligibleReleasesCache = {
            timestamp: result.releases.length > 0 ? Date.now() : Date.now() - LATEST_RELEASES_CACHE_TTL_MS + 30 * 1000,
            releases: result.releases,
            sourceLimited: result.sourceLimited,
            usedFallback: result.usedFallback
          };
        }
        return result.releases;
      })
      .finally(() => {
        latestEligibleReleasesPromise = null;
      });
  }
  return latestEligibleReleasesPromise;
}

async function getLatestEligibleReleases(): Promise<any[]> {
  const now = Date.now();
  if (latestEligibleReleasesCache &&
    now - latestEligibleReleasesCache.timestamp < LATEST_RELEASES_CACHE_TTL_MS) {
    return latestEligibleReleasesCache.releases;
  }

  if (latestEligibleReleasesCache && latestEligibleReleasesCache.releases.length > 0) {
    void refreshLatestEligibleReleases().catch((err) => {
      console.warn('Unable to refresh latest TV releases cache:', err?.message || err);
    });
    return latestEligibleReleasesCache.releases;
  }

  return refreshLatestEligibleReleases();
}

async function fetchFilteredLatestReleases(params: {
  page: number;
  limit: number;
  genre?: string;
}): Promise<{ torrents: any[]; torrents_count: number; page: number; limit: number; message?: string }> {
  const { page, limit, genre } = params;
  let releases: any[] = [];
  try {
    releases = await getLatestEligibleReleases();
  } catch (err: any) {
    console.warn('Latest filtered releases fallback notice:', err?.message || err);
    releases = latestEligibleReleasesCache?.releases || [];
  }

  let pool = releases;

  // Filter by the requested genre when one is selected.
  if (genre && genre !== 'All') {
    const target = genre.toLowerCase();
    pool = pool.filter((t: any) =>
      Array.isArray(t.genres) && t.genres.some((g: string) => g.toLowerCase() === target)
    );
  }

  const totalCount = pool.length;
  const startIndex = (page - 1) * limit;
  const paged = pool.slice(startIndex, startIndex + limit);

  return {
    torrents: paged,
    torrents_count: totalCount,
    page,
    limit,
    message: (!latestEligibleReleasesCache?.usedFallback && latestEligibleReleasesCache?.sourceLimited)
      ? 'EZTV limits its browse feed to 100 pages, so releases beyond the upstream feed limit may be unavailable.'
      : undefined
  };
}

app.get(['/api/eztv', '/api/eztv/torrents', '/api/eztv/get-torrents'], async (req, res) => {
  try {
    const rawImdb = typeof req.query.imdb_id === 'string' ? req.query.imdb_id.trim() : '';
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : (typeof req.query.query === 'string' ? req.query.query.trim() : '');
    const genreParam = typeof req.query.genre === 'string' ? req.query.genre.trim() : 'All';
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));

    // Case 1: Browsing latest episode releases (when no specific search or IMDb ID is queried)
    // Browse all supported TV genres by default, with optional genre filtering.
    if (!rawImdb && !rawSearch) {
      const filteredResult = await fetchFilteredLatestReleases({
        page,
        limit,
        genre: genreParam
      });

      res.set('Cache-Control', 'public, max-age=180, stale-while-revalidate=1800');
      return res.json({
        status: 'ok',
        imdb_id: null,
        resolved_title: null,
        show_meta: null,
        torrents_count: filteredResult.torrents_count,
        limit: filteredResult.limit,
        page: filteredResult.page,
        message: filteredResult.message,
        torrents: filteredResult.torrents
      });
    }

    let effectiveImdbId = '';
    let resolvedTitle = '';
    let showMeta: ShowSearchResult | null = null;
    let searchParsing: { cleanedTitle: string; season?: number; episode?: number } | null = null;

    if (rawImdb) {
      effectiveImdbId = rawImdb.replace(/^tt/i, '').trim();
      if (effectiveImdbId) {
        showMeta = await resolveTvShowByImdb(effectiveImdbId);
        if (showMeta) resolvedTitle = showMeta.name;
      }
    } else if (rawSearch) {
      if (/^tt\d{5,9}$/i.test(rawSearch)) {
        effectiveImdbId = rawSearch.replace(/^tt/i, '');
        showMeta = await resolveTvShowByImdb(effectiveImdbId);
        if (showMeta) resolvedTitle = showMeta.name;
      } else if (/^\d{6,8}$/.test(rawSearch)) {
        effectiveImdbId = rawSearch;
        showMeta = await resolveTvShowByImdb(effectiveImdbId);
        if (showMeta) resolvedTitle = showMeta.name;
      } else {
        searchParsing = extractShowSearch(rawSearch);
        showMeta = await resolveTvShowByTitle(rawSearch);
        if (showMeta) {
          effectiveImdbId = showMeta.imdb_id;
          resolvedTitle = showMeta.name;
        }
      }
    }

    // CRITICAL: If a search was requested by user, but NO show/imdb_id was resolved:
    // DO NOT return random latest releases! Return an empty result with a clear message!
    if (rawSearch && !effectiveImdbId) {
      return res.json({
        status: 'ok',
        imdb_id: null,
        resolved_title: null,
        show_meta: null,
        torrents_count: 0,
        limit,
        page,
        torrents: [],
        message: `No television series found matching "${rawSearch}". Try searching with show title (e.g. Breaking Bad) or IMDb ID (e.g. tt0903747).`
      });
    }

    const expectedShowName = showMeta?.name || resolvedTitle || searchParsing?.cleanedTitle || '';
    const mergedPoolCacheKey = `merged_tv_pool:${effectiveImdbId || expectedShowName.toLowerCase()}:${searchParsing?.season || ''}:${searchParsing?.episode || ''}`;
    const cachedMergedPool = cache.get(mergedPoolCacheKey);

    let torrents: any[] = [];
    let totalCount = 0;

    if (cachedMergedPool && Date.now() - cachedMergedPool.timestamp < 15 * 60 * 1000) {
      const pool: any[] = cachedMergedPool.data;
      totalCount = pool.length;
      const startIdx = (page - 1) * limit;
      torrents = pool.slice(startIdx, startIdx + limit);
    } else {
      const upstreamParams: Record<string, string> = {
        page: String(page),
        limit: String(limit)
      };

      if (effectiveImdbId) {
        upstreamParams.imdb_id = effectiveImdbId;
      }

      let result: any = { torrents: [], torrents_count: 0 };
      try {
        result = await fetchEztvFromMirrors(upstreamParams);
      } catch {
        result = { torrents: [], torrents_count: 0 };
      }

      const rawEztvTorrents = Array.isArray(result.torrents) ? result.torrents : [];
      // Filter out mis-tagged EZTV torrents (e.g., "Breaking Brad" under Breaking Bad's IMDb ID)
      let validEztvTorrents = expectedShowName
        ? rawEztvTorrents.filter((t: any) => doesReleaseMatchShowTitle(t.title, expectedShowName))
        : rawEztvTorrents;

      // If season filter was extracted from the search query (e.g. "Breaking Bad S02")
      if (searchParsing?.season !== undefined && validEztvTorrents.length > 0) {
        const sStr = String(searchParsing.season);
        validEztvTorrents = validEztvTorrents.filter(
          (t: any) => String(t.season) === sStr || (t.title && new RegExp(`[\\b_\\.]S0?${sStr}(?:E\\d+|[\\b_\\.])`, 'i').test(t.title))
        );
      }

      const eztvWasMismatched = rawEztvTorrents.length > 0 && validEztvTorrents.length === 0;
      const eztvReportedCount = eztvWasMismatched
        ? 0
        : (rawEztvTorrents.length < limit
          ? validEztvTorrents.length
          : Number(result.torrents_count || validEztvTorrents.length));

      // Trigger Knaben multi-tracker enrichment when EZTV has 0/few valid matches or missing season results
      const shouldUseKnabenFallback =
        Boolean(expectedShowName) &&
        ((page === 1 && (validEztvTorrents.length < 20 || eztvWasMismatched)) ||
          (searchParsing?.season !== undefined && validEztvTorrents.length === 0));

      if (shouldUseKnabenFallback) {
        const knabenTorrents = await fetchKnabenTvReleases({
          showName: expectedShowName,
          imdbDigits: effectiveImdbId,
          season: searchParsing?.season,
          episode: searchParsing?.episode,
          tvmazeId: showMeta?.id
        });

        const seenHashes = new Set<string>();
        const mergedPool: any[] = [];

        for (const t of validEztvTorrents) {
          const hk = String(t.hash || t.id || t.title).toLowerCase();
          if (!seenHashes.has(hk)) {
            seenHashes.add(hk);
            mergedPool.push(t);
          }
        }
        for (const t of knabenTorrents) {
          const hk = String(t.hash || t.id || t.title).toLowerCase();
          if (!seenHashes.has(hk)) {
            seenHashes.add(hk);
            mergedPool.push(t);
          }
        }

        if (mergedPool.length > 0) {
          cache.set(mergedPoolCacheKey, { timestamp: Date.now(), data: mergedPool });
          totalCount = mergedPool.length;
          const startIdx = (page - 1) * limit;
          torrents = mergedPool.slice(startIdx, startIdx + limit);
        } else {
          torrents = validEztvTorrents;
          totalCount = eztvReportedCount;
        }
      } else {
        torrents = validEztvTorrents;
        totalCount = eztvReportedCount;
      }
    }

    if (showMeta && !showMeta.image) {
      const posterData = await resolveOfficialPoster({ imdb: showMeta.imdb_code, title: showMeta.name, type: 'tv' });
      if (posterData?.poster) {
        showMeta.image = posterData.poster;
      }
    }

    const enrichedTorrents = torrents.map((t: any) => {
      const showTitle = extractShowTitleFromRelease(t.title);
      const imdb = (t.imdb_id && t.imdb_id !== '0') ? `tt${t.imdb_id}` : (showMeta?.imdb_code || '');
      const posterUrl = showMeta?.image || (imdb
        ? `/api/poster?imdb=${imdb}&size=small`
        : (showTitle ? `/api/poster?title=${encodeURIComponent(showTitle)}&type=tv&size=small` : undefined));
      return {
        ...t,
        clean_title: showTitle,
        image: showMeta?.image,
        poster_url: posterUrl
      };
    });

    res.set('Cache-Control', 'public, max-age=180, stale-while-revalidate=1800');
    return res.json({
      status: 'ok',
      imdb_id: effectiveImdbId || null,
      resolved_title: resolvedTitle || (showMeta ? showMeta.name : null),
      show_meta: showMeta || null,
      torrents_count: totalCount,
      limit,
      page,
      torrents: enrichedTorrents
    });
  } catch (err: any) {
    return res.status(500).json({
      status: 'error',
      status_message: err.message || 'Failed to fetch from EZTV API'
    });
  }
});


app.get('/api/movies/filmography', async (req, res) => {
  const personName = typeof req.query.name === 'string' ? req.query.name.trim() : '';
  const role = typeof req.query.role === 'string' ? req.query.role : 'cast';
  if (!personName) {
    return res.status(400).json({ status: 'error', status_message: 'Person name is required' });
  }

  const cacheKey = `filmography:${personName.toLowerCase()}:${role}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 24 * 60 * 60 * 1000) {
    return res.json(cached.data);
  }

  try {
    let imdbIds: string[] = [];

    // 1. Resolve person name via Wikidata Entity Search
    try {
      const searchUrl = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(personName)}&type=item&language=en&limit=3&format=json`;
      const searchRes = await fetch(searchUrl, {
        headers: {
          'User-Agent': 'CineVault/1.0 (https://cinevault.app; contact@cinevault.app)',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(6000)
      });

      if (searchRes.ok) {
        const searchData: any = await searchRes.json();
        const qid = searchData.search?.[0]?.id;

        if (qid) {
          // 2. Query Wikidata SPARQL for movies with IMDb IDs
          const sparql = `SELECT DISTINCT ?movieLabel ?imdb ?year WHERE { VALUES ?prop { wdt:P161 wdt:P57 wdt:P725 } ?movie ?prop wd:${qid} ; wdt:P345 ?imdb . OPTIONAL { ?movie wdt:P577 ?pubDate . BIND(YEAR(?pubDate) AS ?year) } SERVICE wikibase:label { bd:serviceParam wikibase:language "en". } } ORDER BY DESC(?year) LIMIT 25`;
          const sparqlUrl = `https://query.wikidata.org/sparql?query=${encodeURIComponent(sparql)}&format=json`;
          const sparqlRes = await fetch(sparqlUrl, {
            headers: {
              'User-Agent': 'CineVault/1.0 (https://cinevault.app; contact@cinevault.app)',
              'Accept': 'application/sparql-results+json'
            },
            signal: AbortSignal.timeout(8000)
          });

          if (sparqlRes.ok) {
            const sparqlData: any = await sparqlRes.json();
            const bindings = sparqlData.results?.bindings || [];
            const seen = new Set<string>();
            for (const b of bindings) {
              const imdbVal = b.imdb?.value;
              if (imdbVal && /^tt\d+$/.test(imdbVal) && !seen.has(imdbVal)) {
                seen.add(imdbVal);
                imdbIds.push(imdbVal);
              }
            }
          }
        }
      }
    } catch {
      // Graceful fallback to direct catalog index search when Wikidata times out or is temporarily slow
    }

    const movies: any[] = [];
    const seenMovieIds = new Set<number>();

    // 3. Look up titles in CineVault mirror index by IMDb IDs
    if (imdbIds.length > 0) {
      const fetchMovieByImdb = async (imdbId: string) => {
        try {
          const res: any = await fetchFromApi('list_movies.json', { query_term: imdbId, limit: 1 });
          return res?.data?.movies?.[0] || null;
        } catch {
          return null;
        }
      };

      // Query the top 18 IMDb titles concurrently
      const movieResults = await Promise.all(imdbIds.slice(0, 18).map(fetchMovieByImdb));
      for (const m of movieResults) {
        if (m && !seenMovieIds.has(m.id)) {
          seenMovieIds.add(m.id);
          movies.push(m);
        }
      }
    }

    // 4. Fallback or supplemental: Query direct search on movie catalog
    if (movies.length < 8) {
      try {
        const directRes: any = await fetchFromApi('list_movies.json', { query_term: personName, limit: 20 });
        const directMovies = directRes?.data?.movies || [];
        for (const m of directMovies) {
          if (!seenMovieIds.has(m.id)) {
            seenMovieIds.add(m.id);
            movies.push(m);
          }
        }
      } catch {}
    }

    const payload = {
      status: 'ok',
      status_message: 'Query was successful',
      data: {
        person: personName,
        movie_count: movies.length,
        movies
      }
    };

    cache.set(cacheKey, { timestamp: Date.now(), data: payload });
    res.set('Cache-Control', 'public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400');
    res.json(payload);
  } catch (err: any) {
    // If upstream failure, attempt fallback direct search
    try {
      const fallbackRes = await fetchFromApi('list_movies.json', { query_term: personName, limit: 20 });
      return res.json(fallbackRes);
    } catch {
      res.status(500).json({ status: 'error', status_message: err.message || 'Filmography unavailable' });
    }
  }
});

// ==========================================
// Tamper-Proof Atomic Visitor Tracker (Upstash Redis)
// Server-signed HttpOnly cookies • Redis Lua atomic transaction • Zero client trust
// ==========================================
const VISITOR_COOKIE_NAME = 'cv_vtoken';
const SIGNING_SECRET = process.env.VISITOR_SIGNING_SECRET || process.env.UPSTASH_REDIS_REST_TOKEN || 'cinevault_secure_signing_salt_2026';
const SESSION_TTL_SECONDS = 1800; // 30-minute rolling session window

// In-memory rate limiting and bot filtering
const ipRateLimitMap = new Map<string, { count: number; resetTime: number }>();

function isBotUserAgent(ua: string): boolean {
  if (!ua) return true;
  const botRegex = /bot|crawl|spider|slurp|curl|wget|python|postman|lighthouse|headless|facebookexternalhit|whatsapp|telegram|discordbot|bingbot|googlebot/i;
  return botRegex.test(ua);
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = ipRateLimitMap.get(ip);
  if (!entry || now > entry.resetTime) {
    ipRateLimitMap.set(ip, { count: 1, resetTime: now + 60000 });
    return true;
  }
  if (entry.count >= 20) {
    return false; // Max 20 record requests per minute per IP
  }
  entry.count += 1;
  return true;
}

// Clean up stale rate limits every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipRateLimitMap.entries()) {
    if (now > entry.resetTime) ipRateLimitMap.delete(ip);
  }
}, 300000);

function signVisitorId(id: string): string {
  const hmac = crypto.createHmac('sha256', SIGNING_SECRET).update(id).digest('hex').substring(0, 24);
  return `${id}.${hmac}`;
}

function verifyVisitorToken(token: string): string | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [id, signature] = parts;
  if (!id || !signature || !/^cv_[a-zA-Z0-9_-]{12,64}$/.test(id)) return null;

  const expectedHmac = crypto.createHmac('sha256', SIGNING_SECRET).update(id).digest('hex').substring(0, 24);
  const sigBuf = Buffer.from(signature, 'utf-8');
  const expBuf = Buffer.from(expectedHmac, 'utf-8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  return id;
}

function parseCookies(req: express.Request): Record<string, string> {
  const header = req.headers.cookie;
  if (!header) return {};
  const cookies: Record<string, string> = {};
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx > 0) {
      const key = pair.substring(0, idx).trim();
      const val = pair.substring(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  });
  return cookies;
}

function setVisitorCookie(req: express.Request, res: express.Response, signedToken: string) {
  // Max-age: 2 years (63072000s)
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const cookieParts = [
    `${VISITOR_COOKIE_NAME}=${encodeURIComponent(signedToken)}`,
    'Path=/',
    'Max-Age=63072000',
    'HttpOnly',
    'SameSite=Lax'
  ];
  if (isHttps) {
    cookieParts.push('Secure');
  }
  res.setHeader('Set-Cookie', cookieParts.join('; '));
}

// Atomic Redis Lua script
const ATOMIC_RECORD_LUA = `
local vid = ARGV[1]
local session_ttl = tonumber(ARGV[2])
local session_key = "cinevault:session:" .. vid

local is_new_visitor = redis.call("SADD", "cinevault:visitors:unique", vid)
local is_new_session = redis.call("SET", session_key, "1", "EX", session_ttl, "NX")

if is_new_session then
  redis.call("INCR", "cinevault:visitors:total")
end

local count = redis.call("SCARD", "cinevault:visitors:unique")
local total = redis.call("GET", "cinevault:visitors:total")

return { tostring(count), tostring(total or count), tostring(is_new_visitor), is_new_session and "1" or "0" }
`;

async function executeRedisAtomicRecord(
  visitorId: string
): Promise<{ count: number; totalVisits: number; isNewVisitor: boolean; isNewSession: boolean } | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        'EVAL',
        ATOMIC_RECORD_LUA,
        0,
        visitorId,
        String(SESSION_TTL_SECONDS),
      ]),
      signal: AbortSignal.timeout(4000),
    });

    if (!res.ok) {
      console.warn('Redis EVAL non-200 status:', res.status);
      return null;
    }

    const data: any = await res.json();
    if (data.error || !Array.isArray(data.result) || data.result.length < 4) {
      console.warn('Redis Lua script error:', data.error);
      return null;
    }

    const count = parseInt(data.result[0], 10) || 0;
    const totalVisits = parseInt(data.result[1], 10) || count;
    const isNewVisitor = data.result[2] === '1';
    const isNewSession = data.result[3] === '1';

    return { count, totalVisits, isNewVisitor, isNewSession };
  } catch (err) {
    console.warn('Redis atomic visitor transaction error:', err);
    return null;
  }
}

async function queryRedisReadOnly(): Promise<{ count: number; totalVisits: number } | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;

  try {
    const res = await fetch(`${url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        ['SCARD', 'cinevault:visitors:unique'],
        ['GET', 'cinevault:visitors:total'],
      ]),
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) return null;
    const data: any = await res.json();
    const count = typeof data[0]?.result === 'number' ? data[0].result : 0;
    const rawTotal = parseInt(data[1]?.result || '0', 10);
    const totalVisits = Number.isFinite(rawTotal) ? Math.max(rawTotal, count) : count;
    return { count, totalVisits };
  } catch (err) {
    console.warn('Redis read-only visitor query error:', err);
    return null;
  }
}

// Local in-memory fallback ONLY for local development without Redis credentials
let localDevUnique = new Set<string>();
let localDevTotal = 0;

app.get('/api/visitors/count', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const redisData = await queryRedisReadOnly();
  if (redisData) {
    return res.json({
      status: 'ok',
      count: redisData.count,
      totalVisits: redisData.totalVisits,
      source: 'redis-atomic',
      timestamp: Date.now(),
    });
  }

  // Graceful in-memory fallback if Redis is unconfigured or unavailable
  return res.json({
    status: 'ok',
    count: Math.max(localDevUnique.size, 1),
    totalVisits: Math.max(localDevTotal, localDevUnique.size, 1),
    source: 'in-memory',
    timestamp: Date.now(),
  });
});

app.post('/api/visitors/record', async (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  const userAgent = req.headers['user-agent'] || '';
  const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';

  // 1. Bot & crawler filtering
  if (isBotUserAgent(userAgent)) {
    return res.status(403).json({ status: 'ignored', message: 'Automated crawler requests are not counted' });
  }

  // 2. IP-based rate limiting
  if (!checkRateLimit(clientIp)) {
    return res.status(429).json({ status: 'rate_limited', message: 'Too many requests. Please slow down.' });
  }

  // 3. Authenticate or mint signed HttpOnly visitor token
  const cookies = parseCookies(req);
  const existingToken = cookies[VISITOR_COOKIE_NAME];
  let visitorId = verifyVisitorToken(existingToken);
  let isFreshCookie = false;

  if (!visitorId) {
    // Mint new server-generated cryptographically random identifier
    const entropy = crypto.randomBytes(16).toString('hex');
    const timeTag = Date.now().toString(36);
    visitorId = `cv_${timeTag}_${entropy}`;
    const signed = signVisitorId(visitorId);
    setVisitorCookie(req, res, signed);
    isFreshCookie = true;
  }

  // 4. Atomic Redis Execution
  const redisResult = await executeRedisAtomicRecord(visitorId);
  if (redisResult) {
    return res.json({
      status: 'ok',
      count: redisResult.count,
      totalVisits: redisResult.totalVisits,
      isNewVisitor: redisResult.isNewVisitor,
      isNewSession: redisResult.isNewSession,
      cookieIssued: isFreshCookie,
      source: 'redis-atomic',
      timestamp: Date.now(),
    });
  }

  // 5. In-memory fallback if Redis is unconfigured or unreachable
  const isNewVisitor = !localDevUnique.has(visitorId);
  localDevUnique.add(visitorId);
  localDevTotal += 1;

  return res.json({
    status: 'ok',
    count: localDevUnique.size,
    totalVisits: localDevTotal,
    isNewVisitor,
    isNewSession: true,
    cookieIssued: isFreshCookie,
    source: 'in-memory',
    timestamp: Date.now(),
  });
});

// SEO & Crawler Directives
app.get('/robots.txt', (req, res) => {
  const robotsPath = path.resolve(process.cwd(), 'public/robots.txt');
  if (fs.existsSync(robotsPath)) {
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, must-revalidate',
    });
    return res.sendFile(robotsPath);
  }
  res.status(404).end();
});

app.get(['/llms.txt', '/llms-full.txt'], (req, res) => {
  const fileName = req.path.includes('llms-full') ? 'llms-full.txt' : 'llms.txt';
  const filePath = path.resolve(process.cwd(), `public/${fileName}`);
  if (fs.existsSync(filePath)) {
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600, must-revalidate',
    });
    return res.sendFile(filePath);
  }
  res.status(404).end();
});

app.get('/sitemap.xml', (req, res) => {
  const candidates = [
    path.resolve(process.cwd(), 'public/sitemap.xml'),
    path.join(detectedDistPath, 'sitemap.xml')
  ];
  for (const sitemapPath of candidates) {
    if (fs.existsSync(sitemapPath)) {
      res.set({
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600, s-maxage=43200, stale-while-revalidate=86400',
      });
      return res.sendFile(sitemapPath);
    }
  }
  res.status(404).end();
});

// Serve IndexNow verification key files directly
for (const key of getIndexNowKeyFiles()) {
  app.get(`/${key}.txt`, (req, res) => {
    const keyPath = path.resolve(process.cwd(), `public/${key}.txt`);
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=86400',
    });
    if (fs.existsSync(keyPath)) {
      return res.sendFile(keyPath);
    }
    return res.status(200).send(key);
  });
}

app.get('/og-image.jpg', (req, res) => {
  const ogPath = path.resolve(process.cwd(), 'public/og-image.jpg');
  if (fs.existsSync(ogPath)) {
    res.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'public, max-age=2592000, immutable',
      'Access-Control-Allow-Origin': '*'
    });
    return res.sendFile(ogPath);
  }
  res.status(404).end();
});

app.get('/ads.txt', (req, res) => {
  res.redirect(301, 'https://srv.adstxtmanager.com/85131/moviesandseries.xyz');
});

app.get('/favicon.ico', (req, res) => {
  const favPath = path.resolve(detectedDistPath, 'favicon.svg');
  if (fs.existsSync(favPath)) return res.redirect('/favicon.svg');
  res.status(404).end();
});

function getMergedSeriesHubList(): any[] {
  const byKey = new Map<string, any>();
  for (const s of CURATED_SERIES) {
    byKey.set(s.imdb_code.toLowerCase(), s);
  }
  if (latestEligibleReleasesCache?.releases?.length) {
    for (const rel of latestEligibleReleasesCache.releases) {
      const title = rel.clean_title || extractShowTitleFromRelease(rel.title || '');
      const imdb = rel.imdb_id && rel.imdb_id !== '0' ? `tt${String(rel.imdb_id).replace(/^tt/i, '')}` : '';
      const key = (imdb || title).toLowerCase();
      if (!title || byKey.has(key)) continue;
      byKey.set(key, {
        name: title,
        imdb_code: imdb || undefined,
        imdb_id: imdb ? imdb.replace(/^tt/i, '') : undefined,
        image: rel.image || rel.poster_url,
        genres: rel.genres || [],
        year: ''
      });
    }
  }
  return Array.from(byKey.values());
}

async function resolveSeriesForSsr(slug: string, imdbCode?: string, cleanTitle?: string): Promise<{
  show: any | null;
  apiReachable: boolean;
}> {
  const cacheKey = `ssr_series:${slug.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < 3600000) {
    return { show: cached.data, apiReachable: true };
  }

  const curatedMatch = CURATED_SERIES.find((s) =>
    (imdbCode && s.imdb_code.toLowerCase() === imdbCode.toLowerCase()) ||
    slugify(s.name) === slugify(cleanTitle || slug)
  ) || null;

  const targetImdb = imdbCode || curatedMatch?.imdb_code || '';
  const targetTitle = cleanTitle || curatedMatch?.name || '';
  let apiReachable = false;
  let tvmazeShow: any = null;

  try {
    if (targetImdb) {
      const code = targetImdb.startsWith('tt') ? targetImdb : `tt${targetImdb}`;
      const lookupRes = await fetch(`https://api.tvmaze.com/lookup/shows?imdb=${code}`, {
        headers: { 'Accept': 'application/json' },
        redirect: 'follow',
        signal: AbortSignal.timeout(2500)
      });
      if (lookupRes.ok) {
        apiReachable = true;
        tvmazeShow = await lookupRes.json();
      } else if (lookupRes.status === 404) {
        apiReachable = true;
      }
    }

    if (!tvmazeShow && targetTitle) {
      const searchRes = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(targetTitle)}`, {
        headers: { 'Accept': 'application/json' },
        signal: AbortSignal.timeout(2500)
      });
      if (searchRes.ok) {
        apiReachable = true;
        const items: any[] = await searchRes.json();
        const normalizedTarget = slugify(targetTitle);
        const exact = items.find((item) => slugify(item?.show?.name || '') === normalizedTarget);
        const picked = exact || (!targetImdb && items[0]?.show?.name && slugify(items[0].show.name).includes(normalizedTarget) ? items[0] : null);
        if (picked?.show) {
          tvmazeShow = picked.show;
        }
      }
    }
  } catch {
    // TVmaze timeout or transient network error
  }

  if (tvmazeShow && tvmazeShow.id) {
    const showId = tvmazeShow.id;
    let castList: any[] = [];
    let episodesList: any[] = [];
    try {
      const [castRes, episodesRes] = await Promise.allSettled([
        fetch(`https://api.tvmaze.com/shows/${showId}/cast`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(2000)
        }),
        fetch(`https://api.tvmaze.com/shows/${showId}/episodes`, {
          headers: { 'Accept': 'application/json' },
          signal: AbortSignal.timeout(2000)
        })
      ]);
      if (castRes.status === 'fulfilled' && castRes.value.ok) {
        const rawCast = await castRes.value.json();
        if (Array.isArray(rawCast)) castList = rawCast.slice(0, 14);
      }
      if (episodesRes.status === 'fulfilled' && episodesRes.value.ok) {
        const rawEpisodes = await episodesRes.value.json();
        if (Array.isArray(rawEpisodes)) {
          episodesList = rawEpisodes.map((e: any) => ({
            id: e.id,
            name: e.name,
            season: e.season,
            number: e.number,
            airdate: e.airdate
          }));
        }
      }
    } catch {
      // keep base show metadata
    }

    const show = {
      id: tvmazeShow.id,
      name: tvmazeShow.name,
      imdb_code: tvmazeShow.externals?.imdb || targetImdb || '',
      imdb_id: (tvmazeShow.externals?.imdb || targetImdb || '').replace(/^tt/i, ''),
      year: tvmazeShow.premiered ? tvmazeShow.premiered.slice(0, 4) : curatedMatch?.year,
      rating: tvmazeShow.rating?.average || curatedMatch?.rating,
      image: tvmazeShow.image?.original || tvmazeShow.image?.medium || curatedMatch?.image,
      backdropImage: tvmazeShow.image?.original || curatedMatch?.backdropImage || curatedMatch?.image,
      summary: tvmazeShow.summary ? tvmazeShow.summary.replace(/<[^>]*>?/gm, '').trim() : curatedMatch?.summary,
      genres: tvmazeShow.genres || curatedMatch?.genres || [],
      network: tvmazeShow.network?.name || tvmazeShow.webChannel?.name || curatedMatch?.network,
      status: tvmazeShow.status || curatedMatch?.status,
      premiered: tvmazeShow.premiered || curatedMatch?.premiered,
      ended: tvmazeShow.ended,
      language: tvmazeShow.language || curatedMatch?.language,
      cast: castList,
      episodes: episodesList
    };

    cache.set(cacheKey, { timestamp: Date.now(), data: show });
    return { show, apiReachable: true };
  }

  if (curatedMatch) {
    return { show: curatedMatch, apiReachable: true };
  }

  return { show: null, apiReachable };
}

interface SeoRenderResult {
  html: string;
  status: number;
  cacheControl: string;
  xRobotsTag?: string;
}

async function renderSeoPage(htmlTemplate: string, reqUrl: string): Promise<SeoRenderResult> {
  const parsedUrl = new URL(reqUrl, 'http://localhost');
  const pathname = parsedUrl.pathname;

  try {
    // 1. Homepage (/ or /index.html)
    if (pathname === '/' || pathname === '/index.html') {
      const cachedPopular = cache.get('list_movies.json?limit=24&sort_by=download_count') ||
        cache.get('list_movies.json?sort_by=date_added&limit=20&page=1');
      let featuredMovies: any[] = cachedPopular?.data?.data?.movies || [];

      if (featuredMovies.length === 0) {
        try {
          const raceRes = await Promise.race([
            fetchFromApi('list_movies.json', { sort_by: 'download_count', limit: '24' }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))
          ]);
          if (raceRes?.data?.movies?.length > 0) {
            featuredMovies = raceRes.data.movies;
          }
        } catch {
          // fall back cleanly
        }
      }

      if (featuredMovies.length === 0) {
        featuredMovies = FALLBACK_FEATURED_MOVIES;
      }

      const featuredSeries = getMergedSeriesHubList().slice(0, 12);
      return {
        html: buildHomepageHtml(htmlTemplate, featuredMovies, featuredSeries, featuredMovies.length),
        status: 200,
        cacheControl: 'public, max-age=0, s-maxage=1800, stale-while-revalidate=86400'
      };
    }

    // 2. Privacy Policy (/privacy-policy & /privacy -> canonical /privacy-policy)
    if (pathname === '/privacy-policy' || pathname === '/privacy') {
      return {
        html: buildPrivacyHtml(htmlTemplate),
        status: 200,
        cacheControl: 'public, max-age=0, s-maxage=86400, stale-while-revalidate=604800'
      };
    }

    // 3. Personal Watchlist (noindex)
    if (pathname === '/watchlist') {
      return {
        html: buildWatchlistHtml(htmlTemplate),
        status: 200,
        cacheControl: 'private, no-store',
        xRobotsTag: 'noindex, follow'
      };
    }

    // 4. TV Series Hub (/series or /tv)
    if (pathname === '/series' || pathname === '/tv') {
      const genre = parsedUrl.searchParams.get('genre') || undefined;
      const shows = getMergedSeriesHubList();
      return {
        html: buildSeriesHubHtml(htmlTemplate, shows, { genre }),
        status: 200,
        cacheControl: 'public, max-age=0, s-maxage=1800, stale-while-revalidate=86400'
      };
    }

    // 5. TV Series Detail (/series/:slug or /tv/:slug)
    const seriesMatch = pathname.match(/^\/(?:series|tv)\/([^/]+)\/?$/i);
    if (seriesMatch && seriesMatch[1] && seriesMatch[1].toLowerCase() !== 'search') {
      const rawSlug = decodeURIComponent(seriesMatch[1]);
      const imdbMatch = rawSlug.match(/^(tt\d+)/i);
      const imdbCode = imdbMatch ? imdbMatch[1].toLowerCase() : undefined;
      const cleanTitle = rawSlug.replace(/^(tt\d+-?)/i, '').replace(/-/g, ' ').trim();

      const { show, apiReachable } = await resolveSeriesForSsr(rawSlug, imdbCode, cleanTitle);
      if (show) {
        const canonicalSlug = getSeriesSlug(show.name, show.imdb_code || show.imdb_id);
        const related = CURATED_SERIES.filter(
          (s) => s.imdb_code.toLowerCase() !== (show.imdb_code || '').toLowerCase()
        ).slice(0, 6);
        return {
          html: buildSeriesHtml(htmlTemplate, show, related, canonicalSlug),
          status: 200,
          cacheControl: 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400'
        };
      }

      if (apiReachable) {
        return {
          html: buildNotFoundHtml(htmlTemplate, pathname),
          status: 404,
          cacheControl: 'public, max-age=0, s-maxage=300',
          xRobotsTag: 'noindex, follow'
        };
      }

      return {
        html: buildTimeoutFallbackHtml(htmlTemplate, pathname, `${cleanTitle || 'TV Series'} — CineVault By Sasuu`),
        status: 200,
        cacheControl: 'public, max-age=0, must-revalidate'
      };
    }

    // 6. Movie Detail (/movies/:slug)
    const movieMatch = pathname.match(/^\/movies\/([a-zA-Z0-9_-]+)\/?$/);
    if (movieMatch) {
      const slug = movieMatch[1].toLowerCase();
      const ssrMovieCacheKey = `ssr_movie:${slug}`;
      const cachedMovie = cache.get(ssrMovieCacheKey);
      if (cachedMovie && Date.now() - cachedMovie.timestamp < 3600000) {
        return {
          html: buildMovieHtml(htmlTemplate, cachedMovie.data.movie, cachedMovie.data.related, slug),
          status: 200,
          cacheControl: 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400'
        };
      }

      const fallbackMovie = FALLBACK_FEATURED_MOVIES.find(
        (m) => (m.slug && m.slug.toLowerCase() === slug) || getMovieSlug(m).toLowerCase() === slug
      );

      const yearMatch = slug.match(/^(.*?)-(\d{4})$/);
      const targetYear = yearMatch ? parseInt(yearMatch[2], 10) : null;
      const queryTerm = yearMatch
        ? yearMatch[1].replace(/-/g, ' ')
        : slug.replace(/-/g, ' ');

      let listData: any = null;
      let apiReachable = false;
      try {
        const seoTimeoutMs = 2800;
        const seoPromise = fetchFromApi('list_movies.json', {
          query_term: queryTerm,
          limit: '20'
        });
        const timeoutPromise = new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), seoTimeoutMs);
        });
        listData = await Promise.race([seoPromise, timeoutPromise]);
        if (listData && listData.status === 'ok') {
          apiReachable = true;
        }
      } catch {
        // upstream API unavailable
      }

      const movies: any[] = Array.isArray(listData?.data?.movies) ? listData.data.movies : [];
      let movie: any = null;
      if (movies.length > 0) {
        movie = movies.find((m) =>
          (m.slug && m.slug.toLowerCase() === slug) ||
          getMovieSlug(m).toLowerCase() === slug
        );
        if (!movie && targetYear && yearMatch) {
          movie = movies.find((m) => m.year === targetYear && slugify(m.title) === slugify(yearMatch[1]));
          if (!movie) {
            movie = movies.find((m) => m.year === targetYear);
          }
        }
        if (!movie) {
          movie = movies.find((m) => slugify(m.title) === slugify(queryTerm));
        }
      }

      if (!movie && fallbackMovie) {
        movie = fallbackMovie;
      }

      if (movie) {
        const related = (movies.length > 0 ? movies : FALLBACK_FEATURED_MOVIES)
          .filter((m) => m.id !== movie.id)
          .slice(0, 6);
        cache.set(ssrMovieCacheKey, { timestamp: Date.now(), data: { movie, related } });
        return {
          html: buildMovieHtml(htmlTemplate, movie, related, slug),
          status: 200,
          cacheControl: 'public, max-age=0, s-maxage=3600, stale-while-revalidate=86400'
        };
      }

      if (apiReachable) {
        return {
          html: buildNotFoundHtml(htmlTemplate, pathname),
          status: 404,
          cacheControl: 'public, max-age=0, s-maxage=300',
          xRobotsTag: 'noindex, follow'
        };
      }

      return {
        html: buildTimeoutFallbackHtml(htmlTemplate, pathname, `${queryTerm || 'Movie'} — CineVault By Sasuu`),
        status: 200,
        cacheControl: 'public, max-age=0, must-revalidate'
      };
    }

    // 7. Unknown route -> genuine HTTP 404 (prevents soft 404 warnings)
    return {
      html: buildNotFoundHtml(htmlTemplate, pathname),
      status: 404,
      cacheControl: 'public, max-age=0, s-maxage=300',
      xRobotsTag: 'noindex, follow'
    };
  } catch (error) {
    console.warn('Dynamic SEO render fallback:', error);
    return {
      html: htmlTemplate,
      status: 200,
      cacheControl: 'public, max-age=0, must-revalidate'
    };
  }
}

// Development vs Production Setup
async function start() {
  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    const { createServer: createViteServer } = await import('vite');
    const disableHmr = process.env.DISABLE_HMR === 'true' || Boolean(process.env.CONTROL_PLANE_PORT);
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ...(disableHmr ? { hmr: false, watch: null } : {}),
      },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    app.use('*', async (req, res) => {
      try {
        let template = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(req.originalUrl, template);
        const rendered = await renderSeoPage(template, req.originalUrl);
        if (rendered.xRobotsTag) res.setHeader('X-Robots-Tag', rendered.xRobotsTag);
        res.status(rendered.status).set({
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': rendered.cacheControl
        }).send(rendered.html);
      } catch (e: any) { res.status(500).end(e.stack); }
    });
  } else {
    app.use(express.static(detectedDistPath, { index: false }));
    app.all('*', async (req, res) => {
      try {
        if (!fs.existsSync(detectedIndexHtmlPath)) {
          return res.status(404).send('Cinema Vault: Not Found');
        }

        const template = fs.readFileSync(detectedIndexHtmlPath, 'utf-8');
        const rendered = await renderSeoPage(template, req.originalUrl);
        if (rendered.xRobotsTag) res.setHeader('X-Robots-Tag', rendered.xRobotsTag);

        return res
          .status(rendered.status)
          .set({
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': rendered.cacheControl
          })
          .send(rendered.html);
      } catch (error) {
        console.error('Production page render failed:', error);

        // Last-resort static fallback. Dynamic SEO must never turn a valid
        // frontend route into a server error.
        try {
          if (fs.existsSync(detectedIndexHtmlPath)) {
            return res
              .status(200)
              .set({
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'public, max-age=0, must-revalidate'
              })
              .send(fs.readFileSync(detectedIndexHtmlPath, 'utf-8'));
          }
        } catch (fallbackError) {
          console.error('Static HTML fallback failed:', fallbackError);
        }

        return res.status(500).send('Internal Server Error');
      }
    });
  }

  // Bind server after middlewares are registered (only if not running as serverless function on Vercel)
  if (!process.env.VERCEL) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`🎬 CineVault running on http://0.0.0.0:${PORT}`);
      // Prime the complete EZTV release cache in the background after startup settles.
      const warmTimer = setTimeout(() => {
        fetchFilteredLatestReleases({ page: 1, limit: 50 }).catch((e) => {
          console.warn('Initial background EZTV genre filter seed notice:', e.message);
        });
      }, 5000);
      warmTimer.unref();
    });
  }
}

// Execute setup
start().catch((err) => console.error('Startup Error:', err));

export default app;
