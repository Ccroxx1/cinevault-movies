import fs from 'fs';
import path from 'path';

export const INDEXNOW_HOST = 'www.moviesandseries.xyz';
export const DEFAULT_INDEXNOW_KEY = '270e74e5dd8240a79bcaaaae8ca88614';
export const LEGACY_INDEXNOW_KEY = 'e35378d088b04d1694d7df64ce04a4dc';

export const INDEXNOW_ENDPOINTS = [
  'https://api.indexnow.org/indexnow',
  'https://www.bing.com/indexnow'
];

export function getActiveIndexNowKey(): string {
  const envKey = typeof process !== 'undefined' && process.env?.INDEXNOW_KEY
    ? process.env.INDEXNOW_KEY.trim()
    : '';
  return /^[a-zA-Z0-9-]{8,128}$/.test(envKey) ? envKey : DEFAULT_INDEXNOW_KEY;
}

export function getIndexNowKeyFiles(): string[] {
  return Array.from(new Set([getActiveIndexNowKey(), DEFAULT_INDEXNOW_KEY, LEGACY_INDEXNOW_KEY]));
}

export function extractUrlsFromSitemap(sitemapPath?: string): string[] {
  const candidates = sitemapPath
    ? [sitemapPath]
    : [
        path.resolve(process.cwd(), 'public/sitemap.xml'),
        path.resolve(process.cwd(), 'dist/sitemap.xml')
      ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const content = fs.readFileSync(candidate, 'utf-8');
    const matches = content.match(/<loc>(https?:\/\/[^<]+)<\/loc>/g);
    if (!matches || matches.length === 0) continue;

    const seen = new Set<string>();
    const urls: string[] = [];
    for (const m of matches) {
      const url = m.replace(/<\/?loc>/g, '').trim();
      try {
        const parsed = new URL(url);
        if (parsed.hostname === INDEXNOW_HOST && !seen.has(url)) {
          seen.add(url);
          urls.push(url);
        }
      } catch {
        // skip invalid URLs
      }
    }
    return urls;
  }

  return [];
}

export interface IndexNowEndpointResult {
  endpoint: string;
  batchIndex: number;
  urlCount: number;
  status: number;
  ok: boolean;
  message: string;
}

export interface IndexNowSubmissionSummary {
  host: string;
  keyLocation: string;
  totalUrls: number;
  batches: number;
  dryRun: boolean;
  results: IndexNowEndpointResult[];
}

export async function submitUrlsToIndexNow(
  rawUrls: string[],
  options: {
    batchSize?: number;
    dryRun?: boolean;
    endpoints?: string[];
  } = {}
): Promise<IndexNowSubmissionSummary> {
  const key = getActiveIndexNowKey();
  const keyLocation = `https://${INDEXNOW_HOST}/${key}.txt`;
  const batchSize = Math.min(Math.max(options.batchSize ?? 2000, 1), 10000);
  const endpoints = options.endpoints && options.endpoints.length > 0
    ? options.endpoints
    : INDEXNOW_ENDPOINTS;

  const seen = new Set<string>();
  const validUrls: string[] = [];
  for (const raw of rawUrls) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const u = trimmed.startsWith('/')
        ? new URL(trimmed, `https://${INDEXNOW_HOST}`)
        : new URL(trimmed);
      if (u.hostname === INDEXNOW_HOST && (u.protocol === 'https:' || u.protocol === 'http:')) {
        const normalized = u.toString();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          validUrls.push(normalized);
        }
      }
    } catch {
      // ignore invalid url
    }
  }

  const chunks: string[][] = [];
  for (let i = 0; i < validUrls.length; i += batchSize) {
    chunks.push(validUrls.slice(i, i + batchSize));
  }

  const results: IndexNowEndpointResult[] = [];
  if (options.dryRun || chunks.length === 0) {
    return {
      host: INDEXNOW_HOST,
      keyLocation,
      totalUrls: validUrls.length,
      batches: chunks.length,
      dryRun: Boolean(options.dryRun),
      results
    };
  }

  for (let batchIndex = 0; batchIndex < chunks.length; batchIndex++) {
    const batch = chunks[batchIndex];
    const payload = {
      host: INDEXNOW_HOST,
      key,
      keyLocation,
      urlList: batch
    };

    for (const endpoint of endpoints) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'User-Agent': `Mozilla/5.0 (compatible; CineVault/1.0; +https://${INDEXNOW_HOST})`
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(15000)
        });
        const bodyText = await res.text().catch(() => '');
        results.push({
          endpoint,
          batchIndex: batchIndex + 1,
          urlCount: batch.length,
          status: res.status,
          ok: res.ok,
          message: bodyText ? bodyText.slice(0, 200) : res.statusText
        });
      } catch (err: any) {
        results.push({
          endpoint,
          batchIndex: batchIndex + 1,
          urlCount: batch.length,
          status: 0,
          ok: false,
          message: err?.message || 'Network request failed'
        });
      }
    }
  }

  return {
    host: INDEXNOW_HOST,
    keyLocation,
    totalUrls: validUrls.length,
    batches: chunks.length,
    dryRun: false,
    results
  };
}

export async function submitSitemapToIndexNow(options: {
  sitemapPath?: string;
  batchSize?: number;
  dryRun?: boolean;
  maxUrls?: number;
} = {}): Promise<IndexNowSubmissionSummary> {
  let urls = extractUrlsFromSitemap(options.sitemapPath);
  if (options.maxUrls && options.maxUrls > 0) {
    urls = urls.slice(0, options.maxUrls);
  }
  return submitUrlsToIndexNow(urls, {
    batchSize: options.batchSize,
    dryRun: options.dryRun
  });
}
