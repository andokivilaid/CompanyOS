import { expect, mock, test } from 'bun:test';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { persistDictationDraft, readComposerDraft, useComposerDraftStore } from './composer-draft-store';

test('dictation waits for the actual device write containing draft and completion together', async () => {
  await useComposerDraftStore.persist.rehydrate();
  let release: (() => void) | undefined;
  let payload = '';
  const original = AsyncStorage.setItem;
  AsyncStorage.setItem = mock(async (_name: string, value: string) => {
    payload = value;
    await new Promise<void>((resolve) => { release = resolve; });
  });
  let done = false;
  try {
    const saving = persistDictationDraft('synthetic-key', 'synthetic words', 'synthetic-clip').then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    const state = JSON.parse(payload).state;
    expect(state.consumedDictation['synthetic-clip']).toBe(true);
    expect(JSON.stringify(state.drafts)).toContain('synthetic words');
    release?.();
    await saving;
    expect(done).toBe(true);
  } finally { AsyncStorage.setItem = original; }
});

test('a rejected device write rejects the dictation acknowledgement', async () => {
  const original = AsyncStorage.setItem;
  AsyncStorage.setItem = mock(async () => { throw new Error('disk full'); });
  try {
    await expect(persistDictationDraft('synthetic-failed', 'words', 'failed-clip')).rejects.toThrow('disk full');
  } finally { AsyncStorage.setItem = original; }
});

test('a rejected first write rolls back both words and completion before a successful rollback write', async () => {
  const original = AsyncStorage.setItem;
  let calls = 0;
  let saved = '';
  AsyncStorage.setItem = mock(async (_name: string, payload: string) => {
    calls += 1;
    if (calls === 1) throw new Error('first write failed');
    saved = payload;
  });
  try {
    await expect(persistDictationDraft('rollback-key', 'unacknowledged words', 'rollback-clip')).rejects.toThrow();
    expect(readComposerDraft('rollback-key')).toBe('');
    expect(saved).not.toContain('unacknowledged words');
  } finally { AsyncStorage.setItem = original; }
});

test('an oversized draft cannot acknowledge consumption of recoverable audio', async () => {
  await expect(persistDictationDraft('oversized-key', 'x'.repeat(20_001), 'oversized-clip')).rejects.toThrow('saved draft limit');
  expect(readComposerDraft('oversized-key')).toBe('');
  expect(useComposerDraftStore.getState().consumedDictation['oversized-clip']).toBeUndefined();
});
