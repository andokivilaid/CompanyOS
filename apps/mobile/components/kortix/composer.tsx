/**
 * Composer — the chat input of the project home and of a thread
 * (`SessionChatInput` wraps it). One card: the text field on top, one control
 * row underneath (add · agent chip · send).
 *
 * The card is the page colour, `bg-background`, in both themes (Jay,
 * 2026-09-21: never `bg-card` — a second shade under the text reads as a
 * different surface). A hairline `border-border` separates it from the page in
 * both themes. No shadow (Jay, 2026-09-21): the floating tab bar's soft shadow
 * put a grey halo around the card, so the input read darker than the page.
 * On iOS 26+ the card is Liquid Glass instead (KRTX-2928 follow-up, Jay
 * 2026-10-20): the system glass (`LiquidGlass`, interactive) wraps the card
 * and draws the surface and its rim, so the hairline border, blur and tint
 * go. Android and older iOS keep the frosted card.
 * Every control is a design-system
 * `Button`: secondary `rounded-full` for add, a `sm` chip with the agent name
 * (ghost; secondary for "Connect model", KRTX-247), and a round send button that fills with the active accent tint once
 * there is text, a paste or a file to send. The control row is 40pt: `icon-md` icon buttons with 20–21pt glyphs.
 * Text is 16.5pt Roobert Regular (23pt line height, capped at 1.35x Dynamic Type).
 *
 * Pill and card (`collapsible`): one shared value, `open`, runs 0 (one row:
 * add · field · mic · send) to 1 (the field above the row). It moves the one
 * real `TextInput` between the two places, so nothing is swapped and the
 * switch can turn around half-way. The spring is the iOS keyboard's own.
 *
 * Dictation: a ghost mic button before Send, shown when the server serves
 * dictation for `projectId`. While recording the control row crossfades into
 * Cancel · waveform · Done; Done uploads the clip and Kortix's transcription
 * lands after what was typed (`useDictation`).
 */
import * as React from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  useWindowDimensions,
  type TextInputSelectionChangeEvent,
  type TextInputInstance
} from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { LiquidGlass, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { useColorScheme } from 'nativewind';
import Animated, {
  Easing,
  FadeIn,
  FadeOut,
  LayoutAnimationConfig,
  interpolate,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import {
  ArrowUpIcon as ArrowUp,
  ArrowsInSimpleIcon as ArrowsIn,
  ArrowsOutSimpleIcon as ArrowsOut,
  CaretDownIcon as CaretDown,
  CheckIcon as Check,
  MicrophoneIcon as Microphone,
  PlusIcon as Plus,
  TrashIcon as Trash,
  XIcon as X,
} from '@/lib/icons';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { INPUT_FONT_FAMILY } from '@/components/kortix/pill-input';
import { LITERAL_FIELD_VARIANTS } from '@/lib/ui/literal-text';
import { useAccentTint } from '@/lib/ui/accent-tint';
import mobileType from '@/lib/ui/type-scale.json';
import type { PastedContent } from '@kortix/shared';
import type { AttachedFile } from '@/lib/session/attachments';
import type { ComposerChip } from '@/lib/session/composer-config';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';
import { THEME, withAlpha } from '@/lib/utils/theme';
import { cn } from '@/lib/utils/utils';
import { StopIcon } from './StopIcon';
import { ComposerAttachmentTiles } from '@/components/session/composer-attachment-tiles';
import { type ComposerAttachmentUpload } from '@/lib/session/composer-uploads';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { DictationGlow } from '@/components/kortix/lazy-dictation-glow';
import { DictationWaveform } from '@/components/kortix/dictation-waveform';
import { useDictation } from '@/hooks/useDictation';
import { haptics } from '@/lib/haptics';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';

/**
 * Added to each side of a 40pt `icon-md` control, expanding its touch target
 * to 48pt (>= 44pt HIG / 48dp Material). The row's `gap-2` (8pt) keeps
 * neighbouring targets from overlapping.
 */
export const COMPOSER_CONTROL_HIT_SLOP = 4;

// The card's surface lives in `./composer-card` beside the popover and status
// pill that draw it, so the floating surfaces never drift from the composer.
export { COMPOSER_CARD_CLASS } from './composer-card';

/** The composer's 40pt round icon controls: `icon-md`, round, expanded touch target. */
function ControlButton({ className, ...props }: React.ComponentProps<typeof Button>) {
  return <Button size="icon-md" className={cn('rounded-full', className)} hitSlop={COMPOSER_CONTROL_HIT_SLOP} {...props} />;
}

// The frosted card (web `backdrop-blur-sm`): a blur of what scrolls under the
// floating composer, under a page-colour tint that keeps the text legible.
// iOS blurs natively (`UIVisualEffectView`). Android never loads `expo-blur`:
// without a blur, text under the card stayed readable through it, so the card
// is solid there.
const FROSTED_CARD_CLASS = 'overflow-hidden border border-border';
const CARD_RADIUS = 28;
const CARD_CORNER_STYLE = { borderRadius: CARD_RADIUS, borderCurve: 'continuous' as const } as const;
const CONTROL_ROW_HEIGHT = 40;
/** The card's inset around its content, folded and open. */
const PILL_PADDING = 4;
const CARD_PADDING = 8;
/**
 * The iOS keyboard's spring, critically damped: the card opens and folds in
 * step with the keyboard, and keeps its speed when it is turned around.
 * Reduce Motion jumps to the end (Reanimated's default).
 */
const FOLD_SPRING = { mass: 3, stiffness: 1000, damping: 110 } as const;
/** Android, when no keyboard carries the card (it holds text, or a hardware keyboard is used). */
const FOLD_TIMING = { duration: 200, easing: Easing.bezier(0.23, 1, 0.32, 1) } as const;
/** A focused field whose keyboard has not started by then has none on screen. */
const KEYBOARD_START_MS = 150;
/** Longer than the keyboard's own hide. */
const KEYBOARD_END_MS = 350;
const INPUT_LINE_HEIGHT = 23;
const INPUT_MAX_FONT_SCALE = 1.35;

type BlurViewType = typeof import('expo-blur').BlurView;

// Lazy-require `expo-blur` on iOS only: zero `BlurView` mounted on Android,
// and OTA-safe when an older iOS binary lacks `ExpoBlur`.
const BlurView: BlurViewType | null = (() => {
  if (Platform.OS !== 'ios') return null;
  try {
    if (requireOptionalNativeModule('ExpoBlur') == null) return null;
    return (require('expo-blur') as typeof import('expo-blur')).BlurView;
  } catch {
    return null;
  }
})();
const BLUR_AVAILABLE = BlurView != null;
if (__DEV__ && Platform.OS === 'ios' && !BLUR_AVAILABLE) {
  console.warn('[composer] ExpoBlur is not in this native build: rebuild the app to see the frosted composer.');
}

// Per platform and theme. iOS reads intensity 1–100 (an animator's
// `fractionComplete`) and blurs harder than Android at the same number.
const FROSTED = Platform.select({
  ios: {
    dark: { intensity: 15, tintAlpha: 0.95 },
    light: { intensity: 15, tintAlpha: 0.9 },
  },
  default: {
    dark: { intensity: 0, tintAlpha: 1 },
    light: { intensity: 0, tintAlpha: 1 },
  },
});

/**
 * The control row and the listening row swap with a crossfade in the same
 * 40pt slot: the new row fades in over 160 ms, the old one out in 120 ms.
 */
const ROW_IN = FadeIn.duration(160).easing(Easing.out(Easing.quad));
const ROW_OUT = FadeOut.duration(120).easing(Easing.out(Easing.quad));
const ROW_LAYER = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const NO_PASTES: PastedContent[] = [];
/**
 * Android hides the keyboard on Back without blurring the field. The
 * controller's `keyboardWillHide` comes as the keyboard starts to leave, so the
 * card folds with it; React Native only reports the end (`keyboardDidHide`).
 */
function onAndroidKeyboardHide(callback: () => void): () => void {
  try {
    const { KeyboardEvents } = require('react-native-keyboard-controller') as Partial<
      typeof import('react-native-keyboard-controller')
    >;
    if (KeyboardEvents) {
      const sub = KeyboardEvents.addListener('keyboardWillHide', callback);
      return () => sub.remove();
    }
  } catch {
    // Native keyboard controller unavailable; fall back to RN Keyboard events.
  }
  const sub = Keyboard.addListener('keyboardDidHide', callback);
  return () => sub.remove();
}

const EMPTY_ATTACHMENTS: AttachedFile[] = [];

/** About seven lines at default size, then the field scrolls. */
const MAX_INPUT_HEIGHT = 184;
/** Past this content height (three lines) the expand control appears. */
const EXPAND_THRESHOLD = INPUT_LINE_HEIGHT * 3 + 20;
/**
 * The expanded field fills the screen between the header and the keyboard.
 * Reserved: safe-area top + header row above, the control row and card padding
 * below, and the bottom safe-area inset when the keyboard is down.
 */
const EXPANDED_HEADER_RESERVE = 68;
const EXPANDED_BOTTOM_RESERVE = 40 + 44;
const EXPANDED_MIN_HEIGHT = 160;
const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

const useSafeComposerInsets: () => { top: number; bottom: number } = (() => {
  try {
    const mod = require('react-native-safe-area-context') as {
      SafeAreaInsetsContext?: React.Context<{ top: number; bottom: number } | null>;
      useSafeAreaInsets?: () => { top: number; bottom: number };
    };
    if (mod?.SafeAreaInsetsContext) {
      const Ctx = mod.SafeAreaInsetsContext;
      return () => React.useContext(Ctx) ?? ZERO_INSETS;
    }
    if (typeof mod?.useSafeAreaInsets === 'function') {
      const hook = mod.useSafeAreaInsets;
      return () => {
        try {
          return hook() ?? ZERO_INSETS;
        } catch {
          return ZERO_INSETS;
        }
      };
    }
  } catch {
    // Minimal bun test environment without react-native-safe-area-context.
  }
  return () => ZERO_INSETS;
})();

function getLiveKeyboardHeight(): number {
  try {
    const kc = require('react-native-keyboard-controller') as {
      KeyboardController?: { state?: () => { height?: number } | null };
    };
    const height = kc?.KeyboardController?.state?.()?.height;
    if (typeof height === 'number' && Number.isFinite(height) && height > 0) return height;
  } catch {
    // Native keyboard controller unavailable; fall back to RN Keyboard metrics.
  }
  return Keyboard.metrics()?.height ?? 0;
}
/** Right padding that keeps text clear of the clear and expand controls (2 × 32 pt + 8). */
const TOP_CONTROLS_INSET = 72;
const INPUT_PADDING_TOP = 6;
const INPUT_PADDING_LEFT = 10;
/** The folded field starts here: past the add button, the row's gap and 4pt. */
const PILL_TEXT_LEFT = CONTROL_ROW_HEIGHT + 8 + 4;
/** Kept clear at the folded field's right for mic and send. */
const PILL_CONTROLS_INSET = CONTROL_ROW_HEIGHT * 2 + 16;
/** The hidden copy that measures the field: same box, never seen or touched. */
const styles = StyleSheet.create({
  sizer: { position: 'absolute', left: 0, right: 0, top: 0, opacity: 0 },
});
const INPUT_PADDING_BOTTOM = 14;

interface ComposerProps {
  draftKey?: string | null;
  value: string;
  /** The workspace dictation is billed to. Without it the composer has no mic. */
  projectId?: string;
  onChangeText: (t: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  /** Locks every control, e.g. while a send is in flight. */
  disabled?: boolean;
  /**
   * The agent is working: the row shows Stop. With something to send it shows
   * Stop and Send, and `onSubmit` decides what a send means (the thread queues it).
   */
  busy?: boolean;
  /** Omit while the viewer may not stop the running turn: the row then shows no Stop, and Send queues. */
  onStop?: () => void;
  autoFocus?: boolean;
  maxLength?: number;
  inputRef?: React.Ref<TextInputInstance>;
  onSelectionChange?: (e: TextInputSelectionChangeEvent) => void;
  /** Inside the card, above the files and the text: the thread's queue and staged command. */
  header?: React.ReactNode;
  /** In the control row after the chip: the thread's AutoContinue state. */
  accessory?: React.ReactNode;
  attachments?: AttachedFile[];
  /** Custom leading attach control (e.g. `ComposerAttachMenu`). Replaces the plain `+` button when provided. */
  attachControl?: React.ReactNode;
  /** Shows the plain add button when `attachControl` is omitted. */
  onAttach?: () => void;
  /** Spoken name of the add button when it opens more than the file chooser. */
  attachLabel?: string;
  /** Send is enabled with no text and no files (the thread's staged slash command). */
  allowEmptySend?: boolean;
  onRemoveAttachment?: (index: number) => void;
  /** Per-file upload progress ring / failure scrim, keyed by index in `attachments`. */
  attachmentUploads?: Readonly<Record<number, ComposerAttachmentUpload>>;
  /** "Pasted text" tiles, drawn before the files (`usePastedTiles`). They count as something to send. */
  pastes?: PastedContent[];
  onRemovePaste?: (id: string) => void;
  /** Pressing a paste tile. Without it the tile is inert. */
  onOpenPaste?: (paste: PastedContent) => void;
  /**
   * Shows the chip: the agent name, or "Connect model" (`composerChip`). It
   * opens the agent and model sheet.
   */
  chip?: ComposerChip | null;
  onChipPress?: () => void;
  /** A send is in flight: the send slot shows `KortixLoader` instead of the arrow, and stays disabled. */
  sending?: boolean;
  /**
   * Unfocused and empty, the card folds into one pill row: add · field · mic ·
   * send. Focus or content opens the full card. The project home and the
   * thread both fold.
   */
  collapsible?: boolean;
}

/** The keyboard's progress, 0 to 1, on the UI thread. Android only; null elsewhere. */
const useAndroidKeyboardProgress: () => SharedValue<number> | null = (() => {
  if (Platform.OS !== 'android') return () => null;
  try {
    const { useReanimatedKeyboardAnimation } =
      require('react-native-keyboard-controller') as typeof import('react-native-keyboard-controller');
    if (!useReanimatedKeyboardAnimation) return () => null;
    return () => useReanimatedKeyboardAnimation().progress;
  } catch {
    return () => null;
  }
})();

/**
 * How open the card is, 0 (the pill) to 1.
 *
 * iOS: one spring with the keyboard's own curve. Android's keyboard moves on a
 * curve of its own that differs per keyboard app, so there the card reads the
 * keyboard's progress: the two are one motion, and turn around together.
 * `held` keeps it open for content, whatever the keyboard does.
 */
function useFold(compact: boolean, held: boolean): SharedValue<number> {
  const keyboard = useAndroidKeyboardProgress();
  const reduced = useReduceMotion();
  const hold = useSharedValue(compact ? 0 : 1);
  const follows = useSharedValue(0);
  React.useEffect(() => {
    if (!keyboard) {
      hold.value = withSpring(compact ? 0 : 1, FOLD_SPRING);
      return;
    }
    if (held) {
      hold.value = withTiming(1, FOLD_TIMING);
      return;
    }
    const carried = follows.value === 1 && keyboard.value > 0.95;
    if (compact) {
      hold.value = carried ? 0 : withTiming(0, FOLD_TIMING);
      // Another field took the keyboard: it stays up, and this card still folds.
      const timer = setTimeout(() => {
        follows.value = withTiming(0, FOLD_TIMING);
      }, KEYBOARD_END_MS);
      return () => clearTimeout(timer);
    }
    follows.value = 1;
    if (keyboard.value > 0.95) hold.value = 0;
    const timer = setTimeout(() => {
      if (keyboard.value === 0) hold.value = withTiming(1, FOLD_TIMING);
    }, KEYBOARD_START_MS);
    return () => clearTimeout(timer);
  }, [compact, follows, held, hold, keyboard]);
  return useDerivedValue(() => {
    if (!keyboard) return hold.value;
    const progress = reduced ? (keyboard.value > 0 ? 1 : 0) : keyboard.value;
    return Math.max(hold.value, follows.value * progress);
  });
}

export const Composer = React.memo(function Composer({
  value,
  projectId,
  draftKey,
  onChangeText,
  onSubmit,
  placeholder = 'Ask anything',
  disabled = false,
  busy,
  onStop,
  autoFocus,
  maxLength,
  inputRef,
  onSelectionChange,
  header,
  accessory,
  attachments = EMPTY_ATTACHMENTS,
  attachControl,
  onAttach,
  attachLabel = 'Add photos or files',
  allowEmptySend = false,
  onRemoveAttachment,
  attachmentUploads,
  pastes = NO_PASTES,
  onRemovePaste,
  onOpenPaste,
  chip,
  onChipPress,
  sending = false,
  collapsible = false,
}: ComposerProps) {
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const glass = useLiquidGlassAvailable();
  const accent = useAccentTint();
  const colors = THEME[isDark ? 'dark' : 'light'];
  // Translucent secondary fill on glass (replaces opaque `bg-secondary` + shadow).
  const glassSecondaryStyle = React.useMemo(
    () => ({ backgroundColor: withAlpha(colors.foreground, isDark ? 0.13 : 0.08) }),
    [colors.foreground, isDark],
  );
  // Disabled Send stays clearly legible on both light and OLED dark
  // surfaces without double-fading through `opacity-50`.
  const idleSendStyle = React.useMemo(
    () => ({
      opacity: 1,
      backgroundColor: withAlpha(colors.foreground, isDark ? 0.16 : 0.1),
    }),
    [colors.foreground, isDark],
  );
  const canSend = !disabled && (allowEmptySend || value.trim().length > 0 || attachments.length > 0 || pastes.length > 0);
  const handleRemoveAttachment = React.useCallback(
    (index: number) => onRemoveAttachment?.(index),
    [onRemoveAttachment],
  );
  const dictation = useDictation({ value, onChangeText, projectId, draftKey });
  const showMic = dictation.available;
  // A send or a lock ends dictation, keeping the words.
  const { active: dictating, finish: finishDictation } = dictation;
  React.useEffect(() => {
    if (disabled && dictating) finishDictation();
  }, [disabled, dictating, finishDictation]);
  // A recording whose words never arrived waits here, oldest first, until Retry lands them or Discard drops it.
  const keptClip = dictation.active ? undefined : dictation.pending[0];
  const { confirm, dialog: discardDialog } = useConfirmDialog();
  const { height: windowHeight, fontScale } = useWindowDimensions();
  const insets = useSafeComposerInsets();

  // Fold state: focused, or holding anything, keeps the full card open.
  const [focused, setFocused] = React.useState(!!autoFocus);
  // The attach menu is up over an open card: the card stays open under it,
  // whatever happens to the field's focus, until the menu closes. A menu
  // opened from the pill leaves the pill as it is.
  const [attachHold, setAttachHold] = React.useState(false);
  const compactRef = React.useRef(false);
  const handleAttachMenuOpenChange = React.useCallback((menuOpen: boolean) => {
    setAttachHold(menuOpen && !compactRef.current);
  }, []);
  const handleFocus = React.useCallback(() => setFocused(true), []);
  const handleBlur = React.useCallback(() => setFocused(false), []);
  const hasContent =
    value.length > 0 || attachments.length > 0 || pastes.length > 0 || !!header || !!keptClip;
  const held = !collapsible || attachHold || hasContent || dictation.active;
  const compact = !held && !focused;
  compactRef.current = compact;
  const open = useFold(compact, held);
  // The field's height comes from a hidden copy of the text, laid out in the
  // same box. `onContentSizeChange` misses a value set in code (a picked
  // suggestion, a restored draft), and the field then kept its old height.
  const [contentHeight, setContentHeight] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);
  const canExpand = !compact && contentHeight > EXPAND_THRESHOLD;
  // Trash beside expand: one tap empties the text (attachments stay).
  const clearMessage = React.useCallback(() => {
    haptics.tap();
    setExpanded(false);
    onChangeText('');
  }, [onChangeText]);
  const [keyboardHeight, setKeyboardHeight] = React.useState(0);
  React.useEffect(() => {
    if (!expanded) return;
    setKeyboardHeight(getLiveKeyboardHeight());
    const show = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hide = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const subs = [
      Keyboard.addListener(show, (e) => setKeyboardHeight(e.endCoordinates.height || getLiveKeyboardHeight())),
      Keyboard.addListener(hide, () => setKeyboardHeight(0)),
    ];
    return () => subs.forEach((sub) => sub.remove());
  }, [expanded]);
  // Android Back / hide-chevron dismisses the IME without blurring TextInput;
  // blur explicitly so an empty collapsible composer re-collapses cleanly.
  React.useEffect(() => {
    if (Platform.OS !== 'android' || !collapsible || !focused) return;
    return onAndroidKeyboardHide(() => fieldRef.current?.blur?.());
  }, [collapsible, focused]);
  // Empty again: the expanded field returns to its normal height.
  React.useEffect(() => {
    if (!canExpand && expanded) setExpanded(false);
  }, [canExpand, expanded]);
  const fieldRef = React.useRef<TextInputInstance | null>(null);
  const setFieldRef = React.useCallback(
    (node: TextInputInstance | null) => {
      fieldRef.current = node;
      if (typeof inputRef === 'function') inputRef(node);
      else if (inputRef) (inputRef as React.MutableRefObject<TextInputInstance | null>).current = node;
    },
    [inputRef],
  );
  const expandedHeight = Math.max(
    EXPANDED_MIN_HEIGHT,
    windowHeight -
      (insets.top + EXPANDED_HEADER_RESERVE) -
      EXPANDED_BOTTOM_RESERVE -
      (keyboardHeight > 0 ? keyboardHeight : insets.bottom),
  );
  const restingHeight = INPUT_LINE_HEIGHT + INPUT_PADDING_TOP + INPUT_PADDING_BOTTOM;
  const fieldMaxHeight = expanded ? expandedHeight : MAX_INPUT_HEIGHT;
  const fieldHeight = expanded
    ? expandedHeight
    : Math.min(MAX_INPUT_HEIGHT, Math.max(restingHeight, Math.ceil(contentHeight)));

  // Folded, the field lies over the control row (the negative margin takes its
  // height away) with its text beside the add button. Open, both are zero and
  // the field sizes the card by itself.
  const lineHeight = INPUT_LINE_HEIGHT * Math.min(fontScale || 1, INPUT_MAX_FONT_SCALE);
  const pillShiftX = (attachControl !== undefined || onAttach ? PILL_TEXT_LEFT : 4) - INPUT_PADDING_LEFT;
  const pillShiftY = (CONTROL_ROW_HEIGHT - lineHeight) / 2 - INPUT_PADDING_TOP;
  const cardStyle = useAnimatedStyle(() => ({
    padding: interpolate(open.value, [0, 1], [PILL_PADDING, CARD_PADDING]),
  }));
  const fieldSlotStyle = useAnimatedStyle(() => ({
    minHeight: fieldHeight,
    marginBottom: -fieldHeight * (1 - open.value),
  }));
  const fieldShiftStyle = useAnimatedStyle(() => ({
    transform: [
      // Up first, then left: the text goes round the add button, not over it.
      { translateX: pillShiftX * (1 - open.value * open.value) },
      { translateY: pillShiftY * (1 - open.value) },
    ],
  }));
  // The chip stands where the folded text was: it fades in once the text has
  // left, and out before the text is back.
  const chipStyle = useAnimatedStyle(() => ({ opacity: interpolate(open.value, [0.5, 0.9], [0, 1], 'clamp') }));

  const wiredAttachControl = React.useMemo(() => {
    if (!React.isValidElement<{ onMenuOpenChange?: (open: boolean) => void; menuInset?: number }>(attachControl)) {
      return attachControl;
    }
    if (typeof attachControl.type === 'string') return attachControl;
    const existing = attachControl.props.onMenuOpenChange;
    return React.cloneElement(attachControl, {
      menuInset: compact ? PILL_PADDING : CARD_PADDING,
      onMenuOpenChange: (open: boolean) => {
        handleAttachMenuOpenChange(open);
        existing?.(open);
      },
    });
  }, [attachControl, handleAttachMenuOpenChange, compact]);

  const attachSlot =
    wiredAttachControl !== undefined ? (
      <View>{wiredAttachControl}</View>
    ) : onAttach ? (
      <ControlButton
        variant={glass ? 'ghost' : 'secondary'}
        className={glass ? 'shadow-none' : undefined}
        style={glass ? glassSecondaryStyle : undefined}
        onPress={onAttach}
        disabled={disabled}
        accessibilityLabel={attachLabel}>
        <Icon as={Plus} size={22} />
      </ControlButton>
    ) : null;

  const micButton = showMic ? (
    <ControlButton variant="ghost" onPress={dictation.start} disabled={disabled} accessibilityLabel="Dictate">
      <Icon as={Microphone} size={21} />
    </ControlButton>
  ) : null;

  const stopButton =
    busy && onStop ? (
      <ControlButton
        variant={glass ? 'ghost' : 'secondary'}
        className={glass ? 'shadow-none' : undefined}
        style={glass ? glassSecondaryStyle : undefined}
        onPress={() => {
          haptics.medium();
          onStop();
        }}
        accessibilityLabel="Stop">
        {/* The square fills 14/24 of its box: 13pt drawn, level with the + and the arrow. */}
        <StopIcon size={22} className="text-foreground" />
      </ControlButton>
    ) : null;

  // Stop takes Send's place until there is something to send. With no Stop, Send stays.
  // A send being prepared keeps its spinner beside Stop.
  const sendButton =
    busy && onStop && !canSend && !sending ? null : (
      <ControlButton
        variant={canSend ? 'default' : glass ? 'ghost' : 'secondary'}
        className={!canSend && glass ? 'shadow-none' : undefined}
        style={canSend ? { backgroundColor: accent.ctaFill } : idleSendStyle}
        onPress={() => {
          haptics.tap();
          onSubmit();
        }}
        disabled={!canSend || sending}
        accessibilityLabel="Send">
        {sending ? (
          <KortixLoader size="small" />
        ) : (
          <Icon as={ArrowUp} size={21} color={canSend ? accent.ctaOnFill : colors.mutedForeground} />
        )}
      </ControlButton>
    );
  const discardKeptClip = () => {
    if (!keptClip) return;
    confirm({
      title: 'Discard recording?',
      description: "Its words can't be recovered.",
      confirmLabel: 'Discard',
      destructive: true,
      onConfirm: () => dictation.discard(keptClip),
    });
  };

  return (
    // iOS 26+: the system glass lies BEHIND the card's content, never around
    // it. A system menu grows out of the glass its button sits in: with the
    // `+` inside this glass, the whole input turned into the menu.
    // `interactive={false}`: a tap in the text does not bounce the card.
    <View>
      {glass ? (
        <LiquidGlass radius={CARD_RADIUS} interactive={false} style={StyleSheet.absoluteFill}>
          {null}
        </LiquidGlass>
      ) : null}
      <Animated.View className={glass ? undefined : FROSTED_CARD_CLASS} style={[CARD_CORNER_STYLE, cardStyle]}>
        {Platform.OS === 'ios' && !glass && BLUR_AVAILABLE && BlurView ? (
          <BlurView
            intensity={FROSTED[isDark ? 'dark' : 'light'].intensity}
            tint={isDark ? 'dark' : 'light'}
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        {glass ? null : (
          <View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: withAlpha(colors.background, FROSTED[isDark ? 'dark' : 'light'].tintAlpha) }]}
          />
        )}
        {/* The voice glow: behind the content, over the card's own background. */}
        {showMic ? (
          <DictationGlow
            levels={dictation.levels}
            active={dictation.state === 'listening'}
            radius={CARD_RADIUS}
            dark={isDark}
          />
        ) : null}
        {header ? <View className="px-2 pb-1 pt-1">{header}</View> : null}

        {keptClip ? (
          <View className="flex-row items-center gap-2 pb-1 pl-2">
            <Text variant="muted" numberOfLines={1} className="flex-1">
              {dictation.pending.length > 1
                ? `${dictation.pending.length} recordings not transcribed`
                : 'Recording not transcribed'}
            </Text>
            <Button
              variant="ghost"
              size="sm"
              className="rounded-full"
              hitSlop={COMPOSER_CONTROL_HIT_SLOP}
              onPress={discardKeptClip}
              accessibilityLabel="Discard recording">
              <Text>Discard</Text>
            </Button>
            <Button
              variant={glass ? 'ghost' : 'secondary'}
              size="sm"
              className={glass ? 'rounded-full shadow-none' : 'rounded-full'}
              style={glass ? glassSecondaryStyle : undefined}
              hitSlop={COMPOSER_CONTROL_HIT_SLOP}
              onPress={() => dictation.retry(keptClip)}
              disabled={disabled}
              accessibilityLabel="Transcribe recording again">
              <Text>Retry</Text>
            </Button>
          </View>
        ) : null}

        {attachments.length > 0 || pastes.length > 0 ? (
          <View className="pb-1">
            <ComposerAttachmentTiles
              files={attachments}
              disabled={disabled}
              uploads={attachmentUploads}
              onRemove={handleRemoveAttachment}
              pastes={pastes}
              onRemovePaste={onRemovePaste}
              onOpenPaste={onOpenPaste}
            />
          </View>
        ) : null}


        <Animated.View style={fieldSlotStyle}>
        {compact && !disabled ? (
          // The rest of the pill opens the card too, not only the line of text.
          <Pressable accessible={false} style={StyleSheet.absoluteFill} onPress={() => fieldRef.current?.focus()} />
        ) : null}
        <Animated.View style={fieldShiftStyle}>
        <TextInput
          ref={setFieldRef}
          value={value}
          onChangeText={onChangeText}
          onSelectionChange={onSelectionChange}
          maxLength={maxLength}
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          selectionColor={accent.selection}
          // The scale itself, not only its cap: Android's field sizes its text once
          // and keeps it until a prop changes, so a new system text size never showed.
          maxFontSizeMultiplier={Math.min(Math.max(fontScale || 1, 1), INPUT_MAX_FONT_SCALE)}
          multiline
          // The words land when Done finishes; typing meanwhile would be overwritten.
          editable={!disabled && !dictation.active}
          autoFocus={autoFocus}
          onFocus={handleFocus}
          onBlur={handleBlur}
          scrollEnabled={expanded || contentHeight > MAX_INPUT_HEIGHT}
          accessibilityLabel={placeholder}
          className="text-foreground"
          style={{
          fontFamily: INPUT_FONT_FAMILY,
          fontSize: mobileType.conversation.fontSize,
          lineHeight: INPUT_LINE_HEIGHT,
          // Measured by the hidden copy below; capped, then the field scrolls.
          // Folded it is one line, so a long placeholder is cut and not wrapped over the row.
          height: compact ? INPUT_PADDING_TOP + lineHeight : fieldHeight,
          maxHeight: fieldMaxHeight,
          paddingLeft: INPUT_PADDING_LEFT,
          // Room for the clear and expand controls at the top right, or for mic and send in the pill.
          paddingRight: compact ? pillShiftX + PILL_CONTROLS_INSET : canExpand ? TOP_CONTROLS_INSET : 10,
          paddingTop: INPUT_PADDING_TOP,
          paddingBottom: compact ? 0 : INPUT_PADDING_BOTTOM,
          textAlignVertical: 'top',
          ...(Platform.OS === 'android' ? { includeFontPadding: false, fontVariant: LITERAL_FIELD_VARIANTS } : null),
          }}
        />
        </Animated.View>
        {compact ? null : (
          <Text
            aria-hidden
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            pointerEvents="none"
            maxFontSizeMultiplier={INPUT_MAX_FONT_SCALE}
            onLayout={(e) => {
              const next = Math.ceil(e.nativeEvent.layout.height);
              setContentHeight((prev) => (prev === next ? prev : next));
            }}
            style={[
              styles.sizer,
              {
                fontFamily: INPUT_FONT_FAMILY,
                fontSize: mobileType.conversation.fontSize,
                lineHeight: INPUT_LINE_HEIGHT,
                paddingLeft: INPUT_PADDING_LEFT,
                paddingRight: canExpand ? TOP_CONTROLS_INSET : 10,
                paddingTop: INPUT_PADDING_TOP,
                paddingBottom: INPUT_PADDING_BOTTOM,
              },
            ]}>
            {/* A trailing newline still takes a line; the zero-width space keeps it. */}
            {(value || placeholder || ' ') + '\u200b'}
          </Text>
        )}
        {canExpand ? (
          <View className="absolute right-0 top-0 flex-row">
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              hitSlop={8}
              onPress={clearMessage}
              accessibilityLabel="Clear the message">
              <Icon as={Trash} size={17} className="text-muted-foreground" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="rounded-full"
              hitSlop={8}
              onPress={() => setExpanded((open) => !open)}
              accessibilityLabel={expanded ? 'Collapse the message field' : 'Expand the message field'}>
              <Icon as={expanded ? ArrowsIn : ArrowsOut} size={17} className="text-muted-foreground" />
            </Button>
          </View>
        ) : null}
        </Animated.View>

        {/* skipEntering: the row fades only when it swaps, not when the composer mounts. */}
        <LayoutAnimationConfig skipEntering>
          <View pointerEvents="box-none" style={{ height: CONTROL_ROW_HEIGHT }}>
            {dictation.active ? (
              <Animated.View
                key="listening"
                entering={ROW_IN}
                exiting={ROW_OUT}
                style={ROW_LAYER}
                className="flex-row items-center gap-2">
                <ControlButton
                  variant={glass ? 'ghost' : 'secondary'}
                  className={glass ? 'shadow-none' : undefined}
                  style={glass ? glassSecondaryStyle : undefined}
                  onPress={dictation.cancel}
                  accessibilityLabel="Cancel dictation">
                  <Icon as={X} size={20} />
                </ControlButton>
                <DictationWaveform
                  levels={dictation.levels}
                  listening={dictation.state === 'listening'}
                />
                <ControlButton
                  variant="default"
                  onPress={dictation.finish}
                  disabled={dictation.state === 'stopping'}
                  accessibilityLabel="Done dictating">
                  {dictation.state === 'stopping' ? (
                    <KortixLoader size="small" />
                  ) : (
                    <Icon as={Check} size={20} />
                  )}
                </ControlButton>
              </Animated.View>
            ) : (
              <Animated.View
                key="controls"
                pointerEvents="box-none"
                entering={ROW_IN}
                exiting={ROW_OUT}
                style={ROW_LAYER}
                className="flex-row items-center gap-2">
                {attachSlot}
                <Animated.View
                  pointerEvents={compact ? 'none' : 'box-none'}
                  accessibilityElementsHidden={compact}
                  importantForAccessibility={compact ? 'no-hide-descendants' : 'auto'}
                  style={chipStyle}
                  className="flex-1 flex-row items-center gap-2">
                  {chip ? (
                    <Button
                      variant={glass && chip.variant === 'secondary' ? 'ghost' : chip.variant}
                      size="sm"
                      className={cn('shrink rounded-full', glass && chip.variant === 'secondary' && 'shadow-none')}
                      style={glass && chip.variant === 'secondary' ? glassSecondaryStyle : undefined}
                      hitSlop={COMPOSER_CONTROL_HIT_SLOP}
                      onPress={onChipPress}
                      disabled={disabled}
                      accessibilityLabel={`Agent and model, ${chip.label}`}>
                      <Text
                        numberOfLines={1}
                        maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}
                        className="shrink">
                        {chip.label}
                      </Text>
                      <Icon as={CaretDown} size={15} className="text-muted-foreground" />
                    </Button>
                  ) : null}
                  {accessory}
                </Animated.View>
                {micButton}
                {stopButton}
                {sendButton}
              </Animated.View>
            )}
          </View>
        </LayoutAnimationConfig>
        {discardDialog}
      </Animated.View>
    </View>
  );
});
