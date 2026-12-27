import { describe, test, expect } from 'bun:test';
import { UPLOAD_LIMITS, formatFileSize } from './upload-limits';

describe('UPLOAD_LIMITS', () => {
  test('keeps byte and megabyte file size limits consistent', () => {
    expect(UPLOAD_LIMITS.MAX_FILE_SIZE_BYTES).toBe(UPLOAD_LIMITS.MAX_FILE_SIZE_MB * 1024 * 1024);
  });

  test('keeps the zip total size limit larger than the single file limit', () => {
    expect(UPLOAD_LIMITS.MAX_ZIP_TOTAL_SIZE_BYTES).toBeGreaterThan(
      UPLOAD_LIMITS.MAX_FILE_SIZE_BYTES,
    );
  });
});

describe('formatFileSize', () => {
  test('formats sub-kilobyte sizes in bytes', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(512)).toBe('512 B');
    expect(formatFileSize(1023)).toBe('1023 B');
  });

  test('formats kilobyte sizes with one decimal', () => {
    expect(formatFileSize(1024)).toBe('1.0 KB');
    expect(formatFileSize(1536)).toBe('1.5 KB');
  });

  test('formats megabyte sizes with one decimal', () => {
    expect(formatFileSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatFileSize(5 * 1024 * 1024 + 512 * 1024)).toBe('5.5 MB');
  });

  test('switches units exactly at the boundaries', () => {
    expect(formatFileSize(1024 * 1024 - 1)).toContain('KB');
    expect(formatFileSize(1024 * 1024)).toContain('MB');
  });
});
