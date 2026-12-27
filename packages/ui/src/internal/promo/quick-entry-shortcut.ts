/** Quick Entry's default shortcut on this visitor's computer. No-break spaces keep the keys on one line. */
export function quickEntryShortcut(platform = typeof navigator === 'undefined' ? '' : navigator.platform): string {
  return /Mac|iPhone|iPad/.test(platform) ? '⌘\u00a0⇧\u00a0Space' : 'Ctrl+Shift+Space';
}
