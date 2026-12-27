import { describe, expect, test } from 'bun:test';
import { chooseReleaseProvider } from './volumes';

const base = { platinumEnabled: true, platformDefault: 'platinum' };

// `previous: 'daytona'` models a stored release row from a removed provider
// (Daytona, since removed): a runtime refresh still passes that stored value.
describe('chooseReleaseProvider', () => {
  test('a release with mounts and no named provider takes platinum', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: true })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('a release with mounts takes platinum over a stored daytona previous release', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: true, previous: 'daytona' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('a named platinum provider wins, with or without mounts', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: false, requested: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...base, hasMounts: true, requested: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('mounts with platinum not configured are refused on a stored non-platinum provider', () => {
    expect(chooseReleaseProvider({ ...base, platinumEnabled: false, hasMounts: true, previous: 'daytona' }))
      .toEqual({ ok: false, provider: 'daytona' });
    // No previous provider: the platform default (platinum) holds volumes, so
    // `null` leaves the choice to the deployment worker.
    expect(chooseReleaseProvider({ ...base, platinumEnabled: false, hasMounts: true }))
      .toEqual({ ok: true, provider: null });
  });

  test('no mounts: a new App and a stored daytona App both take platinum when it is configured', () => {
    expect(chooseReleaseProvider({ ...base, hasMounts: false })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider({ ...base, hasMounts: false, previous: 'daytona' })).toEqual({ ok: true, provider: 'platinum' });
  });

  test('platinum not configured: an existing App keeps its provider, a new App gets the platform default (null)', () => {
    const off = { ...base, platinumEnabled: false, hasMounts: false };
    expect(chooseReleaseProvider({ ...off, previous: 'platinum' })).toEqual({ ok: true, provider: 'platinum' });
    expect(chooseReleaseProvider(off)).toEqual({ ok: true, provider: null });
  });
});
