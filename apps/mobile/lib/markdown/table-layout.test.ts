import { beforeAll, describe, expect, mock, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {
  computeMobileTableLayout,
  fitColumnWidths,
  nodeText,
  TABLE_CELL_PADDING_X,
  TABLE_COLUMN_GAP,
  tableColumnCount,
  tableColumnWidths,
  tableSections,
  type TableAstNode,
} from './table-layout';

const SOURCE = [
  '| Name | Status | Count |',
  '|:-----|:------:|------:|',
  '| `inline_code_value` | [a link](https://example.com) | 1 |',
  '| short | ok | 22 |',
  `| ${'a very long cell that must wrap inside its column '.repeat(8)} | **bold** | 333 |`,
].join('\n');

// The library's own parser, as the app runs it, so the AST has the rendered shape.
// Process-global: relies on `bun test --isolate` so it cannot leak into other files.
mock.module('react-native', () => ({ StyleSheet: { flatten: (style: unknown) => style } }));
const appRequire = createRequire(import.meta.url);
const libraryRoot = realpathSync(join(appRequire.resolve('react-native-markdown-display/package.json'), '..'));
const MarkdownIt = createRequire(join(libraryRoot, 'package.json'))('markdown-it') as (o: { typographer: boolean }) => unknown;
type Parser = (source: string, renderer: (nodes: TableAstNode[]) => unknown, md: unknown) => TableAstNode[];
let parser: Parser;
beforeAll(async () => {
  parser = (await import(join(libraryRoot, 'src/lib/parser.js'))).default;
});

function parseTable(markdown: string): TableAstNode {
  const table = parser(markdown, (nodes) => nodes, MarkdownIt({ typographer: true })).find((n) => n.type === 'table');
  if (!table) throw new Error('no table in AST');
  return table;
}

describe('table column alignment', () => {
  let rows: TableAstNode[][];
  beforeAll(() => {
    rows = tableSections(parseTable(SOURCE)).flatMap((s) => s.rows);
  });

  test('markdown-it puts GFM alignment on every th and td as a style attribute', () => {
    expect(rows).toHaveLength(4);
    expect(rows[0][1].attributes?.style).toBe('text-align:center');
    expect(rows[2][2].attributes?.style).toBe('text-align:right');
  });

});

describe('table column widths', () => {
  let sections: ReturnType<typeof tableSections>;
  let widths: number[];
  beforeAll(() => {
    sections = tableSections(parseTable(SOURCE));
    widths = tableColumnWidths(sections, 3);
  });

  test('one width per column, shared by the header and every body row', () => {
    expect(widths).toHaveLength(3);
    for (const section of sections) for (const row of section.rows) expect(row).toHaveLength(widths.length);
  });

  test('a long cell is capped so it wraps, and the short columns stay narrow', () => {
    const longCellText = nodeText(sections[1].rows[2][0]);
    expect(longCellText.length).toBeGreaterThan(300);
    expect(widths[0]).toBe(240 + 2 * TABLE_CELL_PADDING_X);
    expect(widths[2]).toBeLessThan(widths[0]);
  });
});

describe('fitted column widths', () => {
  test('a narrow table stretches to the viewport in whole points, the last column taking the remainder', () => {
    const fitted = fitColumnWidths([50.4, 100.2, 50], 301.7);
    expect(fitted.every(Number.isInteger)).toBe(true);
    expect(fitted.reduce((a, b) => a + b, 0)).toBe(301);
    expect(fitted[1]).toBeGreaterThan(fitted[0]);
  });

  test('a wide table keeps its natural widths, rounded up to whole points', () => {
    expect(fitColumnWidths([200.2, 300], 320)).toEqual([201, 300]);
  });

  test('before the viewport is measured the natural widths are used', () => {
    expect(fitColumnWidths([44, 60], 0)).toEqual([44, 60]);
  });
});

describe('tableColumnCount', () => {
  test('a million rows count without a RangeError', () => {
    const rows = Array.from({ length: 1_000_000 }, () => [] as TableAstNode[]);
    rows[5] = [{ type: 'td' }, { type: 'td' }, { type: 'td' }] as TableAstNode[];
    expect(tableColumnCount([{ isHeader: false, rows }])).toBe(3);
  });
  test('no rows, no columns', () => {
    expect(tableColumnCount([])).toBe(0);
  });
});

describe('short columns', () => {
  const cell = (type: string, text: string): TableAstNode => ({ type, children: [{ type: 'text', content: text }] });
  const row = (type: string, texts: string[]) => texts.map((text) => cell(type, text));

  test('a one-word header and a value with its unit keep one line each', () => {
    const sections = [
      { isHeader: true, rows: [row('th', ['Metric', 'Before', 'After', 'Change'])] },
      {
        isHeader: false,
        rows: [row('td', ['p99 claim latency', '820 ms', '38 ms', '−95%']), row('td', ['Duplicate runs / day', '17', '0', '−100%'])],
      },
    ];
    const layout = computeMobileTableLayout(sections, 4, 380);
    expect(layout.scrollable).toBe(false);
    expect(layout.colWidths.reduce((a, b) => a + b, 0)).toBe(380 - 3 * TABLE_COLUMN_GAP);
    // Measured with Roobert SemiBold 15.5: `Change` 55.9, `820 ms` with tabular digits 55.
    expect(layout.colWidths[3]).toBeGreaterThan(56);
    expect(layout.colWidths[1]).toBeGreaterThan(55);
  });
});
