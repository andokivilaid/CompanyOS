'use client';

import type { XlsxViewerController } from '@extend-ai/react-xlsx';
import { Button } from '@kortix/ui/button';
import Hint from '@kortix/ui/hint';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  MagnifyingGlassIcon,
  TextAaIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { cellName } from './sheet-workbook';

/** Matches beyond this many are not listed: the count says "5000+". */
const MAX_MATCHES = 5_000;
/** The grid outlines this many matches at most. */
const MAX_HIGHLIGHTS = 500;

const isComposing = (e: ReactKeyboardEvent) =>
  e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Find (and replace, while editing) in the open sheet, as the doc's find bar
 * does: it searches what each cell shows, outlines the matches, and Enter /
 * Shift+Enter select the next / previous one. Replace rewrites a cell's
 * value; a formula cell is left alone (its text is a result, not a value).
 */
export function SheetFind({
  controller,
  editable,
  focusKey,
  onClose,
}: {
  controller: XlsxViewerController;
  editable: boolean;
  /** A new value moves the keyboard to the find field (⌘F again while the bar is open). */
  focusKey: number;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts.docPage');
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [current, setCurrent] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const { getActiveWorksheet, revision, activeTabIndex, highlightRanges, clearHighlightedRanges } =
    controller;

  const matches = useMemo(() => {
    void revision;
    void activeTabIndex;
    if (!query) return [];
    const sheet = getActiveWorksheet();
    const used = sheet?.usedRange() as [number, number, number, number] | null | undefined;
    if (!sheet || !used) return [];
    const needle = matchCase ? query : query.toLowerCase();
    const found: { row: number; col: number }[] = [];
    const [r0, c0, r1, c1] = used;
    for (let row = r0; row <= r1 && found.length < MAX_MATCHES; row++)
      for (let col = c0; col <= c1 && found.length < MAX_MATCHES; col++) {
        const text = sheet.getFormattedValueAt(row, col);
        if (text && (matchCase ? text : text.toLowerCase()).includes(needle))
          found.push({ row, col });
      }
    return found;
  }, [query, matchCase, getActiveWorksheet, revision, activeTabIndex]);

  const index = matches.length ? Math.min(current, matches.length - 1) : 0;

  useEffect(() => {
    if (matches.length)
      highlightRanges(matches.slice(0, MAX_HIGHLIGHTS).map((m) => cellName(m.row, m.col)));
    else clearHighlightedRanges();
  }, [matches, highlightRanges, clearHighlightedRanges]);
  useEffect(() => () => clearHighlightedRanges(), [clearHighlightedRanges]);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusKey]);

  const step = (by: 1 | -1) => {
    if (!matches.length) return;
    const next = (index + by + matches.length) % matches.length;
    setCurrent(next);
    controller.selectCell(matches[next]!);
  };
  const replaceAt = (cell: { row: number; col: number }) => {
    const sheet = getActiveWorksheet();
    if (!sheet || sheet.getFormulaAt(cell.row, cell.col)) return false;
    const text = sheet.getFormattedValueAt(cell.row, cell.col);
    const next = text.replace(
      new RegExp(escapeRegExp(query), matchCase ? 'g' : 'gi'),
      () => replacement,
    );
    if (next === text) return false;
    controller.setCellValue(cell, next);
    return true;
  };
  const replaceCurrent = () => {
    const cell = matches[index];
    if (!cell) return;
    replaceAt(cell);
    controller.selectCell(cell);
    // The last match gone disables the buttons: the keyboard stays in the bar, so Escape still closes it.
    replaceInput.current?.focus();
  };
  const replaceAll = () => {
    for (const cell of matches) replaceAt(cell);
    replaceInput.current?.focus();
  };

  const has = matches.length > 0;
  return (
    <div
      role="search"
      aria-label={t(editable ? 'findReplace' : 'find')}
      onKeyDown={(e) => {
        if (isComposing(e) || e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
      className="bg-popover motion-safe:animate-in motion-safe:fade-in-0 pointer-events-auto flex w-80 max-w-full flex-col overflow-hidden rounded-xl border shadow-xs"
    >
      <div className="flex items-center gap-0.5 p-1">
        <MagnifyingGlassIcon
          aria-hidden
          className="text-muted-foreground mx-1.5 size-3.5 shrink-0"
        />
        <input
          ref={input}
          autoFocus
          value={query}
          placeholder={t('findPlaceholder')}
          aria-label={t('find')}
          onChange={(e) => {
            setQuery(e.target.value);
            setCurrent(0);
          }}
          onKeyDown={(e) => {
            if (isComposing(e) || e.key !== 'Enter') return;
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          }}
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
        />
        <span
          aria-live="polite"
          className="text-muted-foreground shrink-0 px-1 text-xs tabular-nums"
        >
          {query
            ? has
              ? `${index + 1}/${matches.length}${matches.length >= MAX_MATCHES ? '+' : ''}`
              : t('noMatches')
            : null}
        </span>
        <Hint label={t('matchCase')} side="bottom">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('matchCase')}
            aria-pressed={matchCase}
            onClick={() => setMatchCase((on) => !on)}
            className="aria-pressed:bg-accent aria-pressed:text-foreground"
          >
            <TextAaIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('previousMatch')} side="bottom">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('previousMatch')}
            disabled={!has}
            onClick={() => step(-1)}
          >
            <ArrowUpIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('nextMatch')} side="bottom">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t('nextMatch')}
            disabled={!has}
            onClick={() => step(1)}
          >
            <ArrowDownIcon aria-hidden />
          </Button>
        </Hint>
        <Hint label={t('closeFind')} side="bottom">
          <Button size="icon" variant="ghost" aria-label={t('closeFind')} onClick={onClose}>
            <XIcon aria-hidden />
          </Button>
        </Hint>
      </div>
      {editable ? (
        <div className="flex items-center gap-0.5 border-t p-1">
          <span aria-hidden className="mx-1.5 size-3.5 shrink-0" />
          <input
            ref={replaceInput}
            value={replacement}
            placeholder={t('replacePlaceholder')}
            aria-label={t('replaceWith')}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (isComposing(e) || e.key !== 'Enter') return;
              e.preventDefault();
              replaceCurrent();
            }}
            className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-sm outline-none"
          />
          <Button variant="ghost" disabled={!has} onClick={replaceCurrent}>
            {t('replace')}
          </Button>
          <Button variant="ghost" disabled={!has} onClick={replaceAll}>
            {t('replaceAll')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
