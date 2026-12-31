import { NativeOnlyAnimatedView } from '@/components/ui/native-only-animated-view';
import { Text, TextClassContext } from '@/components/ui/text';
import { cn } from '@/lib/utils/index';
import { MENU_BORDER } from '@/components/kortix/menu-border';
import * as ContextMenuPrimitive from '@rn-primitives/context-menu';
import * as React from 'react';
import * as RN from 'react-native';
import {
  Platform,
  type StyleProp,
  StyleSheet,
  type ViewStyle,
} from 'react-native';
import { FullWindowOverlay } from '@/components/kortix/full-window-overlay';
import { FadeIn, ReduceMotion } from 'react-native-reanimated';

const ContextMenu = ContextMenuPrimitive.Root;
const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

const useAndroidContextMenuRipple = (() => {
  if (Platform.OS !== 'android') {
    return () => undefined;
  }
  const { useColorScheme } = require('nativewind') as typeof import('nativewind');
  const { THEME, withAlpha } = require('@/lib/utils/theme') as typeof import('@/lib/utils/theme');
  return (variant?: 'default' | 'destructive', disabled?: boolean | null) => {
    const { colorScheme } = useColorScheme();
    if (disabled) return undefined;
    const palette = colorScheme === 'dark' ? THEME.dark : THEME.light;
    const color =
      variant === 'destructive'
        ? withAlpha(palette.destructive, 0.14)
        : withAlpha(palette.foreground, 0.1);
    return { color, borderless: false, foreground: true } as const;
  };
})();

function ContextMenuContent({
  className,
  overlayClassName,
  overlayStyle,
  portalHost,
  style,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Content> & {
    overlayStyle?: StyleProp<ViewStyle>;
    overlayClassName?: string;
    portalHost?: string;
  }) {
  const { open, onOpenChange, setPressPosition, setContentLayout } = ContextMenuPrimitive.useRootContext();

  React.useEffect(() => {
    if (Platform.OS !== 'android' || !open) return;
    const subscription = RN.BackHandler?.addEventListener?.('hardwareBackPress', () => {
      setPressPosition(null);
      setContentLayout(null);
      onOpenChange(false);
      return true;
    });
    return () => subscription?.remove();
  }, [open, onOpenChange, setPressPosition, setContentLayout]);

  return (
    <ContextMenuPrimitive.Portal hostName={portalHost}>
      <FullWindowOverlay>
        <ContextMenuPrimitive.Overlay
          style={Platform.select({
            web: (overlayStyle ?? undefined) as typeof StyleSheet.absoluteFill | undefined,
            native: overlayStyle
              ? StyleSheet.flatten([
                StyleSheet.absoluteFill,
                overlayStyle as typeof StyleSheet.absoluteFill,
              ])
              : StyleSheet.absoluteFill,
          })}
          className={overlayClassName}
          asChild={Platform.OS !== 'web'}>
          <NativeOnlyAnimatedView entering={FadeIn.reduceMotion(ReduceMotion.System)} as="Pressable">
            <TextClassContext.Provider value="text-popover-foreground">
              <ContextMenuPrimitive.Content
                className={cn(
                  MENU_BORDER,
                  'bg-popover min-w-[8rem] overflow-hidden rounded-xl p-1 shadow-md shadow-black/5',
                  Platform.select({
                    web: cn(
                      'animate-in fade-in-0 zoom-in-95 max-h-(--radix-context-menu-content-available-height) origin-(--radix-context-menu-content-transform-origin) z-50 cursor-default',
                      props.side === 'bottom' && 'slide-in-from-top-2',
                      props.side === 'top' && 'slide-in-from-bottom-2'
                    ),
                  }),
                  className
                )}
                style={
                  Platform.OS === 'android'
                    ? (StyleSheet.flatten([{ elevation: 8 }, style]) ?? { elevation: 8 })
                    : style
                }
                {...props}
              />
            </TextClassContext.Provider>
          </NativeOnlyAnimatedView>
        </ContextMenuPrimitive.Overlay>
      </FullWindowOverlay>
    </ContextMenuPrimitive.Portal>
  );
}

function ContextMenuItem({
  className,
  inset,
  variant,
  android_ripple,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
    className?: string;
    inset?: boolean;
    variant?: 'default' | 'destructive';
  }) {
  const defaultRipple = useAndroidContextMenuRipple(variant, props.disabled);
  return (
    <TextClassContext.Provider
      value={cn(
        'select-none text-sm text-popover-foreground group-active:text-popover-foreground',
        variant === 'destructive' && 'text-destructive group-active:text-destructive'
      )}>
      <ContextMenuPrimitive.Item
        className={cn(
          'active:bg-accent group relative flex min-h-12 flex-row items-center gap-2 rounded-lg px-2 py-2.5 sm:min-h-0 sm:py-1.5',
          Platform.select({
            android: 'overflow-hidden',
            web: cn(
              'focus:bg-accent focus:text-accent-foreground cursor-default outline-none data-[disabled]:pointer-events-none',
              variant === 'destructive' && 'focus:bg-destructive/10 dark:focus:bg-destructive/20'
            ),
          }),
          variant === 'destructive' && 'active:bg-destructive/10 dark:active:bg-destructive/20',
          props.disabled && 'opacity-50',
          inset && 'pl-8',
          className
        )}
        android_ripple={android_ripple ?? defaultRipple}
        {...props}
      />
    </TextClassContext.Provider>
  );
}

function ContextMenuLabel({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Label> & {
    className?: string;
    inset?: boolean;
  }) {
  // Kortix: the primitive's Label is a raw react-native Text, which cannot
  // take the app font; `asChild` renders the design-system `Text` instead.
  return (
    <ContextMenuPrimitive.Label asChild {...props}>
      <Text
        className={cn(
          'text-foreground px-2 py-2 text-sm font-medium sm:py-1.5',
          inset && 'pl-8',
          className
        )}>
        {children}
      </Text>
    </ContextMenuPrimitive.Label>
  );
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      className={cn('bg-border -mx-1 my-1 h-px', className)}
      {...props}
    />
  );
}

export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
};
