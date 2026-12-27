/**
 * Which dev tunnel a box calls back to. Local stacks (`pnpm dev`, worktrees)
 * front the API with a Cloudflare quick tunnel, and each start, or a watchdog
 * rotation after the tunnel died, mints a new URL. A box reads
 * `KORTIX_API_URL` once, at create (`providers/platinum.ts`
 * `provisionFromTemplate`): a start sends no env, and the prompt env sync
 * refreshes the LLM gateway URL but not this one. So a box an earlier tunnel
 * created takes prompts (the API reaches it through the provider) and never
 * answers: its replies, connector calls and turn reports go to the dead tunnel.
 *
 * The box row keeps its tunnel in `config.devTunnelUrl`. Before a delivery,
 * a box of a tunnel that is gone is swapped for a new one on the same files
 * and chat (session-lifecycle/stale-tunnel-box.ts). One that cannot be swapped
 * refuses the message.
 * Deployed environments have one stable URL: nothing is stamped or read there.
 */
import { config } from '../config';

const DEV_TUNNEL_URL_KEY = 'devTunnelUrl';

const tunnelUrl = (kortixUrl: string) => kortixUrl.replace(/\/+$/, '');

function isQuickTunnel(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase().endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

/** The stamp a box created now keeps: its quick tunnel, else nothing (a stable URL). */
export function devTunnelStamp(kortixUrl = config.KORTIX_URL): Record<string, string> {
  const url = tunnelUrl(kortixUrl);
  return isQuickTunnel(url) ? { [DEV_TUNNEL_URL_KEY]: url } : {};
}

/** This stack runs on a quick tunnel: a box's stamp is worth reading. */
export const onDevTunnel = (kortixUrl = config.KORTIX_URL) => isQuickTunnel(tunnelUrl(kortixUrl));

/** The earlier tunnel a box calls back to, or null: this stack's own, no stamp (it predates it), or a stable URL. */
export function staleDevTunnel(boxConfig: unknown, kortixUrl = config.KORTIX_URL): string | null {
  if (!onDevTunnel(kortixUrl)) return null;
  const created = (boxConfig as Record<string, unknown> | null)?.[DEV_TUNNEL_URL_KEY];
  return typeof created === 'string' && created !== tunnelUrl(kortixUrl) ? created : null;
}

/**
 * Whether a quick tunnel is gone for good: its name no longer resolves, or
 * Cloudflare answers 530 for it. Any other answer, or none in time, may be
 * another stack that runs (its API restarting answers 502), so it is not.
 */
export async function devTunnelGone(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5_000) });
    return res.status === 530;
  } catch (error) {
    return !(error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
  }
}
