import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { locales } from '../src/i18n/catalog.mjs';

const audit = fileURLToPath(new URL('./audit-i18n.mjs', import.meta.url));

test('strict audit reports web and UI findings on fresh inputs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'audit-i18n-'));
  try {
    const cwd = path.join(root, 'apps/web');
    const ui = path.join(root, 'packages/ui/src');
    for (const dir of [ui, path.join(cwd, 'src'), path.join(cwd, 'translations')]) {
      mkdirSync(dir, { recursive: true });
    }
    const catalog = { hardcodedUi: { ok: 'Hello' }, url: 'https://example.com' };
    for (const locale of locales) {
      writeFileSync(path.join(cwd, `translations/${locale}.json`), JSON.stringify(catalog));
    }
    const run = () => spawnSync(process.execPath, [audit, '--max-hardcoded=0', '--json=report.json'], {
      cwd, encoding: 'utf8',
    });
    const web = path.join(cwd, 'src/page.tsx');
    writeFileSync(web, `const page = <p>{tI18nHardcoded('ok')}</p>;`);
    const clean = run();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    writeFileSync(web, String.raw`const page = <p>Save changes</p>;
const icon = <i className={t('ok')} />;
const missing = \u0074I18nHardcoded.raw('missing');`);
    writeFileSync(path.join(ui, 'style.ts'), String.raw`const style = { transform: \u0074('rotate') };`);
    writeFileSync(path.join(cwd, 'translations/de.json'), JSON.stringify({
      hardcodedUi: { ok: 'Hallo {name}' }, url: 'https://example.de',
    }));
    const failed = run();
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    assert.match(failed.stderr, /Hardcoded UI text findings \(1\) exceed --max-hardcoded=0/);
    assert.match(failed.stdout, /src\/page.tsx:2: className <- ok/);
    assert.match(failed.stdout, /packages\/ui\/src\/style.ts:1: transform <- rotate/);
    assert.match(failed.stdout, /de: url \(url\)/);
    const report = JSON.parse(readFileSync(path.join(cwd, 'report.json'), 'utf8'));
    assert.deepEqual(report.hardcoded, [
      { file: 'src/page.tsx', line: 1, kind: 'jsx-text', text: 'Save changes' },
    ]);
    assert.deepEqual(report.missingTranslationReferences, [
      { file: 'src/page.tsx', line: 3, key: 'missing' },
    ]);
    assert.deepEqual(report.translations.find(({ locale }) => locale === 'de').invalid, [
      'hardcodedUi.ok: ICU arguments or rich-text tags differ',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
