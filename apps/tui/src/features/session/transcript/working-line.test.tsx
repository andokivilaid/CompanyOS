import { expect, test } from 'bun:test';
import { testRender } from '@opentui/react/test-utils';

import { WorkingLine } from './working-line.tsx';

const idle = { state: 'idle' as const, since: 0 };
const working = { state: 'working' as const, since: Date.now() };

test('a session whose live connection dropped says it is reconnecting, even mid-turn', async () => {
  const setup = await testRender(<WorkingLine streamLost working={working} isBusy />, { width: 50, height: 2 });
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain('reconnecting to the session');
  setup.renderer.destroy();
});

test('with the stream up, the line is the usual one', async () => {
  const setup = await testRender(<WorkingLine working={idle} isBusy={false} />, { width: 50, height: 2 });
  await setup.renderOnce();
  expect(setup.captureCharFrame()).toContain('idle');
  expect(setup.captureCharFrame()).not.toContain('reconnecting');
  setup.renderer.destroy();
});
