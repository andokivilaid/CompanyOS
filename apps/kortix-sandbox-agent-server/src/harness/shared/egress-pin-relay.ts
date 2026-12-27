import http from 'node:http'
import https from 'node:https'

import { logger } from '@/lib/log/logger'
import { sandboxRelayContext } from '@/lib/kortix-api/relay-context'

/**
 * Pin this sandbox's egress address of BOTH IP families at boot.
 *
 * The API binds the session credential to the addresses its sandbox egresses
 * from (`apps/api/src/platform/services/sandbox-egress-pin.ts`). A Platinum
 * host is dual-stack, and the clients in the box pick a family per connection:
 * measured 2026-11-30 in one sandbox, `curl` reached the API over IPv4 6 times
 * of 6 and Bun `fetch` 2 times of 6, while the boot relay had pinned IPv6. Every
 * request on the unpinned family was refused `sandbox_egress_mismatch`, so
 * `kortix secrets call` failed at random.
 *
 * `fetch` cannot choose a family; `node:https` takes `family: 4 | 6`. A family
 * the host does not have fails to connect and stays unpinned, which is right:
 * no request of the box leaves over it. Idempotent per daemon process.
 *
 * Each family is pinned again 15 s and 60 s later, inside the API's 120 s
 * window. A pin is never replaced, so a repeat is a no-op, except after a
 * concurrent boot write dropped the first one: measured 2026-11-30 on a
 * restarted box, the IPv4 pin answered 204 and was gone a moment later.
 */
let started = false

const FAMILIES = [4, 6] as const
const ATTEMPTS = 3
const TIMEOUT_MS = 10_000
/** When to pin again after the first round, in ms. All inside the API's window. */
const REPEAT_AFTER_MS = [15_000, 60_000] as const

export function pinEgressFamilies(): void {
  if (started) return
  started = true
  const ctx = sandboxRelayContext()
  if (!ctx) return
  const url = new URL(`${ctx.apiRoot}/platform/egress-pin`)
  const round = () => {
    for (const family of FAMILIES) void pinFamily(url, ctx.token, family)
  }
  round()
  for (const delay of REPEAT_AFTER_MS) setTimeout(round, delay).unref?.()
}

/** Test-only: reset the once-guard between cases. */
export function __resetEgressPinRelayForTests(): void {
  started = false
}

async function pinFamily(url: URL, token: string, family: 4 | 6): Promise<void> {
  let last = ''
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const status = await postWithFamily(url, token, family)
      if (status === 204) {
        logger.info('[boot] egress address pinned', { family })
        return
      }
      last = `HTTP ${status}`
      // A refusal is an answer: retrying it changes nothing.
      if (status < 500) break
    } catch (err) {
      last = (err as Error).message
      // No route for this family: the host is single-stack.
      if (/ENETUNREACH|EADDRNOTAVAIL|EAI_|ENOTFOUND|EHOSTUNREACH/.test(last)) break
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
  }
  logger.info('[boot] egress address not pinned for family', { family, reason: last })
}

function postWithFamily(url: URL, token: string, family: 4 | 6): Promise<number> {
  const client = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = client.request(
      url,
      {
        method: 'POST',
        family,
        // The Cloudflare edge in front of the API answers 403 to a request
        // with no User-Agent, and `node:https` sends none (`fetch` does).
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': '0', 'User-Agent': 'kortix-agent' },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}
