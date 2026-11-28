import { describe, expect, it } from 'vitest';
import { loadExpectedState, runSingleCheck, verifyLiveSite } from '../scripts/smoke-live.mjs';

type ExpectedState = Awaited<ReturnType<typeof loadExpectedState>>;

function makeResponse(
  body: BodyInit,
  { status = 200, contentType = 'text/html; charset=utf-8' } = {}
): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

function makeHealthyFetch(
  expected: ExpectedState,
  overrides: Record<string, () => Response> = {}
): typeof fetch {
  const pngBytes = new Uint8Array(2048).fill(0x89);
  return async (input: string | URL | Request) => {
    const rawUrl = typeof input === 'string' || input instanceof URL ? input : input.url;
    const pathname = new URL(rawUrl).pathname;
    if (pathname in overrides) return overrides[pathname]();
    if (pathname === '/') {
      return makeResponse(
        `<html><body>${expected.volume} — ${expected.displayDate} /article/${expected.leadHero}</body></html>`
      );
    }
    if (pathname === '/ledger-index.json') {
      return makeResponse(
        JSON.stringify({
          total: expected.totalCases,
          entries: expected.frontSlugs.map((slug: string) => ({ slug })),
        }),
        { contentType: 'application/json; charset=utf-8' }
      );
    }
    if (pathname === `/edition/${expected.editionDate}`) {
      return makeResponse(`<html><body>/article/${expected.leadHero}</body></html>`);
    }
    if (pathname === '/rss.xml') {
      return makeResponse(
        `<rss><channel><item><link>https://financialcrimes.fyi/article/${expected.leadHero}</link></item></channel></rss>`,
        { contentType: 'application/xml' }
      );
    }
    if (pathname === `/og/${expected.leadHero}.png`) {
      return makeResponse(pngBytes, { contentType: 'image/png' });
    }
    return makeResponse('not found', { status: 404 });
  };
}

describe('scripts/smoke-live.mjs', () => {
  it('passes when all live endpoints match latest.json and rollup-stats.json', async () => {
    const expected = await loadExpectedState(process.cwd());
    const failures = await runSingleCheck({
      expected,
      baseUrl: 'https://financialcrimes.fyi',
      fetchImpl: makeHealthyFetch(expected),
      bustToken: 'test-1',
    });
    expect(failures).toEqual([]);
  });

  it('flags stale edition volume, case count mismatch, and missing OG card', async () => {
    const expected = await loadExpectedState(process.cwd());
    const failures = await runSingleCheck({
      expected,
      baseUrl: 'https://financialcrimes.fyi',
      fetchImpl: makeHealthyFetch(expected, {
        '/': () => makeResponse('<html><body>Vol. I, No. 0 — old date</body></html>'),
        '/ledger-index.json': () =>
          makeResponse(JSON.stringify({ total: expected.totalCases - 5, entries: [] }), {
            contentType: 'application/json',
          }),
        [`/og/${expected.leadHero}.png`]: () => makeResponse('missing', { status: 404 }),
      }),
      bustToken: 'test-2',
    });

    expect(failures.some((f: string) => f.includes('missing expected edition volume'))).toBe(true);
    expect(failures.some((f: string) => f.includes(`expected total=${expected.totalCases}`))).toBe(true);
    expect(failures.some((f: string) => f.includes(`/og/${expected.leadHero}.png`))).toBe(true);
  });

  it('retries and succeeds once edge propagation catches up', async () => {
    const expected = await loadExpectedState(process.cwd());
    const healthy = makeHealthyFetch(expected);
    let callsToHome = 0;

    const result = await verifyLiveSite({
      root: process.cwd(),
      baseUrl: 'https://financialcrimes.fyi',
      attempts: 3,
      delayMs: 1,
      sleepImpl: async () => {},
      fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' || input instanceof URL ? input : input.url;
        if (new URL(rawUrl).pathname === '/') {
          callsToHome += 1;
          if (callsToHome === 1) return makeResponse('stale', { status: 503 });
        }
        return healthy(input, init);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.failures).toEqual([]);
  });
});
