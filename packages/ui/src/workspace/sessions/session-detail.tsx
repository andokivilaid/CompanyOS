'use client';

import { Copy } from '../../icons/copy';
import { uiRoutes } from '../../lib/routes';
import { AgentInlineMark, agentDisplayName } from '../../internal/components/agent-mark';
import { Button } from '../../primitives/button';
import {
  Alert as BannerAlert,
  AlertTitle as BannerAlertTitle,
  AlertDescription as BannerAlertDescription,
  AlertMedia as BannerAlertMedia,
} from '../../primitives/alert';
import { UserAvatar } from '../../primitives/user-avatar';
import { useUiViewer } from '../../providers/ui-provider';
import { runtimeSessionsOf, type ProjectSession } from '@kortix/sdk';
import {
  ChatTeardropTextIcon,
  CheckIcon,
  WarningIcon,
} from '@phosphor-icons/react';
import { useState, type ReactNode } from 'react';
import { useTranslations } from '../../i18n';
import { UiLink as Link } from '../../providers/ui-provider';
import { sessionSource } from '../../session/actions/session-label';
import { SOURCE_ICONS } from '../sidebar/session-source-icons';
import { visibleSessionLabels } from '../sidebar/modal/session-labels';
import { SESSION_ACCESS_ICONS } from '../sidebar/session-filter-menu';

import { sessionAccessMeta, sessionOwnerLabel } from './project-sessions-helpers';
import { SessionLabelBadges } from './session-label-badges';
import { sessionAccessKind } from './session-owner-filters';

function CopyableMonoValue({ value, copyLabel }: { value: string; copyLabel: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard?.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="inline-flex max-w-full items-center gap-1.5">
      <span className="text-foreground truncate font-mono text-xs tabular-nums" title={value}>
        {value}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-3 pointer-coarse:after:-inset-y-0.5"
        aria-label={copyLabel}
        onClick={copy}
      >
        {copied ? <CheckIcon /> : <Copy />}
      </Button>
    </span>
  );
}

function DetailItem({
  label,
  narrowOnly = false,
  children,
}: {
  label: string;
  /** Already a column of the row on wide screens. */
  narrowOnly?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={
        narrowOnly
          ? 'flex min-h-7 min-w-0 items-center gap-3 @3xl/sessions:hidden'
          : 'flex min-h-7 min-w-0 items-center gap-3'
      }
    >
      <dt className="text-muted-foreground w-28 shrink-0 text-xs">{label}</dt>
      <dd className="text-foreground flex min-w-0 items-center gap-1.5 text-xs">{children}</dd>
    </div>
  );
}

/** What the row cannot show: when it started, and the IDs to copy. */
export function SessionDetail({
  projectId,
  session,
  formatted,
}: {
  projectId: string;
  session: ProjectSession;
  formatted: { created: string; deleted: string | null };
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSessions = useTranslations('workspaceSessions');
  const tCopy = useTranslations('commandPalette');
  const tFilter = useTranslations('sidebar.filter');
  const tGit = useTranslations('settings.git');
  const user = useUiViewer();

  const access = sessionAccessMeta(session, tI18nComplete);
  const source = sessionSource(session, tI18nComplete);
  const SourceIcon = source.kind === 'chat' ? ChatTeardropTextIcon : SOURCE_ICONS[source.kind];
  const accessKind = sessionAccessKind(session);
  const AccessIcon = SESSION_ACCESS_ICONS[accessKind];
  const accessLabel = tFilter(`accessValue.${accessKind}`);
  const ownerName = sessionOwnerLabel(session, tI18nComplete);
  const isViewer = session.is_owner === true;
  const metadataName = user?.metadata?.full_name ?? user?.metadata?.name;
  const metadataAvatar = user?.metadata?.avatar_url;
  const agentSlug = session.agent_name || null;
  const href = uiRoutes().session(projectId, session.session_id);

  const labels = visibleSessionLabels(session.labels);
  const conversations = runtimeSessionsOf(session);
  const archivedCount = conversations.filter((item) => item.archived_at).length;

  const techItems: Array<{ label: string; value: string; copyable?: boolean }> = [
    { label: tI18nComplete.raw('textcb9ac5c561da'), value: session.session_id, copyable: true },
  ];
  if (session.runtime_session_id) {
    techItems.push({ label: tSessions('conversationId'), value: session.runtime_session_id, copyable: true });
  }
  if (session.created_by) {
    techItems.push({ label: tSessions('ownerId'), value: session.created_by, copyable: true });
  }
  if (session.branch_name && session.branch_name !== session.session_id) {
    techItems.push({ label: tI18nComplete.raw('text52656e8104ee'), value: session.branch_name, copyable: true });
  }
  if (session.base_ref) techItems.push({ label: tGit('baseBranch'), value: session.base_ref });
  if (conversations.length > 0) {
    techItems.push({
      label: tI18nComplete.raw('text1d432f58690c'),
      value: archivedCount > 0
        ? tSessions('conversationCountWithArchived', { count: conversations.length, archived: archivedCount })
        : String(conversations.length),
    });
  }

  return (
    <div className="space-y-3 pt-1 pr-2 pb-3 pl-18.5 @max-lg/sessions:pl-9">
      <div className="flex flex-col items-start gap-3 @3xl/sessions:flex-row @3xl/sessions:gap-6">
        <dl className="grid w-full min-w-0 flex-1">
          <DetailItem label={tI18nComplete.raw('text11b39c93777e')} narrowOnly>
            {agentSlug ? (
              <>
                <AgentInlineMark slug={agentSlug} size={14} known />
                <span className="truncate">{agentDisplayName(agentSlug)}</span>
              </>
            ) : (
              <span className="text-muted-foreground">{tI18nComplete.raw('text21b111cbfe6e')}</span>
            )}
          </DetailItem>
          <DetailItem label={tI18nComplete.raw('text4b1b8aa3608a')} narrowOnly>
            <UserAvatar
              size="xs"
              name={isViewer && typeof metadataName === 'string' ? metadataName : ownerName}
              email={isViewer ? (user?.email ?? '') : (session.owner_email ?? '')}
              avatarUrl={
                session.owner_avatar_url ??
                (isViewer && typeof metadataAvatar === 'string' ? metadataAvatar : null)
              }
            />
            <span className="truncate">{ownerName}</span>
          </DetailItem>
          <DetailItem label={tI18nComplete.raw('text0e570ca6fabe')} narrowOnly>
            <SourceIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="truncate">
              {source.triggerSlug ? `${source.label} · ${source.triggerSlug}` : source.label}
            </span>
          </DetailItem>
          <DetailItem label={tI18nComplete.raw('textec5ba0abb717')} narrowOnly>
            <AccessIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="truncate">{accessLabel}</span>
          </DetailItem>
          {session.trigger_readers?.agents.length ? (
            <DetailItem label={tSessions('agentReaders')}>
              <span className="truncate">{session.trigger_readers.agents.map((agent) => agentDisplayName(agent)).join(', ')}</span>
            </DetailItem>
          ) : null}
          <DetailItem label={tI18nComplete.raw('textd70b9e24bca2')}>
            <span className="truncate tabular-nums">{formatted.created}</span>
          </DetailItem>
          {techItems.map((item) => (
            <DetailItem key={item.label} label={item.label}>
              {item.copyable ? (
                <CopyableMonoValue value={item.value} copyLabel={tCopy('copyAction', { label: item.label })} />
              ) : (
                <span className="truncate">{item.value}</span>
              )}
            </DetailItem>
          ))}
          {labels.length > 0 ? (
            <DetailItem label={tFilter('labels')} narrowOnly={labels.length <= 2}>
              <SessionLabelBadges session={session} max={6} className="flex-wrap" />
            </DetailItem>
          ) : null}
        </dl>
        {access.canOpen ? (
          <Button variant="outline" asChild className="shrink-0 relative pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-2">
            <Link href={href}>{tI18nComplete.raw('textb205bb47f81a')}</Link>
          </Button>
        ) : null}
      </div>

      {session.error ? (
        <BannerAlert variant="destructive">
          <BannerAlertMedia>
            <WarningIcon />
          </BannerAlertMedia>
          <BannerAlertTitle>{tI18nComplete.raw('text650e4f3bbda1')}</BannerAlertTitle>
          <BannerAlertDescription>
            <span className="wrap-break-word">{session.error}</span>
          </BannerAlertDescription>
        </BannerAlert>
      ) : null}

      {session.deleted_at ? (
        <BannerAlert variant="default">
          <BannerAlertTitle>{tI18nComplete.raw('textfdb73b4a48f2')}</BannerAlertTitle>
          <BannerAlertDescription>
            <span>
              {tI18nComplete.raw('textb48ff39c2e0f')}{' '}
              {formatted.deleted ?? tI18nComplete.raw('texted8aa125a36b')}
              {session.deleted_by ? ` ${tSessions('deletedBy', { name: session.deleted_by })}` : ''}
              {tI18nComplete.raw('text78a10fea0bef')}
            </span>
          </BannerAlertDescription>
        </BannerAlert>
      ) : session.can_access === false ? (
        <BannerAlert variant="default">
          <BannerAlertTitle>{tI18nComplete.raw('text4acf3c9c6c5e')}</BannerAlertTitle>
          <BannerAlertDescription>{tI18nComplete.raw('text1f5bdc1c9cf0')}</BannerAlertDescription>
        </BannerAlert>
      ) : null}
    </div>
  );
}
