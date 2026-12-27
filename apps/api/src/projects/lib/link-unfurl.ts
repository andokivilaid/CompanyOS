/**
 * The title, site name and icon of a channel link (`project_space_links`),
 * fetched by the server in the background (job `link-unfurl`), never in the
 * request that shared the link.
 *
 * The URL comes from a person's message, so every fetch goes through
 * `safeEgressFetch`: private, loopback, link-local and metadata addresses are
 * refused after DNS resolution, the connect is pinned to the checked address,
 * and each redirect is checked again. No cookies or credentials are sent.
 * Limits: GET, 5 s for the whole fetch and read, at most 3 redirects, at most
 * 256 KB read, `text/html` only. Only `<title>`, `og:title`, `og:site_name`
 * and the icon `<link>` are read. The icon is stored as a URL, only when it
 * passes the same address check; the API never fetches or proxies it.
 */
import { projectSpaceLinks, projectSpaces } from '@kortix/db';
import { and, eq, gt, ne } from 'drizzle-orm';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { enqueueJobs, registerJobHandler } from '../../shared/job-queue';
import { assertSafeEgressUrl, safeEgressFetch, UnsafeEgressError } from '../../shared/ssrf-guard';
import { errorMessage } from '../../shared/error-message';
import { parseLinkMeta, readCapped, type LinkMeta } from '../../shared/html-link-meta';

export { parseLinkMeta, type LinkMeta };

const LINK_UNFURL_QUEUE = 'link-unfurl';
export const UNFURL_TIMEOUT_MS = 5_000;
export const UNFURL_MAX_BYTES = 256 * 1024;
const UNFURL_MAX_REDIRECTS = 3;
/** A fetched link is fetched again after this long. */
const FRESH_MS = 7 * 24 * 60 * 60_000;
/** A failed fetch is not tried again before this long. */
const FAILED_BACKOFF_MS = 24 * 60 * 60_000;
const USER_AGENT = 'KortixLinkPreview/1.0 (+https://kortix.com)';

/**
 * Page fetches stay on the default ports (80, 443) and never go from https
 * to http on a redirect.
 */
function checkPageUrl(url: URL, from: URL | null): void {
  if (url.port !== '') throw new UnsafeEgressError('only ports 80 and 443', url.href);
  if (from?.protocol === 'https:' && url.protocol === 'http:') throw new UnsafeEgressError('https to http redirect', url.href);
}

/**
 * Fetch one link's page and read its title, site name and icon. Throws on a
 * refused address, a timeout, too many redirects or a non-2xx answer. A page
 * that is not HTML answers no title (its body is not read).
 */
export async function fetchLinkMeta(
  url: string,
  deps: { fetch?: typeof safeEgressFetch; timeoutMs?: number } = {},
): Promise<LinkMeta> {
  const controller = new AbortController();
  // One deadline for the redirects and the body read: a slow body cannot hold the job.
  const timer = setTimeout(
    () => controller.abort(new DOMException('link fetch timed out', 'TimeoutError')),
    deps.timeoutMs ?? UNFURL_TIMEOUT_MS,
  );
  try {
    const deadline = new Promise<never>((_, reject) =>
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }),
    );
    const work = async (): Promise<LinkMeta> => {
      const res = await (deps.fetch ?? safeEgressFetch)(url, {
        method: 'GET',
        allowHttp: true,
        maxRedirects: UNFURL_MAX_REDIRECTS,
        checkUrl: checkPageUrl,
        signal: controller.signal,
        credentials: 'omit',
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml;q=0.9' },
      });
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`status ${res.status}`);
      }
      const type = (res.headers.get('content-type') ?? '').toLowerCase();
      if (!type.includes('text/html') && !type.includes('application/xhtml+xml')) {
        await res.body?.cancel().catch(() => {});
        return { title: null, siteName: null, iconUrl: null, description: null, imageUrl: null };
      }
      const html = new TextDecoder().decode(await readCapped(res, UNFURL_MAX_BYTES));
      const meta = parseLinkMeta(html, url);
      if (meta.iconUrl) {
        // The icon is stored only when it is https on 443 and its host passes the same address check.
        const icon = new URL(meta.iconUrl);
        meta.iconUrl =
          icon.protocol === 'https:' && icon.port === ''
            ? await assertSafeEgressUrl(meta.iconUrl).then(
                () => meta.iconUrl,
                () => null,
              )
            : null;
      }
      return meta;
    };
    return await Promise.race([work(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type UnfurlState = { linkId: string; fetchedAt: Date | null; fetchFailedAt: Date | null };

/** The link has no fresh fetch and no failure in the last 24 h. */
export function needsUnfurl(row: Omit<UnfurlState, 'linkId'>, now = Date.now()): boolean {
  if (row.fetchedAt && now - row.fetchedAt.getTime() < FRESH_MS) return false;
  if (row.fetchFailedAt && now - row.fetchFailedAt.getTime() < FAILED_BACKOFF_MS) return false;
  return true;
}

/**
 * Queue a fetch for each link that needs one. One job per link per UTC day:
 * a link shared many times in a day is fetched once. Never throws: a link
 * without a title is still a link.
 */
export async function enqueueLinkUnfurls(rows: UnfurlState[]): Promise<void> {
  const day = Math.floor(Date.now() / (24 * 60 * 60_000));
  const jobs = rows.filter((row) => needsUnfurl(row)).map((row) => ({ key: `${row.linkId}:${day}`, payload: { link_id: row.linkId } }));
  await enqueueJobs(LINK_UNFURL_QUEUE, jobs).catch((err) =>
    logger.warn('[spaces] queueing link unfurls failed', { error: errorMessage(err) }),
  );
}

/**
 * The `link-unfurl` job. Another channel of the same project that fetched the
 * same URL within 7 days lends its values (never across a private channel's
 * boundary); else the page is fetched. A failure
 * records `fetch_failed_at` and is not retried by the queue (the next share
 * after 24 h queues it again).
 */
export async function unfurlLink(linkId: string): Promise<void> {
  try {
    await unfurlLinkUnsafe(linkId);
  } catch {
    // A database error message carries the query parameters, the URL among
    // them: the queue logs and stores only this, and retries with backoff.
    throw new Error('link unfurl: database error');
  }
}

async function unfurlLinkUnsafe(linkId: string): Promise<void> {
  const t = projectSpaceLinks;
  const [row] = await db
    .select({
      projectId: t.projectId,
      spaceId: t.spaceId,
      url: t.url,
      fetchedAt: t.fetchedAt,
      fetchFailedAt: t.fetchFailedAt,
      visibility: projectSpaces.visibility,
    })
    .from(t)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, t.spaceId))
    .where(eq(t.linkId, linkId))
    .limit(1);
  if (!row || !needsUnfurl(row)) return;
  // ponytail: reuse within one project only (served by the project_id index); a url index if cross-project reuse matters.
  // Never across a private boundary: a private channel's link borrows only
  // from its own channel, a public channel's only from public channels.
  const [cached] = await db
    .select({ fetchedTitle: t.fetchedTitle, siteName: t.siteName, iconUrl: t.iconUrl, fetchedAt: t.fetchedAt })
    .from(t)
    .innerJoin(projectSpaces, eq(projectSpaces.spaceId, t.spaceId))
    .where(
      and(
        eq(t.projectId, row.projectId),
        eq(t.url, row.url),
        ne(t.linkId, linkId),
        gt(t.fetchedAt, new Date(Date.now() - FRESH_MS)),
        row.visibility === 'private' ? eq(t.spaceId, row.spaceId) : eq(projectSpaces.visibility, 'public'),
      ),
    )
    .limit(1);
  if (cached) {
    await db.update(t).set({ ...cached, fetchFailedAt: null }).where(eq(t.linkId, linkId));
    return;
  }
  try {
    const meta = await fetchLinkMeta(row.url);
    await db
      .update(t)
      .set({ fetchedTitle: meta.title, siteName: meta.siteName, iconUrl: meta.iconUrl, fetchedAt: new Date(), fetchFailedAt: null })
      .where(eq(t.linkId, linkId));
  } catch (err) {
    // Neither the URL nor its host is logged: they come from a person's message.
    const reason = err instanceof UnsafeEgressError ? 'unsafe_egress' : err instanceof Error ? err.name : 'error';
    logger.info('[spaces] link unfurl failed', { linkId, reason });
    await db.update(t).set({ fetchFailedAt: new Date() }).where(eq(t.linkId, linkId));
  }
}

registerJobHandler(LINK_UNFURL_QUEUE, (job) => unfurlLink(String(job.payload.link_id ?? '')), 60_000);
