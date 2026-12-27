import { expect, test } from 'bun:test';
import { escapeHtml as sharedEscapeHtml } from '@kortix/shared';
import { escapeHtml } from './html';

test('the API re-exports the shared HTML escaper', () => {
  expect(escapeHtml).toBe(sharedEscapeHtml);
});
