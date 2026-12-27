import { expect, test } from 'bun:test';

import { autoDismissedAfterDays } from './undo-copy';

test('the 7-day rule names its days; a person dismissal and an older server name none', () => {
  expect(autoDismissedAfterDays({ auto_dismissed: { at: '2026-12-01T00:00:00Z', after_days: 7 } })).toBe(7);
  expect(autoDismissedAfterDays({ auto_dismissed: null })).toBeNull();
  expect(autoDismissedAfterDays({})).toBeNull();
});

