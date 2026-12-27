/**
 * A sticky URL toggle for trying a UI variant: `?<name>=1` turns it on and
 * remembers it, `?<name>=0` turns it off and forgets it, and without the
 * param the remembered value applies. Pure: `useUrlToggle` does the I/O.
 */

/** The localStorage key that remembers a toggle. */
export function urlToggleKey(name: string): string {
  return `kortix:${name}`;
}

export interface UrlToggleState {
  on: boolean;
  /** What to store: `'1'` to remember on, `null` to forget, `undefined` to leave storage as it is. */
  write: '1' | null | undefined;
}

const ON = new Set(['1', 'true', 'on']);
const OFF = new Set(['0', 'false', 'off']);

/** The toggle's state from the URL param's value and the stored value. An unknown param value is ignored. */
export function resolveUrlToggle(param: string | null | undefined, stored: string | null | undefined): UrlToggleState {
  const value = param?.trim().toLowerCase();
  if (value !== undefined && ON.has(value)) return { on: true, write: stored === '1' ? undefined : '1' };
  if (value !== undefined && OFF.has(value)) return { on: false, write: stored == null ? undefined : null };
  return { on: stored === '1', write: undefined };
}
