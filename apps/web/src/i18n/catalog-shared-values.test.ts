import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from '../../translations/en.json';

// A bulk catalog edit once wrote one self-hosting sentence into ~92 unrelated
// keys of every locale (2026-12-01, #13186; restored in #13454). A sentence
// that translates three different English sentences is that kind of write.
const LOCALES = ['de', 'es', 'fr', 'it', 'ja', 'pt', 'sr', 'zh'] as const;
/** Short values ("Save", "Open") legitimately translate several English words. */
const MIN_LENGTH = 40;
const MAX_SOURCES = 2;

type Catalog = { [key: string]: string | Catalog };

function flatten(catalog: Catalog, prefix = '', out = new Map<string, string>()): Map<string, string> {
  for (const [key, value] of Object.entries(catalog)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else flatten(value, path, out);
  }
  return out;
}

const english = flatten(en as unknown as Catalog);

describe('one translation translates one English text', () => {
  for (const locale of LOCALES) {
    test(`${locale}: no long value stands for more than ${MAX_SOURCES} different English values`, () => {
      const catalog = JSON.parse(readFileSync(join(import.meta.dir, '../../translations', `${locale}.json`), 'utf8')) as Catalog;
      const sources = new Map<string, Set<string>>();
      for (const [key, value] of flatten(catalog)) {
        const source = english.get(key);
        if (value.length < MIN_LENGTH || source === undefined) continue;
        sources.set(value, (sources.get(value) ?? new Set()).add(source));
      }
      const shared = [...sources]
        .filter(([, from]) => from.size > MAX_SOURCES)
        .map(([value, from]) => `${from.size}× ${value.slice(0, 60)}`);
      expect(shared).toEqual([]);
    });
  }
});
