'use client';

/**
 * The sheet editor's top row, around react-xlsx's grid: the name box, the
 * formula bar and the view menu. The format toolbar is in `sheet-toolbar`,
 * the tabs bar and the imports in `sheet-tabs`. Each control drives the
 * grid's controller, so every change lands in its undo history and bumps its
 * revision (the autosave's signal).
 */

import type { XlsxCellRange, XlsxViewerController } from '@extend-ai/react-xlsx';
import { Button } from '@kortix/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import { Input } from '@kortix/ui/input';
import { CaretDownIcon, FunctionIcon } from '@phosphor-icons/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { useModKey } from '../doc-chrome';
import { parseRange, type CellRange } from './sheet-workbook';

export type SheetFormat = 'xlsx' | 'csv' | 'tsv';
export type SheetTheme = 'system' | 'light' | 'dark';
type Controller = XlsxViewerController;
/** Replace the whole file: the grid loads it and it saves. `tab` opens that tab after. */
export type ReplaceFile = (bytes: Uint8Array, open?: { tab: number | 'last' }) => Promise<void>;

const ZOOMS = [50, 75, 100, 125, 150, 200] as const;

export const isComposing = (e: ReactKeyboardEvent) =>
  e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;

/** A sheet name as a formula writes it: bare when it is a plain word, quoted otherwise. */
const sheetRef = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;

/** The selection as the chat names it, e.g. `Budget!B2:D9`; null with nothing selected. */
export function selectionRef(controller: Controller): string | null {
  const address = controller.selectedRangeAddress ?? controller.activeCellAddress;
  const sheet = controller.activeTab?.name;
  return address && sheet ? `${sheetRef(sheet)}!${address}` : address;
}

/** A whole-column or whole-row selection stops at the used cells: a border or total never runs a million rows. */
export function clampToUsed(controller: Controller, range: XlsxCellRange): XlsxCellRange {
  const sheet = controller.activeSheet;
  if (!sheet) return range;
  const lastRow = Math.max(range.start.row, Math.min(range.end.row, sheet.maxUsedRow));
  const lastCol = Math.max(range.start.col, Math.min(range.end.col, sheet.maxUsedCol));
  return { start: range.start, end: { row: lastRow, col: lastCol } };
}

// ── Formula bar ─────────────────────────────────────────────────────────────

/**
 * Top of the sheet: the name box (the selection's address; type `B12`,
 * `A1:C5` or `Data!A1` and press Enter to go there), then the active cell's
 * value or formula. Enter saves the field and moves down, Tab moves right,
 * Escape puts it back.
 */
export function SheetFormulaBar({
  controller,
  editable,
  ready,
  children,
}: {
  controller: Controller;
  editable: boolean;
  ready: boolean;
  /** The view menu, at the right end. */
  children?: ReactNode;
}) {
  const t = useTranslations('artifacts.sheet');
  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
      <NameBox controller={controller} disabled={!ready} />
      <span aria-hidden className="bg-border h-4 w-px shrink-0" />
      <FunctionIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
      <FormulaField
        controller={controller}
        editable={editable && ready}
        placeholder={t('formulaPlaceholder')}
      />
      {children}
    </div>
  );
}

/** Hands the keyboard back to the grid, as a spreadsheet does after the name box or the formula bar. */
function focusGrid(from: HTMLElement): boolean {
  const grid = from.closest('[data-sheet-root]')?.querySelector<HTMLElement>('[role="grid"]');
  grid?.focus({ preventScroll: true });
  return !!grid && document.activeElement === grid;
}

function NameBox({ controller, disabled }: { controller: Controller; disabled: boolean }) {
  const t = useTranslations('artifacts.sheet');
  const address = controller.selectedRangeAddress ?? controller.activeCellAddress ?? '';
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const { activeTabIndex, activeCell, selectCell, selectRange } = controller;
  const select = useCallback(
    ({ start, end }: CellRange) => {
      if (start.row === end.row && start.col === end.col) selectCell(start);
      else selectRange({ start, end });
    },
    [selectCell, selectRange],
  );
  // A target on another sheet waits for that tab. The grid resets its selection when a tab opens,
  // so the target is applied until it holds, a few renders at most.
  const pending = useRef<{ tab: number; range: CellRange; tries: number } | null>(null);
  useEffect(() => {
    const target = pending.current;
    if (!target || activeTabIndex !== target.tab) return;
    const { start, end } = target.range;
    const at = (cell: { row: number; col: number }) =>
      activeCell?.row === cell.row && activeCell.col === cell.col;
    if (at(start) || at(end) || target.tries >= 5) {
      pending.current = null;
      if (field.current) focusGrid(field.current);
      return;
    }
    target.tries += 1;
    select(target.range);
  }, [activeTabIndex, activeCell, select]);
  /** Selects the typed cell or range; false when the text names none. */
  const go = (text: string): 'here' | 'tab' | false => {
    const target = parseRange(text);
    if (!target) return false;
    if (target.sheet) {
      const tab = controller.tabs.find((x) => x.name.toLowerCase() === target.sheet!.toLowerCase());
      if (!tab) return false;
      if (tab.index !== activeTabIndex) {
        pending.current = { tab: tab.index, range: target.range, tries: 0 };
        controller.setActiveTabIndex(tab.index);
        return 'tab';
      }
    }
    select(target.range);
    return 'here';
  };
  return (
    <Input
      ref={field}
      size="sm"
      aria-label={t('nameBox')}
      value={draft ?? address}
      disabled={disabled}
      spellCheck={false}
      className="w-24 shrink-0 font-mono tabular-nums"
      onFocus={(e) => {
        setDraft(address);
        e.currentTarget.select();
      }}
      onBlur={() => setDraft(null)}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (isComposing(e)) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          const moved = go(draft ?? '');
          if (moved) {
            setDraft(null);
            // A new tab draws a new grid: the effect above moves the keyboard to it.
            if (moved === 'tab' || !focusGrid(e.currentTarget)) e.currentTarget.blur();
          } else {
            e.currentTarget.select();
          }
        }
        if (e.key === 'Escape') {
          setDraft(null);
          if (!focusGrid(e.currentTarget)) e.currentTarget.blur();
        }
      }}
    />
  );
}

function FormulaField({
  controller,
  editable,
  placeholder,
}: {
  controller: Controller;
  editable: boolean;
  placeholder: string;
}) {
  const t = useTranslations('artifacts.sheet');
  // The draft belongs to one cell: selecting another cell shows that cell's own text.
  const cellKey = `${controller.activeTabIndex}:${controller.activeCellAddress ?? ''}`;
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null);
  const { activeCell, getActiveWorksheet, revision, selectedFormula } = controller;
  // What the cell holds, as its editor opens it: the formula, else the raw value (1200, not "1,200.00").
  const stored = useMemo(() => {
    void revision;
    if (selectedFormula) return selectedFormula;
    const sheet = getActiveWorksheet();
    if (!sheet || !activeCell) return '';
    const value = sheet.getCellAt(activeCell.row, activeCell.col);
    try {
      if (value.is_empty) return '';
      return value.is_number ? String(value.asNumber()) : value.toString();
    } finally {
      value.free();
    }
  }, [activeCell, getActiveWorksheet, revision, selectedFormula]);
  const text = draft && draft.key === cellKey ? draft.text : stored;
  // Set while a key leaves the field: its blur then neither writes the draft again nor undoes an Escape.
  const leaving = useRef(false);
  const leave = (field: HTMLInputElement) => {
    leaving.current = true;
    if (!focusGrid(field)) field.blur();
    leaving.current = false;
  };
  const commit = (move: 'down' | 'right' | null) => {
    if (!draft || draft.key !== cellKey) return;
    if (draft.text.startsWith('=')) controller.setSelectedFormula(draft.text);
    else controller.setSelectedCellValue(draft.text);
    setDraft(null);
    const cell = controller.activeCell;
    if (cell && move)
      controller.selectCell(
        move === 'down'
          ? { row: cell.row + 1, col: cell.col }
          : { row: cell.row, col: cell.col + 1 },
      );
  };
  return (
    <Input
      size="sm"
      variant="transparent"
      aria-label={t('formula')}
      value={text}
      readOnly={!editable}
      placeholder={editable ? placeholder : undefined}
      spellCheck={false}
      className="min-w-0 flex-1"
      onChange={(e) => setDraft({ key: cellKey, text: e.target.value })}
      onBlur={() => {
        if (!leaving.current) commit(null);
      }}
      onKeyDown={(e) => {
        if (isComposing(e)) return;
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          commit(e.key === 'Enter' ? 'down' : 'right');
          leave(e.currentTarget);
        }
        if (e.key === 'Escape') {
          setDraft(null);
          leave(e.currentTarget);
        }
      }}
    />
  );
}

// ── View menu ───────────────────────────────────────────────────────────────

/** The zoom button at the formula bar's right end: zoom, the sheet's theme, history, find and help. */
export function SheetViewMenu({
  controller,
  editable,
  theme,
  onTheme,
  onFind,
  onShortcuts,
}: {
  controller: Controller;
  editable: boolean;
  theme: SheetTheme;
  onTheme: (theme: SheetTheme) => void;
  onFind: () => void;
  onShortcuts: () => void;
}) {
  const t = useTranslations('artifacts.sheet');
  const mod = useModKey();
  const zoom = Math.round(controller.zoomScale);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="secondary"
          aria-label={t('zoomLabel')}
          className="shrink-0 tabular-nums"
        >
          {zoom}%
          <CaretDownIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          disabled={!controller.canZoomIn}
          onSelect={(e) => (e.preventDefault(), controller.zoomIn())}
        >
          {t('zoomIn')}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!controller.canZoomOut}
          onSelect={(e) => (e.preventDefault(), controller.zoomOut())}
        >
          {t('zoomOut')}
        </DropdownMenuItem>
        <DropdownMenuRadioGroup
          value={String(zoom)}
          onValueChange={(value) => controller.setZoomScale(Number(value))}
        >
          {ZOOMS.map((step) => (
            <DropdownMenuRadioItem key={step} value={String(step)} className="tabular-nums">
              {step}%
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t('theme')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={theme}
              onValueChange={(value) => onTheme(value as SheetTheme)}
            >
              <DropdownMenuRadioItem value="system">{t('themeSystem')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="light">{t('themeLight')}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="dark">{t('themeDark')}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {editable ? (
          <>
            <DropdownMenuItem disabled={!controller.canUndo} onSelect={() => controller.undo()}>
              {t('undo')}
              <DropdownMenuShortcut>{mod}Z</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!controller.canRedo} onSelect={() => controller.redo()}>
              {t('redo')}
              <DropdownMenuShortcut>⇧{mod}Z</DropdownMenuShortcut>
            </DropdownMenuItem>
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onFind}>
          {t(editable ? 'findReplace' : 'find')}
          <DropdownMenuShortcut>{mod}F</DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onShortcuts}>
          {t('shortcuts')}
          <DropdownMenuShortcut>{mod}/</DropdownMenuShortcut>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
