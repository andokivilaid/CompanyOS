import * as React from 'react';
import { GlassButtonContext } from '@/components/kortix/glass-button-context';
import { TextClassContext } from '@/components/ui/text';
import { cn } from '@/lib/utils/index';
import { CONTROL_LABEL_MAX_FONT_SCALE, LabelFontScaleContext } from '@/lib/ui/label-font-scale';
import { defaultButtonHitSlop } from '@/lib/ui/hit-target';
import { cva, type VariantProps } from 'class-variance-authority';
import { Platform, Pressable } from 'react-native';

const IOS_SHADOW = Platform.select({ ios: 'shadow-sm shadow-black/5' });

const buttonVariants = cva(
  cn(
    'group shrink-0 flex-row items-center justify-center gap-2 rounded-md shadow-none',
    Platform.select({
      android: 'overflow-hidden rounded-full',
      web: "focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 aria-invalid:border-destructive whitespace-nowrap outline-none transition-colors focus-visible:ring-[3px] disabled:pointer-events-none [&_svg]:pointer-events-none [&_svg]:shrink-0",
    })
  ),
  {
    variants: {
      variant: {
        default: cn(
          'bg-primary active:bg-primary/90',
          IOS_SHADOW,
          Platform.select({ web: 'hover:bg-primary/90' })
        ),
        destructive: cn(
          'bg-destructive active:bg-destructive/90',
          IOS_SHADOW,
          Platform.select({
            web: 'hover:bg-destructive/90 focus-visible:ring-destructive/20',
          })
        ),
        outline: cn(
          'border-border bg-background active:bg-accent dark:bg-card dark:shadow-none border', // audit:allow mobile outline button dark card lift
          IOS_SHADOW,
          Platform.select({
            web: 'hover:bg-accent',
          })
        ),
        secondary: cn(
          'bg-secondary active:bg-secondary/80',
          IOS_SHADOW,
          Platform.select({ web: 'hover:bg-secondary/80' })
        ),
        ghost: cn(
          'active:bg-accent',
          Platform.select({ web: 'hover:bg-accent' })
        ),
        link: '',
      },
      size: {
        default: cn('h-11 px-4 py-2', Platform.select({ web: 'has-[>svg]:px-3' })),
        sm: cn('h-10 gap-1.5 px-3.5', Platform.select({ web: 'has-[>svg]:px-2.5' })),
        lg: cn('h-12 px-6', Platform.select({ web: 'has-[>svg]:px-4' })),
        xl: cn('h-[52px] px-6', Platform.select({ web: 'has-[>svg]:px-4' })),
        icon: 'h-11 w-11',
        'icon-lg': 'h-11 w-11',
        /** The round 56pt actions of the Review deck. */
        'icon-xl': 'h-14 w-14',
        'icon-md': 'h-10 w-10',
        'icon-sm': 'h-8 w-8',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);

const buttonTextVariants = cva(
  cn(
    'text-foreground text-[15.5px] font-roobert-medium', // audit:allow mobile iOS 26 button typography scale
    Platform.select({ web: 'pointer-events-none transition-colors' })
  ),
  {
    variants: {
      variant: {
        default: 'text-primary-foreground',
        destructive: 'text-destructive-foreground',
        outline: cn(
          'group-active:text-accent-foreground',
          Platform.select({ web: 'group-hover:text-accent-foreground' })
        ),
        secondary: 'text-secondary-foreground',
        ghost: 'group-active:text-accent-foreground',
        link: cn(
          'text-primary group-active:underline',
          Platform.select({ web: 'underline-offset-4 hover:underline group-hover:underline' })
        ),
      },
      size: {
        default: 'text-[15.5px] font-roobert-medium', // audit:allow mobile iOS 26 button typography scale
        sm: 'text-[14.5px] font-roobert-medium', // audit:allow mobile iOS 26 button typography scale
        lg: 'text-[16px] font-roobert-semibold', // audit:allow mobile iOS 26 button typography scale
        xl: 'text-[17px] font-roobert-semibold', // audit:allow mobile iOS 26 button typography scale
        icon: '',
        'icon-lg': '',
        'icon-xl': '',
        'icon-md': '',
        'icon-sm': '',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  }
);

type ButtonProps = React.ComponentProps<typeof Pressable> & React.RefAttributes<typeof Pressable> & VariantProps<typeof buttonVariants>;

/**
 * Android-only contrasting ripple color derived from THEME tokens.
 * Loaded lazily on Android so web/iOS builds and minimal unit tests never
 * pull in theme/navigation modules unnecessarily.
 */
const useAndroidButtonRipple = (() => {
  if (Platform.OS !== 'android') {
    return () => undefined;
  }
  const { useColorScheme } = require('nativewind') as typeof import('nativewind');
  const { THEME, withAlpha } = require('@/lib/utils/theme') as typeof import('@/lib/utils/theme');
  return (variant: VariantProps<typeof buttonVariants>['variant'], disabled?: boolean | null) => {
    const { colorScheme } = useColorScheme();
    if (disabled || variant === 'link') return undefined;
    const t = colorScheme === 'dark' ? THEME.dark : THEME.light;
    const color =
      variant === 'default' || variant === undefined
        ? withAlpha(t.primaryForeground, 0.18)
        : variant === 'destructive'
          ? withAlpha(THEME.light.primaryForeground, 0.22)
          : withAlpha(t.foreground, 0.12);
    return { color, borderless: false, foreground: true } as const;
  };
})();

function Button({ className, variant, size, hitSlop, android_ripple, children, ...props }: ButtonProps) {
  // Kortix delta: inside `GlassButtons` (iOS 26 Liquid Glass) the glass draws
  // the fill and press response; keep `buttonTextVariants` for the caller's
  // `variant` while stripping opaque fills, pressed fills, and shadow.
  const glass = React.useContext(GlassButtonContext);
  const defaultRipple = useAndroidButtonRipple(variant, props.disabled);
  return (
    <LabelFontScaleContext.Provider value={CONTROL_LABEL_MAX_FONT_SCALE}>
      <TextClassContext.Provider value={buttonTextVariants({ variant, size })}>
        <Pressable
          className={cn(
            props.disabled && 'opacity-50',
            buttonVariants({ variant: glass ? 'link' : variant, size }),
            className,
            glass && 'bg-transparent active:bg-transparent shadow-none'
          )}
          role="button"
          android_ripple={android_ripple ?? defaultRipple}
          // Kortix delta: sizes under 44pt grow their touch area to 44pt unless
          // the caller passes its own `hitSlop` (lib/ui/hit-target.ts).
          hitSlop={hitSlop ?? defaultButtonHitSlop(size)}
          {...props}>
          {glass && typeof children !== 'function' ? glass(children, size) : children}
        </Pressable>
      </TextClassContext.Provider>
    </LabelFontScaleContext.Provider>
  );
}

export { Button, buttonTextVariants, buttonVariants };
export type { ButtonProps };
