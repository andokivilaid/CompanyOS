'use client';

import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import { StatusDot } from '../../../primitives/status';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { GenericTool } from '../generic-tool';
import {
  BasicTool,
  partError,
  partInput,
  partRawOutput,
  partStatus,
  ToolOutcomeContext,
  ToolRunningContext,
  ToolSurfaceContext,
  useToolIndent,
  useToolOpen,
} from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import { SolidCheckIcon } from '../../../internal/icons/solid-check-icon';
import { ToolResultCard } from '../shared/result-card';
import type { ToolProps } from '../shared/types';
import { useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { UiLink } from '../../../providers/ui-provider';
import {
  ArrowRightIcon,
  ArrowSquareOutIcon,
  CalendarDotsIcon,
  CaretRightIcon,
  ChartBarIcon,
  ChatsCircleIcon,
  GitPullRequestIcon,
  SunDimIcon,
  HandPointingIcon,
  LockKeyIcon,
  PlugIcon,
  UsersIcon,
  WarningIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useContext, useMemo } from 'react';
import { AgentChip } from '../../agents/agent-surface';
import { peerHandleLabel } from '@kortix/shared';
import { MULTI_AGENT_ICON, multiAgentBody, PeerSendRow, peerReceiverId, runningKey } from './multi-agent-tool-bodies';
import { parsePeerSend, toolCallConnectorSignIns } from '@kortix/sdk';
import { PersonActionRow, useSessionConnectRequests } from '../../prompts/session-connect-card';
import { ConnectorAppMark } from '../../../markdown/setup-links/connector-handshake';
import { parseWeeklyCron, WeekStrip } from './schedule-visual';
import { ConnectorLogo } from '../../../internal/connector-logo/connector-logo';
import {
  KORTIX_PLATFORM_TOOLS,
  isReadAction,
  kortixCardTool,
  kortixPlatformTool,
  multiAgentTool,
  parseKortixToolResult,
  type KortixCardChange,
  type KortixCardLink,
  type KortixCardRow,
  type KortixCardStatus,
  type KortixPlatformTool,
  type KortixToolError,
} from './kortix-tool-card';
import { AgentIcon } from '../../../icons';

/**
 * The card of a My Kortix platform tool (`kortix_agents`, `kortix_sessions`, …).
 *
 * The tool returns one `KortixToolResult` (`packages/api-contract/src/kortix-tool-card.ts`),
 * and the person reads its `card`: a headline, a status mark, the rows it found,
 * the settings it changed, and the links to open. The model reads `data` and
 * `error.message`; this card never shows either, not even folded: they are
 * instructions and JSON written for the model.
 *
 * A refused action is not a failure: Kortix's permission check worked, and a
 * person can grant the permission. It reads as "Needs a permission" with the
 * people who can grant it (color.md: a refusal by design takes `kortix-orange`).
 *
 * The multi-agent tools (`send_message`, `list_agents`, `task_*`) draw a richer
 * body from the result's `data` (`multi-agent-tool-bodies.tsx`): the message and
 * whether it arrived, the agents with their state, the tasks with owner and
 * blockers.
 *
 * A result that does not parse renders as the generic tool card.
 */

type ObjectKey = 'agents' | 'sessions' | 'schedules' | 'connectors' | 'people' | 'access' | 'usage' | 'changeRequests' | 'memory';

const TOOL_META: Record<KortixPlatformTool, { icon: Icon; object: ObjectKey }> = {
  kortix_agents: { icon: AgentIcon, object: 'agents' },
  kortix_sessions: { icon: ChatsCircleIcon, object: 'sessions' },
  kortix_schedules: { icon: CalendarDotsIcon, object: 'schedules' },
  kortix_connectors: { icon: PlugIcon, object: 'connectors' },
  kortix_people: { icon: UsersIcon, object: 'people' },
  kortix_access: { icon: LockKeyIcon, object: 'access' },
  kortix_usage: { icon: ChartBarIcon, object: 'usage' },
  kortix_change_requests: { icon: GitPullRequestIcon, object: 'changeRequests' },
  kortix_memory: { icon: SunDimIcon, object: 'memory' },
};

/** Row badge words that name a state with a hue (color.md status table). Any other word stays neutral. */
const SUCCESS_WORDS = new Set(['running', 'active', 'connected', 'enabled', 'done', 'live', 'merged', 'on']);
const ATTENTION_WORDS = new Set(['paused', 'held', 'expired', 'not signed in', 'disconnected', 'needs you']);

function badgeVariant(badge: string): 'success' | 'warning' | 'muted' {
  const word = badge.toLowerCase();
  if (SUCCESS_WORDS.has(word)) return 'success';
  if (ATTENTION_WORDS.has(word)) return 'warning';
  return 'muted';
}

/** The card's state at the row's right edge. The glyph carries the hue; the word is for a screen reader. */
function StatusMark({ status }: { status: KortixCardStatus }) {
  const t = useTranslations('tools.kortixAction.status');
  const glyph =
    status === 'done' ? (
      // Done is a resting state: meta ink, never green (green means running).
      <SolidCheckIcon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
    ) : status === 'running' ? (
      // The thing the tool started runs on (a session). No spinner: the call itself is over.
      <StatusDot tone="success" />
    ) : status === 'needs_you' ? (
      <HandPointingIcon weight="fill" aria-hidden className="text-kortix-yellow size-3.5 shrink-0" />
    ) : status === 'denied' ? (
      <LockKeyIcon weight="fill" aria-hidden className="text-kortix-orange size-3.5 shrink-0" />
    ) : (
      <WarningIcon weight="fill" aria-hidden className="text-kortix-red size-3.5 shrink-0" />
    );
  const label = { done: t('done'), running: t('running'), needs_you: t('needsYou'), denied: t('denied'), error: t('error') }[status];
  return (
    <span className="ml-auto flex shrink-0 items-center pl-1">
      {glyph}
      <span className="sr-only">{label}</span>
    </span>
  );
}

/** The row's words stay ink; the status mark at the right edge carries the hue. */
function CardTrigger({
  title,
  subtitle,
  live,
  status,
}: {
  title: string;
  subtitle?: string;
  live: boolean;
  status?: KortixCardStatus;
}) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-sm">
      {live ? (
        <TextShimmer duration={1} spread={2} className="min-w-0 truncate text-sm">
          {title}
        </TextShimmer>
      ) : (
        <span className="text-foreground min-w-0 truncate">{title}</span>
      )}
      {subtitle && (
        <span className="text-muted-foreground min-w-0 flex-1 truncate" title={subtitle}>
          {subtitle}
        </span>
      )}
      {status && <StatusMark status={status} />}
    </div>
  );
}

const ROW_CLASS = 'flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-xs';

/** A schedule row's state in the leading slot: green while it runs on its own, grey once paused or held. */
const STOPPED_WORDS = new Set(['paused', 'held', 'off', 'disabled', 'stopped']);

function CardRowLine({ row, stateDot = false }: { row: KortixCardRow; stateDot?: boolean }) {
  const stopped = stateDot && !!row.badge && STOPPED_WORDS.has(row.badge.toLowerCase());
  // A row titled with an agent handle (`@pricing-scout`) is an agent: its chip, as everywhere else.
  const handle = row.title.startsWith('@') ? row.title.slice(1) : null;
  const body = (
    <>
      {stateDot && (
        <span className="flex w-3 shrink-0 items-center justify-center">
          <StatusDot tone={stopped ? 'neutral' : 'success'} />
        </span>
      )}
      {handle ? (
        <AgentChip handle={handle} name={peerHandleLabel(handle).replace(/^@/, '')} className="shrink" />
      ) : (
        <span className={cn('min-w-0 truncate font-medium', stopped ? 'text-muted-foreground' : 'text-foreground')} title={row.title}>
          {row.title}
        </span>
      )}
      {row.detail ? (
        <span className="text-muted-foreground min-w-0 flex-1 truncate" title={row.detail}>
          {row.detail}
        </span>
      ) : (
        <span className="flex-1" />
      )}
      {/* A state word keeps its hue as a badge; any other word (a role, a kind) is plain text. */}
      {row.badge &&
        (badgeVariant(row.badge) === 'muted' ? (
          <span className="text-muted-foreground shrink-0">{row.badge}</span>
        ) : (
          <Badge variant={badgeVariant(row.badge)} className="shrink-0">
            {row.badge}
          </Badge>
        ))}
      {row.href && <CaretRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />}
    </>
  );
  return row.href ? (
    <UiLink href={row.href} className={cn(ROW_CLASS, 'hover:bg-muted/40 transition-colors')}>
      {body}
    </UiLink>
  ) : (
    <div className={ROW_CLASS}>{body}</div>
  );
}

function ChangeLine({ change, plain = false }: { change: KortixCardChange; plain?: boolean }) {
  const t = useTranslations('tools.kortixAction');
  return (
    <li className={ROW_CLASS}>
      <span className="text-muted-foreground min-w-16 shrink-0">{change.field}</span>
      {change.before === null ? (
        <>
          {!plain && <Badge variant="new" className="shrink-0">
            {t('newSetting')}
          </Badge>}
          <span className="text-foreground min-w-0 truncate" title={change.after ?? ''}>
            {change.after}
          </span>
        </>
      ) : change.after === null ? (
        <>
          <span className="text-muted-foreground min-w-0 truncate line-through" title={change.before}>
            {change.before}
          </span>
          <Badge variant="muted" className="shrink-0">
            {t('removedSetting')}
          </Badge>
        </>
      ) : (
        <>
          <span className="text-muted-foreground min-w-0 truncate" title={change.before}>
            {change.before}
          </span>
          <ArrowRightIcon aria-hidden className="text-muted-foreground size-3 shrink-0" />
          <span className="text-foreground min-w-0 truncate" title={change.after}>
            {change.after}
          </span>
        </>
      )}
    </li>
  );
}

/** "Needs a permission", then who can grant it. The brand's refusal wording when the tool could not read them. */
function DeniedNotice({ error }: { error?: KortixToolError }) {
  const t = useTranslations('tools.kortixAction');
  const grantors = error?.grantors ?? [];
  return (
    <ToolResultCard bodyClassName="space-y-1.5 px-2 py-1.5 text-xs">
      <div className="text-foreground flex items-center gap-1.5 font-medium">
        <LockKeyIcon weight="fill" aria-hidden className="text-kortix-orange size-3.5 shrink-0" />
        {t('deniedTitle')}
      </div>
      {grantors.length > 0 ? (
        <div className="space-y-1">
          <div className="text-muted-foreground">{t('grantors')}</div>
          <ul className="space-y-0.5">
            {grantors.map((grantor, index) => (
              <li key={`${grantor.name}-${index}`} className="flex min-w-0 items-center gap-1.5">
                <span className="text-foreground min-w-0 truncate">{grantor.name}</span>
                {grantor.role && (
                  <>
                    <span aria-hidden className="text-muted-foreground shrink-0">
                      ·
                    </span>
                    <span className="text-muted-foreground shrink-0">{grantor.role}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-muted-foreground">{t('grantorsUnknown')}</p>
      )}
    </ToolResultCard>
  );
}

/**
 * The card's links. An absolute `https://` link (a connector sign-in) is the card's
 * primary action and opens a new tab; in-app paths stay in the app.
 */
function CardLinks({ links }: { links: KortixCardLink[] }) {
  const t = useTranslations('tools.kortixAction');
  const indent = useToolIndent();
  // In the side panel the links sit under the rows: start them on the rows' text edge.
  const panel = useContext(ToolSurfaceContext) === 'panel';
  const external = links.filter((link) => link.external);
  const internal = links.filter((link) => !link.external);
  const internalButtons = internal.map((link) => (
    <Button key={`${link.label}-${link.href}`} asChild variant="outline">
      <UiLink href={link.href}>{link.label}</UiLink>
    </Button>
  ));
  return (
    <div className={cn('flex flex-wrap items-center gap-1.5', indent && 'mt-1.5', indent, panel && 'px-2')}>
      {external.map((link) => (
        <Button key={`${link.label}-${link.href}`} asChild>
          <a href={link.href} target="_blank" rel="noopener noreferrer" title={t('opensInNewTab')}>
            {link.label}
            <ArrowSquareOutIcon aria-hidden className="size-3 shrink-0" />
          </a>
        </Button>
      ))}
      {internalButtons.length > 1 ? <ButtonGroup>{internalButtons}</ButtonGroup> : internalButtons}
    </div>
  );
}

/**
 * A connector sign-in link from `kortix_connectors connect`, drawn as the
 * Connect card the session's own sign-ins use (`PersonActionRow`): the
 * app's mark, "Connect <app>", what it unlocks, and Connect on the right. The
 * link opens the provider's sign-in in a new tab.
 */
function ConnectLinkCard({ app, subtitle, links }: { app: string; subtitle?: string; links: KortixCardLink[] }) {
  const t = useTranslations('tools.kortixAction');
  const tConnect = useTranslations('connectSignIn');
  const indent = useToolIndent();
  const panel = useContext(ToolSurfaceContext) === 'panel';
  return (
    <ul className={cn('flex flex-col gap-1', indent && 'mt-1.5', indent, panel && 'px-2')}>
      {links.map((link) => (
        <PersonActionRow
          key={`${link.label}-${link.href}`}
          testId="session-connect-row"
          mark={
            <ConnectorAppMark
              name={app}
              slug={app}
              iconUrl={`https://logos.composio.dev/api/${encodeURIComponent(app.trim().toLowerCase())}`}
              size="md"
              bare
            />
          }
          title={link.label}
          detail={subtitle ?? ''}
          done={false}
          doneLabel={tConnect('connected')}
          action={
            <Button asChild className="shrink-0">
              <a href={link.href} target="_blank" rel="noopener noreferrer" title={t('opensInNewTab')}>
                {tConnect('connect')}
                <ArrowSquareOutIcon aria-hidden />
              </a>
            </Button>
          }
        />
      ))}
    </ul>
  );
}

/** The trigger subtitle while the row is closed; open, the body says it in full. */
function SettledTrigger({
  title,
  subtitle,
  subtitleInBody,
  status,
}: {
  title: string;
  subtitle?: string;
  subtitleInBody: boolean;
  status: KortixCardStatus;
}) {
  const open = useToolOpen();
  return (
    <CardTrigger title={title} subtitle={open && subtitleInBody ? undefined : subtitle} live={false} status={status} />
  );
}

/** Kortix platform calls (agents, sessions, access, connectors). In the side panel they are the same flat rows as every other call. */
export function KortixActionTool(props: ToolProps) {
  const { call, defaultOpen, forceOpen, locked } = props;
  const t = useTranslations('tools.kortixAction');
  const tMulti = useTranslations('multiAgent.tools');
  const running = useContext(ToolRunningContext);
  const tool = kortixCardTool(call.name);
  const platform = kortixPlatformTool(call.name);
  const multi = multiAgentTool(call.name);
  const status = partStatus(call);
  const settled = status === 'completed' || status === 'error';
  const raw = status === 'error' ? (partError(call) ?? '') : partRawOutput(call);
  const result = useMemo(() => (settled ? parseKortixToolResult(raw, call.name) : null), [settled, raw, call.name]);
  // A `connect` in a session that finishes sign-ins: the Connect card under this
  // row (`SessionConnectCard`) is the way in, so the raw provider link is not
  // a second one.
  const connectCardShown =
    useSessionConnectRequests() !== null && toolCallConnectorSignIns(call).length > 0;

  if (!tool || (settled && !result)) {
    return <GenericTool call={call} defaultOpen={defaultOpen} forceOpen={forceOpen} locked={locked} />;
  }

  const ToolIcon = platform ? TOOL_META[platform].icon : MULTI_AGENT_ICON[multi!];
  // A call about one connector (connect Slack, Linear's status) leads with
  // that app's own logo: a plug says only "some app".
  const app = platform === 'kortix_connectors' ? partInput(call).app : undefined;
  const icon =
    typeof app === 'string' && app.trim() ? (
      <ConnectorLogo
        bare
        size="xs"
        className="size-4"
        source={{ slug: app, icon: `https://logos.composio.dev/api/${encodeURIComponent(app.trim().toLowerCase())}` }}
      />
    ) : (
      <ToolIcon className="size-4 shrink-0" />
    );

  if (!result) {
    const title = platform
      ? t(`running.${TOOL_META[platform].object}.${isReadAction(partInput(call).action) ? 'read' : 'change'}`)
      : tMulti(`running.${runningKey(multi!)}`);
    return (
      <BasicTool
        icon={icon}
        trigger={<CardTrigger title={title} live={running} />}
        defaultOpen={defaultOpen}
        forceOpen={forceOpen}
        locked={locked}
      />
    );
  }

  const { error } = result;
  const card = connectCardShown
    ? { ...result.card, links: result.card.links.filter((link) => !link.external) }
    : result.card;
  // `connect <app>` with a provider link and no session sign-in card: the link
  // becomes a Connect card, and the card says the subtitle the trigger would repeat.
  const input = partInput(call);
  const connectApp =
    platform === 'kortix_connectors' && input.action === 'connect' && typeof input.app === 'string' ? input.app : null;
  const connectLinks = connectApp ? card.links.filter((link) => link.external) : [];
  const otherLinks = connectLinks.length > 0 ? card.links.filter((link) => !link.external) : card.links;
  // A schedule that runs on set days at a set time: the week strip draws it,
  // so its "When" change would say it twice.
  const weekly =
    platform === 'kortix_schedules' && typeof input.cron === 'string' && !isReadAction(input.action)
      ? parseWeeklyCron(input.cron, typeof input.timezone === 'string' && input.timezone ? input.timezone : 'UTC')
      : null;
  const changes = weekly ? card.changes.filter((change) => !/^(when|schedule)$/i.test(change.field)) : card.changes;
  // A new thing's settings are all new: a NEW badge on every line says nothing.
  const plainChanges = changes.every((change) => change.before === null);
  const scheduleRows = platform === 'kortix_schedules';
  // A message to another agent is one plain row with the receiver's face, sent or not.
  if (multi === 'send_message') {
    const send = parsePeerSend(result.data);
    if (send) return <PeerSendRow send={send} receiverId={peerReceiverId(result.data)} defaultOpen={defaultOpen} forceOpen={forceOpen} locked={locked} />;
  }
  const denied = card.status === 'denied';
  // A multi-agent result draws its own body from `data`; the card's rows would say it twice.
  const rich = multi && !denied ? multiAgentBody(multi, result) : null;
  // A rich body says what the subtitle sums up: the open card shows it in full instead.
  const subtitleInBody = denied || Boolean(rich) || connectLinks.length > 0;
  const hasBody = denied || Boolean(rich) || Boolean(weekly) || card.rows.length > 0 || card.changes.length > 0 || card.links.length > 0;
  // What the person must see or act on opens itself: a refusal, a change, a sign-in link.
  const attention = denied || card.status === 'needs_you' || card.changes.length > 0 || card.links.some((link) => link.external);

  return (
    // The card names its own outcome (the status mark); the shared failure triangle would repeat it.
    <ToolOutcomeContext.Provider value="ok">
      <BasicTool
        icon={icon}
        trigger={<SettledTrigger title={card.title} subtitle={card.subtitle} subtitleInBody={subtitleInBody} status={card.status} />}
        defaultOpen={defaultOpen}
        forceOpen={forceOpen || attention}
        locked={locked}
      >
        {hasBody ? (
          <>
            {denied && <DeniedNotice error={error} />}
            {rich}
            {!rich && card.rows.length > 0 && (
              <ToolResultCard bodyClassName="py-0.5">
                <ul>
                  {card.rows.map((row, index) => (
                    <li key={`${row.title}-${index}`}>
                      <CardRowLine row={row} stateDot={scheduleRows} />
                    </li>
                  ))}
                </ul>
              </ToolResultCard>
            )}
            {(weekly || changes.length > 0) && (
              <ToolResultCard bodyClassName="py-0.5">
                {weekly && <WeekStrip schedule={weekly} />}
                {changes.length > 0 && (
                  <ul className={cn(weekly && 'border-border/60 border-t pt-0.5')}>
                    {changes.map((change, index) => (
                      <ChangeLine key={`${change.field}-${index}`} change={change} plain={plainChanges} />
                    ))}
                  </ul>
                )}
              </ToolResultCard>
            )}
            {connectLinks.length > 0 && <ConnectLinkCard app={connectApp!} subtitle={card.subtitle} links={connectLinks} />}
            {otherLinks.length > 0 && <CardLinks links={otherLinks} />}
          </>
        ) : undefined}
      </BasicTool>
    </ToolOutcomeContext.Provider>
  );
}

for (const name of KORTIX_PLATFORM_TOOLS) ToolRegistry.register(name, KortixActionTool);
// The multi-agent tools no older tool shares a name with. `task_create`, `task_list`,
// `task_get` and `task_update` register in `multi-agent-tools.tsx`, beside the older tools.
for (const name of ['send_message', 'list_agents', 'task_stop']) ToolRegistry.register(name, KortixActionTool);
