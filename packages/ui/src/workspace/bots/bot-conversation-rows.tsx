'use client';

import type { Bot, BotRun, BotTask, ToolCallBlock } from '@kortix/sdk';
import { useBotTasks, useBotThreadLiveReply, useFeatureFlag, useWorkspaceSession, type KortixSendError } from '@kortix/sdk/react';
import { ArrowBendDownRightIcon, BellSimpleIcon, GlobeSimpleIcon, XCircleIcon } from '@phosphor-icons/react';
import { Fragment, memo, useEffect, useMemo, useRef, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { ChatOutcomeTile } from '../../internal/components/chat-outcome-card';
import { PostedFileOwnerContext } from '../../internal/stores/file-preview-store';
import { useSessionIds } from '../../providers/session-ids';
import { useOptionalSessionPanel } from '../../session/panel/session-panel-provider';
import { Bubble, BubbleContent } from '../../primitives/bubble';
import { Button, buttonVariants } from '../../primitives/button';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '../../primitives/item';
import { STATUS_TEXT } from '../../primitives/status';
import { UiLink as Link } from '../../providers/ui-provider';
import { TurnErrorDisplay } from '../../session/status/session-error-banner';
import { TypingIndicator } from '../../session/thread/typing-indicator';
import { ShowGroupRenderer } from '../../session/tool/show-group-renderer';
import { ToolPartRenderer } from '../../session/tool/tool-part-renderer';
import '../../session/tool/tools/register';
import { parseFileReferences } from '../../session/thread/message-parsing';
import { ApprovalNoticeRow } from '../../session/turn/approval-notice-row';
import { MESSAGE_TEXT_CLASS } from '../../session/turn/message-row';
import { ThrottledMarkdown } from '../../session/turn/throttled-markdown';
import { MessageAttachments, normalizeAttachments } from '../../session/turn/user-message';
import { bubbleCorners, messageTime, originIsButton, originsOnce, parseReply, postParts, runPartCorners, sendFailureIsTransient, orbOf, taskTitle, workStepOf, type AnswersMessage, type ConversationItem, type ConversationRow, type PostPart, type WorkStep } from './bot-conversation-items';
import { dmKey } from './bot-conversation-dm';
import { shownResultGlyph, shownResults, type BotMediaItem } from './bot-media';
import { MessageOrigin } from './message-origin';
import { BotMessageActions } from './bot-message-actions';
import { TaskStatusGlyph, useTaskStatusWord, useTaskWhen } from './tasks/task-status';
import { BotFileCard } from './bot-result-card';
import { useWrittenText } from './use-written-text';
import { FailureNoticeRow, NoticeRow } from './bot-thread-summary';
import { ChatTaskList } from './chat-task-list';
import { uiRoutes } from '../../lib/routes';
import { ArtifactChatCard } from '../../artifacts/artifact-session';

/**
 * Whether a threaded chat links to the hidden sessions that do its work. Off for everyone:
 * the Agent's chat is where its work is read. A developer turns it on in a development build
 * with `localStorage.setItem('kortix:debug-work', '1')`, to debug a run that never answered.
 */
function debugWorkLinks(): boolean {
  if (process.env.NODE_ENV !== 'development' || typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem('kortix:debug-work') === '1';
  } catch {
    return false;
  }
}

/**
 * The rows of a Bot chat, drawn: time lines, the Bot's runs and other
 * people's runs on the left, the viewer's own runs on the right. `BotConversation` draws the live session
 * with them, `BotEarlierSessions` the chat's older sessions.
 */

/** A reply's markdown: body type, and headings at the body rung, never a page heading inside chat. */
const REPLY_CLASS = cn(
  MESSAGE_TEXT_CLASS,
  'min-w-0 [&_.kortix-markdown]:text-sm',
  '[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm [&_h5]:text-sm [&_h6]:text-sm',
  '[&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_h4]:font-medium [&_h5]:font-medium [&_h6]:font-medium',
);
/** A message that arrived while the chat was on screen fades in; history and reduced motion do not. */
const ENTER = 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out';
/** A bubble's width: four fifths of the column, so the hover actions always fit beside it. */
const BUBBLE_WIDTH = 'max-w-[80%] min-w-0';
/** Where a message stops when scrolled into view (an opened thread's root): clear of the header and the composer. */
const ITEM_SCROLL_MARGIN = 'scroll-mt-28 scroll-mb-[calc(var(--composer-dock,5rem)+--spacing(16))]';
/** A chip of the chat: an outline control as wide as its text, never wider than the bubble column. */
const CHIP = 'max-w-full min-w-0 shrink justify-start gap-2 font-normal';
/** The same chip with nothing to open. */
const STATIC_CHIP = cn(buttonVariants({ variant: 'outline' }), CHIP, 'pointer-events-none');

/** The "New" line's place: the first unread item's key, and the ref the line reports itself through. */
export interface UnreadMarker {
  key: string | null;
  lineRef: (node: HTMLDivElement | null) => void;
}

/** No "New" line: history read later (`BotEarlierSessions`). */
export const NO_UNREAD: UnreadMarker = { key: null, lineRef: () => {} };


export interface GroupProps {
  enter: ReadonlySet<string>;
  /** The chat's session page. Unused since the reply menu lost "View tasks": a task's chip opens the task. */
  workHref: string;
  runtimeSessionId?: string;
  /** The chat's session: its dot matrix is the working indicator, as on the session page. */
  sessionId: string;
  /** The chat's Bot: a reminder chip reads its Scheduled list. Absent: the list of every Bot. */
  botId?: string;
  /** The Agent's name: the typing bubble's spoken label ("Muse is typing…"). Needed where `typing` can be true. */
  agentName?: string;
  /** The Bot works and no reply streams in yet: this group ends in the session's working indicator. */
  typing: boolean;
  /** What the Bot does now, read from its log, beside the typing dots. Null or absent: the dots alone. */
  step?: WorkStep | null;
  /** The Retry of a failed reply: it sends that turn's own message again. Undefined when there is none; offered only for a transient failure. `'reattach'`: only a file blocks it. */
  retry?: (item: ConversationItem) => (() => void) | 'reattach' | undefined;
  unread: UnreadMarker;
  /** Reply to a message (absent when the viewer cannot write). */
  onReply?: (item: ConversationItem) => void;
  /** The sender's name over a person run from someone else (`showSender`); null draws no name. */
  senderName?: (item: ConversationItem) => string | null;
  /** A threaded 1:1: scroll to a message (the line over a message that names what it answers). Absent: that line is plain text. */
  onShowMessage?: (messageId: string) => void;
  /** Open a session the Agent started in the chat's right panel (My Kortix only). Absent: the started line and the task chips open nothing. */
  onOpenWork?: (sessionId: string, title: string) => void;
}

type RowViewProps = GroupProps & {
  row: ConversationRow;
  /** Unused: a person item carries its own send state (`unsent`). Older callers still pass null. */
  unsent?: null;
  /** Send a message that did not send again. */
  resend?: (item: ConversationItem) => void;
};

/** One level of `===`: two arrays or plain objects whose entries are the same values. */
function shallowSame(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const ak = Object.keys(a);
  if (ak.length !== Object.keys(b).length) return false;
  return ak.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** Two items that draw the same: every field equal, nested arrays and objects one level deep. */
function sameItem(a: ConversationItem, b: ConversationItem): boolean {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => shallowSame((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** A row that draws the same as before: `conversationRows` builds new objects on every pass. */
function sameRow(a: ConversationRow, b: ConversationRow): boolean {
  if (a === b) return true;
  if (a.type === 'time' || b.type === 'time') return a.type === 'time' && b.type === 'time' && a.key === b.key && a.at === b.at;
  return a.key === b.key && a.side === b.side && a.items.length === b.items.length && a.items.every((item, i) => sameItem(item, b.items[i]!));
}

/**
 * One row of the chat. Memoized: a streamed word re-draws only the row whose
 * items changed, not every row above it.
 */
export const RowView = memo(function RowView({ row, unsent: _unsent, resend, ...props }: RowViewProps) {
  if (row.type === 'time') return <TimeLine at={row.at} />;
  if (row.side === 'person' || row.side === 'peer') {
    const first = row.items[0];
    return (
      <PersonGroup
        align={row.side === 'peer' ? 'start' : 'end'}
        items={row.items}
        enter={props.enter}
        unread={props.unread}
        resend={resend}
        onReply={props.onReply}
        sender={first ? (props.senderName?.(first) ?? null) : null}
        onShowMessage={props.onShowMessage}
      />
    );
  }
  return <BotGroup {...props} items={row.items} />;
},
(prev, next) => {
  const keys = Object.keys(next) as (keyof RowViewProps)[];
  if (keys.length !== Object.keys(prev).length) return false;
  return keys.every((key) => (key === 'row' ? sameRow(prev.row, next.row) : prev[key] === next[key]));
});

/** Splice the "New" line in before the first unread item of a group (a group's first item gets it above the group). */
function withUnread(item: ConversationItem, index: number, unread: UnreadMarker, node: ReactNode) {
  if (index === 0 || item.key !== unread.key) return node;
  return (
    <Fragment key={item.key}>
      <UnreadLine lineRef={unread.lineRef} />
      {node}
    </Fragment>
  );
}

/**
 * One run of the Bot's messages: bubbles and cards on the column's left edge,
 * stacked tight. While the Bot works and nothing streams in yet, the run ends
 * in a bubble with the typing dots.
 */
export function BotGroup({
  sessionId,
  botId,
  items: run,
  enter,
  runtimeSessionId,
  typing,
  step,
  retry,
  unread,
  onReply,
  agentName,
  onShowMessage,
  onOpenWork,
}: GroupProps & { items: ConversationItem[] }) {
  const items = originsOnce(run);
  const last = items[items.length - 1];
  const shapes = runPartCorners(items, 'start');
  return (
    <div className="flex flex-col items-start gap-0.5">
      {items.map((item, index) => {
        const node = (
          <BotItem
            key={item.key}
            item={item}
            shapes={shapes[index] ?? []}
            entering={enter.has(item.key)}
            botId={botId}
            runtimeSessionId={runtimeSessionId}
            retry={item === last && item.kind === 'failed' ? retry?.(item) : undefined}
            onReply={onReply}
            onShowMessage={onShowMessage}
            agentName={agentName}
            onOpenWork={onOpenWork}
          />
        );
        return withUnread(item, index, unread, node);
      })}
      {typing ? <WorkingLine name={agentName} step={step} className={items.length > 0 ? 'mt-1.5' : undefined} /> : null}
    </div>
  );
}

/**
 * The line over a message that does not follow what it answers (`chatTimeline`):
 * that message, on one line. A click scrolls to it.
 */
function AnswersLine({ answers, onShow, align }: { answers: AnswersMessage; onShow?: (messageId: string) => void; align: 'start' | 'end' }) {
  const t = useTranslations('botPage.chat');
  return (
    <button
      type="button"
      disabled={!onShow}
      onClick={() => onShow?.(answers.messageId)}
      aria-label={t('answers', { text: answers.text })}
      className={cn(
        // A pill with the unread hue as its dashed ring; the words stay meta ink and turn to title ink on hover.
        'border-kortix-blue text-muted-foreground focus-visible:ring-ring relative mt-1 flex h-8 items-center rounded-full border border-dashed px-3.5 text-xs outline-none focus-visible:ring-2',
        'enabled:hover:text-foreground transition-colors duration-(--duration-fast)',
        // One quoted line: narrower than a bubble, so it reads as a reference and not as a message.
        'max-w-sm min-w-0',
        align === 'end' && 'self-end',
      )}
    >
      <span className="min-w-0 truncate">{answers.text}</span>
    </button>
  );
}

function BotItem({
  item,
  shapes,
  entering,
  botId,
  runtimeSessionId,
  retry,
  onReply,
  onShowMessage,
  agentName,
  onOpenWork,
}: {
  item: ConversationItem;
  /** The corners of this item's parts in its run: its bubble, then each card under it (`runPartCorners`). */
  shapes: readonly string[];
  entering: boolean;
  botId?: string;
  runtimeSessionId?: string;
  retry?: (() => void) | 'reattach';
  onReply?: (item: ConversationItem) => void;
  onShowMessage?: (messageId: string) => void;
  agentName?: string;
  onOpenWork?: (sessionId: string, title: string) => void;
}) {
  const t = useTranslations('botPage');
  const shape = shapes[0] ?? '';
  if (item.kind === 'result') {
    // Files and links the Bot handed over: one compact card each (icon, title, kind, Preview),
    // never the session's full show viewer. Inline content, and calls still running, keep it.
    const results = shownResults(item.calls, item.at);
    // A call with nothing to open (inline content, or still running) keeps the show viewer, above the files.
    const viewer = results.length > 0 ? item.calls.filter((call) => shownResults([call], item.at).length === 0) : item.calls;
    if (results.length > 0 && viewer.length === 0) return <ResultItems items={results} shapes={shapes} entering={entering} />;
    if (results.length > 0)
      return (
        <div className={cn('flex w-full flex-col gap-0.5', BUBBLE_WIDTH)}>
          <div className={cn('w-full *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', shape, entering && ENTER)}>
            <ResultCards calls={viewer} runtimeSessionId={runtimeSessionId} />
          </div>
          <ResultItems items={results} shapes={shapes.slice(1)} entering={entering} />
        </div>
      );
    return (
      // The card takes its run's corners like a bubble (joins tight, outer corners round), not its own `rounded-xl`.
      <div className={cn('w-full *:rounded-[inherit] [&_[data-component=tool-trigger]]:rounded-[inherit]', shape, BUBBLE_WIDTH, entering && ENTER)}>
        <ResultCards calls={item.calls} runtimeSessionId={runtimeSessionId} />
      </div>
    );
  }
  if (item.kind === 'task') return <TaskChip item={item} entering={entering} onOpenWork={onOpenWork} />;
  if (item.kind === 'reminder') return <ReminderRow item={item} entering={entering} />;
  if (item.kind === 'approval') return <ApprovalNoticeRow notice={item.notice} className={cn('px-1 py-1', entering && ENTER)} />;
  if (item.kind === 'remind') return <ReminderChip item={item} botId={botId} entering={entering} />;
  if (item.kind === 'notice')
    return item.failure ? (
      <FailureNoticeRow text={item.text} className={cn('py-1', entering && ENTER)} />
    ) : (
      <NoticeRow text={item.text} className={cn('py-1', entering && ENTER)} />
    );
  if (item.kind === 'working') return <ThreadWorkingItem item={item} entering={entering} agentName={agentName} onOpenWork={onOpenWork} />;
  if (item.kind === 'failed') {
    // A Retry that only a file blocks says so, where the Retry would stand.
    const reattach = retry === 'reattach' ? <p className="text-muted-foreground text-xs">{t('chat.reattachToRetry')}</p> : null;
    const again = retry === 'reattach' ? undefined : retry;
    if (!item.error)
      return reattach ? (
        <div className={cn('flex flex-col items-start gap-1', entering && ENTER)}>
          <FailedLine label={t('chat.replyFailed')} />
          {reattach}
        </div>
      ) : (
        <FailedLine className={cn(entering && ENTER)} label={t('chat.replyFailed')} retry={again} />
      );
    // The session page's error row: the reason and its fix (credits, plan, provider key). Retry only where a second try can work.
    return (
      <div className={cn('flex w-full flex-col items-start gap-1', BUBBLE_WIDTH, entering && ENTER)}>
        <TurnErrorDisplay errorText={item.error.text} errorDetails={item.error.details} errorRaw={item.error.raw} className="w-full" />
        {item.error.transient ? (again ? <RetryButton onClick={again} /> : reattach) : null}
      </div>
    );
  }
  if (item.kind !== 'bot') return null;
  return <PostItem item={item} shapes={shapes} entering={entering} onReply={onReply} onShowMessage={onShowMessage} />;
}

/**
 * One message of the Agent: its words, then what it hands over. The words are
 * written out as they come in, one that lands whole while the reader watches
 * too (`useWrittenText`).
 */
function PostItem({
  item,
  shapes,
  entering,
  onReply,
  onShowMessage,
}: {
  item: Extract<ConversationItem, { kind: 'bot' }>;
  shapes: readonly string[];
  entering: boolean;
  onReply?: (item: ConversationItem) => void;
  onShowMessage?: (messageId: string) => void;
}) {
  const { projectId } = useSessionIds();
  const written = useWrittenText(item.key, item.text, { live: item.streaming, fresh: entering && (item.streaming || item.post === 'stored') });
  const writing = written !== null;
  // The stored message, for a link, a quote or a reply that points at it.
  const target = item.messageId ? dmKey(item.messageId) : item.key;
  // A post that only hands over files has no bubble. Its ```openui blocks stand on the page, between the bubbles of its words.
  const parts = postParts(written ?? item.text);
  const actions = writing ? null : (
    <BotMessageActions
      text={item.text}
      reply
      remind
      onReply={onReply ? () => onReply(item) : undefined}
      time={<FullTime at={item.at} />}
      workHref={item.workSessionId && projectId ? uiRoutes().session(projectId, item.workSessionId) : undefined}
      remindSessionId={item.workSessionId}
    />
  );
  const draw = (part: PostPart, index: number) => {
    const last = index === parts.length - 1;
    const streaming = writing && last;
    const markdown = (
      <div className={REPLY_CLASS}>
        <ThrottledMarkdown content={part.text} isStreaming={streaming} revealKey={streaming ? `${item.key}:${index}` : undefined} />
      </div>
    );
    return (
      // The actions stand at the bubble's bottom edge, beside its last line.
      <div key={index} className="flex w-full items-end gap-1">
        {part.kind === 'block' ? (
          // The block brings its own margins and edges: none here, so it is never a box in a box.
          <div className={cn('w-full py-1 [&_[data-genui-block]]:my-0', BUBBLE_WIDTH)}>{markdown}</div>
        ) : (
          <Bubble variant="secondary" align="start" className={cn('mr-0', shapes[index], BUBBLE_WIDTH)}>
            {markdown}
          </Bubble>
        )}
        {index === 0 ? actions : null}
      </div>
    );
  };
  const message =
    parts.length > 0 ? (
      <div
        data-item-key={target}
        className={cn('group/message flex w-full flex-col gap-0.5', ITEM_SCROLL_MARGIN, entering && ENTER)}
      >
        {parts.map(draw)}
      </div>
    ) : null;
  const artifacts = item.artifacts ?? [];
  const files = item.files?.length ? postFiles(item.files, item.at) : [];
  // Under its text, once that is all there, what the post hands over: the artifacts (the outcome itself) first, then the files, one card each.
  // One shape for every post: a draft whose message brings cards keeps its bubble in place.
  const cards = shapes.slice(parts.length);
  return (
    <PostedBy sessionId={item.workSessionId}>
      <div data-item-key={message ? undefined : target} className={cn('flex w-full flex-col items-start gap-0.5', item.origin && 'not-first:mt-3', !message && ITEM_SCROLL_MARGIN)}>
        {item.origin ? (
          <div className={cn('flex', BUBBLE_WIDTH, entering && ENTER)}>
            {/* The first part of the stack: tight where the bubble under it joins (`runPartCorners`). */}
            <MessageOrigin origin={item.origin} corners={shapes[0] && originIsButton(item.origin) ? bubbleCorners(0, 2, 'start') : undefined} />
          </div>
        ) : item.answers ? (
          <AnswersLine answers={item.answers} onShow={onShowMessage} align="start" />
        ) : null}
        {message}
        {!writing && artifacts.length > 0 ? <MessageArtifacts urls={artifacts} shapes={cards} entering={entering} /> : null}
        {!writing && files.length > 0 ? <ResultItems items={files} shapes={cards.slice(artifacts.length)} entering={entering} /> : null}
      </div>
    </PostedBy>
  );
}

/** A post and the session that wrote it: a `/workspace` file it names or hands over is read from that session's computer. */
function PostedBy({ sessionId, children }: { sessionId?: string; children: ReactNode }) {
  const { projectId } = useSessionIds();
  const owner = useMemo(() => (projectId && sessionId ? { projectId, sessionId } : undefined), [projectId, sessionId]);
  return <PostedFileOwnerContext.Provider value={owner}>{children}</PostedFileOwnerContext.Provider>;
}

/**
 * The Kortix artifacts a message hands over or links to, under its text: one
 * live card each (`ArtifactChatCard`), as wide as a file card at most.
 */
function MessageArtifacts({ urls, shapes, entering = false }: { urls: readonly string[]; shapes?: readonly string[]; entering?: boolean }) {
  return (
    <div className={cn('flex w-full min-w-0 flex-col gap-0.5', entering && ENTER)}>
      {urls.map((url, index) => (
        <ArtifactChatCard key={url} url={url} shape={shapes?.[index]} />
      ))}
    </div>
  );
}

/**
 * What the Agent works on now, at the end of a threaded 1:1: ONE line,
 * however many things work. A thread's line is the typing dots, and beside
 * them the step its worker's log names now (`useBotThreadLiveReply`), or that
 * its start takes longer than usual; with neither, the dots alone. The text the worker writes stays in its session: the
 * chat shows only what it posts. A session the Agent started shows its plan
 * under the line (`ChatTaskList`).
 */
function ThreadWorkingItem({
  item,
  entering,
  agentName,
  onOpenWork,
}: {
  item: Extract<ConversationItem, { kind: 'working' }>;
  entering: boolean;
  agentName?: string;
  onOpenWork?: (sessionId: string, title: string) => void;
}) {
  const t = useTranslations('botPage.chat');
  const { projectId } = useSessionIds();
  const about = item.about;
  // The orb's line only: a line that names its work (`about`) reads no log.
  const showStep = useFeatureFlag(projectId, 'kortix_v2_ux').enabled === true && !about;
  const live = useBotThreadLiveReply(projectId, item.sessionId, { enabled: showStep && item.sessionId !== null, threadRootId: item.rootId });
  const workSessionId = item.workSessionId;
  const open = about && workSessionId && onOpenWork ? () => onOpenWork(workSessionId, about) : undefined;
  const line = about ? <BackgroundWorkLine about={about} goesOn={item.answered} onOpen={open} /> : <WorkingLine name={agentName} step={showStep ? workStepOf(live?.activity) : null} slow={showStep && item.slowStart} starting={item.starting && !live?.activity} />;
  return (
    <div className={cn('flex max-w-full min-w-0 flex-col items-start gap-1', entering && ENTER)}>
      {/* Debugging only (`debugWorkLinks`): a person never opens the hidden session from the chat. */}
      {debugWorkLinks() && projectId && item.sessionId ? (
        <div className="group/working flex max-w-full min-w-0 items-center gap-1">
          {line}
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="text-muted-foreground opacity-0 transition-opacity duration-(--duration-fast) group-hover/working:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
          >
            <Link href={uiRoutes().session(projectId, item.sessionId)}>{t('viewWork')}</Link>
          </Button>
        </div>
      ) : (
        line
      )}
      {item.steps ? <ChatTaskList steps={item.steps} /> : null}
    </div>
  );
}

/**
 * The Agent works and writes no text yet: the orb, and beside it what it does
 * in plain words. No avatar: the Agent's face stands beside its introduction only.
 * A step the log names ("Reading files"), a slow start
 * (`slow`), "Starting…" with a still orb while no worker runs yet (`starting`),
 * or "Thinking" while one does. `quiet`: the orb alone, for the pause between two messages of the introduction.
 */
export function WorkingLine({ name = 'Kortix', step, slow = false, starting = false, quiet = false, className }: { name?: string; step?: WorkStep | null; slow?: boolean; starting?: boolean; quiet?: boolean; className?: string }) {
  const t = useTranslations('botPage.chat');
  const tTurn = useTranslations('sessionUi.turn');
  const detail = step ? t(`step.${step}`) : slow ? t('slowStart') : starting ? tTurn('starting') : t('step.thinking');
  return (
    <div className={cn('relative flex min-h-7 max-w-full min-w-0 items-center gap-2', className)}>
      <TypingIndicator name={name} state={slow && !step ? 'connecting' : orbOf(step)} still={starting && !step} />
      {quiet ? null : (
        // A new step fades in at the same place. No live region: a reader hears "typing", not every step.
        <span key={detail} data-testid="working-step" className={cn('text-muted-foreground min-w-0 truncate text-sm', ENTER)}>
          {detail}
        </span>
      )}
    </div>
  );
}

/**
 * Work the Agent handed off and that still runs, at the end of the chat: one
 * quiet meta line, "↳ Started <title>" with the task's running mark. It is
 * no typing bubble: the Agent writes nothing here, the work runs in another
 * session. The line goes when the run settles (`finishAgentChatRun`).
 * `goesOn`: the thread's own worker, still at it after its answer: "Working on <ask>".
 */
function BackgroundWorkLine({ about, goesOn = false, onOpen }: { about: string; goesOn?: boolean; onOpen?: () => void }) {
  const t = useTranslations('botPage.chat');
  const body = (
    <>
      <ArrowBendDownRightIcon className="size-3.5 shrink-0" aria-hidden />
      {/* One sentence per locale: the word order is the translation's. */}
      <span className="min-w-0 truncate" title={about}>
        {t.rich(goesOn ? 'workingOn' : 'startedWork', { title: about, b: (chunks) => <span className="text-foreground underline-offset-2 group-hover:underline">{chunks}</span> })}
      </span>
      {/* The arrow's size, so the mark sits in the meta line and does not lead it. */}
      <TaskStatusGlyph task={{ kind: 'task', status: 'working' }} className="size-3 [&_svg]:size-3" />
    </>
  );
  const line = 'text-muted-foreground flex max-w-full min-w-0 items-center gap-1.5 px-1 text-xs';
  // A polite status region: the running mark is hidden from assistive tech, the words say it.
  if (!onOpen) return <p role="status" className={line}>{body}</p>;
  // My Kortix: the line opens the session it started in the right panel.
  return (
    <div role="status" className="flex max-w-full min-w-0">
      <button
        type="button"
        onClick={onOpen}
        className={cn(line, 'group hover:text-foreground focus-visible:ring-ring -mx-1 rounded-md py-0.5 outline-none transition-colors duration-(--duration-fast) focus-visible:ring-2')}
      >
        {body}
      </button>
    </div>
  );
}

/** A post's files as result cards: the file's name, its kind, Preview. */
function postFiles(files: readonly { path: string; kind: string }[], at: string): BotMediaItem[] {
  const seen = new Set<string>();
  return files.flatMap((file): BotMediaItem[] => {
    if (seen.has(file.path)) return [];
    seen.add(file.path);
    const name = file.path.replace(/\/+$/, '').split('/').pop() || file.path;
    return [{ kind: 'file', key: `file:${file.path}`, name, path: file.path, type: file.kind || 'file', at }];
  });
}

/**
 * One run of one person's messages: muted bubbles stacked tight, on the
 * column's right edge for the viewer's own (Reply and Copy on each bubble's
 * left on hover) and on its left edge for someone else's (the actions on the
 * bubble's right). In a shared chat, a run from someone else opens with their
 * name. A reply opens with the message it answers as a quote strip; Copy copies the person's own
 * text only. A message that did not send says so under its bubble, with the
 * send error's row when it has one, and Retry when a second try can work.
 */
function PersonGroup({
  align,
  items,
  enter,
  unread,
  resend,
  onReply,
  sender,
  onShowMessage,
}: {
  /** `end`: the viewer's own run, on the right. `start`: someone else's, on the left. */
  align: 'start' | 'end';
  items: ConversationItem[];
  enter: ReadonlySet<string>;
  unread: UnreadMarker;
  /** Send a message again (one that did not send). */
  resend?: (item: ConversationItem) => void;
  onReply?: (item: ConversationItem) => void;
  /** The name over the run; null draws none. */
  sender: string | null;
  onShowMessage?: (messageId: string) => void;
}) {
  const people = items.filter((item) => item.kind === 'person');
  const shapes = runPartCorners(people, align).map((parts) => parts[0] ?? '');
  return (
    <div className={cn('flex flex-col gap-0.5', align === 'end' ? 'items-end' : 'items-start')}>
      {sender ? <p className="text-muted-foreground max-w-[80%] truncate text-xs">{sender}</p> : null}
      {items.map((item, index) =>
        item.kind === 'person'
          ? withUnread(
              item,
              index,
              unread,
              <Fragment key={item.key}>
                {item.answers ? <AnswersLine answers={item.answers} onShow={onShowMessage} align={align} /> : null}
                <PersonItem
                  align={align}
                  item={item}
                  shape={shapes[people.indexOf(item)] ?? ''}
                  entering={enter.has(item.key)}
                  onReply={onReply}
                />
                {item.unsent !== undefined ? <NotSent error={item.unsent} note={item.unsentNote} retry={resend ? () => resend(item) : undefined} /> : null}
              </Fragment>,
            )
          : null,
      )}
    </div>
  );
}

/**
 * The files of a person message, as the session transcript draws them: its
 * attachment blocks and the `<file>` tags in its text, in block order. A block
 * with only a path (a stored chat message) draws and opens from that path.
 */
function usePersonFiles(blocks: Extract<ConversationItem, { kind: 'person' }>['blocks']) {
  return useMemo(() => {
    if (!blocks?.length) return [];
    const uploads = blocks.flatMap((block, sourcePartIndex) =>
      block.type === 'text' && !block.synthetic ? parseFileReferences(block.text).files.map((file) => ({ ...file, sourcePartIndex })) : [],
    );
    const paths = new Map(blocks.flatMap((block) => (block.type === 'attachment' && block.source_path ? [[block.id, block.source_path] as const] : [])));
    return normalizeAttachments(blocks, uploads).map((file) => {
      const path = file.src ? undefined : paths.get(file.key);
      return path ? { ...file, src: path, path } : file;
    });
  }, [blocks]);
}

/** One message of the person: its files, then the quote strip when it is a reply, then their own text. */
function PersonItem({
  align,
  item,
  shape,
  entering,
  onReply,
}: {
  align: 'start' | 'end';
  item: Extract<ConversationItem, { kind: 'person' }>;
  /** This bubble's corners in its run (`bubbleCorners`). */
  shape: string;
  entering: boolean;
  onReply?: (item: ConversationItem) => void;
}) {
  const { quote, text } = parseReply(item.text);
  const files = usePersonFiles(item.blocks);
  const own = align === 'end';
  // The bubble's inner edge: `ml-0` on the right (own), `mr-0` on the left (someone else's).
  const edge = own ? 'ml-0' : 'mr-0';
  const { projectId } = useSessionIds();
  // Debugging only (`debugWorkLinks`): the hidden session that works on this message.
  const workHref = debugWorkLinks() && item.workSessionId && projectId ? uiRoutes().session(projectId, item.workSessionId) : undefined;
  const actions = <BotMessageActions text={text} onReply={onReply ? () => onReply(item) : undefined} time={<FullTime at={item.at} />} side={own ? 'end' : 'start'} workHref={workHref} />;
  const bubble = quote || text;
  return (
    <div
      data-item-key={item.key}
      className={cn('group/message flex w-full flex-col gap-1', ITEM_SCROLL_MARGIN, entering && ENTER)}
    >
      {/* The actions stand at the bubble's bottom edge, beside its last line. */}
      <div className={cn('flex w-full items-end gap-1', own && 'justify-end')}>
        {own ? actions : null}
        {files.length > 0 ? (
          // The files sit above the text, on the bubble's side, as in the session transcript.
          <div className={cn('flex min-w-0 flex-col gap-1', BUBBLE_WIDTH, own ? 'items-end' : 'items-start')}>
            <MessageAttachments attachments={files} />
            {bubble ? <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width="max-w-full min-w-0" /> : null}
          </div>
        ) : (
          <PersonBubble align={align} edge={edge} shape={shape} quote={quote} text={text} width={BUBBLE_WIDTH} />
        )}
        {own ? null : actions}
      </div>
    </div>
  );
}

/** The viewer's own bubble: the light tint of the Agent's color (`agentBubbleStyle`), else the plain fill. */
const OWN_BUBBLE_CLASS = 'bg-[var(--agent-bubble,var(--muted))]';

/** The bubble of a person message: the quote strip when it is a reply, then the person's own text. */
function PersonBubble({
  align,
  edge,
  shape,
  quote,
  text,
  width,
}: {
  align: 'start' | 'end';
  edge: string;
  shape: string;
  quote: string | null;
  text: string;
  /** The bubble's width cap: the column's 80% on its own, the files column's width under files. */
  width: string;
}) {
  const own = align === 'end' && OWN_BUBBLE_CLASS;
  if (!quote) {
    return (
      <Bubble align={align} className={cn(own, edge, shape, width)}>
        {text ? <BubbleContent className={MESSAGE_TEXT_CLASS}>{text}</BubbleContent> : null}
      </Bubble>
    );
  }
  // A reply: a tight inset holds the quote, one line in a page-coloured block, then the
  // person's words on the quote text's left edge.
  return (
    <Bubble align={align} className={cn(own, edge, 'flex flex-col gap-0.5 p-1 pb-1.5', shape, width)}>
      <blockquote
        className={cn(
          'bg-background min-w-0 rounded-b-md px-2 py-1',
          // Concentric with the bubble: its radius minus the p-1 inset (2xl 12px → lg 8px, a run's 6px join → xs 2px).
          'rounded-t-lg',
          /rounded-(tr|r)-md/.test(shape) && 'rounded-tr-xs',
          /rounded-(tl|l)-md/.test(shape) && 'rounded-tl-xs',
        )}
      >
        <p className="text-muted-foreground truncate text-xs leading-5">{quote.replace(/\s+/g, ' ')}</p>
      </blockquote>
      {text ? <BubbleContent className={cn(MESSAGE_TEXT_CLASS, 'px-2 pt-0.5')}>{text}</BubbleContent> : null}
    </Bubble>
  );
}

/**
 * What the Bot made, as small cards one under the other (`ChatOutcomeCard`). A
 * file (`BotFileCard`) opens in the panel on the right, a link in a new tab.
 */
function ResultItems({
  items,
  shapes,
  entering,
}: {
  items: BotMediaItem[];
  /** Each card's corners in its run (`runPartCorners`): the files, then the links. Absent: every card is round. */
  shapes?: readonly string[];
  entering: boolean;
}) {
  const t = useTranslations('botPage.media');
  const files = items.filter((item): item is Extract<BotMediaItem, { kind: 'file' }> => item.kind === 'file');
  const links = items.filter((item): item is Extract<BotMediaItem, { kind: 'link' }> => item.kind === 'link');
  return (
    <div className={cn('flex w-full min-w-0 flex-col gap-0.5', entering && ENTER)}>
      {files.map((result, index) => (
        <BotFileCard key={result.key} result={result} shape={shapes?.[index]} />
      ))}
      {links.map((result, index) => (
        <ChatOutcomeTile
          key={result.key}
          shape={shapes?.[files.length + index]}
          open={{ href: result.url, label: t('openLink', { name: result.name }), title: result.url }}
          glyph={<span className="text-muted-foreground">{shownResultGlyph(result)}</span>}
          title={result.name}
        />
      ))}
    </div>
  );
}

/** A task's title for the screen: its goal's first sentence, links without their scheme. */
export function taskLabel(run: Pick<BotRun, 'title'>): string {
  return taskTitle(run.title).replace(/https?:\/\//g, '');
}

/** The task status a run without a task shows: its own state. */
const RUN_STATUS = { running: 'working', failed: 'failed' } as const;

/**
 * Work the Bot handed to a background session, as one chip: the task's status
 * glyph and its title. A status the glyph alone does not say is written beside
 * the title: when a scheduled task runs next, that it waits on the person,
 * that it failed. The Bot reports the result in the chat itself. With
 * `onOpenWork` (My Kortix, as its started line) the chip opens the session's
 * transcript in the chat's right panel; otherwise it opens nothing. A live app
 * the task left running follows as one row, the only way to open it.
 */
function TaskChip({
  item,
  entering,
  onOpenWork,
}: {
  item: Extract<ConversationItem, { kind: 'task' }>;
  entering: boolean;
  onOpenWork?: (sessionId: string, title: string) => void;
}) {
  const t = useTranslations('botPage.tasks');
  const statusWord = useTaskStatusWord();
  const when = useTaskWhen();
  const { run, report } = item;
  const task = useChatTask(run);
  const title = task?.title ?? (report?.title || taskLabel(run));
  const ports = report?.ports ?? [];
  const shown = task ?? { kind: 'task' as const, status: RUN_STATUS[run.status as keyof typeof RUN_STATUS] ?? 'done' };
  // A scheduled task says when it runs next ("Today 4:06 PM"); the other spoken states say their word.
  const next = task?.status === 'scheduled' ? when(task.next_at) : '';
  const spoken = SPOKEN_STATUSES.has(shown.status) ? next || statusWord(shown.status) : null;
  const body = (
    <>
      {/* The status tone is on the glyph only; the words beside it stay ink and meta (contrast rule, primitives/status.tsx). */}
      <TaskStatusGlyph task={shown} />
      <span className="min-w-0 truncate" title={title}>
        {title}
      </span>
      {spoken ? <span className="text-muted-foreground shrink-0 tabular-nums">{spoken}</span> : null}
    </>
  );
  const chip = onOpenWork ? (
    <Button variant="outline" aria-label={t('open', { title, status: statusWord(shown.status) })} onClick={() => onOpenWork(run.session_id, title)} className={CHIP}>
      {body}
    </Button>
  ) : (
    <span className={STATIC_CHIP}>{body}</span>
  );
  if (ports.length === 0) return <div className={cn('flex', BUBBLE_WIDTH, entering && ENTER)}>{chip}</div>;
  return (
    <div className={cn('flex w-full flex-col items-start gap-1', BUBBLE_WIDTH, entering && ENTER)}>
      {chip}
      <div className="bg-background w-full overflow-hidden rounded-lg border [&>*:first-child]:border-t-0">
        {ports.map((port) => (
          <TaskAppRow key={port} sessionId={run.session_id} port={port} title={title} />
        ))}
      </div>
    </div>
  );
}

/**
 * The viewer's task behind a run of the chat, by its session: from the Bot's
 * open tasks, else its done ones. Undefined while they load and for a run
 * that is no task.
 */
function useChatTask(run: BotRun): BotTask | undefined {
  const { projectId } = useSessionIds();
  const open = useBotTasks(projectId, { botId: run.bot_id, view: 'open' });
  const done = useBotTasks(projectId, { botId: run.bot_id, view: 'done' });
  const mine = (task: BotTask) => task.kind === 'task' && task.session_id === run.session_id;
  return open.data?.tasks.find(mine) ?? done.data?.tasks.find(mine);
}

/** The states a glyph alone does not say: the chip writes them out. */
const SPOKEN_STATUSES: ReadonlySet<BotTask['status']> = new Set(['scheduled', 'needs_you', 'failed']);

/**
 * A reminder that fired into the chat: one quiet line, "Reminder · 4:06 PM",
 * on the Bot's side. It says why the Bot speaks now; the Bot's own message
 * below it carries the reminder. The stored text is the Bot's note to itself,
 * so it is the line's tooltip, never a quote in the chat.
 */
function ReminderRow({ item, entering }: { item: Extract<ConversationItem, { kind: 'reminder' }>; entering: boolean }) {
  const t = useTranslations('botPage.chat');
  return (
    <p title={item.text || undefined} className={cn('text-muted-foreground flex items-center gap-2 px-1 py-1 text-xs', entering && ENTER)}>
      <BellSimpleIcon aria-hidden className="size-3.5 shrink-0" />
      {t(item.recurring ? 'reminderRecurring' : 'reminder')}
    </p>
  );
}

/**
 * A reminder the Bot set on this chat, as one chip above the line that
 * confirms it: the bell and what the reminder says. While the reminder is
 * active the chip also says when it fires next. The chip opens nothing: the
 * person asks the Bot in the chat to list, change or cancel its reminders. The
 * bell never changes, so the chip keeps its shape.
 */
function ReminderChip({ item, botId, entering }: { item: Extract<ConversationItem, { kind: 'remind' }>; botId?: string; entering: boolean }) {
  const t = useTranslations('botPage.chat');
  const when = useTaskWhen();
  const { projectId } = useSessionIds();
  const { data, refetch } = useBotTasks(projectId, { botId, view: 'scheduled' });
  const active = data?.tasks.find((task) => task.kind === 'reminder' && task.task_id === item.reminderId);
  // A reminder set while the chat is on screen is not in the cached list yet: read the list once.
  const read = useRef(false);
  useEffect(() => {
    if (!entering || active || read.current) return;
    read.current = true;
    void refetch();
  }, [entering, active, refetch]);
  const text = item.text || active?.title || '';
  const next = active ? when(active.next_at) : '';
  return (
    <div className={cn('flex', BUBBLE_WIDTH, entering && ENTER)}>
      <span className={STATIC_CHIP}>
        <BellSimpleIcon aria-hidden className="text-muted-foreground" />
        <span className={cn('min-w-0 truncate', text && 'sr-only')}>{t('reminder')}</span>
        {text ? (
          <span className="min-w-0 truncate" title={text}>
            {text}
          </span>
        ) : null}
        {next ? <span className="text-muted-foreground shrink-0 tabular-nums">{next}</span> : null}
      </span>
    </div>
  );
}

/**
 * An app a task left running, opened in the panel's browser. The task ran in a
 * box of its own, so the browser is pointed at that box: `localhost` in the
 * chat's box is a different machine.
 */
function TaskAppRow({ sessionId, port, title }: { sessionId: string; port: number; title: string }) {
  const t = useTranslations('botPage.tasks');
  const tPreview = useTranslations('hardcodedUi.i18nComplete');
  const { projectId } = useSessionIds();
  const panel = useOptionalSessionPanel();
  const session = useWorkspaceSession(projectId, sessionId);
  const sandboxId = session.data?.sandbox_url?.match(/\/p\/([^/]+)\//)?.[1];
  const open = sandboxId && panel ? () => panel.openBrowser({ url: `http://localhost:${port}/`, title, sandboxId }) : undefined;
  return (
    <Item size="sm" className={cn('rounded-none border-0 border-t px-3 py-2', open && 'hover:bg-hover cursor-pointer')} onClick={open}>
      <ItemMedia className="text-muted-foreground w-8">
        <GlobeSimpleIcon className="size-4" />
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="text-foreground block w-full truncate font-normal">{t('app')}</ItemTitle>
        <ItemDescription className="truncate text-xs tabular-nums">{t('appPort', { port })}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          variant="outline"
          disabled={!open}
          onClick={(event) => {
            event.stopPropagation();
            open?.();
          }}
        >
          {tPreview.raw('text324b134f57c7')}
        </Button>
      </ItemActions>
    </Item>
  );
}

/**
 * Under a message that did not send: "Not sent", then the send error's row
 * (the session page's `TurnErrorDisplay`: a billing card, a provider-key fix)
 * when the send gave a typed error, or the refusal's reason in words (`note`,
 * no error row). Retry shows when a second try can work:
 * a prompt the server gave up on (no typed error) or a transient failure.
 */
function NotSent({
  error,
  note,
  retry,
}: {
  error: KortixSendError | null;
  note?: string;
  retry?: () => void;
}) {
  const t = useTranslations('botPage');
  const again = retry && (!error || sendFailureIsTransient(error)) ? retry : undefined;
  // A refusal said in words (the Agent's thread limit): "Not sent" and the reason, nothing else.
  if (note)
    return (
      <div className={cn('flex w-full flex-col items-end gap-0.5', BUBBLE_WIDTH)}>
        <FailedLine label={t('chat.notSent')} retry={again} />
        <p className="text-muted-foreground text-right text-xs text-pretty">{note}</p>
      </div>
    );
  if (!error) return <FailedLine label={t('chat.notSent')} retry={again} />;
  return (
    <div className={cn('flex w-full flex-col items-end gap-1', BUBBLE_WIDTH)}>
      <FailedLine label={t('chat.notSent')} retry={again} />
      <TurnErrorDisplay error={error} className="w-full" />
    </div>
  );
}

/** A small muted line under a bubble that did not go through, with Retry. */
function FailedLine({ label, retry, className }: { label: string; retry?: () => void; className?: string }) {
  return (
    <p className={cn('text-muted-foreground flex items-center gap-1.5 text-xs', className)}>
      <XCircleIcon className={cn('size-3.5 shrink-0', STATUS_TEXT.destructive)} />
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      {retry ? <RetryButton onClick={retry} /> : null}
    </p>
  );
}

/** The inline Retry of a failed line. */
function RetryButton({ onClick }: { onClick: () => void }) {
  const t = useTranslations('botPage');
  return (
    <Button variant="link" className="text-foreground h-auto px-0 text-xs" onClick={onClick}>
      {t('chat.retry')}
    </Button>
  );
}

/** The files, pages and links the Bot showed, as the session draws them: a card, or one carousel for several. */
function ResultCards({ calls, runtimeSessionId }: { calls: ToolCallBlock[]; runtimeSessionId?: string }) {
  if (calls.length === 1) return <ToolPartRenderer call={calls[0]!} sessionId={runtimeSessionId} />;
  return <ShowGroupRenderer calls={calls} sessionId={runtimeSessionId} />;
}

const fullDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getFullDateTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = fullDateTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' });
    fullDateTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const shortTimeFormatters = new Map<string, Intl.DateTimeFormat>();
function getShortTimeFormat(locale: string): Intl.DateTimeFormat {
  let formatter = shortTimeFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' });
    shortTimeFormatters.set(locale, formatter);
  }
  return formatter;
}

const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();
function getShortDateFormat(locale: string, includeYear: boolean): Intl.DateTimeFormat {
  const key = `${locale}\u0000${includeYear ? '1' : '0'}`;
  let formatter = shortDateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      ...(includeYear ? { year: 'numeric' } : {}),
    });
    shortDateFormatters.set(key, formatter);
  }
  return formatter;
}

function FullTime({ at }: { at: string }) {
  const locale = useLocale();
  return <>{getFullDateTimeFormat(locale).format(new Date(messageTime(at)))}</>;
}

/** The centred time over a run that starts the chat, a new day, or follows a quiet gap: "Today 2:09 AM", "Nov 28 12:47 PM". */
export function TimeLine({ at }: { at: string }) {
  return (
    <p className="text-muted-foreground text-center text-xs tabular-nums">
      <time dateTime={messageTime(at)}>{useDayTime(at).full}</time>
    </p>
  );
}

/** A time in the reader's words: `time`, the clock; `full`, the day and the clock. */
function useDayTime(at: string): { time: string; full: string } {
  const t = useTranslations('botPage');
  const locale = useLocale();
  const date = new Date(messageTime(at));
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const time = getShortTimeFormat(locale).format(date);
  const full =
    date.toDateString() === today.toDateString()
      ? t('chat.today', { time })
      : date.toDateString() === yesterday.toDateString()
        ? t('chat.yesterday', { time })
        : `${getShortDateFormat(locale, date.getFullYear() !== today.getFullYear()).format(date)} ${time}`;
  return { time, full };
}

/** The line above messages that arrived while the reader was away. Blue means unread, as on agent rows. */
export function UnreadLine({ lineRef }: { lineRef: (node: HTMLDivElement | null) => void }) {
  const t = useTranslations('botPage');
  return (
    <div ref={lineRef} role="separator" aria-label={t('chat.unread')} className="flex items-center gap-2">
      {/* The hairline carries the unread hue; the word stays meta ink (an accent paints a line or glyph, never text). */}
      <span aria-hidden className="border-kortix-blue flex-1 border-t" />
      <span aria-hidden className="text-muted-foreground text-xs">
        {t('chat.unread')}
      </span>
    </div>
  );
}
