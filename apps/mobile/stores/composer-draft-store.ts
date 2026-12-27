/**
 * Composer drafts (COR-143): the text typed into the project-home composer
 * and each thread's composer, persisted so it survives the OS killing the app.
 * Rules live in `lib/session/composer-draft.ts`; the composer hook is
 * `lib/session/use-composer-draft.ts`.
 *
 * Writes are debounced per draft (`DRAFT_WRITE_DELAY_MS`), except an empty
 * write: a sent or cleared composer drops its draft at once, so a kill right
 * after Send cannot bring the sent text back. Cleared on sign-out
 * (`hooks/useAuth.ts` → `reset`), like every other per-user store.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

import { clearComposerStashes } from '@/lib/session/composer-stash';

import {
  applyDraftWrite,
  createKeyedDebouncer,
  DRAFT_WRITE_DELAY_MS,
  MAX_DRAFT_CHARS,
  readDraftText,
  type DraftMap,
} from '@/lib/session/composer-draft';

interface ComposerDraftState {
  drafts: DraftMap;
  consumedDictation: Record<string, true>;
  commitDictation: (key: string, text: string, uri: string) => void;
  /** Writes now. Blank text removes the draft. */
  write: (key: string, text: string) => void;
  /** Sign-out: forget every draft. */
  reset: () => void;
}

// Track the existing persist middleware's write, rather than maintaining a second draft store.
let draftWrite: Promise<void> = Promise.resolve();
const draftStorage = {
  getItem: (name: string) => AsyncStorage.getItem(name),
  removeItem: (name: string) => AsyncStorage.removeItem(name),
  setItem: (name: string, value: string) => {
    draftWrite = AsyncStorage.setItem(name, value);
    return draftWrite;
  },
};

const debouncer = createKeyedDebouncer(DRAFT_WRITE_DELAY_MS);

/**
 * Consumed clips the store keeps. A mark only guards the short window between
 * the draft write and the clip's deletion (`lib/session/dictation-clips.ts`),
 * so the newest marks are enough; the map no longer grows with every clip.
 */
export const MAX_CONSUMED_DICTATION = 50;

/** `consumed` with `uri` added as the newest mark, at most `max` marks (oldest dropped first). */
export function rememberConsumedClip(
  consumed: Record<string, true>,
  uri: string,
  max: number = MAX_CONSUMED_DICTATION,
): Record<string, true> {
  const uris = Object.keys(consumed).filter((existing) => existing !== uri);
  uris.push(uri);
  const kept: Record<string, true> = {};
  for (const keep of uris.slice(-max)) kept[keep] = true;
  return kept;
}

export const useComposerDraftStore = create<ComposerDraftState>()(
  persist(
    (set) => ({
      drafts: {},
      consumedDictation: {},
      commitDictation: (key, text, uri) => set((state) => ({
        drafts: applyDraftWrite(state.drafts, key, text, Date.now()),
        consumedDictation: rememberConsumedClip(state.consumedDictation, uri),
      })),
      write: (key, text) =>
        set((state) => {
          const drafts = applyDraftWrite(state.drafts, key, text, Date.now());
          return drafts === state.drafts ? state : { drafts };
        }),
      reset: () => {
        debouncer.cancelAll();
        clearComposerStashes();
        set({ drafts: {}, consumedDictation: {} });
      },
    }),
    {
      name: 'kortix.composerDrafts',
      storage: createJSONStorage(() => draftStorage),
      partialize: (state) => ({ drafts: state.drafts, consumedDictation: state.consumedDictation }),
    },
  ),
);

/** The stored draft for `key`, or ''. */
export function readComposerDraft(key: string): string {
  return readDraftText(useComposerDraftStore.getState().drafts, key);
}

/** Saves `text` after the debounce; blank text removes the draft at once. */
export function scheduleComposerDraftWrite(key: string, text: string): void {
  if (!text.trim()) {
    debouncer.cancel(key);
    useComposerDraftStore.getState().write(key, '');
    return;
  }
  debouncer.schedule(key, () => useComposerDraftStore.getState().write(key, text));
}

/** Removes a draft now and drops its pending write (a successful send). */
export function clearComposerDraft(key: string): void {
  debouncer.cancel(key);
  useComposerDraftStore.getState().write(key, '');
}

/**
 * A send succeeded: removes the draft if it is the text that was sent. A send
 * that is not the draft (the Agent tab's "configure a new agent" prompt)
 * leaves the typed draft in place.
 */
export function clearComposerDraftIfSent(key: string, sentText: string): void {
  debouncer.flush();
  if (readComposerDraft(key).trim() === sentText.trim()) clearComposerDraft(key);
}

/** Writes every pending draft now — the app is going to the background. */
export function flushComposerDrafts(): void {
  debouncer.flush();
}

/** Persist dictated words through the existing draft store and await its device-storage write. */
export async function persistDictationDraft(key: string, text: string, uri: string): Promise<void> {
  if (!text.trim() || text.length > MAX_DRAFT_CHARS) throw new Error('Dictated words exceed the saved draft limit.');
  debouncer.cancel(key);
  const previous = useComposerDraftStore.getState().drafts;
  useComposerDraftStore.getState().commitDictation(key, text, uri);
  try {
    await draftWrite;
  } catch (error) {
    // A failed write must not suppress retry of audio still kept on disk.
    useComposerDraftStore.setState((state) => {
      const consumedDictation = { ...state.consumedDictation };
      delete consumedDictation[uri];
      const drafts = { ...state.drafts };
      if (drafts[key]?.text === text) {
        if (previous[key]) drafts[key] = previous[key];
        else delete drafts[key];
      }
      return { consumedDictation, drafts };
    });
    void draftWrite.catch(() => undefined);
    throw error;
  }
}

/** Consumed metadata shares the draft's single persisted write, including across restarts. */
export async function isDictationConsumed(uri: string): Promise<boolean> {
  if (!useComposerDraftStore.persist.hasHydrated()) await useComposerDraftStore.persist.rehydrate();
  return useComposerDraftStore.getState().consumedDictation[uri] === true;
}

/** Drain the current acknowledged draft write before sign-out clears the same storage. */
export async function settleDictationDraftWrites(): Promise<void> {
  await draftWrite.catch(() => undefined);
}
