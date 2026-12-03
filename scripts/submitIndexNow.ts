import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { submitSitemapToIndexNow, submitUrlsToIndexNow } from '../src/utils/indexNow.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const explicitUrls = args.filter(a => a.startsWith('http://') || a.startsWith('https://') || a.startsWith('/'));

  if (explicitUrls.length > 0) {
    console.log(`Submitting ${explicitUrls.length} explicit URL(s) to IndexNow...`);
    const summary = await submitUrlsToIndexNow(explicitUrls, { dryRun });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const sitemapPath = path.resolve(__dirname, '../public/sitemap.xml');
  console.log(`Submitting all canonical sitemap URLs in batches${dryRun ? ' (dry-run)' : ''}...`);
  const summary = await submitSitemapToIndexNow({ sitemapPath, batchSize: 2000, dryRun });

  console.log(`Host: ${summary.host}`);
  console.log(`Key location: ${summary.keyLocation}`);
  console.log(`Total URLs: ${summary.totalUrls} across ${summary.batches} batch(es)`);

  for (const r of summary.results) {
    console.log(
      `[Batch ${r.batchIndex}/${summary.batches}] ${r.endpoint} (${r.urlCount} URLs) -> ${r.status} ${r.ok ? 'OK' : 'WARN'} ${r.message}`
    );
  }
}

main().catch(err => {
  console.error('IndexNow submission failed:', err);
  process.exit(1);
});
