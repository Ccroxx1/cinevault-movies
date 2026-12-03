export const SITE_BASE_URL = 'https://www.moviesandseries.xyz';
export const SITE_NAME = 'CineVault By Sasuu';
export const DEFAULT_DESCRIPTION =
  'Explore, search, and download high-quality curated films and TV series with rich metadata, trailers, IMDb ratings, torrents, and magnet links.';

/**
 * @param {string} text
 * @returns {string}
 */
export function slugify(text) {
  if (!text) return '';
  return text
    .toString()
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * @param {{ title: string; year?: number; slug?: string; id?: number }} movie
 * @returns {string}
 */
export function getMovieSlug(movie) {
  if (movie.slug && movie.slug.trim()) {
    return slugify(movie.slug);
  }
  const baseTitle = slugify(movie.title || 'movie');
  if (movie.year && !baseTitle.endsWith(String(movie.year))) {
    return `${baseTitle}-${movie.year}`;
  }
  return baseTitle || `movie-${movie.id || 'canonical'}`;
}

/**
 * Generate canonical TV series slug matching src/services/eztvApi.ts
 * @param {string} title
 * @param {string} [imdbId]
 * @returns {string}
 */
export function getSeriesSlug(title, imdbId) {
  const cleanTitle = (title || '')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-');

  const cleanImdb = imdbId ? String(imdbId).replace(/^tt/i, '').trim() : '';
  if (cleanImdb && cleanTitle) {
    return `tt${cleanImdb}-${cleanTitle}`;
  }
  if (cleanImdb) {
    return `tt${cleanImdb}`;
  }
  return cleanTitle || 'tv-series';
}

/**
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * @param {unknown} data
 * @returns {string}
 */
export function escapeJsonLd(data) {
  return JSON.stringify(data, null, 2)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

/**
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeImageUrl(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return fallback;
}

/**
 * Safely replace inner content of <div id="root"> without removing trailing <script> tags.
 * @param {string} html
 * @param {string} semanticBody
 * @returns {string}
 */
export function replaceRootContent(html, semanticBody) {
  const startMarker = '<!--SSR_ROOT_START-->';
  const endMarker = '<!--SSR_ROOT_END-->';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker, startIdx !== -1 ? startIdx : 0);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = html.slice(0, startIdx + startMarker.length);
    const after = html.slice(endIdx);
    return `${before}\n${semanticBody}\n    ${after}`;
  }

  if (html.includes('<div id="root"></div>')) {
    return html.replace(
      '<div id="root"></div>',
      `<div id="root">${startMarker}\n${semanticBody}\n    ${endMarker}</div>`
    );
  }

  // Balanced <div> matcher fallback if markers were stripped
  const rootMatch = /<div\s+id=["']root["'][^>]*>/i.exec(html);
  if (rootMatch) {
    const openEnd = rootMatch.index + rootMatch[0].length;
    let depth = 1;
    let cursor = openEnd;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = openEnd;
    let match;
    while ((match = tagRe.exec(html)) !== null) {
      if (match[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          cursor = match.index;
          return `${html.slice(0, openEnd)}${startMarker}\n${semanticBody}\n    ${endMarker}${html.slice(cursor)}`;
        }
      } else {
        depth++;
      }
    }
  }

  return html;
}

/**
 * @param {string} baseHtmlTemplate
 * @param {{
 *   title: string;
 *   description: string;
 *   canonicalUrl: string;
 *   robots?: string;
 *   ogType?: string;
 *   ogImage?: string;
 *   ogImageAlt?: string;
 *   extraHeadTags?: string;
 *   jsonLd?: Record<string, any>;
 * }} opts
 * @returns {string}
 */
function applyHeadMetadata(baseHtmlTemplate, opts) {
  let html = baseHtmlTemplate;
  const safeTitle = escapeHtml(opts.title);
  const safeDesc = escapeHtml((opts.description || DEFAULT_DESCRIPTION).replace(/\s+/g, ' ').trim().slice(0, 160));
  const safeCanonical = escapeHtml(opts.canonicalUrl);
  const robots = opts.robots || 'index, follow, max-image-preview:large';
  const ogType = opts.ogType || 'website';
  const ogImage = escapeHtml(opts.ogImage || `${SITE_BASE_URL}/og-image.jpg`);
  const ogAlt = escapeHtml(opts.ogImageAlt || opts.title);

  html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${safeTitle}</title>`);
  html = html.replace(/<meta\s+name=["']description["'][^>]*>/gi, '');
  html = html.replace(/<meta\s+name=["']robots["'][^>]*>/gi, '');
  html = html.replace(/<link\s+rel=["']canonical["'][^>]*>/gi, '');
  html = html.replace(/<meta\s+property=["']og:[^"']*["'][^>]*>/gi, '');
  html = html.replace(/<meta\s+property=["']video:[^"']*["'][^>]*>/gi, '');
  html = html.replace(/<meta\s+name=["']twitter:[^"']*["'][^>]*>/gi, '');
  html = html.replace(/<script[^>]*type=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>/gi, '');

  const jsonLdBlock = opts.jsonLd
    ? `<script type="application/ld+json" id="schema-jsonld">\n${escapeJsonLd(opts.jsonLd)}\n    </script>`
    : '';

  const injectedHead = `
    <meta name="description" content="${safeDesc}" />
    <meta name="robots" content="${escapeHtml(robots)}" />
    <link rel="canonical" href="${safeCanonical}" />
    <meta property="og:site_name" content="${SITE_NAME}" />
    <meta property="og:type" content="${escapeHtml(ogType)}" />
    <meta property="og:url" content="${safeCanonical}" />
    <meta property="og:title" content="${safeTitle}" />
    <meta property="og:description" content="${safeDesc}" />
    <meta property="og:image" content="${ogImage}" />
    <meta property="og:image:secure_url" content="${ogImage}" />
    <meta property="og:image:alt" content="${ogAlt}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:locale" content="en_US" />
    ${opts.extraHeadTags || ''}
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:site" content="@CineVault" />
    <meta name="twitter:creator" content="@Sasuu" />
    <meta name="twitter:title" content="${safeTitle}" />
    <meta name="twitter:description" content="${safeDesc}" />
    <meta name="twitter:image" content="${ogImage}" />
    <meta name="twitter:image:alt" content="${ogAlt}" />
    ${jsonLdBlock}
  `;

  return html.replace('</head>', `${injectedHead}\n  </head>`);
}

function baseWebsiteGraph(canonicalUrl, pageTitle, pageDesc, breadcrumbs) {
  /** @type {any[]} */
  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${SITE_BASE_URL}/#website`,
      'url': `${SITE_BASE_URL}/`,
      'name': SITE_NAME,
      'alternateName': 'CineVault',
      'description': DEFAULT_DESCRIPTION,
      'inLanguage': 'en-US',
      'potentialAction': {
        '@type': 'SearchAction',
        'target': {
          '@type': 'EntryPoint',
          'urlTemplate': `${SITE_BASE_URL}/?q={search_term_string}`
        },
        'query-input': 'required name=search_term_string'
      }
    },
    {
      '@type': 'Organization',
      '@id': `${SITE_BASE_URL}/#organization`,
      'name': SITE_NAME,
      'url': `${SITE_BASE_URL}/`,
      'logo': {
        '@type': 'ImageObject',
        'url': `${SITE_BASE_URL}/favicon-192.png`,
        'width': 192,
        'height': 192
      }
    }
  ];

  if (Array.isArray(breadcrumbs) && breadcrumbs.length > 0) {
    graph.push({
      '@type': 'BreadcrumbList',
      '@id': `${canonicalUrl}#breadcrumb`,
      'itemListElement': breadcrumbs.map((bc, idx) => ({
        '@type': 'ListItem',
        'position': idx + 1,
        'name': bc.name,
        'item': bc.item.startsWith('http') ? bc.item : `${SITE_BASE_URL}${bc.item}`
      }))
    });
  }

  graph.push({
    '@type': 'WebPage',
    '@id': `${canonicalUrl}#webpage`,
    'url': canonicalUrl,
    'name': pageTitle,
    'isPartOf': { '@id': `${SITE_BASE_URL}/#website` },
    'description': pageDesc,
    ...(breadcrumbs && breadcrumbs.length > 0 ? { 'breadcrumb': { '@id': `${canonicalUrl}#breadcrumb` } } : {})
  });

  return graph;
}

/**
 * Build crawlable homepage HTML with real movie & TV series links
 * @param {string} baseHtmlTemplate
 * @param {any[]} featuredMovies
 * @param {any[]} [featuredSeries=[]]
 * @param {number} [totalCount=0]
 * @returns {string}
 */
export function buildHomepageHtml(baseHtmlTemplate, featuredMovies = [], featuredSeries = [], totalCount = 0) {
  const canonicalUrl = `${SITE_BASE_URL}/`;
  const pageTitle = 'CineVault By Sasuu — HD Movie & TV Series Library';
  const metaDescription = DEFAULT_DESCRIPTION;

  const moviesSlice = Array.isArray(featuredMovies) ? featuredMovies.slice(0, 24) : [];
  const seriesSlice = Array.isArray(featuredSeries) ? featuredSeries.slice(0, 12) : [];

  const graph = baseWebsiteGraph(canonicalUrl, pageTitle, metaDescription);
  if (moviesSlice.length > 0 || seriesSlice.length > 0) {
    const itemListElements = [
      ...moviesSlice.slice(0, 12).map((m, i) => ({
        '@type': 'ListItem',
        'position': i + 1,
        'url': `${SITE_BASE_URL}/movies/${getMovieSlug(m)}`,
        'name': m.title
      })),
      ...seriesSlice.slice(0, 8).map((s, i) => ({
        '@type': 'ListItem',
        'position': Math.min(moviesSlice.length, 12) + i + 1,
        'url': `${SITE_BASE_URL}/series/${getSeriesSlug(s.name || s.title, s.imdb_code || s.imdb_id)}`,
        'name': s.name || s.title
      }))
    ];
    graph.push({
      '@type': 'ItemList',
      'name': 'Featured Movies & TV Series on CineVault',
      'numberOfItems': itemListElements.length,
      'itemListElement': itemListElements
    });
  }

  const movieCards = moviesSlice
    .map((m) => {
      const slug = getMovieSlug(m);
      const cover = sanitizeImageUrl(
        m.medium_cover_image || m.large_cover_image,
        `${SITE_BASE_URL}/favicon-192.png`
      );
      const rating = typeof m.rating === 'number' && m.rating > 0 ? m.rating.toFixed(1) : 'HD';
      return `
          <article class="bg-white/5 border border-white/10 rounded-2xl p-2.5">
            <a href="/movies/${escapeHtml(slug)}" class="block space-y-2">
              <img src="${escapeHtml(cover)}" alt="${escapeHtml(m.title)} Poster" width="200" height="300" class="w-full aspect-[2/3] object-cover rounded-xl" loading="lazy" />
              <h3 class="font-bold text-xs sm:text-sm text-neutral-100 truncate">${escapeHtml(m.title)}</h3>
              <div class="flex items-center justify-between text-[11px] text-neutral-400">
                <span>${m.year || ''}</span>
                <span class="text-amber-400 font-semibold">${rating}</span>
              </div>
            </a>
          </article>`;
    })
    .join('');

  const seriesCards = seriesSlice
    .map((s) => {
      const title = s.name || s.title || 'TV Series';
      const imdb = s.imdb_code || s.imdb_id;
      const slug = getSeriesSlug(title, imdb);
      const cover = sanitizeImageUrl(s.image || s.poster_url, `${SITE_BASE_URL}/favicon-192.png`);
      return `
          <article class="bg-white/5 border border-white/10 rounded-2xl p-2.5">
            <a href="/series/${escapeHtml(slug)}" class="block space-y-2">
              <img src="${escapeHtml(cover)}" alt="${escapeHtml(title)} Poster" width="200" height="300" class="w-full aspect-[2/3] object-cover rounded-xl" loading="lazy" />
              <h3 class="font-bold text-xs sm:text-sm text-neutral-100 truncate">${escapeHtml(title)}</h3>
              <div class="flex items-center justify-between text-[11px] text-neutral-400">
                <span>${escapeHtml(s.year || 'Series')}</span>
                <span class="text-rose-400 font-semibold">${s.rating ? Number(s.rating).toFixed(1) : 'TV'}</span>
              </div>
            </a>
          </article>`;
    })
    .join('');

  const catalogLabel = totalCount > 0 ? `${totalCount}+ curated HD films` : 'curated HD films';
  const semanticBody = `
      <div class="min-h-screen bg-[#050505] text-neutral-100 flex flex-col font-sans antialiased">
        <header class="border-b border-white/10 bg-[#080808]/95 px-4 sm:px-8 py-4 flex flex-wrap items-center justify-between gap-4">
          <a href="/" class="text-lg font-black tracking-tight text-white">CineVault By Sasuu</a>
          <nav aria-label="Primary Navigation" class="flex items-center gap-4 text-xs sm:text-sm text-neutral-300">
            <a href="/" class="hover:text-white font-semibold">Browse Movies</a>
            <a href="/series" class="hover:text-white font-semibold">TV Series</a>
            <a href="/privacy-policy" class="hover:text-white">Privacy Policy</a>
          </nav>
        </header>
        <main class="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-8 space-y-10">
          <section class="space-y-3 border-b border-white/10 pb-6">
            <h1 class="text-2xl sm:text-4xl font-black text-white tracking-tight">CineVault — HD Movie &amp; TV Series Library</h1>
            <p class="text-sm text-neutral-300 max-w-3xl">Explore ${escapeHtml(catalogLabel)} and complete TV season packs with trailers, IMDb ratings, cast info, subtitles, and verified magnet downloads.</p>
          </section>
          <section class="space-y-4">
            <div class="flex items-center justify-between">
              <h2 class="text-xl font-bold text-white">Featured Movies</h2>
              <a href="/" class="text-xs font-semibold text-rose-400 hover:underline">View All Movies</a>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
              ${movieCards}
            </div>
          </section>
          ${seriesCards ? `
          <section class="space-y-4 pt-4 border-t border-white/10">
            <div class="flex items-center justify-between">
              <h2 class="text-xl font-bold text-white">Popular TV Series &amp; Season Packs</h2>
              <a href="/series" class="text-xs font-semibold text-rose-400 hover:underline">Explore All TV Series</a>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
              ${seriesCards}
            </div>
          </section>` : ''}
        </main>
      </div>`;

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    ogType: 'website',
    ogImage: `${SITE_BASE_URL}/og-image.jpg`,
    ogImageAlt: 'CineVault Cinema Vault & TV Series Library',
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': graph
    }
  });

  return replaceRootContent(withHead, semanticBody);
}

/**
 * Build crawlable /series hub HTML
 * @param {string} baseHtmlTemplate
 * @param {any[]} shows
 * @param {{ genre?: string; query?: string }} [options={}]
 * @returns {string}
 */
export function buildSeriesHubHtml(baseHtmlTemplate, shows = [], options = {}) {
  const canonicalUrl = `${SITE_BASE_URL}/series`;
  const genreLabel = options.genre && options.genre.toLowerCase() !== 'all' ? options.genre.trim() : '';
  const pageTitle = genreLabel
    ? `${genreLabel} TV Series & Season Packs — CineVault By Sasuu`
    : 'TV Series & Complete Season Packs — CineVault By Sasuu';
  const metaDescription = genreLabel
    ? `Browse and download ${genreLabel} TV series, complete season packs, and latest HD episodes with IMDb ratings and cast guides on CineVault.`
    : 'Browse and download top TV series, complete season packs, and latest HD episodes with episode guides, cast info, and verified magnet links on CineVault.';

  const showsSlice = Array.isArray(shows) ? shows.slice(0, 30) : [];
  const graph = baseWebsiteGraph(canonicalUrl, pageTitle, metaDescription, [
    { name: 'Home', item: '/' },
    { name: 'TV Series', item: '/series' }
  ]);

  if (showsSlice.length > 0) {
    graph.push({
      '@type': 'ItemList',
      'name': 'Featured TV Series on CineVault',
      'numberOfItems': showsSlice.length,
      'itemListElement': showsSlice.map((s, idx) => ({
        '@type': 'ListItem',
        'position': idx + 1,
        'url': `${SITE_BASE_URL}/series/${getSeriesSlug(s.name || s.title, s.imdb_code || s.imdb_id)}`,
        'name': s.name || s.title
      }))
    });
  }

  const cardsHtml = showsSlice
    .map((s) => {
      const title = s.name || s.title || 'TV Series';
      const imdb = s.imdb_code || s.imdb_id;
      const slug = getSeriesSlug(title, imdb);
      const cover = sanitizeImageUrl(s.image || s.poster_url, `${SITE_BASE_URL}/favicon-192.png`);
      return `
          <article class="bg-white/5 border border-white/10 rounded-2xl p-2.5">
            <a href="/series/${escapeHtml(slug)}" class="block space-y-2">
              <img src="${escapeHtml(cover)}" alt="${escapeHtml(title)} Poster" width="200" height="300" class="w-full aspect-[2/3] object-cover rounded-xl" loading="lazy" />
              <h2 class="font-bold text-xs sm:text-sm text-neutral-100 truncate">${escapeHtml(title)}</h2>
              <div class="flex items-center justify-between text-[11px] text-neutral-400">
                <span>${escapeHtml(s.year || 'TV Series')}</span>
                <span class="text-rose-400 font-semibold">${s.rating ? Number(s.rating).toFixed(1) : 'HD'}</span>
              </div>
            </a>
          </article>`;
    })
    .join('');

  const semanticBody = `
      <main class="min-h-screen bg-[#050505] text-neutral-100 p-4 sm:p-8 max-w-7xl mx-auto font-sans space-y-8">
        <nav aria-label="Breadcrumb" class="flex items-center gap-2 text-xs text-neutral-400">
          <a href="/" class="hover:text-white">Home</a>
          <span>/</span>
          <span class="text-neutral-200 font-semibold">TV Series</span>
        </nav>
        <header class="space-y-3 border-b border-white/10 pb-6">
          <h1 class="text-2xl sm:text-4xl font-black text-white tracking-tight">${escapeHtml(genreLabel ? `${genreLabel} TV Series & Season Packs` : 'TV Series & Season Packs')}</h1>
          <p class="text-sm text-neutral-300 max-w-3xl">${escapeHtml(metaDescription)}</p>
        </header>
        <section class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
          ${cardsHtml}
        </section>
      </main>`;

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    ogType: 'website',
    ogImage: `${SITE_BASE_URL}/og-image.jpg`,
    ogImageAlt: 'CineVault TV Series Library',
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': graph
    }
  });

  return replaceRootContent(withHead, semanticBody);
}

/**
 * Build full SSR HTML + TVSeries JSON-LD for /series/:slug
 * @param {string} baseHtmlTemplate
 * @param {any} show
 * @param {any[]} [relatedShows=[]]
 * @param {string} [overrideSlug]
 * @returns {string}
 */
export function buildSeriesHtml(baseHtmlTemplate, show, relatedShows = [], overrideSlug) {
  const showTitle = show.name || show.title || 'TV Series';
  const imdb = show.imdb_code || show.imdb_id;
  const slug = overrideSlug || getSeriesSlug(showTitle, imdb);
  const canonicalUrl = `${SITE_BASE_URL}/series/${slug}`;
  const showYear = show.year ? ` (${show.year})` : '';
  const pageTitle = `${showTitle}${showYear} — TV Series & Episodes | CineVault By Sasuu`;

  const rawSummary = show.summary
    ? String(show.summary).replace(/<[^>]*>?/gm, '').replace(/\s+/g, ' ').trim()
    : `Explore ${showTitle}${showYear} on CineVault By Sasuu. Browse complete season guides, episode lists, cast, ratings, and HD magnet downloads.`;

  const metaDescription = rawSummary.length >= 90
    ? rawSummary.slice(0, 158)
    : `Explore ${showTitle}${showYear} seasons, episode guide, cast, IMDb rating, and HD magnet downloads on CineVault By Sasuu.`.slice(0, 160);

  const coverImage = sanitizeImageUrl(
    show.image || show.poster_url || show.backdropImage,
    `${SITE_BASE_URL}/og-image.jpg`
  );
  const backdropImage = sanitizeImageUrl(show.backdropImage || show.image, coverImage);
  const genresArray = Array.isArray(show.genres) ? show.genres.filter(Boolean) : [];
  const genresStr = genresArray.length > 0 ? genresArray.join(', ') : 'TV Series';
  const ratingStr = typeof show.rating === 'number' && show.rating > 0 ? `${show.rating.toFixed(1)} / 10` : 'Not Rated';

  const episodes = Array.isArray(show.episodes) ? show.episodes : [];
  const seasonsSet = new Set();
  for (const ep of episodes) {
    if (ep && typeof ep.season === 'number' && ep.season > 0) seasonsSet.add(ep.season);
  }
  const seasons = Array.from(seasonsSet).sort((a, b) => a - b);

  /** @type {Record<string, any>} */
  const tvSeriesSchema = {
    '@type': 'TVSeries',
    '@id': `${canonicalUrl}#tvseries`,
    'name': showTitle,
    'url': canonicalUrl,
    'description': rawSummary.slice(0, 500),
    'image': Array.from(new Set([coverImage, backdropImage].filter(Boolean)))
  };

  if (show.premiered) tvSeriesSchema['startDate'] = show.premiered;
  if (show.ended) tvSeriesSchema['endDate'] = show.ended;
  if (show.language) tvSeriesSchema['inLanguage'] = show.language;
  if (genresArray.length > 0) tvSeriesSchema['genre'] = genresArray;
  if (seasons.length > 0) tvSeriesSchema['numberOfSeasons'] = seasons.length;
  if (episodes.length > 0) tvSeriesSchema['numberOfEpisodes'] = episodes.length;
  if (show.network) {
    tvSeriesSchema['productionCompany'] = {
      '@type': 'Organization',
      'name': show.network
    };
  }
  if (imdb) {
    const imdbCode = String(imdb).startsWith('tt') ? String(imdb) : `tt${imdb}`;
    tvSeriesSchema['sameAs'] = `https://www.imdb.com/title/${imdbCode}/`;
  }
  if (typeof show.rating === 'number' && show.rating > 0) {
    tvSeriesSchema['aggregateRating'] = {
      '@type': 'AggregateRating',
      'ratingValue': show.rating,
      'bestRating': 10,
      'worstRating': 1,
      'ratingCount': typeof show.rating_count === 'number' && show.rating_count > 0 ? show.rating_count : 100
    };
  }

  if (Array.isArray(show.cast) && show.cast.length > 0) {
    const actors = show.cast
      .map((c) => {
        const personName = c?.person?.name || c?.name;
        const charName = c?.character?.name || c?.character_name;
        if (!personName) return null;
        return {
          '@type': 'Person',
          'name': personName,
          ...(charName ? { 'characterName': charName } : {})
        };
      })
      .filter(Boolean)
      .slice(0, 15);
    if (actors.length > 0) tvSeriesSchema['actor'] = actors;
  }

  if (seasons.length > 0) {
    tvSeriesSchema['containsSeason'] = seasons.slice(0, 20).map((seasonNum) => {
      const seasonEps = episodes.filter((e) => e.season === seasonNum);
      return {
        '@type': 'TVSeason',
        'seasonNumber': seasonNum,
        'numberOfEpisodes': seasonEps.length,
        ...(seasonEps[0]?.airdate ? { 'startDate': seasonEps[0].airdate } : {})
      };
    });
  }

  if (episodes.length > 0) {
    tvSeriesSchema['episode'] = episodes.slice(-24).map((ep) => ({
      '@type': 'TVEpisode',
      'name': ep.name || `Episode ${ep.number || ''}`,
      ...(typeof ep.season === 'number' ? { 'partOfSeason': { '@type': 'TVSeason', 'seasonNumber': ep.season } } : {}),
      ...(typeof ep.number === 'number' ? { 'episodeNumber': ep.number } : {}),
      ...(ep.airdate ? { 'datePublished': ep.airdate } : {})
    }));
  }

  const breadcrumbs = [
    { name: 'Home', item: '/' },
    { name: 'TV Series', item: '/series' },
    { name: showTitle, item: `/series/${slug}` }
  ];

  const graph = baseWebsiteGraph(canonicalUrl, pageTitle, metaDescription, breadcrumbs);
  graph.push(tvSeriesSchema);

  const castHtml = Array.isArray(show.cast) && show.cast.length > 0
    ? `
      <section class="space-y-2 pt-2">
        <h2 class="text-sm font-bold text-neutral-400 uppercase tracking-wider">Cast &amp; Starring</h2>
        <div class="flex flex-wrap gap-2 text-xs">
          ${show.cast.slice(0, 14).map((c) => {
            const pName = c?.person?.name || c?.name;
            const cName = c?.character?.name || c?.character_name;
            if (!pName) return '';
            return `<span class="px-3 py-1.5 bg-white/5 border border-white/10 rounded-lg text-neutral-200"><strong class="text-white">${escapeHtml(pName)}</strong>${cName ? ` as ${escapeHtml(cName)}` : ''}</span>`;
          }).join('')}
        </div>
      </section>`
    : '';

  const episodesHtml = episodes.length > 0
    ? `
      <section class="space-y-3 pt-4 border-t border-white/10">
        <h2 class="text-base font-bold text-white">Episode Guide (${episodes.length} Episodes across ${seasons.length || 1} Season${seasons.length === 1 ? '' : 's'})</h2>
        <ul class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          ${episodes.slice(0, 30).map((ep) => `
            <li class="p-3 bg-white/5 border border-white/10 rounded-xl flex items-center justify-between gap-2">
              <span class="font-semibold text-neutral-100 truncate">S${String(ep.season || 1).padStart(2, '0')}E${String(ep.number || 1).padStart(2, '0')} · ${escapeHtml(ep.name || 'Episode')}</span>
              <span class="text-neutral-400 shrink-0">${escapeHtml(ep.airdate || '')}</span>
            </li>`).join('')}
        </ul>
      </section>`
    : '';

  const relatedHtml = Array.isArray(relatedShows) && relatedShows.length > 0
    ? `
      <section class="space-y-3 pt-6 border-t border-white/10">
        <h2 class="text-base font-bold text-white">Recommended TV Series on CineVault</h2>
        <div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-3">
          ${relatedShows.slice(0, 6).map((rs) => {
            const rTitle = rs.name || rs.title || 'TV Series';
            const rSlug = getSeriesSlug(rTitle, rs.imdb_code || rs.imdb_id);
            return `
            <a href="/series/${escapeHtml(rSlug)}" class="block p-2.5 bg-white/5 border border-white/10 rounded-xl">
              <span class="block text-xs font-bold text-neutral-200 truncate">${escapeHtml(rTitle)}</span>
              <span class="block text-[10px] text-neutral-400 mt-0.5">${escapeHtml(rs.year || '')} · ${rs.rating ? Number(rs.rating).toFixed(1) : 'TV'}</span>
            </a>`;
          }).join('')}
        </div>
      </section>`
    : '';

  const semanticBody = `
      <main class="min-h-screen bg-[#050505] text-neutral-100 p-4 sm:p-8 max-w-7xl mx-auto font-sans">
        <article class="space-y-6">
          <nav aria-label="Breadcrumb" class="flex items-center gap-2 text-xs text-neutral-400">
            <a href="/" class="hover:text-white">Home</a>
            <span>/</span>
            <a href="/series" class="hover:text-white">TV Series</a>
            <span>/</span>
            <span class="text-neutral-200 font-semibold">${escapeHtml(showTitle)}${escapeHtml(showYear)}</span>
          </nav>

          <header class="space-y-3">
            <h1 class="text-3xl sm:text-4xl md:text-5xl font-black text-white tracking-tight leading-tight">${escapeHtml(showTitle)}${escapeHtml(showYear)}</h1>
            <div class="flex flex-wrap items-center gap-2 text-xs">
              ${show.year ? `<span class="px-2.5 py-1 bg-rose-600 text-white rounded-lg font-bold">${escapeHtml(String(show.year))}</span>` : ''}
              ${show.network ? `<span class="px-2.5 py-1 bg-white/5 border border-white/10 rounded-lg text-neutral-200">${escapeHtml(show.network)}</span>` : ''}
              ${show.status ? `<span class="px-2.5 py-1 bg-white/5 border border-white/10 rounded-lg text-neutral-300">${escapeHtml(show.status)}</span>` : ''}
              ${typeof show.rating === 'number' && show.rating > 0 ? `<span class="px-3 py-1 bg-amber-500/10 border border-amber-500/20 text-amber-400 font-bold rounded-lg">${show.rating.toFixed(1)} / 10 IMDb</span>` : ''}
            </div>
          </header>

          <div class="grid grid-cols-1 md:grid-cols-3 gap-6 lg:gap-8 pt-4">
            <div class="md:col-span-1">
              <img src="${escapeHtml(coverImage)}" alt="${escapeHtml(showTitle)}${escapeHtml(showYear)} Poster" class="w-full rounded-2xl border border-white/10 shadow-2xl" loading="eager" />
            </div>
            <div class="md:col-span-2 space-y-6">
              <section class="space-y-2">
                <h2 class="text-lg font-bold text-white">Series Synopsis</h2>
                <p class="text-neutral-300 text-sm leading-relaxed">${escapeHtml(rawSummary)}</p>
              </section>
              <section class="space-y-2">
                <h2 class="text-sm font-bold text-neutral-400 uppercase tracking-wider">Series Details</h2>
                <dl class="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs bg-[#0e0e0e] p-4 rounded-xl border border-white/10">
                  <div><dt class="text-neutral-400">Premiered</dt><dd class="font-bold text-white mt-0.5">${escapeHtml(show.premiered || show.year || 'N/A')}</dd></div>
                  <div><dt class="text-neutral-400">Rating</dt><dd class="font-bold text-amber-400 mt-0.5">${escapeHtml(ratingStr)}</dd></div>
                  <div><dt class="text-neutral-400">Network</dt><dd class="font-bold text-white mt-0.5">${escapeHtml(show.network || 'Streaming')}</dd></div>
                  <div><dt class="text-neutral-400">Seasons</dt><dd class="font-bold text-white mt-0.5">${seasons.length || 'N/A'}</dd></div>
                  <div class="col-span-2"><dt class="text-neutral-400">Genres</dt><dd class="font-bold text-white mt-0.5">${escapeHtml(genresStr)}</dd></div>
                </dl>
              </section>
              ${castHtml}
            </div>
          </div>

          ${episodesHtml}
          ${relatedHtml}
        </article>
      </main>`;

  const extraHeadTags = `
    <meta name="twitter:label1" content="IMDb Rating" />
    <meta name="twitter:data1" content="${escapeHtml(ratingStr)}" />
    <meta name="twitter:label2" content="Genres" />
    <meta name="twitter:data2" content="${escapeHtml(genresStr)}" />
  `;

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    ogType: 'video.tv_show',
    ogImage: coverImage,
    ogImageAlt: `${showTitle}${showYear} Poster`,
    extraHeadTags,
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': graph
    }
  });

  return replaceRootContent(withHead, semanticBody);
}

/**
 * @param {string} baseHtmlTemplate
 * @param {any} movie
 * @param {any[]} [relatedMovies=[]]
 * @param {string} [overrideSlug]
 * @returns {string}
 */
export function buildMovieHtml(baseHtmlTemplate, movie, relatedMovies = [], overrideSlug) {
  const slug = overrideSlug || getMovieSlug(movie);
  const canonicalUrl = `${SITE_BASE_URL}/movies/${slug}`;
  const movieTitle = movie.title || 'Movie';
  const movieYear = movie.year ? ` (${movie.year})` : '';
  const pageTitle = `${movieTitle}${movieYear} — CineVault By Sasuu`;

  const rawSynopsis = movie.description_full || movie.summary || movie.synopsis ||
    `Explore ${movieTitle}${movieYear} on CineVault By Sasuu. Watch trailers, check IMDb ratings, cast, genres, and high-speed magnet downloads.`;
  const cleanSynopsis = rawSynopsis.replace(/\s+/g, ' ').trim();
  const metaDescription = `Learn about ${movieTitle}${movieYear}, including synopsis, cast, genres, IMDb rating, trailer and download info on CineVault By Sasuu.`;

  const coverImage = sanitizeImageUrl(
    movie.large_cover_image || movie.medium_cover_image || movie.small_cover_image,
    `${SITE_BASE_URL}/og-image.jpg`
  );
  const backdropImage = sanitizeImageUrl(
    movie.background_image_original || movie.background_image,
    coverImage
  );
  const ratingStr = movie.rating ? `${movie.rating.toFixed(1)} / 10 ` : 'Not Rated';
  const genresArray = Array.isArray(movie.genres) ? movie.genres : [];
  const genresStr = genresArray.length > 0 ? genresArray.join(', ') : 'Cinema, Feature Film';

  /** @type {Record<string, any>} */
  const movieJsonLd = {
    '@type': 'Movie',
    '@id': `${canonicalUrl}#movie`,
    'name': movie.title,
    'url': canonicalUrl,
    'description': cleanSynopsis.slice(0, 500)
  };

  if (movie.title_english && movie.title_english !== movie.title) {
    movieJsonLd['alternateName'] = movie.title_english;
  }

  const validImages = [movie.large_cover_image, movie.medium_cover_image, backdropImage].filter(Boolean);
  if (validImages.length > 0) {
    movieJsonLd['image'] = validImages;
  }

  if (movie.year && movie.year > 1880) {
    movieJsonLd['dateCreated'] = String(movie.year);
    movieJsonLd['datePublished'] = String(movie.year);
  }
  if (movie.language) movieJsonLd['inLanguage'] = movie.language;
  if (genresArray.length > 0) movieJsonLd['genre'] = genresArray;
  if (movie.mpa_rating) movieJsonLd['contentRating'] = movie.mpa_rating;
  if (movie.runtime && movie.runtime > 0) movieJsonLd['duration'] = `PT${movie.runtime}M`;

  const genuineRatingCount = movie.rating_count || movie.votes_count || movie.imdb_votes;
  if (movie.rating && movie.rating > 0 && typeof genuineRatingCount === 'number' && genuineRatingCount > 0) {
    movieJsonLd['aggregateRating'] = {
      '@type': 'AggregateRating',
      'ratingValue': movie.rating,
      'bestRating': 10,
      'worstRating': 1,
      'ratingCount': genuineRatingCount
    };
  }

  if (Array.isArray(movie.cast) && movie.cast.length > 0) {
    movieJsonLd['actor'] = movie.cast
      .filter((c) => c && c.name)
      .map((c) => ({
        '@type': 'Person',
        'name': c.name,
        ...(c.character_name ? { 'characterName': c.character_name } : {})
      }));
  }

  const safeYtCode = typeof movie.yt_trailer_code === 'string' && /^[a-zA-Z0-9_-]{6,20}$/.test(movie.yt_trailer_code.trim())
    ? movie.yt_trailer_code.trim()
    : '';
  if (safeYtCode) {
    movieJsonLd['trailer'] = {
      '@type': 'VideoObject',
      'name': `${movie.title} Official Trailer`,
      'embedUrl': `https://www.youtube.com/embed/${safeYtCode}`,
      'thumbnailUrl': `https://img.youtube.com/vi/${safeYtCode}/hqdefault.jpg`,
      'description': `Official trailer for ${movie.title}${movieYear}`,
      'uploadDate': movie.date_uploaded ? new Date(movie.date_uploaded).toISOString() : new Date().toISOString()
    };
  }

  const breadcrumbs = [
    { name: 'Home', item: '/' },
    { name: 'Movies', item: '/' },
    { name: `${movieTitle}${movieYear}`, item: `/movies/${slug}` }
  ];
  const graph = baseWebsiteGraph(canonicalUrl, pageTitle, metaDescription, breadcrumbs);
  graph.push(movieJsonLd);

  const torrentsList = Array.isArray(movie.torrents) && movie.torrents.length > 0
    ? movie.torrents.map((t) => `
        <li class="flex items-center justify-between p-3 bg-white/5 border border-white/10 rounded-xl text-xs">
          <span class="font-bold text-white uppercase tracking-wider">${escapeHtml(t.quality || 'HD')} ${escapeHtml(t.type || '')}</span>
          <span class="text-neutral-400">${escapeHtml(t.size || '')}</span>
        </li>`).join('')
    : '<li class="text-neutral-500 text-xs">Torrent files and direct magnet links are ready to stream and download.</li>';

  const castList = Array.isArray(movie.cast) && movie.cast.length > 0
    ? `
      <section class="space-y-2 pt-2">
        <h2 class="text-sm font-bold text-neutral-400 uppercase tracking-wider">Cast &amp; Starring</h2>
        <div class="flex flex-wrap gap-2 text-xs">
          ${movie.cast.filter((c) => c?.name).map((c) => `
            <span class="px-3 py-1.5 bg-white/5 border border-white/10 rounded-lg text-neutral-200">
              <strong class="text-white">${escapeHtml(c.name)}</strong>${c.character_name ? ` as ${escapeHtml(c.character_name)}` : ''}
            </span>`).join('')}
        </div>
      </section>`
    : '';

  const relatedLinks = relatedMovies.length > 0
    ? `
      <section class="space-y-3 pt-6 border-t border-white/10">
        <h2 class="text-base font-bold text-white">Related &amp; Recommended Movies on CineVault</h2>
        <div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-3">
          ${relatedMovies.slice(0, 6).map((rm) => {
            const rmSlug = getMovieSlug(rm);
            return `
            <a href="/movies/${escapeHtml(rmSlug)}" class="group block p-2 bg-white/5 hover:bg-white/10 border border-white/10 hover:border-rose-500/50 rounded-xl transition-all">
              <span class="block text-xs font-bold text-neutral-200 group-hover:text-rose-400 truncate">${escapeHtml(rm.title)}</span>
              <span class="block text-[10px] text-neutral-400 mt-0.5">${rm.year || ''} · ${rm.rating ? rm.rating.toFixed(1) : 'HD'}</span>
            </a>`;
          }).join('')}
        </div>
      </section>`
    : '';

  const semanticBody = `
      <main class="min-h-screen bg-[#050505] text-neutral-100 p-4 sm:p-8 max-w-7xl mx-auto font-sans">
        <article class="space-y-6">
          <nav aria-label="Breadcrumb" class="flex items-center gap-2 text-xs text-neutral-400">
            <a href="/" class="hover:text-white transition-colors">Home</a>
            <span>/</span>
            <a href="/" class="hover:text-white transition-colors">Movies</a>
            <span>/</span>
            <span class="text-neutral-200 font-semibold">${escapeHtml(movieTitle)}${escapeHtml(movieYear)}</span>
          </nav>

          <header class="space-y-3">
            <h1 class="text-3xl sm:text-4xl md:text-5xl font-black text-white tracking-tight leading-tight">
              ${escapeHtml(movieTitle)}${escapeHtml(movieYear)}
            </h1>
            <div class="flex flex-wrap items-center gap-2 text-xs">
              ${movie.year ? `<span class="px-2.5 py-1 bg-rose-600 text-white rounded-lg font-bold">${movie.year}</span>` : ''}
              ${movie.mpa_rating ? `<span class="px-2 py-1 bg-neutral-800 text-neutral-200 border border-white/10 rounded-lg">${escapeHtml(movie.mpa_rating)}</span>` : ''}
              ${movie.language ? `<span class="px-2 py-1 bg-white/5 text-neutral-300 border border-white/10 rounded-lg uppercase">${escapeHtml(movie.language)}</span>` : ''}
              ${movie.rating ? `<span class="px-3 py-1 bg-amber-500/10 border border-amber-500/20 text-amber-400 font-bold rounded-lg">${movie.rating.toFixed(1)} / 10 IMDb</span>` : ''}
              ${movie.runtime ? `<span class="px-2 py-1 bg-white/5 text-neutral-300 border border-white/10 rounded-lg">${Math.floor(movie.runtime / 60)}h ${movie.runtime % 60}m</span>` : ''}
            </div>
          </header>

          <div class="grid grid-cols-1 md:grid-cols-3 gap-6 lg:gap-8 pt-4">
            <div class="md:col-span-1">
              <img
                src="${escapeHtml(coverImage)}"
                alt="${escapeHtml(movieTitle)}${escapeHtml(movieYear)} Official Poster"
                class="w-full rounded-2xl border border-white/10 shadow-2xl"
                loading="eager"
              />
            </div>

            <div class="md:col-span-2 space-y-6">
              <section class="space-y-2">
                <h2 class="text-lg font-bold text-white">Movie Synopsis &amp; Overview</h2>
                <p class="text-neutral-300 text-sm leading-relaxed">${escapeHtml(cleanSynopsis)}</p>
              </section>

              <section class="space-y-2">
                <h2 class="text-sm font-bold text-neutral-400 uppercase tracking-wider">Movie Details</h2>
                <dl class="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs bg-[#0e0e0e] p-4 rounded-xl border border-white/10">
                  <div><dt class="text-neutral-400">Release Year</dt><dd class="font-bold text-white mt-0.5">${movie.year || 'N/A'}</dd></div>
                  <div><dt class="text-neutral-400">IMDb Rating</dt><dd class="font-bold text-amber-400 mt-0.5">${escapeHtml(ratingStr)}</dd></div>
                  <div><dt class="text-neutral-400">Language</dt><dd class="font-bold text-white mt-0.5">${movie.language ? escapeHtml(movie.language.toUpperCase()) : 'EN'}</dd></div>
                  <div><dt class="text-neutral-400">Runtime</dt><dd class="font-bold text-white mt-0.5">${movie.runtime ? `${movie.runtime} min` : 'N/A'}</dd></div>
                  <div class="col-span-2"><dt class="text-neutral-400">Genres</dt><dd class="font-bold text-white mt-0.5">${escapeHtml(genresStr)}</dd></div>
                </dl>
              </section>

              <section class="space-y-2">
                <h2 class="text-sm font-bold text-neutral-400 uppercase tracking-wider">High Quality Torrents &amp; Download Formats</h2>
                <ul class="space-y-2">
                  ${torrentsList}
                </ul>
              </section>

              ${castList}
            </div>
          </div>

          ${relatedLinks}
        </article>
      </main>`;

  const extraHeadTags = `
    ${movie.year ? `<meta property="video:release_date" content="${escapeHtml(String(movie.year))}" />` : ''}
    ${movie.runtime ? `<meta property="video:duration" content="${movie.runtime * 60}" />` : ''}
    ${genresArray.map((g) => `<meta property="video:tag" content="${escapeHtml(g)}" />`).join('\n    ')}
    <meta name="twitter:label1" content="IMDb Rating" />
    <meta name="twitter:data1" content="${escapeHtml(ratingStr)}" />
    <meta name="twitter:label2" content="Genres" />
    <meta name="twitter:data2" content="${escapeHtml(genresStr)}" />
  `;

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    ogType: 'video.movie',
    ogImage: coverImage,
    ogImageAlt: `${movieTitle}${movieYear} Poster`,
    extraHeadTags,
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': graph
    }
  });

  return replaceRootContent(withHead, semanticBody);
}

/**
 * Canonical Privacy Policy SSR HTML (unifies /privacy and /privacy-policy)
 * @param {string} baseHtmlTemplate
 * @returns {string}
 */
export function buildPrivacyHtml(baseHtmlTemplate) {
  const canonicalUrl = `${SITE_BASE_URL}/privacy-policy`;
  const pageTitle = 'Privacy Policy & Terms — CineVault By Sasuu';
  const metaDescription = 'Privacy Policy, Cookie Notice, DMCA compliance, and Terms of Use for CineVault By Sasuu (moviesandseries.xyz).';

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    ogType: 'website',
    jsonLd: {
      '@context': 'https://schema.org',
      '@graph': baseWebsiteGraph(canonicalUrl, pageTitle, metaDescription, [
        { name: 'Home', item: '/' },
        { name: 'Privacy Policy', item: '/privacy-policy' }
      ])
    }
  });

  const semanticBody = `
      <main class="min-h-screen bg-[#050505] text-neutral-100 p-4 sm:p-8 max-w-4xl mx-auto font-sans space-y-6">
        <nav aria-label="Breadcrumb" class="flex items-center gap-2 text-xs text-neutral-400">
          <a href="/" class="hover:text-white">Home</a>
          <span>/</span>
          <span class="text-neutral-200 font-semibold">Privacy Policy</span>
        </nav>
        <h1 class="text-3xl font-black text-white">Privacy Policy — CineVault By Sasuu</h1>
        <p class="text-sm text-neutral-300 leading-relaxed">At CineVault (moviesandseries.xyz), your privacy is a priority. This page outlines cookie preferences, analytics, advertising disclosures, and DMCA contact information.</p>
      </main>`;

  return replaceRootContent(withHead, semanticBody);
}

/**
 * Noindex HTML for user-local watchlist route
 * @param {string} baseHtmlTemplate
 * @returns {string}
 */
export function buildWatchlistHtml(baseHtmlTemplate) {
  const canonicalUrl = `${SITE_BASE_URL}/watchlist`;
  const pageTitle = 'My Watchlist — CineVault By Sasuu';
  const metaDescription = 'Manage your personal saved movies and TV series watchlist in CineVault By Sasuu.';

  return applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    robots: 'noindex, follow'
  });
}

/**
 * Noindex 404 HTML for unknown routes or genuinely missing slugs
 * @param {string} baseHtmlTemplate
 * @param {string} pathname
 * @returns {string}
 */
export function buildNotFoundHtml(baseHtmlTemplate, pathname) {
  const canonicalUrl = `${SITE_BASE_URL}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  const pageTitle = 'Page Not Found — CineVault By Sasuu';
  const metaDescription = 'The requested movie, TV series, or page could not be found on CineVault By Sasuu.';

  const withHead = applyHeadMetadata(baseHtmlTemplate, {
    title: pageTitle,
    description: metaDescription,
    canonicalUrl,
    robots: 'noindex, follow'
  });

  const semanticBody = `
      <main class="min-h-screen bg-[#050505] text-neutral-100 p-6 sm:p-12 max-w-3xl mx-auto font-sans space-y-6">
        <h1 class="text-3xl font-black text-white">404 — Title or Page Not Found</h1>
        <p class="text-sm text-neutral-300">We could not find a matching movie, TV series, or page for <code>${escapeHtml(pathname)}</code>.</p>
        <div class="flex flex-wrap gap-3 text-sm">
          <a href="/" class="px-4 py-2 bg-rose-600 text-white rounded-xl font-bold">Browse Movies</a>
          <a href="/series" class="px-4 py-2 bg-white/10 text-white rounded-xl font-bold">Browse TV Series</a>
        </div>
      </main>`;

  return replaceRootContent(withHead, semanticBody);
}

/**
 * Preserve self-canonical when an upstream catalog API temporarily times out
 * @param {string} baseHtmlTemplate
 * @param {string} pathname
 * @param {string} [fallbackTitle]
 * @returns {string}
 */
export function buildTimeoutFallbackHtml(baseHtmlTemplate, pathname, fallbackTitle) {
  const canonicalUrl = `${SITE_BASE_URL}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  const title = fallbackTitle || 'CineVault By Sasuu — HD Movie & TV Series Library';
  return applyHeadMetadata(baseHtmlTemplate, {
    title,
    description: DEFAULT_DESCRIPTION,
    canonicalUrl,
    robots: 'index, follow, max-image-preview:large'
  });
}
