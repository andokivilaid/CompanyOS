/**
 * A write the API held for a person (202, a suggestion) gets one toast
 * everywhere, as Files has it (PR9): "Sent as a suggestion", "Change request
 * #N waits for review.", and Open to its review page. Never the held answer's
 * long `message` (it names the review URL and covered the agent page's save
 * bar). Any other failure keeps its error toast (Drive-style Access Plan A7.7).
 */
import { expect, mock, test } from 'bun:test';
import { ApiError } from '@kortix/sdk';

type Shown = { kind: string; title: string; description?: string; actions?: Array<{ label: string; onClick: () => void }> };
const shown: Shown[] = [];
mock.module('../../primitives/toast', () => ({
  successToast: (title: string, options?: Omit<Shown, 'kind' | 'title'>) => shown.push({ kind: 'success', title, ...options }),
  infoToast: (title: string, options?: Omit<Shown, 'kind' | 'title'>) => shown.push({ kind: 'info', title, ...options }),
  errorToast: (title: string, options?: Omit<Shown, 'kind' | 'title'>) => shown.push({ kind: 'error', title, ...options }),
}));
const { appPathOf, toastWriteFailure } = await import('./held-write-toast');

const HELD = {
  held: true,
  status: 'held',
  change_request: { cr_id: 'cr-3', number: 3, url: 'https://api.example.test/workspaces/ws-synthetic/review?id=cr%3Acr-3' },
  message: 'Nothing was saved yet: a person must merge change request #3 to apply this change (https://api.example.test/workspaces/ws-synthetic/review?id=cr%3Acr-3).',
};
const TEXT = { sent: 'Sent as a suggestion', request: (number: number) => `Change request #${number} waits for review.`, open: 'Open' };

function held(code: string) {
  return new ApiError(HELD.message, { status: 202, code, details: HELD, data: HELD });
}

for (const code of ['agent_config_held', 'connector_rules_held', 'drive_write_held']) {
  test(`a held write (${code}): the suggestion, its number, and Open to its review page; never the long message`, () => {
    shown.length = 0;
    const opened: string[] = [];
    expect(toastWriteFailure(held(code), 'Could not save', TEXT, (path) => opened.push(path))).toBe('held');
    expect(shown).toHaveLength(1);
    const [toast] = shown;
    expect(toast).toMatchObject({ kind: 'success', title: 'Sent as a suggestion', description: 'Change request #3 waits for review.' });
    expect(JSON.stringify(toast)).not.toContain('Nothing was saved yet');
    expect(toast!.actions?.map((a) => a.label)).toEqual(['Open']);
    toast!.actions![0]!.onClick();
    expect(opened).toEqual(['/workspaces/ws-synthetic/review?id=cr%3Acr-3']);
  });
}

test('a 202 with no held body: the title alone', () => {
  shown.length = 0;
  expect(toastWriteFailure(new ApiError('held', { status: 202 }), 'Could not save', TEXT, () => undefined)).toBe('held');
  expect(shown).toEqual([{ kind: 'success', title: 'Sent as a suggestion' }]);
});

test('a refusal or a network error keeps its error toast', () => {
  shown.length = 0;
  expect(toastWriteFailure(new ApiError('Refused', { status: 403 }), 'Could not save', TEXT, () => undefined)).toBe('failed');
  expect(toastWriteFailure(new TypeError('Failed to fetch'), 'Could not save', TEXT, () => undefined)).toBe('failed');
  expect(shown).toEqual([
    { kind: 'error', title: 'Could not save' },
    { kind: 'error', title: 'Could not save' },
  ]);
});

test('the review page as an in-app path: another origin, or a relative url, reads the same', () => {
  expect(appPathOf('https://api.example.test/workspaces/ws-synthetic/review?id=cr%3Acr-3')).toBe('/workspaces/ws-synthetic/review?id=cr%3Acr-3');
  expect(appPathOf('/workspaces/ws-synthetic/review?id=cr%3Acr-3#top')).toBe('/workspaces/ws-synthetic/review?id=cr%3Acr-3#top');
});
