import React, { useCallback, useMemo } from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { SessionStatusMark } from '@/components/session/SessionStatusMark';
import { CONNECTOR_RUN, CONNECTOR_STROKE, SubsessionCountBadge, SubsessionTree, subsessionCountLabel } from '@/components/session/SessionSubsessionTree';
import { ExpandControl, StarterLabel } from '@/components/session/SessionTreeParts';
import type { ProjectSession } from '@/lib/projects/projects-client';
import { directSubsessions } from '@kortix/sdk';
import { sessionDisplayStatus, sessionDisplayTitle, sessionStatusLabel } from '@/lib/session/session-list';
import { childCountOf, sessionStarter, type SessionStarter } from '@/lib/session/session-tree';
import type { SessionNeedsYou } from '@/lib/session/needs-you';
import { cn } from '@/lib/utils/index';
import { NativeContextMenu } from '@/modules/kortix-context-menu';
import { useSessionContextMenu } from '@/components/session/use-session-actions';

/**
 * `sessionStarter`, cached per session row: a memoized row gets the same
 * object while its row is unchanged, so it skips the list's re-renders.
 */
export function useSessionStarterOf(viewerId: string | null): (session: ProjectSession) => SessionStarter {
  const cache = useMemo(() => new WeakMap<ProjectSession, SessionStarter>(), [viewerId]);
  return useCallback(
    (session: ProjectSession) => {
      let starter = cache.get(session);
      if (!starter) {
        starter = sessionStarter(session, viewerId);
        cache.set(session, starter);
      }
      return starter;
    },
    [cache, viewerId]
  );
}

// ─── Session row ─────────────────────────────────────────────────────────────

/**
 * Sub-agent connector geometry, from the row's column edge. The trunk runs
 * down the centre of the coordinator's status mark: `px-4` (16) + half the
 * 24pt mark slot (12). A sub-agent row indents so its own status mark starts
 * one elbow (`CONNECTOR_RUN`) plus a 4pt gap past the trunk, as on web.
 */
const SUB_AGENT_TRUNK_X = 16 + 12;
export const NESTED_SESSION_INDENT = SUB_AGENT_TRUNK_X + CONNECTOR_RUN + 4 - 16;

const ROW_TITLE_STYLE = { fontSize: 16, lineHeight: 22, letterSpacing: -0.15 } as const;
const ROW_RADIUS_STYLE = { borderRadius: 14, borderCurve: 'continuous' as const } as const;
const NEEDS_YOU_REASON_STYLE = { fontSize: 13, lineHeight: 17 } as const;
const ROW_HIT_SLOP = { top: 1, bottom: 1 } as const;

function ProjectSessionListItem({
  item,
  active,
  nested = false,
  subsessionCount = 0,
  needsYou,
  starter,
  childCount = 0,
  expanded = false,
  onToggleChildren,
  onPress,
  onLongPress,
}: {
  item: ProjectSession;
  /** Who started the run, under the title: shown in Shared and Automated only
   *  (in Sessions every row is the viewer's). */
  starter?: SessionStarter;
  /** Visible sub-agent sessions (`child_count`): a count and a caret toggle them. */
  childCount?: number;
  expanded?: boolean;
  onToggleChildren?: () => void;
  /** What the session waits on: a `needs-you` mark, an amber indicator dot,
   *  and a one-line reason under the title inside its normal section. */
  needsYou?: SessionNeedsYou;
  /** The session on screen: `bg-sidebar-accent` at rest and the `selected` state. */
  active: boolean;
  /** A sub-agent session, rendered indented under its coordinator with an
   *  elbow into its status mark. */
  nested?: boolean;
  /** Direct runtime sub-sessions: a count badge after the title when > 0. */
  subsessionCount?: number;
  onPress: (s: ProjectSession) => void;
  /** Opens the session actions sheet (Rename, Share, Restart, Stop, Delete). */
  onLongPress: (s: ProjectSession) => void;
}) {
  // iOS: the system context menu owns the long press (the row lifts, the
  // drawer blurs, the menu opens; owner
  // 2026-12-08), so the Pressable drops its own. Android, an old binary, and
  // a row outside ProjectScreen keep the sheet.
  const nativeMenu = useSessionContextMenu(item);
  const nativeOn = NativeContextMenu != null && nativeMenu != null;
  const menuActions = nativeOn ? nativeMenu : null;
  const title = sessionDisplayTitle(item);
  const status = sessionDisplayStatus(item, needsYou?.count ?? 0);
  const statusLabel = [
    sessionStatusLabel(status),
    needsYou?.reason,
    subsessionCount > 0 ? subsessionCountLabel(subsessionCount) : null,
    starter ? `started by ${starter.label}` : null,
  ]
    .filter(Boolean)
    .join(', ');

  const row = (
    <Pressable
      onPress={() => onPress(item)}
      onLongPress={nativeOn ? undefined : () => onLongPress(item)}
      hitSlop={ROW_HIT_SLOP}
      accessibilityRole="button"
      accessibilityLabel={
        nested ? `${title}, sub-agent session, ${statusLabel}` : `${title}, ${statusLabel}`
      }
      // The native menu has no screen-reader long press: its actions are the
      // row's named actions instead (VoiceOver's Actions rotor), and a double
      // tap (`activate`) still opens the session.
      accessibilityHint={nativeOn ? undefined : 'Long press for session actions'}
      accessibilityActions={menuActions ? [{ name: 'activate' }, ...menuActions.accessibilityActions] : undefined}
      onAccessibilityAction={
        menuActions
          ? (event) => {
              const name = event.nativeEvent.actionName;
              if (name === 'activate') onPress(item);
              else menuActions.runAccessibilityAction(name);
            }
          : undefined
      }
      accessibilityState={{ selected: active }}
      style={nested && !nativeOn ? [ROW_RADIUS_STYLE, { marginLeft: NESTED_SESSION_INDENT }] : ROW_RADIUS_STYLE}
      className={cn(
        'min-h-11 flex-row items-center gap-3.5 px-4 py-2.5 active:bg-sidebar-accent',
        active && 'bg-sidebar-accent'
      )}>
      {nested && (
        // Elbow: down from the row's top, curving right into its status mark.
        <View
          pointerEvents="none"
          className="absolute rounded-bl-md border-border"
          style={{
            top: 0,
            bottom: '50%',
            left: SUB_AGENT_TRUNK_X - NESTED_SESSION_INDENT - CONNECTOR_STROKE / 2,
            width: CONNECTOR_RUN + CONNECTOR_STROKE / 2,
            borderLeftWidth: CONNECTOR_STROKE,
            borderBottomWidth: CONNECTOR_STROKE,
          }}
        />
      )}
      <View className="w-6 shrink-0 items-center">
        <SessionStatusMark status={status} waitingOn={needsYou?.waitingOn} />
      </View>
      {needsYou || starter ? (
        <View className="min-w-0 flex-1">
          <Text
            className="font-roobert-medium text-foreground"
            style={ROW_TITLE_STYLE}
            maxFontSizeMultiplier={1.3}
            numberOfLines={1}>
            {title}
          </Text>
          {needsYou ? (
            <Text variant="muted" style={NEEDS_YOU_REASON_STYLE} maxFontSizeMultiplier={1.25} numberOfLines={1}>
              {needsYou.reason}
            </Text>
          ) : starter ? (
            <StarterLabel starter={starter} />
          ) : null}
        </View>
      ) : (
        <Text
          className="flex-1 font-roobert-medium text-foreground"
          style={ROW_TITLE_STYLE}
          maxFontSizeMultiplier={1.3}
          numberOfLines={1}>
          {title}
        </Text>
      )}
      {needsYou ? (
        <View
          pointerEvents="none"
          accessible={false}
          testID="session-needs-you-dot"
          className="h-2 w-2 shrink-0 rounded-full bg-kortix-orange"
        />
      ) : null}
      {/* One count per row. The expand control counts what it opens, the
          spawned sessions; sub-sessions always show below the row, and their
          badge shows only when there is no control. */}
      {childCount > 0 && onToggleChildren ? (
        <ExpandControl count={childCount} expanded={expanded} onToggle={onToggleChildren} title={title} />
      ) : (
        <SubsessionCountBadge count={subsessionCount} />
      )}
    </Pressable>
  );
  if (!nativeOn || !NativeContextMenu) return row;
  // The indent moves onto the wrapper, so the lifted preview is the row
  // itself (14pt continuous corners), not the empty indent beside it.
  return (
    <NativeContextMenu
      actions={nativeMenu.actions}
      previewCornerRadius={14}
      onPressAction={nativeMenu.onPressAction}
      style={nested ? { marginLeft: NESTED_SESSION_INDENT } : undefined}>
      {row}
    </NativeContextMenu>
  );
}

/**
 * Sub-session tree geometry, from the row's column edge. The trunk runs down
 * the centre of the row's status mark: `px-4` (16) + half the 24pt mark slot
 * (12). Each sub-session title starts on the row's title edge: `px-4` + the
 * 24pt slot + `gap-3.5` (14). A nested row adds its indent to both.
 */
const NESTED_LEAD = NESTED_SESSION_INDENT;
const TRUNK_X_TOP_LEVEL = 16 + 12;
const TEXT_X_TOP_LEVEL = 16 + 24 + 14;

/**
 * A session row plus its direct runtime sub-sessions under it, always
 * (web's `renderSessionNode` shows them for the open session only; the
 * owner wants them on every row, 2026-09-26). The row keeps its `bg-accent`
 * only while the thread shows its root; while a sub-session shows, that
 * sub-session's row carries it instead. Memoized: the drawer re-renders on
 * each open, close, and poll, and an unchanged row skips it.
 */
export const DrawerSessionNode = React.memo(function DrawerSessionNode({
  session,
  shown,
  activeRuntimeId,
  nested = false,
  trunkBelow = false,
  needsYou,
  starter,
  expanded = false,
  onToggleChildren,
  onPress,
  onLongPress,
  onPressSubsession,
}: {
  session: ProjectSession;
  starter?: SessionStarter;
  /** The parent's children show under it (`SessionChildren`). */
  expanded?: boolean;
  onToggleChildren?: (session: ProjectSession) => void;
  /** This is the project session on screen (thread or connecting). */
  shown: boolean;
  /** The runtime session id the thread shows; null while no thread is on screen. */
  activeRuntimeId: string | null;
  nested?: boolean;
  /** A later sibling sub-agent follows: the trunk runs through this whole node. */
  trunkBelow?: boolean;
  needsYou?: SessionNeedsYou;
  onPress: (s: ProjectSession) => void;
  onLongPress: (s: ProjectSession) => void;
  onPressSubsession: (parent: ProjectSession, childId: string) => void;
}) {
  const subsessions = useMemo(() => directSubsessions(session), [session]);
  const subsessionActive = shown && subsessions.some((child) => child.id === activeRuntimeId);
  const handlePressSubsession = useCallback(
    (childId: string) => onPressSubsession(session, childId),
    [onPressSubsession, session]
  );
  const handleToggleChildren = useCallback(
    () => onToggleChildren?.(session),
    [onToggleChildren, session]
  );
  return (
    <View>
      {trunkBelow ? (
        <View
          pointerEvents="none"
          className="absolute border-border"
          style={{
            top: 0,
            bottom: 0,
            left: SUB_AGENT_TRUNK_X - CONNECTOR_STROKE / 2,
            borderLeftWidth: CONNECTOR_STROKE,
          }}
        />
      ) : null}
      <ProjectSessionListItem
        item={session}
        active={shown && !subsessionActive}
        nested={nested}
        subsessionCount={subsessions.length}
        needsYou={needsYou}
        starter={starter}
        childCount={childCountOf(session)}
        expanded={expanded}
        onToggleChildren={onToggleChildren ? handleToggleChildren : undefined}
        onPress={onPress}
        onLongPress={onLongPress}
      />
      {subsessions.length > 0 ? (
        <SubsessionTree
          parentId={session.session_id}
          subsessions={subsessions}
          parentTitle={sessionDisplayTitle(session)}
          activeRuntimeId={shown ? activeRuntimeId : null}
          trunkX={TRUNK_X_TOP_LEVEL + (nested ? NESTED_LEAD : 0)}
          textX={TEXT_X_TOP_LEVEL + (nested ? NESTED_LEAD : 0)}
          onPressSubsession={handlePressSubsession}
        />
      ) : null}
    </View>
  );
});
