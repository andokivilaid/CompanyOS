/**
 * ProjectHeaderActions — the right end of the floating header on project home,
 * in a thread, and on a connecting session: the agent pill (`children`), and
 * optionally a `···` button after it.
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
 * On iOS 26 the two share one glass capsule.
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
import { Keyboard, View } from 'react-native';

import { HEADER_BUTTON_SIZE, HEADER_ICON_SIZE } from '@/components/kortix/header-button';
import { GlassButtons, LIQUID_GLASS_AVAILABLE } from '@/components/kortix/liquid-glass';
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
  /** Controls before the `···` (the thread's `SubAgentHeaderChip`). */
  children?: React.ReactNode;
}

export function ProjectHeaderActions({ onOpenMore, onOpenPanel, children }: ProjectHeaderActionsProps) {
  const nativeItems = useNativeSessionMenu(!!onOpenMore);
  const panelButton = onOpenPanel ? (
    <Button
      variant="ghost"
      size={HEADER_BUTTON_SIZE}
      className={LIQUID_GLASS_AVAILABLE ? 'rounded-full' : 'rounded-full bg-background'}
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
  return (
    <View className="shrink flex-row items-center">
      {children}
      {nativeItems ? (
        // One glass capsule around the 44pt glyphs.
        <View className={LIQUID_GLASS_AVAILABLE ? undefined : '-mr-2.5'}>
          <GlassButtons shared>
            {panelButton}
            <NativeMenuButton systemImage="ellipsis" accessibilityLabel="Session actions" items={nativeItems} />
          </GlassButtons>
        </View>
      ) : onOpenMore ? (
        <GlassButtons shared>
          {panelButton}
          <Button
            variant="ghost"
            size={HEADER_BUTTON_SIZE}
            className={LIQUID_GLASS_AVAILABLE ? 'rounded-full' : '-mr-2.5 rounded-full bg-background'}
            onPress={() => {
              Keyboard.dismiss();
              onOpenMore();
            }}
            accessibilityLabel="Session actions"
            // Beside the panel button its touch area stops at its own edge.
            hitSlop={{ top: 10, bottom: 10, left: panelButton ? 0 : 10, right: 10 }}>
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
