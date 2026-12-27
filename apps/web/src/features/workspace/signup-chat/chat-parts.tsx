'use client';

import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { SessionDotMatrix } from '@kortix/ui/dot-matrix/session-dot-matrix';
import { useReducedMotion } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { ArrowUpIcon, CheckIcon, XIcon } from '@phosphor-icons/react';
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

/** One word at a time, as a real session streams. */
const WORD_MS = 24;

/**
 * Kortix speaks. The words arrive one by one, once; `instant` shows a line
 * that was already said (an answered step, a reload). A screen reader gets the
 * whole text at once. `onDone` runs when the last word is in.
 */
export function Say({
  heading,
  lines,
  instant = false,
  onDone,
}: {
  heading?: string;
  lines: readonly string[];
  instant?: boolean;
  onDone?: () => void;
}) {
  const calm = useReducedMotion();
  const all = heading ? [heading, ...lines] : lines;
  const total = all.reduce((sum, line) => sum + line.split(' ').length, 0);
  const [shown, setShown] = useState(instant ? total : 0);
  const count = calm ? total : shown;
  const done = count >= total;

  useEffect(() => {
    if (done) return;
    const timer = setTimeout(() => setShown((value) => value + 1), WORD_MS);
    return () => clearTimeout(timer);
  }, [done, shown]);

  const finished = useRef(onDone);
  finished.current = onDone;
  useEffect(() => {
    if (done) finished.current?.();
  }, [done]);

  let left = count;
  return (
    <div className="flex flex-col gap-2 text-base text-pretty">
      {all.map((line, index) => {
        const words = line.split(' ');
        const part = words.slice(0, Math.max(0, left)).join(' ');
        left -= words.length;
        const Tag = heading && index === 0 ? 'h1' : 'p';
        return (
          <Tag key={line} className={cn(Tag === 'h1' && 'mb-1 text-2xl font-medium tracking-tight text-balance', !part && 'hidden')}>
            <span className="sr-only">{line}</span>
            <span aria-hidden>{part}</span>
          </Tag>
        );
      })}
    </div>
  );
}

/** One line of work: running, done, or not possible. */
export function Activity({ state, children }: { state: 'running' | 'done' | 'failed'; children: ReactNode }) {
  return (
    <div className="text-muted-foreground animate-in fade-in-0 flex min-h-6 items-center gap-3 text-sm" role="status">
      <span className="flex size-4 shrink-0 items-center justify-center">
        {state === 'running' ? <SessionDotMatrix size={14} /> : null}
        {state === 'done' ? <CheckIcon className="text-kortix-green size-4" /> : null}
        {state === 'failed' ? <XIcon className="size-4" /> : null}
      </span>
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </div>
  );
}

/** Where the pressed answer was: the next bubble starts there. Read once. */
let pressedAt: DOMRect | null = null;
export const rememberPressed = (element: Element | null | undefined) => {
  pressedAt = element?.getBoundingClientRect() ?? null;
};

/** The person's answer. "Change" goes back to its question. */
export function Answer({ text, onChange }: { text: string; onChange?: () => void }) {
  const t = useTranslations('signupChat');
  const calm = useReducedMotion();
  const bubble = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const from = pressedAt;
    pressedAt = null;
    const to = bubble.current?.getBoundingClientRect();
    if (!from || !to || calm) return;
    bubble.current!.animate(
      [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }],
      { duration: 200, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
    );
    // Once, when the answer lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="group flex max-w-full items-center justify-end gap-1 self-end pl-6">
      {onChange ? (
        <Button
          type="button"
          variant="link"
          size="xs"
          onClick={onChange}
          className="text-muted-foreground hover:text-foreground shrink-0 pointer-fine:opacity-0 transition-opacity duration-fast group-hover:opacity-100 focus-visible:opacity-100"
        >
          {t('change')}
        </Button>
      ) : null}
      <div ref={bubble} className="bg-muted min-w-0 rounded-xl px-3.5 py-2.5 text-sm font-medium wrap-anywhere">
        {text}
      </div>
    </div>
  );
}

export interface ChatOption<Id extends string> {
  id: Id;
  label: string;
  mark?: ReactNode;
}

/** The answers to a question. One click answers; with `picked` a click selects. */
export function Options<Id extends string>({
  label,
  options,
  columns = 1,
  picked,
  onPick,
}: {
  label: string;
  options: readonly ChatOption<Id>[];
  columns?: 1 | 3;
  picked?: readonly Id[];
  onPick: (option: ChatOption<Id>) => void;
}) {
  return (
    <div role="group" aria-label={label} className={cn('animate-in fade-in-0 grid gap-2', columns === 3 && 'grid-cols-2 sm:grid-cols-3')}>
      {options.map((option) => {
        const on = picked?.includes(option.id);
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={picked ? on : undefined}
            onClick={(event) => {
              rememberPressed(event.currentTarget);
              onPick(option);
            }}
            className={cn(
              'bg-popover hover:bg-accent flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border px-3.5 py-2 text-left text-sm transition-colors duration-fast',
              'focus-visible:ring-ring focus-visible:ring-2 focus-visible:outline-none',
              on && 'border-foreground',
            )}
          >
            {option.mark}
            <span className="min-w-0 flex-1 wrap-break-word">{option.label}</span>
            {on ? <CheckIcon className="size-4 shrink-0" /> : null}
          </button>
        );
      })}
    </div>
  );
}

export function SkipLink({ label, onSkip }: { label: string; onSkip: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="text-muted-foreground hover:text-foreground -ml-2.5 self-start"
      onClick={(event) => {
        rememberPressed(event.currentTarget);
        onSkip();
      }}
    >
      {label}
    </Button>
  );
}

/** The message box of a question the person can answer in their own words. */
export function ChatInput({
  placeholder,
  onSend,
  inputRef,
}: {
  placeholder: string;
  onSend: (text: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const t = useTranslations('signupChat');
  const [text, setText] = useState('');
  const send = () => {
    const value = text.trim();
    if (!value) return;
    rememberPressed(inputRef.current);
    onSend(value);
    setText('');
  };
  return (
    <form
      className="animate-in fade-in-0 bg-popover ring-border/60 dark:ring-foreground/15 flex items-end gap-2 rounded-2xl p-2 shadow-xs ring-1"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      <textarea
        ref={inputRef}
        rows={1}
        value={text}
        maxLength={500}
        aria-label={placeholder}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          send();
        }}
        className="placeholder:text-muted-foreground field-sizing-content max-h-32 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-base outline-none md:text-sm"
      />
      <Button type="submit" size="icon" disabled={!text.trim()} aria-label={t('send')}>
        <ArrowUpIcon />
      </Button>
    </form>
  );
}

/** Keeps the end of the chat in view while it grows, unless the person scrolls up. */
export function useFollowEnd(scroller: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): () => void {
  const following = useRef(true);
  useEffect(() => {
    const box = scroller.current;
    const inner = content.current;
    if (!box || !inner) return;
    const end = () => box.scrollHeight - box.clientHeight;
    const follow = () => {
      if (following.current) box.scrollTop = end();
    };
    let last = box.scrollTop;
    const onScroll = () => {
      // Up is the person; down to the end is "follow again".
      if (box.scrollTop < last - 1) following.current = false;
      if (end() - box.scrollTop < 24) following.current = true;
      last = box.scrollTop;
    };
    box.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    observer.observe(box);
    follow();
    return () => {
      box.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [scroller, content]);
  return () => {
    following.current = true;
  };
}
