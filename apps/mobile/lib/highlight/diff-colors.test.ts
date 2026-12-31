import { expect, mock, test } from 'bun:test';

mock.module('@/lib/utils/theme', () => ({
  THEME: { light: { success: 'green', destructive: 'red' }, dark: { success: 'dim green', destructive: 'red' } },
}));
const { colorDiffLines } = await import('./diff-colors');

const line = (content: string) => [{ content, color: 'base' }];

test('added and removed lines differ, file names and context keep their colour', () => {
  for (const scheme of ['light', 'dark'] as const) {
    const [oldName, newName, hunk, removed, added, context, empty] = colorDiffLines(
      [line('--- a/x.ts'), line('+++ b/x.ts'), line('@@ -1 +1 @@'), line('-const a'), line('+const b'), line(' same'), []],
      scheme,
    ).map((tokens) => tokens[0]?.color);
    expect([oldName, newName, hunk, context]).toEqual(['base', 'base', 'base', 'base']);
    expect(removed).not.toBe('base');
    expect(added).not.toBe('base');
    expect(added).not.toBe(removed);
    expect(empty).toBeUndefined();
  }
});
