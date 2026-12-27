import assert from 'node:assert/strict';
import test from 'node:test';
import { sendable } from './attachments.mjs';

test('sends a small image', () => {
  assert.equal(sendable([{ type: 'image/png', size: 1200 }]).length, 1);
});
