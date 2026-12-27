/**
 * What a connect card (`ConnectApp`, the generative UI component) shows for one
 * app. The agent names the app; the host reads the rest from the workspace's
 * connectors, so a card never holds a link, and never a status that went stale.
 *
 * Pure and framework-free: the web and mobile cards read the same rules here.
 */

import type { AdminConnector } from '../rest/projects-client/connectors';
import { connectorStatusTone, isManagedConnectorProvider } from './connector-status';

export type ConnectAppState =
  /** The person can use it now. */
  | 'connected'
  /** A hosted sign-in page connects it: `connectorConnect`. */
  | 'sign_in'
  /** It takes a key, a channel or a computer: its own connector page sets it up. */
  | 'setup'
  /** It is switched off, or its last load failed: its own page says why. */
  | 'error'
  /** The workspace does not have the app yet. */
  | 'missing'
  /** The connector list has not loaded, or this person may not read it. */
  | 'unknown';

export type ConnectAppTarget =
  /** The person's own AI plan, signed in as a model provider and never as a connector. */
  | { kind: 'model'; provider: 'anthropic' | 'openai' }
  | { kind: 'connector'; slug: string; state: ConnectAppState; connector: AdminConnector | null };

/** What people and agents call the two AI plans. */
const AI_PLANS: Readonly<Record<string, 'anthropic' | 'openai'>> = {
  claude: 'anthropic',
  anthropic: 'anthropic',
  chatgpt: 'openai',
  gpt: 'openai',
  codex: 'openai',
  openai: 'openai',
};

const slugOf = (value: string): string => value.trim().toLowerCase().replace(/[\s_]+/g, '-');

function stateOf(connector: AdminConnector): ConnectAppState {
  const tone = connectorStatusTone(connector);
  if (tone === 'error') return 'error';
  if (tone === 'connected') return 'connected';
  return isManagedConnectorProvider(connector.provider) || connector.provider === 'mcp' ? 'sign_in' : 'setup';
}

/**
 * `app` is the connector slug the agent wrote, or `claude` / `chatgpt`. The
 * exact slug wins, then an AI plan, then a connector of that display name.
 */
export function resolveConnectApp(app: string, connectors: readonly AdminConnector[] | null | undefined): ConnectAppTarget {
  const slug = slugOf(app);
  const exact = connectors?.find((connector) => slugOf(connector.slug) === slug);
  const provider = AI_PLANS[slug];
  if (!exact && provider) return { kind: 'model', provider };
  const connector = exact ?? connectors?.find((candidate) => slugOf(candidate.name ?? '') === slug) ?? null;
  if (connector) return { kind: 'connector', slug: connector.slug, state: stateOf(connector), connector };
  return { kind: 'connector', slug, state: connectors ? 'missing' : 'unknown', connector: null };
}
