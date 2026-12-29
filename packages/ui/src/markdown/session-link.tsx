'use client';

import type { ProjectSession } from '@kortix/sdk';
import { useAllBotRuns, useFeatureFlag } from '@kortix/sdk/react';
import { ChatTeardropDotsIcon, ChatTeardropIcon } from '@phosphor-icons/react';
import { QueryClientContext } from '@tanstack/react-query';
import { useContext, type ReactElement, type ReactNode } from 'react';

import { useNearViewport } from '../hooks/use-near-viewport';
import { useLocale, useTranslations } from '../i18n';
import { relativeTime } from '../internal/lib/relative-time';
import { UNTITLED_SESSION_LABEL, getSessionDisplayTitle, sessionLastActivityAt } from '../internal/lib/session-summary';
import { cn } from '../lib/utils';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../primitives/hover-card';
import { InlineMeta } from '../primitives/inline-meta';
import Loading from '../primitives/loading';
import { useSessionIds } from '../providers/session-ids';
import { SESSION_STATUS_TRANSLATION_KEY, type SessionDisplayStatus } from '../session/actions/session-label';
import { SessionStatusMark } from '../session/list/session-status-mark';
import { linkedStatusOf, useLinkedSession } from '../session/reference/linked-session';

/**
 * Enrich a chat link to a session without changing its destination or click behavior,
 * through `ArtifactLink`'s contract: `children` gets the label (the title, for a bare URL)
 * and the lead mark: the session glyph, an empty slot while it loads (the text does not
 * move when the glyph lands), or `undefined` for a plain link (`kortix_v2_ux` off, no
 * access, no client).
 */
type SessionLinkProps = {
  href: string;
  raw: boolean;
  /** The words of the author's label, when it is plain text: a card never repeats them. */
  text?: string | null;
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

const WORK_LINK = 'underline decoration-current/50 decoration-[1px] underline-offset-4 transition-colors hover:decoration-current [overflow-wrap:anywhere]';
/** A session: the accent blue, the glyph too, over a thin underline. No chip, so a full stop sits right after it. */
export const SESSION_LINK_CLASS = cn('text-ring', WORK_LINK);
/** A change request or a pull request: the ink of the text, so its glyph's colour says its state. */
export const REQUEST_LINK_CLASS = cn('text-foreground', WORK_LINK);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A session page, also under a locale prefix of the web app (apps/web/src/i18n/catalog.mjs). */
const SESSION_PATH = new RegExp(
  `^(?:/(?:en|de|es|fr|it|ja|pt|sr|zh))?/(?:workspaces|projects)/(${UUID})/sessions/(${UUID})/?$`,
  'i',
);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/** The hosts `isArtifactLink` and `isChangeRequestLink` enrich. A relative link must start at the root. */
export function onKortix(href: string, url: URL): boolean {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
  if (href.startsWith('/')) return url.origin === 'https://kortix.com';
  if (!/^https?:\/\//i.test(href)) return false;
  return (
    (url.protocol === 'https:' &&
      !url.port &&
      (url.hostname === 'kortix.com' || url.hostname.endsWith('.kortix.com'))) ||
    (typeof window !== 'undefined' && url.origin === window.location.origin) ||
    // Local stacks run on several ports: a session made on one is read on another.
    (typeof window !== 'undefined' && LOCAL_HOSTS.has(url.hostname) && LOCAL_HOSTS.has(window.location.hostname))
  );
}

/** The session a link opens, or null for any other link. Query and hash do not count. */
export function parseSessionLink(href: string): { projectId: string; sessionId: string } | null {
  let url: URL;
  try {
    url = new URL(href, 'https://kortix.com');
  } catch {
    return null;
  }
  const match = SESSION_PATH.exec(url.pathname);
  if (!match || !onKortix(href, url)) return null;
  return { projectId: match[1]!.toLowerCase(), sessionId: match[2]!.toLowerCase() };
}

export function isSessionLink(href: string): boolean {
  return parseSessionLink(href) !== null;
}

/** The workspace on screen decides how its links look: with `kortix_v2_ux` off, or with no client, they stay as they were. */
export function WorkLinks({ children }: { children: (on: boolean) => ReactElement }) {
  return useContext(QueryClientContext) ? <FlaggedWorkLinks>{children}</FlaggedWorkLinks> : children(false);
}

function FlaggedWorkLinks({ children }: { children: (on: boolean) => ReactElement }) {
  const { projectId } = useSessionIds();
  return children(useFeatureFlag(projectId, 'kortix_v2_ux').enabled);
}

export function SessionLink(props: SessionLinkProps) {
  return <WorkLinks>{(on) => (on ? <ResolvedSessionLink {...props} /> : props.children(undefined, undefined))}</WorkLinks>;
}

function ResolvedSessionLink({ href, raw, text, children }: SessionLinkProps) {
  const { projectId, sessionId } = parseSessionLink(href)!;
  const t = useTranslations('markdownSessionLinks');
  // The read waits until the link is near the screen. The glyph slot carries the ref.
  const [nearRef, near] = useNearViewport<Element>();
  const read = useLinkedSession(projectId, sessionId, near);
  const session = read.data;
  if (!session) return children(undefined, read.isError ? undefined : <span ref={nearRef} className="block size-full" />);
  const title = getSessionDisplayTitle(session);
  const label = title === UNTITLED_SESSION_LABEL ? t('untitled') : title;
  const status = linkedStatusOf(session);
  // Three dots while something goes on in it: the agent works, or it waits for an answer.
  const Glyph = status === 'running' || status === 'needs-you' ? ChatTeardropDotsIcon : ChatTeardropIcon;
  return (
    <HoverCard openDelay={300} closeDelay={100}>
      <HoverCardTrigger asChild>
        {children(raw ? label : undefined, <Glyph ref={nearRef} weight="bold" className="block size-full" />)}
      </HoverCardTrigger>
      <HoverCardContent side="bottom" align="start" animated={false} className="w-fit max-w-80 px-3 py-2.5 text-sm">
        <SessionCard session={session} status={status} title={raw || text === label ? null : label} />
      </HoverCardContent>
    </HoverCard>
  );
}

/** What the session does, how far it is and when it last moved; then the step it is on, or what it came to. */
function SessionCard({ session, status, title }: { session: ProjectSession; status: SessionDisplayStatus; title: string | null }) {
  const t = useTranslations('sidebar.sessionList.status');
  const tPosition = useTranslations('questionPrompt');
  const locale = useLocale();
  // The steps an agent wrote for this session. Read when the card opens.
  const steps = useAllBotRuns(session.project_id).data?.find((run) => run.session_id === session.session_id)?.steps ?? [];
  const active = status === 'running' || status === 'needs-you';
  const doing = steps.findIndex((step) => step.status === 'in_progress');
  const at = doing >= 0 ? doing : steps.findIndex((step) => step.status === 'pending');
  const step = active && at >= 0 ? steps[at] : null;
  const activeAt = sessionLastActivityAt(session);
  const line = step?.title ?? (active ? null : session.result_excerpt?.trim());
  return (
    <div className="flex min-w-0 flex-col gap-1">
      {title ? <p className="text-foreground font-medium text-pretty break-words">{title}</p> : null}
      <InlineMeta className="gap-1.5 text-sm tabular-nums">
        <span className="flex items-center gap-2">
          {status === 'running' ? <Loading className="size-4 shrink-0" /> : <SessionStatusMark status={status} waitingOn="answer" />}
          {t(status === 'needs-you' ? 'needsInput' : SESSION_STATUS_TRANSLATION_KEY[status])}
        </span>
        {step ? <span>{tPosition('position', { current: at + 1, total: steps.length })}</span> : null}
        <time dateTime={activeAt}>{relativeTime(activeAt, locale, undefined, { style: 'long' })}</time>
      </InlineMeta>
      {line ? <p className="text-muted-foreground line-clamp-2 text-pretty break-words">{line}</p> : null}
    </div>
  );
}
