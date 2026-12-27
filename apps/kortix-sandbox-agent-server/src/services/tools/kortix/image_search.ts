/**
 * image_search: the Kortix image search tool (Serper Google Images). Kortix
 * maintains this file, and every session loads it; an agent's `tools` grant
 * decides whether that agent can call it. `kortix tools eject image_search`
 * copies it to `tools/image_search.ts` for the project to own and change; the
 * copy runs unchanged on every harness.
 *
 * A call is Kortix Toolbox's `image_search` through the connector gateway,
 * with the session token (`KORTIX_API_URL`, `KORTIX_TOKEN`): the workspace's
 * rules, approvals, call log and credits apply. A box
 * with no Kortix API calls Serper itself with `SERPER_API_KEY`.
 *
 * The web UI renders a call from the output JSON. A changed copy must keep
 * that shape, or the UI shows the raw output.
 */

/** What a call receives (the project tool contract): the session env, secrets included, and the turn's abort signal. */
interface ToolContext {
  env: Record<string, string | undefined>
  signal?: AbortSignal
}

const TIMEOUT_MS = 60_000

/** Kortix Toolbox through the Kortix API and the session token, or Serper and the project's own key. */
function upstream(env: ToolContext['env']): { api: string; key: string } | { base: string; key: string } {
  const api = env.KORTIX_API_URL?.trim().replace(/\/+$/, '')
  if (api) {
    const token = env.KORTIX_TOKEN?.trim()
    if (!token) throw new Error('KORTIX_TOKEN is not set.')
    return { api, key: token }
  }
  const key = env.SERPER_API_KEY?.trim()
  if (!key) throw new Error('SERPER_API_KEY is not set.')
  return { base: 'https://google.serper.dev', key }
}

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

type SerperResponse = { images?: Array<{ imageUrl: string; title?: string; link?: string; imageWidth?: number; imageHeight?: number }> }

function serperImages(query: string, data: SerperResponse) {
  const images = (data.images ?? []).map((image) => ({
    url: image.imageUrl,
    title: image.title ?? '',
    source: image.link ?? '',
    width: image.imageWidth ?? 0,
    height: image.imageHeight ?? 0,
  }))
  return { query, total: images.length, images }
}

export default {
  description:
    'Search for images using the Serper Google Images API. ' +
    'Returns image URLs with titles, source pages, and dimensions. ' +
    'Supports batch queries separated by |||. ' +
    'Use specific descriptive queries including topic/brand names for best results.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: "Image search query. For batch, separate with ||| (e.g. 'cats ||| dogs')" },
      num_results: { type: 'number', description: 'Images per query (1-100). Default: 12' },
    },
    required: ['query'],
  },
  async execute(args: Record<string, any>, { env, signal }: ToolContext): Promise<string> {
    const target = upstream(env)
    const queries = String(args.query ?? '').split('|||').map((query) => query.trim()).filter(Boolean)
    if (queries.length === 0) throw new Error('The query is empty.')
    const num = Math.max(1, Math.min(args.num_results ?? 12, 100))
    if ('api' in target) {
      const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS)
      const found = await Promise.all(queries.map((query) => toolbox(target.api, target.key, 'image_search', { query, num_results: num }, timeout)))
      if (queries.length > 1) return JSON.stringify({ batch_mode: true, results: found }, null, 2)
      return found[0].total === 0 ? `No images found for: '${queries[0]}'` : JSON.stringify(found[0], null, 2)
    }
    const { base, key } = target
    const payload = queries.map((q) => ({ q, num }))
    const response = await fetch(`${base}/images`, {
      method: 'POST',
      headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload.length === 1 ? payload[0] : payload),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`Serper API returned ${response.status}: ${await response.text()}`)
    const data = (await response.json()) as SerperResponse | SerperResponse[]
    if (queries.length > 1) {
      const all = Array.isArray(data) ? data : [data]
      return JSON.stringify({ batch_mode: true, results: all.map((entry, i) => serperImages(queries[i]!, entry)) }, null, 2)
    }
    const single = serperImages(queries[0]!, Array.isArray(data) ? (data[0] ?? {}) : data)
    return single.total === 0 ? `No images found for: '${queries[0]}'` : JSON.stringify(single, null, 2)
  },
}
