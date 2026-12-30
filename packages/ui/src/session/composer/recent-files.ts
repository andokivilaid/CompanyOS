import { useSyncExternalStore } from 'react';

/** The last files attached in this tab, newest first. In memory: a file on the device cannot be read again after a reload. */
const MAX = 3;
let recent: readonly File[] = [];
const listeners = new Set<() => void>();
const NONE: readonly File[] = [];

const same = (a: File, b: File) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

/** The list with `files` put first, each file once. Pure. */
export function withRecent(list: readonly File[], files: readonly File[]): readonly File[] {
  const first = [...files].reverse();
  return [...first, ...list.filter((old) => !first.some((file) => same(file, old)))].slice(0, MAX);
}

export function rememberFiles(files: readonly File[]): void {
  if (files.length === 0) return;
  recent = withRecent(recent, files);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useRecentFiles = (): readonly File[] => useSyncExternalStore(subscribe, () => recent, () => NONE);
