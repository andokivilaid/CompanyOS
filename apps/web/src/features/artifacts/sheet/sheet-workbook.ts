/**
 * The sheet editor's workbook file work, framework-free so it runs under Bun
 * in tests: the `.xlsx` file is the artifact's only source of truth, and every
 * change that the grid's controller cannot make in place (a CSV opened as a
 * workbook, a sheet renamed or duplicated, a CSV added as a sheet) is a new
 * file the grid loads again.
 *
 * The engine is react-xlsx's Duke Sheets WebAssembly module, the one the grid
 * runs on. Sheet names live in `xl/workbook.xml`, so rename and duplicate edit
 * the package directly; formulas that name the sheet follow the rename.
 */
import JSZip from 'jszip';
import Papa from 'papaparse';

/** The subset of the engine's worksheet this module reads and writes. */
interface EngineSheet {
  setCell(address: string, value: string | number | boolean): void;
  setFormula(address: string, formula: string): void;
  getFormattedValueAt(row: number, col: number): string;
  usedRange(): [number, number, number, number] | null | undefined;
}

/** What reading a live workbook needs: the grid's own workbook, or one opened from bytes. */
export interface ReadableWorkbook {
  readonly sheetNames: string[];
  getSheet(index: number): Pick<EngineSheet, 'getFormattedValueAt' | 'usedRange'>;
}

interface EngineWorkbook {
  readonly sheetNames: string[];
  addSheet(name: string): number;
  removeSheet(index: number): void;
  getSheet(index: number): EngineSheet;
  calculate(options?: unknown): unknown;
  saveXlsxBytes(): Uint8Array;
  free(): void;
}

export interface SheetEngine {
  Workbook: { new (): EngineWorkbook; fromBytes(data: Uint8Array): EngineWorkbook };
}

/** Column letters for a zero-based index: 0 → A, 26 → AA. */
export function columnName(index: number): string {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

export const cellName = (row: number, col: number) => `${columnName(col)}${row + 1}`;

/** "B12" → { row: 11, col: 1 }; null for anything else. */
export function parseCellName(text: string): { row: number; col: number } | null {
  const match = /^\s*\$?([A-Za-z]{1,3})\$?(\d{1,7})\s*$/.exec(text);
  if (!match) return null;
  const col =
    match[1]!
      .toUpperCase()
      .split('')
      .reduce((sum, ch) => sum * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  const row = Number(match[2]) - 1;
  return row >= 0 && col >= 0 ? { row, col } : null;
}

/** A plain number as people write it in a CSV: "12", "-3.5", "1e3". "0012" stays text. */
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

/** The rows of a CSV or TSV. A trailing empty line is not a row. */
export function parseDelimited(text: string, delimiter?: ',' | '\t'): string[][] {
  const parsed = Papa.parse<string[]>(text.replace(/^﻿/, ''), {
    delimiter: delimiter ?? '',
    skipEmptyLines: false,
  });
  const rows = parsed.data.filter((row) => Array.isArray(row));
  while (rows.length && rows[rows.length - 1]!.every((cell) => cell === '')) rows.pop();
  return rows;
}

/** Write rows into a sheet: numbers as numbers, everything else as the text it was. */
function fillSheet(sheet: EngineSheet, rows: string[][]) {
  rows.forEach((row, r) =>
    row.forEach((cell, c) => {
      if (cell === '') return;
      sheet.setCell(cellName(r, c), NUMBER.test(cell) ? Number(cell) : cell);
    }),
  );
}

const save = (workbook: EngineWorkbook) => {
  try {
    workbook.calculate();
  } catch {
    // A formula the engine cannot evaluate keeps its cached value; the file is still valid.
  }
  const bytes = workbook.saveXlsxBytes();
  workbook.free();
  return bytes;
};

/** An empty workbook with one sheet, "Sheet1". */
export function blankXlsx(engine: SheetEngine): Uint8Array {
  return save(new engine.Workbook());
}

/** A CSV or TSV as a one-sheet workbook; its sheet is "Sheet1" unless `name` says otherwise. */
export function delimitedToXlsx(
  engine: SheetEngine,
  text: string,
  delimiter?: ',' | '\t',
  name?: string,
): Uint8Array {
  const workbook = new engine.Workbook();
  const sheetName = name ? cleanSheetName(name, []) : null;
  if (sheetName && sheetName !== 'Sheet1') {
    workbook.addSheet(sheetName);
    workbook.removeSheet(0);
  }
  fillSheet(workbook.getSheet(0), parseDelimited(text, delimiter));
  return save(workbook);
}

/**
 * The first sheet's values as CSV (or TSV): what the person sees in each cell.
 * A CSV holds values only, so a formula is saved as its result.
 */
export function xlsxToDelimited(
  engine: SheetEngine,
  bytes: Uint8Array,
  delimiter: ',' | '\t' = ',',
): string {
  const workbook = engine.Workbook.fromBytes(bytes);
  try {
    try {
      workbook.calculate();
    } catch {
      // Keep the cached values.
    }
    const sheet = workbook.getSheet(0);
    const used = sheet.usedRange();
    if (!used) return '';
    const [, , lastRow, lastCol] = used;
    const rows: string[][] = [];
    for (let r = 0; r <= lastRow; r++) {
      const row: string[] = [];
      for (let c = 0; c <= lastCol; c++) row.push(sheet.getFormattedValueAt(r, c) ?? '');
      rows.push(row);
    }
    return `${Papa.unparse(rows, { delimiter, newline: '\n' })}\n`;
  } finally {
    workbook.free();
  }
}

/** The workbook has no value in any sheet. */
export function workbookIsEmpty(workbook: ReadableWorkbook): boolean {
  return workbook.sheetNames.every((_, i) => {
    const sheet = workbook.getSheet(i);
    const used = sheet.usedRange();
    if (!used) return true;
    const [r0, c0, r1, c1] = used;
    for (let r = r0; r <= r1; r++)
      for (let c = c0; c <= c1; c++) if (sheet.getFormattedValueAt(r, c)) return false;
    return true;
  });
}

export function isEmptyWorkbook(engine: SheetEngine, bytes: Uint8Array): boolean {
  const workbook = engine.Workbook.fromBytes(bytes);
  try {
    return workbookIsEmpty(workbook);
  } finally {
    workbook.free();
  }
}

export interface CellRange {
  start: { row: number; col: number };
  end: { row: number; col: number };
}

/**
 * What a person types in the name box: `B12`, `A1:C5`, optionally after a
 * sheet (`Data!A1`, `'Q1 plan'!B2`). Null for anything else.
 */
export function parseRange(text: string): { sheet: string | null; range: CellRange } | null {
  const trimmed = text.trim();
  const bang = trimmed.lastIndexOf('!');
  const sheet =
    bang > 0
      ? trimmed
          .slice(0, bang)
          .replace(/^'(.*)'$/, '$1')
          .replace(/''/g, "'")
      : null;
  const [a, b, extra] = trimmed.slice(bang + 1).split(':');
  if (extra !== undefined) return null;
  const start = parseCellName(a ?? '');
  const end = b === undefined ? start : parseCellName(b);
  if (!start || !end) return null;
  return {
    sheet,
    range: {
      start: { row: Math.min(start.row, end.row), col: Math.min(start.col, end.col) },
      end: { row: Math.max(start.row, end.row), col: Math.max(start.col, end.col) },
    },
  };
}

/** Sum, average and count of the numbers in a range, as the status line shows them. */
export function rangeTotals(
  read: (row: number, col: number) => number | string | null,
  range: CellRange,
  limit = 50_000,
): { sum: number; count: number; numbers: number } | null {
  const rows = range.end.row - range.start.row + 1;
  const cols = range.end.col - range.start.col + 1;
  if (rows * cols < 2 || rows * cols > limit) return null;
  let sum = 0;
  let count = 0;
  let numbers = 0;
  for (let r = range.start.row; r <= range.end.row; r++)
    for (let c = range.start.col; c <= range.end.col; c++) {
      const value = read(r, c);
      if (value === null || value === '') continue;
      count++;
      if (typeof value === 'number' && Number.isFinite(value)) {
        sum += value;
        numbers++;
      }
    }
  return { sum, count, numbers };
}

/** The name a new blank sheet gets: the first free "SheetN", as Excel names them. */
export function nextSheetName(taken: readonly string[]): string {
  const lower = new Set(taken.map((name) => name.toLowerCase()));
  let n = taken.length + 1;
  while (lower.has(`sheet${n}`)) n += 1;
  return `Sheet${n}`;
}

/** A sheet name Excel accepts: ≤ 31 characters, none of `\ / ? * [ ] :`, not taken. */
export function cleanSheetName(name: string, taken: readonly string[]): string {
  const base =
    name
      .replace(/[\\/?*[\]:]/g, ' ')
      .replace(/^'+|'+$/g, '')
      .trim()
      .slice(0, 31) || 'Sheet';
  const lower = new Set(taken.map((t) => t.toLowerCase()));
  if (!lower.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

/** A CSV or TSV added to the workbook as a new last sheet. */
export function appendDelimitedSheet(
  engine: SheetEngine,
  bytes: Uint8Array,
  text: string,
  name: string,
  delimiter?: ',' | '\t',
): { bytes: Uint8Array; name: string } {
  const workbook = engine.Workbook.fromBytes(bytes);
  const clean = cleanSheetName(name, workbook.sheetNames);
  const index = workbook.addSheet(clean);
  fillSheet(workbook.getSheet(index), parseDelimited(text, delimiter));
  return { bytes: save(workbook), name: clean };
}

const xmlEscape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xmlUnescape = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** How a formula names a sheet: bare when it is a plain word, quoted otherwise. */
const sheetRef = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Point every formula reference at `from` to `to` (`from!A1`, `'from'!A1`). */
function renameInFormula(formula: string, from: string, to: string): string {
  const quoted = `'${from.replace(/'/g, "''")}'!`;
  const bare = new RegExp(`(^|[^A-Za-z0-9_.'!])${escapeRegExp(from)}!`, 'g');
  let next = formula.split(quoted).join(`${sheetRef(to)}!`);
  if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(from))
    next = next.replace(bare, (_, lead: string) => `${lead}${sheetRef(to)}!`);
  return next;
}

interface SheetEntry {
  name: string;
  rid: string;
  raw: string;
}

async function openPackage(bytes: Uint8Array) {
  const zip = await JSZip.loadAsync(bytes);
  const workbookXml = await zip.file('xl/workbook.xml')!.async('string');
  const sheets: SheetEntry[] = [...workbookXml.matchAll(/<sheet\b[^>]*\/>/g)].map(([raw]) => ({
    raw,
    name: xmlUnescape(/\bname="([^"]*)"/.exec(raw)![1]!),
    rid: /\br:id="([^"]*)"/.exec(raw)![1]!,
  }));
  return { zip, workbookXml, sheets };
}

const zipBytes = (zip: JSZip) =>
  zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

/** Every worksheet part of the package. */
const worksheetPaths = (zip: JSZip) =>
  Object.keys(zip.files).filter((p) => /^xl\/worksheets\/[^/]+\.xml$/.test(p));

/** Rename one sheet; formulas and defined names that name it follow. */
export async function renameSheet(
  bytes: Uint8Array,
  index: number,
  wanted: string,
): Promise<{ bytes: Uint8Array; name: string }> {
  const { zip, workbookXml, sheets } = await openPackage(bytes);
  const sheet = sheets[index];
  if (!sheet) throw new Error(`No sheet at ${index}`);
  const name = cleanSheetName(
    wanted,
    sheets.filter((_, i) => i !== index).map((s) => s.name),
  );
  if (name === sheet.name) return { bytes, name };
  const from = sheet.name;
  const retarget = (xml: string) =>
    xml.replace(
      /(<f\b[^>]*>)([^<]*)(<\/f>)/g,
      (_, open: string, body: string, close: string) =>
        `${open}${xmlEscape(renameInFormula(xmlUnescape(body), from, name))}${close}`,
    );
  let nextWorkbook = workbookXml.replace(
    sheet.raw,
    sheet.raw.replace(/\bname="[^"]*"/, `name="${xmlEscape(name)}"`),
  );
  nextWorkbook = nextWorkbook.replace(
    /(<definedName\b[^>]*>)([^<]*)(<\/definedName>)/g,
    (_, open: string, body: string, close: string) =>
      `${open}${xmlEscape(renameInFormula(xmlUnescape(body), from, name))}${close}`,
  );
  zip.file('xl/workbook.xml', nextWorkbook);
  for (const path of worksheetPaths(zip))
    zip.file(path, retarget(await zip.file(path)!.async('string')));
  return { bytes: await zipBytes(zip), name };
}

/** A copy of one sheet, placed right after it, named "<name> (2)". */
export async function duplicateSheet(
  bytes: Uint8Array,
  index: number,
): Promise<{ bytes: Uint8Array; name: string }> {
  const { zip, workbookXml, sheets } = await openPackage(bytes);
  const sheet = sheets[index];
  if (!sheet) throw new Error(`No sheet at ${index}`);
  const relsPath = 'xl/_rels/workbook.xml.rels';
  const rels = await zip.file(relsPath)!.async('string');
  const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${escapeRegExp(sheet.rid)}"[^>]*/>`).exec(
    rels,
  )?.[0];
  const target = rel && /\bTarget="([^"]*)"/.exec(rel)?.[1];
  if (!target) throw new Error('The sheet has no part');
  const sourcePath = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const taken = new Set(Object.keys(zip.files));
  let n = 1;
  while (taken.has(`xl/worksheets/sheet${n}.xml`)) n++;
  const partPath = `xl/worksheets/sheet${n}.xml`;
  // The copy keeps the cells, styles and merges; it drops parts that cannot be shared (tables, drawings, comments).
  const sourceXml = await zip.file(sourcePath)!.async('string');
  const copyXml = sourceXml
    .replace(/<tableParts\b[\s\S]*?<\/tableParts>|<tableParts\b[^>]*\/>/g, '')
    .replace(/<drawing\b[^>]*\/>|<legacyDrawing\b[^>]*\/>/g, '')
    .replace(/\s\btabSelected="1"/g, '');
  zip.file(partPath, copyXml);
  const ids = [...rels.matchAll(/\bId="rId(\d+)"/g)].map((m) => Number(m[1]));
  const rid = `rId${Math.max(0, ...ids) + 1}`;
  zip.file(
    relsPath,
    rels.replace(
      '</Relationships>',
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/></Relationships>`,
    ),
  );
  const typesPath = '[Content_Types].xml';
  const types = await zip.file(typesPath)!.async('string');
  zip.file(
    typesPath,
    types.replace(
      '</Types>',
      `<Override PartName="/${partPath}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    ),
  );
  const sheetIds = [...workbookXml.matchAll(/<sheet\b[^>]*\bsheetId="(\d+)"/g)].map((m) =>
    Number(m[1]),
  );
  // The original's name is taken, so this is the first free "<name> (n)" from (2).
  const name = cleanSheetName(
    sheet.name,
    sheets.map((s) => s.name),
  );
  const entry = `<sheet name="${xmlEscape(name)}" sheetId="${Math.max(0, ...sheetIds) + 1}" r:id="${rid}"/>`;
  zip.file('xl/workbook.xml', workbookXml.replace(sheet.raw, `${sheet.raw}${entry}`));
  return { bytes: await zipBytes(zip), name };
}

/** A short fingerprint of the bytes: the saver compares files by it. */
export async function fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}
