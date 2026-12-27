import { formatSubprocessorDate } from '@kortix/shared/subprocessors';
import { dataBoundaryRefusal, EU_WEB_SEARCH_FROM, euWebSearchState } from '../../../accounts/data-boundary-core';
import { config } from '../../../config';
import { logger } from '../../../lib/logger';
import type { ProxyServiceConfig } from '../../config/proxy-services';
import { refundToolReservation, reserveToolProxyCredits } from './helpers';
import { scrapePage } from '../../services/web-read';

/**
 * The router for an account with the EU data boundary on
 * (accounts/data-boundary.ts), for the HTTP route and Kortix Toolbox's web
 * tools alike (handlers.ts `callKortixProxy`). Its requests never reach
 * Tavily, Serper or Firecrawl, which run in the United States (decision
 * 2026-12-06):
 *
 * - A web search (Tavily `/search`, Serper `/search`, Firecrawl `/v1|v2/search`)
 *   runs on Staan (European Perspective SAS, api.staan.ai, OVHcloud France)
 *   and answers in the shape of the route that was called, so the session
 *   tools and voice do not change. Billed `proxy_staan`. A Staan failure is
 *   the answer: no search service outside the EU runs it instead. While
 *   `euWebSearchState` is not `live` (on prod before Staan's subprocessor
 *   effective date, or without `STAAN_API_KEY`), a search answers 403
 *   `data_boundary`.
 * - Reading a page (Firecrawl `/v1|v2/scrape`) is the Kortix API's own GET
 *   (services/web-read.ts `scrapePage`), from the EU. Not billed, as the fallback.
 *   HTML and text only, no JavaScript: anything else answers 424.
 * - Every other route (image, news, video and scholar search, crawl, map)
 *   answers 403 `data_boundary`: no service in the EU serves it.
 *
 * Staan returns at most 10 results, with no answer and no images.
 */

const SEARCH_TIMEOUT_MS = 15_000;
/** Staan's result market. It ranks results; the query's own language still decides which pages match. */
const STAAN_MARKET = 'en-us';
const STAAN_MAX_RESULTS = 10;
const STAAN_MAX_QUERY = 400;

type Hit = { title: string; url: string; content: string; published_date?: string };
type Search = {
  query: string;
  max: number;
  render: (hits: Hit[], query: string, seconds: number) => unknown;
};

const count = (value: unknown, fallback: number) =>
  Math.max(1, Math.min(Number(value) || fallback, STAAN_MAX_RESULTS));

/** The search a route asks for, in the route's own request and response shape, or null for a route that is not a web search. */
function searchOf(service: string, subPath: string, request: Record<string, unknown>): Search | null {
  if (service === 'tavily' && subPath === '/search') {
    return {
      query: String(request.query ?? ''),
      max: count(request.max_results, 5),
      render: (hits, query, seconds) => ({
        query,
        answer: '',
        results: hits.map((hit) => ({
          title: hit.title,
          url: hit.url,
          content: hit.content,
          ...(hit.published_date ? { published_date: hit.published_date } : {}),
        })),
        images: [],
        response_time: seconds,
      }),
    };
  }
  if (service === 'serper' && subPath === '/search') {
    return {
      query: String(request.q ?? ''),
      max: count(request.num, 10),
      render: (hits, query) => ({
        searchParameters: { q: query },
        organic: hits.map((hit, index) => ({
          title: hit.title,
          link: hit.url,
          snippet: hit.content,
          position: index + 1,
          ...(hit.published_date ? { date: hit.published_date } : {}),
        })),
      }),
    };
  }
  if (service === 'firecrawl' && (subPath === '/v1/search' || subPath === '/v2/search')) {
    const v2 = subPath === '/v2/search';
    return {
      query: String(request.query ?? ''),
      max: count(request.limit, 5),
      render: (hits) => {
        const web = hits.map((hit) => ({ title: hit.title, url: hit.url, description: hit.content }));
        return { success: true, data: v2 ? { web } : web };
      },
    };
  }
  return null;
}

/** What a refused route is called in the sentence an agent reads. */
function featureName(service: string, subPath: string): string {
  if (service === 'serper') {
    const kind = { '/images': 'Image search', '/news': 'News search', '/videos': 'Video search', '/scholar': 'Scholar search' }[subPath];
    if (kind) return kind;
  }
  if (service === 'firecrawl' && /^\/v[12]\/crawl/.test(subPath)) return 'Crawling a website';
  if (service === 'firecrawl' && /^\/v[12]\/map$/.test(subPath)) return 'Mapping a website';
  return `This ${service} request`;
}

const refuse = (error: string) => Response.json(dataBoundaryRefusal('web_search', error), { status: 403 });

const json = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

/** One Staan web search: the hits, or the answer to give instead (Staan refused or did not answer). */
async function staanSearch(query: string): Promise<Hit[] | Response> {
  const unavailable = (upstream_status: number | null) =>
    json(503, {
      error: 'tool_unavailable',
      service: 'staan',
      upstream_status,
      message:
        'Web search is unavailable right now: its search service in the EU (Staan) did not answer. ' +
        'No search service outside the EU runs it instead, because this workspace keeps its data in the EU.',
    });
  let response: Response;
  try {
    response = await fetch(`${config.STAAN_API_URL}/v2/search/web`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.STAAN_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q: query.slice(0, STAAN_MAX_QUERY), market: STAAN_MARKET, extra_snippets: true, max_snippets: 3 }),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
  } catch (error) {
    logger.error(`[PROXY] staan search failed: ${error instanceof Error ? error.name : 'error'}`);
    return unavailable(null);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    // The status and Staan's error code only: an error text can quote the query, and the query is customer data.
    let code = '';
    let message = '';
    try {
      const body = JSON.parse(text) as { code?: unknown; error?: unknown; message?: unknown };
      code = String(body.code ?? body.error ?? '').slice(0, 60);
      message = String(body.message ?? '').slice(0, 200);
    } catch {
      code = '';
    }
    if (response.status === 400) {
      // To the caller only: the message is about the caller's own search.
      return json(400, { error: 'invalid_request', message: `The search service refused this search${message ? `: ${message}` : '.'}` });
    }
    logger.error(`[PROXY] staan search refused: upstream ${response.status}${code ? ` ${code}` : ''}`, {
      upstream_status: response.status,
    });
    return unavailable(response.status);
  }
  type StaanResult = {
    title?: string;
    url?: string;
    snippet?: string;
    published_date?: string;
    extra_snippets?: Array<{ chunk?: string }>;
  };
  const data = (await response.json().catch(() => null)) as { web?: { results?: StaanResult[] } } | null;
  if (!data) return unavailable(response.status);
  return (data.web?.results ?? [])
    .filter((result) => result.url)
    .map((result) => {
      const passages = [result.snippet, ...(result.extra_snippets ?? []).map((extra) => extra.chunk)];
      const content = [...new Set(passages.map((passage) => passage?.trim()).filter(Boolean))].join('\n');
      return {
        title: result.title ?? '',
        url: result.url ?? '',
        content,
        ...(result.published_date ? { published_date: result.published_date } : {}),
      };
    });
}

/** A page read from the EU, in Firecrawl's scrape shape. */
async function readPage(request: Record<string, unknown>): Promise<Response> {
  let page: Response | null;
  try {
    page = await scrapePage(request);
  } catch (error) {
    logger.warn(`[PROXY] eu page read failed: ${error instanceof Error ? error.name : 'error'}`);
    return json(424, { success: false, error: 'The page could not be read.' });
  }
  page ??= json(424, {
    success: false,
    error:
      'This workspace keeps its data in the EU, so Kortix reads web pages itself: HTML and text pages up to 2 MB, ' +
      'without running JavaScript. This page is a PDF, an image, or larger.',
  });
  page.headers.set('X-Kortix-Backend', 'fetch');
  return page;
}

/** The answer to a router request from an account with the EU data boundary on. */
export async function serveInsideEuBoundary(
  service: ProxyServiceConfig,
  subPath: string,
  method: string,
  body: ArrayBuffer | string | undefined,
  accountId: string,
): Promise<Response> {
  const post = method.toUpperCase() === 'POST';
  let request: unknown = null;
  if (post && body !== undefined) {
    try {
      request = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
    } catch {
      request = null;
    }
  }
  const fields = request && typeof request === 'object' && !Array.isArray(request) ? (request as Record<string, unknown>) : {};

  if (post && service.name === 'firecrawl' && (subPath === '/v1/scrape' || subPath === '/v2/scrape')) {
    const page = await readPage(fields);
    logger.info(`[PROXY] firecrawl ${subPath} served by fetch (EU data boundary): ${page.status}`, { backend: 'fetch', status: page.status });
    return page;
  }

  const search = post ? searchOf(service.name, subPath, fields) : null;
  if (!search) {
    const name = featureName(service.name, subPath);
    logger.info(`[PROXY] ${service.name} ${subPath} refused (EU data boundary)`, { backend: 'none', reason: 'no_eu_service' });
    return refuse(`${name} is off in this workspace: it keeps its data in the EU (EU data boundary), and no service in the EU runs it.`);
  }

  const state = euWebSearchState();
  if (state !== 'live') {
    logger.info(`[PROXY] ${service.name} ${subPath} refused (EU data boundary): ${state}`, { backend: 'none', reason: state });
    return refuse(
      state === 'before_date'
        ? `Web search is off in this workspace until ${formatSubprocessorDate(EU_WEB_SEARCH_FROM)}: it keeps its data in the EU ` +
            '(EU data boundary), and from that day web search runs in the EU. Reading a web page works.'
        : 'Web search is off in this workspace: it keeps its data in the EU (EU data boundary), and this deployment has no ' +
            'search service in the EU. Reading a web page works.',
    );
  }
  if (Array.isArray(request)) {
    return json(400, { error: 'invalid_request', message: 'Send one search per request: this workspace searches in the EU, one query at a time.' });
  }
  const query = search.query.trim();
  if (!query) return json(400, { error: 'invalid_request', message: 'The search query is empty.' });

  const reservation = await reserveToolProxyCredits(accountId, 'proxy_staan', `EU web search (Staan): ${service.name} ${subPath}`);
  const started = Date.now();
  const hits = await staanSearch(query);
  if (hits instanceof Response) {
    await refundToolReservation(reservation, 'Tool reservation refund after a failed EU web search (Staan)').catch((error) =>
      logger.error(`[PROXY] Tool reservation refund failed: ${String(error).slice(0, 200)}`),
    );
    return hits;
  }
  logger.info(`[PROXY] ${service.name} ${subPath} served by staan (EU data boundary)`, { backend: 'staan', results: hits.length });
  const response = Response.json(search.render(hits.slice(0, search.max), query, (Date.now() - started) / 1000));
  response.headers.set('X-Kortix-Backend', 'staan');
  return response;
}
