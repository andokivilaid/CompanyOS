/**
 * Read the public web from the Kortix API: a Google search through Kortix's
 * Serper key, and the readable text of one page. The router's fallback
 * (`routes/proxy/web-fallback.ts`), the EU boundary and the onboarding chat
 * use them.
 */
import { extractReadableHtml } from '@kortix/shared/tools';
import { readCapped } from '../../channels/core/download';
import { config } from '../../config';
import { safeEgressFetch } from '../../shared/ssrf-guard';

const SEARCH_TIMEOUT_MS = 10_000;
const PAGE_TIMEOUT_MS = 20_000;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'Mozilla/5.0 (compatible; KortixFetch/1.0; +https://kortix.com)';

/** Google results through Kortix's Serper key in Tavily's shape, or null when the key is unset or Serper refuses. */
export async function webSearch(request: Record<string, unknown>): Promise<Response | null> {
  const query = String(request.query ?? '').trim();
  if (!query || !config.SERPER_API_KEY) return null;
  const max = Math.max(1, Math.min(Number(request.max_results) || 5, 20));
  const started = Date.now();
  const news = request.topic === 'news';
  const upstream = await fetch(`${config.SERPER_API_URL}/${news ? 'news' : 'search'}`, {
    method: 'POST',
    headers: { 'X-API-KEY': config.SERPER_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: query, num: max }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!upstream.ok) return null;
  type Hit = { title?: string; link?: string; snippet?: string; date?: string };
  const data = (await upstream.json()) as { answerBox?: { answer?: string; snippet?: string }; organic?: Hit[]; news?: Hit[] };
  return Response.json({
    query,
    answer: data.answerBox?.answer ?? data.answerBox?.snippet ?? '',
    results: ((news ? data.news : data.organic) ?? []).slice(0, max).map((r) => ({
      title: r.title ?? '',
      url: r.link ?? '',
      content: r.snippet ?? '',
      ...(r.date ? { published_date: r.date } : {}),
    })),
    images: [],
    response_time: (Date.now() - started) / 1000,
  });
}

/**
 * The page's readable text in Firecrawl's scrape shape (a failure for an HTTP
 * error page), or null for a non-text page or one over 2 MB. Also the page
 * reader inside the EU data boundary (eu-boundary.ts): the GET runs from the
 * Kortix API, in the EU.
 */
export async function scrapePage(request: Record<string, unknown>): Promise<Response | null> {
  const url = String(request.url ?? '');
  if (!url) return null;
  const page = await safeEgressFetch(url, {
    allowHttp: true,
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  });
  if (!page.ok) {
    await page.body?.cancel().catch(() => {});
    // An error page is no source: Firecrawl's failure shape, which scrape_webpage reports as a failed URL.
    // 424, not 5xx: the page failed, not Kortix, so it stays out of the API's 5xx error counts.
    return Response.json({ success: false, error: `The page answered HTTP ${page.status}` }, { status: 424 });
  }
  const contentType = page.headers.get('content-type') ?? '';
  if (contentType && !/^(?:text\/|application\/(?:[a-z0-9!#$&^_.+-]+\+)?(?:json|xml)(?:\s*;|$))/i.test(contentType)) {
    await page.body?.cancel().catch(() => {});
    return null; // a PDF or an image: the provider's job
  }
  const bytes = await readCapped(page, PAGE_MAX_BYTES);
  if (!bytes) return null;
  const raw = new TextDecoder().decode(bytes);
  const { title, text: markdown } = /html/i.test(contentType) || raw.trimStart().startsWith('<')
    ? extractReadableHtml(raw)
    : { title: undefined, text: raw };
  const formats = Array.isArray(request.formats) ? request.formats : [];
  return Response.json({
    success: true,
    data: {
      markdown,
      ...(formats.includes('html') ? { html: raw } : {}),
      metadata: { title: title ?? '', sourceURL: url, statusCode: page.status, contentType },
    },
  });
}
