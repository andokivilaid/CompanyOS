'use client';

/**
 * Agent › Connectors: every account the agent may use, one row each, with
 * what runs without asking (Read access, Full access, or its own picks).
 *
 *   [logo] Gmail            Shared    Read access ▾   ⋯
 *          sales@example.test
 *
 * "Add connection" gives it an account the workspace has, or connects a new
 * one in one dialog. Every change saves at once.
 *
 * With `path_access` on, the agent's access is its YAML block
 * (`agents/<name>.yaml`: `accounts`, `policy_sets`), and the same controls
 * write it there (A7.4): a change the person may save is saved, a change that
 * needs a higher level is sent as a suggestion (202) and saves nothing. With
 * it off, what the block declares that applies either way (its own sets
 * written inline) is listed read-only under the list.
 */

import { connectorAccountVisibility, getProjectDetail, listConnectors, type AdminConnector, type AgentConfigBlock } from '@kortix/sdk';
import { contract, qk, useFeatureFlag, useProjectAccountId } from '@kortix/sdk/react';
import { CaretRightIcon, DotsThreeIcon, GearSixIcon, LockSimpleIcon, MagnifyingGlassIcon, PlusIcon, UsersThreeIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { KORTIX_CONNECTOR_SLUG } from '@kortix/shared/built-in-connectors';

import { AccessDialog } from '../../access/access/access-dialog';
import { useProjectAgentIdentities } from '../../access/access/agent-principals';
import { AgentMark, agentDisplayName } from '../../internal/components/agent-mark';
import { agentHref } from '../../internal/lib/capability-tab-routes';
import { useTranslations } from '../../i18n';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { resolveConnectorLogo, type ConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';
import { cn } from '../../internal/lib/utils';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { UiLink as Link, useUiPathname, useUiRouter, useUiSearchParams, useUiViewer } from '../../providers/ui-provider';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { EmptyState } from '../../primitives/empty-state';
import { ErrorState } from '../../primitives/error-state';
import { Input } from '../../primitives/input';
import { Label } from '../../primitives/label';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '../../primitives/modal';
import { SETTINGS_ROW_GROUP_CLASS } from '../../primitives/settings-row';
import { SettingsSectionHeader } from '../../primitives/settings-section-header';
import { Skeleton } from '../../primitives/skeleton';
import { ConnectionsSkeleton } from '../agents/agent-editor-skeleton';
import { successToast } from '../../primitives/toast';
import { useHeldWriteToast } from '../../internal/lib/held-write-toast';
import { agentLocationHref } from '../agents/agent-tabs';
import { agentGrantHref, rememberPendingAgentGrant, takePendingAgentGrant } from '../connectors/add-for-agent';
import { connectorHref } from '../connectors/connector-routes';
import { AddConnectorDialog } from '../connectors/connectors-page';
import { useAgentAccess } from '../connectors/use-agent-access';
import { SetCredentialModal } from '../sections/connectors-view';
import { SettingLabel } from '../sections/view/agent-editor-primitives';
import { AccountAudience, withAgentDisplayNames } from '../sections/view/audience-badge';
import { AccessLevelMenu, GiveAccessButton } from './access-level-menu';
import type { AccessLevel } from './access-level';
import { ConnectAccountDialog } from './connect-account-dialog';
import { CustomizeToolsDialog, type CustomizeTarget } from './customize-tools-dialog';
import { agentRuleSetName } from '../connectors/detail/connector-tools';
import { humanizeToolName } from '../connectors/tools/tool-groups';
import { agentBlockFile, isAgentOwnStoredSet } from '../connectors/tools/policy-sets';
import { declaredAccessRows, type DeclaredRules } from './declared-access';
import { useConnectorLogos } from './use-connector-logos';
import { useAgentConnections, useConnectorAgents, type ConnectionRow, type ConnectorAccount, type LevelPick, type RowSaving } from './use-agent-connections';
import { useHiddenDefaultConnectors } from './use-connector-access';

type Preset = Exclude<AccessLevel, 'custom'> | 'base';

/**
 * Report an access write that did not save. A change the API holds for a
 * person (202, `path_access` on) is a suggestion, not a failure: the held toast says so.
 */
function useWriteFailed(): (error: unknown) => void {
  const t = useTranslations('agentConnections');
  const heldToast = useHeldWriteToast();
  return (error: unknown) => void heldToast.toastWriteFailure(error, (error as Error)?.message || t('saveFailed'));
}

/** Where Customize… was opened: a given row, or an account about to be given. */
/** Customize…'s target: `assign` gives the saved set to the account, the first time too. */
type Customizing = CustomizeTarget;

export function AgentConnections({
  projectId,
  agentName,
  agentLabel,
  kortixHref,
  canEdit,
  onSaved,
  block,
  simple = false,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The agent's Kortix view: its switch and role. */
  kortixHref: string;
  /** Default: `project.agent.write` and `project.connector.write`. */
  canEdit?: boolean;
  /** A change saved: it may have edited the agent's kortix.yaml block. */
  onSaved?: () => void;
  /** The agent's block as the page loaded it: what it declares is listed read-only. */
  block?: AgentConfigBlock | null;
  /** The agent editor with `kortix_v2_ux` on: its row grid, no card, and a gear instead of the three dots. */
  simple?: boolean;
}) {
  const t = useTranslations('agentConnections');
  const tNav = useTranslations('agentSettings.nav');
  const agentAccess = useAgentAccess(projectId);
  const accessInYaml = useFeatureFlag(projectId, 'path_access').enabled;
  const editable = canEdit ?? agentAccess.canEdit;
  const queryClient = useQueryClient();
  const data = useAgentConnections(projectId, agentName, onSaved);
  // A7.7: a connector whose default account is another member's private one (`has_hidden_default`, AD53).
  // The same cached read the rows come from; it names no account.
  const hiddenDefaults = useHiddenDefaultConnectors(projectId, agentName);
  const logoOf = useConnectorLogos(projectId);
  const [adding, setAdding] = useState(false);
  const [customizing, setCustomizing] = useState<Customizing | null>(null);
  const connect = useConnectFlow(projectId, agentName, agentLabel, data);

  const fail = useWriteFailed();
  const pick = (row: ConnectionRow, level: LevelPick, giving: boolean) =>
    (giving ? data.give : data.setLevel).mutateAsync({ row, pick: level }).then(
      () => successToast(giving ? t('given', { account: row.label, agent: agentLabel }) : t('levelSaved', { account: row.label })),
      fail,
    );
  const openCustomize = (row: ConnectionRow, giving: boolean) =>
    setCustomizing({ row, agentLabel, assign: (set) => (giving ? data.give : data.setLevel).mutateAsync({ row, pick: { set } }).then(() => successToast(t('levelSaved', { account: row.label })), fail) });

  const addButton = editable ? (
    <Button variant="secondary" onClick={() => setAdding(true)} data-testid="add-connection">
      <PlusIcon className="size-4 shrink-0" />
      {t('addConnection')}
    </Button>
  ) : null;

  return (
    <section className={simple ? 'space-y-6' : 'space-y-4'} data-testid="agent-connections">
      {simple ? (
        <SettingsSectionHeader title={tNav('rows.connections')} action={addButton} className="pb-1" />
      ) : (
        <header className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">{t('title')}</h2>
            <p className="text-muted-foreground text-sm text-pretty">
              {t('description', { agent: agentLabel })}
            </p>
          </div>
          {addButton}
        </header>
      )}

      {data.isLoading ? (
        <ConnectionsSkeleton />
      ) : data.error ? (
        <ErrorState title={t('loadFailed')} />
      ) : (
        <ul className={simple ? SETTINGS_ROW_GROUP_CLASS : 'divide-y rounded-xl border'}>
          {data.given.map((row) => (
            <GivenRow
              simple={simple}
              key={row.key}
              projectId={projectId}
              row={row}
              leading={<RowLogo source={logoOf(row.slug)} simple={simple} />}
              title={row.connectorName}
              secondary={secondaryOf(row, t('runsAs', { agent: agentLabel }), row.connectorName)}
              kortixHref={kortixHref}
              canEdit={editable}
              saving={data.savingOf(row)}
              onPick={(level) => void pick(row, level, false)}
              onCustomize={() => openCustomize(row, false)}
              onDefault={() => data.makeDefault.mutateAsync(row).catch(fail)}
              onRemove={() => data.remove.mutateAsync(row).then(() => successToast(t('removed', { account: row.label })), fail)}
            />
          ))}
          {hiddenDefaults.map((cell) => (
            <li key={`hidden-${cell.slug}`} className="flex items-center gap-3 px-4 py-3" data-testid={`runs-as-hidden-${cell.slug}`}>
              <RowName simple={simple} leading={<RowLogo source={logoOf(cell.slug)} simple={simple} />} title={cell.name} secondary={t('runsAsHidden')} />
            </li>
          ))}
          {data.given.every((row) => row.builtIn) && hiddenDefaults.length === 0 ? (
            <li className="p-6">
              <EmptyState title={t('emptyTitle', { agent: agentLabel })} description={t('emptyDescription')} />
            </li>
          ) : null}
        </ul>
      )}

      {/* Path access on: the list above is what the block declares, and it edits it. */}
      {block && !accessInYaml ? <DeclaredAccess agentName={agentName} block={block} rows={[...data.given, ...data.available]} logoOf={logoOf} simple={simple} /> : null}

      {adding ? (
        <AddConnectionDialog
          projectId={projectId}
          agentLabel={agentLabel}
          available={data.available}
          savingOf={data.savingOf}
          logoOf={logoOf}
          onGive={(row, level) => void pick(row, level, true)}
          onCustomize={(row) => openCustomize(row, true)}
          onConnect={(connector) => {
            setAdding(false);
            connect.open(connector);
          }}
          onBrowse={() => {
            setAdding(false);
            connect.browse();
          }}
          onOpenChange={setAdding}
        />
      ) : null}

      <CustomizeToolsDialog
        projectId={projectId}
        target={customizing}
        canWrite={editable}
        onOpenChange={(open) => (open ? undefined : setCustomizing(null))}
      />
      {connect.dialogs}
    </section>
  );
}

/**
 * The line under the title: the account's name and who it signs in as, each
 * only when it says something the title does not (an account named after its
 * connector is not named twice); a built-in connector runs as the agent.
 */
function secondaryOf(row: ConnectionRow, runsAs: string, title: string): string {
  if (row.builtIn) return runsAs;
  return [row.label !== title ? row.label : null, row.identity && row.identity !== row.label ? row.identity : null].filter(Boolean).join(' · ');
}

/**
 * What the agent's YAML block declares, read-only: each account it runs as
 * (with path access on) and each own set written inline. Only the block
 * writes them; nothing here edits or drops them.
 */
function DeclaredAccess({
  agentName,
  block,
  rows,
  logoOf,
  simple,
}: {
  agentName: string;
  simple: boolean;
  block: AgentConfigBlock;
  /** The view's rows, for each connector's name. */
  rows: readonly ConnectionRow[];
  logoOf: ReturnType<typeof useConnectorLogos>;
}) {
  const t = useTranslations('agentConnections');
  const tSets = useTranslations('connectorPolicySets');
  const tAccess = useTranslations('agentAccess');
  // Path access off: the block's accounts have no effect, so only its inline sets are listed.
  const declared = useMemo(() => declaredAccessRows(block, { accounts: false }), [block]);
  if (declared.length === 0) return null;
  const nameOf = (slug: string) => rows.find((row) => row.slug === slug)?.connectorName ?? slug;
  const rulesOf = (rules: DeclaredRules) =>
    rules.kind === 'own' ? (simple && rules.count === 0 ? tAccess('ownRules') : t('declaredOwnRules', { count: rules.count })) : rules.kind === 'set' ? humanizeToolName(rules.name) : tSets('baseRules');
  return (
    <section className="space-y-2" data-testid="agent-declared-access">
      <h3 className="text-sm font-medium">{t('declaredTitle', { file: agentBlockFile(agentName, false) })}</h3>
      <ul className={simple ? SETTINGS_ROW_GROUP_CLASS : 'divide-y rounded-xl border'}>
        {declared.map((row) => (
          <li key={row.key} className="flex items-center gap-3 px-4 py-3" data-testid={`declared-${row.key}`}>
            <RowName
              simple={simple}
              leading={<RowLogo source={logoOf(row.slug)} simple={simple} />}
              title={nameOf(row.slug)}
              mark={row.isDefault ? t('default') : null}
              secondary={row.account}
            />
            <span className="text-muted-foreground hidden w-48 shrink-0 text-xs sm:block">
              {row.account ? t(row.private ? 'reachPrivate' : 'reachShared') : null}
            </span>
            <span className="text-muted-foreground w-48 shrink-0 text-right text-xs">{rulesOf(row.rules)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Who may use the account: the same column as a connector's Accounts tab. */
function ReachLabel({ row }: { row: ConnectionRow }) {
  const t = useTranslations('agentConnections');
  const viewerId = useUiViewer()?.id ?? null;
  if (row.builtIn) return <span className="text-muted-foreground text-xs">{t('builtIn')}</span>;
  if (row.connection) {
    const named = withAgentDisplayNames(row.connection);
    const labels = (named.shared_with ?? []).map((share) => share.label);
    return <AccountAudience visibility={connectorAccountVisibility(named, viewerId)} labels={labels} />;
  }
  const Icon = row.reach === 'private' ? LockSimpleIcon : UsersThreeIcon;
  return (
    <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
      <Icon className="size-3.5 shrink-0" />
      {t(row.reach === 'private' ? 'reachPrivate' : 'reachShared')}
    </span>
  );
}

/** The level a pick reads as in the menu; null: the workspace's rules. */
function shownLevel(pick: LevelPick): AccessLevel | null {
  if (pick === 'base') return null;
  return typeof pick === 'string' ? pick : 'custom';
}

/** The connector's logo alone, as tall as the row's two lines (`simple`): no tile, no border around a mark. */
function RowLogo({ source, simple }: { source: ConnectorLogoSource; simple: boolean }) {
  return <ConnectorLogo source={source} size={simple ? 'lg' : 'md'} bare={simple && resolveConnectorLogo(source).kind !== 'image'} />;
}

/** A row's mark, its name and its second line. `simple`: the agent editor's own label grid (`SettingLabel`). */
function RowName({
  simple,
  leading,
  title,
  mark,
  secondary,
}: {
  simple: boolean;
  leading: React.ReactNode;
  title: string;
  /** A quiet word after the name. */
  mark?: string | null;
  secondary?: string | null;
}) {
  const name = (
    <span className="flex items-center gap-2">
      <span className="truncate text-sm font-medium">{title}</span>
      {mark ? <span className="text-muted-foreground shrink-0 text-xs font-normal">{mark}</span> : null}
    </span>
  );
  if (simple) return <SettingLabel icon={leading} label={name} help={secondary ? <span className="block truncate">{secondary}</span> : null} />;
  return (
    <>
      <span className="shrink-0">{leading}</span>
      <span className="min-w-0 flex-1">
        {name}
        {secondary ? <span className="text-muted-foreground block truncate text-xs">{secondary}</span> : null}
      </span>
    </>
  );
}

/** Exported for its test. */
export function GivenRow({
  simple = false,
  projectId,
  row,
  leading,
  title,
  secondary,
  showReach = true,
  kortixHref,
  canEdit,
  saving,
  onPick,
  onCustomize,
  onDefault,
  onRemove,
}: {
  simple?: boolean;
  projectId: string;
  row: ConnectionRow;
  leading: React.ReactNode;
  /** The connector on an agent's page, the agent on a connector's. */
  title: string;
  /** Empty: one line. */
  secondary: string;
  /** Who may use the account, in its own column. Off under an account's group, whose people row says it. */
  showReach?: boolean;
  /** The row's agent's Kortix view: its switch, role and rules. */
  kortixHref: string;
  canEdit: boolean;
  /** A save of this agent's connector is running. */
  saving: RowSaving | null;
  onPick: (level: Preset) => void;
  onCustomize: () => void;
  onDefault: () => void;
  onRemove: () => void;
}) {
  const t = useTranslations('agentConnections');
  const tAccess = useTranslations('agentAccess');
  const tSets = useTranslations('connectorPolicySets');
  const isKortix = row.slug === KORTIX_CONNECTOR_SLUG;
  const toolbox = row.builtIn && !isKortix;
  // The one action a row has when nothing else may change it: the gear is that link.
  const onlyLink = isKortix || !canEdit;
  const moreLabel = t('moreFor', { account: row.label });
  return (
    <li className="flex items-center gap-3 px-4 py-3" data-testid={`connection-${row.key}`}>
      <RowName simple={simple} leading={leading} title={title} mark={row.siblings > 0 && row.isDefault ? t('default') : null} secondary={secondary} />
      <span className="hidden w-48 shrink-0 sm:block">{showReach ? <ReachLabel row={row} /> : null}</span>
      <span className="flex w-40 shrink-0 justify-end">
        {toolbox ? (
          <span className="text-muted-foreground text-xs">{t('alwaysOn')}</span>
        ) : isKortix ? (
          // Kortix has one editor, its own page: the role, and Allow, Ask or Block by topic.
          <Button variant="ghost" asChild className="text-muted-foreground hover:text-foreground">
            <Link href={kortixHref}>
              {row.policySet === agentRuleSetName(row.agent) || isAgentOwnStoredSet(row.policySet, row.agent) ? tAccess('ownRules') : tSets('baseRules')}
              <CaretRightIcon className="size-3.5 shrink-0" />
            </Link>
          </Button>
        ) : (
          <AccessLevelMenu
            // The pick shows at once; the server's answer replaces it.
            value={saving?.level ? shownLevel(saving.level) : row.level}
            ruleSet={saving?.level ? null : row.policySet}
            label={row.label}
            disabled={!canEdit || saving !== null}
            saving={!!saving?.here}
            onPick={onPick}
            onCustomize={onCustomize}
          />
        )}
      </span>
      <span className={cn('w-8 shrink-0', simple && 'flex justify-end')}>
        {toolbox ? null : simple && onlyLink ? (
          <Button asChild variant="ghost" size="icon">
            <Link
              href={isKortix ? kortixHref : connectorHref(projectId, row.slug)}
              aria-label={isKortix ? t('kortixSettings') : t('openConnector', { connector: row.connectorName })}
            >
              <GearSixIcon />
            </Link>
          </Button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={moreLabel}>
                {simple ? <GearSixIcon /> : <DotsThreeIcon className="size-4" />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {canEdit && !isKortix ? <DropdownMenuItem disabled={saving !== null} onSelect={onCustomize}>{t('customize')}</DropdownMenuItem> : null}
              {canEdit && row.siblings > 0 && !row.isDefault ? <DropdownMenuItem disabled={saving !== null} onSelect={onDefault}>{t('makeDefault')}</DropdownMenuItem> : null}
              {isKortix ? (
                <DropdownMenuItem asChild>
                  <Link href={kortixHref}>{t('kortixSettings')}</Link>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem asChild>
                  <Link href={connectorHref(projectId, row.slug)}>{t('openConnector', { connector: row.connectorName })}</Link>
                </DropdownMenuItem>
              )}
              {canEdit && !row.builtIn ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" disabled={saving !== null} onSelect={onRemove}>
                    {t('removeAccess')}
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
    </li>
  );
}

function AddConnectionDialog({
  projectId,
  agentLabel,
  available,
  savingOf,
  logoOf,
  onGive,
  onCustomize,
  onConnect,
  onBrowse,
  onOpenChange,
}: {
  projectId: string;
  agentLabel: string;
  available: ConnectionRow[];
  savingOf: (row: ConnectionRow) => RowSaving | null;
  logoOf: ReturnType<typeof useConnectorLogos>;
  onGive: (row: ConnectionRow, level: Preset) => void;
  onCustomize: (row: ConnectionRow) => void;
  onConnect: (connector: AdminConnector) => void;
  onBrowse: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('agentConnections');
  const [query, setQuery] = useState('');
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const q = query.trim().toLowerCase();
  const matches = (...texts: Array<string | null | undefined>) => !q || texts.some((text) => text?.toLowerCase().includes(q));
  const accounts = available.filter((row) => matches(row.connectorName, row.label, row.identity));
  const apps = (connectors.data?.connectors ?? []).filter(
    (c) => c.slug !== KORTIX_CONNECTOR_SLUG && c.provider !== 'channel' && c.slug !== 'kortix_toolbox' && matches(c.name, c.slug),
  );

  return (
    <Modal open onOpenChange={onOpenChange}>
      <ModalContent className="lg:max-w-3xl">
        <ModalHeader>
          <ModalTitle>{t('addTitle', { agent: agentLabel })}</ModalTitle>
          <ModalDescription>{t('addDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[70vh] space-y-6 overflow-y-auto">
          <div className="relative">
            <MagnifyingGlassIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
            <Input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('searchPlaceholder')} className="pl-9" aria-label={t('searchPlaceholder')} />
          </div>

          {accounts.length > 0 ? (
            <ul className="divide-y rounded-xl border" data-testid="available-accounts">
              {accounts.map((row) => (
                <li key={row.key} className="flex items-center gap-3 px-4 py-3">
                  <ConnectorLogo source={logoOf(row.slug)} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{row.connectorName}</span>
                    <span className="text-muted-foreground block truncate text-xs">{secondaryOf(row, '', row.connectorName)}</span>
                  </span>
                  <span className="hidden w-48 shrink-0 sm:block">
                    <ReachLabel row={row} />
                  </span>
                  <GiveAccessButton label={row.label} disabled={savingOf(row) !== null} saving={!!savingOf(row)?.here} onPick={(level) => onGive(row, level)} onCustomize={() => onCustomize(row)} />
                </li>
              ))}
            </ul>
          ) : q ? null : (
            <p className="text-muted-foreground text-sm">{t('noSpareAccounts', { agent: agentLabel })}</p>
          )}

          <div className="space-y-3">
            <div className="flex items-baseline gap-2">
              <h3 className="text-sm font-medium">{t('connectNew')}</h3>
              <span className="text-muted-foreground text-xs">{t('connectNewHint')}</span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" data-testid="connect-apps">
              {apps.map((connector) => (
                <button
                  key={connector.slug}
                  type="button"
                  onClick={() => onConnect(connector)}
                  className="hover:bg-muted/50 flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors"
                >
                  <ConnectorLogo source={logoOf(connector.slug)} size="sm" />
                  <span className="truncate text-sm">{connector.name ?? connector.slug}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={onBrowse}
                className="hover:bg-muted/50 text-muted-foreground flex items-center gap-3 rounded-xl border border-dashed px-3 py-2.5 text-left text-sm transition-colors"
                data-testid="browse-apps"
              >
                <PlusIcon className="size-4 shrink-0" />
                {t('browseApps')}
              </button>
            </div>
          </div>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}

/**
 * Connect a new account for the agent. In place (no sign-in page, or a
 * credential typed here), the new account is given at the level picked.
 * After a sign-in on the provider's page, the page returns with
 * `?grant=<slug>&level=<level>` and gives it then.
 */
function useConnectFlow(projectId: string, agentName: string, agentLabel: string, data: ReturnType<typeof useAgentConnections>) {
  const t = useTranslations('agentConnections');
  const fail = useWriteFailed();
  const queryClient = useQueryClient();
  const accountId = useProjectAccountId(projectId);
  const canManage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const identities = useProjectAgentIdentities(projectId);
  const agentId = identities.data?.find((a) => a.agent_name === agentName)?.service_account_id ?? null;
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const [connecting, setConnecting] = useState<AdminConnector | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [credential, setCredential] = useState<{ connector: AdminConnector; connectionId: string; owner: 'project' | 'me'; level: Preset } | null>(null);
  // An account being added: give it once the refetched list has it.
  const [waiting, setWaiting] = useState<{ slug: string; level: Preset; before: Set<string> } | null>(null);

  const search = useUiSearchParams();
  const router = useUiRouter();
  const pathname = useUiPathname();
  const grantSlug = search?.get('grant') ?? null;
  const handled = useRef<string | null>(null);
  // The level the person picks in Connect, kept for the way back (`takePendingAgentGrant`).
  const connectingSlug = useRef<string | null>(null);
  connectingSlug.current = connecting?.slug ?? null;
  const rememberLevel = useCallback(
    (level: Preset) => {
      if (connectingSlug.current) rememberPendingAgentGrant({ projectId, agentName, slug: connectingSlug.current, level });
    },
    [projectId, agentName],
  );

  const spareOf = (slug: string) => data.available.filter((row) => row.slug === slug);

  useEffect(() => {
    if (!waiting) return;
    const added = spareOf(waiting.slug).filter((row) => row.connectionId && !waiting.before.has(row.connectionId));
    if (added.length === 0) return;
    setWaiting(null);
    for (const row of added) {
      data.give.mutateAsync({ row, pick: waiting.level }).then(
        () => successToast(t('given', { account: row.label, agent: agentLabel })),
        fail,
      );
    }
    // Once per added account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, data.available]);

  // Back from a sign-in, or from Browse all apps: give the connector's spare account, or connect one.
  useEffect(() => {
    if (!grantSlug || data.isLoading || !connectors.isSuccess || handled.current === grantSlug) return;
    const connector = connectors.data.connectors.find((c) => c.slug === grantSlug);
    if (!connector) return;
    handled.current = grantSlug;
    const spare = spareOf(grantSlug);
    const holds = data.given.some((row) => row.slug === grantSlug);
    // Only a flow this browser started gives anything, at the level picked then.
    const pending = takePendingAgentGrant(projectId, agentName, grantSlug);
    if (pending && spare.length === 1 && !holds) {
      data.give.mutateAsync({ row: spare[0]!, pick: pending.level }).then(
        () => successToast(t('given', { account: spare[0]!.label, agent: agentLabel })),
        fail,
      );
    } else if (spare.length === 0 && !holds) {
      setConnecting(connector);
    }
    const params = new URLSearchParams(search?.toString() ?? '');
    params.delete('grant');
    const rest = params.toString();
    router.replace(rest ? `${pathname}?${rest}` : pathname);
    // Once per return.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grantSlug, data.isLoading, connectors.isSuccess, data.available]);

  const startWaiting = (slug: string, level: Preset) => {
    setWaiting({ slug, level, before: new Set(spareOf(slug).map((row) => row.connectionId ?? '')) });
    void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
  };

  const hrefFor = (slug: string) => agentGrantHref(projectId, agentName, slug);
  const dialogs = (
    <>
      <ConnectAccountDialog
        projectId={projectId}
        connector={connecting}
        agentLabel={agentLabel}
        agentServiceAccountId={agentId}
        canShareWithEveryone={canManage}
        returnUrl={() => `${window.location.origin}${hrefFor(connecting?.slug ?? '')}`}
        onLevel={rememberLevel}
        onAdded={(level) => connecting && startWaiting(connecting.slug, level)}
        onCredential={(target, level) => connecting && setCredential({ connector: connecting, ...target, level })}
        onOpenChange={(open) => (open ? undefined : setConnecting(null))}
      />
      <SetCredentialModal
        projectId={projectId}
        connector={credential?.connector ?? null}
        connectionId={credential?.connectionId ?? null}
        owner={credential?.owner ?? 'me'}
        open={credential !== null}
        onOpenChange={(open) => (open ? undefined : setCredential(null))}
        onSaved={() => {
          if (credential) startWaiting(credential.connector.slug, credential.level);
          setCredential(null);
        }}
      />
      {browsing ? (
        <AddConnectorDialog
          projectId={projectId}
          open
          onOpenChange={setBrowsing}
          forAgent={{
            agent: agentLabel,
            agentName,
            href: hrefFor,
            // An app the workspace has: connect an account for the agent here.
            turnOn: (slug) => {
              setBrowsing(false);
              const connector = connectors.data?.connectors.find((c) => c.slug === slug);
              if (connector) setConnecting(connector);
            },
            isOn: (slug) => data.given.some((row) => row.slug === slug),
          }}
        />
      ) : null}
    </>
  );
  return {
    open: setConnecting,
    browse: () => {
      // Add connector comes back with `?grant=<the new one>`: give it at Read access.
      rememberPendingAgentGrant({ projectId, agentName, slug: null, level: 'read' });
      setBrowsing(true);
    },
    dialogs,
  };
}

/**
 * Connector › Access: who may use each account, in one list per account.
 *
 *   [logo] Work account  Default                            + Give access
 *   ┌──────────────────────────────────────────────────────────────────┐
 *   │ [ ] Who may use this account   Everyone in Acme    Change        │
 *   │ [■] Inbox triage                                   Read access ▾ ⋯│
 *   └──────────────────────────────────────────────────────────────────┘
 *
 * The people row is the account's audience (`shared_with`), changed in the
 * same share dialog the Accounts tab used to open. Each agent row is the
 * `GivenRow` an agent's own Connectors view shows. A built-in connector has no
 * account: it lists its agent rows only.
 */
export function ConnectorAgents({ projectId, slug, canEdit: canEditAccess }: { projectId: string; slug: string; canEdit: boolean }) {
  const t = useTranslations('agentConnections');
  // Path access on: each agent's access is its YAML block, and these controls write it there (A7.4).
  const canEdit = canEditAccess;
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSharing = useTranslations('accessSharing');
  const data = useConnectorAgents(projectId, slug);
  const logoOf = useConnectorLogos(projectId);
  const [giving, setGiving] = useState<ConnectorAccount | null>(null);
  const [sharing, setSharing] = useState<ConnectorAccount | null>(null);
  const [customizing, setCustomizing] = useState<Customizing | null>(null);
  const share = useShareTarget(projectId);
  const connectorName = data.connector?.name ?? slug;
  const builtIn = data.connector?.built_in ?? false;
  const fail = useWriteFailed();
  const pick = (row: ConnectionRow, level: LevelPick, give: boolean) =>
    (give ? data.give : data.setLevel).mutateAsync({ row, pick: level }).then(
      () => successToast(give ? t('given', { account: row.label, agent: agentDisplayName(row.agent) }) : t('levelSaved', { account: row.label })),
      fail,
    );
  const openCustomize = (row: ConnectionRow, give: boolean) =>
    setCustomizing({ row, agentLabel: agentDisplayName(row.agent), assign: (set) => (give ? data.give : data.setLevel).mutateAsync({ row, pick: { set } }).then(() => successToast(t('levelSaved', { account: row.label })), fail) });
  const kortixHrefOf = (agent: string) => agentLocationHref(agentHref(projectId, agent), 'access', 'actions');

  const agentRow = (row: ConnectionRow, grouped: boolean) => (
    <GivenRow
      key={row.key}
      projectId={projectId}
      row={row}
      leading={grouped ? <LeadSlot><AgentMark slug={row.agent} /></LeadSlot> : <AgentMark slug={row.agent} />}
      title={agentDisplayName(row.agent)}
      // Grouped under its account: the account is the group's header, not repeated on the row.
      secondary={grouped ? '' : secondaryOf(row, t('runsAs', { agent: agentDisplayName(row.agent) }), '')}
      showReach={!grouped}
      kortixHref={kortixHrefOf(row.agent)}
      canEdit={canEdit}
      saving={data.savingOf(row)}
      onPick={(level) => void pick(row, level, false)}
      onCustomize={() => openCustomize(row, false)}
      onDefault={() => data.makeDefault.mutateAsync(row).catch(fail)}
      onRemove={() => data.remove.mutateAsync(row).then(() => successToast(t('removed', { account: row.label })), fail)}
    />
  );

  return (
    <section className="space-y-4" data-testid="connector-agents">
      <header className="space-y-1">
        <Label>{tI18nComplete.raw('textec5ba0abb717')}</Label>
        <p className="text-muted-foreground text-sm text-pretty">
          {builtIn ? t('connectorAgentsBuiltIn', { connector: connectorName }) : t('connectorAccessDescription', { connector: connectorName })}
        </p>
      </header>
      {data.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-5 w-48 rounded-lg" />
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-14 rounded-xl" />
          ))}
        </div>
      ) : data.error ? (
        <ErrorState title={t('loadFailed')} />
      ) : builtIn ? (
        data.given.length === 0 ? (
          <EmptyState title={t('noAgentsTitle', { connector: connectorName })} description={t('noAgentsDescription')} />
        ) : (
          <ul className="divide-y rounded-xl border">{data.given.map((row) => agentRow(row, false))}</ul>
        )
      ) : data.accounts.length === 0 ? (
        <EmptyState size="sm" title={tSharing('noAccountsTitle')} description={tSharing('noAccountsDescription', { connector: connectorName })} />
      ) : (
        <div className="space-y-6">
          {data.accounts.map((account) => {
            const rows = data.given.filter((row) => row.connectionId === account.connectionId);
            return (
              <div key={account.connectionId} className="space-y-2" data-testid={`access-account-${account.connectionId}`}>
                <div className="flex min-h-8 items-center gap-3 pl-4">
                  <LeadSlot>
                    <ConnectorLogo source={logoOf(slug)} size="xs" />
                  </LeadSlot>
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    <span className="truncate text-sm font-medium">{account.label}</span>
                    {account.isDefault ? (
                      <Badge variant="secondary">
                        {tI18nComplete.raw('text21b111cbfe6e')}
                      </Badge>
                    ) : null}
                    {account.connection?.connected_as && account.connection.connected_as !== account.label ? (
                      <span className="text-muted-foreground truncate text-xs">{account.connection.connected_as}</span>
                    ) : null}
                  </span>
                  {canEdit ? (
                    <Button variant="secondary" onClick={() => setGiving(account)} data-testid="give-agent-access">
                      <PlusIcon className="size-4 shrink-0" />
                      {t('giveAccess')}
                    </Button>
                  ) : null}
                </div>
                <ul className="divide-y rounded-xl border">
                  <PeopleRow account={account} canChange={share.canChange(account)} onChange={() => setSharing(account)} />
                  {rows.map((row) => agentRow(row, true))}
                  {rows.length === 0 ? (
                    <li className="text-muted-foreground flex min-h-14 items-center px-4 text-xs">{t('accountNoAgents')}</li>
                  ) : null}
                </ul>
              </div>
            );
          })}
        </div>
      )}

      {giving ? (
        <Modal open onOpenChange={(open) => (open ? undefined : setGiving(null))}>
          <ModalContent className="lg:max-w-2xl">
            <ModalHeader>
              <ModalTitle>{t('giveAgentTitle', { connector: giving.label })}</ModalTitle>
              <ModalDescription>{t('noAgentsDescription')}</ModalDescription>
            </ModalHeader>
            <ModalBody className="max-h-[65vh] overflow-y-auto">
              <GiveList
                rows={data.available.filter((row) => row.connectionId === giving.connectionId)}
                empty={t('giveAgentNoneAccount', { account: giving.label })}
                savingOf={data.savingOf}
                onGive={(row, level) => void pick(row, level, true)}
                onCustomize={(row) => openCustomize(row, true)}
              />
            </ModalBody>
          </ModalContent>
        </Modal>
      ) : null}

      {sharing ? share.dialog(sharing, () => setSharing(null)) : null}

      <CustomizeToolsDialog
        projectId={projectId}
        target={customizing}
        canWrite={canEdit}
        onOpenChange={(open) => (open ? undefined : setCustomizing(null))}
      />
    </section>
  );
}

/** The leading slot of a grouped row: one width, so every name starts on one x. */
function LeadSlot({ children }: { children: React.ReactNode }) {
  return <span className="flex w-6 shrink-0 justify-center">{children}</span>;
}

/** Who among people may use the account: the same words as the Accounts list used, and its Change. */
function PeopleRow({ account, canChange, onChange }: { account: ConnectorAccount; canChange: boolean; onChange: () => void }) {
  const t = useTranslations('agentConnections');
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const viewerId = useUiViewer()?.id ?? null;
  const named = account.connection ? withAgentDisplayNames(account.connection) : null;
  return (
    <li className="flex items-center gap-3 px-4 py-3" data-testid={`access-people-${account.connectionId}`}>
      <LeadSlot>
        <UsersThreeIcon className="text-muted-foreground size-4" aria-hidden />
      </LeadSlot>
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{t('whoMayUse')}</span>
      <span className="hidden w-48 shrink-0 sm:block">
        {named ? (
          <AccountAudience visibility={connectorAccountVisibility(named, viewerId)} labels={(named.shared_with ?? []).map((share) => share.label)} />
        ) : null}
      </span>
      <span className="flex w-40 shrink-0 justify-end">
        {canChange ? (
          <Button variant="ghost" className="text-muted-foreground hover:text-foreground" onClick={onChange} data-testid="change-who-may-use">
            {tI18nComplete.raw('textc0bf75bd78bf')}
          </Button>
        ) : null}
      </span>
      <span className="w-8 shrink-0" />
    </li>
  );
}

/**
 * The share dialog for one account: who among people, groups and agents may
 * use it. Changing it needs the right to manage the workspace's connections,
 * as on the Accounts list; your own private account becomes a shared one.
 */
function useShareTarget(projectId: string) {
  const queryClient = useQueryClient();
  const accountId = useProjectAccountId(projectId);
  const viewer = useUiViewer();
  const tSharing = useTranslations('accessSharing');
  const canManage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const project = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const projectName = project.data?.project?.name ?? '';
  const canChange = (account: ConnectorAccount) => Boolean(accountId && canManage && account.connection);
  const dialog = (account: ConnectorAccount, close: () => void) => {
    const connection = account.connection;
    if (!accountId || !connection) return null;
    return (
      <AccessDialog
        key={connection.connection_id}
        open
        onOpenChange={(open) => (open ? undefined : close())}
        accountId={accountId}
        scope={{ kind: 'project', projectId, projectName }}
        mode={{
          kind: 'share',
          object: {
            type: 'connection',
            id: connection.connection_id,
            label: connection.label,
            ...(connection.owner_type === 'member' && viewer?.id
              ? { privateOwner: { userId: viewer.id, label: viewer.email ?? tSharing('onlyYou') } }
              : {}),
          },
          current: connection.shared_with ?? [],
        }}
        onDone={() => {
          void queryClient.invalidateQueries({ queryKey: ['connections', projectId] });
          void queryClient.invalidateQueries({ queryKey: ['connector-access', projectId] });
        }}
      />
    );
  };
  return { canChange, dialog };
}

/** Agents an account may still be given, each with Give access. */
function GiveList({
  rows,
  empty,
  savingOf,
  onGive,
  onCustomize,
}: {
  rows: ConnectionRow[];
  empty: string;
  savingOf: (row: ConnectionRow) => RowSaving | null;
  onGive: (row: ConnectionRow, level: Preset) => void;
  onCustomize: (row: ConnectionRow) => void;
}) {
  if (rows.length === 0) return <p className="text-muted-foreground text-sm">{empty}</p>;
  return (
    <ul className="divide-y rounded-xl border" data-testid="agents-to-give">
      {rows.map((row) => (
        <li key={row.key} className="flex items-center gap-3 px-4 py-3">
          <LeadSlot>
            <AgentMark slug={row.agent} />
          </LeadSlot>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{agentDisplayName(row.agent)}</span>
          <GiveAccessButton label={`${agentDisplayName(row.agent)} · ${row.label}`} disabled={savingOf(row) !== null} saving={!!savingOf(row)?.here} onPick={(level) => onGive(row, level)} onCustomize={() => onCustomize(row)} />
        </li>
      ))}
    </ul>
  );
}
