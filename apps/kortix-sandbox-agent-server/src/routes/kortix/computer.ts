import { Hono } from 'hono'
import type { Config } from '@/lib/config/config'
import { KORTIX_USER_CONTEXT_HEADER, verifyKortixUserContext } from '@/lib/kortix-api/kortix-user-context'
import type { ComputerLinkService } from '@/services/computer-link/service'

/**
 * `GET /kortix/computer` (`COMPUTER_STATUS_PATH`): whether this session has the
 * person's computer, as `ComputerLinkStatus`. The web session header polls it,
 * so a plain GET never starts a link. `?link=1` asks for one (the "Connect"
 * click) and answers at once with the status as it is.
 */
export function createComputerRouter(cfg: Config, computer: ComputerLinkService): Hono {
  const app = new Hono()

  app.get('/', (c) => {
    if (!cfg.sandboxToken) return c.json({ error: 'daemon not configured', detail: 'KORTIX_TOKEN unset' }, 503)
    const auth = verifyKortixUserContext(c.req.header(KORTIX_USER_CONTEXT_HEADER), cfg.sandboxToken)
    if (!auth.ok) return c.json({ error: 'unauthorized', reason: auth.reason }, 401)
    if (c.req.query('link') === '1') void computer.link.ready(0)
    return c.json(computer.status())
  })

  return app
}
