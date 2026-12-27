'use client';

/**
 * Who may use an agent. An agent's access is its IAM grants; there is no
 * second access model.
 *
 * An agent shown in the sidebar (a Bot) says whether it is Personal or a
 * Team agent. The sharing state comes from `bot.visibility`; `bot.personal`
 * only says the viewer created it (sharing keeps the owner, so it stays true).
 *
 * - Personal and not shared (`visibility: 'private'`): granted to its creator
 *   alone. "Share with workspace", for a person who may write agents (the
 *   right a Team agent needs), sits behind a confirm. It sends
 *   `visibility: 'workspace'`, which grants the agent to the whole workspace.
 * - Team: one row. A Team agent the viewer created says they own it.
 *
 * Under it, the access list itself (`AgentAccessList`): every grant, with Manage
 * access and Edit, in place. It needs `project.members.manage`. Every person who may use
 * an agent gets their own one-to-one chat with it, so sharing never shows
 * anyone else's messages.
 */

import type { Bot } from '@kortix/sdk';
import { useProjectAccountId, useUpdateBot } from '@kortix/sdk/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { SettingsRow, SettingsRowGroup } from '../../primitives/settings-row';
import { errorToast, successToast } from '../../primitives/toast';
import { AgentAccessList } from './agent-access-list';

export function AgentPeople({
  projectId,
  agentName,
  agentLabel,
  bot,
  peopleCount,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's Bot read; null for an agent that is not in the sidebar. */
  bot: Bot | null;
  /** How many grants name the agent, when the viewer may read them. */
  peopleCount?: number;
}) {
  const t = useTranslations('agentSettings.people');
  const accountId = useProjectAccountId(projectId);
  const mayWriteAgents = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  // The share dialog edits agent grants, which needs `project.members.manage`; without it the dialog renders nothing.
  const mayManageMembers = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true;
  const mayManageAccess = mayManageMembers && (bot ? bot.access.share : true);
  const update = useUpdateBot(projectId);
  const mayShareWithWorkspace = !!bot && mayWriteAgents && bot.access.share;
  const [confirming, setConfirming] = useState(false);
  const personal = !!bot?.personal && bot.visibility !== 'workspace';

  const row = personal ? (
    <SettingsRow label={t('personalTitle')} description={t('personalHint', { name: agentLabel })}>
      {mayShareWithWorkspace ? (
        <Button variant="secondary" onClick={() => setConfirming(true)}>
          {t('shareWithWorkspace')}
        </Button>
      ) : null}
    </SettingsRow>
  ) : bot ? (
    <SettingsRow label={t('teamTitle')} description={t(bot.personal ? 'ownedHint' : 'teamHint', { name: agentLabel })} />
  ) : (
    <SettingsRow
      label={t('grantsTitle')}
      description={peopleCount === undefined ? t('grantsHint', { name: agentLabel }) : t('grantsCount', { count: peopleCount, name: agentLabel })}
    />
  );

  return (
    <>
      <div className="flex flex-col gap-8">
        {/* A manager sees the list itself, whose empty state says what a grant gives; the
            Team row only repeated it. A Personal agent keeps its row: Share with workspace is there. */}
        {personal || !mayManageAccess ? <SettingsRowGroup>{row}</SettingsRowGroup> : null}
        {mayManageAccess ? (
          <AgentAccessList projectId={projectId} agentName={agentName} agentLabel={agentLabel} />
        ) : null}
      </div>
      {bot ? (
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={t('shareTitle', { name: agentLabel })}
          description={t('shareDescription', { name: agentLabel })}
          confirmLabel={t('share')}
          isPending={update.isPending}
          onConfirm={() =>
            update.mutate(
              { botId: bot.bot_id, input: { visibility: 'workspace' } },
              {
                onSuccess: () => {
                  setConfirming(false);
                  successToast(t('shared', { name: agentLabel }));
                },
                onError: () => errorToast(t('shareFailed')),
              },
            )
          }
        />
      ) : null}
    </>
  );
}
