import { expect, test } from 'bun:test';
import * as shared from '@kortix/shared/code-language';
import { languageLabel, normalizeLanguage } from './index';

test('markdown exports the shared grammar and caption helpers', () => {
  expect(normalizeLanguage).toBe(shared.normalizeLanguage);
  expect(languageLabel).toBe(shared.languageLabel);
});
