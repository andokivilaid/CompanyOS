import { afterEach, expect, test } from 'bun:test';
import { useXlsxViewerController, type XlsxCellRange, type XlsxSheetData, type XlsxViewerController } from '@extend-ai/react-xlsx';
import { Window } from 'happy-dom';
import { NextIntlClientProvider } from 'next-intl';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import enMessages from '../../../../translations/en.json';

const win = new Window({ url: 'http://localhost', width: 1440, height: 900 });
Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator, IS_REACT_ACT_ENVIRONMENT: true });
for (const name of ['Element', 'HTMLElement', 'Node', 'ShadowRoot', 'DocumentFragment', 'MutationObserver', 'Event', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, name, { value: Reflect.get(win, name), configurable: true, writable: true });
}
const { TooltipProvider } = await import('@kortix/ui/tooltip');
const { SheetToolbar } = await import('./sheet-toolbar');

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

const range = (r1: number, c1: number, r2: number, c2: number): XlsxCellRange => ({
  start: { row: r1, col: c1 },
  end: { row: r2, col: c2 },
});

const LINE = { style: 'thin', color: { colorType: 'rgb', hex: '1F2328' } } as const;

/** A sheet whose used cells end at `maxUsedRow`, `maxUsedCol`. */
const sheet = (maxUsedRow: number, maxUsedCol: number): XlsxSheetData => ({
  name: 'Sheet1', workbookSheetIndex: 0, visibility: 'visible', showGridLines: true, freezePanes: null,
  minUsedRow: 0, minUsedCol: 0, maxUsedRow, maxUsedCol, rowCount: maxUsedRow + 1, colCount: maxUsedCol + 1,
  visibleRows: [], visibleCols: [], rowHeights: [], colWidths: [], defaultRowHeightPx: 20, defaultColWidthPx: 64,
  rowHeightOverridesPx: {}, colWidthOverridesPx: {}, rowStyleIds: {}, colStyleIds: {}, styleById: {},
  namedCellStyleByName: {}, tableStyleByName: {}, themePalette: { colorsByIndex: {} },
  mergedRanges: [], hasHorizontalMerges: false, hasVerticalMerges: false, maxHorizontalMergeEndCol: 0, maxVerticalMergeEndRow: 0,
  autoFilterRanges: [], cachedFormulaValues: {}, conditionalFormatRules: [], dataValidations: [], sparklines: [],
});

function named(selector: string, name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>(selector)].find((el) => (el.getAttribute('aria-label') ?? el.textContent) === name);
  if (!found) throw new Error(`no ${selector} named "${name}"`);
  return found;
}

/** Borders → Outside on `ranges`: one entry per controller call, each patch as `row,col:sides` in call order. */
async function outsideBorders(ranges: XlsxCellRange[], options: { used?: [row: number, col: number]; activeCell?: { row: number; col: number } } = {}) {
  const calls: string[][] = [];
  const overrides: Partial<XlsxViewerController> = {
    activeCell: options.activeCell ?? null,
    activeSheet: sheet(...(options.used ?? [999, 999])),
    selection: ranges[0] ?? null,
    selectionRanges: ranges,
    setCellStyles: (updates) => {
      calls.push(
        updates.map(({ cell, style }) => {
          expect(Object.keys(style)).toEqual(['border']);
          const sides = Object.entries(style.border ?? {});
          for (const [, line] of sides) expect(line).toEqual(LINE);
          return `${cell.row},${cell.col}:${sides.map(([side]) => side).join('+')}`;
        }),
      );
    },
    setRangeStyle: () => {
      throw new Error('an outside border styles cells, never the whole range');
    },
  };
  // Extend's own controller, with no workbook open, holding this selection and recording the border calls.
  function Toolbar() {
    const controller = { ...useXlsxViewerController({}), ...overrides };
    return <SheetToolbar controller={controller} format="xlsx" askOpen={false} onAskOpen={() => {}} chatOpen />;
  }
  const mounted = createRoot(document.body.appendChild(document.createElement('div')));
  root = mounted;
  await act(async () =>
    mounted.render(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={enMessages}>
        <TooltipProvider>
          <Toolbar />
        </TooltipProvider>
      </NextIntlClientProvider>,
    ),
  );
  const labels = enMessages.artifacts.sheet;
  await act(async () => named('button', labels.borders).click());
  await act(async () => named('[role="menuitem"]', labels.bordersOuter).click());
  return calls;
}

test('one cell takes all four sides in one patch', async () => {
  expect(await outsideBorders([range(2, 3, 2, 3)])).toEqual([['2,3:top+bottom+left+right']]);
});

test('with no selected range, the active cell takes them', async () => {
  expect(await outsideBorders([], { activeCell: { row: 4, col: 1 } })).toEqual([['4,1:top+bottom+left+right']]);
});

test('a single row', async () => {
  expect(await outsideBorders([range(1, 1, 1, 3)])).toEqual([
    ['1,1:top+bottom+left', '1,2:top+bottom', '1,3:top+bottom+right'],
  ]);
});

test('a single column', async () => {
  expect(await outsideBorders([range(1, 1, 3, 1)])).toEqual([
    ['1,1:top+left+right', '2,1:left+right', '3,1:bottom+left+right'],
  ]);
});

test('a tall rectangle is patched row by row, and its interior is left alone', async () => {
  expect(await outsideBorders([range(1, 1, 5, 3)])).toEqual([
    [
      '1,1:top+left', '1,2:top', '1,3:top+right',
      '2,1:left', '2,3:right',
      '3,1:left', '3,3:right',
      '4,1:left', '4,3:right',
      '5,1:bottom+left', '5,2:bottom', '5,3:bottom+right',
    ],
  ]);
});

test('a wide rectangle skips every interior column', async () => {
  expect(await outsideBorders([range(1, 1, 3, 5)])).toEqual([
    [
      '1,1:top+left', '1,2:top', '1,3:top', '1,4:top', '1,5:top+right',
      '2,1:left', '2,5:right',
      '3,1:bottom+left', '3,2:bottom', '3,3:bottom', '3,4:bottom', '3,5:bottom+right',
    ],
  ]);
});

test('two rows or two columns have no interior', async () => {
  expect(await outsideBorders([range(0, 0, 1, 1)])).toEqual([
    ['0,0:top+left', '0,1:top+right', '1,0:bottom+left', '1,1:bottom+right'],
  ]);
});

test('each selected range is one controller call, in selection order', async () => {
  expect(await outsideBorders([range(5, 5, 5, 5), range(0, 0, 0, 1)])).toEqual([
    ['5,5:top+bottom+left+right'],
    ['0,0:top+bottom+left', '0,1:top+bottom+right'],
  ]);
});

test('a whole-column selection stops at the used cells', async () => {
  expect(await outsideBorders([range(0, 1, 1_048_575, 1)], { used: [2, 4] })).toEqual([
    ['0,1:top+left+right', '1,1:left+right', '2,1:bottom+left+right'],
  ]);
});

test('a 100 × 100 selection patches its 396 edge cells', async () => {
  const [patches] = await outsideBorders([range(0, 0, 99, 99)]);
  expect(patches).toHaveLength(396);
  expect(new Set(patches).size).toBe(396);
});
