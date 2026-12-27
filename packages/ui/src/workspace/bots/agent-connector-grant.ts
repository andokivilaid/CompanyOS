import type { AdminConnector, AgentGrantSetV2 } from '@kortix/sdk';
import { isBuiltInConnector } from '@kortix/shared/built-in-connectors';

/** Whether an Agent may use a connector: the built-in ones always, the rest by its grant. No grant is none (pure). */
export function holdsConnector(grant: AgentGrantSetV2 | undefined, slug: AdminConnector['slug']): boolean {
  if (isBuiltInConnector(slug)) return true;
  return grant === 'all' || (Array.isArray(grant) && grant.includes(slug));
}
