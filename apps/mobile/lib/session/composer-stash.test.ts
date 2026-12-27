import { describe, expect, test } from 'bun:test';

import {
  clearComposerStashes,
  composerStashGeneration,
  holdInFlight,
  settleInFlight,
  stashComposer,
  takeComposerStash,
} from './composer-stash';

const paste = { id: 'p1', text: 'long text' } as never;
const file = { uri: 'file:///a.jpg', name: 'a.jpg', mimeType: 'image/jpeg' } as never;

describe('composer stash', () => {
  test('a stash is taken once', () => {
    stashComposer('session:a', { pastes: [paste], files: [file] });
    expect(takeComposerStash('session:a')).toEqual({ pastes: [paste], files: [file] });
    expect(takeComposerStash('session:a')).toBeNull();
  });

  test('an empty stash removes the key', () => {
    stashComposer('session:b', { pastes: [paste], files: [] });
    stashComposer('session:b', { pastes: [], files: [] });
    expect(takeComposerStash('session:b')).toBeNull();
  });

  test('a composer mounted before a sign-out cannot stash after it', () => {
    const mountedIn = composerStashGeneration();
    clearComposerStashes();
    stashComposer('session:d', { pastes: [paste], files: [] }, mountedIn);
    expect(takeComposerStash('session:d')).toBeNull();
  });

  test('a send that fails after its composer left puts its tiles and files back', () => {
    holdInFlight('session:e', { text: 'hello', stash: { pastes: [paste], files: [file] } });
    expect(settleInFlight('session:e', false)).toEqual({ text: 'hello', stash: { pastes: [paste], files: [file] } });
    expect(takeComposerStash('session:e')).toEqual({ pastes: [paste], files: [file] });
  });

  test('a send that succeeds after its composer left puts nothing back', () => {
    holdInFlight('session:f', { text: 'hello', stash: { pastes: [paste], files: [] } });
    expect(settleInFlight('session:f', true)).toBeNull();
    expect(takeComposerStash('session:f')).toBeNull();
    // A composer still mounted holds nothing: settling is a no-op.
    expect(settleInFlight('session:f', false)).toBeNull();
  });

  test('sign-out clears every stash', () => {
    stashComposer('session:c', { pastes: [], files: [file] });
    clearComposerStashes();
    expect(takeComposerStash('session:c')).toBeNull();
  });
});
