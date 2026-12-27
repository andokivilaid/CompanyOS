import { afterAll, expect, test } from 'bun:test'
import { createServer, type IncomingHttpHeaders } from 'node:http'

import { __resetEgressPinRelayForTests, pinEgressFamilies } from './egress-pin-relay'

const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders }> = []
const server = createServer((req, res) => {
  seen.push({ method: req.method, url: req.url, headers: req.headers })
  res.statusCode = 204
  res.end()
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = (server.address() as { port: number }).port
afterAll(() => server.close())

test('the boot pin posts with the session token and a User-Agent', async () => {
  // The Cloudflare edge answers 403 to a request with no User-Agent.
  process.env.KORTIX_API_URL = `http://127.0.0.1:${port}`
  process.env.KORTIX_TOKEN = 'synthetic-session-token'
  process.env.KORTIX_SESSION_ID = 'synthetic-session'
  process.env.KORTIX_PROJECT_ID = 'synthetic-workspace'
  __resetEgressPinRelayForTests()
  pinEgressFamilies()
  const deadline = Date.now() + 5_000
  while (seen.length === 0 && Date.now() < deadline) await Bun.sleep(20)
  expect(seen[0]).toMatchObject({
    method: 'POST',
    url: '/v1/platform/egress-pin',
    headers: { authorization: 'Bearer synthetic-session-token', 'user-agent': 'kortix-agent' },
  })
})
