/**
 * AnchoredMenu — the one dropdown of the Android app (and of an iOS binary
 * without `ExpoUI`): the composer's `+`, every select, the Sessions filter.
 * iOS keeps the system menu.
 *
 * It opens on the next frame: the card is pinned by the trigger's own edges, so
 * nothing waits for the content to be measured. It grows out of the corner that
 * touches the trigger, on the UI thread, and leaves faster than it came.
 *
 * Rows are 48dp. A chosen row carries a check at its right edge. A menu that
 * picks several values keeps itself open (`keepOpen` on the row).
 */
import * as React from 'react';
import * as RN from 'react-native';
import {
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type FlatListProps,
} from 'react-native';
import { Portal } from '@rn-primitives/portal';
import Reanimated, { Easing, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { CheckIcon, type AppIcon } from '@/lib/icons';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { withAlpha } from '@/lib/utils/theme';
import { useThemePalette } from '@/lib/utils/use-theme-palette';
import { cn } from '@/lib/utils/utils';
import { MENU_BORDER } from '@/components/kortix/menu-border';

const CARD_RADIUS = 22;
const CARD_PADDING = 6;
const ROW_RADIUS = CARD_RADIUS - CARD_PADDING;
const ROW_HEIGHT = 48;
const MIN_WIDTH = 208;
const MAX_WIDTH = 304;
const LIST_MAX_HEIGHT = ROW_HEIGHT * 7.5;
const SCREEN_EDGE = 12;
const TRIGGER_GAP = 6;
/** Under this much room below the trigger, the menu opens upward when above has more. */
const MIN_ROOM = 260;

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
const OPEN = { duration: 180, easing: EASE_OUT } as const;
const CLOSE = { duration: 110, easing: Easing.out(Easing.quad) } as const;

interface Anchor {
  x: number;
  y: number;
  width: number;
  height: number;
  up: boolean;
}

const MenuContext = React.createContext<{ close: (after?: () => void) => void }>({ close: () => {} });

export interface AnchoredMenuProps {
  /** The control that opens the menu. `open` toggles it; `expanded` is its state. */
  trigger: (open: () => void, expanded: boolean) => React.ReactElement;
  children?: React.ReactNode;
  /** A long list of rows instead of `children`: only the visible ones are drawn. */
  list?: Pick<FlatListProps<any>, 'data' | 'renderItem' | 'keyExtractor' | 'initialScrollIndex'>;
  accessibilityLabel: string;
  /** The card is as wide as the trigger (a form field). */
  matchTrigger?: boolean;
  /** Which edge of the trigger the card lines up with. */
  align?: 'start' | 'end';
  /** Which way it opens. Default: down, or up when there is no room below. */
  side?: 'auto' | 'top';
  /** Draws the card over the trigger, from its corner (the composer's `+`), instead of beside it. */
  cover?: boolean;
  /** Moves the aligned edge outward: the card lines up with the box around the trigger. */
  outset?: number;
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function AnchoredMenu({
  trigger,
  children,
  list,
  accessibilityLabel,
  matchTrigger = false,
  align = 'start',
  side = 'auto',
  cover = false,
  outset = 0,
  disabled = false,
  onOpenChange,
}: AnchoredMenuProps) {
  const anchorRef = React.useRef<React.ComponentRef<typeof View>>(null);
  const [anchor, setAnchor] = React.useState<Anchor | null>(null);
  const [closing, setClosing] = React.useState(false);
  const afterRef = React.useRef<(() => void) | undefined>(undefined);
  const portalName = React.useId();
  const expanded = anchor !== null && !closing;

  const close = React.useCallback(
    (after?: () => void) => {
      afterRef.current = after;
      setClosing(true);
      onOpenChange?.(false);
    },
    [onOpenChange],
  );
  const finishClose = React.useCallback(() => {
    setAnchor(null);
    setClosing(false);
    const after = afterRef.current;
    afterRef.current = undefined;
    after?.();
  }, []);

  const toggle = React.useCallback(() => {
    if (disabled) return;
    if (expanded) {
      close();
      return;
    }
    // The place on the app's own page, where the menu is drawn: `measureInWindow`
    // leaves out the status bar on Android.
    anchorRef.current?.measure((_x, _y, width, height, x, y) => {
      const screen = RN.Dimensions.get('window').height;
      const below = screen - (y + height);
      setClosing(false);
      setAnchor({ x, y, width, height, up: side === 'top' || (below < MIN_ROOM && y > below) });
      onOpenChange?.(true);
    });
  }, [close, disabled, expanded, onOpenChange, side]);

  React.useEffect(() => {
    if (disabled && expanded) close();
  }, [close, disabled, expanded]);

  return (
    <>
      <View ref={anchorRef} collapsable={false}>
        {trigger(toggle, expanded)}
      </View>
      {anchor ? (
        <Portal name={`menu-${portalName}`} hostName={OVERLAY_PORTAL_HOST}>
          <FullWindowOverlay>
            <MenuLayer
              anchor={anchor}
              list={list}
              matchTrigger={matchTrigger}
              align={align}
              cover={cover}
              outset={outset}
              closing={closing}
              accessibilityLabel={accessibilityLabel}
              onRequestClose={close}
              onClosed={finishClose}>
              {children}
            </MenuLayer>
          </FullWindowOverlay>
        </Portal>
      ) : null}
    </>
  );
}

function MenuLayer({
  anchor,
  list,
  matchTrigger,
  align,
  cover,
  outset,
  closing,
  accessibilityLabel,
  onRequestClose,
  onClosed,
  children,
}: {
  anchor: Anchor;
  list: AnchoredMenuProps['list'];
  matchTrigger: boolean;
  align: 'start' | 'end';
  cover: boolean;
  outset: number;
  closing: boolean;
  accessibilityLabel: string;
  onRequestClose: (after?: () => void) => void;
  onClosed: () => void;
  children: React.ReactNode;
}) {
  const reduced = useReduceMotion();
  const insets = useSafeAreaInsets();
  const { width: screenWidth, height: screenHeight } = RN.useWindowDimensions();
  const progress = useSharedValue(0);

  React.useEffect(() => {
    if (closing) {
      progress.value = withTiming(0, CLOSE, (finished) => {
        if (finished) scheduleOnRN(onClosed);
      });
    } else {
      progress.value = withTiming(1, OPEN);
    }
  }, [closing, onClosed, progress]);

  // Back closes the menu before anything behind it. Back also hides an open
  // keyboard first; the control then moves, so the menu leaves with it.
  React.useEffect(() => {
    if (Platform.OS !== 'android' || closing) return;
    const back = RN.BackHandler.addEventListener('hardwareBackPress', () => {
      onRequestClose();
      return true;
    });
    const keyboard = Keyboard.addListener('keyboardDidHide', () => onRequestClose());
    return () => {
      back.remove();
      keyboard.remove();
    };
  }, [closing, onRequestClose]);

  const { up } = anchor;
  // From the top, for both directions: on some phones the open keyboard makes
  // this layer shorter, so its bottom is not the screen's.
  const edgeY = up
    ? cover
      ? anchor.y + anchor.height + outset
      : anchor.y - TRIGGER_GAP
    : cover
      ? anchor.y - outset
      : anchor.y + anchor.height + TRIGGER_GAP;
  const edgeX = Math.max(
    SCREEN_EDGE,
    (align === 'start' ? anchor.x : screenWidth - (anchor.x + anchor.width)) - outset,
  );
  const maxHeight = (up ? edgeY - insets.top : screenHeight - edgeY - insets.bottom) - SCREEN_EDGE;

  const cardMotion = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [{ scale: reduced ? 1 : interpolateScale(progress.value) }],
  }));
  const context = React.useMemo(() => ({ close: onRequestClose }), [onRequestClose]);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents={closing ? 'none' : 'auto'}>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={() => onRequestClose()}
        accessibilityRole="button"
        accessibilityLabel="Close menu"
      />
      <View style={[styles.frame, up ? { height: edgeY } : { bottom: 0 }]} pointerEvents="box-none">
        <Reanimated.View
          accessibilityRole="menu"
          accessibilityLabel={accessibilityLabel}
          className={`${MENU_BORDER} bg-popover dark:bg-secondary`}
          style={[
            styles.card,
            up ? { bottom: 0 } : { top: edgeY },
            align === 'start' ? { left: edgeX } : { right: edgeX },
            { transformOrigin: `${align === 'start' ? 'left' : 'right'} ${up ? 'bottom' : 'top'}` },
            matchTrigger && { width: anchor.width, maxWidth: undefined },
            cardMotion,
          ]}>
          <MenuContext.Provider value={context}>
            {list ? (
              <FlatList
                {...list}
                getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: CARD_PADDING + ROW_HEIGHT * index, index })}
                style={{ maxHeight: Math.min(maxHeight, LIST_MAX_HEIGHT) }}
                contentContainerStyle={styles.content}
                keyboardShouldPersistTaps="always"
                showsVerticalScrollIndicator={false}
              />
            ) : (
              <ScrollView
                style={{ maxHeight }}
                contentContainerStyle={styles.content}
                keyboardShouldPersistTaps="always"
                showsVerticalScrollIndicator={false}
                bounces={false}>
                {children}
              </ScrollView>
            )}
          </MenuContext.Provider>
        </Reanimated.View>
      </View>
    </View>
  );
}

function interpolateScale(progress: number): number {
  'worklet';
  return 0.9 + 0.1 * progress;
}

export interface MenuRowProps {
  label: string;
  icon?: AppIcon;
  /** Leading content instead of `icon` (a status mark, a colour dot). */
  leading?: React.ReactNode;
  checked?: boolean;
  /** One of several choices: read as a radio, with `checked` as its state. */
  radio?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  /** Stays open after a press (a menu that picks several values). */
  keepOpen?: boolean;
  onPress: () => void;
}

export function MenuRow({
  label,
  icon,
  leading,
  checked = false,
  radio = false,
  destructive = false,
  disabled = false,
  keepOpen = false,
  onPress,
}: MenuRowProps) {
  const { close } = React.useContext(MenuContext);
  const palette = useThemePalette();
  const ripple = React.useMemo(
    () => (Platform.OS === 'android' ? { color: withAlpha(palette.foreground, 0.1), foreground: true } : undefined),
    [palette.foreground],
  );
  const ink = destructive ? 'text-destructive' : 'text-popover-foreground';
  return (
    <Pressable
      onPress={() => (keepOpen ? onPress() : close(onPress))}
      disabled={disabled}
      android_ripple={ripple}
      accessibilityRole={radio ? 'radio' : 'menuitem'}
      accessibilityState={{ checked: radio || checked ? checked : undefined, disabled }}
      accessibilityLabel={label}
      className={cn('flex-row items-center gap-3 px-3', disabled && 'opacity-50')}
      style={styles.row}>
      {leading ? (
        <View className="h-5 w-5 items-center justify-center">{leading}</View>
      ) : icon ? (
        <Icon as={icon} size={20} className={ink} />
      ) : null}
      <Text className={cn('flex-1', ink)} numberOfLines={1}>
        {label}
      </Text>
      {checked ? <Icon as={CheckIcon} size={18} className="text-kortix-base" /> : null}
    </Pressable>
  );
}

export function MenuLabel({ children }: { children: string }) {
  return (
    <Text variant="section-header" className="px-3 pb-1 pt-2" numberOfLines={1}>
      {children}
    </Text>
  );
}

export function MenuSeparator() {
  return <View className="mx-3 my-1.5 bg-border" style={styles.separator} />;
}

const styles = StyleSheet.create({
  /** Ends at the edge a menu that opens upward grows from. */
  frame: { position: 'absolute', top: 0, left: 0, right: 0 },
  card: {
    position: 'absolute',
    minWidth: MIN_WIDTH,
    maxWidth: MAX_WIDTH,
    borderRadius: CARD_RADIUS,
    borderCurve: 'continuous',
    overflow: 'hidden',
    elevation: 6,
  },
  content: { padding: CARD_PADDING },
  row: { minHeight: ROW_HEIGHT, borderRadius: ROW_RADIUS, borderCurve: 'continuous', overflow: 'hidden' },
  separator: { height: StyleSheet.hairlineWidth },
});
