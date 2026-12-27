'use client';

/**
 * Tools' footer on the agent page: one card, Tool permissions, that says what
 * the agent's `tool_permissions` do ("2 tools ask before they run. Blocked:
 * edit, rm -rf *."), and Edit rules, which unfolds the rules editor under it.
 */

import type { PermissionConfig } from '@kortix/sdk';
import { capabilityGranted } from '@kortix/sdk';
import { ShieldIcon } from '@phosphor-icons/react';
import { type ReactNode, useState } from 'react';

import { useTranslations as useI18nTranslations } from '../../i18n';
import { useProjectCapabilities } from '../../internal/hooks/projects/use-agent-config';
import { Button } from '../../primitives/button';
import type { AgentDraft } from '../sections/view/agent-editor';
import { ruleSummary } from '../shared/tool-rules';

export function AgentApprovalRules({
  projectId,
  editor,
  rules,
}: {
  projectId: string;
  editor: AgentDraft;
  /** The rules editor Edit rules unfolds. */
  rules: ReactNode;
}) {
  const t = useI18nTranslations('agentEditor.tabs');
  const [open, setOpen] = useState(false);
  const tools = useProjectCapabilities(projectId).data?.tools ?? [];
  const permission: PermissionConfig | undefined = editor.oc.tool_permissions;
  const granted = tools.filter((tool) => capabilityGranted(editor.draft.tools, tool.id, 'all')).map((tool) => tool.id);
  const { asking, blocked: denied } = ruleSummary(permission, granted);
  const sentence =
    asking === 0 && denied.length === 0
      ? t('approvalNone')
      : [
          asking > 0 ? t('approvalAsk', { count: asking }) : null,
          denied.length > 0 ? t('approvalDenied', { list: denied.join(', ') }) : null,
        ]
          .filter(Boolean)
          .join(' ');
  return (
    <div className="space-y-5">
      <div className="bg-popover flex items-center gap-3 rounded-xl px-4 py-3">
        <ShieldIcon className="text-muted-foreground size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="text-foreground text-sm font-medium">{t('approvalTitle')}</p>
          <p className="text-muted-foreground text-xs text-pretty">{sentence}</p>
        </div>
        <Button variant="secondary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? t('hideRules') : t('editRules')}
        </Button>
      </div>
      {open ? rules : null}
    </div>
  );
}
