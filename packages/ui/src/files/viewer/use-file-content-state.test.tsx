import { expect, test } from 'bun:test';
import { FileHeader } from './file-header';
import { useState } from 'react';
import { act, create } from 'react-test-renderer';
import { FILE_SAVE_SUGGESTED, FileSourceProvider, type FileSource } from './file-source';
import { type LastSaves, useFileContentState } from './use-file-content-state';

// Floating UI (behind Base UI's tooltip) checks `node instanceof window.Element`;
// this hand-built window has no DOM, so nothing is an element.
const NO_DOM_CLASSES = { Element: class {}, HTMLElement: class {}, Node: class {}, ShadowRoot: class {} };

test('a rejected save stays dirty and can be retried', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let rejectSave = true;
  let saves = 0;
  const content = { type: 'text' as const, content: 'original', revision: 'a'.repeat(40) };
  const source: FileSource = {
    id: 'save-rejection',
    useFileContent: () => ({ data: content, isLoading: false, error: null, refetch: async () => undefined }),
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
    save: async () => { saves++; if (rejectSave) throw new Error('409 conflict'); },
  };
  let state: ReturnType<typeof useFileContentState> | undefined;
  function Probe() {
    state = useFileContentState({ filePath: '/README.txt', readOnly: false, markdownPreview: false, lastSaves: useState<LastSaves>(new Map()) });
    return null;
  }
  let root: ReturnType<typeof create> | undefined;
  try {
    await act(async () => { root = create(<FileSourceProvider value={source}><Probe /></FileSourceProvider>); });
    // The hook's beforeunload listener needs a browser event target.
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { clearTimeout, setTimeout, ...NO_DOM_CLASSES }) });
    await act(async () => { state?.setHasUnsavedChanges(true); });
    await act(async () => { await expect(state?.handleSave('edited')).rejects.toThrow('409 conflict'); });
    expect(state?.hasUnsavedChanges).toBe(true);
    expect(state?.isSaving).toBe(false);
    expect(state?.saveFlash).toBe(false);
    rejectSave = false;
    await act(async () => { await state?.handleSave('edited'); });
    expect(saves).toBe(2);
    expect(state?.hasUnsavedChanges).toBe(false);
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  }
});

test('a dirty draft keeps its original revision through a content refetch', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  let content = { type: 'text' as const, content: 'original', revision: 'a'.repeat(40) };
  const revisions: Array<string | undefined> = [];
  const savedContents: string[] = [];
  const source: FileSource = {
    id: 'dirty-refetch',
    useFileContent: () => ({ data: content, isLoading: false, error: null, refetch: async () => undefined }),
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
    save: async (_path, file, revision) => { savedContents.push(await file.text()); revisions.push(revision); throw new Error('409 conflict'); },
  };
  let state: ReturnType<typeof useFileContentState> | undefined;
  function Probe() {
    state = useFileContentState({ filePath: '/README.txt', readOnly: false, markdownPreview: false, lastSaves: useState<LastSaves>(new Map()) });
    return <FileHeader {...state} showHeader filePath="/README.txt" readOnly={false} discardLabel="Discard" headerActions={null} />;
  }
  const view = () => <FileSourceProvider value={source}><Probe /></FileSourceProvider>;
  let root: ReturnType<typeof create> | undefined;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { clearTimeout, setTimeout, ...NO_DOM_CLASSES }) });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  try {
    await act(async () => { root = create(view()); });
    await act(async () => { state?.handleEditorChange('my draft'); state?.setHasUnsavedChanges(true); });
    content = { type: 'text', content: 'concurrent edit', revision: 'b'.repeat(40) };
    await act(async () => { root?.update(view()); });
    const saveButton = root?.root.findAllByType('button').find((button) => button.props.title?.includes('Save'));
    expect(saveButton).toBeDefined();
    await act(async () => { saveButton?.props.onClick(); });
    expect(savedContents).toEqual(['my draft']);
    expect(state?.latestContentRef.current).toBe('my draft');
    expect(revisions).toEqual(['a'.repeat(40)]);
    expect(state?.hasUnsavedChanges).toBe(true);
    await act(async () => { state?.handleDiscard(); });
    await act(async () => { state?.setHasUnsavedChanges(true); });
    await act(async () => { await expect(state?.handleSave('new draft')).rejects.toThrow('409 conflict'); });
    expect(revisions).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
  } finally {
    try {
      await act(async () => root?.unmount());
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
      if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  }
});


test('a newer draft remains dirty when an earlier save finishes', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let content = { type: 'text' as const, content: 'original', revision: 'a'.repeat(40) };
  const pending = Promise.withResolvers<void>();
  const saved: string[] = [];
  const revisions: Array<string | undefined> = [];
  const source: FileSource = {
    id: 'pending-save',
    useFileContent: () => ({ data: content, isLoading: false, error: null, refetch: async () => ({ data: content }) }),
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
    save: async (_path, file, revision) => { saved.push(await file.text()); revisions.push(revision); await pending.promise; content = { ...content, content: saved.at(-1) ?? '', revision: 'b'.repeat(40) }; },
  };
  let state: ReturnType<typeof useFileContentState> | undefined;
  function Probe() {
    state = useFileContentState({ filePath: '/README.txt', readOnly: false, markdownPreview: false, lastSaves: useState<LastSaves>(new Map()) });
    return null;
  }
  let root: ReturnType<typeof create> | undefined;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { clearTimeout, setTimeout, ...NO_DOM_CLASSES }) });
  try {
    await act(async () => { root = create(<FileSourceProvider value={source}><Probe /></FileSourceProvider>); });
    await act(async () => { state?.handleEditorChange('first'); state?.setHasUnsavedChanges(true); });
    const saving = state?.handleSave('first');
    await act(async () => { state?.handleEditorChange('second'); state?.setHasUnsavedChanges(true); });
    await act(async () => { pending.resolve(); await saving; });
    expect(saved).toEqual(['first']);
    expect(state?.hasUnsavedChanges).toBe(true);
    expect(state?.latestContentRef.current).toBe('second');
    expect(state?.isSaving).toBe(false);
    await act(async () => { await state?.handleSave('second'); });
    expect(revisions).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
    expect(saved).toEqual(['first', 'second']);
  } finally {
    pending.resolve();
    try { await act(async () => root?.unmount()); } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  }
});

test('a save the source sent as a suggestion: the action reads Suggest, nothing reads as saved, and the editor shows the file again', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const content = { type: 'text' as const, content: 'original', revision: 'a'.repeat(40) };
  let refetches = 0;
  let saved = 0;
  const source: FileSource = {
    id: 'suggesting',
    useFileContent: () => ({ data: content, isLoading: false, error: null, refetch: async () => { refetches++; return { data: content }; } }),
    useBinaryBlob: () => ({ blobUrl: null, blob: null, isLoading: false, error: null }),
    download: async () => undefined,
    upload: async () => undefined,
    suggests: true,
    save: async () => FILE_SAVE_SUGGESTED,
  };
  let state: ReturnType<typeof useFileContentState> | undefined;
  function Probe() {
    state = useFileContentState({ filePath: '/Config/agents/foo.yaml', readOnly: false, markdownPreview: false, lastSaves: useState<LastSaves>(new Map()), onSaved: () => { saved++; } });
    return <FileHeader {...state} showHeader filePath="/Config/agents/foo.yaml" readOnly={false} discardLabel="Discard" headerActions={null} />;
  }
  let root: ReturnType<typeof create> | undefined;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), { clearTimeout, setTimeout, ...NO_DOM_CLASSES }) });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  try {
    await act(async () => { root = create(<FileSourceProvider value={source}><Probe /></FileSourceProvider>); });
    await act(async () => { state?.handleEditorChange('my suggestion'); state?.setHasUnsavedChanges(true); });
    const buttons = root?.root.findAllByType('button') ?? [];
    const suggest = buttons.find((button) => button.props.title === 'Send as a suggestion (⌘S)');
    expect(suggest).toBeDefined();
    expect(buttons.some((button) => button.props.title === 'Save (⌘S)')).toBe(false);
    expect(suggest?.findAll((node) => node.children.includes('Suggest')).length).toBeGreaterThan(0);
    const discardKey = state?.discardKey ?? 0;
    await act(async () => { suggest?.props.onClick(); });
    expect(state?.hasUnsavedChanges).toBe(false);
    expect(state?.saveFlash).toBe(false);
    expect(state?.latestContentRef.current).toBe('original');
    expect(state?.discardKey).toBe(discardKey + 1);
    expect(refetches).toBe(0);
    expect(saved).toBe(0);
  } finally {
    try { await act(async () => root?.unmount()); } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else Reflect.deleteProperty(globalThis, 'window');
      if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  }
});
