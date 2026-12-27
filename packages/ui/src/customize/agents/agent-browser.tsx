'use client';

/**
 * Agent › Browser: what the agent signs in and pays with. Three lists, each
 * while its workspace flag is on:
 *
 *  - Agent browsers: website sign-ins kept between sessions (Browser accounts).
 *  - Saved logins: the agent's own vault.
 *  - Saved payment cards: the wallets shared with the agent.
 *
 * Each list's switch is the agent's capability (`capabilities`, saved at once
 * through the Bot API): off, the API refuses the agent. Which accounts the
 * agent reaches is decided by their sharing, so the lists read that. My
 * Kortix acts as the person who chats with it, so it lists that person's own.
 */

import {
  type Bot,
  type BotCapability,
  type BrowserAccount,
  type Connection,
  connectionSharedWithEveryone,
  listConnections,
  listConnectors,
} from '@kortix/sdk';
import { contract, qk, useProjectAccountId, useRemoveBrowserAccount, useUpdateBot } from '@kortix/sdk/react';
import { CaretRightIcon, DotsThreeIcon, GearSixIcon, PlusIcon, SignInIcon, TrashIcon } from '@phosphor-icons/react';
import { useIsMutating, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

import { agentIdentityFor, projectAgentIdentitiesQueryKey, useProjectAgentIdentities } from '../../access/access/agent-principals';
import { useTranslations } from '../../i18n';
import { useAddAccount } from '../../internal/hooks/connectors/use-add-account';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { ErrorState } from '../../primitives/error-state';
import { Label } from '../../primitives/label';
import Loading from '../../primitives/loading';
import { SkeletonText } from '../../primitives/skeleton';
import { SettingsListSkeleton, SkeletonButton } from '../shared/settings-list-skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewer } from '../../providers/ui-provider';
import { useAgentConnectorAccess, useSaveConnectorAccess } from '../access/use-connector-access';
import { connectorsHref } from '../connectors/connector-routes';
import {
  BrowserAccountDialog,
  type BrowserAccountDialogTarget,
  BrowserAccountMeta,
  browserAccountNeedsSignIn,
  BrowserAccountSettingsDialog,
  isKortixBrowser,
  useBrowserAccountsByConnection,
} from '../sections/browser-accounts';
import { WorkspaceBrowserDefaults } from '../sections/browser-defaults';
import { isKortixPayments, PaymentCardsSection } from '../sections/payment-cards';
import { isKortixVault, VaultItemsSection } from '../sections/vault-items';
import { toggleCapability, useAvailableCapabilities } from './agent-identity';

/** An empty list among three: one quiet line, so all three stay in view. */
function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}

type Connector = Awaited<ReturnType<typeof listConnectors>>['connectors'][number];

/**
 * How the agent reaches an account: shared with the agent, open to everyone,
 * or the viewer's private one (their own private sessions only). Null: it does not.
 * `asViewer` (My Kortix): it acts as the person, so it reaches every shared
 * account they may use, themselves or through a group (`usable`). Pure.
 */
export function accountReach(connection: Connection, serviceAccountId: string | null, viewerId: string | null, asViewer = false): 'agent' | 'everyone' | 'private' | null {
  if (connection.status !== 'active') return null;
  if (connection.owner_type === 'member') return viewerId !== null && connection.owner_id === viewerId ? 'private' : null;
  if (connection.owner_type !== 'project') return null;
  if (connectionSharedWithEveryone(connection)) return 'everyone';
  if (asViewer) return connection.usable === false ? null : 'agent';
  const shared = (connection.shared_with ?? []).some((share) => share.principal_type === 'agent' && share.principal_id === serviceAccountId);
  return shared ? 'agent' : null;
}

/** The vault the agent uses when it names none: made for it, tagged with its service account. Pure. */
export function ownVault(vaults: readonly Connection[], serviceAccountId: string | null): Connection | null {
  if (!serviceAccountId) return null;
  return vaults.find((vault) => vault.status === 'active' && vault.metadata?.vault_agent_service_account === serviceAccountId) ?? null;
}

/**
 * The browser accounts the agent runs as: the ones it was given
 * (`given`, its access rows), else every one its sharing reaches. Pure.
 */
export function agentBrowserAccounts(
  accounts: readonly Connection[],
  given: readonly string[] | null,
  serviceAccountId: string | null,
  viewerId: string | null,
  asViewer = false,
): Array<{ connection: Connection; onlyYou: boolean }> {
  return accounts.flatMap((connection) => {
    const reach = accountReach(connection, serviceAccountId, viewerId, asViewer);
    if (given ? !given.includes(connection.connection_id) : reach === null) return [];
    return [{ connection, onlyYou: reach === 'private' }];
  });
}

/** A list's heading: its name, Add, and the switch. */
function SectionHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <Label>{title}</Label>
      <div className="flex shrink-0 items-center gap-3">{children}</div>
    </div>
  );
}

const ListSkeleton = () => (
  <SettingsListSkeleton rows={2} line control={<SkeletonButton />} className="sm:mx-0" />
);

export function AgentBrowser({
  projectId,
  bot,
  agentName,
  agentLabel,
  builtin,
}: {
  projectId: string;
  bot: Bot;
  agentName: string;
  agentLabel: string;
  builtin: boolean;
}) {
  const t = useTranslations('agentSettings.browser');
  const queryClient = useQueryClient();
  const viewerId = useUiViewer()?.id ?? null;
  const accountId = useProjectAccountId(projectId);
  const canShare = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const { available, loading } = useAvailableCapabilities(projectId);
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const connections = useQuery({ queryKey: ['connections', projectId], queryFn: () => listConnections(projectId), staleTime: 30_000 });
  const identities = useProjectAgentIdentities(projectId, !builtin);
  const serviceAccountId = agentIdentityFor(identities.data, projectId, agentName)?.service_account_id ?? null;

  const update = useUpdateBot(projectId);
  const current = bot.capabilities ?? [];
  // Each write replaces the whole list, so one runs at a time, whichever mount started it.
  const saving =
    useIsMutating({
      predicate: (mutation) => {
        const vars = mutation.state.variables as { botId?: string; input?: Record<string, unknown> } | undefined;
        return vars?.botId === bot.bot_id && vars.input?.capabilities !== undefined;
      },
    }) > 0;
  const [addingLogin, setAddingLogin] = useState(false);
  const readOnly = !bot.access.configure;
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['connections', projectId] });
  const save = (capability: BotCapability, on: boolean) =>
    update.mutate(
      { botId: bot.bot_id, input: { capabilities: toggleCapability(current, capability, on) } },
      {
        // Turning the vault on makes it: the lists read it back.
        onSuccess: () => {
          refresh();
          void queryClient.invalidateQueries({ queryKey: projectAgentIdentitiesQueryKey(projectId) });
        },
        onError: (error) => errorToast(error instanceof Error ? error.message : t('failed')),
      },
    );
  /** Add login on an agent with no vault: saving its list makes the vault, then the login dialog opens. */
  const addFirstLogin = () => {
    setAddingLogin(true);
    update.mutate(
      { botId: bot.bot_id, input: { capabilities: toggleCapability(current, 'vault', true) } },
      {
        onSuccess: async () => {
          // Its service account can be as new as the vault: read both back.
          const [agents, accounts] = await Promise.all([identities.refetch(), connections.refetch()]);
          const id = agentIdentityFor(agents.data, projectId, agentName)?.service_account_id ?? null;
          if (ownVault(accounts.data?.connections ?? [], id)) return;
          setAddingLogin(false);
          errorToast(t('vault.failed'));
        },
        onError: (error) => {
          setAddingLogin(false);
          errorToast(error instanceof Error ? error.message : t('vault.failed'));
        },
      },
    );
  };

  const failed = connectors.isError || connections.isError || identities.isError;
  if (failed) {
    return (
      <ErrorState
        size="sm"
        title={t('loadFailed')}
        action={
          <Button
            variant="outline"
            onClick={() => {
              for (const query of [connectors, connections, identities]) if (query.isError) void query.refetch();
            }}
          >
            {t('retry')}
          </Button>
        }
      />
    );
  }
  const pending = loading || connectors.isPending || connections.isPending || (!builtin && identities.isPending);
  if (pending) {
    return (
      <div className="space-y-10">
        <SkeletonText className="text-sm" barClassName="w-80 max-w-full" />
        <ListSkeleton />
        <ListSkeleton />
      </div>
    );
  }

  const rowsOf = (is: (slug: string) => boolean) => connections.data.connections.filter((row) => is(row.connector_alias));
  const connectorOf = (is: (slug: string) => boolean) => connectors.data.connectors.find((entry) => is(entry.slug)) ?? null;
  /** The shared accounts the agent reaches; for My Kortix also the person's own. */
  const reached = (rows: readonly Connection[]) =>
    rows.filter((row) => {
      const reach = accountReach(row, serviceAccountId, viewerId, builtin);
      return row.usable !== false && (reach === 'agent' || reach === 'everyone' || (builtin && reach === 'private'));
    });

  /** One list: off, missing its connector, or the list itself. */
  const section = (
    capability: BotCapability,
    is: (slug: string) => boolean,
    list: (connector: Connector, control: ReactNode) => ReactNode,
  ): ReactNode => {
    if (!available.includes(capability)) return null;
    const title = t(`${capability}.title`);
    const on = current.includes(capability);
    const control = (
      <Switch
        aria-label={title}
        checked={on}
        disabled={readOnly || saving}
        onCheckedChange={(next) => save(capability, next)}
        data-testid={`agent-browser-switch-${capability}`}
      />
    );
    const connector = connectorOf(is);
    if (on && connector) return list(connector, control);
    return (
      <section className="space-y-3" data-testid={`agent-browser-${capability}`}>
        <SectionHead title={title}>{control}</SectionHead>
        <p className="text-muted-foreground text-sm text-pretty">
          {on
            ? t.rich('notInstalled', {
                link: (chunks) => (
                  <Link href={connectorsHref(projectId)} className="text-foreground underline underline-offset-2">
                    {chunks}
                  </Link>
                ),
              })
            : t('off', { name: agentLabel })}
        </p>
      </section>
    );
  };

  return (
    <div className="space-y-10" data-testid="agent-browser">
      <p className="text-muted-foreground text-sm text-pretty">{t(builtin ? 'accessOwn' : 'access', { name: agentLabel })}</p>
      {section('browser', isKortixBrowser, (connector, control) => (
        <BrowsersSection
          projectId={projectId}
          agentName={agentName}
          agentLabel={agentLabel}
          slug={connector.slug}
          accounts={rowsOf(isKortixBrowser)}
          serviceAccountId={serviceAccountId}
          viewerId={viewerId}
          canShare={canShare}
          builtin={builtin}
          control={control}
          onChanged={refresh}
        />
      ))}
      {section('vault', isKortixVault, (connector, control) => {
        const rows = rowsOf(isKortixVault);
        const own = ownVault(rows, serviceAccountId);
        const usable = reached(rows);
        // The agent's own vault first: it is the one it uses when it names none.
        const vaults = own && own.usable !== false ? [own, ...usable.filter((row) => row !== own)] : usable;
        if (builtin ? vaults.length > 0 : own && own.usable !== false) {
          return (
            <VaultItemsSection
              projectId={projectId}
              slug={connector.slug}
              vaults={vaults}
              title={t('vault.title')}
              emptyText={t('vault.empty')}
              control={control}
              startAdding={addingLogin}
            />
          );
        }
        return (
          <section className="space-y-3" data-testid="agent-browser-vault">
            <SectionHead title={t('vault.title')}>
              {!builtin && !own && canShare && !readOnly ? (
                <Button variant="outline" disabled={saving} onClick={addFirstLogin} data-testid="agent-browser-vault-setup">
                  {addingLogin ? <Loading /> : <PlusIcon />}
                  {t('vault.add')}
                </Button>
              ) : null}
              {control}
            </SectionHead>
            <EmptyLine>
              {t(builtin || (canShare && !own) ? 'vault.empty' : 'hidden')}
              {builtin ? <> {t('vault.emptyOwn')}</> : canShare && !own ? null : <> {t('needsAdmin')}</>}
            </EmptyLine>
          </section>
        );
      })}
      {section('payments', isKortixPayments, (connector, control) => (
        <CardsSection
          projectId={projectId}
          connector={connector}
          wallets={reached(rowsOf(isKortixPayments))}
          agentLabel={agentLabel}
          serviceAccountId={serviceAccountId}
          viewerId={viewerId}
          builtin={builtin}
          canAdd={builtin || (canShare && serviceAccountId !== null)}
          control={control}
          onChanged={refresh}
        />
      ))}
      {available.includes('browser') && current.includes('browser') ? (
        <Disclosure className="group/defaults space-y-3">
          <DisclosureTrigger>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex items-center gap-1.5 rounded-md text-sm focus-visible:ring-2 focus-visible:outline-none"
              data-testid="agent-browser-defaults"
            >
              <CaretRightIcon aria-hidden className="size-3.5 shrink-0 group-data-[state=open]/defaults:rotate-90" />
              {t('defaults')}
            </button>
          </DisclosureTrigger>
          <DisclosureContent>
            <div className="space-y-4">
              <p className="text-muted-foreground text-xs text-pretty">{t('defaultsShared')}</p>
              <WorkspaceBrowserDefaults projectId={projectId} bare />
            </div>
          </DisclosureContent>
        </Disclosure>
      ) : null}
    </div>
  );
}

/** The website sign-ins the agent uses: add one, sign in again, change its settings, remove it. */
function BrowsersSection({
  projectId,
  agentName,
  agentLabel,
  slug,
  accounts,
  serviceAccountId,
  viewerId,
  canShare,
  builtin,
  control,
  onChanged,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  slug: string;
  accounts: readonly Connection[];
  serviceAccountId: string | null;
  viewerId: string | null;
  canShare: boolean;
  builtin: boolean;
  control: ReactNode;
  onChanged: () => void;
}) {
  const t = useTranslations('agentSettings.browser');
  const tPages = useTranslations('connectorPages');
  const browsers = useBrowserAccountsByConnection(projectId, true);
  // A person without the right to read it still sees what the sharing reaches.
  const access = useAgentConnectorAccess(projectId, agentName);
  const saveAccess = useSaveConnectorAccess(projectId);
  const remove = useRemoveBrowserAccount(projectId);
  const [target, setTarget] = useState<BrowserAccountDialogTarget | null>(null);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);

  const cell = access.data?.connectors.find((entry) => entry.slug === slug);
  // Given accounts narrow the agent to them: a new one must join the list.
  const given = cell?.source === 'access' ? cell.accounts : null;
  const rows = agentBrowserAccounts(accounts, given?.map((account) => account.connection_id) ?? null, serviceAccountId, viewerId, builtin);
  const settings = settingsId ? browsers.byId.get(settingsId) : undefined;
  const refresh = () => {
    onChanged();
    void browsers.query.refetch();
  };
  const onConnected = (account: BrowserAccount) => {
    if (!given || given.some((entry) => entry.connection_id === account.connection_id)) return;
    saveAccess.mutate(
      {
        agent: agentName,
        slug,
        accounts: [
          ...given.map((entry) => ({ connection_id: entry.connection_id, policy_set: entry.policy_set, default: entry.default })),
          { connection_id: account.connection_id, policy_set: null, default: false },
        ],
      },
      { onError: (error: Error) => errorToast(error.message || t('giveFailed', { name: agentLabel })) },
    );
  };

  return (
    <section className="space-y-3" data-testid="agent-browser-browser">
      <div className="space-y-1">
        <SectionHead title={t('browser.title')}>
          <Button variant="outline" onClick={() => setTarget({ kind: 'add' })} disabled={browsers.query.isPending} data-testid="agent-browser-add">
            <PlusIcon />
            {t('browser.add')}
          </Button>
          {control}
        </SectionHead>
        <p className="text-muted-foreground text-xs text-pretty">{t('browser.hint')}</p>
      </div>
      {browsers.query.isPending || access.isLoading ? (
        <ListSkeleton />
      ) : browsers.query.isError ? (
        <ErrorState
          size="sm"
          title={t('loadFailed')}
          action={
            <Button variant="outline" onClick={() => void browsers.query.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      ) : rows.length === 0 ? (
        <EmptyLine>{t(builtin || canShare ? 'browser.empty' : 'hidden')}</EmptyLine>
      ) : (
        <ul className="bg-popover divide-border divide-y rounded-lg border">
          {rows.map(({ connection, onlyYou }) => {
            const account = browsers.byId.get(connection.connection_id);
            const busy = account?.in_use?.by === 'agent';
            return (
              <li key={connection.connection_id} className="flex items-center gap-3 px-4 py-3" data-testid="agent-browser-account">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium">{connection.label}</span>
                    {onlyYou && !builtin ? <Badge variant="secondary">{t('browser.onlyYou')}</Badge> : null}
                  </span>
                  <span className="text-muted-foreground block truncate text-xs">
                    <BrowserAccountMeta account={account} />
                  </span>
                </div>
                {account && browserAccountNeedsSignIn(account) && !busy ? (
                  <Button variant="secondary" onClick={() => setTarget({ kind: 'reconnect', account })}>
                    {t('browser.signIn')}
                  </Button>
                ) : null}
                {account ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" aria-label={t('browser.manage', { label: connection.label })}>
                        <DotsThreeIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {account.state === 'connected' && !busy ? (
                        <DropdownMenuItem onClick={() => setTarget({ kind: 'reconnect', account })}>
                          <SignInIcon />
                          {t('browser.signInAgain')}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onClick={() => setSettingsId(connection.connection_id)}>
                        <GearSixIcon />
                        {tPages('browserAccountsSettings')}
                      </DropdownMenuItem>
                      {onlyYou || canShare ? (
                        <DropdownMenuItem variant="destructive" onClick={() => setRemoving(connection)}>
                          <TrashIcon />
                          {t('browser.remove')}
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {target ? (
        <BrowserAccountDialog
          key={target.kind === 'add' ? 'add' : `reconnect:${target.account.connection_id}`}
          projectId={projectId}
          target={target}
          countries={browsers.countries}
          regions={browsers.regions}
          defaults={browsers.defaults}
          canShare={canShare}
          onConnected={onConnected}
          onClose={() => {
            setTarget(null);
            refresh();
          }}
        />
      ) : null}
      {settings ? (
        <BrowserAccountSettingsDialog
          key={settings.connection_id}
          projectId={projectId}
          account={settings}
          countries={browsers.countries}
          regions={browsers.regions}
          onClose={() => {
            setSettingsId(null);
            void browsers.query.refetch();
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t('browser.removeTitle', { label: removing?.label ?? '' })}
        // Every agent that shares the account loses it, not only this one.
        description={tPages('browserAccountsRemoveDescription')}
        confirmLabel={t('browser.remove')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={() =>
          removing &&
          remove.mutate(removing.connection_id, {
            onSuccess: () => {
              successToast(tPages('browserAccountsRemoved'));
              setRemoving(null);
              refresh();
            },
            onError: (error: Error) => errorToast(error.message || t('failed')),
          })
        }
      />
    </section>
  );
}

/** The cards in the wallets the agent reaches. With no wallet yet, Add card makes one for the agent, then asks for the card. */
function CardsSection({
  projectId,
  connector,
  wallets,
  agentLabel,
  serviceAccountId,
  viewerId,
  builtin,
  canAdd,
  control,
  onChanged,
}: {
  projectId: string;
  connector: Connector;
  wallets: readonly Connection[];
  agentLabel: string;
  serviceAccountId: string | null;
  viewerId: string | null;
  builtin: boolean;
  canAdd: boolean;
  control: ReactNode;
  onChanged: () => void;
}) {
  const t = useTranslations('agentSettings.browser');
  const [adding, setAdding] = useState(false);
  const add = useAddAccount({
    projectId,
    connector,
    displayName: agentLabel,
    onAdded: onChanged,
    // Kortix makes a wallet's credential itself: there is nothing to type.
    onCredential: onChanged,
  });
  if (wallets.length > 0) {
    return (
      <PaymentCardsSection
        projectId={projectId}
        slug={connector.slug}
        wallets={wallets}
        title={t('payments.title')}
        emptyText={t('payments.empty')}
        control={control}
        startAdding={adding}
      />
    );
  }
  return (
    <section className="space-y-3" data-testid="agent-browser-payments">
      <SectionHead title={t('payments.title')}>
        {canAdd ? (
          <Button
            variant="outline"
            disabled={add.pending}
            data-testid="agent-browser-card-add"
            onClick={() => {
              setAdding(true);
              add.submit({
                label: add.proposedLabel(),
                audience: builtin ? 'private' : 'members',
                picked: {
                  memberIds: viewerId && !builtin ? [viewerId] : [],
                  groupIds: [],
                  ...(serviceAccountId && !builtin ? { agentIds: [serviceAccountId] } : {}),
                },
              });
            }}
          >
            {add.pending ? <Loading /> : <PlusIcon />}
            {t('payments.add')}
          </Button>
        ) : null}
        {control}
      </SectionHead>
      <EmptyLine>
        {t(canAdd ? 'payments.empty' : 'hidden')}
        {canAdd ? null : <> {t('needsAdmin')}</>}
      </EmptyLine>
    </section>
  );
}
