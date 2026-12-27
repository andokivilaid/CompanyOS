import type { XlsxViewerController } from '@extend-ai/react-xlsx';
import { afterEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

/**
 * Save in the shared workbook viewer (KRTX-5748). Extend's controller is faked: an edit is what the real one
 * does to it, a higher `revision`. Given `onSave`, the grid opens editable, Save turns on once the revision
 * moves past the loaded one, hands the grid's `.xlsx` bytes to `onSave`, and is off again once that resolves.
 * A failed save keeps the edits unsaved. Without `onSave`, or when Extend forces read-only, there is no Save.
 */
const host = (name: string) =>
  function Collaborator({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement(name, props, children);
  };
for (const [path, names] of Object.entries({
  '../../../primitives/button': ['Button'],
  '../../../primitives/popover': ['Popover', 'PopoverContent', 'PopoverTrigger'],
  '../../../primitives/separator': ['Separator'],
  '../../../primitives/tabs': ['Tabs', 'TabsList', 'TabsTrigger'],
  '../../../primitives/dropdown-menu': [
    'DropdownMenu',
    'DropdownMenuContent',
    'DropdownMenuItem',
    'DropdownMenuRadioGroup',
    'DropdownMenuRadioItem',
    'DropdownMenuTrigger',
  ],
  '../shared/select-compat': ['Select', 'SelectContent', 'SelectItem', 'SelectTrigger', 'SelectValue'],
  '../shared/scroll-area-compat': ['ScrollArea'],
  '../shared/viewer-copy-menu': ['ViewerCopyMenu'],
  '../shared/viewer-find': ['ViewerFind'],
}))
  mock.module(path, () => Object.fromEntries(names.map((name) => [name, host(name)])));
mock.module('../../../primitives/tooltip', () => ({
  ...Object.fromEntries(['Tooltip', 'TooltipContent', 'TooltipTrigger', 'TooltipProvider'].map((name) => [name, host(name)])),
  useInTooltipGroup: () => true,
}));
mock.module('../../../i18n', () => ({
  useTranslations: () => Object.assign((s: string) => s, { raw: (s: string) => s }),
}));

const SAVE = 'i18nComplete.text1509f561f241';
type Fake = Pick<XlsxViewerController, 'revision' | 'readOnly' | 'isLoading' | 'error' | 'getXlsxBytes'> & {
  sheets: unknown[];
};
let fake: Fake;
const listeners = new Set<() => void>();
const options: Array<{ readOnly?: boolean }> = [];
/** Change the fake controller the way Extend would (an edit, a forced read-only), and re-render. */
function change(next: Partial<Fake>) {
  fake = { ...fake, ...next };
  for (const listener of listeners) listener();
}
function useFake() {
  return React.useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => fake,
  );
}
const SHEET = { name: 'Sheet1', workbookSheetIndex: 0, minUsedRow: 0, maxUsedRow: 0, minUsedCol: 0, maxUsedCol: 0 };
mock.module('@extend-ai/react-xlsx', () => ({
  setWasmSource() {},
  useXlsxViewerController: (opts: { readOnly?: boolean }) => {
    options.push(opts);
    return useFake();
  },
  useXlsxViewer: () => ({ ...useFake(), activeSheetIndex: 0, setActiveSheetIndex() {}, clearSelection() {}, selectCell() {} }),
  useXlsxViewerZoom: () => ({ zoomScale: 100, setZoomScale() {}, canZoomIn: true, canZoomOut: true, zoomIn() {}, zoomOut() {} }),
  useXlsxViewerThumbnails: () => ({ thumbnails: [] }),
  XlsxViewer: host('grid'),
  XlsxViewerProvider: host('provider'),
}));

const { XlsxViewerPreview } = await import('./xlsx-viewer');

const BYTES = new Uint8Array([80, 75, 3, 4, 9]);
let view: ReactTestRenderer | null = null;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
afterEach(async () => {
  const mounted = view;
  if (mounted) await act(async () => mounted.unmount());
  view = null;
  if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

/** The window listeners the viewer added: the Cmd+S shortcut is one. */
let keyListeners: Array<{ type: string; listener: (event: unknown) => void }> = [];
function pressSave() {
  let prevented = false;
  const event = { key: 's', metaKey: true, ctrlKey: false, preventDefault: () => (prevented = true) };
  for (const { type, listener } of keyListeners) if (type === 'keydown') listener(event);
  return prevented;
}

async function open(props: Partial<React.ComponentProps<typeof XlsxViewerPreview>> = {}) {
  keyListeners = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://localhost' },
      addEventListener: (type: string, listener: (event: unknown) => void) => keyListeners.push({ type, listener }),
      removeEventListener: (type: string, listener: (event: unknown) => void) => {
        keyListeners = keyListeners.filter((l) => l.type !== type || l.listener !== listener);
      },
      setTimeout,
      clearTimeout,
    },
  });
  options.length = 0;
  fake = { revision: 3, readOnly: !props.onSave, isLoading: false, error: null, sheets: [SHEET], getXlsxBytes: async () => BYTES };
  await act(async () => {
    view = create(
      <XlsxViewerPreview
        workbook={new Blob([BYTES])}
        fileName="budget.xlsx"
        isDark={false}
        onIsDarkChange={() => {}}
        showUpload={false}
        showDownload={false}
        {...props}
      />,
    );
  });
  await act(async () => new Promise((r) => setTimeout(r, 0)));
}
// The mocked collaborators render as host elements named by a string.
const byHost = (name: string) => view?.root.findAll((n) => n.type === name) ?? [];
const saveButton = () => byHost('Button').find((n) => n.findAll((c) => c.children.includes(SAVE)).length > 0);
const grid = () => byHost('grid')[0];
function shownSave() {
  const button = saveButton();
  if (!button) throw new Error('No Save button');
  return button;
}

describe('workbook Save', () => {
  test('read-only without onSave: no Save, and the grid takes no edits', async () => {
    await open();
    expect(options.at(-1)?.readOnly).toBe(true);
    expect(grid().props.readOnly).toBe(true);
    expect(saveButton()).toBeUndefined();
    // The read-only canvas grid, in our scroller, with the Copy menu a canvas needs.
    expect(grid().props.experimentalCanvas).toBe(true);
    expect(grid().props.renderScroller).toBeFunction();
    expect(byHost('ViewerCopyMenu')).toHaveLength(1);
  });

  test("an editable grid is Extend's own: DOM grid, its scroller (the cell editor takes focus) and its menu", async () => {
    await open({ onSave: async () => undefined });
    expect(grid().props.experimentalCanvas).toBe(false);
    expect(grid().props.renderScroller).toBeUndefined();
    expect(byHost('ViewerCopyMenu')).toHaveLength(0);
  });

  test('an edit turns Save on; Save writes the grid bytes and turns it off', async () => {
    const saved: Uint8Array[] = [];
    const unsaved: boolean[] = [];
    await open({ onSave: async (bytes) => void saved.push(bytes), onUnsavedChange: (u) => unsaved.push(u) });
    expect(options.at(-1)?.readOnly).toBe(false);
    expect(grid().props.readOnly).toBe(false);
    expect(shownSave().props.disabled).toBe(true);

    await act(async () => change({ revision: 4 }));
    expect(shownSave().props.disabled).toBe(false);
    expect(unsaved.at(-1)).toBe(true);

    await act(async () => shownSave().props.onClick());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(saved).toEqual([BYTES]);
    expect(shownSave().props.disabled).toBe(true);
    expect(unsaved.at(-1)).toBe(false);
  });

  test('a failed save keeps the edits unsaved for the next Save', async () => {
    let attempts = 0;
    await open({
      onSave: async () => {
        attempts += 1;
        throw new Error('disk full');
      },
    });
    await act(async () => change({ revision: 7 }));
    await act(async () => shownSave().props.onClick());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(attempts).toBe(1);
    expect(shownSave().props.disabled).toBe(false);
  });

  test('a workbook Extend forces read-only (too large to edit) shows no Save', async () => {
    await open({ onSave: async () => undefined });
    await act(async () => change({ readOnly: true }));
    expect(saveButton()).toBeUndefined();
    expect(grid().props.readOnly).toBe(true);
  });

  test('a workbook that failed to load offers no Save', async () => {
    await open({ onSave: async () => undefined });
    await act(async () => change({ error: new Error('not a workbook'), sheets: [] }));
    expect(saveButton()).toBeUndefined();
  });

  test('Cmd+S saves the grid once', async () => {
    const saved: Uint8Array[] = [];
    await open({ onSave: async (bytes) => void saved.push(bytes) });
    await act(async () => change({ revision: 9 }));
    let prevented = false;
    await act(async () => {
      prevented = pressSave();
    });
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(prevented).toBe(true);
    expect(saved).toEqual([BYTES]);
  });
});
