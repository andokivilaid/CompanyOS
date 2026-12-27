'use client';

import { useTranslations } from '../../i18n';
/**
 * QuestionPrompt — the agent's question, as one card above the chat input.
 *
 * - Top row: an `n of N` pager and dismiss (×)
 * - The question as the title
 * - Numbered option rows (1, 2, …) split by hairlines; a picked row turns its
 *   number blue and shows a check. One choice answers on click and moves on;
 *   several choices toggle.
 * - A typed answer row under the options
 * - Footer: Skip (the agent decides) and Continue / Submit
 * - Keyboard: 1–9 pick a row, ↑/↓ move between rows, Enter activates
 */

import { cn } from '../../lib/utils';
import type { QuestionAnswer, QuestionInfo, QuestionRequest } from '../../internal/session-types';
import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Button } from '../../primitives/button';
import { NEEDS_INPUT_PRIMARY_BUTTON } from './needs-input-status';
import { Textarea } from '../../primitives/textarea';
import Loading from '../../primitives/loading';
import { Close } from '../../icons/close';

// ---------------------------------------------------------------------------
// Lightweight markdown renderer for question text (no Shiki/KaTeX/Mermaid)
// ---------------------------------------------------------------------------

function QuestionMarkdown({ content, className }: { content: string; className?: string }) {
  return (
    <div className={cn('question-md', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          // `pre-line`: a single newline is a line break. A question's lines (a workflow's
          // title, phases and agent count) would otherwise run together as one paragraph.
          p: ({ children }) => (
            <p className="my-1 leading-relaxed whitespace-pre-line">{children}</p>
          ),
          strong: ({ children }) => (
            <strong className="text-foreground font-semibold">{children}</strong>
          ),
          em: ({ children }) => <em className="text-muted-foreground">{children}</em>,
          ul: ({ children }) => <ul className="my-0.5 list-disc pl-4">{children}</ul>,
          ol: ({ children }) => <ol className="my-0.5 list-decimal pl-4">{children}</ol>,
          li: ({ children }) => <li className="my-0">{children}</li>,
          code: ({ children }) => (
            <code className="bg-muted rounded-md px-1 py-0.5 font-mono text-xs">{children}</code>
          ),
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:text-primary/80 underline underline-offset-2"
            >
              {children}
            </a>
          ),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

/** The action the main send button should perform when a question is active. */
export type QuestionAction = 'send' | 'next' | 'submit' | 'add';

/** Methods exposed via ref for parent-driven interaction. */
export interface QuestionPromptHandle {
  /** Submit a custom answer (typed in the main chat textarea) for the current question. */
  submitCustomAnswer: (text: string) => void;
  /** Whether the current question accepts a custom text answer. */
  acceptsCustom: boolean;
  /** What action the main send button should show/perform. */
  action: QuestionAction;
  /** Whether the action can be performed right now (e.g. multi-select has selections). */
  canAct: boolean;
  /** Perform the current action (next/submit). Called by the main send button. */
  performAction: () => void;
}

interface QuestionPromptProps {
  request: QuestionRequest;
  renderPreview?: (file: NonNullable<QuestionInfo['options'][number]['preview']>) => React.ReactNode;
  /** What the question is about, above its options. */
  renderFiles?: (files: NonNullable<QuestionInfo['files']>) => React.ReactNode;
  onReply: (requestId: string, answers: QuestionAnswer[]) => void | Promise<void>;
  onReject: (requestId: string) => void;
  onDiscuss?: (text: string) => Promise<unknown>;
  /** Called whenever the question's action state changes (for syncing to the send button). */
  /** `acceptsCustom`: the current step takes a typed answer (a host may say so in its composer). */
  onActionChange?: (action: QuestionAction, canAct: boolean, acceptsCustom: boolean) => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const QuestionPrompt = React.forwardRef<QuestionPromptHandle, QuestionPromptProps>(
  function QuestionPrompt({ request, renderPreview, renderFiles, onReply, onReject, onActionChange, onDiscuss }, ref) {
    const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
    const tCommon = useTranslations('common');
    const tQuestion = useTranslations('questionPrompt');
    const questions = request.questions;
    const total = questions.length;
    const isSingle = total === 1 && !questions[0].multiple;

    const [tab, setTab] = useState(0);
    // The furthest step reached: the pager's › walks back up to it.
    const [furthest, setFurthest] = useState(0);
    const [answers, setAnswers] = useState<QuestionAnswer[]>(() => questions.map(() => []));
    const [drafts, setDrafts] = useState<string[]>(() => questions.map(() => ''));
    const [replying, setReplying] = useState(false);
    const submitting = useRef(false);
    const [error, setError] = useState<string | null>(null);
    const [discussion, setDiscussion] = useState<string | null>(null);
    const [discussing, setDiscussing] = useState(false);
    const discussingRef = useRef(false);
    const rowsRef = useRef<HTMLDivElement>(null);
    const customRef = useRef<HTMLInputElement>(null);
    /**
     * A composer host (`onActionChange`) that also takes discussion
     * (`onDiscuss`): its composer is always for asking about the question,
     * and answers, typed ones included, are given in this card.
     */
    const clarifyInComposer = Boolean(onActionChange) && Boolean(onDiscuss);
    const composerHost = Boolean(onActionChange);
    const [answered, setAnswered] = useState(false);

    const currentQuestion = questions[tab] as QuestionInfo | undefined;
    const isMulti = currentQuestion?.multiple ?? false;
    const options = currentQuestion?.options ?? [];
    const currentAnswers = answers[tab] ?? [];
    const currentAnswerSet = new Set(currentAnswers);
    const showCustom = currentQuestion?.custom !== false;
    const draft = drafts[tab] ?? '';
    const isLast = tab === total - 1;
    const locked = replying || answered;

    /** What this step sends: the picked rows, and the typed answer (it replaces a single pick). */
    const stepAnswer = (() => {
      const typed = showCustom ? draft.trim() : '';
      if (!isMulti) return typed ? [typed] : currentAnswers;
      return typed && !currentAnswers.includes(typed) ? [...currentAnswers, typed] : currentAnswers;
    })();

    const reply = useCallback(
      async (values: QuestionAnswer[]) => {
        if (submitting.current) return;
        submitting.current = true;
        setReplying(true);
        setError(null);
        try {
          await onReply(request.id, values);
          setAnswered(true);
        } catch {
          setError(tQuestion('submitFailed'));
        } finally {
          submitting.current = false;
          setReplying(false);
        }
      },
      [onReply, request.id, tQuestion],
    );

    /** Store this step's answer, then step on, or send every answer from the last step. */
    const commit = useCallback(
      (answer: QuestionAnswer) => {
        if (submitting.current || answered) return;
        const next = answers.map((a, i) => (i === tab ? answer : a));
        setAnswers(next);
        setDrafts((d) => d.map((v, i) => (i === tab ? '' : v)));
        if (tab >= total - 1) {
          void reply(next);
          return;
        }
        setTab(tab + 1);
        setFurthest((f) => Math.max(f, tab + 1));
      },
      [answers, tab, total, reply, answered],
    );

    const toggle = useCallback(
      (answer: string) => {
        if (submitting.current) return;
        setAnswers((prev) =>
          prev.map((a, i) =>
            i !== tab ? a : a.includes(answer) ? a.filter((v) => v !== answer) : [...a, answer],
          ),
        );
      },
      [tab],
    );

    const selectOption = useCallback(
      (optIndex: number) => {
        const opt = options[optIndex];
        if (!opt || locked) return;
        if (isMulti) toggle(opt.label);
        else commit([opt.label]);
      },
      [options, locked, isMulti, toggle, commit],
    );

    /** Send a clarification request: discussion, never an answer. True when it was sent. */
    const discuss = useCallback(
      async (text: string): Promise<boolean> => {
        if (!onDiscuss || !text.trim() || discussingRef.current) return false;
        discussingRef.current = true;
        setDiscussing(true);
        setError(null);
        try {
          await onDiscuss(
            `Please clarify this question (this is not my answer):\n${currentQuestion?.question ?? questions.map((q) => q.question).join('\n')}\n\n${text}`,
          );
          return true;
        } catch {
          setError(tQuestion('clarificationFailed'));
          return false;
        } finally {
          discussingRef.current = false;
          setDiscussing(false);
        }
      },
      [onDiscuss, currentQuestion?.question, questions, tQuestion],
    );

    /** A typed answer to the current step: from the card's answer row, or a host's composer. */
    const answerCustom = useCallback(
      (value: string) => {
        const trimmed = value.trim();
        if (!trimmed || submitting.current || answered || !showCustom) return;
        if (isMulti) {
          setDrafts((d) => d.map((v, i) => (i === tab ? '' : v)));
          if (!currentAnswers.includes(trimmed)) toggle(trimmed);
          return;
        }
        commit([trimmed]);
      },
      [answered, showCustom, isMulti, tab, currentAnswers, toggle, commit],
    );

    /** Called by the parent (via ref) with the composer's text: a clarification, or a typed answer. */
    const handleCustomSubmit = useCallback(
      (value: string) => {
        if (clarifyInComposer) {
          void discuss(value);
          return;
        }
        answerCustom(value);
      },
      [clarifyInComposer, discuss, answerCustom],
    );

    const proceed = useCallback(() => {
      if (stepAnswer.length > 0) commit(stepAnswer);
    }, [stepAnswer, commit]);

    /** Skip this step: no answer, the agent decides. */
    const skip = useCallback(() => commit([]), [commit]);

    // What the host composer's send button does. With discussion, the
    // composer only clarifies: the card's own footer steps and submits.
    const action: QuestionAction = clarifyInComposer || isSingle ? 'send' : isLast ? 'submit' : 'next';
    const canAct = (() => {
      if (locked || clarifyInComposer) return false;
      if (action === 'send') return true;
      return stepAnswer.length > 0;
    })();

    // Keyboard first: a step change keeps the focus in the card. The row that
    // had it unmounts with its step, so the focus would fall to <body> and the
    // next number key would go nowhere.
    const cardRef = useRef<HTMLDivElement>(null);
    const lastTab = useRef(tab);
    useEffect(() => {
      if (lastTab.current === tab) return;
      lastTab.current = tab;
      const card = cardRef.current;
      if (!card || typeof card.querySelector !== 'function') return;
      const active = card.ownerDocument.activeElement;
      if (active && active !== card.ownerDocument.body && !card.contains(active)) return;
      card.querySelector<HTMLElement>('[data-question-row]')?.focus({ preventScroll: true });
    }, [tab]);

    const acceptsCustom = clarifyInComposer || showCustom;
    useEffect(() => {
      onActionChange?.(action, canAct, acceptsCustom);
    }, [action, canAct, acceptsCustom, onActionChange]);

    useImperativeHandle(
      ref,
      () => ({
        submitCustomAnswer: handleCustomSubmit,
        acceptsCustom,
        action,
        canAct,
        performAction: proceed,
      }),
      [handleCustomSubmit, acceptsCustom, action, canAct, proceed],
    );

    const reject = useCallback(() => {
      setReplying(true);
      onReject(request.id);
    }, [request.id, onReject]);

    /** 1–9 pick a row (the number after the last row focuses the typed answer); ↑/↓ move between rows. */
    const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.metaKey || event.ctrlKey || event.altKey || locked) return;
      const target = event.target as HTMLElement;
      if (target.tagName === 'VIDEO') return;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;
      if (/^[1-9]$/.test(event.key)) {
        const index = Number(event.key) - 1;
        const extras = isMulti
          ? currentAnswers.filter((answer) => !options.some((option) => option.label === answer))
          : [];
        if (index < options.length) selectOption(index);
        else if (index < options.length + extras.length) toggle(extras[index - options.length]);
        else if (index === options.length + extras.length) customRef.current?.focus();
        else return;
        event.preventDefault();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const rows = Array.from(rowsRef.current?.querySelectorAll<HTMLElement>('[data-question-row]') ?? []);
      if (rows.length === 0) return;
      const at = rows.indexOf(document.activeElement as HTMLElement);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      rows[(at + step + rows.length) % rows.length]?.focus();
      event.preventDefault();
    };

    if (answered)
      return (
        <p role="status" className="px-3 py-2 text-sm">
          {tQuestion('submitted')}
        </p>
      );

    if (!currentQuestion) return null;

    // Typed answers go in the card's answer row, unless a composer host takes
    // them in its composer (one without discussion, the inbox deck).
    const inlineCustom = showCustom && (!composerHost || clarifyInComposer);
    // The footer steps the question unless the host's composer does it (the inbox deck).
    const showFooter = !composerHost || clarifyInComposer;
    const customExtras = isMulti
      ? currentAnswers.filter((answer) => !options.some((option) => option.label === answer))
      : [];
    const compare = renderPreview && options.length === 2 && options.every((option) => option.preview);
    const primaryLabel = replying
      ? tQuestion('submitting')
      : isSingle
        ? tQuestion('submitAnswer')
        : isLast
          ? tQuestion('submitAnswers')
          : tQuestion('continue');

    return (
      <div
        ref={cardRef}
        className="@container/question bg-background relative isolate z-10 mb-1 w-full overflow-hidden rounded-xl border wrap-anywhere"
        onKeyDown={onKeyDown}
        aria-busy={replying || undefined}
      >
        {/* The header band: the pager and close, then the question itself. */}
        <div className="bg-muted/50 border-border border-b">
          {/* With one question there is nothing to page through: the close
              control sits on the question's own line, not on an empty row. */}
          {total > 1 ? (
          <div className="flex items-center gap-2 pt-1.5 pr-1.5 pl-4">
            <div className="text-muted-foreground -ml-1.5 flex items-center text-xs tabular-nums">
              <button
                type="button"
                onClick={() => setTab(tab - 1)}
                disabled={tab === 0 || locked}
                aria-label={tCommon('back')}
                className={ICON_BUTTON}
              >
                <CaretLeftIcon className="size-3.5" />
              </button>
              <span aria-live="polite" className="px-0.5">
                {tQuestion('position', { current: tab + 1, total })}
              </span>
              <button
                type="button"
                onClick={() => setTab(tab + 1)}
                disabled={tab >= furthest || locked}
                aria-label={tCommon('next')}
                className={ICON_BUTTON}
              >
                <CaretRightIcon className="size-3.5" />
              </button>
            </div>
            <button
              type="button"
              onClick={reject}
              disabled={locked}
              aria-label={tI18nComplete.raw('text31d11513a187')}
              className={cn(ICON_BUTTON, 'ml-auto')}
            >
              <Close className="size-3.5" />
            </button>
          </div>
          ) : null}

          <div className={cn('flex items-start gap-2 pr-1.5 pl-4', total > 1 ? 'pt-0.5' : 'pt-1.5')}>
            <div className={cn('text-foreground max-h-40 min-w-0 flex-1 overflow-y-auto pb-3 text-sm leading-5 font-medium', total > 1 ? 'pr-2.5' : 'pt-1')}>
              <QuestionMarkdown className="[&_p]:my-0 [&_p+p]:mt-1" content={currentQuestion.question} />
              {isMulti && (
                <p className="text-muted-foreground mt-0.5 text-xs font-normal">
                  {tQuestion('selectAll')}
                </p>
              )}
            </div>
            {total > 1 ? null : (
              <button
                type="button"
                onClick={reject}
                disabled={locked}
                aria-label={tI18nComplete.raw('text31d11513a187')}
                className={cn(ICON_BUTTON, 'shrink-0')}
              >
                <Close className="size-3.5" />
              </button>
            )}
          </div>
        </div>

        {error && (
          <p role="alert" className="text-destructive px-4 pt-2 text-xs">
            {error}
          </p>
        )}

        {currentQuestion.files?.length && renderFiles ? (
          <div className="max-h-[min(50vh,24rem)] overflow-y-auto px-4 pt-3">{renderFiles(currentQuestion.files)}</div>
        ) : null}

        <div
          ref={rowsRef}
          role="group"
          aria-label={tI18nComplete.raw('text9a72221a2747')}
          className={cn(
            'divide-border max-h-[min(50vh,22rem)] divide-y overflow-y-auto px-1.5 pt-1',
            compare && '@lg/question:grid @lg/question:grid-cols-2 @lg/question:divide-y-0 [&>:nth-child(n+3)]:col-span-full',
          )}
        >
          {options.map((opt, i) => {
            const isPicked = currentAnswerSet.has(opt.label);
            const { title: optTitle, recommended } = splitRecommended(opt.label);
            const choice = (
              <button
                key={opt.label}
                type="button"
                data-question-row
                aria-pressed={isPicked}
                aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                disabled={locked}
                onClick={() => selectOption(i)}
                className={ROW}
              >
                <NumberBadge index={i} picked={isPicked} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="text-foreground">{optTitle}</span>
                    {recommended && (
                      <span className="text-muted-foreground shrink-0 text-xs">{recommended}</span>
                    )}
                  </span>
                  {opt.description && (
                    <span className="text-muted-foreground text-xs leading-relaxed">
                      {opt.description}
                    </span>
                  )}
                </span>
                <PickedCheck picked={isPicked} />
              </button>
            );
            const preview = opt.preview && renderPreview?.(opt.preview);
            if (!preview) return choice;
            return (
              <div key={opt.label} role="group" aria-label={optTitle} className="min-w-0">
                {choice}
                <div className="px-3 pb-3">{preview}</div>
              </div>
            );
          })}
          {/* Typed answers added to a several-choice question: picked rows, a click removes one. */}
          {customExtras.map((answer, i) => (
            <button
              key={answer}
              type="button"
              data-question-row
              onClick={() => toggle(answer)}
              aria-pressed
              aria-label={tQuestion('removeCustom', { answer })}
              disabled={locked}
              className={ROW}
            >
              <NumberBadge index={options.length + i} picked />
              <span className="text-foreground min-w-0 flex-1 break-words">{answer}</span>
              <PickedCheck picked />
            </button>
          ))}
          {inlineCustom && (
            <form
              className="flex items-baseline gap-3 px-2.5 py-2"
              onSubmit={(event) => {
                event.preventDefault();
                answerCustom(draft);
              }}
            >
              <NumberBadge index={options.length + customExtras.length} picked={!isMulti && draft.trim().length > 0} />
              <input
                ref={customRef}
                id={`${request.id}-custom`}
                value={draft}
                disabled={locked}
                onChange={(event) => {
                  const value = event.target.value;
                  setDrafts((d) => d.map((v, i) => (i === tab ? value : v)));
                }}
                placeholder={tQuestion('customPlaceholder')}
                aria-label={tQuestion('customAnswer')}
                className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent py-0.5 text-sm outline-none"
              />
            </form>
          )}
        </div>

        {onDiscuss && !composerHost && discussion !== null && (
          <form
            className="flex flex-col gap-1.5 px-4 pt-2"
            onSubmit={async (event) => {
              event.preventDefault();
              if (await discuss(discussion)) setDiscussion(null);
            }}
          >
            <label htmlFor={`${request.id}-discussion`} className="text-muted-foreground text-xs">
              {tQuestion('discussionLabel')}
            </label>
            <Textarea
              id={`${request.id}-discussion`}
              value={discussion}
              onChange={(event) => setDiscussion(event.target.value)}
              disabled={discussing}
              className="bg-background min-h-16"
            />
            <div className="flex justify-end gap-1">
              <Button
                type="button"
                variant="outline"
                onClick={() => setDiscussion(null)}
                disabled={discussing}
              >
                {tCommon('cancel')}
              </Button>
              <Button type="submit" variant="outline" disabled={discussing || !discussion.trim()}>
                {tQuestion('sendClarification')}
              </Button>
            </div>
          </form>
        )}

        {showFooter && (
          <>
            <p className="text-muted-foreground px-4 pt-2 pb-2.5 text-xs">{tQuestion('skipNote')}</p>
            <div className="flex items-center gap-1 border-t px-2 py-2">
              <Button variant="ghost" onClick={skip} disabled={locked}>
                {tQuestion('skip')}
              </Button>
              {onDiscuss && !composerHost && discussion === null && (
                <Button
                  variant="ghost"
                  className="text-muted-foreground"
                  onClick={() => setDiscussion('')}
                  disabled={locked}
                >
                  {tQuestion('askClarification')}
                </Button>
              )}
              <Button
                className={cn('ml-auto', NEEDS_INPUT_PRIMARY_BUTTON)}
                onClick={proceed}
                disabled={locked || stepAnswer.length === 0}
              >
                {replying && <Loading className="size-3.5" />}
                {primaryLabel}
              </Button>
            </div>
          </>
        )}
        {!showFooter && replying && (
          <p role="status" className="text-muted-foreground flex items-center gap-2 px-4 pb-2 text-xs">
            <Loading className="size-3.5 shrink-0" />
            {tQuestion('submitting')}
          </p>
        )}
      </div>
    );
  },
);

const ICON_BUTTON =
  'text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 max-sm:size-12 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors disabled:pointer-events-none disabled:opacity-40';

// The row is square, so the hairline between rows runs straight to its ends.
// The rounded hover fill is a layer inset from the hairlines.
const ROW =
  'relative isolate flex w-full cursor-pointer items-baseline gap-3 px-2.5 py-2 text-left text-sm outline-none before:absolute before:inset-x-0 before:inset-y-0.5 before:-z-10 before:rounded-lg before:transition-colors before:duration-fast hover:before:bg-muted/60 focus-visible:before:bg-muted/60 disabled:cursor-default';

/** The row's number (1, 2, …): muted at rest, blue once picked. */
function NumberBadge({ index, picked }: { index: number; picked: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-lg text-xs tabular-nums transition-colors duration-fast',
        picked ? 'bg-kortix-blue text-background' : 'bg-muted text-muted-foreground',
      )}
    >
      {index + 1}
    </span>
  );
}

/** A check at the row's end once it is picked; the slot keeps its width so the row never shifts.
 *  The row aligns on the title's baseline; an SVG's baseline is its bottom edge, so `-mb-1`
 *  lowers the check until its middle meets the middle of the title's capitals. */
function PickedCheck({ picked }: { picked: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn('text-kortix-blue -mb-1 size-4 shrink-0', !picked && 'invisible')}
    >
      <path
        d="M3.5 8.5l3 3 6-7"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** A, B, … Z, then AA, AB, … for the rare list longer than 26. */
export function optionLetter(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** Agents mark the suggested option by suffixing its label with
 *  "(Recommended)". Show that as a quiet tag; the reply keeps the raw label. */
function splitRecommended(label: string): { title: string; recommended: string | null } {
  // Same result as `/^(.*?)\s*\((Recommended)\)\s*$/i`, whose `.*?` and `\s*`
  // backtrack quadratically on a long space run (CodeQL js/polynomial-redos):
  // the title is the text before the tag, trimmed, on one line.
  const match = /\((Recommended)\)\s*$/i.exec(label);
  const title = match ? label.slice(0, match.index).trimEnd() : '';
  return match && !/[\n\r\u2028\u2029]/.test(title)
    ? { title, recommended: match[1] }
    : { title: label, recommended: null };
}
