#!/usr/bin/env node
/**
 * Post-deploy live smoke check for The Financial Crimes (https://financialcrimes.fyi).
 *
 * Verifies that the deployed Cloudflare site matches the repository's current
 * `content/editions/latest.json` and `content/ledger/rollup-stats.json`:
 *   1. GET /                        -> HTTP 200, contains volume, display_date, and lead_hero slug
 *   2. GET /ledger-index.json       -> HTTP 200, JSON total === rollup.total_cases, includes front-page slugs
 *   3. GET /edition/<edition_date>  -> HTTP 200, contains lead_hero slug
 *   4. GET /rss.xml                 -> HTTP 200, contains lead_hero slug
 *   5. GET /og/<lead_hero>.png      -> HTTP 200, image/png, non-empty
 *
 * Retries automatically to absorb brief Cloudflare edge propagation delays.
 *
 * Usage:
 *   node scripts/smoke-live.mjs [--base-url https://financialcrimes.fyi] [--attempts 6] [--delay-ms 3000]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_BASE_URL = 'https://financialcrimes.fyi';
export const DEFAULT_ATTEMPTS = 6;
export const DEFAULT_DELAY_MS = 3000;

/** Load expected live edition + rollup facts from disk. */
export async function loadExpectedState(root = process.cwd()) {
  const [latestRaw, rollupRaw] = await Promise.all([
    fs.readFile(path.join(root, 'content', 'editions', 'latest.json'), 'utf-8'),
    fs.readFile(path.join(root, 'content', 'ledger', 'rollup-stats.json'), 'utf-8'),
  ]);
  const edition = JSON.parse(latestRaw);
  const rollup = JSON.parse(rollupRaw);

  const frontSlugs = [
    edition?.slots?.lead_hero,
    edition?.slots?.lead_live,
    edition?.slots?.lead_right,
  ].filter((s) => typeof s === 'string' && s.length > 0);

  return {
    editionDate: String(edition.edition_date),
    volume: String(edition.volume),
    displayDate: String(edition.display_date),
    leadHero: String(edition.slots.lead_hero),
    frontSlugs,
    totalCases: Number(rollup.total_cases),
    resolvedDisplay: String(rollup.total_loot_resolved_display ?? rollup.total_loot_display),
    allegedDisplay: String(rollup.total_loot_alleged_display ?? '$0'),
  };
}

function buildUrl(baseUrl, pathname, bustToken) {
  const base = baseUrl.replace(/\/+$/, '');
  const sep = pathname.includes('?') ? '&' : '?';
  return `${base}${pathname}${sep}fc_smoke=${encodeURIComponent(bustToken)}`;
}

/** Run one full verification pass and return an array of failure messages (empty = pass). */
export async function runSingleCheck({ expected, baseUrl = DEFAULT_BASE_URL, fetchImpl = fetch, bustToken = String(Date.now()) }) {
  const failures = [];
  const headers = {
    'User-Agent': 'TheFinancialCrimes-SmokeCheck/1.0',
    'Cache-Control': 'no-cache',
  };

  const get = async (pathname) => {
    const url = buildUrl(baseUrl, pathname, bustToken);
    try {
      const res = await fetchImpl(url, { headers, redirect: 'follow' });
      return { res, url, err: null };
    } catch (err) {
      return { res: null, url, err: err instanceof Error ? err.message : String(err) };
    }
  };

  // 1. Homepage HTML
  {
    const { res, err } = await get('/');
    if (err || !res) {
      failures.push(`GET /: request failed (${err})`);
    } else if (res.status !== 200) {
      failures.push(`GET /: expected HTTP 200, got ${res.status}`);
    } else {
      const html = await res.text();
      if (!html.includes(expected.volume)) {
        failures.push(`GET /: missing expected edition volume "${expected.volume}"`);
      }
      if (!html.includes(expected.displayDate)) {
        failures.push(`GET /: missing expected edition display_date "${expected.displayDate}"`);
      }
      if (!html.includes(expected.leadHero)) {
        failures.push(`GET /: missing expected lead_hero slug "${expected.leadHero}"`);
      }
    }
  }

  // 2. Ledger JSON index
  {
    const { res, err } = await get('/ledger-index.json');
    if (err || !res) {
      failures.push(`GET /ledger-index.json: request failed (${err})`);
    } else if (res.status !== 200) {
      failures.push(`GET /ledger-index.json: expected HTTP 200, got ${res.status}`);
    } else {
      let json;
      try {
        json = await res.json();
      } catch (parseErr) {
        failures.push(`GET /ledger-index.json: invalid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`);
      }
      if (json) {
        if (json.total !== expected.totalCases) {
          failures.push(`GET /ledger-index.json: expected total=${expected.totalCases}, got ${json.total}`);
        }
        const liveSlugs = new Set((json.entries ?? []).map((e) => e?.slug));
        for (const slug of expected.frontSlugs) {
          if (!liveSlugs.has(slug)) {
            failures.push(`GET /ledger-index.json: missing front-page slug "${slug}"`);
          }
        }
      }
    }
  }

  // 3. Dated edition page
  {
    const editionPath = `/edition/${expected.editionDate}`;
    const { res, err } = await get(editionPath);
    if (err || !res) {
      failures.push(`GET ${editionPath}: request failed (${err})`);
    } else if (res.status !== 200) {
      failures.push(`GET ${editionPath}: expected HTTP 200, got ${res.status}`);
    } else {
      const html = await res.text();
      if (!html.includes(expected.leadHero)) {
        failures.push(`GET ${editionPath}: missing lead_hero slug "${expected.leadHero}"`);
      }
    }
  }

  // 4. RSS feed
  {
    const { res, err } = await get('/rss.xml');
    if (err || !res) {
      failures.push(`GET /rss.xml: request failed (${err})`);
    } else if (res.status !== 200) {
      failures.push(`GET /rss.xml: expected HTTP 200, got ${res.status}`);
    } else {
      const xml = await res.text();
      if (!xml.includes(expected.leadHero)) {
        failures.push(`GET /rss.xml: missing lead_hero slug "${expected.leadHero}"`);
      }
    }
  }

  // 5. Lead hero OG card image
  {
    const ogPath = `/og/${expected.leadHero}.png`;
    const { res, err } = await get(ogPath);
    if (err || !res) {
      failures.push(`GET ${ogPath}: request failed (${err})`);
    } else if (res.status !== 200) {
      failures.push(`GET ${ogPath}: expected HTTP 200, got ${res.status}`);
    } else {
      const contentType = res.headers.get('content-type') ?? '';
      const bytes = (await res.arrayBuffer()).byteLength;
      if (!contentType.toLowerCase().includes('image/png')) {
        failures.push(`GET ${ogPath}: expected image/png, got "${contentType}"`);
      }
      if (bytes < 1024) {
        failures.push(`GET ${ogPath}: PNG unexpectedly small (${bytes} bytes)`);
      }
    }
  }

  return failures;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry wrapper around runSingleCheck for edge propagation tolerance. */
export async function verifyLiveSite({
  root = process.cwd(),
  baseUrl = process.env.FC_LIVE_URL || DEFAULT_BASE_URL,
  attempts = DEFAULT_ATTEMPTS,
  delayMs = DEFAULT_DELAY_MS,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
} = {}) {
  const expected = await loadExpectedState(root);
  let lastFailures = [];

  for (let attempt = 1; attempt <= attempts; attempt++) {
    lastFailures = await runSingleCheck({
      expected,
      baseUrl,
      fetchImpl,
      bustToken: `${Date.now()}-${attempt}`,
    });
    if (lastFailures.length === 0) {
      return { ok: true, attempts: attempt, expected, failures: [] };
    }
    if (attempt < attempts && delayMs > 0) {
      await sleepImpl(delayMs);
    }
  }

  return { ok: false, attempts, expected, failures: lastFailures };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg === '--attempts' && argv[i + 1]) opts.attempts = Number(argv[++i]);
    else if (arg === '--delay-ms' && argv[i + 1]) opts.delayMs = Number(argv[++i]);
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const baseUrl = opts.baseUrl || process.env.FC_LIVE_URL || DEFAULT_BASE_URL;
  const result = await verifyLiveSite({ ...opts, baseUrl });

  if (result.ok) {
    const { expected } = result;
    console.log(
      `✅ Live smoke check passed (${baseUrl}, attempt ${result.attempts}): ${expected.editionDate} (${expected.volume}), ${expected.totalCases} cases, resolved ${expected.resolvedDisplay} + alleged ${expected.allegedDisplay}, lead_hero=${expected.leadHero}.`
    );
    return;
  }

  console.error(`❌ Live smoke check failed (${baseUrl}) after ${result.attempts} attempt(s):`);
  for (const f of result.failures) {
    console.error(`   - ${f}`);
  }
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`❌ Live smoke check crashed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
