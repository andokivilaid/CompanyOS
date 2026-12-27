import type { ProxyServiceConfig } from '../../config/proxy-services';
import { logger } from '../../../lib/logger';
import { scrapePage, webSearch } from '../../services/web-read';

/**
 * The router's fallback for web search and page reading (KRTX-5162). It
 * serves a session's `tavily /search` and `firecrawl /v1|v2/scrape` when the
 * paid provider cannot: the Kortix key is unset, the provider refuses Kortix's
 * account (over quota, rate limit, refused key). A provider 5xx still passes
 * through (KRTX-2073). Unsetting `TAVILY_API_KEY` or
 * `FIRECRAWL_API_KEY` makes the fallback the only backend. The answer
 * keeps the provider's JSON shape, so the session tools do not change. A
 * fallback answer is not billed (the reservation is refunded or never made).
 *
 * - Search: Google results through Kortix's Serper key (`SERPER_API_KEY`,
 *   already funded for `image_search`; Serper lists $1 per 1,000 queries,
 *   Tavily $8 per 1,000 credits). `topic: 'news'` uses Serper's news search.
 *   At most 20 results. No images; an answer only from Serper's answer box.
 * - Scrape: one GET through `safeEgressFetch` (private and metadata addresses
 *   refused, every redirect checked again), at most 2 MB, readable text of
 *   the HTML. No JavaScript rendering and no PDF.
 *
 * ponytail: search still needs one paid provider; keyless engines
 * (DuckDuckGo) answer datacenter IPs with a bot challenge. The upgrade path
 * is a self-hosted SearXNG JSON endpoint as a second `webSearch()` backend.
 */

/**
 * The fallback answer for a managed request, or null when the route has no
 * fallback or the fallback cannot serve it either.
 */
export async function serveWebFallback(
  service: ProxyServiceConfig,
  subPath: string,
  body: ArrayBuffer | string | undefined,
  reason: string,
): Promise<Response | null> {
  const fallback =
    service.name === 'tavily' && subPath === '/search'
      ? { backend: 'serper', serve: webSearch }
      : service.name === 'firecrawl' && (subPath === '/v1/scrape' || subPath === '/v2/scrape')
        ? { backend: 'fetch', serve: scrapePage }
        : null;
  if (!fallback) return null;
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
  } catch {
    return null;
  }
  let response: Response | null = null;
  try {
    response = await fallback.serve(request);
  } catch (error) {
    logger.warn(`[PROXY] ${service.name} fallback ${fallback.backend} failed on ${subPath}: ${String(error).slice(0, 200).replace(/https?:\/\/\S+/g, '<url>')}`);
  }
  const backend = response ? fallback.backend : 'none';
  logger.info(`[PROXY] ${service.name} ${subPath} served by ${backend} (${reason})`, { backend, fallback_reason: reason });
  response?.headers.set('X-Kortix-Backend', backend);
  return response;
}
