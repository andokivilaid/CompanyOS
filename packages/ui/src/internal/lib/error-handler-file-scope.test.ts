/**
 * Your files refusals (flag `path_access`): a picked path outside the person's
 * own folder (400 `invalid_file_scope`) and a choice where the flag is off
 * (400 `file_scope_unavailable`) read as plain words, never as the code.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';
import { createTranslator, defaultUiMessages } from '../../i18n';

const errorToast = mock((_message: string, _options?: { id?: string }) => undefined);
mock.module('../../primitives/toast', () => ({ errorToast, successToast: mock(), warningToast: mock() }));
mock.module('../../lib/telemetry', () => ({ captureException: mock() }));
const { handleApiError } = await import('./error-handler');
const t = createTranslator({ locale: 'en', messages: defaultUiMessages, namespace: 'hardcodedUi.i18nComplete' });

const refusal = (code: string, message: string) =>
  new ApiError(message, { status: 400, code, details: { error: message, code }, data: { error: message, code } });

beforeEach(() => errorToast.mockClear());

test('invalid_file_scope: says what to do, in plain words, once per code', () => {
  handleApiError(refusal('invalid_file_scope', 'file_scope holds a path that is not inside your folder: ../x'), undefined, t);
  expect(errorToast).toHaveBeenCalledTimes(1);
  expect(errorToast.mock.calls[0]?.[0]).toBe('Could not use the files you picked. Pick files inside your own folder.');
  expect(errorToast.mock.calls[0]?.[1]?.id).toBe('invalid_file_scope');
});

test('file_scope_unavailable: says the choice is off here, never the code', () => {
  handleApiError(refusal('file_scope_unavailable', 'Choosing which of your files a session sees needs Drive-style access.'), undefined, t);
  const message = errorToast.mock.calls[0]?.[0] ?? '';
  expect(message).toBe('Choosing your files is off in this workspace. Reload and send again.');
  expect(message).not.toContain('file_scope');
});

test('silent context: no toast', () => {
  handleApiError(refusal('invalid_file_scope', 'x'), { operation: 'start session', silent: true }, t);
  expect(errorToast).not.toHaveBeenCalled();
});
