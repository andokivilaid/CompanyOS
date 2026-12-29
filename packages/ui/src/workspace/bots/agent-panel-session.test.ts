import { expect, test } from 'bun:test';

import { panelStatus } from './agent-panel-session';

test('a plan ends only when neither the session nor its run says that it works', () => {
  expect(panelStatus('running', 'done')).toBe('running');
  expect(panelStatus('done', 'running')).toBe('running');
  expect(panelStatus('needs-you', undefined)).toBe('running');
  expect(panelStatus(undefined, undefined)).toBe('running');
  expect(panelStatus('done', 'done')).toBe('done');
  expect(panelStatus('stopped', 'done')).toBe('failed');
  expect(panelStatus('done', undefined)).toBe('done');
});
