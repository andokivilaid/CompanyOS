/**
 * A run of consecutive tool calls, collapsed to one row.
 *
 * Collapsed: `▸ Completed 7 steps`. Running: `⠋ Working · step 3: Shell`.
 * Expanded (`Enter`/`Space` on the cursor row): one `<ToolCard>` per call; a
 * shell call is its own closed row the cursor reaches with `J`/`K`.
 */

import type { ClassifiedToolPart } from '@kortix/sdk';

import { stepsLabel, summarizeSteps } from '../../../lib/turn-layout.ts';
import { glyph, theme } from '../../../theme.ts';
import { Spinner } from '../../../ui/index.ts';
import { ToolCard } from './tool-card.tsx';

export interface StepsGroupProps {
  tools: ClassifiedToolPart[];
  expanded: boolean;
  /** Draw the cursor marker — the transcript is focused and this is the row. */
  cursor: boolean;
  /** Row keys the reader has expanded: the calls inside read theirs from here. */
  openKeys: ReadonlySet<string>;
  /** The row the cursor is on, or null: it can be one of the calls inside. */
  cursorKey: string | null;
  /** This run's own row key. */
  rowKey: string;
  /** The reader clicked a header: this run's, or one of its calls'. */
  onToggle?(key: string): void;
  width: number;
}

export function StepsGroup({
  tools,
  expanded,
  cursor,
  openKeys,
  cursorKey,
  rowKey,
  onToggle,
  width,
}: StepsGroupProps) {
  const summary = summarizeSteps(tools);
  const label = stepsLabel(summary);
  const marker = cursor ? glyph.selected : ' ';
  const arrow = expanded ? glyph.expanded : glyph.collapsed;
  const failed = !summary.running && summary.failed > 0;

  return (
    <box flexDirection="column">
      <box flexDirection="row" onMouseDown={() => onToggle?.(rowKey)}>
        <text fg={theme.dim}>{marker}</text>
        {summary.running ? (
          <Spinner label={label} />
        ) : (
          <text fg={theme.dim}>{`${arrow} ${label}`}</text>
        )}
      </box>
      {expanded ? (
        <box flexDirection="column" paddingLeft={2}>
          {tools.map((tool) => (
            <ToolCard
              key={tool.id}
              tool={tool.tool}
              width={Math.max(width - 2, 10)}
              expanded={openKeys.has(tool.id)}
              cursor={cursorKey === tool.id}
              onToggle={onToggle && (() => onToggle(tool.id))}
            />
          ))}
        </box>
      ) : null}
    </box>
  );
}
