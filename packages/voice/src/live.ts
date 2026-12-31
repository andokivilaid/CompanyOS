// Which engine runs a call in a Kortix box. Kortix's managed speech runs the cascade; without it, the workspace's own
// Google key runs Gemini Live. The key stays in the Kortix API: this process gets a token for one Live session
// (`POST /v1/voice/live`, with the session's own token) and asks again at each reconnect.
export type LiveToken = { token: string; model: string }
export type Engine = { engine: 'managed' } | ({ engine: 'gemini' } & LiveToken) | { engine: 'unavailable'; message: string }

const FAILED: Engine = { engine: 'unavailable', message: 'The voice service did not answer. Try the call again.' }

/** The engine for a call now. Outside a Kortix box, or with an API that has no such route yet: `managed`, as before. */
export async function chooseEngine(): Promise<Engine> {
  // Read per call: a host sets the session's env when it binds, whatever imported this first.
  const api = process.env.KORTIX_API_URL?.trim().replace(/\/+$/, '')
  const token = process.env.KORTIX_TOKEN?.trim()
  if (!api || !token) return { engine: 'managed' }
  try {
    const res = await fetch(`${api.endsWith('/v1') ? api : `${api}/v1`}/voice/live`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status === 404) return { engine: 'managed' }
    if (!res.ok) return FAILED
    const answer = (await res.json()) as Partial<{ engine: string; token: string; model: string; message: string }>
    if (answer.engine === 'managed') return { engine: 'managed' }
    if (answer.engine === 'gemini' && answer.token && answer.model) return { engine: 'gemini', token: answer.token, model: answer.model }
    if (answer.engine === 'unavailable' && answer.message) return { engine: 'unavailable', message: answer.message }
  } catch {
    // answered below
  }
  return FAILED
}

/** A fresh token for a call already on Gemini, or undefined when Gemini serves it no more. */
export async function renewToken(): Promise<LiveToken | undefined> {
  const next = await chooseEngine()
  return next.engine === 'gemini' ? next : undefined
}
