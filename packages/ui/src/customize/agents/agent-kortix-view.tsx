'use client';

/**
 * The agent page's Kortix view: everything that decides what this agent may do
 * in Kortix, on one page.
 *
 *   Role          the most it can reach, like a person's role (AD86: the IAM
 *                 ceiling, any role of the account's catalog but the owner)
 *   Kortix API    Allow or Block on every Kortix action. The API serves and
 *                 takes it as `kortix_permissions` (`"*"` / none, Block the
 *                 default) and saves it in the workspace's form: with
 *                 Drive-style access a `workspace.*` rule of the agent's
 *                 `kortix` set (AD95), else the key. A list shows below.
 *   Rules         per topic and per action: Allow, Ask or Block, the agent's
 *                 own rule set on the `kortix` connector
 *
 * The role is the ceiling: an action outside it is locked in the rules, and
 * no rule lets it through. People-only actions always ask. The rules save
 * with the agent page's Save bar, together with the Kortix API rule.
 */

import { getProjectDetail, getRolePermissions, listConnectors, listOperations, type AgentGrantSetV2 } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { agentRoleLabel, agentRoleOf, useAgentRoles } from '../../access/access/agent-role';
import { AgentRoleSelect } from '../../access/access/agent-role-select';
import { useTranslations as useI18nTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { ErrorState } from '../../primitives/error-state';
import { AgentRulesSkeleton } from '../connectors/detail/agent-rules-skeleton';
import { SkeletonButton } from '../shared/settings-list-skeleton';
import { errorToast, successToast } from '../../primitives/toast';
import { agentDisplayName } from '../../internal/components/agent-mark';
import { useAgentConnectorAccess } from '../access/use-connector-access';
import { toArray } from '../shared/utils';
import { ConnectorTools, type RulesDraftHost } from '../connectors/detail/connector-tools';
import { AllowAskBlockControl } from '../shared/allow-ask-block-control';
import { ruleSetsForAgent } from '../connectors/tools/policy-sets';
import { EditorSection, SettingBlock, SettingRow } from '../sections/view/agent-editor-primitives';

/** Actions every agent with Kortix on holds, whatever its role (`agent-principal.ts`). */
const ALWAYS_REACHED = new Set(['none', 'project.read']);

/** The agent's operations its role does not reach. Null: no role bound, the default reaches them all. */
export function operationsOutsideRole(
  operations: ReadonlyArray<{ id: string; action: string; exposure: string }>,
  roleActions: ReadonlySet<string> | null,
): Set<string> | null {
  if (!roleActions) return null;
  return new Set(
    operations
      .filter((op) => op.exposure === 'agent' && !ALWAYS_REACHED.has(op.action) && !roleActions.has(op.action))
      .map((op) => op.id),
  );
}

export function AgentKortixView({
  projectId,
  agentName,
  agentLabel,
  kortixPermissions,
  onKortixChange,
  canManageRole,
  canEditRules,
  onDraft,
  part = 'operations',
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's Kortix permissions as the API serves them (`kortix_permissions`, from the key or its `kortix` rules): the editor's draft, or the committed block when read-only. */
  kortixPermissions: AgentGrantSetV2 | undefined;
  /** Sets the Kortix API rule: Allow every action (`"*"`), or none (Block, the default). Absent when read-only. */
  onKortixChange?: (on: boolean) => void;
  canManageRole: boolean;
  canEditRules: boolean;
  /** The page's Save bar saves the rules. */
  onDraft?: (host: RulesDraftHost | null) => void;
  /**
   * `agents`: only what this agent may do to other agents (the Agents view).
   * `operations`: the role, the Kortix API rule and the operation rules.
   * `all`: both under one rules editor, so one draft holds them (the one
   * agent editor's In Kortix row). With the Kortix API off it still shows
   * what the agent may do to other agents.
   * `access`: the role and the Kortix API rule, no other rules (the editor's In
   * Kortix row). `rules`: the rules alone, as `all` holds them (its Rules row).
   */
  part?: 'agents' | 'operations' | 'all' | 'access' | 'rules';
}) {
  const t = useI18nTranslations('agentRole');
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const detail = useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') });
  const accountId = detail.data?.project?.account_id;
  const { roles, catalog, catalogSettled, isLoading, hidden, setRole } = useAgentRoles(accountId, projectId);
  const mine = roles.find((r) => r.agentName === agentName);
  const legacyList = Array.isArray(kortixPermissions) && kortixPermissions.length > 0 ? kortixPermissions : null;
  const kortixOn = !(kortixPermissions === undefined || kortixPermissions === 'none' || (Array.isArray(kortixPermissions) && kortixPermissions.length === 0));

  // The role's actions, read from the role itself: the ceiling the API checks. The default reaches every action.
  const roleId = mine && mine.value.kind !== 'none' ? (agentRoleOf(mine.value, catalog)?.role_id ?? null) : null;
  const rolePermissions = useQuery({
    queryKey: ['iam-role-permissions', accountId, roleId],
    queryFn: () => getRolePermissions(accountId!, roleId!),
    enabled: Boolean(accountId && roleId),
    staleTime: 60_000,
  });
  const roleLabel = (mine ? agentRoleLabel(mine.value, catalog, tI18nComplete) : null) ?? t('defaultRole');
  const outsideRole = useMemo(
    () =>
      mine?.value.kind === 'none' || !rolePermissions.data
        ? null
        : operationsOutsideRole(listOperations(), new Set(rolePermissions.data.actions)),
    [mine?.value.kind, rolePermissions.data],
  );

  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const kortix = connectors.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  const access = useAgentConnectorAccess(projectId, agentName);
  const kortixCell = access.data?.connectors.find((c) => c.slug === KORTIX_CONNECTOR_SLUG);
  // Every way the role read can end: no identity yet or hidden (no role to
  // lock by), no role bound, the role's actions, or a failed read. Each one
  // settles; only a read in flight waits.
  const roleReady =
    !detail.isPending &&
    !isLoading &&
    (!mine ||
      mine.value.kind === 'none' ||
      rolePermissions.isSuccess ||
      rolePermissions.isError ||
      (catalogSettled && !roleId));
  // The rules are gated on the server (`project.connector.write`): a viewer
  // who may not edit them, or whose read answers 403, is told who sets them.
  // A 403 is an answer, not a load to wait for.
  const rulesHidden = !canEditRules || (access.error as { status?: number } | null)?.status === 403;
  // Both reads answered and the `kortix` rules are still not there: say so,
  // never a skeleton that waits forever (prod 2026-12-10).
  const rulesFailed =
    !rulesHidden &&
    (connectors.isError || access.isError || (connectors.isSuccess && access.isSuccess && (!kortix || !kortixCell)));
  // The agents kortix.yaml declares, for "Configure other agents".
  const otherAgents = useMemo(
    () =>
      toArray(detail.data?.config?.agents)
        .filter((agent) => agent.name !== agentName)
        .map((agent) => ({ name: agent.name, label: agentDisplayName(agent.name, agent.title) })),
    [detail.data?.config?.agents, agentName],
  );

  const rulesEditor = (editorPart: 'agents' | 'operations' | undefined) =>
    rulesHidden ? (
      <p className="text-muted-foreground text-sm text-pretty" data-testid="agent-rules-hidden">
        {tI18nComplete.raw('textdb7d057a2f68')} {kortix?.name ?? 'Kortix'} {tI18nComplete.raw('text24984f203fd7')}
      </p>
    ) : rulesFailed ? (
      <ErrorState
        size="sm"
        title={tI18nComplete.raw('textff6065190563')}
        description={(access.error as Error | null)?.message || tI18nComplete.raw('texta47c08d35337')}
        action={
          <Button variant="outline" onClick={() => void Promise.all([connectors.refetch(), access.refetch()])}>
            {tI18nComplete.raw('text942087cc2d41')}
          </Button>
        }
      />
    ) : !kortix || !kortixCell || !roleReady ? (
      <AgentRulesSkeleton agentLabel={agentLabel} toolbar={editorPart !== 'agents'} />
    ) : (
      <ConnectorTools
        projectId={projectId}
        connector={kortix}
        displayName={kortix.name ?? 'Kortix'}
        canWrite={canEditRules}
        onChanged={() => void connectors.refetch()}
        agent={{
          name: agentName,
          label: agentLabel,
          ruleSet: kortixCell.policy_set,
          ruleSets: ruleSetsForAgent(kortixCell.policy_sets, agentName),
          outsideRole,
          roleLabel,
          otherAgents,
        }}
        onDraft={onDraft}
        part={editorPart}
      />
    );

  // The boundary holds whether or not the agent calls the Kortix API itself.
  if (part === 'agents') return <div data-testid="agent-agents">{rulesEditor('agents')}</div>;

  // One tree shape whether the switch is on or off, so flipping it in the
  // same pane (In Kortix) keeps the rules editor mounted and its draft.
  const rulesBody = (
    <>
      {!kortixOn ? (
        <p className="text-muted-foreground text-sm text-pretty" data-testid="agent-kortix-off">
          {t('kortixOff', { agent: agentLabel })}
        </p>
      ) : null}
      {!kortixOn && part === 'operations' ? null : rulesEditor(!kortixOn ? 'agents' : part === 'operations' ? 'operations' : undefined)}
    </>
  );
  if (part === 'rules') {
    return (
      // Old links to the Agents and Actions views (`view=agents|actions`) scroll to the rules.
      <div data-testid="agent-kortix-rules" data-editor-focus="agents actions" className="scroll-mt-6">
        {/* Bare: the rules draw their own tables, so no box around them. */}
        <EditorSection title={t('rulesTitle')} description={t('rulesDescription', { agent: agentLabel })} bare>
          {rulesBody}
        </EditorSection>
      </div>
    );
  }

  return (
    <div className="space-y-8" data-testid="agent-kortix">
      <EditorSection title={t('sectionTitle')} description={t('description', { agent: agentLabel })}>
        <SettingRow label={t('role')} help={t('roleHelp')}>
          <div className="flex sm:justify-end" data-testid="agent-role-select">
            {isLoading || detail.isPending ? (
              <SkeletonButton className="w-40" />
            ) : hidden || !accountId ? (
              <span className="text-muted-foreground text-sm">{t('roleHidden')}</span>
            ) : !mine ? (
              <span className="text-muted-foreground text-sm">{t('noIdentity')}</span>
            ) : (
              <AgentRoleSelect
                accountId={accountId}
                ariaLabel={t('role')}
                value={mine.value}
                disabled={!canManageRole || setRole.isPending}
                onChange={(next) =>
                  setRole.mutate(
                    { agentName, next },
                    {
                      onSuccess: () => successToast(t('roleSaved', { agent: agentLabel })),
                      onError: (e) => errorToast((e as Error).message || t('roleFailed')),
                    },
                  )
                }
              />
            )}
          </div>
        </SettingRow>
        {/* AD95: Allow or Block on every Kortix action (Block, the default). The server saves it in the workspace's form. */}
        <SettingRow label={t('kortixApi')} help={t('kortixApiHelp', { agent: agentLabel })}>
          <div className="flex sm:justify-end" data-testid="agent-kortix-api-rule">
            <AllowAskBlockControl
              label={t('kortixApi')}
              choices={['always_run', 'block']}
              value={kortixOn ? 'always_run' : 'default'}
              mixed={legacyList !== null}
              defaultAction="block"
              defaultNote={t('kortixOffShort')}
              resetLabel={tI18nComplete.raw('textdaee7606b339')}
              resetHint={tI18nComplete.raw('textbc5b45ae7b60')}
              disabled={!onKortixChange}
              onChange={(choice) => onKortixChange?.(choice === 'always_run')}
            />
          </div>
        </SettingRow>
      </EditorSection>

      {legacyList ? (
        <EditorSection title={t('legacyTitle')} description={t('legacyDescription', { count: legacyList.length })}>
          <SettingBlock label={t('legacyListLabel')} help={t('legacyListHelp')}>
            <ul className="flex flex-wrap gap-x-3 gap-y-1" data-testid="agent-legacy-permissions">
              {legacyList.map((action) => (
                <li key={action} className="text-muted-foreground font-mono text-xs [overflow-wrap:anywhere]">
                  {action}
                </li>
              ))}
            </ul>
          </SettingBlock>
        </EditorSection>
      ) : null}

      {part === 'access' ? null : (
        // `all` (the simple editor's In Kortix row): bare, as `rules` is. The rules draw their own tables.
        // Old links to the Agents and Actions views (`view=agents|actions`) scroll here.
        <div data-editor-focus="agents actions" className="scroll-mt-6">
          <EditorSection title={t('rulesTitle')} description={t('rulesDescription', { agent: agentLabel })} bare={part === 'all'}>
            {rulesBody}
          </EditorSection>
        </div>
      )}
    </div>
  );
}
