'use client';

/**
 * The Review page's card deck: the Needs you items, one card at a time.
 *
 * Drag a card right for its yes (Merge, Approve), left for its no (Close,
 * Deny, Dismiss), or use the buttons under the stack. Skip moves the card to
 * the back. A click on the card opens the item's detail. A decision has no
 * swipe: it needs a chosen option, so its card offers Open only.
 *
 * Keyboard, while focus is in the deck: → yes, ← no, S skip, Enter open.
 * A verdict waits `UNDO_MS` behind an Undo toast before `onDecide` sends it.
 * Unmounting the deck sends what waits.
 *
 * A change card reads the diff with the revision a merge names. Merge captures that revision at the swipe
 * and sends it with the verdict: a read during the Undo window does not move
 * it (Drive-style Access Plan A6.9).
 */

import type { ReviewVerdict } from '@kortix/sdk';
import { agentDisplayName } from '@kortix/shared';
import {
  ArrowBendUpLeftIcon,
  ArrowCounterClockwiseIcon,
  ArrowsOutSimpleIcon,
  CheckIcon,
  WarningIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useChangeRequestDiff, useReviewedRevision } from '../../files/project/hooks/use-change-requests';
import { useLocale, useTranslations } from '../../i18n';
import { AgentMark } from '../../internal/components/agent-mark';
import { cn } from '../../internal/lib/utils';
import { approvalIdentity } from '../../markdown/setup-links/approval-decision';
import { ConnectorAppMark } from '../../markdown/setup-links/connector-handshake';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { undoToast } from '../../primitives/toast';
import { reviewApprovalDetails } from './approval-modal';
import { useProjectContext } from '../../files/project/context';
import { OutputHero, isPreviewableOutput } from './change-output-tiles';
import { outputKind, outputShape } from './output-shape';
import { OutputBody, parseOutcomeLine } from './review-detail';
import { compactAge } from '../sessions/board-grouping';
import { changeFilesRef } from './map';
import { crChangeRequestId } from './review-actions';
import { reviewSwipeVerdicts } from './review-swipe';
import { isUnrated, mergeNeedsConfirm } from './review-v2';
import { RiskBadge } from '../../files/project/components/risk-badge';
import { riskReasonLines } from '../../files/project/risk-copy';
import type { ReviewedAccept, ReviewItem } from './types';

/** How long a verdict waits for Undo before it is sent. */
const UNDO_MS = 5_000;
/** How far a card moves before a release decides it. */
const SWIPE_PX = 110;
/** A pointer that moves less than this is a click, not a drag. */
const CLICK_SLOP_PX = 6;
/** The fly-off after a decision. */
const EXIT_MS = 220;
/** The cards drawn under the top one. */
const STACK_DEPTH = 2;
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

type Direction = 'left' | 'right';

interface Staged {
  item: ReviewItem;
  verdict: ReviewVerdict;
  /** What should change, for a `changes` verdict. */
  feedback?: string;
  reviewed?: ReviewedAccept;
  timer: ReturnType<typeof setTimeout>;
}

export interface ReviewSwipeDeckProps {
  /** The Needs you items, in list order. */
  items: ReviewItem[];
  /** A session's name by its id. */
  sessionLabels?: Record<string, string>;
  /** Whether this viewer may give `verdict` on `item` (KRTX-1720). */
  allows: (item: ReviewItem, verdict: ReviewVerdict) => boolean;
  /**
   * Sends a verdict. Runs after the Undo window. `feedback`: what should
   * change. `reviewed`: a change's Merge, the revision captured at the swipe.
   */
  onDecide: (item: ReviewItem, verdict: ReviewVerdict, feedback?: string, reviewed?: ReviewedAccept) => void;
  /** Opens one item's detail. */
  onOpen: (item: ReviewItem) => void;
  /** True while an item's detail covers the deck: its keys are off. */
  paused?: boolean;
}

export function ReviewSwipeDeck({ items, sessionLabels, allows, onDecide, onOpen, paused }: ReviewSwipeDeckProps) {
  const t = useTranslations('hardcodedUi.reviewDeck');
  const [skipped, setSkipped] = useState<string[]>([]);
  const [staged, setStaged] = useState<ReadonlyMap<string, Staged>>(() => new Map());
  const [leaving, setLeaving] = useState<{ id: string; dir: Direction } | null>(null);
  // The card whose "what should change?" box is open (a left swipe on a
  // change or an output), and its text.
  const [asking, setAsking] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const stagedRef = useRef(staged);
  stagedRef.current = staged;
  const onDecideRef = useRef(onDecide);
  onDecideRef.current = onDecide;
  const revisionOf = useReviewedRevision();
  // A verdict accepted while its card still flies off: registered at once,
  // so leaving the page mid-animation still sends it.
  const flyingRef = useRef<Staged | null>(null);

  // The deck takes focus when it shows, so its keys work at once.
  useEffect(() => {
    if (!paused) rootRef.current?.focus({ preventScroll: true });
  }, [paused]);

  // Leaving the page sends what waits: Undo is a short grace, not a draft.
  useEffect(
    () => () => {
      const flying = flyingRef.current;
      if (flying) {
        clearTimeout(flying.timer);
        onDecideRef.current(flying.item, flying.verdict, flying.feedback, flying.reviewed);
      }
      for (const entry of stagedRef.current.values()) {
        clearTimeout(entry.timer);
        onDecideRef.current(entry.item, entry.verdict, entry.feedback, entry.reviewed);
      }
    },
    [],
  );

  // Skipped cards go to the back, in the order they were skipped.
  const deck = useMemo(() => {
    const open = items.filter((item) => !staged.has(item.id));
    const rank = (id: string) => skipped.indexOf(id);
    return [...open].sort((a, b) => rank(a.id) - rank(b.id));
  }, [items, staged, skipped]);

  const top = deck[0] ?? null;
  const swipe = top ? reviewSwipeVerdicts(top.kind) : null;
  const yes = top && swipe?.right && allows(top, swipe.right) ? swipe.right : null;
  const no = top && swipe?.left && allows(top, swipe.left) ? swipe.left : null;

  const verdictLabel = useCallback(
    (item: ReviewItem, verdict: ReviewVerdict) => {
      if (verdict === 'changes') return t('sendBack');
      if (item.kind === 'change') return verdict === 'approve' ? t('merge') : t('close');
      if (item.kind === 'approval') return verdict === 'approve' ? t('approve') : t('deny');
      return verdict === 'approve' ? t('approve') : t('dismiss');
    },
    [t],
  );

  const stage = useCallback(
    (item: ReviewItem, verdict: ReviewVerdict, feedback?: string, reviewed?: ReviewedAccept) => {
      const timer = setTimeout(() => {
        setStaged((prev) => {
          const next = new Map(prev);
          next.delete(item.id);
          return next;
        });
        onDecideRef.current(item, verdict, feedback, reviewed);
      }, UNDO_MS);
      setStaged((prev) => new Map(prev).set(item.id, { item, verdict, feedback, reviewed, timer }));
      undoToast(t('staged', { verdict: verdictLabel(item, verdict), title: item.title }), {
        duration: UNDO_MS,
        undoLabel: t('undo'),
        onUndo: () => {
          const entry = stagedRef.current.get(item.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          setStaged((prev) => {
            const next = new Map(prev);
            next.delete(item.id);
            return next;
          });
          // The card comes back on top.
          setSkipped((prev) => prev.filter((id) => id !== item.id));
        },
      });
    },
    [t, verdictLabel],
  );

  /**
   * The card flies off; its verdict is registered now and staged once it is
   * gone. A change's Merge captures the revision of the diff the card shows.
   */
  const fly = useCallback(
    (item: ReviewItem, dir: Direction, verdict: ReviewVerdict, feedback?: string) => {
      const crId = item.kind === 'change' && verdict === 'approve' ? crChangeRequestId(item.id) : null;
      const reviewed = crId ? { expectedRevision: revisionOf(crId) } : undefined;
      setLeaving({ id: item.id, dir });
      const timer = setTimeout(() => {
        flyingRef.current = null;
        setLeaving(null);
        stage(item, verdict, feedback, reviewed);
      }, EXIT_MS);
      flyingRef.current = { item, verdict, feedback, reviewed, timer };
    },
    [stage, revisionOf],
  );

  const decide = useCallback(
    (dir: Direction) => {
      if (!top || leaving) return;
      const verdict = dir === 'right' ? yes : no;
      if (!verdict) return;
      // Sending back needs the words: the card stays and asks what should change.
      if (verdict === 'changes') {
        setAsking(top.id);
        return;
      }
      // A high-risk merge asks first, and a connector call is decided on its
      // full parameters: the card opens, and its pane decides.
      if ((verdict === 'approve' && mergeNeedsConfirm(top)) || top.kind === 'approval') {
        onOpen(top);
        return;
      }
      fly(top, dir, verdict);
    },
    [top, leaving, yes, no, fly, onOpen],
  );

  // A note belongs to its card: a new top card starts with an empty box.
  const topId = top?.id;
  useEffect(() => {
    setAsking(null);
    setNote('');
  }, [topId]);

  const sendBack = useCallback(() => {
    const text = note.trim();
    if (!top || !text) return;
    setAsking(null);
    setNote('');
    fly(top, 'left', 'changes', text);
  }, [top, note, fly]);

  const skip = useCallback(() => {
    if (!top || deck.length < 2) return;
    setSkipped((prev) => [...prev.filter((id) => id !== top.id), top.id]);
  }, [top, deck.length]);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (paused || !top || event.metaKey || event.ctrlKey || event.altKey) return;
    // The "what should change?" box owns its keys.
    if (asking === top.id) return;
    const key = event.key.toLowerCase();
    if (key === 'arrowright') decide('right');
    else if (key === 'arrowleft') decide('left');
    else if (key === 's') skip();
    // Enter on a focused control (Merge, Close) is that control's click.
    else if (key === 'enter' && event.target === event.currentTarget) onOpen(top);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  if (!top) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
      </div>
    );
  }

  const below = deck.slice(1, 1 + STACK_DEPTH);
  // Why a verdict control is off: a decision is answered from its options;
  // anything else, this viewer may not give that verdict.
  const offReason = top.kind === 'decision' ? t('needsChoice') : t('noVerdict');

  return (
    <div
      ref={rootRef}
      // The deck takes focus on mount so its keys work at once.
      tabIndex={-1}
      onKeyDown={onKeyDown}
      aria-label={t('label')}
      role="region"
      // The card fills the inbox's height, as a dating app's card fills the
      // screen; the whole review scrolls inside it.
      className="mx-auto flex min-h-96 w-full max-w-xl flex-1 flex-col px-3 pt-2 pb-3 outline-none"
    >
      <div className="relative min-h-0 flex-1">
        {/* The cards under the top one: smaller and lower, no content to read. */}
        {below
          .map((item, index) => (
            <div
              key={item.id}
              aria-hidden
              className="bg-card border-border absolute inset-0 rounded-3xl border"
              style={{
                transform: `translateY(${(index + 1) * 8}px) scale(${1 - (index + 1) * 0.03})`,
                opacity: 1 - (index + 1) * 0.35,
                transition: `transform 220ms ${EASE_OUT}, opacity 220ms ${EASE_OUT}`,
              }}
            />
          ))
          .reverse()}
        <SwipeCard
          key={top.id}
          item={top}
          sessionTitle={top.sessionId ? sessionLabels?.[top.sessionId] : undefined}
          leaving={leaving?.id === top.id ? leaving.dir : null}
          canRight={!!yes}
          canLeft={!!no}
          leftTone={no === 'changes' ? 'orange' : 'red'}
          onSwipe={decide}
          onOpen={() => onOpen(top)}
        />

        {asking === top.id ? (
          <SendBackBox
            value={note}
            onChange={setNote}
            onCancel={() => {
              setAsking(null);
              setNote('');
            }}
            onSend={sendBack}
          />
        ) : (
        /* The actions float over the card's bottom edge, no captions: each
            names itself to a screen reader and in its tooltip. */
        <div className="pointer-events-none absolute inset-x-0 bottom-4 flex items-center justify-center gap-4">
          <DeckButton label={t('skip')} kbd="S" size="sm" disabled={deck.length < 2} onClick={skip}>
            <ArrowCounterClockwiseIcon className="size-4" />
          </DeckButton>
          <DeckButton
            label={no ? verdictLabel(top, no) : offReason}
            kbd="ArrowLeft"
            disabled={!no}
            onClick={() => decide('left')}
          >
            {no === 'changes' ? (
              <ArrowBendUpLeftIcon weight="bold" className="text-kortix-orange size-6" />
            ) : (
              <XIcon weight="bold" className="text-kortix-red size-6" />
            )}
          </DeckButton>
          <DeckButton
            label={yes ? verdictLabel(top, yes) : offReason}
            kbd="ArrowRight"
            disabled={!yes}
            onClick={() => decide('right')}
          >
            <CheckIcon weight="bold" className="text-kortix-green size-6" />
          </DeckButton>
          <DeckButton label={t('open')} kbd="Enter" size="sm" onClick={() => onOpen(top)}>
            <ArrowsOutSimpleIcon className="size-4" />
          </DeckButton>
        </div>
        )}
      </div>
    </div>
  );
}

/** "What should change?": the note a left swipe sends back to the agent. */
function SendBackBox({
  value,
  onChange,
  onCancel,
  onSend,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSend: () => void;
}) {
  const t = useTranslations('hardcodedUi.reviewDeck');
  return (
    <div className="bg-background border-border absolute inset-x-3 bottom-3 z-10 flex flex-col gap-2 rounded-2xl border p-3 shadow-md">
      <textarea
        autoFocus
        rows={3}
        value={value}
        aria-label={t('whatShouldChange')}
        placeholder={t('whatShouldChange')}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel();
          else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) onSend();
        }}
        className="text-foreground placeholder:text-muted-foreground min-h-16 w-full resize-none bg-transparent text-sm outline-none"
      />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="button" disabled={!value.trim()} onClick={onSend}>
          {t('sendToAgent')}
        </Button>
      </div>
    </div>
  );
}

/** One round control over the card. Its name is its tooltip and accessible name. */
function DeckButton({
  label,
  kbd,
  size = 'lg',
  disabled,
  onClick,
  children,
}: {
  label: string;
  kbd: string;
  size?: 'sm' | 'lg';
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={label}
      aria-keyshortcuts={kbd}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'bg-background pointer-events-auto rounded-full p-0 shadow-md transition-transform duration-normal ease-out active:scale-95',
        size === 'lg' ? 'size-14' : 'size-11',
      )}
    >
      {children}
    </Button>
  );
}

function SwipeCard({
  item,
  sessionTitle,
  leaving,
  canRight,
  canLeft,
  leftTone,
  onSwipe,
  onOpen,
}: {
  item: ReviewItem;
  sessionTitle?: string;
  leaving: Direction | null;
  canRight: boolean;
  canLeft: boolean;
  /** Orange when no means "send it back", red when it means deny or dismiss. */
  leftTone: 'orange' | 'red';
  onSwipe: (dir: Direction) => void;
  onOpen: () => void;
}) {
  const [drag, setDrag] = useState(0);
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ x: number; moved: boolean } | null>(null);

  // A side with no verdict resists: the card moves a third as far.
  const resisted = (dx: number) => ((dx > 0 && !canRight) || (dx < 0 && !canLeft) ? dx / 3 : dx);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || leaving) return;
    // A control inside the card (a video's play, a file row) keeps its click.
    if ((event.target as HTMLElement).closest('video, audio, button, a, input, textarea, [role="button"]')) return;
    start.current = { x: event.clientX, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    const s = start.current;
    if (!s) return;
    const dx = event.clientX - s.x;
    if (!s.moved && Math.abs(dx) < CLICK_SLOP_PX) return;
    s.moved = true;
    setDragging(true);
    setDrag(resisted(dx));
  };
  const onPointerUp = () => {
    const s = start.current;
    start.current = null;
    setDragging(false);
    if (!s) return;
    if (!s.moved) {
      onOpen();
      return;
    }
    if (drag > SWIPE_PX && canRight) onSwipe('right');
    else if (drag < -SWIPE_PX && canLeft) onSwipe('left');
    setDrag(0);
  };

  const x = leaving ? (leaving === 'right' ? 1 : -1) * 640 : drag;
  const progress = Math.min(1, Math.abs(drag) / SWIPE_PX);
  const transform = `translateX(${x}px) rotate(${x / 30}deg)`;

  return (
    <article
      data-testid="review-swipe-card"
      aria-label={item.title}
      className={cn(
        'bg-card border-border absolute inset-0 flex cursor-grab touch-pan-y flex-col overflow-hidden rounded-3xl border shadow-sm select-none',
        dragging && 'cursor-grabbing',
      )}
      style={{
        transform,
        opacity: leaving ? 0 : 1,
        // No transition while the pointer drives the card: it follows the finger.
        transition: dragging ? 'none' : `transform ${EXIT_MS}ms ${EASE_OUT}, opacity ${EXIT_MS}ms ${EASE_OUT}`,
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        start.current = null;
        setDragging(false);
        setDrag(0);
      }}
    >
      {/* The whole review scrolls inside the card, clear of the actions. */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-24">
        <CardBody item={item} sessionTitle={sessionTitle} />
      </div>
      {/* The content fades out under the floating actions. */}
      <div aria-hidden className="from-card pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t to-transparent" />
      {/* The verdict a release gives: the card takes its colour, green for
          yes, red for no, deeper as the drag nears the decision. */}
      <div
        aria-hidden
        className="bg-kortix-green/15 pointer-events-none absolute inset-0"
        style={{ opacity: drag > 0 && canRight ? progress : 0 }}
      />
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0',
          leftTone === 'orange' ? 'bg-kortix-orange/15' : 'bg-kortix-red/15',
        )}
        style={{ opacity: drag < 0 && canLeft ? progress : 0 }}
      />
    </article>
  );
}

function CardBody({ item, sessionTitle }: { item: ReviewItem; sessionTitle?: string }) {
  const t = useTranslations('hardcodedUi.reviewDeck');
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const [age, setAge] = useState('');
  // A change's own summary line is git refs: say what the agent says it did.
  const summary = item.kind === 'change' ? item.detail.outcomeSummary || item.detail.impact : item.summary;
  const locale = useLocale();
  // Relative time is client-only: it differs between server and hydration.
  useEffect(() => setAge(compactAge(item.createdAt, Date.now(), locale)), [item.createdAt, locale]);
  const connector = item.kind === 'approval' ? reviewApprovalDetails(item) : null;
  const who = connector ? approvalIdentity(connector) : null;

  return (
    <div className="flex flex-col gap-5 p-6">
      <div className="flex items-center gap-2.5">
        {who ? (
          <ConnectorAppMark name={who.connector ?? item.title} slug={who.slug} iconUrl={who.iconUrl} size="md" />
        ) : (
          <AgentMark slug={item.agent} hint={false} />
        )}
        <div className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
          {[agentDisplayName(item.agent), sessionTitle, age].filter(Boolean).join(' • ')}
        </div>
        {item.risk === 'high' ? (
          <WarningIcon weight="fill" aria-label={t('highRisk')} className="text-kortix-orange size-4 shrink-0" />
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <h3 className="text-foreground text-2xl leading-tight font-medium tracking-tight text-pretty">{item.title}</h3>
        {summary && summary !== item.title ? (
          <p className="text-muted-foreground text-base text-pretty">{summary}</p>
        ) : null}
        {/* Why a change is not low risk, before a swipe merges it. */}
        {item.kind === 'change' && (item.risk === 'medium' || item.risk === 'high') && !isUnrated(item) ? (
          <RiskBadge
            risk={item.risk}
            reason={riskReasonLines(item.detail, (key, values) => tRisk(key as never, values as never))[0]}
          />
        ) : null}
      </div>

      <KindDetail item={item} />
    </div>
  );
}

/**
 * What a change does, in the agent's own words: up to three lines. File names,
 * branches and line counts are in the open item, behind Details. The diff is
 * read here for its revision: a swipe merges what the card describes.
 */
function ChangeDetail({ item }: { item: Extract<ReviewItem, { kind: 'change' }> }) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const { advanced, number } = item.detail;
  const { data: diff } = useChangeRequestDiff(crChangeRequestId(item.id), advanced.headRef);
  const refs = `#${number} · ${advanced.headRef} → ${advanced.baseRef}`;
  const lines = item.detail.whatChanged
    .filter((line) => line !== refs && line !== item.detail.outcomeSummary && line !== item.detail.impact && !parseOutcomeLine(line))
    .slice(0, 3);
  const conflicted = (item.detail.conflicts?.length ?? 0) > 0;
  const output = mainOutput(diff?.files ?? []);
  if (lines.length === 0 && !conflicted && !output) return null;
  return (
    <div className="text-foreground flex flex-col gap-4 text-sm">
      {output ? <ChangeOutput path={output} headRef={changeFilesRef(diff, advanced)} /> : null}
      {lines.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {lines.map((line) => (
            <li key={line} className="text-pretty">
              {line}
            </li>
          ))}
        </ul>
      ) : null}
      {conflicted ? (
        <p className="flex items-center gap-1.5">
          <WarningIcon weight="fill" aria-hidden className="text-kortix-orange size-4 shrink-0" />
          {t('plain.conflicts')}
        </p>
      ) : null}
    </div>
  );
}

/** The one file a change is judged by: its document, page, image or video. Code has none. */
function mainOutput(files: readonly { path: string; status: string }[]): string | null {
  const shape = outputShape(files.filter((file) => file.status !== 'deleted'));
  const main = 'main' in shape ? shape.main : shape.kind === 'images' ? shape.paths[0] : null;
  return main && (outputKind(main) === 'video' || isPreviewableOutput(main)) ? main : null;
}

/** That file, drawn as in the open item. Only a player takes the pointer: elsewhere a drag swipes and a click opens. */
function ChangeOutput({ path, headRef }: { path: string; headRef: string }) {
  const projectId = useProjectContext()?.projectId ?? '';
  const playable = outputKind(path) === 'video';
  return (
    <div inert={!playable}>
      <OutputHero file={{ path, target: path }} projectId={projectId} headRef={headRef} onOpen={() => undefined} playable={playable} />
    </div>
  );
}

/** What each kind adds under the title: the facts a verdict rests on. */
function KindDetail({ item }: { item: ReviewItem }) {
  const t = useTranslations('hardcodedUi.reviewDeck');
  if (item.kind === 'change') return <ChangeDetail item={item} />;
  if (item.kind === 'approval') {
    const call = item.detail.actions[0];
    if (!call) return null;
    const args = call.argsPreview.slice(0, 4);
    return (
      <div className="flex flex-col gap-3">
        {call.consequence ? <p className="text-foreground text-sm">{call.consequence}</p> : null}
        {args.length > 0 ? (
          <dl className="bg-muted/50 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-xl p-3 text-xs">
            {args.map((arg) => (
              <div key={arg.key} className="contents">
                <dt className="text-muted-foreground">{arg.key}</dt>
                <dd className="text-foreground truncate">{arg.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    );
  }
  if (item.kind === 'output') {
    // What the agent made, drawn as in the detail: the video, image or text
    // is the card's face. The note often repeats the summary: say it once.
    const shown = item.detail.note === item.summary ? { ...item, detail: { ...item.detail, note: '' } } : item;
    return (
      <div className="flex flex-col gap-4">
        <OutputBody item={shown} />
      </div>
    );
  }
  if (item.kind === 'decision') {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-foreground text-sm font-medium">{item.detail.question}</p>
        <ul className="flex flex-col gap-1">
          {item.detail.options.slice(0, 4).map((option) => (
            <li key={option.id} className="border-border text-foreground truncate rounded-lg border px-2.5 py-1.5 text-sm">
              {option.label}
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return item.detail.note && item.detail.note !== item.summary ? (
    <p className="text-foreground text-sm">
      {item.detail.note}
      <span className="text-muted-foreground"> · {t('items', { count: item.detail.children.length })}</span>
    </p>
  ) : null;
}
