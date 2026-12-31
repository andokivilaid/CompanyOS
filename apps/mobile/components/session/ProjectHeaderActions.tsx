/**
 * ProjectHeaderActions — the right end of the floating header on project home,
 * in a thread, and on a connecting session: the agent pill (`children`), and
 * optionally a `···` button after it. The thread's change request button
 * (`changeRequests`) joins the `···` in one button group (Jay, 2026-12-24).
 *
 * The `···` button opened the project sheet (`CustomizeSheet`), which is
 * deleted (COR-123/COR-160 Task 3). Project home and the connecting state
 * pass no `onOpenMore`, so it never renders there. The thread's is back
 * (COR-140 Task 5): `ProjectScreen` passes `onOpenMore` for the open thread's
 * project session, opening `SessionActionsSheet`.
 *
 * Share has no header button (Jay, 2026-09-27): it is a row in that sheet.
 *
 * `onOpenPanel` puts the panel button before the `···` (KRTX-6249): the
 * session's previews and files (`SessionPanelSheet`), web's right side panel.
 * With the change request button between them, all three are one group.
 *
 * `-mr-2.5` mirrors `MenuButton`'s `-ml-2.5`: the last control's right edge
 * sits on the page's 16pt padding edge. When the `···` button is absent, the
 * pill itself must hold that edge — callers pass `edge={false}` on the pill
 * only when `onOpenMore` is also passed.
 *
 * On iOS 26+ the `···` button sits on a Liquid Glass circle, like the
 * hamburger across the row (`MenuButton glass`; Jay, 2026-10-20), and drops the
 * `-mr-2.5` pull so the visible circle sits on the padding edge. Android and
 * older iOS keep the plain ghost button.
 *
 * iOS with the native menu module (owner, 2026-12-08): the `···` is a system pull-down menu (`NativeMenuButton`) on the same
 * glass circle, not the sheet. Its items are the session menu
 * (`sessionMenuSections`: Pin · Rename · Share · Archive, the thread's work,
 * Restart · Stop, then Delete alone in red), read from ProjectScreen's
 * `SessionActionsProvider` for the open thread's row. Outside that provider,
 * on Android, and on a binary without `ExpoUI`, `onOpenMore` opens the sheet.
 */
import * as React from 'react';
import { Keyboard, StyleSheet, View } from 'react-native';

import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, LiquidGlass, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { NATIVE_MENU_AVAILABLE, NativeMenuButton, type NativeMenuItem, type SFSymbol } from '@/components/kortix/native-menu-button';
import { useSessionActionsContext, useSessionMenuSnapshot } from '@/components/session/use-session-actions';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { AppWindowIcon, DotsThreeIcon } from '@/lib/icons';

interface ProjectHeaderActionsProps {
  /** Omit to hide the `···` button. */
  onOpenMore?: () => void;
  /** Opens the session's previews and files. Omit to hide the panel button. */
  onOpenPanel?: () => void;
  /** The thread's `SessionChangeRequestsButton`, in one group with the `···`. Absent: no change requests. */
  changeRequests?: React.ReactNode;
  /** Controls before the `···` (the thread's `SubAgentHeaderChip`). */
  children?: React.ReactNode;
}

export function ProjectHeaderActions({ onOpenMore, onOpenPanel, changeRequests, children }: ProjectHeaderActionsProps) {
  const glassy = useLiquidGlassAvailable();
  const nativeItems = useNativeSessionMenu(!!onOpenMore);
  const buttonRadius = HEADER_BUTTON_PT / 2;
  const openMore = () => {
    Keyboard.dismiss();
    onOpenMore?.();
  };
  const panelButton = onOpenPanel ? (
    <Button
      variant="ghost"
      size={HEADER_BUTTON_SIZE}
      className="rounded-full"
      onPress={() => {
        Keyboard.dismiss();
        haptics.tap();
        onOpenPanel();
      }}
      accessibilityLabel="Previews and files"
      hitSlop={{ top: 10, bottom: 10 }}>
      <Icon as={AppWindowIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
    </Button>
  ) : null;
  if (panelButton || changeRequests) {
    return (
      <View className="shrink flex-row items-center gap-2" style={{ minHeight: HEADER_BUTTON_PT }}>
        {children}
        {/* The glass lies behind the buttons, not around them: iOS grows a
            menu out of the glass that encloses its button, which would take
            the buttons beside it with it. */}
        <View className={glassy ? 'flex-row items-center' : 'flex-row items-center rounded-full bg-secondary'}>
          {glassy ? (
            <LiquidGlass radius={buttonRadius} interactive={false} style={StyleSheet.absoluteFill}>
              {null}
            </LiquidGlass>
          ) : null}
          {panelButton}
          {changeRequests}
          {nativeItems ? (
            <NativeMenuButton
              systemImage="ellipsis"
              accessibilityLabel="Session actions"
              items={nativeItems}
              size={HEADER_BUTTON_PT}
              iconSize={HEADER_ICON_SIZE}
            />
          ) : onOpenMore ? (
            <Button
              variant="ghost"
              size={HEADER_BUTTON_SIZE}
              className="rounded-full"
              onPress={openMore}
              accessibilityLabel="Session actions"
              hitSlop={{ top: 10, bottom: 10, left: 0, right: 10 }}>
              <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
            </Button>
          ) : null}
        </View>
      </View>
    );
  }
  return (
    <View
      className="shrink flex-row items-center gap-2"
      style={{ minHeight: HEADER_BUTTON_PT }}>
      {children}
      {nativeItems ? (
        // One 44pt Liquid Glass capsule centered around the 22pt menu glyph.
        <View
          className={glassy ? undefined : '-mr-2.5'}
          style={{ height: HEADER_BUTTON_PT, justifyContent: 'center', alignItems: 'center' }}>
          <GlassButtons shared radius={buttonRadius}>
            <NativeMenuButton
              systemImage="ellipsis"
              accessibilityLabel="Session actions"
              items={nativeItems}
              size={HEADER_BUTTON_PT}
              iconSize={HEADER_ICON_SIZE}
            />
          </GlassButtons>
        </View>
      ) : onOpenMore ? (
        <GlassButtons radius={buttonRadius}>
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className={glassy ? 'rounded-full' : '-mr-2.5 rounded-full bg-background'}
            onPress={openMore}
            accessibilityLabel="Session actions"
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
            <Icon as={DotsThreeIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
          </Button>
        </GlassButtons>
      ) : null}
    </View>
  );
}

/** The open thread's session menu as `NativeMenuButton` sections; `null` keeps the sheet. */
function useNativeSessionMenu(enabled: boolean): NativeMenuItem[] | null {
  const ctx = useSessionActionsContext();
  // The header shows the open thread: it follows every change of its state.
  const snapshot = useSessionMenuSnapshot(ctx);
  const session = snapshot?.activeSession ?? null;
  const live = snapshot?.live ?? null;
  const menuFor = ctx?.menuFor;
  const run = ctx?.run;
  return React.useMemo(() => {
    if (!enabled || !NATIVE_MENU_AVAILABLE || !session || !menuFor || !run) return null;
    return menuFor(session, live).map((section) => ({
      type: 'section' as const,
      items: section.map((item) => ({
        type: 'action' as const,
        title: item.title,
        // A file count, or why the row is disabled ("No changes", "Working").
        subtitle: item.subtitle,
        // `sessionMenuSections` names SF Symbols as plain strings.
        systemImage: item.systemImage as SFSymbol,
        destructive: item.destructive,
        disabled: item.disabled,
        onPress: () => {
          Keyboard.dismiss();
          run(session, item.id);
        },
      })),
    }));
  }, [enabled, session, live, menuFor, run]);
}
