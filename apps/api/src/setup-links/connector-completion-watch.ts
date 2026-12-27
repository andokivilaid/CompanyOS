/**
 * Finish a connect the human walked away from.
 *
 * The hosted authorization page runs in a popup on the provider's origin and
 * cannot call back into us, so the browser polls `/finalize` to learn the
 * account landed — and that poll is what persists the credential and tells the
 * waiting agent. Close the modal and the poll dies with it: the human finishes
 * Google, sees nothing happen, and the agent sits there having been told
 * nothing.
 *
 * Composio has no connect webhook wired, so the browser was the ONLY
 * completion path for it.
 *
 * This is the server-side half: a bounded poll started when the link is opened,
 * on the same schedule the browser uses, that finalizes and notifies whether or
 * not anyone is still watching. The browser poll stays primary — it is what
 * makes the open modal feel instant; this only catches what it drops.
 *
 * Deliberately in-process and best-effort. It is NOT a durable job: a deploy mid-window
 * loses the watch, and the next `/finalize` from any surface still settles it.
 * The notification itself is de-duplicated in the database
 * (`enqueueContinueSessionCommand` idempotency key), so this racing the browser
 * cannot produce two prompts.
 */
import { notifyConnectorSession } from '../connectors/notify-session';
import type { ConnectorConnectOwner } from '../projects/lib/connection-access';

const POLL_INTERVAL_MS = 5_000;
const WINDOW_MS = 5 * 60_000;

/** One watch per link — reopening it must not stack them. */
const active = new Set<string>();

export interface ConnectorCompletionWatch {
  projectId: string;
  slug: string;
  app: string;
  /** Session that minted the link, or null when nobody is waiting on it. */
  sid: string | null;
  uid: string | null;
  /** Whose account the link authorizes — must match /start so finalize resolves the same row. */
  owner: ConnectorConnectOwner;
  /** When the link was minted: only a sign-in begun after it completes the connect. */
  since?: Date;
  /** Injected in tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Each link settles on its own sign-in, for its own session: another link's watch does not answer for it. */
const watchKey = ({ projectId, slug, sid, since }: Pick<ConnectorCompletionWatch, 'projectId' | 'slug' | 'sid' | 'since'>) =>
  [projectId, slug, sid, since?.getTime()].join(':');

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

export function watchConnectorCompletion(input: ConnectorCompletionWatch): void {
  // Nothing to tell anyone. The credential still lands through the browser poll
  // or the next finalize; there is just no agent waiting on the answer.
  if (!input.sid) return;
  const key = watchKey(input);
  if (active.has(key)) return;
  active.add(key);
  void runWatch(input, key).catch(() => {
    /* best-effort by construction — never surface into the connect response */
  });
}

async function runWatch(input: ConnectorCompletionWatch, key: string): Promise<void> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? defaultSleep;
  const startedAt = now();
  try {
    const { dbConnectorRouterDeps } = await import('../connectors/db-deps');
    while (now() - startedAt < WINDOW_MS) {
      await sleep(POLL_INTERVAL_MS);
      // A provider blip is not a verdict. Keep asking until the window closes.
      const result = await dbConnectorRouterDeps
        .connectorFinalize?.(input.projectId, input.slug, input.uid ?? '', { since: input.since }, input.owner)
        .catch(() => null);
      if (!result?.connected) continue;
      await notifyConnectorSession(input.sid!, input.projectId, input.uid, input.slug, input.app, { signInId: result.signInId });
      return;
    }
  } finally {
    active.delete(key);
  }
}

/** Exported for tests: is a watch running for this link? */
export function connectorCompletionWatchActive(link: Parameters<typeof watchKey>[0]): boolean {
  return active.has(watchKey(link));
}
