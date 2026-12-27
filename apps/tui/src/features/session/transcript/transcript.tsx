/**
 * The session transcript, rendered from the session log: the root thread of
 * `useSessionLogThread` (the API's `kortix.session/2` records, or the `fromV1`
 * view of the v1 rows while the session reads v1), grouped by `sessionLogTurns`.
 *
 * It takes the `useSession` return value as a prop and reads it — it never
 * calls the hook. The integrator's `session-view.tsx` calls `useSession` once
 * and hands the same object to the transcript, the composer and the prompts,
 * so one session is one hook (SPEC §1.3) no matter how many components render
 * it.
 *
 * Scroll model: one `<scrollbox stickyScroll stickyStart="bottom">`, and the
 * scrollbox owns "follow the newest turn". Any scroll away from the bottom
 * (wheel, keys, scrollbar drag) stops the follow; scrolling back to the bottom
 * or `G` resumes it. Nothing here pins the viewport while the reader is up in
 * the thread. `PgUp` at the very top is the "load older" gesture, not a scroll.
 */

import { classifySessionLogMessage, sessionLogTurns } from '@kortix/sdk';
import { type UseSessionPromptsResult, type useSession, useSessionLogThread } from '@kortix/sdk/react';
import type { ScrollBoxRenderable } from '@opentui/core';
import { useKeyboard } from '@opentui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  collapseToolRuns,
  findToolCall,
  orderedMessages,
  toggleKey,
  toggleableKeys,
} from '../../../lib/turn-layout.ts';
import { theme } from '../../../theme.ts';
import { PermissionPrompt } from '../prompts/permission-prompt.tsx';
import { QuestionPrompt } from '../prompts/question-prompt.tsx';
import { ErrorBanner, describeSendError, describeStartError } from './error-banner.tsx';
import { matchesTranscriptBinding } from './keys.ts';
import { TranscriptSessionProvider } from './session-context.tsx';
import { Turn } from './turn.tsx';
import { WorkingLine, useStreamLost } from './working-line.tsx';
import { findMatches, nextFind, onFindRequest } from './transcript-find.ts';

/** The whole session, exactly as `useSession` returns it. */
export type SessionState = ReturnType<typeof useSession>;

export interface TranscriptProps {
  session: SessionState;
  focused: boolean;
  /** The input has focus: PgUp/PgDn still scroll the transcript. */
  pageKeys?: boolean;
  width: number;
  height: number;
  onToast?(message: string, kind?: 'info' | 'error'): void;
  /**
   * Render the pending question/permission cards inside the transcript column.
   * Default true. An integrator that positions the prompts itself (directly
   * above the composer) sets this false and renders `<QuestionPrompt/>` /
   * `<PermissionPrompt/>` from `features/session/prompts` instead.
   */
  renderPrompts?: boolean;
  /**
   * The session's inbox (`useSessionPrompts`). Its prompts join the thread from the moment the
   * API accepts them (queued, sending, or accepted while the box journals them), under the id
   * the log will hold them by. Omitted: the log's messages only.
   */
  inbox?: Pick<UseSessionPromptsResult, 'prompts' | 'sent'>;
}

/** The viewport shows the last row. One row of slack absorbs a fractional
 *  scroll position left by wheel acceleration. */
export function isAtBottom(box: Pick<ScrollBoxRenderable, 'scrollTop' | 'scrollHeight' | 'viewport'>): boolean {
  // Exactly the bottom: one line of slack read a one-line scroll-up as "still
  // following", and the next streamed delta pulled the reader back down.
  return box.scrollTop >= box.scrollHeight - box.viewport.height;
}


export function Transcript({
  session,
  focused,
  pageKeys = false,
  width,
  height,
  onToast,
  renderPrompts = true,
  inbox,
}: TranscriptProps) {
  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const streamLost = useStreamLost(session.projectId ?? null, session.sessionId ?? null, session.switched === true);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [cursorIndex, setCursorIndex] = useState(-1);

  const thread = useSessionLogThread(session, undefined, inbox ? { prompts: inbox } : undefined);
  const ordered = useMemo(() => (thread ? orderedMessages(sessionLogTurns(thread)) : []), [thread]);

  // `/find`: the composer asks, this transcript scrolls its match into view.
  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;
  const lastFind = useRef<{ query: string; index: number } | null>(null);
  useEffect(() => {
    const sessionId = session.sessionId;
    if (!sessionId) return;
    return onFindRequest(sessionId, (query) => {
      const effective = query.trim() || lastFind.current?.query || '';
      const matches = findMatches(orderedRef.current, effective);
      const next = nextFind(lastFind.current, effective, matches.length);
      if (!next) {
        lastFind.current = null;
        onToast?.(effective ? `No message contains "${effective}".` : 'Type what to find: /find <text>');
        return;
      }
      lastFind.current = next;
      scrollRef.current?.scrollChildIntoView(`turn-${matches[next.index]}`);
      onToast?.(`"${next.query}": match ${next.index + 1} of ${matches.length}. /find again for the older one.`);
    });
  }, [session.sessionId, onToast]);

  // Every collapsible row in the whole transcript, in document order. The
  // cursor is an index into THIS list, so `J`/`K` never land on a row that
  // cannot be opened.
  const rowKeys = useMemo(
    () =>
      ordered.flatMap((message) =>
        toggleableKeys(collapseToolRuns(classifySessionLogMessage(message).parts), expanded),
      ),
    [ordered, expanded],
  );

  const busy = session.isBusy || session.working.state === 'working';

  const cursorKey = focused && cursorIndex >= 0 ? (rowKeys[cursorIndex] ?? null) : null;

  const toggle = useCallback((key: string) => {
    setExpanded((current) => toggleKey(current, key));
  }, []);

  // A click on a row's header opens or closes it and puts the cursor there. It is
  // the way in where the transcript never takes focus (the minimal layout).
  const clickRow = useCallback(
    (key: string) => {
      setCursorIndex(rowKeys.indexOf(key));
      toggle(key);
    },
    [rowKeys, toggle],
  );

  const scrollBy = useCallback((delta: number) => {
    scrollRef.current?.scrollBy(delta);
  }, []);

  const questions = session.questions;
  const permissions = session.permissions;
  const promptOpen = renderPrompts && (questions.length > 0 || permissions.length > 0);

  useKeyboard((key) => {
    // An open prompt owns the keyboard: `j`/`k` must move its option cursor,
    // not scroll the transcript out from under the question.
    if (promptOpen) return;
    // From the input (`pageKeys`), only PgUp/PgDn reach the transcript: every
    // other key is a character being typed. Tab no longer enters the
    // transcript while the sidebar is hidden, so this is how it scrolls.
    if (!focused) {
      if (!pageKeys) return;
      if (
        !matchesTranscriptBinding(key, 'transcript.older') &&
        !matchesTranscriptBinding(key, 'transcript.pageDown')
      ) {
        return;
      }
      key.preventDefault();
    }

    if (matchesTranscriptBinding(key, 'transcript.bottom')) {
      const box = scrollRef.current;
      if (box) box.scrollTo(box.scrollHeight);
      return;
    }
    if (matchesTranscriptBinding(key, 'transcript.top')) {
      scrollRef.current?.scrollTo(0);
      return;
    }
    if (matchesTranscriptBinding(key, 'transcript.older')) {
      const box = scrollRef.current;
      if (box && box.scrollTop <= 0) {
        if (session.hasOlder && !session.isLoadingOlder) {
          onToast?.('Loading older turns…');
          void session.loadOlder();
        }
        return;
      }
      scrollBy(-Math.max(height - 2, 1));
      return;
    }
    if (matchesTranscriptBinding(key, 'transcript.pageDown'))
      return scrollBy(Math.max(height - 2, 1));
    if (matchesTranscriptBinding(key, 'transcript.down')) return scrollBy(1);
    if (matchesTranscriptBinding(key, 'transcript.up')) return scrollBy(-1);
    if (matchesTranscriptBinding(key, 'transcript.rowNext')) {
      if (rowKeys.length === 0) return;
      setCursorIndex((index) => Math.min(index + 1, rowKeys.length - 1));
      return;
    }
    if (matchesTranscriptBinding(key, 'transcript.rowPrev')) {
      if (rowKeys.length === 0) return;
      setCursorIndex((index) => Math.max(index - 1, 0));
      return;
    }
    if (matchesTranscriptBinding(key, 'transcript.toggle')) {
      // No cursor yet: open the newest collapsible row, which is what a reader
      // who just watched a turn run wants to see.
      const index = cursorIndex >= 0 ? cursorIndex : rowKeys.length - 1;
      const target = rowKeys[index];
      if (!target) return;
      setCursorIndex(index);
      toggle(target);
    }
  });

  const lastMessageId = ordered.at(-1)?.message_id;
  const startFailed = session.phase === 'error';

  // Re-pin to the bottom after a commit, only while the reader is at the bottom.
  //
  // `stickyScroll` alone does not survive a content-height jump: expanding a
  // steps group adds ~30 rows in one commit, and the viewport stayed where it
  // was, showing the middle of an older turn. Verified in a live run — frame 8
  // of `scripts/dev-transcript.tsx` before this effect existed. `scrollTo` is a
  // native setter, and a commit only happens when something actually changed,
  // so running it unconditioned is cheaper than tracking a content signature
  // that has to include every streaming part.
  //
  // The bottom check reads the layout from BEFORE this commit (OpenTUI lays
  // out on its next frame), so it asks "was the reader following?". A reader
  // who scrolled up stays where they are: the old effect pinned on every
  // commit, and the 1 s clock plus each streamed delta yanked them back down.
  useEffect(() => {
    const box = scrollRef.current;
    if (box && isAtBottom(box)) box.scrollTo(box.scrollHeight);
  });

  return (
    // `overflow: hidden` clips rows the column cannot fit. What keeps the
    // scrollbox off the working line is its `flexBasis={0}` below.
    <TranscriptSessionProvider projectId={session.projectId ?? null} sessionId={session.sessionId ?? null}>
    <box flexDirection="column" width={width} height={height} overflow="hidden">
      <scrollbox
        ref={scrollRef}
        focused={focused}
        stickyScroll
        stickyStart="bottom"
        flexGrow={1}
        // Zero basis: only the rows the siblings leave. The `auto` basis kept the
        // full column height once the content grew past it (an opened part), so
        // the last row painted under the working line ("idle" over its text).
        flexBasis={0}
        // NOT `scrollbarOptions={{ visible: true }}` — forcing both bars on
        // blanks the viewport in 0.5.11 (verified: the content rows render
        // empty and only the bar glyphs paint). Let the bars auto-show.
        contentOptions={{ flexDirection: 'column' }}
      >
        {session.isLoadingOlder ? <text fg={theme.faint}>loading older turns…</text> : null}
        {ordered.length === 0 ? (
          <text fg={theme.faint}>No messages yet. Type a prompt below.</text>
        ) : null}
        {ordered.map((message) => (
          <box key={message.message_id} id={`turn-${message.message_id}`} flexDirection="column" flexShrink={0}>
            <Turn
              message={message}
              width={Math.max(width - 2, 12)}
              expanded={expanded}
              cursorKey={cursorKey}
              onToggle={clickRow}
              streaming={busy && message.message_id === lastMessageId}
            />
          </box>
        ))}
      </scrollbox>

      {session.sendError ? (
        <ErrorBanner content={describeSendError(session.sendError)} width={width} />
      ) : null}
      {startFailed && (session.startError || session.failure) ? (
        <ErrorBanner
          content={describeStartError(session.startError, session.failure)}
          width={width}
        />
      ) : null}

      <WorkingLine
        streamLost={streamLost}
        working={session.working}
        isBusy={session.isBusy}
        phase={session.phase}
        stage={session.stage}
        reason={session.reason}
        image={session.bootImage}
        failure={session.failure}
      />

      {renderPrompts ? (
        <SessionPrompts session={session} focused={focused} width={width} onToast={onToast} />
      ) : null}
    </box>
    </TranscriptSessionProvider>
  );
}

export interface SessionPromptsProps {
  session: SessionState;
  focused: boolean;
  width: number;
  onToast?(message: string, kind?: 'info' | 'error'): void;
}

/**
 * Every pending question and permission for this session.
 *
 * Exported on its own so the integrator can pin the same cards directly above
 * the composer (`renderPrompts={false}` on the transcript) without rebuilding
 * the reply plumbing.
 *
 * Only the TOP card takes keys. Two cards both answering `y` would let one
 * keystroke approve a request the reader never looked at.
 */
export function SessionPrompts({ session, focused, width, onToast }: SessionPromptsProps) {
  const thread = useSessionLogThread(session);
  const permission = session.permissions[0];
  const question = session.questions[0];

  const fail = useCallback(
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      onToast?.(message, 'error');
    },
    [onToast],
  );

  if (permission) {
    return (
      <PermissionPrompt
        permission={permission}
        focused={focused}
        width={width}
        toolCall={findToolCall(thread?.messages ?? [], permission.tool)}
        onReply={(id, reply, message) => {
          void session.answerPermission(id, reply, message).catch(fail);
        }}
      />
    );
  }

  if (question) {
    return (
      <QuestionPrompt
        question={question}
        focused={focused}
        width={width}
        onAnswer={(id, answers) => {
          void session.answerQuestion(id, answers).catch(fail);
        }}
        onReject={(id) => {
          void session.rejectQuestion(id).catch(fail);
        }}
      />
    );
  }

  return null;
}
