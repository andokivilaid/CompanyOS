import { describe, expect, test } from 'bun:test';

import { resolveHomeLanding } from './home-landing';

const base = { flagLoading: false, channelsOn: false, setupPending: false };

describe('resolveHomeLanding', () => {
  test('the workspace URL opens its home, never Review: Spaces off or on, a flag or the row still loading', () => {
    expect(resolveHomeLanding(base)).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, flagLoading: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, setupPending: null })).toEqual({ kind: 'home' });
  });

  test('New session (`?new=1`): the composer, never the space', () => {
    expect(resolveHomeLanding({ ...base, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, flagLoading: true, newSessionRequested: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, setupPending: null, newSessionRequested: true })).toEqual({ kind: 'home' });
  });

  test('a prompt to send (`?q=`): the composer that sends it, or the space with Spaces on', () => {
    expect(resolveHomeLanding({ ...base, promptPending: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...base, channelsOn: true, promptPending: true })).toEqual({ kind: 'space' });
  });

  test('a prompt to send while the Spaces flag loads: wait, so neither home nor the space flashes first', () => {
    expect(resolveHomeLanding({ ...base, flagLoading: true, promptPending: true })).toEqual({ kind: 'wait' });
  });

  test('a workspace still in its setup stays on its home, where the setup wizard and its trial card run', () => {
    const setup = { ...base, setupPending: true };
    expect(resolveHomeLanding(setup)).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...setup, channelsOn: true, promptPending: true })).toEqual({ kind: 'home' });
    expect(resolveHomeLanding({ ...setup, flagLoading: true, promptPending: true })).toEqual({ kind: 'home' });
  });

  test('a prompt to send before the workspace row says whether its setup ran: wait, so the space never opens over a setup', () => {
    expect(resolveHomeLanding({ ...base, setupPending: null, promptPending: true })).toEqual({ kind: 'wait' });
    expect(resolveHomeLanding({ ...base, setupPending: null, channelsOn: true, promptPending: true })).toEqual({ kind: 'wait' });
  });
});
