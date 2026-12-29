/** Shortcut keys as this computer's system writes them: `⌘` on a Mac, `Ctrl` everywhere else. */

export function isApplePlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
}

const APPLE: Readonly<Record<string, string>> = { mod: '⌘', alt: '⌥', shift: '⇧', ctrl: '⌃', enter: '↵' };
const OTHER: Readonly<Record<string, string>> = { mod: 'Ctrl', alt: 'Alt', shift: 'Shift', ctrl: 'Ctrl', enter: 'Enter' };

/** `['mod', 'shift', 'F']` as key caps: `⇧ ⌘ F`, or `Ctrl Shift F`. A Mac puts ⌘ last of the modifiers. Pure. */
export function keyCaps(keys: readonly string[], apple: boolean = isApplePlatform()): string[] {
  const names = apple ? APPLE : OTHER;
  const order = apple ? ['ctrl', 'alt', 'shift', 'mod'] : ['mod', 'ctrl', 'alt', 'shift'];
  const modifiers = order.filter((key) => keys.includes(key));
  const rest = keys.filter((key) => !order.includes(key));
  return [...modifiers, ...rest].map((key) => names[key] ?? key);
}

/** The key caps on one line, for a menu row: `⇧⌘F`, or `Ctrl+Shift+F`. */
export function keyLabel(keys: readonly string[], apple: boolean = isApplePlatform()): string {
  return keyCaps(keys, apple).join(apple ? '' : '+');
}
