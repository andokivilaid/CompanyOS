'use client';

import { ArrowElbowDownLeftIcon } from '@phosphor-icons/react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { CopyButton } from '../copy-button';
import { languageLabel } from '../unified-markdown-utils';
import { cn } from '../../lib/utils';
import { useIsDark } from '../../hooks/use-is-dark';
import React, { startTransition, useEffect, useMemo, useRef, useState } from 'react';

import { CODE_SETTLE_MS, useSettledValue } from '../../lib/settle';
import {
  getCachedHighlight,
  highlightAsync,
  highlightSync,
  isLangReady,
  SHIKI_RESET,
  SHIKI_THEME_DARK,
  SHIKI_THEME_LIGHT,
  type CodeThemeName,
} from './shiki-highlighter';

/** Blocks larger than this render plain first and highlight asynchronously in idle time. */
const SYNC_HIGHLIGHT_MAX_CHARS = 2048;

interface HighlightResult {
  code: string;
  language: string;
  theme: CodeThemeName;
  html: string;
  unbounded: boolean;
}

export function HighlightedCode({
  code,
  language,
  children = code,
  unbounded,
  isStreaming = false,
}: {
  code: string;
  language: string;
  /** Plain-text fallback before the grammar is ready. Defaults to `code`. */
  children?: React.ReactNode;
  /**
   * Highlight past Shiki's length limit. Without it, code over the limit
   * renders whole as plain text — the limit guards perf against Streamdown
   * remounting this component per streamed token. A surface whose purpose IS
   * showing the complete content (e.g. a request/response log) sets it to
   * keep colour at any length.
   */
  unbounded?: boolean;
  /**
   * The message this block belongs to is still streaming. The block renders
   * plain while its text changes and highlights once it holds still for
   * `CODE_SETTLE_MS` (see there).
   */
  isStreaming?: boolean;
}) {
  const isDark = useIsDark();
  // Which half of the one palette to draw. There is no third option.
  const theme: CodeThemeName = isDark ? SHIKI_THEME_DARK : SHIKI_THEME_LIGHT;
  const opts = useMemo(() => ({ unbounded }), [unbounded]);
  const target = useSettledValue(code, isStreaming, CODE_SETTLE_MS);
  const [result, setResult] = useState<HighlightResult | null>(null);

  // Small blocks and cache hits highlight synchronously during render so a
  // remount never flashes plain -> colour. Uncached large blocks (> 2KB)
  // paint plain on frame 1 and highlight asynchronously so opening a
  // code-heavy session never blocks the main thread.
  const syncHtml =
    target === null
      ? null
      : target.length <= SYNC_HIGHLIGHT_MAX_CHARS
        ? highlightSync(target, language, theme, opts)
        : getCachedHighlight(target, language, theme, opts);

  useEffect(() => {
    if (target === null || syncHtml !== null) return;
    let alive = true;
    let cancelScheduled: (() => void) | undefined;

    const run = () => {
      if (!alive) return;
      highlightAsync(target, language, theme, opts).then((html) => {
        if (!alive || !html) return;
        startTransition(() => {
          setResult({ code: target, language, theme, html, unbounded: !!opts.unbounded });
        });
      });
    };

    // When the grammar is already loaded for a large block, defer the CPU
    // tokenization past paint via requestIdleCallback / setTimeout(0). When
    // the grammar still needs async chunk loading, start immediately.
    if (target.length > SYNC_HIGHLIGHT_MAX_CHARS && isLangReady(language) && typeof window !== 'undefined') {
      if ('requestIdleCallback' in window) {
        const id = window.requestIdleCallback(run, { timeout: 150 });
        cancelScheduled = () => window.cancelIdleCallback(id);
      } else {
        const id = setTimeout(run, 0);
        cancelScheduled = () => clearTimeout(id);
      }
    } else {
      run();
    }

    return () => {
      alive = false;
      cancelScheduled?.();
    };
  }, [target, language, theme, opts, syncHtml]);

  const html =
    target === null
      ? null
      : (syncHtml ??
        (result &&
        result.code === target &&
        result.language === language &&
        result.theme === theme &&
        result.unbounded === !!unbounded
          ? result.html
          : null));

  if (html) {
    return <code className={SHIKI_RESET} dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return <code className="font-mono text-sm leading-[1.65] whitespace-pre">{children}</code>;
}

/** The lines a long block shows before "Show all". */
const FOLD_LINES = 30;

// Flat code card: rounded-xl surface, dashed header (language + copy), highlighted body.
export function CodeBlock({
  code,
  language,
  children,
  isStreaming,
  foldable = false,
  className,
}: {
  code: string;
  language: string;
  children: React.ReactNode;
  isStreaming?: boolean;
  /** A reply's block: a long one folds to its first lines, and its lines can wrap. */
  foldable?: boolean;
  className?: string;
}) {
  const t = useTranslations('sessionUi.codeBlock');
  const [wrap, setWrap] = useState(false);
  const [open, setOpen] = useState(false);
  const lines = useMemo(() => (foldable ? code.split('\n').length : 0), [foldable, code]);
  // While it streams the block follows its newest line instead.
  const long = foldable && !isStreaming && lines > FOLD_LINES;
  const scrollRef = useRef<HTMLPreElement>(null);
  const pinRaf = useRef<number | null>(null);

  // Follow the tail while the block is still streaming. Without this the
  // `max-h-[520px]` clamp holds the reader at the top of a block that keeps
  // growing underneath it — the newest lines, the only ones worth watching,
  // stay off-screen until the turn ends.
  //
  // `el.scrollHeight` is a layout read. Doing it once per streamed token in a
  // layout effect forces a synchronous layout flush per delta; scheduling it
  // in `requestAnimationFrame` moves the read to the point the browser is
  // already computing layout for that frame's paint. Cancelling a pending rAF
  // before scheduling a new one collapses several deltas that land in the same
  // frame into the single measurement that frame actually paints.
  useEffect(() => {
    if (!isStreaming) return;
    if (pinRaf.current !== null) cancelAnimationFrame(pinRaf.current);
    pinRaf.current = requestAnimationFrame(() => {
      pinRaf.current = null;
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => {
      if (pinRaf.current !== null) {
        cancelAnimationFrame(pinRaf.current);
        pinRaf.current = null;
      }
    };
  }, [isStreaming, code]);

  return (
    <figure
      className={cn(
        'group not-prose bg-card dark:bg-muted relative my-5 overflow-hidden rounded-lg border',
        className,
      )}
    >
      <figcaption className="flex min-h-[29.5px] items-center justify-between gap-2 px-2 py-0.5 text-[12px]">
        <span
          data-testid="code-block-language"
          className="text-muted-foreground font-mono font-medium tracking-wide lowercase select-none"
        >
          {languageLabel(language)}
        </span>
        <span className="flex items-center gap-0.5">
          {foldable && code ? (
            <Hint label={t(wrap ? 'unwrap' : 'wrap')} side="top">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t('wrap')}
                aria-pressed={wrap}
                onClick={() => setWrap(!wrap)}
                className={cn('text-muted-foreground hover:text-foreground', wrap && 'bg-active text-foreground')}
              >
                <ArrowElbowDownLeftIcon />
              </Button>
            </Hint>
          ) : null}
          {code && <CopyButton code={code} />}
        </span>
      </figcaption>
      <pre
        ref={scrollRef}
        className={cn(
          'bg-popover px-4 py-2.5 tracking-tight',
          // Folded: 30 lines at 1.65 of the 13px text, no scroller inside the page's own. Open: the whole block.
          long ? cn('overflow-x-auto', !open && 'max-h-[calc(30*1.65*1em+--spacing(2.5))] overflow-y-hidden') : 'max-h-[520px] overflow-auto',
          wrap && '[&_code]:!whitespace-pre-wrap [&_code]:[overflow-wrap:anywhere]',
          'text-foreground rounded-t-md font-mono text-xs leading-[1.65]',
          '[&_code]:border-none [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-xs',
          '[&_.shiki]:!bg-transparent [&_span]:border-none [&_span]:!bg-transparent [&_span]:outline-none',
        )}
      >
        {children}
      </pre>
      {long ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="bg-popover text-muted-foreground hover:text-foreground focus-visible:ring-ring duration-fast flex h-8 w-full items-center justify-center border-t text-xs tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          {open ? t('showLess') : t('showAll', { count: lines })}
        </button>
      ) : null}
    </figure>
  );
}

// Standalone highlighted code block — bypasses the markdown parser. Used by tool
// views that render raw file content where markdown parsing would interfere.
export function CodeHighlight({
  code,
  language,
  className,
}: {
  code: string;
  language: string;
  className?: string;
}) {
  return (
    <CodeBlock code={code} language={language} className={cn('my-0', className)}>
      <HighlightedCode code={code} language={language} />
    </CodeBlock>
  );
}
