'use client';

import type { ConnectorPolicyAction, ConnectorPolicyRule } from '@kortix/sdk';
import type { ReactNode } from 'react';

import { useTranslations } from '../../../i18n';
import { AgentMark } from '../../../internal/components/agent-mark';
import { cn } from '../../../internal/lib/utils';
import { AllowAskBlockControl } from '../../shared/allow-ask-block-control';
import type { PolicyChoice } from '../tools/tool-policy';

/** The boundary keys in an agent's rule set on `kortix` (apps/api iam/kortix-rules.ts `decideAgentBoundary`). */
export const SELF_KEY = '@self';
export const OTHERS_KEY = '@agents';
export const CALL_KEY = '@call';
export const agentKey = (name: string, prefix: string = OTHERS_KEY) => `${prefix}.${name.toLowerCase()}`;

/** The rule a set holds for one boundary key, or `'default'`. Case-insensitive, like the engine. */
export function boundaryChoice(rules: readonly ConnectorPolicyRule[], key: string): PolicyChoice {
  return rules.find((rule) => rule.match.toLowerCase() === key)?.action ?? 'default';
}

/**
 * The agents a set names one by one under `prefix` (`@agents.<name>` or
 * `@call.<name>`, lower case), in the order of `agents`; a name kortix.yaml no
 * longer declares comes last, so its rule stays visible and can be reset.
 */
export function namedAgents(rules: readonly ConnectorPolicyRule[], agents: readonly { name: string }[], prefix: string = OTHERS_KEY): string[] {
  const named = new Set(
    rules.map((rule) => rule.match.toLowerCase()).filter((match) => match.startsWith(`${prefix}.`)).map((match) => match.slice(prefix.length + 1)),
  );
  const order = new Map(agents.map((agent, index) => [agent.name.toLowerCase(), index]));
  return [...named].sort((a, b) => (order.get(a) ?? agents.length) - (order.get(b) ?? agents.length) || a.localeCompare(b));
}

/** The table's columns from `lg` up: the agent, then one fixed column per right, so every row lines up. Its loading state draws the same. */
export const AGENT_BOUNDARY_COLUMNS = 'lg:grid-cols-[minmax(0,1fr)_13rem_13rem]';

/**
 * What this agent may do to other agents, as one table: a row per agent, a
 * column per right. Configure: its own config (default Allow), another
 * agent's (default Block). Call: start, prompt or wake another agent's session,
 * fire its trigger (default Allow; Block for a run with no person behind it);
 * it always calls itself. A row for one agent decides before the row for every
 * other agent. The API, the CLI, the `kortix` connector, the agent tool and
 * change-request merges read the same rules. Edits stage in the rules
 * editor's draft.
 */
export function AgentBoundaryRows({
  agentName,
  agentLabel,
  rules,
  others,
  pendingKeys,
  disabled,
  onChange,
}: {
  agentName: string;
  agentLabel: string;
  /** The draft rules of the agent's set. */
  rules: readonly ConnectorPolicyRule[];
  /** Every other agent in the workspace. */
  others: readonly { name: string; label: string }[];
  pendingKeys: ReadonlySet<string>;
  disabled: boolean;
  onChange: (key: string, choice: PolicyChoice) => void;
}) {
  const t = useTranslations('agentRole');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const decides = (key: string, fallback: ConnectorPolicyAction): ConnectorPolicyAction => {
    const choice = boundaryChoice(rules, key);
    return choice === 'default' ? fallback : choice;
  };
  const configureOthers = decides(OTHERS_KEY, 'block');
  const callOthers = decides(CALL_KEY, 'always_run');
  // Every declared agent, then a name a rule still holds that kortix.yaml no longer declares.
  const declared = new Set(others.map((agent) => agent.name.toLowerCase()));
  const extra = [...new Set([...namedAgents(rules, others, OTHERS_KEY), ...namedAgents(rules, others, CALL_KEY)])].filter((name) => !declared.has(name));
  const rows = [...others.map((agent) => ({ name: agent.name.toLowerCase(), slug: agent.name, label: agent.label })), ...extra.map((name) => ({ name, slug: name, label: name }))];

  const control = (key: string, label: string, defaultAction: ConnectorPolicyAction) => (
    <AllowAskBlockControl
      label={label}
      value={boundaryChoice(rules, key)}
      onChange={(next) => onChange(key, next)}
      disabled={disabled}
      defaultAction={defaultAction}
      defaultNote={tI18nComplete.raw('text21b111cbfe6e')}
      resetLabel={tI18nComplete.raw('textdaee7606b339')}
      resetHint={tI18nComplete.raw('textbc5b45ae7b60')}
    />
  );
  const row = (id: string, name: ReactNode, help: string | null, keys: readonly string[], configure: ReactNode, call: ReactNode) => (
    <li key={id} className={cn('grid grid-cols-1 items-center gap-x-6 gap-y-2 py-2.5', AGENT_BOUNDARY_COLUMNS)} data-testid={`agent-boundary-${id}`}>
      <div className="flex min-w-0 items-start gap-2">
        <span className="flex h-5 w-5 shrink-0 items-center">
          <span className={cn('size-1.5 rounded-full', keys.some((key) => boundaryChoice(rules, key) !== 'default') && 'bg-foreground')} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-foreground flex min-w-0 items-center gap-2 text-sm">
            {name}
            {keys.some((key) => pendingKeys.has(key)) ? <span className="text-muted-foreground text-xs">{t('boundaryUnsaved')}</span> : null}
          </div>
          {help ? <p className="text-muted-foreground text-xs text-pretty">{help}</p> : null}
        </div>
      </div>
      <div className="flex items-center gap-2 lg:justify-end">
        <span className="text-muted-foreground w-20 shrink-0 text-xs lg:hidden">{t('columnConfigure')}</span>
        {configure}
      </div>
      <div className="flex items-center gap-2 lg:justify-end">
        <span className="text-muted-foreground w-20 shrink-0 text-xs lg:hidden">{t('columnCall')}</span>
        {call}
      </div>
    </li>
  );
  const nameCell = (slug: string, label: string, suffix?: string) => (
    <>
      <AgentMark slug={slug} />
      <span className="truncate">{label}</span>
      {suffix ? <span className="text-muted-foreground shrink-0 text-xs">{suffix}</span> : null}
    </>
  );

  return (
    <section className="space-y-2" data-testid="agent-boundary">
      <div className="space-y-0.5">
        <p className="text-foreground text-sm font-medium">{t('agentsTitle')}</p>
        <p className="text-muted-foreground text-xs text-pretty">{t('agentsDescription', { agent: agentLabel })}</p>
      </div>
      <ul className="border-border divide-border divide-y rounded-lg border px-3">
        <li className={cn('text-muted-foreground hidden gap-x-6 py-2 text-xs lg:grid', AGENT_BOUNDARY_COLUMNS)} aria-hidden>
          <span className="pl-7">{t('columnAgent')}</span>
          <span className="lg:justify-self-end">{t('columnConfigure')}</span>
          <span className="lg:justify-self-end">{t('columnCall')}</span>
        </li>
        {row(
          'self',
          nameCell(agentName, agentLabel, t('thisAgent')),
          null,
          [SELF_KEY],
          control(SELF_KEY, t('configureSelf'), 'always_run'),
          <span className="text-muted-foreground text-xs">{t('callSelfAlways')}</span>,
        )}
        {row(
          'others',
          <span>{t('everyOtherAgent')}</span>,
          t('everyOtherAgentHelp'),
          [OTHERS_KEY, CALL_KEY],
          control(OTHERS_KEY, t('configureOthers'), 'block'),
          control(CALL_KEY, t('callOthers'), 'always_run'),
        )}
        {rows.map((agent) =>
          row(
            agent.name,
            nameCell(agent.slug, agent.label),
            null,
            [agentKey(agent.name, OTHERS_KEY), agentKey(agent.name, CALL_KEY)],
            control(agentKey(agent.name, OTHERS_KEY), t('configureAgent', { agent: agent.label }), configureOthers),
            control(agentKey(agent.name, CALL_KEY), t('callAgent', { agent: agent.label }), callOthers),
          ),
        )}
      </ul>
    </section>
  );
}
