'use client';
import { ConnectorAdvancedTools } from './connector-advanced-tools';
import { AgentBoundaryRows } from './agent-boundary-rows';
import { AgentRulesSkeleton } from './agent-rules-skeleton';
import { ConnectorPolicySetBar } from './connector-policy-sets';
import { LeaveDialog, SaveBar } from '../../agents/agent-page-chrome';
import { useUnsavedChangesGuard } from '../../shared/leave-guard';

import { useTranslations } from '../../../i18n';
import {
  type AdminConnector,
  type ConnectorAction,
  type ConnectorPolicyRule,
  connectorRulesHeld,
  getConnectorPolicies,
  listOperations,
  setAgentConnectorAccess,
  setConnectorPolicies,
  setConnectorSensitive,
  upsertConnectorPolicySet,
} from '@kortix/sdk';
import { useFeatureFlag } from '@kortix/sdk/react';
import { agentOwnPolicySetName } from '@kortix/manifest-schema';
import {
  CaretRightIcon,
  LockIcon,
  MagnifyingGlassIcon,
  WrenchIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { KORTIX_CONNECTOR_SLUG, KORTIX_TOOLBOX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { CountBadge } from '../../../primitives/count-badge';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../../primitives/disclosure';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../../primitives/alert';
import {
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../../primitives/input-group';
import { Skeleton } from '../../../primitives/skeleton';
import { cn } from '../../../internal/lib/utils';
import { errorToast, successToast } from '../../../primitives/toast';
import { useHeldWriteToast } from '../../../internal/lib/held-write-toast';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import { Tabs, TabsList, TabsTrigger } from '../../../primitives/tabs';

import {
  filterActions,
  groupToolsByRisk,
  toolRowText,
} from '../tools/tool-groups';
import {
  applyBulkPolicy,
  connectorDefaultAction,
  inheritedAction,
  isAdvancedRule,
  isLockedByProject,
  orderPolicyRules,
  type PolicyChoice,
  type PolicyScope,
  previewEffective,
  summarizeToolDecisions,
  toolChoice,
} from '../tools/tool-policy';
import { agentBlockFile, connectorPoliciesKey, isAgentOwnStoredSet, supportsPolicySets } from '../tools/policy-sets';
import { groupByKortixTopic } from '../tools/kortix-topics';
import { AllowAskBlockControl } from '../../shared/allow-ask-block-control';
import { CatalogNoMatch } from '../../shared/catalog/catalog-empty-state';
import { UiLink as Link } from '../../../providers/ui-provider';
import { rulesHref } from '../connector-routes';

/** Below this many tools the search field is clutter; above it the list is
 *  unusable without one. */
const SEARCH_THRESHOLD = 6;

const POLICY_QUERY_STALE_MS = 5_000;


type PoliciesData = Awaited<ReturnType<typeof getConnectorPolicies>>;

/**
 * One write of the whole rule list, plus what it means for the tools on
 * screen. `paths` + `choice` exist so the optimistic update can move the
 * server-resolved `effective` entries too — the rows read those, not
 * `policies`, so patching only `policies` would let every control snap back to
 * its old value until the refetch landed.
 */
interface PolicyWrite {
  rules: ConnectorPolicyRule[];
  paths?: readonly string[];
  choice?: PolicyChoice;
  /** The decisions the saved rules give, shown until the server answers. */
  effective?: PoliciesData['effective'];
}

/**
 * Edits made on the rules list and not saved yet, for one rule set (null =
 * the base rules). Clicks and Set all change the draft; one Save writes it.
 */
interface RulesDraft {
  set: string | null;
  rules: ConnectorPolicyRule[];
  effective: PoliciesData['effective'];
  changed: ReadonlySet<string>;
}

/**
 * One agent's rules on this connector, edited on its own page: the agent's
 * rule set, never the workspace's. The first save creates the set (named
 * after the agent) and gives it to the agent, so no other agent changes.
 */
export interface AgentRulesScope {
  /** The agent's name in kortix.yaml. */
  name: string;
  /** Its display name. */
  label: string;
  /** The rule set it runs under on this connector; null = the workspace's rules. */
  ruleSet: string | null;
  /** The connector's rule sets, to know whether the agent's own exists yet. */
  ruleSets: readonly string[];
  /** Operation ids its role does not reach; null = its role reaches them all. */
  outsideRole: ReadonlySet<string> | null;
  /** The role's name, for the lock's reason. */
  roleLabel: string | null;
  /** The set its own rules live in. Default: named after the agent (`agentRuleSetName`). */
  ownSet?: string;
  /** Give the set to the agent after a save. Default: the agent's one row on a connector with no account (Kortix). */
  assign?: (set: string) => Promise<unknown>;
  /** On `kortix`: the workspace's other agents, for "Configure other agents" (`AgentBoundaryRows`). */
  otherAgents?: readonly { name: string; label: string }[];
}

/** An embedding page's Save bar drives this editor's draft (the agent page). */
export interface RulesDraftHost {
  dirty: boolean;
  changed: number;
  save: () => Promise<boolean>;
  discard: () => void;
}

interface ConnectorToolsProps {
  projectId: string;
  connector: AdminConnector;
  displayName: string;
  canWrite: boolean;
  /** Refetch the connector record: `sensitive` lives on it. */
  onChanged: () => void;
  /** Edit one agent's rules instead of the workspace's. */
  agent?: AgentRulesScope;
  /** The page owns the Save bar: this editor reports its draft instead of showing its own. */
  onDraft?: (host: RulesDraftHost | null) => void;
  /**
   * On `kortix` with an agent: `agents` shows only what the agent may do to
   * other agents (the agent page's Agents view), `operations` only the
   * operation rules (its Kortix API view). Absent: both.
   */
  part?: 'agents' | 'operations';
}

/** The rule set an agent's own rules live in: its name, when that is a valid set name. */
export function agentRuleSetName(agent: string): string {
  const name = agent.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, '');
  return (name || 'agent').slice(0, 64);
}

/**
 * Tools — what this connector is allowed to do, as a per-tool decision instead
 * of a dropdown and a save button.
 *
 * Three things make this readable to someone who is not going to study a
 * policy engine:
 *
 * 1. **Read, write, unclassified.** `groupToolsByRisk` folds `destructive`
 *    into writes, and a tool nobody classified gets its own group instead of
 *    passing for a write.
 * 2. **Default is a state, not a value.** A tool the platform allows by
 *    default renders with NO segment lit and a `Hint` naming the default.
 *    Lighting Allow would claim a choice nobody made.
 * 3. **A project rule is not editable here.** Project scope is evaluated first
 *    and wins (`resolveEffectiveAction`, connectors/policy.ts:342), so those rows
 *    are disabled and say where the rule actually lives.
 *
 * Everything else — the `sensitive` toggle and the pattern-rule editor — is
 * folded into **Advanced**. Both are real capabilities carried over from the
 * shipped panel; they are just not the common case.
 *
 * A connector that has reported no tools shows one empty state and nothing
 * else: there is nothing to decide about tools that do not exist yet. Each
 * group is a disclosure, open by default, so a long write list can be folded
 * away while the read list is being set.
 */
export function ConnectorTools({
  projectId,
  connector,
  displayName,
  canWrite,
  onChanged,
  agent,
  onDraft,
  part,
}: ConnectorToolsProps) {
  const t = useTranslations('connectorPages');
  const tRules = useTranslations('connectorRulesDraft');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const heldToast = useHeldWriteToast();
  const queryClient = useQueryClient();
  const slug = connector.slug;
  // Null edits the base rules; a name edits that policy set's rules. The
  // query key carries it, so each list caches on its own.
  const pathAccess = useFeatureFlag(projectId, 'path_access').enabled;
  // The set an agent's own rules live in. With path access on, its own set inline in its file
  // (`@<agent>`): the rule routes write it there (A7.4). Off: a kortix.yaml set named after it.
  const ownSetName = agent ? (agent.ownSet ?? (pathAccess ? agentOwnPolicySetName(agent.name) : agentRuleSetName(agent.name))) : null;
  // An agent's page edits the agent's set: the one it has, else its own, made on the first save.
  const agentSet = agent ? (agent.ruleSet ?? ownSetName) : null;
  const agentSetExists = agent ? agent.ruleSets.includes(agentSet!) : true;
  // Path access off: only the agent's YAML block writes its own set inline (`@<agent>`), so it is read-only here.
  const inYaml = agent !== undefined && !pathAccess && isAgentOwnStoredSet(agentSet, agent.name);
  const [pickedSet, setPolicySet] = useState<string | null>(agentSet);
  // An agent's page has no set picker: it edits the agent's set, which follows the flag and its access as they load.
  const policySet = agent ? agentSet : pickedSet;
  const onPolicySet = useCallback((next: string | null) => setPolicySet(next), []);
  const scope: PolicyScope = policySet ? 'set' : 'base';
  const showSets = supportsPolicySets(connector.provider) && !agent;
  const isKortix = slug === KORTIX_CONNECTOR_SLUG;
  // A Kortix operation's one-line summary ("List calendar items"): its row title.
  const summaries = useMemo(
    () => (isKortix ? new Map(listOperations().map((op) => [op.id as string, op.summary])) : null),
    [isKortix],
  );
  const queryKey = useMemo(
    () => connectorPoliciesKey(projectId, slug, policySet),
    [projectId, slug, policySet],
  );

  // Reading policies is admin-gated on the server (`resolveAdmin`,
  // connectors/router.ts:1193), so a reader would get a 403 and a permanent
  // skeleton. `connectorTabs` already hides this tab from them; the guard
  // below keeps that true if it ever stops doing so.
  const policiesQuery = useQuery({
    queryKey,
    queryFn: () => getConnectorPolicies(projectId, slug, { policySet: policySet ?? undefined }),
    staleTime: POLICY_QUERY_STALE_MS,
    // An agent's own set is not there until its first save: nothing to read yet.
    enabled: canWrite && agentSetExists,
  });

  // In a set, Inherit names what the base rules decide. Same key and fetch as
  // the base view and the rule-set strip: one cached request.
  const baseQuery = useQuery({
    queryKey: connectorPoliciesKey(projectId, slug, null),
    queryFn: () => getConnectorPolicies(projectId, slug, { policySet: undefined }),
    staleTime: POLICY_QUERY_STALE_MS,
    enabled: canWrite && scope === 'set',
  });
  const baseEffective = useMemo(() => baseQuery.data?.effective ?? [], [baseQuery.data]);

  const savedPolicies = useMemo(() => policiesQuery.data?.policies ?? [], [policiesQuery.data]);
  // No set yet: every tool inherits what the workspace's rules decide.
  const savedEffective = useMemo(
    () => (agentSetExists ? (policiesQuery.data?.effective ?? []) : baseEffective),
    [agentSetExists, policiesQuery.data, baseEffective],
  );
  // What the list reads: the set's rules, or (no set yet) the workspace's.
  const listQuery = agentSetExists ? policiesQuery : baseQuery;
  const loaded = listQuery.data;
  // Unsaved edits of THIS rule set; every view below reads them.
  const [draft, setDraft] = useState<RulesDraft | null>(null);
  const pending = draft && draft.set === policySet ? draft : null;
  const policies = pending?.rules ?? savedPolicies;
  const effective = pending?.effective ?? savedEffective;
  const toolPaths = useMemo(
    () => new Set(connector.actions.map((action) => action.path)),
    [connector.actions],
  );

  // A rule is a per-tool decision only if it names one live tool exactly.
  // Everything else — globs, regexes, and rules left behind by a tool the
  // connector no longer reports — belongs to the Advanced editor, where it
  // stays visible and editable instead of being silently dropped on the next
  // save.
  const toolRules = useMemo(
    () => policies.filter((rule) => !isAdvancedRule(rule) && toolPaths.has(rule.match)),
    [policies, toolPaths],
  );
  const advancedRules = useMemo(
    () => policies.filter((rule) => isAdvancedRule(rule) || !toolPaths.has(rule.match)),
    [policies, toolPaths],
  );

  const sensitive = connector.sensitive === true;
  const defaultMode = policiesQuery.data?.default_mode;
  const fallback = useCallback(
    (action: ConnectorAction) => connectorDefaultAction(sensitive, defaultMode, action.risk),
    [sensitive, defaultMode],
  );
  const summary = useMemo(
    () => summarizeToolDecisions(connector.actions, policies, effective, scope, fallback),
    [connector.actions, policies, effective, scope, fallback],
  );
  // The first word of a name is the app: `LINEAR_ARCHIVE_ISSUE` reads
  // "Archive issue" on the Linear page.
  const appNames = useMemo(
    () => [slug, connector.name, displayName, slug.split('-')[0] ?? ''],
    [slug, connector.name, displayName],
  );

  const [query, setQuery] = useState('');
  // One filter row: every tool, what asks, what is blocked, what this rule set sets.
  const [filter, setFilter] = useState<'all' | 'ask' | 'block' | 'set'>('all');
  const onlyChanged = filter === 'set';
  const matches = useMemo(() => {
    const found = filterActions(connector.actions, query);
    if (filter === 'all') return found;
    if (filter === 'set') {
      return found.filter(
        (action) =>
          toolChoice(action.path, policies, effective, scope) !== 'default' &&
          !isLockedByProject(action.path, effective),
      );
    }
    const wanted = filter === 'ask' ? 'require_approval' : 'block';
    return found.filter(
      (action) => (effective.find((entry) => entry.path === action.path)?.action ?? fallback(action)) === wanted,
    );
  }, [connector.actions, query, filter, policies, effective, scope, fallback]);
  const tTopics = useTranslations('kortixTopics');
  // Kortix: by topic (Sessions, Secrets and keys, …), never 682 rows as Read and Write.
  // Kortix Toolbox: one list, the web tools first, then find_tools,
  // describe_tool, call_tool and check_task as the one flow they are.
  const groups = useMemo<Array<{ key: string; label: string; actions: ConnectorAction[] }>>(
    () =>
      isKortix
        ? groupByKortixTopic(matches).map((group) => ({ ...group, label: tTopics(group.key), actions: sortedByRiskThenTitle(group.actions, summaries) }))
        : slug === KORTIX_TOOLBOX_CONNECTOR_SLUG
          ? matches.length > 0 ? [{ key: 'general', label: tTopics('general'), actions: sortedByToolboxFlow(matches) }] : []
          : groupToolsByRisk(matches, tI18nComplete, appNames),
    [isKortix, slug, matches, tTopics, tI18nComplete, appNames, summaries],
  );
  // Topics start folded; a search or a filter opens what it found.
  const openByDefault = !isKortix || query.trim() !== '' || filter !== 'all';

  const projectLockedCount = useMemo(
    () => effective.filter((entry) => entry.source === 'project').length,
    [effective],
  );

  const writePolicies = useMutation<
    Awaited<ReturnType<typeof setConnectorPolicies>>,
    Error,
    PolicyWrite,
    { previous: PoliciesData | undefined }
  >({
    mutationFn: async (write) => {
      // An agent's own set: made on its first save, then given to the agent.
      if (agent && policySet && !agentSetExists) await upsertConnectorPolicySet(projectId, slug, policySet);
      const result = await setConnectorPolicies(projectId, slug, orderPolicyRules(write.rules), {
        policySet: policySet ?? undefined,
      });
      if (agent && policySet && agent.ruleSet !== policySet) {
        if (agent.assign) await agent.assign(policySet);
        else await setAgentConnectorAccess(projectId, agent.name, slug, [{ connection_id: null, policy_set: policySet, default: true }]);
      }
      return result;
    },
    onMutate: async (write) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<PoliciesData>(queryKey);
      queryClient.setQueryData<PoliciesData>(queryKey, (old) =>
        old
          ? {
              ...old,
              policies: orderPolicyRules(write.rules),
              effective:
                write.effective ??
                (write.paths && write.choice
                  ? previewEffective(old.effective ?? [], write.paths, write.choice, scope)
                  : old.effective),
            }
          : old,
      );
      return { previous };
    },
    onError: (error, _write, context) => {
      if (context?.previous) queryClient.setQueryData(queryKey, context.previous);
      // A change the API holds for a person (202): a suggestion, nothing saved. The draft went with it.
      const held = connectorRulesHeld(error);
      if (held) {
        setDraft(null);
        heldToast.announce(held);
        return;
      }
      errorToast(error.message || tI18nComplete.raw('text2b52d8b009f9'));
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey });
      if (agent) {
        void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
        onChanged();
      }
    },
  });

  const sensitiveMutation = useMutation({
    mutationFn: (next: boolean) => setConnectorSensitive(projectId, slug, next),
    onSuccess: (_result, next) => {
      successToast(
        next ? tI18nComplete.raw('text8aa6061345d9') : tI18nComplete.raw('text02a865a79c8b'),
      );
      void queryClient.invalidateQueries({ queryKey });
      onChanged();
    },
    onError: (error: Error) => errorToast(error.message || tI18nComplete.raw('text8eb4917bbe54')),
  });

  const busy = writePolicies.isPending || sensitiveMutation.isPending;
  const frozen = !canWrite || inYaml;

  // A click changes the draft; Save writes every change in one request.
  const stage = (paths: readonly string[], choice: PolicyChoice) => {
    if (paths.length === 0 || frozen) return;
    const changed = new Set(pending?.changed ?? []);
    for (const path of paths) changed.add(path);
    setDraft({
      set: policySet,
      rules: applyBulkPolicy(policies, paths, choice),
      effective: previewEffective(effective, paths, choice, scope),
      changed,
    });
  };
  const setToolPolicy = (path: string, choice: PolicyChoice) => stage([path], choice);
  const saveDraft = () => {
    if (!pending) return;
    writePolicies.mutate(
      { rules: pending.rules, effective: pending.effective },
      {
        onSuccess: () => {
          setDraft(null);
          successToast(tRules('saved', { count: pending.changed.size }));
        },
      },
    );
  };
  const discardDraft = () => setDraft(null);
  // A host page saves this draft with its own Save bar, and guards leaving it.
  const leaveGuard = useUnsavedChangesGuard(pending !== null && !onDraft);
  const saveForHost = useCallback(
    async (): Promise<boolean> => {
      if (!pending) return true;
      await writePolicies.mutateAsync({ rules: pending.rules, effective: pending.effective });
      setDraft(null);
      return true;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pending],
  );
  useEffect(() => {
    if (!onDraft) return;
    onDraft(pending ? { dirty: true, changed: pending.changed.size, save: saveForHost, discard: () => setDraft(null) } : null);
  }, [onDraft, pending, saveForHost]);
  useEffect(() => () => onDraft?.(null), [onDraft]);
  // Switching rule set with unsaved edits asks first.
  const [switchTo, setSwitchTo] = useState<{ next: string | null } | null>(null);

  const alwaysAsks = (path: string) => effective.find((e) => e.path === path)?.always_asks === true;
  // Beyond the agent's role: no rule can let it through, so the row is locked.
  const outsideRole = (path: string) => agent?.outsideRole?.has(path) === true;
  const lockReason = (path: string) =>
    isLockedByProject(path, effective)
      ? t('toolsLockedByProject')
      : outsideRole(path)
        ? t('toolsNotInRole', { role: agent?.roleLabel ?? '' })
        : undefined;
  // ── Bulk apply ──────────────────────────────────────────────────────────
  // One click that rewrites every row in a group is the one whose blast radius
  // is not visible from the control, so it goes through ConfirmDialog with the
  // exact count. Project-locked paths are excluded: writing a connector rule
  // under a project rule changes nothing. So are always-ask tools for Allow
  // and Ask: only Block or Default changes what an agent meets there.
  const bulkPathsFor = (group: { actions: readonly ConnectorAction[] }, choice: PolicyChoice) => {
    const paths: string[] = [];
    for (const action of group.actions) {
      if (lockReason(action.path)) continue;
      if ((choice === 'always_run' || choice === 'require_approval') && alwaysAsks(action.path)) continue;
      paths.push(action.path);
    }
    return paths;
  };

  if (!canWrite) {
    return (
      <p className="text-muted-foreground text-sm text-pretty">
        {tI18nComplete.raw('textdb7d057a2f68')} {displayName}{' '}
        {tI18nComplete.raw('text24984f203fd7')}
      </p>
    );
  }

  const hasTools = connector.actions.length > 0;
  // What a tool on its default decides: the base rules under a set, else the workspace's default.
  const defaultDecision = (path: string, choice: PolicyChoice, action: ConnectorAction) =>
    inheritedAction(path, choice, effective, baseEffective, scope, fallback(action));
  const defaultNote = tI18nComplete.raw('text21b111cbfe6e');
  const resetLabel = tI18nComplete.raw('textdaee7606b339');
  const resetHint = tI18nComplete.raw('textbc5b45ae7b60');
  // Beyond the role nothing runs, whatever a rule says: counted apart, never as "run".
  const decidedRun = (action: ConnectorAction) =>
    (effective.find((entry) => entry.path === action.path)?.action ?? fallback(action)) === 'always_run';
  const outsideCount = connector.actions.filter((action) => outsideRole(action.path)).length;
  const outsideRunning = connector.actions.filter((action) => outsideRole(action.path) && decidedRun(action)).length;
  const runCount = summary.run - outsideRunning;
  const summaryParts = [
    t('toolsSummaryTotal', { count: summary.total }),
    summary.block > 0 ? t('toolsSummaryBlocked', { count: summary.block }) : null,
    summary.ask > 0 ? t('toolsSummaryAsk', { count: summary.ask }) : null,
    runCount > 0 ? t('toolsSummaryRun', { count: runCount }) : null,
    outsideCount > 0 ? t('toolsSummaryOutsideRole', { count: outsideCount }) : null,
  ].filter(Boolean);
  const listError = (
    <ErrorState
      size="sm"
      title={tI18nComplete.raw('textff6065190563')}
      description={
        listQuery.error instanceof Error
          ? listQuery.error.message
          : tI18nComplete.raw('texta47c08d35337')
      }
      action={
        <Button variant="outline" onClick={() => void listQuery.refetch()}>
          {tI18nComplete.raw('text942087cc2d41')}
        </Button>
      }
    />
  );

  return (
    // Room under the last row while the save bar floats over the bottom.
    <div className={cn('space-y-5', pending && !onDraft && 'pb-20')}>
      {showSets && part !== 'agents' ? (
        <ConnectorPolicySetBar
          projectId={projectId}
          slug={slug}
          canWrite={canWrite}
          value={policySet}
          onChange={(next) => (pending ? setSwitchTo({ next }) : onPolicySet(next))}
        />
      ) : null}

      {agent && inYaml ? (
        <p className="text-muted-foreground text-xs text-pretty" data-testid="agent-rules-in-yaml">
          {t('toolsAgentRulesInYaml', { agent: agent.label, file: agentBlockFile(agent.name, pathAccess) })}
        </p>
      ) : null}

      {/* A set other agents share: a change here changes them too, so say so. */}
      {agent?.ruleSet && agent.ruleSet !== ownSetName && !isAgentOwnStoredSet(agent.ruleSet, agent.name) ? (
        <p className="text-muted-foreground text-xs text-pretty" data-testid="agent-rules-scope">
          {t('toolsAgentSharedSet', { agent: agent.label, set: agent.ruleSet })}
        </p>
      ) : null}

      {hasTools && loaded && part !== 'agents' ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-muted-foreground min-w-0 text-sm tabular-nums">
            {summaryParts.join(' · ')}
          </p>
          <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
            {connector.actions.length > SEARCH_THRESHOLD ? (
              <InputGroupSearch className="w-full sm:w-56">
                <InputGroupSearchIcon>
                  <MagnifyingGlassIcon />
                </InputGroupSearchIcon>
                <InputGroupSearchInput
                  placeholder={tI18nComplete.raw('textfbd165231fa1')}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <InputGroupSearchClear onClick={() => setQuery('')} />
              </InputGroupSearch>
            ) : null}
            <Tabs value={filter} onValueChange={(value) => setFilter(value as typeof filter)}>
              <TabsList size="sm" aria-label={tRules('filterLabel')}>
                <TabsTrigger value="all">{tRules('filterAll')}</TabsTrigger>
                <TabsTrigger value="ask">{tRules('filterAsk', { count: summary.ask })}</TabsTrigger>
                <TabsTrigger value="block">{tRules('filterBlock', { count: summary.block })}</TabsTrigger>
                <TabsTrigger value="set">{tRules('filterSet')}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
        </div>
      ) : null}

      {isKortix && agent?.otherAgents && part === 'agents' && !loaded ? (
        listQuery.isError ? (
          listError
        ) : listQuery.isLoading ? (
          <AgentRulesSkeleton agentLabel={agent.label} toolbar={false} />
        ) : null
      ) : null}

      {isKortix && agent?.otherAgents && loaded && part !== 'operations' ? (
        <AgentBoundaryRows
          agentName={agent.name}
          agentLabel={agent.label}
          rules={policies}
          others={agent.otherAgents}
          pendingKeys={pending?.changed ?? new Set()}
          disabled={frozen || busy}
          onChange={(key, choice) => stage([key], choice)}
        />
      ) : null}

      {part === 'agents' ? null : projectLockedCount > 0 ? (
        <BannerAlert variant="warning" ><BannerAlertMedia><LockIcon /></BannerAlertMedia><BannerAlertTitle>{tI18nComplete('textd3d900c89bd0', {
            value0: projectLockedCount,
            value1:
              projectLockedCount === 1
                ? tI18nComplete.raw('text86ca67d2851a')
                : tI18nComplete.raw('textd50ab26e1621'),
          })}</BannerAlertTitle><BannerAlertDescription>
          {t('toolsProjectLockedBody')}{' '}
          <Link
            href={rulesHref(projectId)}
            className="text-foreground underline underline-offset-4"
          >
            {t('toolsOpenRules')}
          </Link>
        </BannerAlertDescription></BannerAlert>
      ) : null}

      {part === 'agents' ? null : listQuery.isPending && isKortix && agent?.otherAgents && part !== 'operations' ? (
        <AgentRulesSkeleton agentLabel={agent.label} />
      ) : listQuery.isPending ? (
        <div className="space-y-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-14 rounded-lg" />
          ))}
        </div>
      ) : listQuery.isError ? (
        listError
      ) : !hasTools ? (
        // The connector exists but has reported no tools — a failed or pending
        // sync. That is a different statement from "nothing matched your
        // search", and it must not render as a blank panel.
        <EmptyState
          icon={WrenchIcon}
          size="sm"
          title={tI18nComplete.raw('text99dd86336467')}
          description={t('toolsEmptyBody', { name: displayName })}
        />
      ) : groups.length === 0 && onlyChanged && !query.trim() ? (
        <p className="text-muted-foreground py-6 text-center text-sm text-pretty">
          {scope === 'set' ? t('toolsNoneChangedSet') : t('toolsNoneChangedBase')}
        </p>
      ) : groups.length === 0 ? (
        // The same line the four catalogs render, from the same component.
        // What was searched is unambiguous here — the box above says "Search
        // 19 tools" — so a second wording for one outcome bought nothing.
        <CatalogNoMatch query={query} />
      ) : (
        <div className="space-y-2">
          {groups.map((group) => {
            // One control for the whole group: lit when every row it can set decides the same.
            const settable = group.actions.filter((action) => !lockReason(action.path));
            // An always-ask action is fixed: it does not make a group read as mixed.
            const free = settable.filter((action) => !alwaysAsks(action.path));
            const choices = new Set((free.length > 0 ? free : settable).map((action) => toolChoice(action.path, policies, effective, scope)));
            const groupChoice: PolicyChoice = choices.size === 1 ? [...choices][0]! : 'default';
            const decided = (action: ConnectorAction) =>
              effective.find((entry) => entry.path === action.path)?.action ?? fallback(action);
            // On the default, the group lights a decision only when every tool in it decides that.
            const groupDecisions = new Set(group.actions.map(decided));
            const groupDefault = groupDecisions.size === 1 ? [...groupDecisions][0] : undefined;
            const asks = group.actions.filter((action) => decided(action) === 'require_approval').length;
            const blocked = group.actions.filter((action) => decided(action) === 'block').length;
            const outside = group.actions.filter((action) => outsideRole(action.path)).length;
            const groupNote = [
              asks > 0 ? t('toolsGroupAsk', { count: asks }) : null,
              blocked > 0 ? t('toolsGroupBlocked', { count: blocked }) : null,
              outside > 0 ? t('toolsGroupOutsideRole', { count: outside }) : null,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
            <Disclosure
              key={`${group.key}-${openByDefault}`}
              variant="outline"
              className="overflow-hidden"
              defaultOpen={openByDefault}
              data-testid={`rules-group-${group.key}`}
            >
              <div className="flex items-center gap-2 pr-2">
                <DisclosureTrigger variant="outline">
                  <Button
                    variant="ghost"
                    className="flex min-w-0 flex-1 items-center justify-start gap-2 rounded-none"
                  >
                    <CaretRightIcon className="text-muted-foreground size-3.5 shrink-0 transition-transform duration-(--duration-normal) ease-out group-data-[state=open]:rotate-90 motion-reduce:transition-none" />
                    <span className="truncate text-sm font-medium">{group.label}</span>
                    <CountBadge count={group.actions.length} />
                    {groupNote ? <span className="text-muted-foreground truncate text-xs font-normal">{groupNote}</span> : null}
                  </Button>
                </DisclosureTrigger>
                <AllowAskBlockControl
                  label={t('toolsGroupControl', { group: group.label })}
                  value={groupChoice}
                  mixed={choices.size > 1}
                  onChange={(next) => stage(bulkPathsFor(group, next), next)}
                  disabled={frozen || busy || settable.length === 0}
                  defaultAction={groupDefault}
                  defaultNote={defaultNote}
                  resetLabel={resetLabel}
                  resetHint={resetHint}
                />
              </div>
              <DisclosureContent variant="outline" contentClassName="border-border border-t">
                <ul className="divide-border divide-y px-4">
                  {group.actions.map((action) => {
                    const locked = Boolean(lockReason(action.path));
                    // A Kortix operation's summary is its name ("Create a secret"); its id is the path.
                    const summary = summaries?.get(action.path);
                    const row = summary
                      ? { title: summary.replace(/\.$/, ''), path: action.path, description: action.description || null }
                      : toolRowText(action, appNames);
                    const choice = toolChoice(action.path, policies, effective, scope);
                    const changed = choice !== 'default' && !locked;
                    return (
                      <li
                        key={action.path}
                        className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5"
                      >
                        <div className="flex min-w-0 flex-1 basis-56 items-start gap-2">
                          {/* Every row keeps the marker's slot, so titles share one x. */}
                          <span className="flex h-5 shrink-0 items-center">
                            <span
                              className={cn('size-1.5 rounded-full', changed && 'bg-foreground')}
                            >
                              {changed ? <span className="sr-only">{t('toolsChanged')}</span> : null}
                            </span>
                          </span>
                          <div className="min-w-0 flex-1">
                            {/* Narrow: the id moves under the title instead of cutting it. */}
                            <div className="flex flex-wrap items-baseline gap-x-2">
                              {row.description ? (
                                <Hint label={row.description} side="bottom">
                                  <p className="text-foreground min-w-0 text-sm font-medium wrap-break-word">{row.title}</p>
                                </Hint>
                              ) : (
                                <p className="text-foreground min-w-0 text-sm font-medium wrap-break-word">{row.title}</p>
                              )}
                              {row.path ? (
                                <code className="text-muted-foreground max-w-full truncate font-mono text-xs">
                                  {row.path}
                                </code>
                              ) : null}
                              {pending?.changed.has(action.path) ? (
                                <span className="text-muted-foreground text-xs" data-testid="tool-unsaved">
                                  {tRules('unsaved')}
                                </span>
                              ) : null}
                            </div>

                          </div>
                        </div>
                        <AllowAskBlockControl
                          label={tI18nComplete('textb34f1e3c1569', {
                            value0: row.path ?? row.title,
                          })}
                          value={choice}
                          onChange={(next) => setToolPolicy(action.path, next)}
                          disabled={frozen || busy}
                          lockedReason={lockReason(action.path)}
                          alwaysAsksReason={alwaysAsks(action.path) ? t('toolsAlwaysAsks') : undefined}
                          defaultAction={outsideRole(action.path) ? 'block' : defaultDecision(action.path, choice, action)}
                          defaultNote={outsideRole(action.path) ? t('toolsNotInRoleShort') : defaultNote}
                          resetLabel={resetLabel}
                  resetHint={resetHint}
                        />
                      </li>
                    );
                  })}
                </ul>
              </DisclosureContent>
            </Disclosure>
            );
          })}
        </div>
      )}

      {agent ? null : (
      <ConnectorAdvancedTools
        key={policySet ?? 'base'}
        connector={connector}
        showSensitive={scope === 'base'}
        advancedRules={advancedRules}
        toolRules={toolRules}
        loaded={!!policiesQuery.data}
        frozen={frozen}
        busy={busy}
        saving={writePolicies.isPending}
        sensitivePending={sensitiveMutation.isPending}
        onSave={(rules) => writePolicies.mutate({ rules })}
        onSensitive={(next) => sensitiveMutation.mutate(next)}
      />
      )}

      <ConfirmDialog
        open={switchTo !== null}
        onOpenChange={(open) => {
          if (!open) setSwitchTo(null);
        }}
        title={tRules('switchTitle', { count: pending?.changed.size ?? 0 })}
        description={tRules('switchBody')}
        confirmLabel={tRules('discardAndSwitch')}
        confirmVariant="destructive"
        onConfirm={() => {
          const next = switchTo?.next ?? null;
          setDraft(null);
          setSwitchTo(null);
          onPolicySet(next);
        }}
      />

      {onDraft ? null : (
      <>
      <SaveBar
        dirty={pending !== null}
        pending={writePolicies.isPending}
        changed={tRules('changedCount', { count: pending?.changed.size ?? 0 })}
        onDiscard={discardDraft}
        onSave={saveDraft}
      />
      <LeaveDialog
        open={leaveGuard.asking}
        changed={tRules('changedCount', { count: pending?.changed.size ?? 0 })}
        pending={writePolicies.isPending}
        onStay={leaveGuard.stay}
        onLeave={leaveGuard.leave}
        onSaveAndLeave={() => {
          if (!pending) return leaveGuard.leave();
          writePolicies.mutate(
            { rules: pending.rules, effective: pending.effective },
            { onSuccess: () => { setDraft(null); leaveGuard.leave(); } },
          );
        }}
      />
      </>
      )}
    </div>
  );
}

const RISK_ORDER: Record<string, number> = { read: 0, write: 1, destructive: 2 };

/** A topic reads top to bottom: reads, then writes, then deletes; each by its name. */
function sortedByRiskThenTitle(actions: ConnectorAction[], summaries: ReadonlyMap<string, string | null> | null): ConnectorAction[] {
  const title = (action: ConnectorAction) => summaries?.get(action.path) ?? action.name ?? action.path;
  return [...actions].sort(
    (a, b) => (RISK_ORDER[a.risk] ?? 1) - (RISK_ORDER[b.risk] ?? 1) || title(a).localeCompare(title(b)),
  );
}

/** Kortix Toolbox's tools as one flow; a tool not listed here goes last. */
const TOOLBOX_ORDER = ['web_search', 'scrape_webpage', 'image_search', 'find_tools', 'describe_tool', 'call_tool', 'check_task'];

function sortedByToolboxFlow(actions: ConnectorAction[]): ConnectorAction[] {
  const rank = (action: ConnectorAction) => {
    const at = TOOLBOX_ORDER.indexOf(action.path);
    return at === -1 ? TOOLBOX_ORDER.length : at;
  };
  return [...actions].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}
