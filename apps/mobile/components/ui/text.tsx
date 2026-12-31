import { LabelFontScaleContext } from '@/lib/ui/label-font-scale';
import { literalChildren } from '@/lib/ui/literal-text';
import { cn } from '@/lib/utils/index';
import { Slot } from '@rn-primitives/slot';
import { cva, type VariantProps } from 'class-variance-authority';
import * as React from 'react';
import { Platform, StyleSheet, Text as RNText, type Role, type StyleProp, type TextStyle } from 'react-native';

const ANDROID_TEXT_STYLE: TextStyle = { includeFontPadding: false };

const ANDROID_WEIGHT_CLASS_MAP: Record<string, string> = {
  'font-medium': 'font-roobert-medium',
  'font-semibold': 'font-roobert-semibold',
  'font-bold': 'font-roobert-semibold',
  'font-extrabold': 'font-roobert-semibold',
  'font-black': 'font-roobert-semibold',
};

const ANDROID_EXPLICIT_ROOBERT = new Set([
  'font-roobert-light',
  'font-roobert-medium',
  'font-roobert-semibold',
  'font-roobert-bold',
  'font-roobert-heavy',
]);

const ANDROID_STYLE_WEIGHT_MAP: Record<string, string> = {
  '500': 'Roobert-Medium',
  '600': 'Roobert-SemiBold',
  '700': 'Roobert-SemiBold',
  '800': 'Roobert-SemiBold',
  '900': 'Roobert-SemiBold',
  bold: 'Roobert-SemiBold',
};

/**
 * Android loads each Roobert weight as a distinct font family (`Roobert-Regular`,
 * `Roobert-Medium`, `Roobert-SemiBold`) and a single `RoobertMono-Regular`.
 * Leaving `font-roobert` or `font-mono` paired with a Tailwind weight class
 * makes Android smear synthetic `FAKE_BOLD` (or fall back to Roboto). Map bare
 * weight classes to the loaded Roobert family and drop synthetic weight classes.
 */
function resolveAndroidTextClass(classes: string): string {
  const tokens = classes.split(/\s+/);
  const isMono = tokens.includes('font-mono');

  let hasExplicitRoobert = false;
  let mappedFamily: string | null = null;
  for (const token of tokens) {
    if (ANDROID_EXPLICIT_ROOBERT.has(token)) {
      hasExplicitRoobert = true;
    } else if (token in ANDROID_WEIGHT_CLASS_MAP) {
      mappedFamily = ANDROID_WEIGHT_CLASS_MAP[token];
    }
  }

  if (isMono) {
    if (!mappedFamily) return classes;
    return tokens.filter((token) => !(token in ANDROID_WEIGHT_CLASS_MAP)).join(' ');
  }

  if (!hasExplicitRoobert && !mappedFamily) return classes;

  const filtered = tokens.filter(
    (token) => token !== 'font-roobert' && !(token in ANDROID_WEIGHT_CLASS_MAP)
  );
  if (!hasExplicitRoobert && mappedFamily) filtered.push(mappedFamily);
  return filtered.join(' ');
}

function resolveAndroidTextStyle(
  style: StyleProp<TextStyle>,
  isMonoClass = false
): StyleProp<TextStyle> {
  if (!style) return ANDROID_TEXT_STYLE;
  const flat = StyleSheet?.flatten?.(style) as TextStyle | undefined;
  if (!flat) return [ANDROID_TEXT_STYLE, style];
  const weightKey = flat.fontWeight != null ? String(flat.fontWeight) : undefined;
  const mappedFont = weightKey ? ANDROID_STYLE_WEIGHT_MAP[weightKey] : undefined;
  const fontFamily = flat.fontFamily;
  if (!fontFamily && isMonoClass && weightKey) {
    return [ANDROID_TEXT_STYLE, style, { fontWeight: undefined }];
  }
  if (mappedFont && (!fontFamily || fontFamily === 'Roobert-Regular')) {
    return [ANDROID_TEXT_STYLE, style, { fontFamily: mappedFont, fontWeight: undefined }];
  }
  if (weightKey && typeof fontFamily === 'string' && fontFamily.startsWith('Roobert')) {
    return [ANDROID_TEXT_STYLE, style, { fontWeight: undefined }];
  }
  return [ANDROID_TEXT_STYLE, style];
}

const textVariants = cva(
  cn(
    'font-roobert text-foreground text-base',
    Platform.select({
      web: 'select-text',
    })
  ),
  {
    variants: {
      variant: {
        default: '',
        h1: cn(
          'text-center font-roobert-semibold text-[28px] leading-[34px] tracking-[-0.6px]', // audit:allow mobile calibrated h1 scale (28/34/-0.6)
          Platform.select({ web: 'scroll-m-20 text-balance' })
        ),
        h2: cn(
          'border-border border-b pb-2 font-roobert-semibold text-[22px] leading-[28px] tracking-[-0.4px]', // audit:allow mobile calibrated h2 scale (22/28/-0.4)
          Platform.select({ web: 'scroll-m-20 first:mt-0' })
        ),
        h3: cn(
          'font-roobert-semibold text-[19px] leading-[25px] tracking-[-0.25px]', // audit:allow mobile calibrated h3 scale (19/25/-0.25)
          Platform.select({ web: 'scroll-m-20' })
        ),
        h4: cn('font-roobert-semibold text-xl tracking-tight', Platform.select({ web: 'scroll-m-20' })),
        p: 'mt-3 text-[16px] leading-[23px] sm:mt-6', // audit:allow mobile calibrated body paragraph scale (16/23)
        blockquote: 'mt-4 border-l-2 pl-3 italic sm:mt-6 sm:pl-6',
        code: cn(
          'bg-muted relative rounded-sm px-1.5 py-0.5 font-mono text-sm font-semibold'
        ),
        lead: 'text-muted-foreground text-xl',
        large: 'font-roobert-semibold text-[17px] leading-[22px] tracking-[-0.25px]', // audit:allow mobile sheet/emphasis heading scale (17/22/-0.25)
        small: 'font-roobert-medium text-sm leading-none',
        muted: 'text-muted-foreground text-sm',
        'drawer-title': 'font-roobert-semibold text-[21px] leading-[26px] tracking-[-0.45px] text-foreground', // audit:allow mobile drawer title role (21/26/-0.45)
        'drawer-nav': 'font-roobert-medium text-[15.5px] leading-[21px] tracking-[-0.15px] text-foreground', // audit:allow mobile drawer nav role (15.5/21/-0.15)
        'section-header': 'font-roobert-medium text-[13px] leading-[18px] tracking-[-0.05px] text-muted-foreground', // audit:allow mobile section header role (13/18/-0.05)
        'turn-timestamp': 'font-roobert text-[13px] leading-[16px] text-muted-foreground', // audit:allow mobile turn timestamp role (13/16)
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
);

type TextVariantProps = VariantProps<typeof textVariants>;

type TextVariant = NonNullable<TextVariantProps['variant']>;

const ROLE: Partial<Record<TextVariant, Role>> = {
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  blockquote: Platform.select({ web: 'blockquote' as Role }),
  code: Platform.select({ web: 'code' as Role }),
};

const ARIA_LEVEL: Partial<Record<TextVariant, string>> = {
  h1: '1',
  h2: '2',
  h3: '3',
  h4: '4',
};

const DEFAULT_MAX_FONT_SCALE: Partial<Record<TextVariant, number>> = {
  'drawer-title': 1.35,
  'drawer-nav': 1.35,
  'section-header': 1.35,
  'turn-timestamp': 1.35,
};

const TextClassContext = React.createContext<string | undefined>(undefined);

function Text({
  className,
  style,
  asChild = false,
  variant = 'default',
  maxFontSizeMultiplier,
  children,
  ...props
}: React.ComponentProps<typeof RNText> &
  React.RefAttributes<typeof RNText> &
  TextVariantProps & {
    asChild?: boolean;
  }) {
  const textClass = React.useContext(TextClassContext);
  const Component = asChild ? Slot : RNText;
  const mergedClass = cn(textVariants({ variant }), textClass, className);
  const finalClass = Platform.OS === 'android' ? resolveAndroidTextClass(mergedClass) : mergedClass;
  const isMonoClass = Platform.OS === 'android' && finalClass.split(/\s+/).includes('font-mono');
  const finalStyle = Platform.OS === 'android' ? resolveAndroidTextStyle(style, isMonoClass) : style;
  const labelMaxFontScale = React.useContext(LabelFontScaleContext);
  const resolvedMaxFontScale =
    maxFontSizeMultiplier ?? labelMaxFontScale ?? (variant ? DEFAULT_MAX_FONT_SCALE[variant] : undefined);
  return (
    <Component
      className={finalClass}
      style={finalStyle}
      maxFontSizeMultiplier={resolvedMaxFontScale}
      role={variant ? ROLE[variant] : undefined}
      aria-level={variant ? ARIA_LEVEL[variant] : undefined}
      {...props}>
      {Platform.OS === 'android' ? literalChildren(children) : children}
    </Component>
  );
}

export { Text, TextClassContext };
