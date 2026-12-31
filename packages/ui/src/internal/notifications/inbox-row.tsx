'use client';

/**
 * One line of the Inbox: whose workspace, what happened, and on the right the
 * work it produced. One piece of work is its picture, and opens it. Several
 * are a stack with their number; a click opens the row and lays them out.
 */

import type { Artifact, InboxNotification, InboxNotificationKind } from '@kortix/sdk';
import { useArtifacts } from '@kortix/sdk/react';
import type { InboxItem } from '@kortix/shared/notification-inbox';
import {
  ChatCircleSlashIcon,
  GitPullRequestIcon,
  type Icon as PhosphorIcon,
  QuestionIcon,
  ShareIcon,
  ShieldWarningIcon,
  WarningIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import { useReducedMotion } from 'motion/react';
import { type MouseEvent, type ReactNode, type Ref, useEffect, useRef, useState } from 'react';

import { ArtifactGalleryThumb } from '../../artifacts/artifact-session';
import { useLocale, useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { CountBadge } from '../../primitives/count-badge';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { EntityAvatar } from '../../primitives/entity-avatar';
import { artifactKindOf, KIND_GLYPH } from '../../primitives/kind-glyphs';
import { UiLink } from '../../providers/ui-provider';
import { HoverPrefetchLink } from '../components/hover-prefetch-link';
import { SolidCheckIcon } from '../icons/solid-check-icon';
import { SIDE_BY_SIDE } from '../layout/side-by-side';
import { relativeTime } from '../lib/relative-time';
import { cn } from '../lib/utils';
import { withoutNotificationParam } from './notification-rows';

type KindIcon = (props: { className?: string; 'aria-hidden'?: boolean }) => ReactNode;

/** Every kind glyph is solid: Phosphor at `weight="fill"`, the done check is `SolidCheckIcon`. */
const solid = (Icon: PhosphorIcon): KindIcon =>
  function SolidKindIcon(props) {
    return <Icon weight="fill" {...props} />;
  };

// `message` (Rooms) and `mention` (the calendar, 2026-12-04) are retired: the API hides their stored rows.
type LiveKind = Exclude<InboxNotificationKind, 'message' | 'mention'>;

/** The glyph names the kind by shape; the hue reports the state (color.md, D5). */
const KIND_MARK: Record<LiveKind, { icon: KindIcon; className: string }> = {
  turn_done: { icon: SolidCheckIcon, className: 'text-kortix-green' },
  turn_error: { icon: solid(XCircleIcon), className: 'text-kortix-red' },
  question: { icon: solid(QuestionIcon), className: 'text-kortix-yellow' },
  permission: { icon: solid(ShieldWarningIcon), className: 'text-kortix-yellow' },
  shared: { icon: solid(ShareIcon), className: 'text-muted-foreground' },
  automation_failed: { icon: solid(WarningIcon), className: 'text-kortix-red' },
  automation_recovered: { icon: SolidCheckIcon, className: 'text-kortix-green' },
  capture_device_down: { icon: solid(WarningIcon), className: 'text-kortix-red' },
  capture_device_recovered: { icon: SolidCheckIcon, className: 'text-kortix-green' },
  // A channel whose messages start no session (an email inbox, a Slack team…).
  channel_failed: { icon: solid(ChatCircleSlashIcon), className: 'text-kortix-red' },
  channel_recovered: { icon: SolidCheckIcon, className: 'text-kortix-green' },
  review_waiting: { icon: solid(GitPullRequestIcon), className: 'text-kortix-yellow' },
};

/** What a session made, as the row shows it. */
export type InboxOutcome = Pick<Artifact, 'artifact_id' | 'project_id' | 'title' | 'type' | 'kind' | 'entry'>;

export interface InboxRowProps {
  item: InboxItem<InboxNotification>;
  /** The row's subject was opened. */
  onOpen: () => void;
  /** Opens one piece of work over the page. */
  onOpenOutcome: (outcome: InboxOutcome) => void;
}

export const outcomeHref = (outcome: InboxOutcome) => `/workspaces/${outcome.project_id}/artifacts/${outcome.artifact_id}`;

const FRAME = 'border-border bg-background relative block overflow-hidden rounded-md border';
const RING = 'focus-visible:ring-ring outline-none focus-visible:ring-2';
/** The picture's box in the row. */
const SLOT = 'h-10 w-18 sm:h-16 sm:w-28';
/** A page in that box: small, but whole across. */
const SLOT_STAGE = { width: 960, height: 540 };

/** Tiles an opened row draws at first: each is a live page. */
const FIRST_TILES = 9;

/** The row grows under the pointer, and folds a little faster. Reduced motion keeps the fade; the keyboard gets no motion. */
const EASE: [number, number, number, number] = [0.23, 1, 0.32, 1];
const spread = (open: boolean, how: 'move' | 'fade' | 'none') => {
  const duration = how === 'none' ? 0 : open ? 0.2 : 0.16;
  return { duration, ease: EASE, height: { duration: how === 'move' ? duration : 0, ease: EASE } };
};

/** A link to the work: a plain click opens it over the page where two columns fit, else its own page. */
function OutcomeLink({ outcome, onOpenOutcome, className, children }: {
  outcome: InboxOutcome;
  onOpenOutcome: InboxRowProps['onOpenOutcome'];
  className?: string;
  children: ReactNode;
}) {
  return (
    <UiLink
      href={outcomeHref(outcome)}
      aria-label={outcome.title}
      className={cn(RING, className)}
      onClick={(event: MouseEvent) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || !window.matchMedia?.(SIDE_BY_SIDE).matches) return;
        event.preventDefault();
        onOpenOutcome(outcome);
      }}
    >
      {children}
    </UiLink>
  );
}

const Picture = ({ outcome, small = false }: { outcome: InboxOutcome; small?: boolean }) => (
  <span inert className="absolute inset-0 block">
    <ArtifactGalleryThumb url={outcomeHref(outcome)} kind={artifactKindOf(outcome)} stage={small ? SLOT_STAGE : undefined} />
  </span>
);

export function InboxRow({ item, onOpen, onOpenOutcome, outcomes, ref }: InboxRowProps & {
  outcomes: readonly InboxOutcome[];
  ref?: Ref<HTMLLIElement>;
}) {
  const t = useTranslations('notifications');
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [keyed, setKeyed] = useState(false);
  const still = useReducedMotion();
  const row = item.lead;
  const known = row.kind in KIND_MARK;
  const mark = known ? KIND_MARK[row.kind as LiveKind] : KIND_MARK.shared;
  // A kind a newer server sends has no words here: the row says the rest.
  const kind = known ? t(`kind.${row.kind}`) : null;
  const [first] = outcomes;
  const several = outcomes.length > 1;
  const shown = all ? outcomes : outcomes.slice(0, FIRST_TILES);

  return (
    <li ref={ref}>
      <Disclosure open={open && several} onOpenChange={setOpen} transition={spread(open, keyed ? 'none' : still ? 'fade' : 'move')}>
        <div className="group/row hover:bg-hover relative flex items-center gap-3 rounded-xl px-3 py-3 transition-colors duration-fast">
          <EntityAvatar label={row.project_name ?? row.title} className="self-start" />
          <div className="min-w-0 flex-1">
            <HoverPrefetchLink
              href={withoutNotificationParam(row.url)}
              onClick={onOpen}
              data-unread={item.unread ? '' : undefined}
              // The whole row is the link; the work on the right stands above it.
              className={cn(
                'line-clamp-2 wrap-anywhere text-sm outline-none after:absolute after:inset-0 after:rounded-xl sm:line-clamp-1',
                'focus-visible:after:ring-ring focus-visible:after:ring-2',
                item.unread ? 'text-foreground font-medium' : 'text-muted-foreground',
              )}
            >
              {row.title.trim() || row.trigger_slug || kind || t('title')}
              {item.unread ? <span className="sr-only">, {t('inbox.unread')}</span> : null}
            </HoverPrefetchLink>
            {row.body ? <p className="text-muted-foreground mt-0.5 truncate text-sm">{row.body}</p> : null}
            <p className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1 text-xs">
              {row.project_name ? (
                <>
                  <span className="text-foreground min-w-0 truncate">{row.project_name}</span>
                  <span aria-hidden>·</span>
                </>
              ) : null}
              <mark.icon className={cn('size-3.5 shrink-0', mark.className)} aria-hidden />
              {/* The glyph says it on a phone, where the workspace needs the room. */}
              {kind ? (
                <>
                  <span className="sr-only shrink-0 sm:not-sr-only">{kind}</span>
                  <span aria-hidden>·</span>
                </>
              ) : null}
              <span className="shrink-0 tabular-nums">{relativeTime(row.created_at, locale)}</span>
            </p>
          </div>
          {first && !several ? (
            <OutcomeLink outcome={first} onOpenOutcome={onOpenOutcome} className={cn(FRAME, SLOT, 'z-10 shrink-0')}>
              <Picture outcome={first} small />
            </OutcomeLink>
          ) : null}
          {first && several ? (
            <DisclosureTrigger>
              <button
                type="button"
                data-testid="inbox-outcomes"
                onClick={(event) => setKeyed(event.detail === 0)}
                aria-label={t('inbox.outcomes', { count: outcomes.length })}
                className={cn(RING, SLOT, 'relative z-10 shrink-0 rounded-md')}
              >
                {open ? (
                  <span className="text-muted-foreground hover:text-foreground animate-in fade-in-0 duration-normal flex size-full items-center justify-end text-xs">{t('inbox.showLess')}</span>
                ) : (
                  <>
                    <span aria-hidden className={cn(FRAME, 'absolute inset-x-3 -top-2 h-full')} />
                    <span aria-hidden className={cn(FRAME, 'absolute inset-x-1.5 -top-1 h-full')} />
                    <span className={cn(FRAME, 'size-full')}>
                      <Picture outcome={first} small />
                    </span>
                    <span className="bg-background absolute end-1 bottom-1 flex rounded-md">
                      <CountBadge count={outcomes.length} />
                    </span>
                  </>
                )}
              </button>
            </DisclosureTrigger>
          ) : null}
        </div>
        <DisclosureContent>
          <ul className="grid grid-cols-2 gap-3 px-3 pt-1 pb-4 sm:grid-cols-3 sm:ps-14">
            {shown.map((outcome) => {
              const Glyph = KIND_GLYPH[artifactKindOf(outcome)];
              return (
                <li key={outcome.artifact_id} className="min-w-0">
                  <OutcomeLink outcome={outcome} onOpenOutcome={onOpenOutcome} className="group/work block rounded-md">
                    <span className={cn(FRAME, 'aspect-video w-full')}>
                      <Picture outcome={outcome} />
                    </span>
                    <span className="text-muted-foreground group-hover/work:text-foreground mt-1.5 flex min-w-0 items-center gap-1.5 text-xs">
                      <Glyph className="size-3.5" />
                      <span className="truncate">{outcome.title}</span>
                    </span>
                  </OutcomeLink>
                </li>
              );
            })}
            {shown.length < outcomes.length ? (
              <li className="col-span-full">
                <Button variant="ghost" onClick={() => setAll(true)}>
                  {t('inbox.showAll', { count: outcomes.length })}
                </Button>
              </li>
            ) : null}
          </ul>
        </DisclosureContent>
      </Disclosure>
    </li>
  );
}

/** Whether the element came near the viewport once. */
function useSeen<T extends Element>() {
  const ref = useRef<T>(null);
  // Without the observer (a test DOM) every row counts as seen.
  const [seen, setSeen] = useState(() => typeof window !== 'undefined' && typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (seen || !ref.current) return;
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setSeen(true), { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [seen]);
  return { ref, seen };
}

/** The row with the work of its session, read once the row is near the screen. */
export function InboxSessionRow(props: InboxRowProps) {
  const { project_id: projectId, session_id: sessionId } = props.item.lead;
  const { ref, seen } = useSeen<HTMLLIElement>();
  const made = useArtifacts(seen && sessionId ? projectId : null, { session_id: sessionId ?? '' }, { live: false });
  return <InboxRow {...props} ref={ref} outcomes={made.data ?? []} />;
}
