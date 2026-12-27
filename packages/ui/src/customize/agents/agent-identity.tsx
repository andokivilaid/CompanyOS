'use client';

/**
 * An agent's Identity: how people reach it. One row each for its email
 * address, its phone number and Slack: what it has now, and one action. An
 * inbox and a number are the agent's own (`agent_name`); a chat app is one
 * per workspace.
 *
 * With `kortix_v2_ux` on there is no Channels row: Identity also lists Teams,
 * Telegram and Discord, and the chat threads that answer as this agent. A chat
 * app opens its own page in place. Off, those stay in Channels. What
 * the agent signs in and pays with is its Browser row (`agent-browser.tsx`).
 *
 * Also here: the per-agent capability helpers that row shares, and the
 * agent's own folder (the Files row).
 */

import { BOT_CAPABILITIES, type Bot, type BotCapability, type FeatureFlagKey, listConnections } from '@kortix/sdk';
import { useFeatureFlag, useProjectAccountId, useTeamsInstall, useUpdateBot } from '@kortix/sdk/react';
import { CHANNELS, type ChannelPlatformId } from '@kortix/shared/channel-descriptors';
import { ArrowUpRightIcon, DotsThreeIcon, GearSixIcon, ListIcon, TrashIcon, UserCheckIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useRef, useState } from 'react';

import { driveFolderHref } from '../../files/drives/drive-path-param';
import { useTranslations } from '../../i18n';
import { CopyButton } from '../../internal/components/copy-button';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import { useDiscordInstall, useEmailMode, useSlackInstall, useSlackMode, useTelegramInstall } from '../../internal/hooks/channels/use-channels-installations';
import { useAddEmailInbox, useEmailInboxes, useRemoveEmailInbox } from '../../internal/hooks/channels/use-email-inboxes';
import { usePhoneNumbers, useRemovePhoneNumber } from '../../internal/hooks/channels/use-phone-numbers';
import { useTurnOnFeature } from '../../internal/hooks/use-turn-on-feature';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { useCopy } from '../../internal/hooks/use-copy';
import { cn } from '../../internal/lib/utils';
import { Copy } from '../../icons/copy';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../primitives/dropdown-menu';
import { Field, FieldDescription, FieldLabel } from '../../primitives/field';
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '../../primitives/input-group';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { SettingsRowGroup } from '../../primitives/settings-row';
import { SkeletonText } from '../../primitives/skeleton';
import { SkeletonButton } from '../shared/settings-list-skeleton';
import { Switch } from '../../primitives/switch';
import { errorToast, loadingToast, successToast } from '../../primitives/toast';
import { UiLink as Link, useUiViewer } from '../../providers/ui-provider';
import { AddEmailInboxDialog, EMAIL_CONNECTOR_SLUG, EmailSenderPolicyDialog } from '../connectors/detail/email-inboxes';
import { AddPhoneNumberDialog, PHONE_CONNECTOR_SLUG, PhoneNumberSettingsDialog } from '../connectors/detail/phone-numbers';
import { proposeAccountLabel } from '../connectors/install/install';
import { defaultSenders, senderPolicyFor, usd } from '../sections/component/email-connect-form';
import { EditorSection, EditorSectionStyleProvider, SettingRow } from '../sections/view/agent-editor-primitives';
import { connectorConnectionRows } from '../sections/view/connector-connections';
import { ChannelPlatformPane, useAgentChannelRows } from './agent-channels';
import { FolderCrumbs, FolderTile } from './folder-crumbs';

/**
 * The workspace flag each capability ships behind. The flag decides whether
 * the capability exists in the workspace; the agent's own list decides
 * whether this agent may use it. Mirrors the API's `AGENT_CAPABILITY_FLAGS`.
 */
export const BOT_CAPABILITY_FLAGS: Readonly<Record<BotCapability, FeatureFlagKey>> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
};

/**
 * The full list to write after one switch, in `BOT_CAPABILITIES` order. The
 * agent's current list (`bot.capabilities`) is what it may use now: its own
 * list, or every capability whose workspace flag is on while it follows the
 * workspace. The first switch therefore turns "follows the workspace" into an
 * own list that differs by that one capability. Pure.
 */
export function toggleCapability(current: readonly BotCapability[], capability: BotCapability, on: boolean): BotCapability[] {
  const next = new Set(current);
  if (on) next.add(capability);
  else next.delete(capability);
  return BOT_CAPABILITIES.filter((entry) => next.has(entry));
}

/** The capabilities whose workspace flag is on, in `BOT_CAPABILITIES` order. Hooks in a fixed order, one per capability. */
export function useAvailableCapabilities(projectId: string): { available: BotCapability[]; loading: boolean } {
  const flags = {
    vault: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.vault),
    payments: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.payments),
    browser: useFeatureFlag(projectId, BOT_CAPABILITY_FLAGS.browser),
  } satisfies Record<BotCapability, { enabled: boolean; isLoading: boolean }>;
  return {
    available: BOT_CAPABILITIES.filter((capability) => flags[capability].enabled),
    loading: BOT_CAPABILITIES.some((capability) => flags[capability].isLoading),
  };
}

/** 0 to 9999, each as likely: a 14-bit Web Crypto draw, repeated until it fits. `getRandomValues` also works over plain http. */
function randomDigits(): number {
  let draw: number;
  do draw = crypto.getRandomValues(new Uint16Array(1))[0] & 0x3fff;
  while (draw >= 10_000);
  return draw;
}

/** The name before the @ a new address starts from: the agent's name and four digits, so it is almost always free. */
export function proposedUsername(agentName: string, digits = randomDigits()): string {
  const base = agentName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30).replace(/^-+|-+$/g, '');
  return `${base || 'agent'}-${String(digits).padStart(4, '0')}`;
}

/** One way to reach the agent: its logo, its name, what it has now, one action. Pure markup. */
export function ContactRow({
  platform,
  value,
  children,
}: {
  platform: ChannelPlatformId;
  /** The address, number or workspace; null: not set up. Undefined: still loading. */
  value: ReactNode | null | undefined;
  children?: ReactNode;
}) {
  const t = useTranslations('agentSettings.identity');
  return (
    <SettingRow
      inline
      testId={`agent-identity-${platform}`}
      icon={<ConnectorLogo source={{ slug: `native:${platform}`, platform, domain: CHANNELS[platform].catalog.domain }} size="lg" muted />}
      label={CHANNELS[platform].label}
      help={
        value === undefined ? (
          <SkeletonText barClassName="w-20" />
        ) : typeof value === 'string' || value === null ? (
          <span className="block truncate">{value ?? t('notSetUp')}</span>
        ) : (
          value
        )
      }
    >
      {value === undefined ? <SkeletonButton /> : children}
    </SettingRow>
  );
}

/** The addresses or numbers people reach the agent at, a line each: the text, then its copy button. A long one shortens, its button stays. */
function CopyLines({ values, label }: { values: readonly string[]; label: string }) {
  return values.map((value) => (
    <span key={value} className="flex min-w-0 items-center gap-1">
      <span className="truncate">{value}</span>
      <CopyButton code={value} label={label} size="sm" className="text-muted-foreground -my-1 shrink-0" />
    </span>
  ));
}

/** Copies an address or a number, from the row's menu. */
function CopyItem({ value, label }: { value: string; label: string }) {
  const t = useTranslations('agentSettings.identity');
  const { copy } = useCopy({ successMessage: t('copied'), errorMessage: t('copyFailed') });
  return (
    <DropdownMenuItem onClick={() => void copy(value)}>
      <Copy />
      {label}
    </DropdownMenuItem>
  );
}

/** The quiet menu of a row that is set up. */
function ManageMenu({ label, simple, children }: { label: string; simple: boolean; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={label}>
          {simple ? <GearSixIcon /> : <DotsThreeIcon />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Identity: email, phone and the chat apps. With `kortix_v2_ux` on, email and
 * phone always show: Set up turns a channel the workspace has off on first.
 * Off, each shows while its workspace flag is on, beside Slack.
 * Setting one up here makes it answer as this agent at once.
 */
export function AgentIdentity({
  projectId,
  agentName,
  agentLabel,
  simple = false,
  onOpenChannels,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  /** The editor with `kortix_v2_ux` on: every chat app is a row here, and no card around the rows. */
  simple?: boolean;
  /** Flag off: the Channels row, where the chat apps are. */
  onOpenChannels: () => void;
}) {
  const t = useTranslations('agentSettings.identity');
  const tRow = useTranslations('agentSettings.nav.rows');
  const [platform, setPlatform] = useState<ChannelPlatformId | null>(null);
  // Set up on a channel the workspace had off turned it on: its row opens the set-up at once.
  const [justOn, setJustOn] = useState<'email' | 'phone' | null>(null);
  const openPage = (next: ChannelPlatformId) => {
    setJustOn(null);
    setPlatform(next);
  };
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE).allowed === true;
  const emailOn = useFeatureFlag(projectId, 'email_channel').enabled;
  const phoneOn = useFeatureFlag(projectId, 'phone_channel').enabled;
  const slack = useSlackInstall(projectId);
  const slackMode = useSlackMode(projectId);
  const slackUrl = slackMode.data?.oauth_available ? slackMode.data.install_url : null;
  const slackValue = slack.isPending
    ? undefined
    : slack.data
      ? slack.data.workspaceName
        ? t('slackShared', { workspace: slack.data.workspaceName })
        : t('slackSharedShort')
      : null;
  const setUp = (
    <Button variant="secondary" onClick={onOpenChannels}>
      {t('setUp')}
    </Button>
  );
  if (simple) {
    if (platform) {
      return <ChannelPlatformPane projectId={projectId} platform={platform} backLabel={tRow('identity')} onBack={() => setPlatform(null)} />;
    }
    return (
      <EditorSectionStyleProvider value="flush">
        <div className="space-y-10" data-testid="agent-contact-methods">
          <EditorSection title={tRow('identity')} lead>
            {emailOn ? (
              <EmailRow projectId={projectId} agentName={agentName} agentLabel={agentLabel} canWrite={canWrite} onOpenAll={() => openPage('email')} startOpen={justOn === 'email'} />
            ) : (
              <OffContactRow projectId={projectId} platform="email" canWrite={canWrite} onTurnedOn={() => setJustOn('email')} />
            )}
            {phoneOn ? (
              <PhoneRow projectId={projectId} agentName={agentName} canWrite={canWrite} onOpenAll={() => openPage('phone')} startOpen={justOn === 'phone'} />
            ) : (
              <OffContactRow projectId={projectId} platform="phone" canWrite={canWrite} onTurnedOn={() => setJustOn('phone')} />
            )}
            <ChatAppRows projectId={projectId} canWrite={canWrite} onOpen={openPage} />
          </EditorSection>
          <ChatThreads projectId={projectId} agentName={agentName} />
        </div>
      </EditorSectionStyleProvider>
    );
  }
  return (
    <EditorSectionStyleProvider value="panel">
      <SettingsRowGroup data-testid="agent-contact-methods">
        {emailOn ? <EmailRow projectId={projectId} agentName={agentName} agentLabel={agentLabel} canWrite={canWrite} /> : null}
        {phoneOn ? <PhoneRow projectId={projectId} agentName={agentName} canWrite={canWrite} /> : null}
        <ContactRow platform="slack" value={slackValue}>
          {slack.data ? (
            <Button variant="ghost" onClick={onOpenChannels}>
              {t('manage')}
            </Button>
          ) : !canWrite ? null : slackUrl ? (
            <Button asChild variant="secondary">
              <Link href={slackUrl} target="_blank" rel="noopener noreferrer">
                {t('setUp')}
              </Link>
            </Button>
          ) : (
            setUp
          )}
        </ContactRow>
      </SettingsRowGroup>
    </EditorSectionStyleProvider>
  );
}

/** Email or phone while the workspace has the channel off: Set up turns it on, then its row takes over with the set-up open. */
function OffContactRow({
  projectId,
  platform,
  canWrite,
  onTurnedOn,
}: {
  projectId: string;
  platform: 'email' | 'phone';
  canWrite: boolean;
  onTurnedOn: () => void;
}) {
  const t = useTranslations('agentSettings.identity');
  const key = platform === 'email' ? 'email_channel' : 'phone_channel';
  const loading = useFeatureFlag(projectId, key).isLoading;
  const { allowed, turnOn, pending } = useTurnOnFeature(projectId, key);
  return (
    <ContactRow platform={platform} value={loading ? undefined : null}>
      {canWrite && allowed ? (
        <Button variant="secondary" disabled={pending} aria-busy={pending} onClick={() => { onTurnedOn(); turnOn(); }}>
          {pending ? (
            <span aria-hidden className="inline-flex shrink-0">
              <SessionDotMatrix size={14} />
            </span>
          ) : null}
          {t('setUp')}
        </Button>
      ) : null}
    </ContactRow>
  );
}

/** The chat apps, one per workspace: a row each, and the app's own page behind its one action. */
function ChatAppRows({ projectId, canWrite, onOpen }: { projectId: string; canWrite: boolean; onOpen: (platform: ChannelPlatformId) => void }) {
  const t = useTranslations('agentSettings.identity');
  const slack = useSlackInstall(projectId);
  const teams = useTeamsInstall(projectId);
  const telegram = useTelegramInstall(projectId);
  const discord = useDiscordInstall(projectId);
  const apps: Array<{ platform: ChannelPlatformId; loading: boolean; connected: boolean; name: string | null | undefined }> = [
    { platform: 'slack', loading: slack.isPending, connected: !!slack.data, name: slack.data?.workspaceName },
    { platform: 'teams', loading: teams.isPending, connected: !!teams.data, name: teams.data?.teamName },
    { platform: 'telegram', loading: telegram.isPending, connected: !!telegram.data, name: telegram.data?.username ? `@${telegram.data.username}` : null },
    { platform: 'discord', loading: discord.isPending, connected: !!discord.data, name: discord.data?.guild_name },
  ];
  return apps.map(({ platform, loading, connected, name }) => (
    <ContactRow
      key={platform}
      platform={platform}
      value={loading ? undefined : !connected ? null : name ? t('slackShared', { workspace: name }) : t('slackSharedShort')}
    >
      {connected ? (
        <Button variant="ghost" size="icon" aria-label={t('manageItem', { name: CHANNELS[platform].label })} onClick={() => onOpen(platform)}>
          <GearSixIcon />
        </Button>
      ) : canWrite ? (
        <Button variant="secondary" onClick={() => onOpen(platform)}>
          {t('setUp')}
        </Button>
      ) : null}
    </ContactRow>
  ));
}

/** The chat threads that answer as this agent; nothing while there are none. */
function ChatThreads({ projectId, agentName }: { projectId: string; agentName: string }) {
  const t = useTranslations('agentChannels');
  const { threads } = useAgentChannelRows(projectId, agentName);
  if (threads.length === 0) return null;
  return (
    <EditorSection title={t('chatThreads')}>
      {threads.map((thread) => (
        <SettingRow key={thread.id} inline label={<span className="block truncate">{thread.name}</span>}>
          <span className="text-muted-foreground text-xs">{thread.detail}</span>
        </SettingRow>
      ))}
    </EditorSection>
  );
}

/** The accounts of one connector, for a free account name. */
function useAccountRows(projectId: string, slug: string) {
  const connections = useQuery({ queryKey: ['connections', projectId], queryFn: () => listConnections(projectId), staleTime: 30_000 });
  return connectorConnectionRows(connections.data?.connections, slug);
}

function EmailRow({
  projectId,
  agentName,
  agentLabel,
  canWrite,
  onOpenAll,
  startOpen = false,
}: {
  projectId: string;
  agentName: string;
  agentLabel: string;
  canWrite: boolean;
  /** The simple page: every inbox of the workspace, and adding another. */
  onOpenAll?: () => void;
  /** Opens the set-up with the row. */
  startOpen?: boolean;
}) {
  const t = useTranslations('agentSettings.identity');
  const tInboxes = useTranslations('emailInboxes');
  const channels = useAgentChannelRows(projectId, agentName);
  const inboxes = useEmailInboxes(projectId);
  const mode = useEmailMode(projectId);
  const existing = useAccountRows(projectId, EMAIL_CONNECTOR_SLUG);
  const remove = useRemoveEmailInbox();
  // Here, not in the dialog: closed while it saves, the row still knows an address is on its way.
  const add = useAddEmailInbox();
  const [dialog, setDialog] = useState<'add' | 'policy' | 'remove' | null>(startOpen ? 'add' : null);
  const close = () => setDialog(null);
  const ids = new Set(channels.email.map((row) => row.id));
  const own = (inboxes.data ?? []).filter((inbox) => ids.has(inbox.connection_id));
  const inbox = own[0] ?? null;
  const value = channels.loading ? undefined : inboxes.isError ? t('loadFailed') : inbox ? <CopyLines values={own.map((entry) => entry.email)} label={t('copyAddress')} /> : null;
  const managed = mode.data?.managed_available === true;

  return (
    <>
      <ContactRow platform="email" value={value}>
        {inboxes.isError ? (
          <Button variant="secondary" onClick={() => void inboxes.refetch()}>
            {t('retry')}
          </Button>
        ) : inbox && (onOpenAll || canWrite) ? (
          <ManageMenu label={t('manageItem', { name: inbox.email })} simple={!!onOpenAll}>
            <CopyItem value={inbox.email} label={t('copyAddress')} />
            {onOpenAll ? (
              <DropdownMenuItem onClick={onOpenAll}>
                <ListIcon />
                {t('allAddresses')}
              </DropdownMenuItem>
            ) : null}
            {canWrite ? (
              <>
                <DropdownMenuItem onClick={() => setDialog('policy')}>
                  <UserCheckIcon />
                  {tInboxes('policyMenu')}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => setDialog('remove')}>
                  <TrashIcon />
                  {t('remove')}
                </DropdownMenuItem>
              </>
            ) : null}
          </ManageMenu>
        ) : canWrite && !inbox ? (
          <Button variant="secondary" disabled={mode.isPending || add.isPending} onClick={() => setDialog('add')} data-testid="agent-identity-email-setup">
            {t('setUp')}
          </Button>
        ) : null}
      </ContactRow>
      {managed && dialog === 'add' ? (
        <EmailSetupDialog add={add} projectId={projectId} agentName={agentName} agentLabel={agentLabel} existing={existing} onClose={close} />
      ) : null}
      {!managed && mode.data ? (
        <AddEmailInboxDialog
          projectId={projectId}
          open={dialog === 'add'}
          onOpenChange={(open) => !open && close()}
          existing={existing}
          agentName={agentName}
          onAdded={close}
        />
      ) : null}
      <EmailSenderPolicyDialog projectId={projectId} inbox={inbox} open={dialog === 'policy'} onOpenChange={(open) => !open && close()} />
      <ConfirmDialog
        open={dialog === 'remove' && inbox !== null}
        onOpenChange={(open) => !open && close()}
        title={t('removeTitle', { name: inbox?.email ?? '' })}
        description={inbox ? tInboxes(inbox.created_by_kortix ? 'removeDeletes' : 'removeKeeps', { address: inbox.email }) : ''}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={() =>
          inbox &&
          remove.mutate(
            { projectId, connectionId: inbox.connection_id },
            {
              onSuccess: () => {
                successToast(tInboxes('removed'));
                close();
              },
              onError: (error: Error) => errorToast(error.message || t('failed')),
            },
          )
        }
      />
    </>
  );
}

/** One address for the agent, prefilled. Who may write to it starts narrow (the person's team, or only them). */
function EmailSetupDialog({
  add,
  projectId,
  agentName,
  agentLabel,
  existing,
  onClose,
}: {
  add: ReturnType<typeof useAddEmailInbox>;
  projectId: string;
  agentName: string;
  agentLabel: string;
  existing: ReadonlyArray<{ label: string }>;
  onClose: () => void;
}) {
  const t = useTranslations('agentSettings.identity');
  const tConnect = useTranslations('emailConnect');
  const tInboxes = useTranslations('emailInboxes');
  const mode = useEmailMode(projectId);
  const accountId = useProjectAccountId(projectId);
  const canShare = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_CONNECTIONS_MANAGE, { accountId }).allowed === true;
  const viewerEmail = useUiViewer()?.email?.trim().toLowerCase() || null;
  const [username, setUsername] = useState(() => proposedUsername(agentName));
  const [error, setError] = useState<string | null>(null);
  const price = mode.data?.managed_price;
  const senders = defaultSenders(viewerEmail);
  const tDialog = useTranslations('agentSettings.dialog');
  const request = useRef<ReturnType<typeof add.mutateAsync> | null>(null);
  const added = (inbox: { email: string }) => tInboxes('added', { address: inbox.email });

  // It closes at any time. A save that still runs goes on in a toast, which then says how it ended.
  const close = () => {
    const running = request.current;
    request.current = null;
    onClose();
    if (running) void loadingToast(tDialog('saving'), running, { success: added, showErrorToast: true }).catch(() => {});
  };

  const save = async () => {
    setError(null);
    const running = add.mutateAsync({
      projectId,
      share: canShare ? 'project' : 'me',
      label: proposeAccountLabel(agentLabel, existing.map((row) => row.label)),
      display_name: agentLabel,
      agent_name: agentName,
      username: username.trim(),
      sender_policy: senderPolicyFor(senders, { email: viewerEmail, customList: '' }),
    });
    request.current = running;
    try {
      const inbox = await running;
      if (request.current !== running) return;
      successToast(added(inbox));
      onClose();
    } catch (e) {
      if (request.current === running) setError((e instanceof Error && e.message) || t('failed'));
    } finally {
      if (request.current === running) request.current = null;
    }
  };

  return (
    <Modal open onOpenChange={(open) => !open && close()}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('emailTitle', { name: agentLabel })}</ModalTitle>
        </ModalHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (username.trim() && !add.isPending) void save();
          }}
        >
          <ModalBody className="space-y-3">
            <Field>
              <FieldLabel htmlFor="agent-email-username">{t('emailAddress')}</FieldLabel>
              <InputGroup>
                <InputGroupInput
                  id="agent-email-username"
                  value={username}
                  onChange={(event) => setUsername(event.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ''))}
                  readOnly={add.isPending}
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  className="min-w-0"
                />
                {/* The fixed end of the address, in the field: the whole address reads as one line. */}
                <InputGroupAddon align="inline-end" className="max-w-[60%] min-w-0">
                  <InputGroupText className="block truncate font-normal">
                    {`${mode.data?.managed_suffix ?? ''}@${mode.data?.managed_domain ?? '…'}`}
                  </InputGroupText>
                </InputGroupAddon>
              </InputGroup>
              <FieldDescription>
                {t(senders === 'team' ? 'emailSendersTeam' : senders === 'me' ? 'emailSendersMe' : 'emailSendersAnyone')}
                {price
                  ? ` ${tConnect('managedPrice', { inbox: usd(price.inbox_monthly_usd), email: usd(price.email_usd) })}`
                  : ''}
              </FieldDescription>
            </Field>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="outline" onClick={close}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!username.trim() || add.isPending} data-testid="agent-identity-email-save">
              {add.isPending ? (
                <span aria-hidden className="inline-flex shrink-0">
                  <SessionDotMatrix size={14} />
                </span>
              ) : null}
              {t('save')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

function PhoneRow({
  projectId,
  agentName,
  canWrite,
  onOpenAll,
  startOpen = false,
}: {
  projectId: string;
  agentName: string;
  canWrite: boolean;
  /** The simple page: every number of the workspace, and adding another. */
  onOpenAll?: () => void;
  /** Opens the set-up with the row. */
  startOpen?: boolean;
}) {
  const t = useTranslations('agentSettings.identity');
  const tNumbers = useTranslations('phoneNumbers');
  const channels = useAgentChannelRows(projectId, agentName);
  const numbers = usePhoneNumbers(projectId);
  const existing = useAccountRows(projectId, PHONE_CONNECTOR_SLUG);
  const remove = useRemovePhoneNumber();
  const [dialog, setDialog] = useState<'add' | 'settings' | 'remove' | null>(startOpen ? 'add' : null);
  const close = () => setDialog(null);
  const ids = new Set(channels.phone.map((row) => row.id));
  const own = (numbers.data?.numbers ?? []).filter((number) => ids.has(number.phone_number));
  const number = own[0] ?? null;
  const value = channels.loading ? undefined : numbers.isError ? t('loadFailed') : number ? <CopyLines values={own.map((entry) => entry.phone_number)} label={t('copyNumber')} /> : null;

  return (
    <>
      <ContactRow platform="phone" value={value}>
        {numbers.isError ? (
          <Button variant="secondary" onClick={() => void numbers.refetch()}>
            {t('retry')}
          </Button>
        ) : number && (onOpenAll || canWrite) ? (
          <ManageMenu label={t('manageItem', { name: number.phone_number })} simple={!!onOpenAll}>
            <CopyItem value={number.phone_number} label={t('copyNumber')} />
            {onOpenAll ? (
              <DropdownMenuItem onClick={onOpenAll}>
                <ListIcon />
                {t('allNumbers')}
              </DropdownMenuItem>
            ) : null}
            {canWrite ? (
              <>
                <DropdownMenuItem onClick={() => setDialog('settings')}>
                  <GearSixIcon />
                  {tNumbers('settingsMenu')}
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" onClick={() => setDialog('remove')}>
                  <TrashIcon />
                  {t('remove')}
                </DropdownMenuItem>
              </>
            ) : null}
          </ManageMenu>
        ) : canWrite && !number ? (
          <Button variant="secondary" onClick={() => setDialog('add')}>
            {t('setUp')}
          </Button>
        ) : null}
      </ContactRow>
      <AddPhoneNumberDialog
        projectId={projectId}
        open={dialog === 'add'}
        onOpenChange={(open) => !open && close()}
        existing={existing}
        managedAvailable={numbers.data?.available ?? false}
        agentName={agentName}
        onAdded={close}
      />
      <PhoneNumberSettingsDialog projectId={projectId} number={number} open={dialog === 'settings'} onOpenChange={(open) => !open && close()} />
      <ConfirmDialog
        open={dialog === 'remove' && number !== null}
        onOpenChange={(open) => !open && close()}
        title={t('removeTitle', { name: number?.phone_number ?? '' })}
        description={number ? tNumbers(number.carrier_account === 'own' ? 'removeKeeps' : 'removeReleases', { number: number.phone_number }) : ''}
        confirmLabel={t('remove')}
        confirmVariant="destructive"
        isPending={remove.isPending}
        onConfirm={() =>
          number &&
          remove.mutate(
            { projectId, connectionId: number.connection_id },
            {
              onSuccess: () => {
                successToast(tNumbers('removed'));
                close();
              },
              onError: (error: Error) => errorToast(error.message || t('failed')),
            },
          )
        }
      />
    </>
  );
}

/**
 * The agent's own Drive folder (`drive_path`, `/Agents/<slug>`): one switch
 * (`drive_enabled`, saved at once, mounted at `/drives/agent` in every session
 * the agent runs), the folder's path and "Open" (the Files page at that
 * folder). The folder and its files stay when the switch goes off; the
 * agent's sessions only stop mounting it.
 *
 * The switch is alone in the control slot and the path is a text link in the
 * description. `simple` (the editor with `kortix_v2_ux` on): the row alone, for
 * the one list of folders.
 */
export function AgentFolderRows({
  projectId,
  bot,
  readOnly = false,
  simple = false,
}: {
  projectId: string;
  bot: Bot;
  readOnly?: boolean;
  simple?: boolean;
}) {
  const t = useTranslations('agentSettings.folder');
  const update = useUpdateBot(projectId);
  const enabled = bot.drive_enabled !== false;
  const path = bot.drive_path ?? null;
  const href = path ? driveFolderHref(projectId, path) : null;
  const row = (
        <SettingRow
          inline
          icon={<FolderTile />}
          label={t('ownTitle')}
          help={
            <>
                {simple ? null : <span className="block">{t('ownHint', { name: bot.name })}</span>}
              {path && href ? (
              <Link
                href={href}
                data-testid="agent-folder-open"
                className={cn('inline-flex max-w-full items-center gap-1.5 rounded-md', !simple && 'mt-1')}
                aria-label={`${t('open')} ${path}`}
              >
                <FolderCrumbs path={path} className="hover:text-foreground" />
                <ArrowUpRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
              </Link>
            ) : null}
            </>
          }
        >
          <Switch
            aria-label={t('ownTitle')}
            checked={enabled}
            disabled={readOnly || update.isPending}
            onCheckedChange={(next) =>
              update.mutate({ botId: bot.bot_id, input: { drive_enabled: next } }, { onError: () => errorToast(t('failed')) })
            }
          />
        </SettingRow>
  );
  if (simple) return row;
  return (
    <SettingsRowGroup>
      <EditorSectionStyleProvider value="panel">{row}</EditorSectionStyleProvider>
    </SettingsRowGroup>
  );
}
