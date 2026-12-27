/**
 * scrape_webpage: the Kortix page scraper (Firecrawl). Kortix maintains this
 * file, and every session loads it; an agent's `tools` grant decides whether
 * that agent can call it. `kortix tools eject scrape_webpage`
 * copies it to `tools/scrape_webpage.ts` for the project to own and change;
 * the copy runs unchanged on every harness.
 *
 * A call is Kortix Toolbox's `scrape_webpage` through the connector gateway, with the
 * session token (`KORTIX_API_URL`, `KORTIX_TOKEN`): the workspace's rules,
 * approvals, call log and credits apply. A
 * box with no Kortix API calls Firecrawl itself with `FIRECRAWL_API_KEY`.
 *
 * The web UI renders a call from the output JSON. A changed copy must keep
 * that shape, or the UI shows the raw output.
 */

/** What a call receives (the project tool contract): the session env, secrets included, and the turn's abort signal. */
interface ToolContext {
  env: Record<string, string | undefined>
  signal?: AbortSignal
}

// Firecrawl documents scrape `timeout` up to 60000ms and can answer past it
// when engines cascade (observed 32s–75s); a lower cap turns slow-but-good
// scrapes into tool timeouts.
const TIMEOUT_MS = 90_000
const RETRIES = 3

/** Kortix Toolbox through the Kortix API and the session token, or Firecrawl and the project's own key. */
function upstream(env: ToolContext['env']): { api: string; key: string } | { base: string; key: string } {
  const api = env.KORTIX_API_URL?.trim().replace(/\/+$/, '')
  if (api) {
    const token = env.KORTIX_TOKEN?.trim()
    if (!token) throw new Error('KORTIX_TOKEN is not set.')
    return { api, key: token }
  }
  const key = env.FIRECRAWL_API_KEY?.trim()
  if (!key) throw new Error('FIRECRAWL_API_KEY is not set.')
  return { base: 'https://api.firecrawl.dev', key }
}

/** Kortix Toolbox reads at most this many pages per call. */
const TOOLBOX_PAGES_PER_CALL = 10

/**
 * One Kortix Toolbox action through the connector gateway, as this session:
 * the workspace's rules, approvals, call log and credits apply, as for every
 * other connector call. Returns the action's JSON.
 */
async function toolbox(api: string, token: string, action: string, args: Record<string, unknown>, signal: AbortSignal): Promise<any> {
  const response = await fetch(`${api.endsWith('/v1') ? api : `${api}/v1`}/connectors/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ connector: 'kortix_toolbox', action, args }),
    signal,
  })
  const body = (await response.json().catch(() => null)) as any
  if (body?.status === 'pending_approval') {
    throw new Error(`A workspace rule holds Kortix Toolbox ${action} for a person's approval. A person decides on the approval card in this session; stop this turn.`)
  }
  if (body?.reason === 'policy_block') throw new Error(`A workspace rule blocks Kortix Toolbox ${action}. A person can change it in the Kortix Toolbox connector's rules.`)
  if (!response.ok || body?.ok !== true) throw new Error(body?.message ?? body?.error ?? body?.reason ?? `Kortix Toolbox answered ${response.status}`)
  const result = body.data?.result ?? body.data
  const text = Array.isArray(result?.content) ? result.content.find((c: any) => c?.type === 'text')?.text : undefined
  if (result?.isError) throw new Error(text ?? `Kortix Toolbox ${action} failed`)
  return result?.structuredContent ?? (typeof text === 'string' ? JSON.parse(text) : result)
}

type ScrapeResult = {
  url: string
  success: boolean
  title?: string
  content?: string
  content_length?: number
  html?: string
  metadata?: Record<string, unknown>
  error?: string
}

async function scrapeOne(base: string, key: string, url: string, includeHtml: boolean, signal?: AbortSignal): Promise<ScrapeResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${base}/v2/scrape`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, formats: includeHtml ? ['markdown', 'html'] : ['markdown'], timeout: 30000 }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      })
      const raw = await response.text()
      const body = JSON.parse(raw) as { success?: boolean; data?: Record<string, unknown>; error?: string }
      if (!response.ok || !body.success) throw new Error(body.error || `${response.status} Error: ${raw}`)
      const data = body.data ?? {}
      const metadata = (data.metadata ?? {}) as Record<string, string>
      const markdown = (data.markdown ?? '') as string
      const html = (data.html ?? '') as string
      return {
        url,
        success: true,
        title: metadata.title ?? '',
        content: markdown,
        content_length: markdown.length,
        ...(includeHtml && html ? { html } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      // Only a timeout is worth a second request; an aborted turn is not.
      if (/timeout/i.test(reason) && attempt < RETRIES && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000))
        continue
      }
      return { url, success: false, error: reason }
    }
  }
}

export default {
  description:
    'Fetch and extract content from web pages using Firecrawl. ' +
    'Converts HTML to clean markdown. ' +
    'Supports multiple URLs separated by commas. ' +
    'Batch URLs in a single call for efficiency. ' +
    'For GitHub URLs, prefer gh CLI via Bash instead.',
  parameters: {
    type: 'object',
    properties: {
      urls: { type: 'string', description: "URLs to scrape, comma-separated (e.g. 'https://example.com/a,https://example.com/b')" },
      include_html: { type: 'boolean', description: 'Include raw HTML alongside markdown. Default: false' },
    },
    required: ['urls'],
  },
  async execute(args: Record<string, any>, { env, signal }: ToolContext): Promise<string> {
    const target = upstream(env)
    const urls = String(args.urls ?? '').split(',').map((url) => url.trim()).filter(Boolean)
    if (urls.length === 0) throw new Error('No valid URLs provided.')
    let results: ScrapeResult[]
    if ('api' in target) {
      const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS)
      const chunks: string[][] = []
      for (let i = 0; i < urls.length; i += TOOLBOX_PAGES_PER_CALL) chunks.push(urls.slice(i, i + TOOLBOX_PAGES_PER_CALL))
      const answers = await Promise.all(
        chunks.map((chunk) => toolbox(target.api, target.key, 'scrape_webpage', { urls: chunk, include_html: args.include_html === true }, timeout)),
      )
      results = answers.flatMap((answer) => (answer.pages ?? []) as ScrapeResult[])
    } else {
      results = await Promise.all(urls.map((url) => scrapeOne(target.base, target.key, url, args.include_html ?? false, signal)))
    }
    const successful = results.filter((result) => result.success).length
    if (successful === 0) {
      throw new Error(`Failed to scrape all ${results.length} URLs. ${results.map((r) => `${r.url}: ${r.error}`).join('; ')}`)
    }
    if (results.length === 1) return JSON.stringify(results[0], null, 2)
    return JSON.stringify({ total: results.length, successful, failed: results.length - successful, results }, null, 2)
  },
}
