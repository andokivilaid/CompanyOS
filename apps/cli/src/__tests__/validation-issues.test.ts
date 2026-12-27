/**
 * A typed API route answers a bad body with 400 "Validation failed" and the
 * zod issues. The CLI prints the issues under the status line, so the caller
 * learns which field broke which rule.
 */
import { afterEach, expect, spyOn, test } from 'bun:test';

import { ApiError } from '../api/client';
import { surfaceApiError } from '../command-helpers';
import { stripAnsi } from '../style';

let stderr: ReturnType<typeof spyOn> | null = null;
afterEach(() => stderr?.mockRestore());

function capture(): string[] {
  const lines: string[] = [];
  stderr = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

test('a 400 Validation failed prints each issue with its path and the count left out', () => {
  const lines = capture();
  const code = surfaceApiError(
    new ApiError(400, 'Validation failed', {
      error: true,
      message: 'Validation failed',
      status: 400,
      issues: [
        { code: 'too_big', path: ['models'], message: 'Too big: expected array to have <=50 items' },
        { code: 'invalid_format', path: ['models', 3, 'id'], message: 'Model ids have no whitespace' },
      ],
      issue_count: 5,
    }),
  );
  const out = stripAnsi(lines.join(''));
  expect(code).toBe(1);
  expect(out).toContain('HTTP 400: Validation failed');
  expect(out).toContain('    models: Too big: expected array to have <=50 items\n');
  expect(out).toContain('    models.3.id: Model ids have no whitespace\n');
  expect(out).toContain('    … 3 more\n');
});

test('a 400 without issues prints the status line alone', () => {
  const lines = capture();
  surfaceApiError(new ApiError(400, 'Invalid body', { error: 'Invalid body', code: 'invalid_body' }));
  expect(stripAnsi(lines.join('')).trim()).toBe('✗  HTTP 400: Invalid body');
});
