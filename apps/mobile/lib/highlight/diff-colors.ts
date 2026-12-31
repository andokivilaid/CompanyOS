import { THEME } from '@/lib/utils/theme';
import type { CodeLine, CodeScheme } from './shiki';

const DARK_ADDED = '#4ade80';

/**
 * A `diff` block's added lines in green and removed lines in red. The two code
 * themes have no colour for them, so every line of a diff read the same.
 */
export function colorDiffLines(lines: CodeLine[], scheme: CodeScheme): CodeLine[] {
  const added = scheme === 'dark' ? DARK_ADDED : THEME.light.success;
  const removed = THEME[scheme].destructive;
  return lines.map((line) => {
    const text = line.map((token) => token.content).join('');
    if (/^(\+\+\+|---)( |$)/.test(text)) return line;
    const color = text[0] === '+' ? added : text[0] === '-' ? removed : null;
    return color ? line.map((token) => ({ ...token, color })) : line;
  });
}
