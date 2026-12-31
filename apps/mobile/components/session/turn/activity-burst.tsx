/**
 * One burst's row (`Working ›`, `Worked ›`): the shared `LedgerLine`, no icon
 * and no step count. Tapping opens the activity sheet.
 */

import { memo, useCallback, useEffect, useMemo } from 'react';
import { Pressable } from 'react-native';
import { sessionLogBurstWorkLabel, type SessionLogBlock } from '@kortix/sdk';
import { CaretRightIcon } from '@/lib/icons';
import { burstView, samePartsList } from '@/lib/session/activity';
import { ownsBurst } from '@/lib/session/activity-sheet';
import { useActivitySheetStore } from '@/lib/session/activity-sheet-store';
import type { PermissionReply } from '@/components/session/tool/tool-part-renderer';
import type { ActivityContextValue } from '@/lib/session/activity-sheet-store';
import { LedgerLine } from './ledger-line';

interface ActivityBurstProps {
  segment: { kind: 'burst'; blocks: SessionLogBlock[] };
  /** The owning turn is still working (web `working`). */
  turnLive: boolean;
  /** Last segment in the turn — stays running across SSE gaps between tool calls. */
  isTrailing?: boolean;
  sessionId?: string;
  onOpenFile?: (path: string) => void;
  toDisplayPath?: (path: string) => string;
  onPermissionReply?: (requestId: string, reply: PermissionReply) => void;
  /** In a turn's work half (an opened agent-run fold): the line names the work (`sessionLogBurstWorkLabel`), not just "Worked". */
  inFold?: boolean;
}

function ActivityBurstImpl({
  segment,
  turnLive,
  isTrailing = false,
  sessionId,
  onOpenFile,
  toDisplayPath,
  onPermissionReply,
  inFold = false,
}: ActivityBurstProps) {
  const { blocks } = segment;
  const view = useMemo(() => burstView(blocks, turnLive, isTrailing), [blocks, turnLive, isTrailing]);
  const ownsSheet = useActivitySheetStore((state) => state.sheet !== null && ownsBurst(state.sheet.blockIds, blocks));

  const context = useMemo<ActivityContextValue>(
    () => ({ sessionId, turnLive, onOpenFile, toDisplayPath, onPermissionReply }),
    [sessionId, turnLive, onOpenFile, toDisplayPath, onPermissionReply],
  );

  useEffect(() => {
    if (ownsSheet) useActivitySheetStore.getState().sync(blocks, view, context);
  }, [ownsSheet, blocks, view, context]);

  const openSheet = useCallback(() => useActivitySheetStore.getState().show(blocks, view, context), [blocks, view, context]);

  const title = useMemo(() => (view.running ? 'Working' : inFold ? sessionLogBurstWorkLabel(blocks) : 'Worked'), [inFold, view.running, blocks]);

  if (view.hidden) return null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint="Opens the activity"
      hitSlop={BURST_HIT_SLOP}
      onPress={openSheet}
      className="active:opacity-60"
    >
      <LedgerLine caret={CaretRightIcon} text={title} running={view.running} />
    </Pressable>
  );
}

/** Expands the 20pt summary row to a >=44pt vertical touch target. */
const BURST_HIT_SLOP = { top: 12, bottom: 12 } as const;

/** `segment.blocks` is a fresh array per frame while a turn streams — compare element-wise. */
export const ActivityBurst = memo(
  ActivityBurstImpl,
  (a, b) =>
    a.turnLive === b.turnLive &&
    a.isTrailing === b.isTrailing &&
    a.sessionId === b.sessionId &&
    a.onOpenFile === b.onOpenFile &&
    a.toDisplayPath === b.toDisplayPath &&
    a.onPermissionReply === b.onPermissionReply &&
    a.inFold === b.inFold &&
    samePartsList(a.segment.blocks, b.segment.blocks),
);
ActivityBurst.displayName = 'ActivityBurst';
