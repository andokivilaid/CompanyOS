'use client';

import { capabilityGranted } from '@kortix/sdk';
import { SlidersHorizontalIcon } from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { useLoadReveal } from '../../customize/shared/capability-skeleton';
import { useSkillManagement } from '../../customize/shared/capability-library';
import { BuiltinSkillModal } from '../../customize/skills/builtin-skill-modal';
import { useTranslations } from '../../i18n';
import { useAgentConfig, useProjectCapabilities } from '../../internal/hooks/projects/use-agent-config';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { useAgentPanel, usePanelView } from './agent-panel-context';
import { PANEL_LIST, PanelRow, PanelRowsSkeleton } from './agent-panel-rows';
import { PanelListEmpty, PanelListFailed, PanelToolbar } from './agent-panel-toolbar';

/** The Skills tab: what this Agent can load, or every skill the workspace has. A row opens the skill's files. */
export function SkillsPanel() {
  const t = useTranslations('botPage.panel');
  const tSkills = useTranslations('agentCapabilities');
  const { projectId, agentName, bot, openSettings } = useAgentPanel();
  const { scope, needle } = usePanelView('skills');
  // My Kortix is no agent of kortix.yaml: it has no list of its own to narrow to.
  const own = scope === 'agent' && !bot.builtin;
  const catalog = useProjectCapabilities(projectId);
  const config = useAgentConfig(projectId, own ? agentName : undefined);
  const manage = useSkillManagement(projectId, true);
  const [builtin, setBuiltin] = useState<string | null>(null);

  const read = own && !config.data ? config : catalog;
  const loaded = !!catalog.data && (!own || !!config.data);
  const failed = !loaded && (catalog.isError || (own && config.isError));
  const reveal = useLoadReveal(!loaded && !failed);
  const grant = config.data?.block?.skills;
  const skills = useMemo(
    () =>
      (catalog.data?.skills ?? [])
        .filter((skill) => skill.available && (!own || capabilityGranted(grant, skill.id, 'none')))
        .filter((skill) => !needle || skill.id.toLowerCase().includes(needle) || (skill.description ?? '').toLowerCase().includes(needle))
        // The workspace's own first, then what Kortix ships.
        .sort((a, b) => Number(b.group === 'project') - Number(a.group === 'project') || a.id.localeCompare(b.id)),
    [catalog.data, own, grant, needle],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PanelToolbar section="skills" search={tSkills('skillsSearch')} scope={!bot.builtin}>
        {openSettings ? (
          <Hint side="bottom" label={t('editSkills')}>
            <Button variant="ghost" size="icon" aria-label={t('editSkills')} aria-haspopup="dialog" className="text-muted-foreground hover:text-foreground" onClick={() => openSettings('skills')}>
              <SlidersHorizontalIcon />
            </Button>
          </Hint>
        ) : null}
      </PanelToolbar>
      {failed ? (
        <PanelListFailed title={tSkills('skillsLoadError')} onRetry={() => void read.refetch()} />
      ) : !loaded ? (
        <PanelRowsSkeleton label={t('tab.skills')} />
      ) : skills.length === 0 ? (
        <PanelListEmpty section="skills">{t('noSkills')}</PanelListEmpty>
      ) : (
        <ul aria-label={t('tab.skills')} className={cn(PANEL_LIST, reveal)}>
          {skills.map((skill) => (
            <PanelRow key={skill.id} title={skill.id} meta={skill.description} onOpen={skill.group === 'builtin' ? () => setBuiltin(skill.id) : manage.open(skill.id)} />
          ))}
        </ul>
      )}
      {manage.modals}
      <BuiltinSkillModal
        projectId={projectId}
        name={builtin}
        description={catalog.data?.skills.find((skill) => skill.id === builtin)?.description ?? null}
        onOpenChange={(open) => !open && setBuiltin(null)}
      />
    </div>
  );
}
