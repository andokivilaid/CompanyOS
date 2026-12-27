/**
 * What the onboarding chat reads before it writes: the company's own home page,
 * and web search results. Both are outside text. They reach the model framed
 * as such, and only as facts for a text the person who asked reads.
 */
import { config } from '../../../config';
import { scrapePage, webSearch } from '../../../router/services/web-read';
import { parseLinkMeta } from '../../../shared/html-link-meta';

const PAGE_CHARS = 9_000;
/** Below this the page is a JavaScript shell: search results describe the company instead. */
const THIN_PAGE_CHARS = 300;
const PAGE_DEADLINE_MS = 7_000;
const SEARCH_DEADLINE_MS = 5_000;

/** `https://www.Contoso.com/about` → `contoso.com`; null for text that names no public host. */
export function websiteHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text || text.length > 253 || /\s/.test(text)) return null;
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    const host = url.hostname.replace(/^www\./, '');
    // A name with a letters-only last label: no IP address, no `localhost`.
    return /^(?:[a-z0-9-]{1,63}\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

const within = <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([work.catch(() => fallback), new Promise<T>((resolve) => setTimeout(resolve, ms, fallback))]);

async function readPage(host: string): Promise<string> {
  const res = await scrapePage({ url: `https://${host}/`, formats: ['html'] });
  if (!res?.ok) return '';
  const { data } = (await res.json()) as { data?: { markdown?: string; html?: string } };
  const meta = parseLinkMeta(data?.html ?? '', `https://${host}/`);
  return [meta.title, meta.description, data?.markdown?.replace(/\n{3,}/g, '\n\n')].filter(Boolean).join('\n').slice(0, PAGE_CHARS);
}

export interface SearchHit {
  title: string;
  url: string;
  content: string;
}

/** The top results of each query, one per page. Empty when search is off or fails. */
export async function searchHits(queries: readonly string[], perQuery: number, onSearch: () => void): Promise<SearchHit[]> {
  if (!config.SERPER_API_KEY) return [];
  const answers = await Promise.all(
    queries.map((query) => {
      onSearch();
      return within(
        webSearch({ query: query.slice(0, 200), max_results: perQuery }).then(async (res) =>
          res ? ((await res.json()) as { results?: SearchHit[] }).results ?? [] : [],
        ),
        SEARCH_DEADLINE_MS,
        [],
      );
    }),
  );
  const seen = new Set<string>();
  return answers.flat().filter((hit) => /^https?:\/\//.test(hit.url) && !seen.has(hit.url) && Boolean(seen.add(hit.url)));
}

export const hitsText = (hits: readonly SearchHit[]): string =>
  hits.map((hit) => `- ${hit.title} (${hit.url}): ${hit.content.slice(0, 400)}`).join('\n');

/** Text about a company: its home page, or what search says when there is no address or the page has no text. Null when neither helps. */
export async function readCompany(
  { host, name }: { host: string | null; name: string },
  { search, onSearch }: { search: boolean; onSearch: () => void },
): Promise<string | null> {
  const page = host ? await within(readPage(host), PAGE_DEADLINE_MS, '') : '';
  if (page.length >= THIN_PAGE_CHARS || !search) return page || null;
  const found = hitsText(await searchHits([host ?? `${name} company`], 5, onSearch));
  return [page, found].filter(Boolean).join('\n') || null;
}
