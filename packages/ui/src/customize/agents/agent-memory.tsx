'use client';

import { useTranslations } from '../../i18n';
import { MemorySplitView } from '../../workspace/memory/memory-split-view';

/**
 * The Memory row: what this agent remembers, as the pages its sessions read
 * and write, beside each other. It shares a Space memory's open page, so a page
 * is edited, restored and deleted the same way. An agent's pages are shared by everyone
 * who uses it; My Kortix (`personal`) keeps a set per person. A viewer who may
 * not write the agent's folder reads them (`layer.can_write`).
 */
export function AgentMemory({
  projectId,
  layerKey,
  name,
  personal,
  host,
  onDraftChange,
}: {
  projectId: string;
  layerKey: string;
  name: string;
  personal: boolean;
  host: 'page' | 'dialog';
  onDraftChange: (hasDraft: boolean) => void;
}) {
  const t = useTranslations('agentSettings');
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="agent-editor-pane-memory">
      <MemorySplitView
        projectId={projectId}
        layerKey={layerKey}
        place={name}
        title={t('nav.rows.memory')}
        description={t(personal ? 'memory.personal' : 'memory.shared')}
        inDialog={host === 'dialog'}
        onDraftChange={onDraftChange}
      />
    </div>
  );
}
