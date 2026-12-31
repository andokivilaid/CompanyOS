import { beforeEach, expect, test } from 'bun:test';
import { storage } from './in-memory-async-storage';
import { useSessionTreeStore } from './session-tree-store';

beforeEach(() => useSessionTreeStore.getState().reset());

test('device storage restores the opened sections, and reset clears them', async () => {
  useSessionTreeStore.getState().setChoice('p1:parent', true);
  const saved = storage.get('kortix.sessionTree');
  useSessionTreeStore.getState().reset();
  if (!saved) throw new Error('Sidebar choices were not persisted');
  storage.set('kortix.sessionTree', saved);
  await useSessionTreeStore.persist.rehydrate();
  expect(useSessionTreeStore.getState().choices).toEqual({ 'p1:parent': true });
  useSessionTreeStore.getState().reset();
  expect(useSessionTreeStore.getState().choices).toEqual({});
});
