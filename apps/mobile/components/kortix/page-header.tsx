/**
 * PageHeader — the header of every project tool page (Agents, Skills,
 * Schedules, Review, Secrets, Channels, Terminal, …).
 *
 * One row, three equal-width columns (Jay, 2026-09-22):
 *
 *   hamburger / back      Title, centred            actions · + · ···
 *
 * The left and right columns are each `flex-1`, so they take equal width
 * regardless of how many buttons either one holds; the title sits between
 * them and is centred in the column that remains, which is centred in the
 * row. A string title renders as `Text variant="h3"`, centred and truncated
 * to one line. A node title (an inline-editable field, a search input) is
 * rendered as passed and keeps whatever layout it already declares — it now
 * has a column's worth of width, not the whole row, so a wide custom title
 * truncates sooner than it used to.
 *
 * Before 2026-09-22 this was two rows — a control row of buttons, then a
 * full-width title row below it, left-aligned to the hamburger. That
 * `pageChrome` doc reference is now history; the layout below is the current
 * shape, not the size of an older Sessions-page title row.
 *
 * `onAdd` puts the page's one create action in the right column, before
 * `···`. Every control is a `HEADER_BUTTON_SIZE` ghost button (44pt iOS, 40pt Android); the first and the last
 * sit on the 16pt padding edge (`-ml-2.5` on the hamburger, `-mr-2.5` on the
 * last button), like the floating header.
 *
 * iOS 26+ (Jay, 2026-10-20): the right column's buttons (`rightActions` and
 * `+`) share one Liquid Glass capsule, a button group (a circle for one
 * button, a pill for two or more), on the 16pt edge with no `-mr-2.5` pull.
 * The hamburger is its own glass circle (`MenuButton`). Android and older iOS
 * keep the plain ghost buttons.
 *
 * Project pages show the hamburger: the project drawer opens from every
 * project page (see ProjectRoutes) (Jay, 2026-09-22). One exception: a
 * pushed sub-page (project Settings from Settings, Schedules or Secrets from
 * project Settings; Jay, 2026-09-23) passes `onBack` and no `onOpenDrawer`,
 * so the app's Go back button (`BackButton`, the one `SettingsHeader`
 * uses) takes the hamburger's place and returns to the page it was opened
 * from. A page that passes both shows Go back beside the hamburger, back to
 * a detail's list. A folder view passes no `onBack`: its breadcrumb goes up.
 */

import * as React from 'react';
import { StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/text';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { MenuIcon } from '@/components/icons/menu-icon';
import { CaretLeftIcon, PlusIcon } from '@/lib/icons';
import { HEADER_BUTTON_PT, HEADER_BUTTON_SIZE, HEADER_ICON_SIZE, MENU_ICON_SIZE } from '@/components/kortix/header-button';
import { BackButton } from '@/components/kortix/back-button';
import { MenuButton } from '@/components/kortix/menu-button';
import { GlassButtons, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { HEADER_TITLE_MAX_FONT_SCALE } from '@/lib/ui/font-scale';

/** Minimum horizontal clearance between the centred title and side controls. */
const TITLE_GAP = 8;

interface PageHeaderProps {
  /** The page title, centred between the left and right controls. A string
   *  renders as `Text variant="h4"`, centred, one line; a node replaces it
   *  (an inline-editable input) and keeps its own layout. */
  title: string | React.ReactNode;

  /** The page's create action: a `+` button in the right column, before `···`. */
  onAdd?: () => void;
  /** Its accessibility label, e.g. "New agent". */
  addLabel?: string;

  /** Left hamburger handler. Omit to hide the left icon entirely. */
  onOpenDrawer?: () => void;
  /**
   * Go back (`BackButton` chevron). Alone for a pushed sub-page (no
   * `onOpenDrawer`), in the hamburger's place; beside the hamburger otherwise.
   */
  onBack?: () => void;
  /** Extra `icon` ghost buttons in the right column, before `+`. */
  rightActions?: React.ReactNode;

  /** Bottom padding below the row. `PageContent` adds 4pt more. */
  paddingBottom?: number;

  /**
   * The title takes all the width the buttons leave (the Browser's address
   * field), instead of the centred title layer. The outer columns shrink to
   * their buttons.
   */
  fillTitle?: boolean;

  /** Optional className passed to the outer View (e.g. to override bg). */
  className?: string;
}

export function PageHeader({
  title,
  onAdd,
  addLabel = 'New',
  onOpenDrawer,
  onBack,
  rightActions,
  paddingBottom = 0,
  fillTitle = false,
  className,
}: PageHeaderProps) {
  const insets = useSafeAreaInsets();
  const glassy = useLiquidGlassAvailable();
  const hasLeft = !!(onOpenDrawer || onBack);
  const hasRight = !!(rightActions || onAdd);

  // Seed measured side footprints from known button counts so the centred title
  // does not jump on first layout, and never starves to 33% width.
  const [leading, setLeading] = React.useState(
    onOpenDrawer && onBack ? HEADER_BUTTON_PT * 2 : hasLeft ? HEADER_BUTTON_PT : 0,
  );
  const [trailing, setTrailing] = React.useState(hasRight ? HEADER_BUTTON_PT : 0);

  React.useEffect(() => {
    if (!hasLeft) setLeading(0);
  }, [hasLeft]);
  React.useEffect(() => {
    if (!hasRight) setTrailing(0);
  }, [hasRight]);

  const onLeadingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setLeading((prev) => (prev === next ? prev : next));
  }, []);
  const onTrailingLayout = React.useCallback((e: LayoutChangeEvent) => {
    const next = Math.ceil(e.nativeEvent.layout.width);
    setTrailing((prev) => (prev === next ? prev : next));
  }, []);

  const leftInset = hasLeft && leading > 0 ? leading + TITLE_GAP : 0;
  const rightInset = hasRight && trailing > 0 ? trailing + TITLE_GAP : 0;
  const balance = Math.abs(leftInset - rightInset);
  const balanceSpacer = (
    // Shrinks long before the title does (flexShrink is weighted by basis), so
    // short titles stay dead-centred on screen while longer titles ("Workspace
    // settings", "Account deletion") use the full free width without clipping.
    <View style={{ flexBasis: balance, flexShrink: 1000 }} pointerEvents="none" />
  );

  const titleNode =
    typeof title === 'string' ? (
      <Text
        variant="h4"
        accessibilityRole="header"
        numberOfLines={1}
        maxFontSizeMultiplier={HEADER_TITLE_MAX_FONT_SCALE}
        className="text-center">
        {title}
      </Text>
    ) : (
      title
    );

  const leftControls =
    onOpenDrawer && onBack ? (
      <NavButtonGroup onOpenDrawer={onOpenDrawer} onBack={onBack} />
    ) : (
      <>
        {onOpenDrawer ? <MenuButton onPress={onOpenDrawer} /> : null}
        {onBack ? <BackButton onPress={onBack} /> : null}
      </>
    );

  const rightControls =
    rightActions || onAdd ? (
      <View className={glassy ? 'flex-row items-center' : '-mr-2.5 flex-row items-center'}>
        {/* One glass capsule around the group (Review: History + plus). */}
        <GlassButtons shared radius={HEADER_BUTTON_PT / 2}>
          {rightActions}
          {onAdd ? (
            <Button
              variant="ghost"
              size={HEADER_BUTTON_SIZE}
              className="rounded-full"
              onPress={onAdd}
              accessibilityLabel={addLabel}
              hitSlop={{ top: 10, bottom: 10 }}>
              <Icon as={PlusIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
            </Button>
          ) : null}
        </GlassButtons>
      </View>
    ) : null;

  return (
    // zIndex: a pressed glass button grows past the row (the system press
    // response); the page below must not draw over it.
    <View style={{ paddingBottom, zIndex: 1 }} className={`bg-background ${className ?? ''}`}>
      <View
        className="flex-row items-center px-4 pb-3"
        style={{ paddingTop: Math.max(insets.top, 10) + 6, minHeight: 56 }}>
        {fillTitle ? (
          <>
            <View className="flex-row items-center gap-2">{leftControls}</View>
            <View className="flex-1 flex-row items-center px-2">{titleNode}</View>
            <View className="flex-row items-center justify-end">{rightControls}</View>
          </>
        ) : (
          <View className="relative flex-1 flex-row items-center" style={{ minHeight: HEADER_BUTTON_PT }}>
            {/* Absolute-centred over the full row, inset only by the actual
                left and right control footprints instead of 3 equal columns. */}
            <View
              pointerEvents="box-none"
              style={[StyleSheet.absoluteFill, { paddingLeft: leftInset, paddingRight: rightInset }]}
              className="flex-row items-center">
              {rightInset > leftInset ? balanceSpacer : null}
              <View style={{ flexGrow: 1, flexBasis: 0 }} pointerEvents="none" />
              <View style={{ flexShrink: 1, minWidth: 0 }} pointerEvents="box-none">
                {titleNode}
              </View>
              <View style={{ flexGrow: 1, flexBasis: 0 }} pointerEvents="none" />
              {leftInset > rightInset ? balanceSpacer : null}
            </View>

            <View onLayout={onLeadingLayout} className="flex-row items-center gap-2">
              {leftControls}
            </View>
            <View className="flex-1" pointerEvents="none" />
            <View onLayout={onTrailingLayout} className="flex-row items-center justify-end">
              {rightControls}
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

/**
 * The hamburger and Back together (a folder or sub-page inside a drawer page):
 * one button group, as the right column's actions are (Jay, 2026-11-24). On
 * iOS 26+ one shared Liquid Glass capsule; elsewhere one secondary pill. The
 * buttons are plain ghost buttons inside it, not `MenuButton`/`BackButton`:
 * those draw their own glass, which would split the capsule in two.
 */
function NavButtonGroup({ onOpenDrawer, onBack }: { onOpenDrawer: () => void; onBack: () => void }) {
  const glassy = useLiquidGlassAvailable();
  const buttons = (
    <>
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onOpenDrawer}
        accessibilityLabel="Open menu"
        hitSlop={{ top: 10, bottom: 10, left: 10 }}>
        <Icon as={MenuIcon} size={MENU_ICON_SIZE} className="text-foreground" />
      </Button>
      <Button
        variant="ghost"
        size={HEADER_BUTTON_SIZE}
        className="rounded-full"
        onPress={onBack}
        accessibilityLabel="Go back"
        hitSlop={{ top: 10, bottom: 10, right: 10 }}>
        <Icon as={CaretLeftIcon} size={HEADER_ICON_SIZE} className="text-foreground" />
      </Button>
    </>
  );
  if (glassy) return <GlassButtons shared radius={HEADER_BUTTON_PT / 2}>{buttons}</GlassButtons>;
  return <View className="bg-secondary flex-row items-center rounded-full">{buttons}</View>;
}
