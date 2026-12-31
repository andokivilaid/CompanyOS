/**
 * Whether the working turn's row is on screen, from the list's last report.
 *
 * React Native reports only when the viewable POSITIONS change. A row that gets
 * another key at the same position is never reported again, so a row counts as
 * on screen by its list key or by its position.
 */

export interface ViewableReport {
  keys: ReadonlySet<string>;
  indices: ReadonlySet<number>;
}

export function viewableReport(items: readonly { key: string; index?: number | null }[]): ViewableReport {
  const keys = new Set<string>();
  const indices = new Set<number>();
  for (const item of items) {
    keys.add(item.key);
    if (item.index != null) indices.add(item.index);
  }
  return { keys, indices };
}

/** Before the first report, and with no working row, nothing is known to be off screen. */
export function rowOnScreen(report: ViewableReport | null, key: string | null, index: number): boolean {
  return report === null || key === null || report.keys.has(key) || report.indices.has(index);
}
