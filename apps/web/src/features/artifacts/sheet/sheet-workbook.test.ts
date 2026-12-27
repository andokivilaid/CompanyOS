import { getSheetsWasmModule } from '@extend-ai/react-xlsx/internal';
import { setWasmSource } from '@extend-ai/react-xlsx/vanilla';
import { beforeAll, describe, expect, test } from 'bun:test';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import {
  appendDelimitedSheet,
  blankXlsx,
  cleanSheetName,
  columnName,
  delimitedToXlsx,
  duplicateSheet,
  isEmptyWorkbook,
  nextSheetName,
  parseCellName,
  parseRange,
  rangeTotals,
  renameSheet,
  xlsxToDelimited,
} from './sheet-workbook';

// The engine's own types are wider than the module's subset: tests read cells the module never reads.
let engine: any;

beforeAll(async () => {
  const pkg = createRequire(import.meta.url).resolve('@extend-ai/react-xlsx/package.json');
  setWasmSource(new Uint8Array(readFileSync(join(dirname(pkg), 'dist/duke_sheets_wasm_bg.wasm'))));
  engine = await getSheetsWasmModule();
});

const open = (bytes: Uint8Array) => {
  const wb = engine.Workbook.fromBytes(bytes);
  try {
    wb.calculate();
  } catch {}
  return wb;
};

describe('cell names', () => {
  test('columns past Z use two letters', () => {
    expect([0, 25, 26, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
  });
  test('a typed address parses; anything else does not', () => {
    expect(parseCellName('b12')).toEqual({ row: 11, col: 1 });
    expect(parseCellName('$AA$3')).toEqual({ row: 2, col: 26 });
    expect(parseCellName('Sheet1!A1')).toBeNull();
    expect(parseCellName('A0')).toBeNull();
  });
});

describe('CSV', () => {
  test('numbers load as numbers and leading zeros stay text', () => {
    const wb = open(
      delimitedToXlsx(engine, 'name,qty,code\r\nPens,12,0012\r\n"Ink, blue",3.5,7\r\n'),
    );
    const s = wb.getSheet(0);
    expect(s.getCell('B2').is_number).toBe(true);
    expect(s.getCell('C2').is_text).toBe(true);
    expect(s.getFormattedValue('A3')).toBe('Ink, blue');
  });
  test('a TSV keeps its columns', () => {
    const wb = open(delimitedToXlsx(engine, 'a\tb\n1\t2\n', '\t'));
    expect(wb.getSheet(0).getFormattedValue('B2')).toBe('2');
  });
  test('saving as CSV writes what each cell shows, a formula as its result', () => {
    const wb = open(delimitedToXlsx(engine, 'a,b\n1,2\n'));
    wb.getSheet(0).setFormula('C2', 'A2+B2');
    const csv = xlsxToDelimited(engine, wb.saveXlsxBytes());
    expect(csv).toBe('a,b,\n1,2,3\n');
  });
  test('a CSV comes back the same after a round trip', () => {
    const text = 'name,note\nPens,"says ""hi"", twice"\n';
    expect(xlsxToDelimited(engine, delimitedToXlsx(engine, text))).toBe(text);
  });
});

describe('workbooks', () => {
  test('a blank workbook has one empty sheet', () => {
    const bytes = blankXlsx(engine);
    expect(open(bytes).sheetNames).toEqual(['Sheet1']);
    expect(isEmptyWorkbook(engine, bytes)).toBe(true);
    expect(isEmptyWorkbook(engine, delimitedToXlsx(engine, 'x\n'))).toBe(false);
  });
  test('a CSV becomes a new last sheet with a free name', () => {
    const first = appendDelimitedSheet(engine, blankXlsx(engine), 'a\n1\n', 'Sheet1');
    expect(first.name).toBe('Sheet1 (2)');
    const wb = open(first.bytes);
    expect(wb.sheetNames).toEqual(['Sheet1', 'Sheet1 (2)']);
    expect(wb.getSheet(1).getFormattedValue('A2')).toBe('1');
  });
  test('sheet names drop characters Excel refuses and stay unique', () => {
    expect(cleanSheetName('Q1/Q2: plan', [])).toBe('Q1 Q2  plan');
    expect(cleanSheetName('Data', ['data'])).toBe('Data (2)');
    expect(cleanSheetName('x'.repeat(40), [])).toHaveLength(31);
  });
});

describe('rename and duplicate', () => {
  const twoSheets = () => {
    const wb = engine.Workbook.fromBytes(blankXlsx(engine));
    wb.getSheet(0).setCell('B1', 12);
    wb.addSheet('Data');
    wb.getSheet(1).setFormula('A1', 'Sheet1!B1+1');
    return wb.saveXlsxBytes() as Uint8Array;
  };

  test('a renamed sheet keeps the formulas that point at it working', async () => {
    const { bytes, name } = await renameSheet(twoSheets(), 0, 'Budget 2027');
    expect(name).toBe('Budget 2027');
    const wb = open(bytes);
    expect(wb.sheetNames).toEqual(['Budget 2027', 'Data']);
    expect(wb.getSheet(1).getFormulaAt(0, 0)).toBe("='Budget 2027'!B1+1");
    expect(wb.getSheet(1).getFormattedValue('A1')).toBe('13');
  });

  test('a duplicate sits after the original with its cells', async () => {
    const { bytes, name } = await duplicateSheet(twoSheets(), 0);
    expect(name).toBe('Sheet1 (2)');
    const wb = open(bytes);
    expect(wb.sheetNames).toEqual(['Sheet1', 'Sheet1 (2)', 'Data']);
    expect(wb.getSheet(1).getFormattedValue('B1')).toBe('12');
    const zip = await JSZip.loadAsync(bytes);
    expect(Object.keys(zip.files).filter((p) => p.startsWith('xl/worksheets/sheet'))).toHaveLength(
      3,
    );
  });

  test('a second duplicate takes the next free number', async () => {
    const once = await duplicateSheet(twoSheets(), 0);
    const twice = await duplicateSheet(once.bytes, 0);
    expect(twice.name).toBe('Sheet1 (3)');
    expect(open(twice.bytes).sheetNames).toEqual(['Sheet1', 'Sheet1 (3)', 'Sheet1 (2)', 'Data']);
  });
});

describe('sheet names', () => {
  test('a CSV sheet can take its file name', () => {
    expect(open(delimitedToXlsx(engine, 'a,b\n1,2\n', ',', 'regional-sales')).sheetNames).toEqual([
      'regional-sales',
    ]);
    expect(open(delimitedToXlsx(engine, 'a,b\n1,2\n')).sheetNames).toEqual(['Sheet1']);
  });

  test('a new sheet takes the first free SheetN', () => {
    expect(nextSheetName(['Sheet1'])).toBe('Sheet2');
    expect(nextSheetName(['Budget', 'sheet3'])).toBe('Sheet4');
    expect(nextSheetName([])).toBe('Sheet1');
  });
});

describe('ranges', () => {
  test('the name box reads a cell, a range and a sheet-qualified range', () => {
    expect(parseRange('b3')).toEqual({
      sheet: null,
      range: { start: { row: 2, col: 1 }, end: { row: 2, col: 1 } },
    });
    expect(parseRange('C5:A1')).toEqual({
      sheet: null,
      range: { start: { row: 0, col: 0 }, end: { row: 4, col: 2 } },
    });
    expect(parseRange("'Q1 plan'!B2:B4")?.sheet).toBe('Q1 plan');
    expect(parseRange('Data!A1')?.sheet).toBe('Data');
    expect(parseRange('A1:B2:C3')).toBeNull();
    expect(parseRange('hello')).toBeNull();
  });

  test('totals count filled cells and sum only numbers', () => {
    const grid: (number | string | null)[][] = [
      [1, 'x', null],
      [2.5, '', 4],
    ];
    const read = (r: number, c: number) => grid[r]?.[c] ?? null;
    const all = parseRange('A1:C2')!.range;
    expect(rangeTotals(read, all)).toEqual({ sum: 7.5, count: 4, numbers: 3 });
    expect(rangeTotals(read, parseRange('A1')!.range)).toBeNull();
    expect(rangeTotals(read, all, 5)).toBeNull();
  });
});
