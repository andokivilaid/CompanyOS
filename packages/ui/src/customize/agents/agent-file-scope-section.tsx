'use client';

import { useAgentFileScope, useSetAgentFileScope } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';

import { FileScopeMenu, useFileScopeAvailable, useFileScopeText } from '../../files/drives/file-scope-menu';
import type { FileScope } from '../../files/drives/own-file-scope';
import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { Skeleton } from '../../primitives/skeleton';
import { successToast } from '../../primitives/toast';
import { EditorSection, SettingRow } from '../sections/view/agent-editor-primitives';

/**
 * The agent page's Your sessions section (flag `path_access`, Drive-style
 * Access Plan A6.7, decision AD25): which of the viewer's own files new
 * sessions they start with this agent see. It is the viewer's own default
 * (`PUT …/agents/:agent/file-scope`), not the agent's config: it changes no
 * one else's sessions, saves at once, and never waits for the page's Save.
 * A session copies it when it is created. Memory stays in every scope.
 *
 * Shown to anyone who may start sessions, at any level on the agent's file.
 * Nothing renders, and nothing is read, while `path_access` or Files is off.
 */
export function AgentFileScopeSection({
  projectId,
  agentName,
  agentLabel,
}: {
  projectId: string;
  agentName: string;
  /** The agent's display name, for the picker's description. */
  agentLabel: string;
}) {
  const t = useTranslations('fileScope');
  const text = useFileScopeText();
  const available = useFileScopeAvailable(projectId);
  const canStart = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SESSION_START).allowed === true;
  const saved = useAgentFileScope(projectId, agentName, { enabled: available && canStart });
  const save = useSetAgentFileScope(projectId, agentName);
  if (!available || !canStart) return null;

  // A refusal is toasted in plain words by the app's error sink (`handleApiError`).
  const choose = (scope: FileScope) =>
    save.mutateAsync(scope).then(() => successToast(t('savedToast')));

  let control;
  if (saved.isPending) {
    control = <Skeleton className="h-[29px] w-full py-0" />;
  } else if (saved.isError) {
    control = (
      <Button variant="outline" className="w-full" onClick={() => void saved.refetch()}>
        {t('retry')}
      </Button>
    );
  } else {
    const value = saved.data.file_scope;
    control = (
      <FileScopeMenu
        projectId={projectId}
        value={value}
        onChange={choose}
        align="end"
        pending={save.isPending}
        picker={{ description: t('pickerAgentDescription', { agent: agentLabel }), confirmLabel: t('saveDefault') }}
      >
        <Button variant="outline" className="w-full justify-between" disabled={save.isPending} aria-label={`${t('label')}: ${text.value(value)}`}>
          <span className="min-w-0 truncate">{text.value(value)}</span>
          <CaretDownIcon className="text-muted-foreground size-3.5 shrink-0" />
        </Button>
      </FileScopeMenu>
    );
  }

  return (
    <EditorSection title={t('sectionTitle')}>
      <SettingRow label={t('label')} help={t('rowHelp')}>
        {control}
      </SettingRow>
    </EditorSection>
  );
}
