'use client';

import { useTranslations as useI18nTranslations } from '../../../i18n';
import { useTranslations } from '../../../i18n';

import {
  AsteriskIcon as Asterisk,
  BookOpenIcon,
  EyeIcon,
  EyeSlashIcon,
  InfoIcon,
  KeyIcon as KeyRound,
  LockSimpleIcon as Lock,
  DotsThreeIcon as MoreHorizontal,
  PlusIcon as Plus,
} from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { UiLink as Link, useUiViewerId } from '../../../providers/ui-provider';
import { createContext, type FormEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { Checkbox } from '../../../primitives/checkbox';
import { Switch } from '../../../primitives/switch';
import { plainGrantSwitch } from '../../shared/access-list';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { Field, FieldDescription, FieldLabel } from '../../../primitives/field';
import Hint from '../../../primitives/hint';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../../primitives/hover-card';
import { Alert, AlertDescription, AlertTitle } from '../../../primitives/alert';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../../primitives/alert';
import { Input } from '../../../primitives/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupSearch,
  InputGroupSearchClear,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from '../../../primitives/input-group';
import Loading from '../../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../primitives/select';
import { Skeleton, SkeletonText } from '../../../primitives/skeleton';
import { SettingsListSkeleton, SkeletonButton, SkeletonSwitch } from '../../shared/settings-list-skeleton';
import {
  SplitSheet,
  SplitSheetBody,
  SplitSheetContent,
  SplitSheetDescription,
  SplitSheetFooter,
  SplitSheetHeader,
  SplitSheetMain,
  SplitSheetTitle,
} from '../../../primitives/split-sheet';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../primitives/table';
import { Textarea } from '../../../primitives/textarea';
import { errorToast, infoToast, successToast, warningToast } from '../../../primitives/toast';
import { EmptyState } from '../../../primitives/empty-state';
import { ErrorState } from '../../../primitives/error-state';
import { CapabilityPageShell } from '../../shared/capability-page-shell';
import {
  CountSkeleton,
  KeylineListSkeleton,
  useLoadReveal,
} from '../../shared/capability-skeleton';
import { VaultPointer } from '../vault-items';
import {
  type AgentGrant,
  GrantModeTabs,
  withCatalog,
  grantOrphans,
  type ResourceScope,
} from '../../shared/agent-resource-scope';
import { AudienceFields } from '../../../access/access/audience-fields';
import { NewEntityMenu } from '../../shared/new-entity-menu';
import {
  newConfigPrompt,
  useConfigureThread,
} from '../../use-configure-thread';
import { useSettingsNav } from '../../../internal/layout/settings-nav-context';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { useProjectCan } from '../../../internal/lib/use-project-can';
import { cn } from '../../../internal/lib/utils';
import { useSettingsPageColumn } from '../../../primitives/settings-section-header';
import { SETTINGS_ROW_GROUP_CLASS, SettingsEmpty } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import {
  type ConnectionShare,
  type SecretSharePrincipal,
  type ProjectSecret,
  type ProjectSecretsResponse,
  type SecretConsumer,
  type SecretDeliveryStatus,
  type SecretDeliveryStrategy,
  type SecretEgressPolicy,
  type SecretInjectionSlot,
  deletePersonalProjectSecret,
  deleteProjectSecret,
  getProjectDetail,
  grantSecretToAgent,
  listConnectors,
  listProjectSecrets,
  setConnectorSecretBinding,
  setProjectSecretStrategy,
  upsertProjectSecret,
} from '@kortix/sdk';
import {
  contract,
  qk,
  refreshProjectProviderState,
  useProjectAccountId,
  useProjectConfig,
} from '@kortix/sdk/react';
import {
  WarningIcon as DangerTriangleSolid,
  PencilSimpleIcon,
  MagnifyingGlassIcon as Search,
  TrashIcon,
} from '@phosphor-icons/react';
import {
  type SecretDeliveryBlockedReason,
  type SecretExposure,
  agentGrantActionLabel,
  agentGrantCandidateHint,
  agentGrantConfirmation,
  agentGrantErrorMessage,
  agentGrantOutcome,
  agentGrantPlan,
  agentGrantSnippet,
  buildEnforcedPolicy,
  canSaveSecretDelivery,
  classifyNewSecret,
  connectorBindingChanges,
  connectorBindingOptions,
  defaultSecretExposure,
  enforcedEchoNotice,
  legacyInjectionDetail,
  missingAgentGrantNotice,
  secretDeliveryBlockedReason,
  secretDeliveryLegend,
  secretDeliveryPresentation,
  secretDeliverySyncWarning,
  secretDeliveryTarget,
  secretExposureOptions,
  secretUsageIsAssigned,
  shouldWarnMissingAgentGrant,
} from './secret-delivery';
import {
  type OptimisticProjectSecretInput,
  type ProjectSecretsCache,
  applyProjectSecretResponse,
  beginOptimisticProjectSecretSave,
  rollbackOptimisticProjectSecretSave,
} from './secret-optimistic-cache';

import { AudienceBadge, AudienceText } from './audience-badge';
import { UndecryptableValue } from './undecryptable-value';
import { audienceVisibility } from './connector-connections';
import {
  type SecretAudienceDraft,
  audienceDraftFrom,
  sameSharedWith,
  sharedWithFrom,
} from './secret-audience';
import { useSlashFocus } from '../../../internal/hooks';

import {
  buildRows,
  normalizeSecretsResponse as normalizeResponse,
  type Requirement,
  type SecretRow,
} from './secret-rows';
export { buildRows, type SecretRow } from './secret-rows';

const SECRET_NAME_REGEX = /^[A-Z_][A-Z0-9_]{0,63}$/;
const IDENTIFIER_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

type SecretSavePlan = {
  finalKey: string;
  finalIdentifier: string;
  strategy: SecretDeliveryStrategy;
  nextConsumer: SecretConsumer | null;
  value: string | undefined;
  hasValueChange: boolean;
  shouldSetStrategy: boolean;
  egressPolicy: SecretEgressPolicy | undefined;
  bindingChanges: { bind: string[]; unbind: string[] };
  /** The new audience; absent when Save leaves it unchanged. */
  sharedWith?: SecretSharePrincipal[];
  optimistic: OptimisticProjectSecretInput;
};

export function SecretsView({
  projectId,
  surface = { kind: 'global' },
  grant,
}: {
  projectId: string;
  /** `global` (default) is the project's secrets; `agent` is the same screen
   *  for one agent, with a grant checkbox on every row. */
  surface?: ResourceScope;
  /** Required in `agent` scope: the agent's `secrets` grant, by identifier. */
  grant?: AgentGrant;
}) {
  const agentGrant = surface.kind === 'agent' ? grant : undefined;
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tAgentScope = useI18nTranslations('agentScope');
  const tHardcodedUi = useTranslations('hardcodedUi');
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tSecrets = useTranslations('secrets');
  const queryClient = useQueryClient();
  const { navigate } = useSettingsNav();
  const queryKey = useMemo(() => qk.project.secrets(projectId), [projectId]);
  const secretsQuery = useQuery({
    queryKey,
    queryFn: () => listProjectSecrets(projectId),
    ...contract('config'),
  });
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });

  const normalized = useMemo(() => normalizeResponse(secretsQuery.data), [secretsQuery.data]);
  // `project.secret.write` is the leaf every mutating secrets route asserts.
  // The response's `can_manage` was the coarse project-manage flag, so a custom
  // role that holds `project.secret.write` without the manager role saw a
  // read-only page, and one denied the leaf saw editable controls that 403.
  const canManage = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE).allowed === true;
  const projectRows = useMemo(() => buildRows(normalized), [normalized]);
  // An agent's grant governs only what reaches its sandbox: environment
  // variables and network-enforced secrets. Model logins, connector and git
  // credentials are used by Kortix services (the model and connector settings
  // decide who may use them), and a disabled secret reaches nothing.
  const allRows = useMemo(
    () => (agentGrant ? projectRows.filter((r) => r.strategy === 'runtime' || r.strategy === 'egress') : projectRows),
    [agentGrant, projectRows],
  );
  const viewerId = useUiViewerId() ?? null;
  const tSharing = useI18nTranslations('accessSharing');

  const missingRequired = allRows.filter((r) => r.requirement === 'required' && !r.configured);

  const [query, setQuery] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogRow, setDialogRow] = useState<SecretRow | null>(null);
  // The editor reports its in-flight save so the sheet cannot close mid-write,
  // the guard the modal used to apply itself.
  const [editorSaving, setEditorSaving] = useState(false);
  const [deleteRow, setDeleteRow] = useState<SecretRow | null>(null);

  const refreshSecretsAndProviders = useCallback(() => {
    queryClient.invalidateQueries({ queryKey });
    refreshProjectProviderState(queryClient, projectId);
  }, [projectId, queryClient, queryKey]);

  const removeShared = useMutation({
    mutationFn: (identifier: string) => deleteProjectSecret(projectId, identifier),
    onSuccess: refreshSecretsAndProviders,
  });
  // The viewer's own override is addressed by its key. Its value is already
  // lost, so deleting it needs no confirmation: sessions then read the shared value.
  const deleteMine = useMutation({
    mutationFn: (key: string) => deletePersonalProjectSecret(projectId, key),
    onSuccess: () => {
      refreshSecretsAndProviders();
      successToast(tSecrets('undecryptable.mineDeleted'));
    },
    onError: (error) =>
      errorToast(error instanceof Error && error.message ? error.message : tSecrets('undecryptable.mineDeleteError')),
  });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allRows;
    return allRows.filter(
      (r) => r.identifier.toLowerCase().includes(q) || r.key.toLowerCase().includes(q),
    );
  }, [allRows, query]);

  // Agent scope: granted identifiers this project no longer declares (deleted,
  // renamed, or never a project secret). Listed after the rows with a Missing
  // mark so the editor can revoke them; a search hides them, since they hold
  // nothing to match but the name.
  const orphans = useMemo(
    () =>
      agentGrant && !query.trim()
        ? grantOrphans(agentGrant.value, projectRows.map((r) => r.identifier))
        : [],
    [agentGrant, projectRows, query],
  );

  // Agent mode: one switch per row, at the row's end, like every Access view.
  // Turning one off under All keeps the rest (`plainGrantSwitch`).
  const grantSwitch = agentGrant?.set
    ? plainGrantSwitch(agentGrant.value, allRows.map((r) => r.identifier), agentGrant.set)
    : undefined;

  const configure = useConfigureThread(projectId);
  const openCreate = () => {
    setDialogRow(null);
    setDialogOpen(true);
  };
  const openEdit = (row: SecretRow) => {
    setDialogRow(row);
    setDialogOpen(true);
  };
  const openProviderManagement = () => navigate('llm-providers');

  /** The list resolved. Neither header control means anything before it does. */
  const showContent = !secretsQuery.isLoading && !secretsQuery.isError;
  const reveal = useLoadReveal(secretsQuery.isLoading);
  // The settings page's one column: the table drops its
  // Value and Access columns into the identifier's second line, and the
  // search and New sit in a count row under the tabs, as on API keys.
  // The agent's settings draw the same card, with the agent's switch on each row.
  const compact = useSettingsPageColumn() !== null || !!agentGrant;
  // The search only renders over a non-empty list; focus it once it does.
  const searchRef = useRef<HTMLInputElement>(null);
  useSlashFocus(searchRef, showContent && allRows.length > 0);

  const searchField =
    /* Hidden until there is a list to search, the same rule Triggers
       uses: a filter over nothing is a control that cannot do anything. */
    showContent && allRows.length > 0 ? (
      <InputGroupSearch>
        <InputGroupSearchIcon>
          <Search />
        </InputGroupSearchIcon>
        <InputGroupSearchInput
          ref={searchRef}
          placeholder={tI18nComplete.raw('textb5814f05b923')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          variant="popover"
        />
        {query ? <InputGroupSearchClear onClick={() => setQuery('')} /> : null}
      </InputGroupSearch>
    ) : undefined;
  const newAction =
    showContent && canManage ? (
      <>
        <NewEntityMenu
          label={tI18nComplete.raw('text18fdd549b2ed')}
          pending={configure.pending}
          onChat={() => configure.compose(newConfigPrompt('secret'))}
          manual={{
            description: tI18nComplete.raw('textefd041115e9e'),
            onSelect: openCreate,
          }}
        />
        {configure.composer}
      </>
    ) : undefined;

  const secretRows = (
    <>
      {filtered.map((row) => (
        <SecretTableRow
          key={row.identifier}
          row={row}
          grantSwitch={grantSwitch}
          canManage={canManage}
          viewerId={viewerId}
          busy={removeShared.isPending && removeShared.variables === row.identifier}
          deletingMine={deleteMine.isPending && deleteMine.variables === row.key}
          onEdit={() => openEdit(row)}
          onDelete={() => setDeleteRow(row)}
          onDeleteMine={() => deleteMine.mutate(row.key)}
        />
      ))}
      {agentGrant
        ? orphans.map((identifier) => (
            <MissingSecretRow key={identifier} identifier={identifier} grantSwitch={grantSwitch} />
          ))
        : null}
    </>
  );

  const tableHead = (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        <TableHead>{tI18nComplete.raw('text9b10587f84a2')}</TableHead>
        {/* The settings page's one column: Value and Access read on the identifier's second line. */}
        {compact ? null : <TableHead>{tI18nComplete.raw('text8e37953d23da')}</TableHead>}
        {compact ? null : <TableHead>{tI18nComplete.raw('textec5ba0abb717')}</TableHead>}
        <TableHead>{tSharing('whoCanUse')}</TableHead>
        <TableHead className="w-[52px]">
          <span className="sr-only">{tI18nComplete.raw('textff8059dc6752')}</span>
        </TableHead>
      </TableRow>
    </TableHeader>
  );

  const editorProps = {
    open: dialogOpen,
    onOpenChange: setDialogOpen,
    projectId,
    row: dialogRow,
    connectors: connectorsQuery.data?.connectors ?? [],
    connectorsLoading: connectorsQuery.isLoading,
    onSaved: refreshSecretsAndProviders,
  };
  const page = (
    <CapabilityPageShell
      title={tI18nComplete.raw('textd8707d411d99')}
      description={
        agentGrant ? tI18nComplete.raw('textbb74cc7dce98') : tI18nComplete.raw('texteca47e3afa10')
      }
      filters={
        agentGrant ? (
          <GrantModeTabs grant={withCatalog(agentGrant, allRows.map((r) => r.identifier))} label={tAgentScope('secretsAccess')} />
        ) : undefined
      }
      search={compact ? undefined : secretsQuery.isLoading ? <SkeletonButton className="w-full" /> : searchField}
      titleAddon={agentGrant ? undefined : <SecretsAccessInfo />}
      action={compact ? undefined : newAction}
    >
      <div className="space-y-4">
        {agentGrant ? null : <VaultPointer projectId={projectId} connectors={connectorsQuery.data?.connectors} />}
        {secretsQuery.isLoading ? (
          compact ? (
            // The loaded frame: the count row (search and New on the right), then the card's rows.
            <div className="space-y-4" aria-busy>
              <SettingsSubsectionHeader
                title={<CountSkeleton className="w-20" />}
                action={
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-[29px] w-56 rounded-lg py-0" />
                    <Skeleton className="h-[29px] w-23.5 rounded-lg py-0" />
                  </div>
                }
              />
              {agentGrant ? <SettingsListSkeleton rows={3} line control={<SkeletonSwitch />} /> : <KeylineListSkeleton rows={3} />}
            </div>
          ) : (
            <Table className="overflow-hidden rounded-lg" aria-busy>
              {tableHead}
              <TableBody>
                {[0, 1, 2, 3].map((i) => (
                  <TableRow key={i} className="hover:bg-transparent">
                    <TableCell><SkeletonText className="text-sm" barClassName="w-36" /></TableCell>
                    {compact ? null : <TableCell><SkeletonButton /></TableCell>}
                    {compact ? null : <TableCell><SkeletonText className="text-xs" barClassName="w-20" /></TableCell>}
                    <TableCell><SkeletonText className="text-xs" barClassName="w-28" /></TableCell>
                    <TableCell />
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )
        ) : secretsQuery.isError ? (
          <ErrorState
            size="sm"
            title={tHardcodedUi.raw(
              'appProjectsIdCustomizeSecretsPage.line773JsxAttrTitleFailedToLoadSecrets',
            )}
            description={
              (secretsQuery.error as Error)?.message ?? tI18nComplete.raw('text398e53499fed')
            }
            action={
              <Button variant="outline" onClick={() => secretsQuery.refetch()}>
                {tI18nComplete.raw('text942087cc2d41')}
              </Button>
            }
          />
        ) : (
          <div className={cn('space-y-4', reveal)}>
            {compact ? (
              <SettingsSubsectionHeader
                title={tI18nComplete('texte96d99ad9896', { count: allRows.length })}
                action={
                  searchField || newAction ? (
                    <div className="flex w-full items-center gap-2 sm:w-auto">
                      {searchField ? <div className="min-w-0 flex-1 sm:w-56 sm:flex-none">{searchField}</div> : null}
                      {newAction}
                    </div>
                  ) : undefined
                }
              />
            ) : null}
            {missingRequired.length > 0 && (
              <BannerAlert variant="warning" ><BannerAlertMedia>{<DangerTriangleSolid weight="fill" />}</BannerAlertMedia><BannerAlertTitle>{tI18nComplete('text10d33709a797', {
                  value0: missingRequired.length,
                  value1: missingRequired.length === 1 ? 'secret' : 'secrets',
                })}</BannerAlertTitle><BannerAlertDescription>
                {tI18nComplete.raw('textc18dc13ca821')}
              </BannerAlertDescription></BannerAlert>
            )}

            {filtered.length === 0 && orphans.length === 0 ? (
              query.trim() ? (
                <p className="text-muted-foreground px-3 py-6 text-center text-xs">
                  {tI18nComplete.raw('texta8897de42124')}
                  <span className="text-foreground font-mono">{query}</span>.
                </p>
              ) : compact && !agentGrant ? (
                // The settings page's one column: one line in the card a list draws; New stays in the count row.
                <SettingsEmpty>{tI18nComplete.raw('text5aa40906d187')}</SettingsEmpty>
              ) : (
                <EmptyState
                  icon={KeyRound}
                  size="sm"
                  title={agentGrant && projectRows.length > 0 ? tAgentScope('sandboxSecretsEmptyTitle') : tI18nComplete.raw('text5aa40906d187')}
                  description={
                    agentGrant && projectRows.length > 0
                      ? tAgentScope('sandboxSecretsEmptyDescription')
                      : tI18nComplete.raw('text234482872368')
                  }
                  action={
                    canManage ? (
                      <Button variant="outline" className="gap-1.5" onClick={openCreate}>
                        <Plus className="size-3.5 shrink-0" />
                        {tI18nComplete.raw('textf57a23c69b34')}
                      </Button>
                    ) : undefined
                  }
                />
              )
            ) : (
              compact ? (
                // The settings page's one column: rows of the keyline card, as on API keys.
                <ul className={SETTINGS_ROW_GROUP_CLASS} aria-label={tI18nComplete.raw('textd8707d411d99')}>
                  {secretRows}
                </ul>
              ) : (
              <Table className="overflow-hidden rounded-lg">
                {tableHead}
                <TableBody>{secretRows}</TableBody>
              </Table>
              )
            )}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={deleteRow !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteRow(null);
        }}
        title={tI18nComplete.raw('text1a48c8c83043')}
        description={
          deleteRow ? tI18nComplete('text05b1f0cd964e', { value0: deleteRow.identifier }) : ''
        }
        confirmLabel={tI18nComplete.raw('texte2d0a54968ea')}
        confirmVariant="destructive"
        onConfirm={() => {
          if (!deleteRow) return;
          removeShared.mutate(deleteRow.identifier, {
            onSuccess: () => {
              setDeleteRow(null);
              successToast(tI18nComplete.raw('text50c9e2de86db'));
            },
            onError: (e) =>
              errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text7673a45d3385')),
          });
        }}
        isPending={removeShared.isPending}
      />
    </CapabilityPageShell>
  );

  // The agent editor is itself a dialog: a split sheet inside it broke its
  // layout. There the editor opens as a second, stacked modal.
  if (agentGrant) {
    return (
      <AgentSecretsRows.Provider value>
        {page}
        <SecretDialog key={dialogRow?.identifier ?? 'new'} presentation="modal" {...editorProps} />
      </AgentSecretsRows.Provider>
    );
  }

  return (
    <SplitSheet
      open={dialogOpen}
      onOpenChange={(next) => {
        if (!next && editorSaving) return;
        setDialogOpen(next);
      }}
      size="lg"
      className="flex-1"
    >
      <SplitSheetMain>{page}</SplitSheetMain>
      {/* The editor takes a column beside the table (Jay, 2026-10-14: "inside
          a split sheet"). Keyed by row so switching rows starts a fresh form. */}
      <SplitSheetContent>
        <SecretDialog
          key={dialogRow?.identifier ?? 'new'}
          presentation="sheet"
          onSavingChange={setEditorSaving}
          {...editorProps}
        />
      </SplitSheetContent>
    </SplitSheet>
  );
}

/**
 * What the Access column means, behind the info button after the page title.
 *
 * Six values, and the split between them is the whole feature: the first
 * three are the exposure you choose, the last three are usages another flow
 * assigned. Kept out of the page body so the header stays one line and the
 * table is the first thing a reader sees.
 *
 * The labels and sentences come from `secretDeliveryLegend()`, the same tables
 * that render each row's badge and each option in the dialog's picker.
 * Restating them here in JSX is how the legend and the badge start disagreeing.
 */
function SecretsAccessInfo() {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const heading = tI18nComplete.raw('text0d8c9f89b826');
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="text-muted-foreground"
          aria-label={heading}
        >
          <InfoIcon />
        </Button>
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        className="max-h-[min(36rem,var(--radix-hover-card-content-available-height))] w-[26rem] max-w-[calc(100vw-2rem)] space-y-3 overflow-y-auto p-4"
      >
        <p className="text-foreground text-sm font-medium">{heading}</p>
        <dl className="space-y-2.5">
          {secretDeliveryLegend(tI18nComplete).map((mode) => (
            <div key={mode.key} className="space-y-1">
              <dt>
                <Badge variant={mode.tone} size="sm" className="normal-case">
                  {mode.label}
                </Badge>
              </dt>
              <dd className="text-muted-foreground text-xs text-pretty">{mode.description}</dd>
            </div>
          ))}
        </dl>
        {/* Two things the list above cannot say on its own.

            First, the grant. `resolveSecretDelivery`
            (apps/api/src/secrets/strategy.ts) returns `agent_grant_unscoped`
            for EVERY strategy other than `runtime`, so the enforced,
            LLM gateway and Connector values are gated by the identical rule.
            Environment variable is the one exception, and it has to stay
            one — a project with no `agents:` block hands every environment
            secret to every agent, so a blanket "a grant is always required"
            would be false for most projects. See
            `shouldWarnMissingAgentGrant`.

            Second, the three assigned values. Their own flows write them,
            which is why the picker does not offer them. A row can therefore
            show a badge with no matching option, and that reads as a bug
            unless the page says who set it. */}
        <p className="text-muted-foreground border-border border-t pt-3 text-xs text-pretty">
          {tI18nComplete.raw('text8aa824e472ff')}{' '}
          {tI18nComplete.raw('texte1673f438808')}{' '}
          <span className="text-foreground">
            {tI18nComplete.raw('text82ff5452a98d')}
          </span>{' '}
          {tI18nComplete.raw('text49e63b9b35ec')} <code className="font-mono">secrets</code>{' '}
          {tI18nComplete.raw('text582967534d0f')}{' '}
          <code className="font-mono">kortix.yaml</code>;{' '}
          <code className="font-mono">secrets: "*"</code>{' '}
          {tI18nComplete.raw('text17313fb7bf82')}{' '}
          {tI18nComplete.raw('text52c3509531f1')}{' '}
          <span className="text-foreground">{tI18nComplete.raw('textad26af1426b3')}</span>{' '}
          {tI18nComplete.raw('textbbdce4215935')}{' '}
          <span className="text-foreground">{tI18nComplete.raw('text8f0d706fff25')}</span>{' '}
          {tI18nComplete.raw('text41232780dc9c')}{' '}
          <span className="text-foreground">{tI18nComplete.raw('textb949c922b6ef')}</span>{' '}
          {tI18nComplete.raw('text06a6228ef85f')}
        </p>
        {/* New tab: this page is often open over live work. */}
        <Link
          href="/docs/guide#secrets-you-choose-who-uses-them-and-how"
          target="_blank"
          rel="noreferrer"
          className="text-foreground inline-flex items-center gap-1.5 text-xs font-medium hover:underline"
        >
          <BookOpenIcon className="size-3.5 shrink-0" />
          {tI18nComplete.raw('text7af023c43013')}
        </Link>
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * The agent editor's Secrets pane: rows of the settings card, as on its General
 * page. The name with who can use it under it, then the agent's switch on the
 * row's right edge. No delivery: every row there reaches the sandbox.
 */
export const AgentSecretsRows = createContext(false);

function statusLabel(row: SecretRow): string {
  if (row.system) return row.configured ? 'Managed by Kortix' : 'Not set';
  return row.configured ? 'Set' : 'Not set';
}

/**
 * The two marks that can sit beside a secret's identifier.
 *
 * This replaced three word-badges — `Managed`, `Required`, `Optional` — that
 * sat on their own line under the identifier. Each carried one bit and cost a
 * word, and because `Optional` rendered on every optional row, *every* row had
 * a badge. `Required` therefore marked nothing: the one state worth spotting
 * looked exactly as busy as the default.
 *
 * So `Optional` is gone rather than shortened. It is the default — a row with
 * no mark is optional, and dropping it leaves `Required` as the only thing in
 * the column, which is the entire job of the column.
 *
 * The other two become icons with a `Hint`, so they read at a glance and still
 * announce themselves to a screen reader:
 *   lock      — managed by Kortix, you cannot edit it
 *   asterisk  — required; orange while unset, muted once set, the same
 *               "required field" convention every form uses
 */
function SecretMarks({ row }: { row: SecretRow }) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  if (!row.system && row.requirement !== 'required') return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {row.system ? (
        <Hint label={tI18nComplete.raw('texte9ec6c0ad396')} side="top">
          <Lock
            className="text-muted-foreground size-3.5 shrink-0"
            aria-label={tI18nComplete.raw('texte9ec6c0ad396')}
          />
        </Hint>
      ) : null}
      {row.requirement === 'required' ? (
        <Hint
          label={row.configured ? 'Required' : tI18nComplete.raw('text85f09652bb1d')}
          side="top"
        >
          <Asterisk
            className={cn(
              'size-3.5 shrink-0',
              row.configured ? 'text-muted-foreground' : 'text-kortix-orange',
            )}
            aria-label={row.configured ? 'Required' : tI18nComplete.raw('textf0335c9d1910')}
          />
        </Hint>
      ) : null}
    </span>
  );
}

/**
 * The identifier cell in the settings page's one column:
 * it takes the room the other cells leave, and truncates.
 */
const IDENTIFIER_CELL_COMPACT = 'min-w-0 flex-1';

/**
 * In the settings page's one column the secrets are rows
 * of the keyline card (`SETTINGS_ROW_GROUP_CLASS`), as API keys are: a row is
 * an `li`, its cells are blocks. Elsewhere they stay table rows and cells.
 */
function SecretRowEl({ compact, children }: { compact: boolean; children: ReactNode }) {
  const agentRows = useContext(AgentSecretsRows);
  if (!compact) return <TableRow>{children}</TableRow>;
  return (
    // An agent's rows stand as tall as a two-line `SettingsRow` (its General page), with or without the second line.
    <li data-slot="secret-row" className={cn('flex items-center gap-4 px-4 py-3', agentRows ? 'min-h-16.75' : 'min-h-16')}>
      {children}
    </li>
  );
}

function SecretCellEl({
  compact,
  className,
  colSpan,
  children,
}: {
  compact: boolean;
  className?: string;
  colSpan?: number;
  children?: ReactNode;
}) {
  if (!compact) {
    return (
      <TableCell className={className} colSpan={colSpan}>
        {children}
      </TableCell>
    );
  }
  // An empty cell keeps a table's column; a row of the card has none to keep.
  if (children == null || children === false) return null;
  return (
    <div data-slot="secret-cell" className={cn('shrink-0', className)}>
      {children}
    </div>
  );
}

/** A secret's name: a row title in the agent's settings, code in the tables. */
function SecretName({ agentRows, children }: { agentRows: boolean; children: string }) {
  return agentRows ? (
    <span className="text-foreground truncate text-sm font-medium">{children}</span>
  ) : (
    <code className="text-foreground truncate font-mono text-xs">{children}</code>
  );
}

/**
 * A granted identifier the project no longer declares: its name, the Missing
 * mark, and the grant checkbox to revoke it. It has no value, delivery or
 * audience, so those cells stay empty.
 */
function MissingSecretRow({
  identifier,
  grantSwitch,
}: {
  identifier: string;
  grantSwitch?: ReturnType<typeof plainGrantSwitch>;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const control = grantSwitch?.(identifier);
  const agentRows = useContext(AgentSecretsRows);
  const compact = useSettingsPageColumn() !== null || agentRows;
  return (
    <SecretRowEl compact={compact}>
      <SecretCellEl compact={compact} className={cn(compact ? IDENTIFIER_CELL_COMPACT : 'max-w-[260px]', 'align-middle')}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <SecretName agentRows={agentRows}>{identifier}</SecretName>
            <Badge variant="destructive" size="xs">
              {tI18nComplete.raw('text6be36ca49ee8')}
            </Badge>
          </div>
          <span className="text-muted-foreground truncate text-xs">
            {tI18nComplete.raw('textfecc36d012be')}
          </span>
        </div>
      </SecretCellEl>
      <SecretCellEl compact={compact} colSpan={compact ? 1 : 3} />
      <SecretCellEl compact={compact} className="text-right align-middle">
        {control ? (
          <Switch
            checked={control.checked}
            onCheckedChange={control.onCheckedChange}
            aria-label={tI18nComplete('textd4170e74c3b0', { value0: identifier })}
          />
        ) : null}
      </SecretCellEl>
      <SecretCellEl compact={compact} />
    </SecretRowEl>
  );
}

export function SecretTableRow({
  row,
  grantSwitch,
  canManage,
  viewerId,
  busy,
  deletingMine,
  onEdit,
  onDelete,
  onDeleteMine,
}: {
  row: SecretRow;
  /** Agent mode: the row's switch, at its end. */
  grantSwitch?: ReturnType<typeof plainGrantSwitch>;
  canManage: boolean;
  viewerId: string | null;
  busy: boolean;
  deletingMine: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onDeleteMine: () => void;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tSharing = useI18nTranslations('accessSharing');
  const tSecrets = useTranslations('secrets');
  const canManageShared = canManage && !row.system;
  const distinctKey = row.identifier !== row.key;
  const delivery = secretDeliveryPresentation(row.strategy, row.consumer);
  // The settings page's one column: the identifier takes
  // what the other columns leave, its second line carries the value and the
  // access, and the audience wraps, so the row menu stays inside the column.
  const agentRows = useContext(AgentSecretsRows);
  const compact = useSettingsPageColumn() !== null || agentRows;
  const agentNames =
    row.agents == null
      ? null
      : tSecrets('agentAccess', {
          agents: row.agents === 'all' ? tSecrets('allAgents') : row.agents.join(', ') || tSecrets('noAgents'),
        });
  // An unset secret's one next step: Set value, on the row's end. No "Not set" word beside it.
  const setValueButton =
    !row.configured && canManageShared && !row.undecryptable && !row.mineUndecryptable ? (
      <Button variant="secondary" onClick={onEdit}>
        {tI18nComplete.raw('text58bf3410b028')}
      </Button>
    ) : null;

  // The viewer's own override first: it is what their sessions read, and
  // only they can delete it. A broken shared value shows once it is gone.
  const valueContent = row.mineUndecryptable ? (
    <UndecryptableValue
      hint={tSecrets('undecryptable.mineHint')}
      actionLabel={tSecrets('undecryptable.deleteMine')}
      onAction={onDeleteMine}
      pending={deletingMine}
    />
  ) : row.undecryptable ? (
    <UndecryptableValue onAction={canManageShared ? onEdit : undefined} />
  ) : setValueButton ? (
    compact ? null : setValueButton
  ) : (
    statusLabel(row)
  );
  const deliveryWarnings = (
    <>
      {row.requiresRotation && (
        <span className="text-kortix-orange text-xs font-medium">{tI18nComplete.raw('texte450e0da6cf9')}</span>
      )}
      {shouldWarnMissingAgentGrant(row.deliveryBlockedReason, row.strategy, row.consumer) && (
        <span className="text-kortix-orange text-xs font-medium">{tI18nComplete.raw('text6404e0b5d78d')}</span>
      )}
    </>
  );

  // No row tint for an unset required secret: the orange asterisk carries that
  // state, and a status hue belongs on the mark (color.md, Accents and status).
  return (
    <SecretRowEl compact={compact}>
      {/* The identifier and its marks share one line — the cell used to stack
          three blocks (identifier, → key, a badge row), so a five-row table
          read as fifteen. `→ key` still gets its own muted line, but only on
          the rows where the key actually differs from the identifier. */}
      <SecretCellEl compact={compact} className={cn(compact ? IDENTIFIER_CELL_COMPACT : 'max-w-[260px]', 'align-middle')}>
        <div className={cn('flex min-w-0 flex-col', agentRows ? 'gap-0' : 'gap-0.5')}>
          <div className="flex min-w-0 items-center gap-1.5">
            <SecretName agentRows={agentRows}>{row.identifier}</SecretName>
            <SecretMarks row={row} />
          </div>
          {distinctKey && (
            <code className="text-muted-foreground truncate font-mono text-xs">→ {row.key}</code>
          )}
          {agentRows ? (
            <>
              {row.mineUndecryptable || row.undecryptable ? (
                <span className="text-muted-foreground flex items-center gap-2 text-xs">{valueContent}</span>
              ) : row.configured ? (
                <span className="text-muted-foreground truncate text-xs leading-normal">
                  {row.system ? (
                    statusLabel(row)
                  ) : (
                    <AudienceText visibility={audienceVisibility(row.sharedWith, viewerId)} labels={row.sharedWith.map((share) => share.label)} />
                  )}
                  {agentNames ? ` · ${agentNames}` : null}
                  {row.usable ? null : ` · ${tSharing('notSharedWithYou')}`}
                </span>
              ) : null}
              {deliveryWarnings}
            </>
          ) : compact ? (
            <>
              <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                {/* The Value cell's own content (an unreadable value keeps its action), then the delivery. */}
                {valueContent ? (
                  <>
                    <span className="flex shrink-0 items-center gap-2">{valueContent}</span>
                    <span aria-hidden="true">·</span>
                  </>
                ) : null}
                <span className="truncate">{delivery.label}</span>
              </div>
              {deliveryWarnings}
            </>
          ) : null}
        </div>
      </SecretCellEl>
      {compact ? null : (
        <>
          <TableCell className="text-muted-foreground max-w-[160px] align-middle text-xs whitespace-nowrap">
            {valueContent}
          </TableCell>
          <TableCell className="max-w-[220px] align-middle whitespace-normal">
            <div className="flex flex-col items-start gap-1">
              <Badge variant={delivery.tone} size="sm" className="normal-case">
                {delivery.label}
              </Badge>
              {deliveryWarnings}
            </div>
          </TableCell>
        </>
      )}
      {compact && setValueButton ? <SecretCellEl compact={compact}>{setValueButton}</SecretCellEl> : null}
      <SecretCellEl compact={compact} className={cn('align-middle', compact && 'max-w-[45%] whitespace-normal')}>
        {agentRows ? null : row.configured ? (
          <div className="flex flex-col items-start gap-1">
            <AudienceBadge
              visibility={audienceVisibility(row.sharedWith, viewerId)}
              labels={row.sharedWith.map((share) => share.label)}
            />
            {agentNames && (
              <span className="text-muted-foreground text-xs">
                {agentNames}
              </span>
            )}
            {row.usable ? null : (
              <span className="text-muted-foreground text-xs">{tSharing('notSharedWithYou')}</span>
            )}
          </div>
        ) : compact && setValueButton ? null : (
          // No value, so nobody receives it yet: say so instead of a blank cell.
          <Hint label={tSecrets('deliveredOnceSet')} side="top">
            <span className="text-muted-foreground text-xs">
              <span aria-hidden="true">—</span>
              <span className="sr-only">{tSecrets('deliveredOnceSet')}</span>
            </span>
          </Hint>
        )}
      </SecretCellEl>
      <SecretCellEl compact={compact}>
        {/* In the card a row without the menu keeps its width, so every row's audience ends on one edge. */}
        {!canManageShared ? (compact ? <span aria-hidden className="block w-[29px]" /> : null) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={tI18nHardcoded.raw(
                  'autoComponentsProjectsCustomizeSectionsSecretsViewJsxAttrAriaLabelda70cb1c',
                )}
              >
                {busy ? (
                  <Loading className="size-3.5 shrink-0" />
                ) : (
                  <MoreHorizontal className="size-3.5 shrink-0" />
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem onClick={onEdit}>
                <PencilSimpleIcon className="size-3.5 shrink-0" />
                {row.configured
                  ? tI18nComplete.raw('textb5068d24eb4f')
                  : tI18nComplete.raw('text58bf3410b028')}
              </DropdownMenuItem>
              {row.configured && (
                <DropdownMenuItem onClick={onDelete}>
                  <TrashIcon className="size-3.5 shrink-0" />
                  {tI18nHardcoded.raw(
                    'autoComponentsProjectsCustomizeSectionsSecretsViewJsxTextDeleteSharedd7bb1731',
                  )}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </SecretCellEl>
      {/* On the row's right edge, in one column with every other switch of the settings. */}
      {grantSwitch ? (
        <SecretCellEl compact={compact} className="flex items-center">
          <Switch
            {...grantSwitch(row.identifier)}
            aria-label={tI18nComplete('textd4170e74c3b0', { value0: row.identifier })}
          />
        </SecretCellEl>
      ) : null}
    </SecretRowEl>
  );
}

/**
 * `SecretDialog` with its plumbing resolved from the project alone, for a
 * surface that is not the Secrets page — the agent editor's Secrets page
 * opens the SAME create/edit dialog from a secret card (Marko, 2026-09-03:
 * "hardcore reuse same components … same modals"). Nothing here is new
 * behavior; it is the exact reads `SecretsView` does before it mounts the
 * dialog, so the two can never drift.
 */
export function ProjectSecretDialog({
  projectId,
  row,
  open,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  /** The secret to edit, or null to create one. */
  row: SecretRow | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const queryClient = useQueryClient();
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
    enabled: open,
  });
  return (
    <SecretDialog
      key={row?.identifier ?? 'new'}
      open={open}
      onOpenChange={onOpenChange}
      projectId={projectId}
      row={row}
      connectors={connectorsQuery.data?.connectors ?? []}
      connectorsLoading={connectorsQuery.isLoading}
      onSaved={() => {
        queryClient.invalidateQueries({ queryKey: qk.project.secrets(projectId) });
        refreshProjectProviderState(queryClient, projectId);
        onSaved?.();
      }}
    />
  );
}

function SecretDialog({
  open,
  onOpenChange,
  projectId,
  row,
  connectors,
  connectorsLoading,
  onSaved,
  presentation = 'modal',
  onSavingChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  row: SecretRow | null;
  /** `sheet`: render into the host's SplitSheet column (the Secrets page).
   *  `modal`: a dialog, for hosts with no sheet (the agent editor). */
  presentation?: 'modal' | 'sheet';
  /** Told when a save starts and ends, so a sheet host can refuse to close. */
  onSavingChange?: (saving: boolean) => void;
  connectors: Awaited<ReturnType<typeof listConnectors>>['connectors'];
  connectorsLoading: boolean;
  onSaved: () => void;
}) {
  const tI18nComplete = useI18nTranslations('hardcodedUi.i18nComplete');
  const queryClient = useQueryClient();
  const projectConfig = useProjectConfig(projectId);
  const isEdit = row !== null;
  const [identifier, setIdentifier] = useState(row?.identifier ?? '');
  const [key, setKey] = useState(row?.key ?? '');
  const [value, setValue] = useState('');
  const [revealValue, setRevealValue] = useState(false);
  const tPooled = useI18nTranslations('pooledSecrets');
  // Who can use the value. A new secret defaults to everyone, as every secret
  // did before audiences existed; editing opens on the stored audience.
  const viewerId = useUiViewerId() ?? null;
  const accountId = useProjectAccountId(projectId);
  const tSharing = useI18nTranslations('accessSharing');
  const tSecrets = useTranslations('secrets');
  const projectName =
    useQuery({ queryKey: qk.project.detail(projectId), queryFn: () => getProjectDetail(projectId), ...contract('config') })
      .data?.project?.name ?? '';
  const [audience, setAudience] = useState<SecretAudienceDraft>(() =>
    audienceDraftFrom(row?.sharedWith ?? [], viewerId),
  );
  const nextSharedWith = sharedWithFrom(audience, viewerId);
  /**
   * What the system makes of the name and value typed so far (spec §7). It is
   * recomputed on every keystroke rather than latched on blur: a user who
   * pastes an `AKIA…` value has to see the environment default and the signing
   * sentence at the moment they paste it, not after they leave the field.
   */
  const classification = useMemo(() => classifyNewSecret({ key, value }), [key, value]);
  /**
   * ONE control, one piece of state: "can your code read this value?".
   *
   * `null` means the user has not answered, so the answer follows the
   * classification as they type. Any explicit pick latches — a user who chose
   * Environment variable must not be moved off it by their next keystroke.
   */
  const [pickedExposure, setPickedExposure] = useState<SecretExposure | null>(null);
  const exposure = pickedExposure ?? defaultSecretExposure(row, classification);
  /**
   * A connector-only row that no connector resolves (a value typed into a
   * connector-scoped setup link, never bound) has no owning flow: its owner
   * may move it to environment delivery. Unknown while connectors load.
   */
  const connectorBound =
    row?.consumer !== 'connector' ||
    connectorsLoading ||
    connectors.some((connector) => connector.secretIdentifier === row?.identifier);
  const unboundConnectorRow = row?.consumer === 'connector' && !connectorBound;
  const usageContext = { connectorBound, picked: pickedExposure !== null };
  const { strategy, consumer: nextConsumer } = secretDeliveryTarget(exposure, row, usageContext);
  /**
   * The LLM gateway, a connector, or the git connection owns this row's
   * usage, so the picker must not be shown at all. It writes three
   * `(strategy, consumer)` pairs and none of them is the one this row has;
   * rendering it would silently disconnect whatever assigned it.
   */
  const usageAssigned = secretUsageIsAssigned(row?.consumer, usageContext);
  /** The picker's value: an unbound connector row reads as Connector until moved. */
  const pickerValue = unboundConnectorRow && pickedExposure === null ? 'connector' : exposure;
  const [selectedConnectorSlugs, setSelectedConnectorSlugs] = useState<string[] | null>(null);
  const effectiveSelectedConnectorSlugs =
    selectedConnectorSlugs ??
    connectors
      .filter((connector) => connector.secretIdentifier === row?.identifier)
      .map((connector) => connector.slug);
  const effectiveSelectedConnectorSlugSet = new Set(effectiveSelectedConnectorSlugs);
  const currentPolicy = row?.egressPolicy;
  const storedHosts = currentPolicy?.rules.map((rule) => rule.host).join('\n') ?? '';
  /** `null` until the user edits it, so a new secret's host list follows the
   *  classification's prefill while they are still typing the key. */
  const [editedHosts, setEditedHosts] = useState<string | null>(null);
  const hosts = editedHosts ?? (row ? storedHosts : classification.hosts.join('\n'));
  /**
   * A slot this row was created with, before Kortix substituted handles in
   * place. It rides through every save untouched unless the user removes it —
   * dropping it silently would stop a working injection on an unrelated edit
   * such as a value rotation.
   */
  const [legacyInject, setLegacyInject] = useState<SecretInjectionSlot | null>(
    currentPolicy?.inject ?? null,
  );

  const resetForm = () => {
    setIdentifier(row?.identifier ?? '');
    setKey(row?.key ?? '');
    setValue('');
    setPickedExposure(null);
    setSelectedConnectorSlugs(null);
    setEditedHosts(null);
    setLegacyInject(currentPolicy?.inject ?? null);
    setAudience(audienceDraftFrom(row?.sharedWith ?? [], viewerId));
  };

  // A value Kortix cannot decrypt is lost: saving without a new one would keep it broken.
  const requiresValue = !row?.configured || Boolean(row?.undecryptable);
  const enforcedPolicy = buildEnforcedPolicy({
    hosts,
    legacyInject,
    backend: nextConsumer === 'http_broker' ? 'kortix_fetch' : undefined,
  });
  const needsHosts = strategy === 'egress' || nextConsumer === 'http_broker';

  const prepareSavePlan = (): SecretSavePlan => {
    const finalKey = (row?.key ?? key).trim().toUpperCase();
    const finalIdentifier = (row?.identifier ?? identifier).trim() || finalKey;
    const keepsConnector = row?.consumer === 'connector' && nextConsumer === 'connector';
    const nextConnectorSlugs = keepsConnector ? effectiveSelectedConnectorSlugs : [];
    const bindingChanges = connectorBindingChanges(connectors, finalIdentifier, nextConnectorSlugs);
    if (!SECRET_NAME_REGEX.test(finalKey)) {
      throw new Error('Key: use A-Z, 0-9, _ only. Must start with a letter or _. Max 64 chars.');
    }
    if (!IDENTIFIER_REGEX.test(finalIdentifier)) {
      throw new Error('Identifier: letters, numbers, _, ., - only. Max 128 chars.');
    }
    if (requiresValue && !value.trim()) {
      throw new Error('Value is required.');
    }
    if (finalKey.startsWith('KORTIX_')) {
      throw new Error('KORTIX_* keys are reserved for platform variables');
    }
    if (strategy === 'runtime' && row?.requiresRotation && !value.trim()) {
      throw new Error('Enter a new value before making this secret readable in the sandbox.');
    }
    if (needsHosts && !enforcedPolicy) {
      throw new Error('Add at least one exact HTTPS host.');
    }
    // An unbound connector row may be saved unbound (a new value); a bound one
    // keeps at least one connector.
    if (keepsConnector && connectorBound && nextConnectorSlugs.length === 0) {
      throw new Error('Select at least one connector.');
    }
    if (!nextSharedWith) {
      throw new Error('Pick who can use it.');
    }
    // Sent only when it changes: a new secret narrowed to someone, or an edit.
    const sharedWith = row
      ? sameSharedWith(row.sharedWith, nextSharedWith)
        ? undefined
        : nextSharedWith
      : nextSharedWith.length > 0
        ? nextSharedWith
        : undefined;

    const hasValueChange = Boolean(value.trim()) || !row?.configured;
    const egressPolicy = needsHosts ? (enforcedPolicy ?? undefined) : undefined;
    const shouldSetStrategy =
      strategy !== (row?.strategy ?? 'runtime') ||
      nextConsumer !== (row?.consumer ?? 'sandbox') ||
      strategy === 'broker' ||
      strategy === 'egress';
    return {
      finalKey,
      finalIdentifier,
      strategy,
      nextConsumer,
      value: value.trim() ? value : undefined,
      hasValueChange,
      shouldSetStrategy,
      egressPolicy,
      bindingChanges,
      sharedWith,
      optimistic: {
        projectId,
        identifier: finalIdentifier,
        name: finalKey,
        strategy,
        consumer: nextConsumer,
        deliveryStatus: strategy === 'denied' ? 'disabled' : 'available',
        egressPolicy: egressPolicy ?? null,
        valueChanged: Boolean(value.trim()),
      },
    };
  };

  const save = useMutation({
    mutationFn: async (plan: SecretSavePlan) => {
      const {
        finalKey,
        finalIdentifier,
        strategy,
        nextConsumer,
        value: nextValue,
        hasValueChange,
        shouldSetStrategy,
        egressPolicy,
        bindingChanges,
        sharedWith,
      } = plan;
      // Who can use it, on its own: the value and delivery stay as they are.
      const shareOnly = () =>
        sharedWith
          ? upsertProjectSecret(projectId, {
              name: finalKey,
              identifier: finalIdentifier,
              shared_with: sharedWith,
            })
          : null;

      if (!(strategy === 'broker' && nextConsumer === 'connector')) {
        await Promise.all(
          bindingChanges.unbind.map((slug) => setConnectorSecretBinding(projectId, slug, null)),
        );
      }

      if (hasValueChange) {
        const result = await upsertProjectSecret(projectId, {
          name: finalKey,
          identifier: finalIdentifier,
          ...(nextValue ? { value: nextValue } : {}),
          strategy,
          consumer: nextConsumer,
          ...(egressPolicy ? { egress_policy: egressPolicy } : {}),
          ...(sharedWith ? { shared_with: sharedWith } : {}),
        });
        if (strategy === 'broker' && nextConsumer === 'connector') {
          await Promise.all([
            ...bindingChanges.unbind.map((slug) =>
              setConnectorSecretBinding(projectId, slug, null),
            ),
            ...bindingChanges.bind.map((slug) =>
              setConnectorSecretBinding(projectId, slug, finalIdentifier),
            ),
          ]);
        }
        return result;
      }
      if (shouldSetStrategy) {
        const result = await setProjectSecretStrategy(projectId, finalIdentifier, strategy, {
          consumer: nextConsumer,
          ...(egressPolicy ? { egress_policy: egressPolicy } : {}),
        });
        if (strategy === 'broker' && nextConsumer === 'connector') {
          await Promise.all([
            ...bindingChanges.unbind.map((slug) =>
              setConnectorSecretBinding(projectId, slug, null),
            ),
            ...bindingChanges.bind.map((slug) =>
              setConnectorSecretBinding(projectId, slug, finalIdentifier),
            ),
          ]);
        }
        return (await shareOnly()) ?? result;
      }
      return shareOnly();
    },
    onMutate: async (plan) => {
      const queryKey = qk.project.secrets(projectId);
      await queryClient.cancelQueries({ queryKey });
      const context = beginOptimisticProjectSecretSave(queryClient, queryKey, plan.optimistic);
      return context;
    },
    onSuccess: (result, plan) => {
      if (result) {
        queryClient.setQueryData<ProjectSecretsCache>(qk.project.secrets(projectId), (cache) =>
          cache ? applyProjectSecretResponse(cache, result) : cache,
        );
      }
      // The write can land while the running sandboxes refuse the new policy.
      // A plain success toast would hide that split outcome.
      const syncWarning = secretDeliverySyncWarning(plan.finalIdentifier, result, tI18nComplete);
      if (syncWarning) {
        warningToast(syncWarning.message, { description: syncWarning.description });
      } else {
        successToast(tI18nComplete('textaf6b8a4894f0', { value0: plan.finalIdentifier }));
      }
      resetForm();
      onOpenChange(false);
      onSaved();
      queryClient.invalidateQueries({ queryKey: qk.project.connectors(projectId) });
    },
    onError: (err: Error, _plan, context) => {
      rollbackOptimisticProjectSecretSave(
        queryClient,
        qk.project.secrets(projectId),
        context?.previous,
      );
      errorToast(err.message || tI18nComplete.raw('textfc85de2d5feb'));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.project.secrets(projectId) });
      queryClient.invalidateQueries({ queryKey: qk.project.connectors(projectId) });
    },
  });

  const grantIdentifier = row?.identifier ?? '';
  const grantPlan = agentGrantPlan(projectConfig, grantIdentifier);
  const [grantAgent, setGrantAgent] = useState<string | null>(null);
  const selectedGrantAgent = grantAgent ?? grantPlan.preselected;
  const selectedGrantCandidate =
    grantPlan.candidates.find((candidate) => candidate.name === selectedGrantAgent) ?? null;
  const [grantConfirmOpen, setGrantConfirmOpen] = useState(false);

  const grant = useMutation({
    mutationFn: (agent: string) => grantSecretToAgent(projectId, grantIdentifier, agent),
    onSuccess: (result) => {
      setGrantConfirmOpen(false);
      const outcome = agentGrantOutcome(result, tI18nComplete);
      const options = outcome.description ? { description: outcome.description } : undefined;
      if (outcome.tone === 'info') infoToast(outcome.message, options);
      else successToast(outcome.message, options);
      // The block verdict is derived from the manifest the project detail
      // carries, so refreshing the secrets list alone leaves the warning up.
      queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) });
      onSaved();
    },
  });

  useEffect(() => {
    onSavingChange?.(save.isPending);
    // A successful save closes (unmounts) the editor while still pending;
    // clear the flag so the next sheet can close normally.
    return () => onSavingChange?.(false);
  }, [save.isPending, onSavingChange]);

  const startGrant = () => {
    if (!selectedGrantAgent || grant.isPending) return;
    if (grantPlan.adoptsGovernance) {
      setGrantConfirmOpen(true);
      return;
    }
    grant.mutate(selectedGrantAgent);
  };

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.isPending) return;
    if (!isEdit && !key.trim()) return;
    try {
      save.mutate(prepareSavePlan());
    } catch (error) {
      errorToast(error instanceof Error ? error.message : tI18nComplete.raw('textfc85de2d5feb'));
    }
  }

  const title = !row
    ? 'Add secret'
    : row.configured
      ? `Edit ${row.identifier}`
      : `Set ${row.identifier}`;
  const selectedDelivery = secretDeliveryPresentation(strategy, nextConsumer, { tI18nComplete });
  const connectorOnlyDelivery = secretDeliveryPresentation('broker', 'connector', { tI18nComplete });
  const bindingIdentifier = (row?.identifier ?? identifier).trim() || key.trim().toUpperCase();
  const connectorOptions = connectorBindingOptions(connectors, bindingIdentifier, tI18nComplete);
  const exposureOptions = secretExposureOptions(tI18nComplete);
  const echoNotice = enforcedEchoNotice(hosts, tI18nComplete);
  const legacyDetail = legacyInjectionDetail(legacyInject ? currentPolicy : null, tI18nComplete);
  // The dialog keeps the row it opened with, so a completed grant clears its own
  // warning — the refetch only reaches the table behind it.
  const grantNotice =
    row &&
    shouldWarnMissingAgentGrant(row.deliveryBlockedReason, strategy, nextConsumer) &&
    !grant.isSuccess
      ? missingAgentGrantNotice(row.identifier, tI18nComplete)
      : null;
  const grantManifest = agentGrantSnippet(
    grantIdentifier,
    selectedGrantAgent,
    selectedGrantCandidate?.currentSecrets,
  );
  const grantConfirmation = agentGrantConfirmation(
    grantIdentifier,
    selectedGrantAgent ?? '',
    tI18nComplete,
  );
  const selectedGrantHint = selectedGrantCandidate
    ? agentGrantCandidateHint(selectedGrantCandidate)
    : null;
  const canSave =
    nextSharedWith !== null &&
    canSaveSecretDelivery({
    isEdit,
    key,
    value,
    requiresValue,
    requiresRotation: Boolean(row?.requiresRotation),
    currentStrategy: row?.strategy ?? 'runtime',
    nextStrategy: strategy,
    nextConsumer,
    enforcedPolicyValid: enforcedPolicy !== null,
    policyChanged: hosts !== storedHosts || legacyInject !== (currentPolicy?.inject ?? null),
    selectedConnectorCount: effectiveSelectedConnectorSlugs.length,
    audienceChanged:
      row !== null && nextSharedWith !== null && !sameSharedWith(row.sharedWith, nextSharedWith),
  });

  const fields = (
    <>
              {/* Editing: the identifier is fixed, so it is shown ONCE as plain
                  text. It used to render twice — an identifier block and a
                  disabled key field holding the same name. */}
              {isEdit && row ? (
                <Field>
                  <FieldLabel>{tI18nComplete.raw('text9b10587f84a2')}</FieldLabel>
                  <div className="bg-muted flex min-h-9 min-w-0 flex-col justify-center gap-0.5 rounded-lg px-3 py-2">
                    <code className="text-foreground truncate font-mono text-sm">{row.identifier}</code>
                    {row.key !== row.identifier ? (
                      <code className="text-muted-foreground truncate font-mono text-xs">
                        → {row.key}
                      </code>
                    ) : null}
                  </div>
                </Field>
              ) : (
                <>
                  <Field>
                    <FieldLabel htmlFor="secret-dialog-key">{tPooled('key')}</FieldLabel>
                    <Input
                      id="secret-dialog-key"
                      name="kortix-secret-key"
                      value={key}
                      onChange={(e) =>
                        setKey(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ''))
                      }
                      placeholder="KEY_NAME"
                      className="font-mono"
                      autoFocus
                      autoComplete="off"
                      data-1p-ignore="true"
                      data-lpignore="true"
                      data-form-type="other"
                      disabled={save.isPending}
                      required
                    />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="secret-dialog-identifier">
                      {tI18nComplete.raw('text9b10587f84a2')}
                    </FieldLabel>
                    <Input
                      id="secret-dialog-identifier"
                      name="kortix-secret-identifier"
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      placeholder={key ? key : tI18nComplete.raw('text2f3263f5c933')}
                      className="font-mono"
                      autoComplete="off"
                      data-1p-ignore="true"
                      data-lpignore="true"
                      data-form-type="other"
                      disabled={save.isPending}
                    />
                    <FieldDescription>{tI18nComplete.raw('text39bccc5f46a7')}</FieldDescription>
                  </Field>
                </>
              )}

              <Field>
                <FieldLabel htmlFor="secret-dialog-value">
                  {tI18nComplete.raw('text8e37953d23da')}
                </FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id="secret-dialog-value"
                    name="kortix-secret-value"
                    type={revealValue ? 'text' : 'password'}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="••••••••"
                    className="font-mono"
                    autoComplete="new-password"
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-form-type="other"
                    autoFocus={isEdit}
                    disabled={save.isPending}
                  />
                  {value ? (
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        size="icon-xs"
                        onClick={() => setRevealValue((shown) => !shown)}
                        aria-pressed={revealValue}
                        aria-label={
                          revealValue
                            ? tI18nComplete('text1efc71237433', { value0: bindingIdentifier })
                            : tI18nComplete('text2c6e8e7b3b77', { value0: bindingIdentifier })
                        }
                        className="text-muted-foreground hover:text-foreground"
                      >
                        {revealValue ? (
                          <EyeSlashIcon className="size-3.5" />
                        ) : (
                          <EyeIcon className="size-3.5" />
                        )}
                      </InputGroupButton>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
                {row?.configured ? (
                  <FieldDescription>
                    {row.undecryptable
                      ? tSecrets('undecryptable.dialog')
                      : tI18nComplete.raw('text51b5970e84eb')}
                  </FieldDescription>
                ) : null}
              </Field>

              <AudienceFields
                projectId={projectId}
                value={audience}
                onChange={setAudience}
                disabledAudiences={accountId ? undefined : ['members']}
                everyoneLabel={tSharing('everyone', { project: projectName })}
                disabled={save.isPending}
              />

              {/* The two things the system recognized, said once, where the
                  user can act on them. Both only ever change a DEFAULT — the
                  picker below stays free. */}
              {!isEdit && classification.signingNote && (
                <BannerAlert variant="warning" ><BannerAlertTitle>{tI18nComplete.raw('text28cd762621a4')}</BannerAlertTitle><BannerAlertDescription>
                  {classification.signingNote} {tI18nComplete.raw('text4d737ad2895f')}
                </BannerAlertDescription></BannerAlert>
              )}
              {!isEdit && classification.modelProvider && exposure === 'enforced' && (
                <BannerAlert variant="default" ><BannerAlertTitle>{tI18nComplete('text04b204d5535c', {
                    value0: classification.modelProvider.label,
                  })}</BannerAlertTitle><BannerAlertDescription>
                  {classification.hosts.length > 0
                    ? tI18nComplete('texta1827e131521', {
                        value0: classification.hosts[0],
                        value1: classification.modelProvider.label,
                      })
                    : tI18nComplete('texta8415274068a', {
                        value0: classification.modelProvider.label,
                      })}{' '}
                  {tI18nComplete.raw('textf0e27f45cf6a')} {classification.modelProvider.label}{' '}
                  {tI18nComplete.raw('text137f1b68d2c8')}
                </BannerAlertDescription></BannerAlert>
              )}

              <Field>
                <FieldLabel htmlFor="secret-dialog-delivery">
                  {usageAssigned ? 'Access' : tI18nComplete.raw('text696c6794e048')}
                </FieldLabel>
                {usageAssigned ? (
                  /* Read-only, because another flow assigned it. Same treatment
                     the git-connection secret always had, now covering the LLM
                     gateway and connector rows it was always true of. */
                  <div
                    id="secret-dialog-delivery"
                    className="border-border bg-sidebar rounded-lg border p-3"
                  >
                    <Badge variant={selectedDelivery.tone} size="sm" className="normal-case">
                      {selectedDelivery.label}
                    </Badge>
                    <p className="text-muted-foreground mt-2 text-xs text-pretty">
                      {selectedDelivery.description} {tI18nComplete.raw('text5740535823f9')}
                    </p>
                  </div>
                ) : (
                  <Select
                    value={pickerValue}
                    onValueChange={(next) =>
                      setPickedExposure(next === 'connector' ? null : (next as SecretExposure))
                    }
                    disabled={save.isPending}
                  >
                    <SelectTrigger id="secret-dialog-delivery" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    {/* One list, three values, no second screen and no
                        grouping: every item answers the label's question. */}
                    <SelectContent>
                      {unboundConnectorRow && (
                        <SelectItem value="connector" description={connectorOnlyDelivery.description}>
                          {connectorOnlyDelivery.label}
                        </SelectItem>
                      )}
                      {exposureOptions.map((option) => (
                        <SelectItem
                          key={option.exposure}
                          value={option.exposure}
                          description={option.description}
                        >
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {!usageAssigned && (
                  <FieldDescription>{selectedDelivery.description}</FieldDescription>
                )}
              </Field>

              {strategy === 'runtime' && (
                <Alert variant="warning">
                  <AlertTitle>{tI18nComplete.raw('text4fb8319405f3')}</AlertTitle>
                  <AlertDescription>{tI18nComplete.raw('textdb71b63b5778')}</AlertDescription>
                </Alert>
              )}

              {grantNotice && (
                <BannerAlert variant="warning" className="[&_[data-slot=alert-content]]:min-w-0"><BannerAlertMedia>{<DangerTriangleSolid weight="fill" />}</BannerAlertMedia><BannerAlertTitle>{grantNotice.title}</BannerAlertTitle><BannerAlertDescription>
                  <span className="block text-pretty">{grantNotice.body}</span>
                  {grantPlan.candidates.length > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {grantPlan.candidates.length > 1 && (
                        <Select
                          value={selectedGrantAgent ?? ''}
                          onValueChange={setGrantAgent}
                          disabled={grant.isPending}
                        >
                          <SelectTrigger
                            aria-label={tI18nComplete.raw('text33e745179bcb')}
                            className="w-48"
                          >
                            <SelectValue placeholder={tI18nComplete.raw('textb6890bc23a9c')} />
                          </SelectTrigger>
                          <SelectContent>
                            {grantPlan.candidates.map((candidate) => (
                              <SelectItem
                                key={candidate.name}
                                value={candidate.name}
                                description={agentGrantCandidateHint(candidate) ?? undefined}
                              >
                                {candidate.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      )}
                      <Button
                        type="button"
                        onClick={startGrant}
                        disabled={!selectedGrantAgent || grant.isPending}
                      >
                        {grant.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
                        {agentGrantActionLabel(grantPlan, selectedGrantAgent)}
                      </Button>
                    </div>
                  )}
                  {grantPlan.candidates.length === 0 && (
                    <span className="text-muted-foreground mt-2 block text-xs text-pretty">
                      {tI18nComplete.raw('textf23c70160b5b')}
                    </span>
                  )}
                  {selectedGrantHint && (
                    <span className="text-muted-foreground mt-2 block text-xs text-pretty">
                      {selectedGrantHint}
                    </span>
                  )}
                  {grant.error && (
                    <span className="text-kortix-red mt-2 block text-xs text-pretty">
                      {agentGrantErrorMessage(grant.error)}
                    </span>
                  )}
                  <pre className="border-border bg-muted mt-2 overflow-x-auto rounded-md border p-2 font-mono text-xs leading-relaxed">
                    {grantManifest}
                  </pre>
                </BannerAlertDescription></BannerAlert>
              )}

              {needsHosts && (
                <div className="border-border bg-sidebar space-y-4 rounded-lg border p-3">
                  <div className="space-y-1">
                    <p className="text-sm font-medium">{tI18nComplete.raw('textd3297c00f7a2')}</p>
                    <p className="text-muted-foreground text-xs text-pretty">
                      {tI18nComplete.raw('text76f48924ee10')}
                    </p>
                  </div>

                  {/* `min-w-0` on the alert's content wrapper lets the flex
                      child shrink below the <pre>'s intrinsic (white-space: pre)
                      width, so the probe scrolls inside its own overflow-x-auto
                      box instead of forcing the whole dialog to scroll. */}
                  <BannerAlert variant="default" className="[&_[data-slot=alert-content]]:min-w-0"><BannerAlertTitle>{echoNotice.title}</BannerAlertTitle><BannerAlertDescription>
                    <span className="block text-pretty">{echoNotice.body}</span>
                    <pre className="border-border bg-muted mt-2 overflow-x-auto rounded-md border p-2 font-mono text-xs leading-relaxed">
                      {echoNotice.probe}
                    </pre>
                    <Link
                      href={echoNotice.docsHref}
                      target="_blank"
                      rel="noreferrer"
                      className="text-muted-foreground hover:text-foreground mt-2 inline-block text-xs underline underline-offset-2"
                    >
                      {echoNotice.docsLabel}
                    </Link>
                  </BannerAlertDescription></BannerAlert>

                  <Field>
                    <FieldLabel htmlFor="secret-dialog-hosts">
                      {tI18nComplete.raw('textbba9af131107')}
                    </FieldLabel>
                    <Textarea
                      id="secret-dialog-hosts"
                      value={hosts}
                      onChange={(event) => setEditedHosts(event.target.value)}
                      placeholder={tI18nComplete.raw('text07de8e6e567f')}
                      minHeight={56}
                      maxHeight={112}
                      variant="outline"
                      className="font-mono text-xs"
                      disabled={save.isPending}
                    />
                    <FieldDescription>{tI18nComplete.raw('text80befc2e0620')}</FieldDescription>
                  </Field>

                  {/* Legacy rows only. The slot is shown, never edited: it is
                      not part of the shape a new secret can have, and hiding
                      it would leave an author unable to see why their request
                      carries a header they never configured here. */}
                  {legacyDetail && (
                    <div className="border-border bg-popover space-y-2 rounded-lg border p-3">
                      <p className="text-sm font-medium">{legacyDetail.title}</p>
                      <p className="text-muted-foreground text-xs text-pretty">
                        {legacyDetail.body}
                      </p>
                      <dl className="text-muted-foreground space-y-0.5 font-mono text-xs">
                        {legacyDetail.lines.map((line) => (
                          <dd key={line}>{line}</dd>
                        ))}
                      </dl>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setLegacyInject(null)}
                        disabled={save.isPending}
                      >
                        {tI18nComplete.raw('text4a72652fb7e7')}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {/* The connector binding keeps its own control: the usage above
                  is read-only, but WHICH connectors resolve this secret is a
                  real choice and this is where it is made. */}
              {row?.consumer === 'connector' && nextConsumer === 'connector' && (
                <div className="border-border bg-sidebar space-y-4 rounded-lg border p-3">
                  <Field>
                    <FieldLabel>{tI18nComplete.raw('textc3d2e79ebdd0')}</FieldLabel>
                    {connectorsLoading ? (
                      <div className="space-y-2">
                        <Skeleton className="h-12 rounded-lg" />
                        <Skeleton className="h-12 rounded-lg" />
                      </div>
                    ) : connectorOptions.length === 0 ? (
                      <BannerAlert variant="default" ><BannerAlertTitle>{tI18nComplete.raw('text10798ef769fd')}</BannerAlertTitle><BannerAlertDescription>
                        {tI18nComplete.raw('text0b834e60371f')}
                      </BannerAlertDescription></BannerAlert>
                    ) : (
                      <div className="bg-popover overflow-hidden rounded-lg border">
                        {connectorOptions.map((option, index) => (
                          <label
                            key={option.slug}
                            className={cn(
                              'flex min-h-12 items-center gap-3 px-3 py-2',
                              index > 0 && 'border-t',
                              option.disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                            )}
                          >
                            <Checkbox
                              checked={effectiveSelectedConnectorSlugSet.has(option.slug)}
                              disabled={option.disabled || save.isPending}
                              onCheckedChange={(checked) => {
                                setSelectedConnectorSlugs((current) =>
                                  checked
                                    ? [
                                        ...new Set([
                                          ...(current ?? effectiveSelectedConnectorSlugs),
                                          option.slug,
                                        ]),
                                      ]
                                    : (current ?? effectiveSelectedConnectorSlugs).filter(
                                        (slug) => slug !== option.slug,
                                      ),
                                );
                              }}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium">
                                {option.name}
                              </span>
                              <span className="text-muted-foreground block text-xs text-pretty">
                                {option.description}
                              </span>
                            </span>
                          </label>
                        ))}
                      </div>
                    )}
                    <FieldDescription>{tI18nComplete.raw('textb7de71558bf4')}</FieldDescription>
                  </Field>
                </div>
              )}

              {row?.requiresRotation && (
                <BannerAlert variant="warning" ><BannerAlertTitle>{tI18nComplete.raw('text640b080e1d85')}</BannerAlertTitle><BannerAlertDescription>
                  {tI18nComplete.raw('text90c889e0b6ff')}
                </BannerAlertDescription></BannerAlert>
              )}
    </>
  );
  const cancelButton = (
    <Button
      type="button"
      variant="outline"
      className="w-full sm:w-auto"
      onClick={() => onOpenChange(false)}
      disabled={save.isPending}
    >
      {tI18nComplete.raw('text19766ed6ccb2')}
    </Button>
  );
  const saveButton = (
    <Button
      type="submit"
      className="w-full sm:w-auto"
      disabled={save.isPending || !canSave}
    >
      {save.isPending && <Loading className="size-4 shrink-0" />}
      {tI18nComplete.raw('text1509f561f241')}
    </Button>
  );

  return (
    <>
      {presentation === 'sheet' ? (
        /* The Secrets page hosts this in its SplitSheet column (`SecretsView`):
           the table narrows beside it instead of a dialog covering it. The form
           is the column's flex child so the body scrolls between a fixed header
           and footer. */
        <form
          onSubmit={handleSubmit}
          autoComplete="off"
          className="flex min-h-0 flex-1 flex-col"
          data-secret-editor="sheet"
        >
          <SplitSheetHeader className="px-5 py-4">
            <SplitSheetTitle className="font-mono text-base">{title}</SplitSheetTitle>
            <SplitSheetDescription>{tI18nComplete.raw('textd432610668ee')}</SplitSheetDescription>
          </SplitSheetHeader>
          <SplitSheetBody className="space-y-5 px-5">{fields}</SplitSheetBody>
          <SplitSheetFooter className="justify-between px-5">
            {cancelButton}
            {saveButton}
          </SplitSheetFooter>
        </form>
      ) : (
        <Modal
          open={open}
          onOpenChange={(next) => {
            if (save.isPending) return;
            if (!next) resetForm();
            onOpenChange(next);
          }}
        >
          <ModalContent className="max-h-[90vh] lg:max-h-[85vh] lg:max-w-xl">
            <ModalHeader>
              <ModalTitle>{title}</ModalTitle>
              <ModalDescription>{tI18nComplete.raw('textd432610668ee')}</ModalDescription>
            </ModalHeader>
            <form onSubmit={handleSubmit} autoComplete="off">
              <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">{fields}</ModalBody>
              <ModalFooter>
                {cancelButton}
                {saveButton}
              </ModalFooter>
            </form>
          </ModalContent>
        </Modal>
      )}
      <ConfirmDialog
        open={grantConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !grant.isPending) setGrantConfirmOpen(false);
        }}
        title={grantConfirmation.title}
        description={grantConfirmation.body}
        confirmLabel={grantConfirmation.confirmLabel}
        onConfirm={() => {
          if (selectedGrantAgent) grant.mutate(selectedGrantAgent);
        }}
        isPending={grant.isPending}
      />
    </>
  );
}
