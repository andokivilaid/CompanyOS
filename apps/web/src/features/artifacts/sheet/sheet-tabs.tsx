'use client';

/**
 * The sheet's last row and its start actions: the "+" menu (blank sheet and
 * the imports), the sheet tabs with rename, duplicate and delete, the totals
 * of the selection, and Convert for a CSV.
 */

import type { XlsxViewerController, XlsxWorkbookTab } from '@extend-ai/react-xlsx';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { errorToast } from '@kortix/ui/toast';
import {
  CaretDownIcon,
  FileCsvIcon,
  FileXlsIcon,
  LinkIcon,
  ListIcon,
  PencilSimpleIcon,
  PlusIcon,
  SparkleIcon,
  TableIcon,
  TrashIcon,
  type Icon,
} from '@phosphor-icons/react';
import { useMemo, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { clampToUsed, isComposing, type ReplaceFile, type SheetFormat } from './sheet-chrome';
import {
  appendDelimitedSheet,
  delimitedToXlsx,
  duplicateSheet,
  nextSheetName,
  rangeTotals,
  renameSheet,
  workbookIsEmpty,
  type ReadableWorkbook,
  type SheetEngine,
} from './sheet-workbook';
import { Copy } from '@kortix/ui/icons';

type Controller = XlsxViewerController;

/** The artifacts API takes up to 16 MB a file. */
const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

// ── Imports ─────────────────────────────────────────────────────────────────

/** Pick one local file; null when the picker closes without one. */
function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

const baseName = (name: string) => name.replace(/\.[^.]+$/, '').trim() || 'Sheet';
const delimiterFor = (name: string, text: string): ',' | '\t' | undefined =>
  /\.tsv$/i.test(name) || (!text.includes(',') && text.includes('\t')) ? '\t' : undefined;

/**
 * Import CSV and Import Excel, shared by the blank sheet's start actions and
 * the tabs bar's "+". A CSV becomes a new sheet (in a blank workbook, its
 * first sheet; in a CSV artifact, its values); an Excel file replaces the
 * workbook, after a confirm when the workbook has data.
 */
function useSheetImports({
  controller,
  engine,
  format,
  onReplace,
}: {
  controller: Controller;
  engine: SheetEngine | null;
  format: SheetFormat;
  onReplace: ReplaceFile;
}) {
  const t = useTranslations('artifacts.sheet');
  const [pending, setPending] = useState<{ name: string; bytes: Uint8Array } | null>(null);
  const empty = useSheetEmpty(controller);
  const tooLarge = (file: File) => {
    if (file.size <= MAX_IMPORT_BYTES) return false;
    errorToast(t('importTooLarge', { name: file.name }));
    return true;
  };
  const importCsv = async () => {
    const file = await pickFile('.csv,.tsv,.txt,text/csv,text/tab-separated-values');
    if (!file || !engine || tooLarge(file)) return;
    try {
      const text = await file.text();
      const delimiter = delimiterFor(file.name, text);
      if (format !== 'xlsx') return await onReplace(delimitedToXlsx(engine, text, delimiter));
      if (empty) {
        const bytes = (
          await renameSheet(delimitedToXlsx(engine, text, delimiter), 0, baseName(file.name))
        ).bytes;
        return await onReplace(bytes, { tab: 0 });
      }
      const current = await controller.getXlsxBytes();
      if (!current) return;
      await onReplace(
        appendDelimitedSheet(engine, current, text, baseName(file.name), delimiter).bytes,
        { tab: 'last' },
      );
    } catch {
      errorToast(t('importFailed', { name: file.name }));
    }
  };
  const importExcel = async () => {
    const file = await pickFile(
      '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    if (!file || !engine || tooLarge(file)) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      engine.Workbook.fromBytes(bytes).free();
    } catch {
      errorToast(t('importFailed', { name: file.name }));
      return;
    }
    if (empty) await onReplace(bytes, { tab: 0 });
    else setPending({ name: file.name, bytes });
  };
  const confirm = (
    <ConfirmDialog
      open={!!pending}
      onOpenChange={(open) => !open && setPending(null)}
      title={t('replaceTitle', { name: pending?.name ?? '' })}
      description={t('replaceHint')}
      confirmLabel={t('replace')}
      onConfirm={() => {
        const next = pending;
        setPending(null);
        if (next) void onReplace(next.bytes, { tab: 0 });
      }}
    />
  );
  return { importCsv, importExcel, confirm, empty };
}

/** No value in any sheet: the start actions show. */
export function useSheetEmpty(controller: Controller): boolean {
  const { workbook, revision } = controller;
  return useMemo(() => {
    void revision;
    if (!workbook) return false;
    try {
      return workbookIsEmpty(workbook as unknown as ReadableWorkbook);
    } catch {
      return false;
    }
  }, [workbook, revision]);
}

/**
 * Over the toolbar of a blank sheet: ways to start. Ask Kortix opens the
 * prompt; the imports fill the sheet; Google Sheets loads a sheet by its link
 * (a private one through the project's Google connection, else Kortix).
 */
export function SheetBlankActions({
  controller,
  engine,
  format,
  onReplace,
  onAskOpen,
  onGoogle,
}: {
  controller: Controller;
  engine: SheetEngine | null;
  format: SheetFormat;
  onReplace: ReplaceFile;
  /** Null while the chat is open beside the sheet: requests go there. */
  onAskOpen: (() => void) | null;
  onGoogle: () => void;
}) {
  const t = useTranslations('artifacts.sheet');
  const { importCsv, importExcel, confirm, empty } = useSheetImports({
    controller,
    engine,
    format,
    onReplace,
  });
  if (!empty) return confirm;
  const chips: { icon: Icon; label: string; run: () => void }[] = [
    ...(onAskOpen ? [{ icon: SparkleIcon, label: t('askKortix'), run: onAskOpen }] : []),
    { icon: FileCsvIcon, label: t('importCsv'), run: () => void importCsv() },
    ...(format === 'xlsx'
      ? [
          { icon: FileXlsIcon, label: t('importExcel'), run: () => void importExcel() },
          { icon: LinkIcon, label: t('importGoogle'), run: onGoogle },
        ]
      : []),
  ];
  return (
    <>
      <div className="pointer-events-auto flex max-w-full flex-wrap justify-center gap-1.5">
        {chips.map(({ icon: Glyph, label, run }) => (
          <Button key={label} variant="outline" onClick={run} className="bg-popover">
            <Glyph aria-hidden />
            {label}
          </Button>
        ))}
      </div>
      {confirm}
    </>
  );
}

// ── Tabs bar ────────────────────────────────────────────────────────────────

/**
 * The last row: "+" (a blank sheet or an import), the list of every sheet,
 * the tabs, the selection's totals and, for a CSV, Convert to .xlsx.
 * Double-click a tab to rename it; the active tab's caret renames,
 * duplicates or deletes it.
 */
export function SheetTabsBar({
  controller,
  editable,
  format,
  ready,
  engine,
  onReplace,
  onGoogle,
  onConvert,
}: {
  controller: Controller;
  editable: boolean;
  format: SheetFormat;
  ready: boolean;
  engine: SheetEngine | null;
  onReplace: ReplaceFile;
  onGoogle: () => void;
  /** A CSV only: make an .xlsx copy of it and open that. */
  onConvert: () => void;
}) {
  const t = useTranslations('artifacts.sheet');
  const { importCsv, importExcel, confirm } = useSheetImports({
    controller,
    engine,
    format,
    onReplace,
  });
  const tabs = controller.tabs.filter(
    (tab) => tab.visibility !== 'hidden' && tab.visibility !== 'veryHidden',
  );
  const workbookEdits = editable && ready && format === 'xlsx';
  const [renaming, setRenaming] = useState<number | null>(null);
  const [removing, setRemoving] = useState<XlsxWorkbookTab | null>(null);

  const rename = async (tab: XlsxWorkbookTab, name: string) => {
    setRenaming(null);
    const wanted = name.trim();
    if (!wanted || wanted === tab.name) return;
    const bytes = await controller.getXlsxBytes();
    if (!bytes) return;
    try {
      await onReplace((await renameSheet(bytes, tab.index, wanted)).bytes, { tab: tab.index });
    } catch {
      errorToast(t('renameFailed'));
    }
  };
  const duplicate = async (tab: XlsxWorkbookTab) => {
    const bytes = await controller.getXlsxBytes();
    if (!bytes) return;
    try {
      await onReplace((await duplicateSheet(bytes, tab.index)).bytes, { tab: tab.index + 1 });
    } catch {
      errorToast(t('duplicateFailed'));
    }
  };

  return (
    <div className="@container flex h-10 shrink-0 items-center gap-1 border-t px-2">
      {workbookEdits ? (
        <DropdownMenu modal={false}>
          <Hint label={t('addSheet')} side="top">
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" aria-label={t('addSheet')}>
                <PlusIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent side="top" align="start">
            <DropdownMenuItem
              onSelect={() =>
                controller.addSheet(nextSheetName(controller.tabs.map((tab) => tab.name)))
              }
            >
              <TableIcon aria-hidden /> {t('blankSheet')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void importCsv()}>
              <FileCsvIcon aria-hidden /> {t('importCsv')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void importExcel()}>
              <FileXlsIcon aria-hidden /> {t('importExcel')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onGoogle}>
              <LinkIcon aria-hidden /> {t('importGoogle')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {tabs.length > 1 ? (
        <DropdownMenu modal={false}>
          <Hint label={t('allSheets')} side="top">
            <DropdownMenuTrigger asChild>
              <Button size="icon" variant="ghost" aria-label={t('allSheets')}>
                <ListIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent side="top" align="start" className="max-h-80 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={String(controller.activeTabIndex)}
              onValueChange={(value) => controller.setActiveTabIndex(Number(value))}
            >
              {tabs.map((tab) => (
                <DropdownMenuRadioItem key={tab.id} value={String(tab.index)}>
                  <span className="truncate">{tab.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <div
        role="tablist"
        aria-label={t('sheets')}
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const active = tab.index === controller.activeTabIndex;
          return (
            <div
              key={tab.id}
              className={cn(
                'duration-fast flex shrink-0 items-center rounded-lg transition-colors',
                active
                  ? 'bg-accent text-foreground'
                  : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
              )}
            >
              {renaming === tab.index ? (
                <input
                  autoFocus
                  defaultValue={tab.name}
                  aria-label={t('renameSheet')}
                  maxLength={31}
                  className="text-foreground w-32 bg-transparent px-2 py-1 text-xs outline-none"
                  onFocus={(e) => e.currentTarget.select()}
                  onBlur={(e) => void rename(tab, e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (isComposing(e)) return;
                    if (e.key === 'Enter') void rename(tab, e.currentTarget.value);
                    if (e.key === 'Escape') setRenaming(null);
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="max-w-40 truncate px-2 py-1 text-xs"
                  onClick={() => controller.setActiveTabIndex(tab.index)}
                  onDoubleClick={() =>
                    workbookEdits && tab.kind === 'sheet' && setRenaming(tab.index)
                  }
                >
                  {tab.name}
                </button>
              )}
              {active && workbookEdits && tab.kind === 'sheet' && renaming !== tab.index ? (
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={t('sheetActions', { name: tab.name })}
                      className="-ms-1"
                    >
                      <CaretDownIcon aria-hidden />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="start">
                    <DropdownMenuItem onSelect={() => setRenaming(tab.index)}>
                      <PencilSimpleIcon aria-hidden /> {t('renameSheet')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void duplicate(tab)}>
                      <Copy aria-hidden /> {t('duplicateSheet')}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={tabs.length < 2}
                      onSelect={() => setRemoving(tab)}
                    >
                      <TrashIcon aria-hidden /> {t('deleteSheet')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          );
        })}
      </div>
      <SelectionTotals controller={controller} />
      {format !== 'xlsx' && editable && ready ? (
        <Hint label={t('convertHint')} side="top">
          <Button variant="secondary" onClick={onConvert} className="shrink-0">
            <FileXlsIcon aria-hidden />
            {t('convert')}
          </Button>
        </Hint>
      ) : null}
      {confirm}
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={t('deleteSheetTitle', { name: removing?.name ?? '' })}
        description={t('deleteSheetHint')}
        confirmLabel={t('deleteSheet')}
        confirmVariant="destructive"
        onConfirm={() => {
          const tab = removing;
          setRemoving(null);
          if (!tab) return;
          controller.setActiveTabIndex(tab.index);
          controller.removeActiveSheet();
        }}
      />
    </div>
  );
}

/** Sum, average and count of the selection, as spreadsheets show them in the status bar. */
function SelectionTotals({ controller }: { controller: Controller }) {
  const t = useTranslations('artifacts.sheet');
  const { selection, getActiveWorksheet, revision } = controller;
  const totals = useMemo(() => {
    void revision;
    if (!selection) return null;
    const sheet = getActiveWorksheet();
    if (!sheet) return null;
    const range = clampToUsed(controller, selection);
    return rangeTotals((row, col) => {
      const value = sheet.getCalculatedValueAt(row, col);
      try {
        if (value.is_empty) return null;
        if (value.is_number) return value.asNumber() ?? null;
        return value.toString();
      } finally {
        value.free();
      }
    }, range);
    // `controller` changes every render; the selection, sheet and revision are what the totals read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection, getActiveWorksheet, revision]);
  if (!totals || totals.count < 2) return null;
  const n = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  return (
    <span className="text-muted-foreground hidden shrink-0 px-2 text-xs tabular-nums @xl:inline">
      {totals.numbers
        ? t('totals', {
            sum: n(totals.sum),
            average: n(totals.sum / totals.numbers),
            count: totals.count,
          })
        : t('count', { count: totals.count })}
    </span>
  );
}
