/**
 * The SQLite page of the file sheet (KRTX-5753), run as generated in a DOM with
 * the real sql.js: a table or view that fails to read shows its failure in its
 * tab, and the other tabs still open. The page's own <script src> (the CDN
 * copy of sql.js) is not fetched; the local package stands in for it.
 */
import { expect, mock, test } from 'bun:test';
import { FilePreviewType } from '@/lib/files/preview-type';
import { Window } from 'happy-dom';

// The theme module's navigation themes pull in react-native; the page reads only THEME.
mock.module('expo-router/react-navigation', () => ({
  DefaultTheme: { colors: {} },
  DarkTheme: { colors: {} },
}));
const { generateScriptedPreviewHtml } = await import('./file-preview-scripted-html');

interface SqlJs {
  Database: new () => { run(sql: string): void; export(): Uint8Array; close(): void };
}
const initSqlJs: () => Promise<SqlJs> = require('sql.js');
const SQL = await initSqlJs();

/** A database file built from `sql`, as the base64 the sheet hands the page. */
function database(sql: string): string {
  const db = new SQL.Database();
  db.run(sql);
  const bytes = db.export();
  db.close();
  return Buffer.from(bytes).toString('base64');
}

async function openPage(base64: string) {
  const window = new Window({
    // The page is this module's own output with a synthetic database: trusted code.
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
      disableJavaScriptFileLoading: true,
    },
  });
  Object.assign(window, { initSqlJs: async () => SQL });
  window.document.write(generateScriptedPreviewHtml(FilePreviewType.SQLITE, base64, false));
  await window.happyDOM.waitUntilComplete();
  const document = window.document;
  const text = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).map((node) => node.textContent);
  return {
    text,
    pageError: () => document.getElementById('error')?.textContent ?? '',
    loading: () => document.getElementById('loading')?.getAttribute('style') ?? '',
    open: async (name: string) => {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(
        (node) => node.textContent === name,
      );
      if (!tab) throw new Error(`no tab ${name}`);
      tab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await window.happyDOM.waitUntilComplete();
    },
    close: () => window.happyDOM.close(),
  };
}

// A view whose table is gone: sqlite_master lists it, every read of it throws.
const BROKEN_VIEW =
  'CREATE TABLE gone (x); CREATE VIEW broken AS SELECT * FROM gone; DROP TABLE gone;';

test('a view that cannot be read says so in its tab, and the healthy table opens again', async () => {
  const page = await openPage(
    database(
      `CREATE TABLE people (name TEXT); INSERT INTO people VALUES ('Ada'), ('Lin'); ${BROKEN_VIEW}`,
    ),
  );
  expect(page.text('[role="tab"]')).toEqual(['people', 'broken']);
  expect(page.text('td')).toEqual(['Ada', 'Lin']);

  await page.open('broken');
  expect(page.text('.failed')).toEqual(['Failed to open broken: no such table: main.gone']);
  expect(page.text('td')).toEqual([]);

  await page.open('people');
  expect(page.text('.failed')).toEqual([]);
  expect(page.text('td')).toEqual(['Ada', 'Lin']);
  expect(page.pageError()).toBe('');
  expect(page.loading()).toContain('display: none');
  await page.close();
});

test('a broken first tab shows its failure instead of a blank page, and the next tab opens', async () => {
  const page = await openPage(
    database(`${BROKEN_VIEW} CREATE VIEW names AS SELECT 'Ada' AS name;`),
  );
  expect(page.text('[role="tab"]')).toEqual(['broken', 'names']);
  expect(page.text('.failed')).toEqual(['Failed to open broken: no such table: main.gone']);
  expect(page.loading()).toContain('display: none');

  await page.open('names');
  expect(page.text('.failed')).toEqual([]);
  expect(page.text('th')).toEqual(['name']);
  expect(page.text('td')).toEqual(['Ada']);
  await page.close();
});
