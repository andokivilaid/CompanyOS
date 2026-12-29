'use client';

import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { cn } from '../../lib/utils';
import { ArrowUpIcon as ArrowUp, SquareIcon, WaveformIcon, XIcon } from '@phosphor-icons/react';
import { AnimatePresence, m } from 'motion/react';
import { useRef, type MouseEvent } from 'react';
import { useTranslations } from '../../i18n';
import { NO_MODEL_AVAILABLE_ACTION_MESSAGE } from '../models/model-availability';
import type { ComposerCall } from '../voice/composer-call';
import { NO_AGENT_ACCESS_MESSAGE } from './composer-agent-access';

/**
 * Send ⇄ stop ⇄ pending cross-fade. The three states used to be three separate
 * `return`s, so the glyph hard-cut between them on every turn boundary — the
 * most-watched control in the app changing identity with no transition.
 */
const ICON_SWAP = {
  initial: { scale: 0.25, opacity: 0, filter: 'blur(4px)' },
  animate: { scale: 1, opacity: 1, filter: 'blur(0px)' },
  exit: { scale: 0.25, opacity: 0, filter: 'blur(4px)' },
  transition: { type: 'spring', duration: 0.3, bounce: 0 },
} as const;

/** The default double-click interval of Windows and macOS. */
const DOUBLE_CLICK_MS = 500;

/**
 * Does the Send slot offer the host's voice call? Only on an empty composer
 * (no text, file, quote or paste) that could otherwise send: no question
 * holds it, and nothing refuses a send (no agent, no model, a disabled or
 * busy composer). Every other state keeps the control it had.
 */
export function offersComposerCall({
  call,
  canSubmit,
  lockForQuestion,
  disabled,
  agentUnavailable,
  modelUnavailable,
}: Pick<SendStopControlProps, 'call' | 'canSubmit' | 'lockForQuestion' | 'disabled' | 'agentUnavailable' | 'modelUnavailable'>): boolean {
  return !!call && !canSubmit && !lockForQuestion && !disabled && !agentUnavailable && !modelUnavailable;
}

export interface SendStopControlProps {
  isSending: boolean;
  /** Take the send in flight back. Set only while the host still can: the spinner becomes Cancel. */
  onCancelSend?: () => void;
  isBusy: boolean;
  onStop?: () => void;
  stopDisabled: boolean;
  /**
   * May this viewer stop the running turn (`useSession().canStop`)? In a
   * shared session only the member who started it, the session owner or a
   * project manager may. False shows Send while busy: the message queues.
   */
  canStop?: boolean;
  /**
   * Stop or nothing: a dictation take owns the row, so Send, Submit and the
   * question action step aside. Stop shows under its usual guards, drawn as
   * secondary because Done is the row's primary action.
   */
  stopOnly?: boolean;
  escCount: number;
  lockForQuestion: boolean;
  questionButtonLabel?: string | null;
  /**
   * A labeled button that submits, shown in place of send AND stop. Set while
   * the composer edits a queued message: the send saves the edit back into
   * the queue, so a busy turn's Stop is not the action on offer.
   */
  submitLabel?: string | null;
  questionCanAct: boolean;
  hasText: boolean;
  canSubmit: boolean;
  submitDisabled: boolean;
  disabled: boolean;
  modelUnavailable: boolean;
  /**
   * The agent roster is empty for this user, so nothing can run this prompt.
   * Outranks `modelUnavailable` in the copy: with no agent, the model is not
   * the thing to go fix.
   */
  agentUnavailable?: boolean;
  /** A selected upload failed. Send is refused until it is retried or removed. */
  attachmentFailed?: boolean;
  /** Why the selected model cannot take the attachments. Send is refused while set. */
  attachmentUnsupported?: string | null;
  /**
   * The host's voice call (flag `voice_call`). With nothing to send, the Send
   * button calls instead: same place, same shape, a waveform for the arrow
   * (`offersComposerCall`). Absent: Send stays as it was.
   */
  call?: ComposerCall;
  onSubmit: () => void;
}

export function SendStopControl({
  isSending,
  onCancelSend,
  isBusy,
  onStop,
  stopDisabled,
  canStop = true,
  stopOnly = false,
  escCount,
  lockForQuestion,
  questionButtonLabel,
  submitLabel = null,
  questionCanAct,
  hasText,
  canSubmit,
  submitDisabled,
  disabled,
  modelUnavailable,
  agentUnavailable = false,
  attachmentFailed = false,
  attachmentUnsupported = null,
  call,
  onSubmit,
}: SendStopControlProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('threads');
  const tCall = useTranslations('voiceCall');
  const tDesktop = useTranslations('sessionDesktop');
  const tAttachments = useTranslations('hardcodedUi.composerAttachments');
  const tCommon = useTranslations('common');
  // Send and Cancel swap in one place, so the second click of a double-click on
  // one lands on the other. Only a repeat of a click that ran here is dropped:
  // the first of two can also have closed a menu.
  const ranAt = useRef(-Infinity);
  const press = (event: MouseEvent, run?: () => void) => {
    if (event.detail > 1 && event.timeStamp - ranAt.current < DOUBLE_CLICK_MS) return;
    ranAt.current = event.timeStamp;
    run?.();
  };
  // One line, the same one the agent picker's tooltip carries — the two
  // controls are refusing for one reason and must not word it two ways.
  const refusal = agentUnavailable
    ? NO_AGENT_ACCESS_MESSAGE
    : modelUnavailable
      ? NO_MODEL_AVAILABLE_ACTION_MESSAGE
      : attachmentFailed
        ? tAttachments('failedBlocksSend')
        : attachmentUnsupported;

  // One button for both: typing turns the waveform into the arrow and
  // clearing turns it back. That swap is keyboard-driven, so it is instant:
  // both glyphs share the `send` key and only busy ⇄ send cross-fades
  // (kortix-brand motion.md, "Never animate a keyboard-initiated action").
  const callOffered = offersComposerCall({
    call,
    canSubmit,
    lockForQuestion,
    disabled,
    agentUnavailable,
    modelUnavailable,
  });
  const callLabel = call?.inCall ? tCall('inCall') : tCall('start');

  const sendButton = (
    <Hint side="top" label={callOffered ? callLabel : (refusal ?? (isBusy && !lockForQuestion ? t('sendWhileBusy') : t('sendMessage')))}>
      {/* The span, not the button, carries the tooltip trigger: a disabled
          button takes no pointer events, so the reason the send is off would
          never open — which is exactly the state where the reason matters
          most. */}
      <span className="inline-flex">
        <Button
          size="icon"
          disabled={
            callOffered
              ? !!call?.inCall
              : lockForQuestion
                ? (!canSubmit && !questionCanAct) || disabled
                : !canSubmit || submitDisabled
          }
          onClick={callOffered ? () => call?.onCall() : (event) => press(event, onSubmit)}
          // The control's NAME stays "Send message" in every send state. The
          // refusal is a `aria-describedby`-style detail, not an identity —
          // swapping the name for it made a screen reader announce the button
          // as "No agent available", with nothing left saying what it does.
          // Calling is another action, so it is another name.
          aria-label={callOffered ? tCall('start') : t('sendMessage')}
          title={callOffered ? undefined : (refusal ?? undefined)}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <m.span key={disabled ? 'busy' : 'send'} className="flex items-center" {...ICON_SWAP}>
              {disabled ? (
                <Loading className="size-3.5 shrink-0" />
              ) : callOffered ? (
                <WaveformIcon weight="bold" className="size-4" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </m.span>
          </AnimatePresence>
        </Button>
      </span>
    </Hint>
  );

  const canShowStop = !isSending && isBusy && canStop && !lockForQuestion;
  if (stopOnly && !canShowStop) return null;

  if (isSending && !lockForQuestion) {
    const label = onCancelSend ? tCommon('cancel') : t('sending');
    return (
      <Hint side="top" label={label}>
        <Button
          size="icon"
          aria-label={label}
          onClick={(event) => press(event, onCancelSend)}
          disabled={!onCancelSend}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <m.span key={onCancelSend ? 'cancel' : 'pending'} className="flex items-center" {...ICON_SWAP}>
              {onCancelSend ? (
                <span className="relative flex items-center justify-center">
                  <Loading className="absolute size-6 [&_circle]:stroke-2" />
                  <XIcon className="size-3" />
                </span>
              ) : (
                <Loading className="size-4" />
              )}
            </m.span>
          </AnimatePresence>
        </Button>
      </Hint>
    );
  }

  if (submitLabel && !lockForQuestion && !stopOnly) {
    return (
      <Hint side="top" label={refusal ?? submitLabel}>
        <span className="inline-flex">
          <Button
            disabled={!canSubmit || submitDisabled}
            onClick={onSubmit}
            title={refusal ?? undefined}
            className="hit-area-1 shrink-0 rounded-xl transition-[color,background-color,opacity,scale] duration-(--duration-slow) ease-out active:scale-[0.96] active:duration-(--duration-normal)"
          >
            {submitLabel}
          </Button>
        </span>
      </Hint>
    );
  }

  // The session is working, so STOP is the only honest control here — even
  // while the host has not handed one down yet. It used to require
  // `onStop || stopDisabled`, and with neither the whole component fell
  // through to `return null` and the button VANISHED mid-turn. A disabled stop
  // says "working, cannot cancel yet"; nothing at all says "broken", and
  // `project-home.tsx:249` had to pass a dummy `stopDisabled` to work around it.
  if (canShowStop) {
    // A follow-up typed during the turn gets Send too (KRTX-2556): with Stop
    // alone, a click meant to send it ended the run and left it unsent. Send
    // goes out the way Enter does; Stop steps back to secondary beside it.
    const followUp = !stopOnly && (hasText || canSubmit);
    const stop = (
      <div className="relative flex items-center">
        {escCount > 0 && (
          // Progress toward the triple-ESC stop: one pip per press, so the
          // count reads at a glance instead of as a bare "×2".
          <div
            role="status"
            className="animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2 pointer-events-none absolute right-1/2 bottom-full mb-2 translate-x-1/2 duration-(--duration-normal)"
          >
            <div className="bg-background text-foreground inline-flex w-fit items-center gap-2 rounded-lg border px-2 py-1 text-xs whitespace-nowrap">
              <span className="flex items-center gap-1" aria-hidden>
                {[0, 1, 2].map((pip) => (
                  <span
                    key={pip}
                    className={cn(
                      'size-1.5 rounded-full',
                      pip < escCount ? 'bg-foreground' : 'bg-muted-foreground/30',
                    )}
                  />
                ))}
              </span>
              <span className="flex items-center gap-1">
                <Kbd>{tDesktop('escape')}</Kbd>
                <span className="tabular-nums">
                  {escCount === 1
                    ? tI18nComplete.raw('textb9ef397631ca')
                    : tI18nComplete.raw('text9754e2d14f9e')}
                </span>
              </span>
            </div>
          </div>
        )}
        <Hint
          side="top"
          label={
            <span className="flex items-center gap-2">
              {tI18nComplete.raw('textcae7d57bc067')}
              <span className="flex items-center gap-1 opacity-60">
                <Kbd>{tDesktop('escape')}</Kbd>
                <span className="tabular-nums">×3</span>
              </span>
            </span>
          }
        >
          <Button
            size="icon"
            variant={followUp || stopOnly ? 'secondary' : 'default'}
            aria-label={t('stop')}
            onClick={onStop}
            disabled={stopDisabled || !onStop}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <m.span key="stop" className="flex items-center" {...ICON_SWAP}>
                <SquareIcon weight="fill" className="size-4 shrink-0" />
              </m.span>
            </AnimatePresence>
          </Button>
        </Hint>
      </div>
    );
    if (!followUp) return stop;
    return (
      // Its own key: without one React reuses Stop's box and hands its tooltip to Send, whose hint then never opens.
      <div key="follow-up" className="flex items-center gap-1.5">
        {stop}
        {sendButton}
      </div>
    );
  }

  if (lockForQuestion && questionButtonLabel && !hasText) {
    return (
      <Button
        disabled={!questionCanAct || disabled}
        onClick={onSubmit}
        className="hit-area-1 shrink-0 rounded-xl transition-[color,background-color,opacity,scale] duration-(--duration-slow) ease-out active:scale-[0.96] active:duration-(--duration-normal)"
      >
        {questionButtonLabel}
      </Button>
    );
  }

  return sendButton;
}
