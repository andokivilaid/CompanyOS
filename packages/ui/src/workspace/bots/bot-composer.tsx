'use client';

import type { SessionLogMessage } from '@kortix/sdk';
import { useRuntimeAgents, useRuntimeConfig, useRuntimeProviders, useSessionModelSelection, type UseSessionResult } from '@kortix/sdk/react';
import { useCallback, useMemo, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { Button } from '../../primitives/button';
import { errorToast } from '../../primitives/toast';
import { useSteerSession } from '../../session/agents/steer-session';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { COMPOSER_RAISED_CARD_CLASS } from '../../session/composer/composer';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../session/composer/session-chat-input';
import { COMPOSER_EDITOR_SELECTOR } from '../../session/composer/esc-to-stop';
import { promptFileParts } from '../../session/composer/uploaded-file-refs';
import type { BotAsk } from './bot-asks';
import { withReply } from './bot-conversation-items';
import { useAgentMentions } from './use-agent-mentions';
import { Close } from '../../icons/close';

/** A message the composer handed over: its text, with mention refs appended. */
export interface BotOutgoing {
  text: string;
  /** The files sent with it, by name and type: the bubble draws them while they upload. */
  files?: Array<{ filename: string; mime: string }>;
  /**
   * Set when files came with it: waits for the uploads, then posts the text
   * and the files under the host's ids, so the host matches the delivered
   * message as it matches a text send. Rejects (after a toast) when an upload
   * or the post failed. Absent for a text-only message, which the host sends itself.
   */
  deliver?: (ids: { clientMessageId: string; messageId: string }) => Promise<void>;
}

/** A composer file's name and type: what a sent bubble draws while the file uploads. */
function attachedFileMeta(file: AttachedFile): { filename: string; mime: string } {
  if (file.kind === 'local') return { filename: file.file.name, mime: file.file.type || 'application/octet-stream' };
  return { filename: file.filename, mime: file.mime };
}

/** The message a reply answers, as the composer's reply chip shows it. */
export interface BotReplyTarget {
  /** The conversation item's key: a new key replaces the chip. */
  key: string;
  /** Who wrote it: the Bot's name, or null for the person's own message. */
  author: string | null;
  /** The quote the reply carries: plain text, already an excerpt (`replyExcerpt`). */
  quote: string;
}

/** The composer's own focus request (`useComposerFocus`). */
export function focusBotComposer(): void {
  window.dispatchEvent(new CustomEvent('focus-session-textarea'));
}

/**
 * The Bot chat's composer: the session composer itself (`SessionChatInput`),
 * the same card, editor, attachment tiles, paste, drop, dictation and
 * send/stop control as the session page, with the session-only chrome off:
 * no agent, model or effort picker, no `/` commands, no context ring. The
 * attach button sits in the card's footer row (`underbarPlacement="inline"`),
 * so the card reads as one prompt-input: the text on top, attach on the left,
 * send on the right. The draft is kept per Bot session (`draftScope`).
 *
 * While the Bot waits on the person (a question, a permission or a connector
 * approval), the ask sits at the end of the conversation (`BotAsks`), as on the
 * session page. The card stays a plain field: typed text asks the Bot about
 * the question, and the card's own controls answer it.
 *
 * A reply shows as a muted row directly above the card, outside it, so the
 * card keeps its size and shape: who it answers and one line of the message. The send carries the quote as a leading
 * `<reply_context>` block (`withReply`) and clears the chip; a send that
 * fails puts it back.
 *
 * Esc in an empty field cancels a reply first; otherwise Esc stops a running
 * turn. Text typed with nothing focused goes to the field (the composer's own
 * `useComposerFocus`).
 *
 * The Bot's model is resolved as the session page resolves it (its pin, else
 * the workspace default). With no usable model the send is refused the same
 * way: Send opens the provider setup or the plan upgrade instead (`modelRequired`).
 */
export function BotComposer({
  session,
  agentName,
  disabled = false,
  placeholder,
  onSend,
  onStop,
  prefill,
  replyTo = null,
  onReplyChange,
  messages,
  ask,
}: {
  session: UseSessionResult;
  /** The Bot's agent (its slug): its model pin decides whether a model is ready. */
  agentName: string;
  /** Nothing sends: the chat's current session is not confirmed yet. */
  disabled?: boolean;
  /** What the Bot waits on (`useBotAsk`): the composer locks to its question. */
  ask: BotAsk;
  /** The chat's messages: Up and Down in an empty field walk back through what the person sent. */
  messages?: SessionLogMessage[];
  placeholder: string;
  /** Draw the message in the chat and deliver it. Throw to give the draft back. */
  onSend: (outgoing: BotOutgoing) => void | Promise<void>;
  /** Set while a turn runs that this viewer may stop. */
  onStop?: () => void;
  /** A text to put in the field (an example the person picked); a new `id` replaces the draft once. */
  prefill?: { id: number; text: string } | null;
  /** The message the next send replies to, or null. */
  replyTo?: BotReplyTarget | null;
  /** Set or clear the reply (the chip's X, Esc, a send). */
  onReplyChange?: (target: BotReplyTarget | null) => void;
}) {
  const t = useTranslations('botPage');
  const tQuestion = useTranslations('questionPrompt');
  const { projectId, sessionId } = session;
  // Files go out through the prompt route, the same path a sub-agent message takes:
  // the upload handles, then the words. It needs no runtime, so a file sent while
  // the Bot's computer starts is not held back.
  const steer = useSteerSession(projectId);
  const { data: agents } = useRuntimeAgents({ projectId });
  const { data: providers, isLoading: providersLoading, isError: providersFailed, refetch: refetchProviders } = useRuntimeProviders();
  const { data: config } = useRuntimeConfig();
  const local = useSessionModelSelection({
    agents,
    providers,
    config,
    sessionId,
    boundAgentName: agentName,
    defaultAgentName: agentName,
  });

  const mentions = useAgentMentions(projectId, agentName);

  // The words and the files as one post: a text-only message the host sends itself.
  const post = useCallback(
    async (message: string, files?: AttachedFile[], attachments?: AttachmentSubmission) => {
      if (!files?.length) {
        await onSend({ text: message });
        attachments?.release();
        return;
      }
      await onSend({
        text: message,
        files: files.map(attachedFileMeta),
        deliver: async (ids) => {
          try {
            const parts = promptFileParts(files, attachments ? await attachments.whenReady() : []);
            await steer.mutateAsync({ sessionId, text: message, files: parts, ids });
            attachments?.release();
          } catch (error) {
            errorToast(t('chat.sendFailed'), { description: error instanceof Error ? error.message : undefined });
            throw error;
          }
        },
      });
    },
    [onSend, steer, sessionId, t],
  );

  const handleSend = useCallback(
    async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
      const own = appendMentionRefs(text.trim(), mentions);
      if (!replyTo) return post(own, files, attachments);
      // The chip goes with the send; a send that fails gives it back with the draft.
      onReplyChange?.(null);
      try {
        await post(withReply(replyTo.quote, own), files, attachments);
      } catch (error) {
        onReplyChange?.(replyTo);
        throw error;
      }
    },
    [post, replyTo, onReplyChange],
  );

  const draftScope = useMemo(() => ({ kind: 'session' as const, sessionId }), [sessionId]);

  // Esc in an empty field cancels a reply first. ProseMirror marks every Esc in the
  // editor handled, so this reads the field, not `defaultPrevented`: an open `@` menu
  // means the field has text. Otherwise Esc stops a running turn; a menu that takes
  // the Esc marks it handled.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    if (replyTo && onReplyChange && isEmptyField(event.target)) {
      event.preventDefault();
      onReplyChange(null);
      return;
    }
    if (event.defaultPrevented || !onStop) return;
    event.preventDefault();
    onStop();
  };

  return (
    <div onKeyDown={onKeyDown}>
      {/* Outside the composer: a reply never moves, narrows or reshapes the card. */}
      {replyTo && onReplyChange ? <ReplyChip key={replyTo.key} target={replyTo} onCancel={() => onReplyChange(null)} /> : null}
      <SessionChatInput
        // One row (attach, field, mic, send) that grows into a card as text wraps.
        inline
        cardClassName={BOT_CARD_CLASS}
        projectId={projectId}
        sessionId={sessionId}
        draftScope={draftScope}
        hideAgentPicker
        hideModelPicker
        hideContextMeter
        disabled={disabled}
        providers={providers}
        {...mentions}
        agents={local.agent.list}
        models={local.model.list}
        selectedModel={local.model.currentKey ?? null}
        modelRequired
        modelsLoading={providersLoading}
        onRetryModels={providersFailed && !providers ? () => void refetchProviders() : undefined}
        messages={messages}
        underbarPlacement="inline"
        slashMenuPlacement="above"
        // The message column already carries the gutter: the card's edges are its edges.
        parentClassName="max-w-none px-0"
        placeholder={placeholder}
        // Static: the rotating tips (⌘K, `/` commands) are for the session page.
        hint={placeholder}
        prefill={prefill ?? null}
        isBusy={session.isBusy}
        onStop={onStop}
        canStop={!!onStop}
        isSending={steer.isPending}
        onSend={handleSend}
        // The ask sits at the end of the conversation (`BotAsks`); the field asks the Bot about it.
        lockForQuestion={ask.questionLive}
        questionPlaceholder={ask.questionLive ? tQuestion('clarifyPlaceholder') : null}
        lockForApproval={session.permissions.length > 0 && session.isBusy}
        onCustomAnswer={(text) => {
          // The field clears on send; a clarification that fails to send gets its text back (`BotAsks`).
          // One already in flight: the question would decline this one, so its text goes back now.
          if (!ask.noteClarification(text)) return;
          ask.questionRef.current?.submitCustomAnswer(text);
        }}
        questionButtonLabel={ask.question ? ask.actionLabel : null}
        questionCanAct={ask.canAct}
        onQuestionAction={() => ask.questionRef.current?.performAction()}
      />
    </div>
  );
}

/** The event came from the composer's editor and the editor holds no text. */
function isEmptyField(target: EventTarget): boolean {
  if (!(target instanceof Element)) return false;
  const editor = target.closest(COMPOSER_EDITOR_SELECTOR);
  return !!editor && !editor.textContent?.trim();
}

/**
 * The Bot card: a pill while it is one row, the card's own `rounded-2xl` once
 * the text wraps (`data-composer-collapsed` is the shared card's one-row
 * state). The attach button takes the round shape of the mic and send
 * buttons beside it: three `size-8` circles with `size-4` glyphs on one line.
 * The raised look is the one every main chat input shares.
 */
export const BOT_CARD_CLASS =
  `${COMPOSER_RAISED_CARD_CLASS} data-[composer-collapsed]:rounded-full [&_.kortix-composer-underbar_button]:rounded-full`;

/**
 * A composer with the message its next send answers over it (`ReplyChip`), for
 * a chat with no session behind it. Esc in the empty field cancels the reply.
 */
export function ReplyComposer({
  replyTo,
  onReplyChange,
  children,
}: {
  replyTo: BotReplyTarget | null;
  onReplyChange: (target: null) => void;
  children: ReactNode;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing || !replyTo || !isEmptyField(event.target)) return;
    event.preventDefault();
    onReplyChange(null);
  };
  return (
    <div onKeyDown={onKeyDown}>
      {replyTo ? <ReplyChip key={replyTo.key} target={replyTo} onCancel={() => onReplyChange(null)} /> : null}
      {children}
    </div>
  );
}

/**
 * The reply waiting to go out, directly above the card: who it answers, one
 * line of the message, and an X. A keyboard press on the X sends focus to
 * the field, since the X unmounts with the chip; a pointer press leaves
 * focus alone.
 */
function ReplyChip({ target, onCancel }: { target: BotReplyTarget; onCancel: () => void }) {
  const t = useTranslations('botPage');
  const cancel = (event: MouseEvent<HTMLButtonElement>) => {
    onCancel();
    if (event.detail === 0) focusBotComposer();
  };
  // A muted pill the card's width (`bg-muted`, the chat bubbles' fill), no border, no rule.
  return (
    <div className="bg-muted mb-1.5 flex w-full items-center gap-2 rounded-full py-1 pr-1 pl-4" title={target.quote}>
      <p className="min-w-0 flex-1 truncate text-sm leading-5">
        <span className="text-foreground">
          {target.author ? t('chat.replyingTo', { name: target.author }) : t('chat.replyingToYourself')}
        </span>
        <span className="text-muted-foreground">{` ${target.quote.replace(/\s+/g, ' ')}`}</span>
      </p>
      <Button variant="ghost" size="icon" className="text-muted-foreground rounded-full" aria-label={t('chat.cancelReply')} onClick={cancel}>
        <Close />
      </Button>
    </div>
  );
}
