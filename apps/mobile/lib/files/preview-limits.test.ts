import { describe, expect, test } from 'bun:test';

import type { FilePreviewType } from '@/lib/files/preview-type';

import {
  BINARY_PREVIEW_MAX_BYTES,
  CSV_MAX_COLUMNS,
  JSON_PRETTY_PRINT_MAX_CHARS,
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_TRUNCATE_DISPLAY_BYTES,
  TEXT_TRUNCATE_MAX_BYTES,
  previewDecision,
  truncateForPreview,
} from './preview-limits';

const MB = 1024 * 1024;
const KB = 1024;
const decide = (os: string, previewType: string, size: number | null | undefined) =>
  previewDecision({ size, previewType: previewType as FilePreviewType, os });

describe('preview limits', () => {
  test('uses the documented thresholds', () => {
    expect(TEXT_PREVIEW_MAX_BYTES).toBe(1 * MB);
    expect(TEXT_TRUNCATE_MAX_BYTES).toBe(5 * MB);
    expect(TEXT_TRUNCATE_DISPLAY_BYTES).toBe(200 * KB);
    expect(BINARY_PREVIEW_MAX_BYTES).toBe(15 * MB);
    expect(JSON_PRETTY_PRINT_MAX_CHARS).toBe(1 * MB);
    expect(CSV_MAX_COLUMNS).toBe(50);
  });
});

describe('previewDecision', () => {
  test('previews when the size is unknown or invalid', () => {
    expect(decide('ios', 'text', undefined)).toBe('preview');
    expect(decide('android', 'pdf', null)).toBe('preview');
    expect(decide('ios', 'code', Number.NaN)).toBe('preview');
    expect(decide('ios', 'image', -1)).toBe('preview');
  });

  test.each(['text', 'code', 'json', 'csv', 'markdown', 'html', 'other'])(
    '%s previews up to 1 MB, truncates up to 5 MB, and refuses above',
    (t) => {
      expect(decide('ios', t, 0)).toBe('preview');
      expect(decide('ios', t, 1 * MB)).toBe('preview');
      expect(decide('ios', t, 1 * MB + 1)).toBe('truncate');
      expect(decide('ios', t, 5 * MB)).toBe('truncate');
      expect(decide('ios', t, 5 * MB + 1)).toBe('too-large');
    },
  );

  test.each(['pdf', 'docx', 'image', 'xlsx', 'pptx', 'zip', 'sqlite', 'binary'])(
    '%s previews up to 15 MB and refuses above, never truncates',
    (t) => {
      expect(decide('ios', t, 2 * MB)).toBe('preview');
      expect(decide('ios', t, 15 * MB)).toBe('preview');
      expect(decide('ios', t, 15 * MB + 1)).toBe('too-large');
    },
  );

  test.each(['pdf', 'docx', 'xlsx', 'pptx', 'zip', 'sqlite'])(
    'Android refuses a %s over 10 MB: its WebView draws no page that carries one',
    (t) => {
      expect(decide('android', t, 10 * MB)).toBe('preview');
      expect(decide('android', t, 10 * MB + 1)).toBe('too-large');
    },
  );

  test.each(['image', 'binary'])('Android keeps 15 MB for %s, which the file sheet puts in no WebView page', (t) => {
    expect(decide('android', t, 15 * MB)).toBe('preview');
    expect(decide('android', t, 15 * MB + 1)).toBe('too-large');
  });

  test.each(['video', 'audio'])(
    '%s previews up to 200 MB and refuses above, never truncates',
    (t) => {
      expect(decide('ios', t, 50 * MB)).toBe('preview');
      expect(decide('ios', t, 200 * MB)).toBe('preview');
      expect(decide('ios', t, 200 * MB + 1)).toBe('too-large');
    },
  );
});

describe('truncateForPreview', () => {
  test('returns short content unchanged', () => {
    expect(truncateForPreview('hello')).toEqual({ text: 'hello', truncated: false });
  });

  test('keeps exactly the display limit when content is longer', () => {
    const content = 'a'.repeat(TEXT_TRUNCATE_DISPLAY_BYTES + 10);
    const result = truncateForPreview(content);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(TEXT_TRUNCATE_DISPLAY_BYTES);
  });

  test('does not split a surrogate pair at the cut', () => {
    const content = 'a'.repeat(TEXT_TRUNCATE_DISPLAY_BYTES - 1) + '😀' + 'tail';
    const result = truncateForPreview(content);
    expect(result.truncated).toBe(true);
    expect(result.text.length).toBe(TEXT_TRUNCATE_DISPLAY_BYTES - 1);
    const last = result.text.charCodeAt(result.text.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });
});
