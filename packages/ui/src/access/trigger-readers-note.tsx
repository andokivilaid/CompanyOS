'use client';

import type { ProjectSession } from '@kortix/sdk';

import { useTranslations } from '../i18n';
import { agentDisplayName } from '../internal/components/agent-mark';

/** Who else reads a trigger's runs, on top of the sharing picked beside it. Nothing when the trigger adds nobody. */
export function TriggerReadersNote({
  readers,
  saveReplaces = false,
}: {
  readers: ProjectSession['trigger_readers'];
  /** One run: a sharing choice replaces its readers. A trigger's own setting stays. */
  saveReplaces?: boolean;
}) {
  const t = useTranslations('accessSharing');
  const lines = [
    readers?.humans === 'members' ? t('triggerReadersMembers') : null,
    readers?.agents.length ? t('triggerReadersAgents', { agents: readers.agents.map((agent) => agentDisplayName(agent)).join(', ') }) : null,
  ].filter((line) => line !== null);
  if (lines.length === 0) return null;
  return (
    <p className="text-foreground text-sm text-pretty" data-testid="trigger-readers-note">
      {[...lines, ...(saveReplaces ? [t('triggerReadersSave')] : [])].join(' ')}
    </p>
  );
}
