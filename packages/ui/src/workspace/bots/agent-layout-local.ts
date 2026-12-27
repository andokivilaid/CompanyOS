'use client';

/**
 * Where this browser keeps a person's arrangement of the Agents list, per
 * workspace (localStorage): their sections (`agent-groups.ts`) and pins
 * (`bot-pins.ts`). The list paints from here at once; `agent-layout-sync.ts`
 * keeps it equal to the person's copy on the server.
 */

// replica-local: this tab's listeners; other tabs arrive through the `storage` event.
const listeners = new Set<() => void>();
/** What this tab last wrote, for a browser that refuses storage. */
const unsaved = new Map<string, string>();

export function subscribeLayout(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function notifyLayout() {
  listeners.forEach((listener) => listener());
}

export function readLayoutKey(key: string): string | null {
  try {
    return unsaved.get(key) ?? localStorage.getItem(key);
  } catch {
    return unsaved.get(key) ?? null;
  }
}

export function writeLayoutKey(key: string, raw: string) {
  try {
    localStorage.setItem(key, raw);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, raw);
  }
  notifyLayout();
}

/** What this browser knows of the server copy. */
export interface LayoutMark {
  /** Whose arrangement this is. */
  owner?: string;
  /** The `updated_at` of the server copy it last equalled. */
  base?: string;
  /** When the person last changed something the server does not have yet (ms). */
  dirtyAt?: number;
}

const markKey = (projectId: string) => `kortix:agent-layout-sync:v1:${projectId}`;

export function readLayoutMark(projectId: string): LayoutMark {
  try {
    const value = JSON.parse(readLayoutKey(markKey(projectId)) ?? '{}') as Partial<LayoutMark> | null;
    return {
      ...(typeof value?.owner === 'string' ? { owner: value.owner } : {}),
      ...(typeof value?.base === 'string' ? { base: value.base } : {}),
      ...(typeof value?.dirtyAt === 'number' ? { dirtyAt: value.dirtyAt } : {}),
    };
  } catch {
    return {};
  }
}

export function writeLayoutMark(projectId: string, mark: LayoutMark) {
  writeLayoutKey(markKey(projectId), JSON.stringify(mark));
}

// replica-local: the sync of each open workspace in this tab.
const editListeners = new Set<(projectId: string, apply: () => void) => void>();

export function onLayoutEdit(listener: (projectId: string, apply: () => void) => void) {
  editListeners.add(listener);
  return () => void editListeners.delete(listener);
}

/**
 * The person changed their sections or pins, and this browser has it. `apply`
 * makes the same change again, on whatever this browser holds then: the sync
 * puts it on a newer server copy. It must give the same result when the change
 * is already there.
 */
export function layoutEdited(projectId: string, apply: () => void) {
  writeLayoutMark(projectId, { ...readLayoutMark(projectId), dirtyAt: Date.now() });
  editListeners.forEach((listener) => listener(projectId, apply));
}
