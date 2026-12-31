/**
 * NativeSheet — `KortixBottomSheetModal` on iOS: the system sheet
 * (UISheetPresentationController, the iOS 26 Liquid Glass sheet) through
 * `FormSheet` from `react-native-screens/experimental`. Native grabber, native
 * detents, native pan-to-dismiss, the native dimming; the corner radius is `SHEET_RADIUS`.
 *
 * It keeps gorhom's `BottomSheetModal` ref (`present`, `dismiss`, `close`,
 * `snapToIndex`, …), so every call site is unchanged. `KortixBottomSheetModal`
 * picks it once per binary (`NATIVE_SHEET_AVAILABLE`); Android and an iOS
 * binary without `RNSFormSheetHost` keep gorhom.
 *
 * How the native side behaves (react-native-screens 4.30.1,
 * `ios/gamma/modals/form-sheet/`):
 * - `isOpen` true presents from the top-most presented view controller of the
 *   host's window (`RNSPresentationSourceProvider`), so a sheet opened from
 *   inside another sheet stacks on it. Dismissing a lower sheet tears down the
 *   ones above it; each of those reports `onNativeDismiss`.
 * - The host draws nothing and takes no touch (`hitTest` returns nil); its
 *   children are mounted in the sheet's own view and laid out at the sheet's
 *   size (the host is a root node kind sized from the native view).
 * - `onDismiss` fires after a dismissal from `isOpen` false finishes;
 *   `onNativeDismiss` after a swipe down or a backdrop tap. Either one ends the
 *   sheet here: the body unmounts (as gorhom unmounts a modal's content), then
 *   the call site's `onChange(-1)` and `onDismiss` run.
 * - Detents are set only as a list, and the selected detent only on open
 *   (`initialDetentIndex`). A detent list change while open re-applies the
 *   list and keeps the selected identifier (`"0"`, `"1"`, …).
 *
 * gorhom features with no native counterpart, and what this does instead:
 * - `snapToIndex(i)` while open: no native call selects a detent. It undoes
 *   `expand()` / `snapToPosition()` (the only uses: back from a pushed view),
 *   which returns to detent 0. Any other index is a no-op.
 * - `expand()` / `snapToPosition(p)`: a content-sized sheet gets a minimum
 *   height of the maximum detent; a fixed-detent sheet lists only the full
 *   detent until `collapse()` / `snapToIndex()`.
 * - A content-sized sheet is measured before it presents: it mounts closed,
 *   its box lays out at the sheet's width, and it presents at that height as
 *   one custom detent (`contentDetent`), up to the maximum height. Not
 *   `fitToContents`: that wrapper reports its height only after it is
 *   mounted, so a sheet mounted open resolved height 0, which falls back to
 *   the full detent (opaque and edge to edge on iOS 26). Once it rests, a
 *   new content height moves the detent.
 * - `backdropComponent` (the lighter backdrops), `topInset`, `handleComponent`,
 *   `animationConfigs`, `enableOverDrag`, `keyboardBehavior`,
 *   `keyboardBlurBehavior` and `android_keyboardInputMode` have no effect: the
 *   system dims, stops the full detent under the status bar, draws the
 *   grabber and runs its own motion. The keyboard is handled by the content
 *   parts (`sheet-parts.tsx`).
 * - `enableContentPanningGesture={false}` turns off
 *   `prefersScrollingExpandsWhenScrolledToEdge`; a drag on a scroll view does
 *   not resize the sheet, but iOS can still dismiss it from a scroll at its top.
 * - `onAnimate` runs with `toIndex` -1 when the sheet starts to leave the
 *   screen (`dismiss()`, a swipe down, a backdrop tap, a full-screen page over
 *   it), and from -1 to its detent once it is back on screen: it opens, a swipe
 *   is let go, the page over it closes. A move between detents reports only its
 *   end (`onChange`). `onDismiss` alone says that the sheet is gone.
 * - gorhom's `stackBehavior` ("switch": hide the lower sheet) has no
 *   counterpart: native sheets stack.
 */
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import * as React from 'react';
// A namespace import: a component test that mocks `react-native` with only the
// names its own graph uses still loads this module. `Platform` is imported
// directly so Expo can tree-shake platform branches.
import * as RN from 'react-native';
import { Platform } from 'react-native';
import type { ViewStyle } from 'react-native';
import type { BottomSheetModal, BottomSheetModalProps } from '@gorhom/bottom-sheet';
import type { FormSheetProps } from 'react-native-screens/experimental';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColorScheme } from 'nativewind';

import { getSheetBg } from '@/lib/theme-colors';
import { SHEET_RADIUS, detentsKey } from '@/lib/ui/sheet-detents';
import {
  BOGUS_PARTIAL_SHEET_Y,
  contentDetent,
  hasNativeComponent,
  nativeSheetBoxBelowScreen,
  nativeSheetContentWidth,
  nativeSheetHiddenBottom,
  nativeSheetMaxHeight,
  resolveNativeDetents,
  supportsNativeSheet,
} from '@/lib/ui/native-sheet';
import { PinnedBarShiftContext } from '@/components/kortix/pinned-bar';
import { SheetSettledContext } from '@/components/kortix/sheet-settled';
import { SurfaceContext } from '@/components/kortix/surface-context';
import { NativeSheetContext, type NativeSheetApi } from '@/components/kortix/native-sheet-context';

/** The native sheet is in this binary (iOS, `RNSFormSheetHost` registered). Fixed per launch. */
export const NATIVE_SHEET_AVAILABLE = supportsNativeSheet(
  Platform?.OS,
  Platform?.OS === 'ios' && hasNativeComponent('RNSFormSheetHost')
);

// `require` only when the binary has the component: no gamma module loads on
// Android or on a binary without it.
const FormSheet: ((props: FormSheetProps) => React.JSX.Element) | null = NATIVE_SHEET_AVAILABLE
  ? require('react-native-screens/experimental').FormSheet
  : null;

/**
 * iOS 26 draws the sheet's own Liquid Glass background when the content view
 * is clear (react-native-screens leaves it clear without
 * `nativeContainerStyle.backgroundColor`). Before 26 a clear sheet is
 * see-through, so it gets the sheet colour.
 */
const SYSTEM_SHEET_GLASS =
  Platform?.OS === 'ios' && Number.parseInt(String(Platform?.Version), 10) >= 26;

type Phase = 'closed' | 'open' | 'closing';

export interface NativeSheetProps extends BottomSheetModalProps {
  /** The title row (or the handle spacer), drawn at the top of the content. */
  header: React.ReactNode;
  /** `false`: the sheet stops at its highest snap point (`resolveNativeDetents`). */
  nativeFullDetent?: boolean;
}

type NativeSheetPresentedHandle = {
  dismiss: () => void;
  onReopen: () => void;
  snapToIndex: (index: number) => void;
  snapToPosition: (position: string | number) => void;
  expand: () => void;
  collapse: () => void;
};

/**
 * Closed shell for `NativeSheet`. ~74 sheets stay mounted across the tree
 * while closed; returning `null` here skips `useWindowDimensions`,
 * `useSafeAreaInsets`, `useColorScheme`, `useSharedValue`, `resolveNativeDetents`,
 * and every effect until `present()` actually opens the sheet.
 */
export const NativeSheet = React.forwardRef<BottomSheetModal, NativeSheetProps>(function NativeSheet(props, ref) {
  const [phase, setPhase] = React.useState<Phase>('closed');
  const [data, setData] = React.useState<unknown>(undefined);
  const phaseRef = React.useRef<Phase>('closed');
  const presentedRef = React.useRef<NativeSheetPresentedHandle | null>(null);
  const setPhaseBoth = React.useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  React.useImperativeHandle(
    ref,
    () =>
      ({
        present: (next?: unknown) => {
          // A sheet is a new context: a keyboard left up from the screen
          // behind would cover it (the gorhom path does the same).
          RN.Keyboard.dismiss();
          setData(next);
          if (phaseRef.current === 'open') return;
          presentedRef.current?.onReopen();
          setPhaseBoth('open');
        },
        dismiss: () => {
          if (presentedRef.current) presentedRef.current.dismiss();
          else if (phaseRef.current === 'open') setPhaseBoth('closed');
        },
        close: () => {
          if (presentedRef.current) presentedRef.current.dismiss();
          else if (phaseRef.current === 'open') setPhaseBoth('closed');
        },
        forceClose: () => {
          if (presentedRef.current) presentedRef.current.dismiss();
          else if (phaseRef.current === 'open') setPhaseBoth('closed');
        },
        snapToIndex: (to: number) => presentedRef.current?.snapToIndex(to),
        snapToPosition: (position: string | number) => presentedRef.current?.snapToPosition(position),
        expand: () => presentedRef.current?.expand(),
        collapse: () => presentedRef.current?.collapse(),
      }) as unknown as BottomSheetModal,
    [setPhaseBoth]
  );

  if (!FormSheet || phase === 'closed') return null;

  return (
    <NativeSheetPresented
      {...props}
      phase={phase}
      phaseRef={phaseRef}
      data={data}
      setPhaseBoth={setPhaseBoth}
      presentedRef={presentedRef}
    />
  );
});

interface NativeSheetPresentedProps extends NativeSheetProps {
  phase: Exclude<Phase, 'closed'>;
  phaseRef: React.MutableRefObject<Phase>;
  data: unknown;
  setPhaseBoth: (next: Phase) => void;
  presentedRef: React.RefObject<NativeSheetPresentedHandle | null>;
}

function NativeSheetPresented({
  header,
  children,
  snapPoints,
  enableDynamicSizing = true,
  index = 0,
  enablePanDownToClose = true,
  enableContentPanningGesture = true,
  maxDynamicContentSize,
  footerComponent,
  backgroundStyle,
  onAnimate,
  onChange,
  onDismiss,
  nativeFullDetent = true,
  phase,
  phaseRef,
  data,
  setPhaseBoth,
  presentedRef,
}: NativeSheetPresentedProps) {
  const { width: windowWidth, height: windowHeight } = RN.useWindowDimensions();
  // The screen's insets. A sheet opened inside a content-sized sheet reads that
  // sheet's override (bottom 0), so the outermost sheet passes the real ones down.
  const contextInsets = useSafeAreaInsets();
  const insets = React.useContext(ScreenInsetsContext) ?? contextInsets;
  const maxHeight = nativeSheetMaxHeight(windowHeight, insets.top, insets.bottom);
  const key = detentsKey(snapPoints);
  const { detents: baseDetents, initialIndex } = React.useMemo(
    () =>
      resolveNativeDetents({
        snapPoints,
        dynamicSizing: enableDynamicSizing !== false,
        index,
        maxHeight,
        fullDetent: nativeFullDetent,
      }),
    // Keyed by value: most call sites pass an inline array.
    [key, enableDynamicSizing, index, maxHeight, nativeFullDetent]
  );
  const fit = baseDetents === 'fitToContents';
  const [expanded, setExpanded] = React.useState(false);
  /** The detent the sheet rests at (index into the call site's detents). */
  const [detentAt, setDetentAt] = React.useState(initialIndex);
  const [settled, setSettled] = React.useState(false);
  /** A content-sized sheet's measured body height: null until it has laid out, and it presents only then. */
  const [contentHeight, setContentHeight] = React.useState<number | null>(null);
  /** The body's latest laid-out height, also while the sheet presents: applied once it rests. */
  const latestHeightRef = React.useRef<number | null>(null);
  // Set by `onWillAppear`: the sheet reached the screen. A dismiss before it
  // ends the sheet at once (there is no native dismissal to wait for).
  const appearedRef = React.useRef(false);
  const detents = !fit && expanded ? [1] : baseDetents;

  const detentAtRef = React.useRef(detentAt);
  const onAnimateRef = React.useRef(onAnimate);
  const onChangeRef = React.useRef(onChange);
  const onDismissRef = React.useRef(onDismiss);
  React.useLayoutEffect(() => {
    detentAtRef.current = detentAt;
    onAnimateRef.current = onAnimate;
    onChangeRef.current = onChange;
    onDismissRef.current = onDismiss;
  }, [detentAt, onAnimate, onChange, onDismiss]);

  // `native`: a swipe down, a backdrop tap, or a lower sheet torn down. The
  // native side has set its own `isOpen` to false, so the sheet always ends:
  // an `isOpen` left true here would never present again.
  const finish = React.useCallback(
    (native: boolean) => {
      // Idempotency guard: ignore duplicate dismiss events after already closed.
      if (phaseRef.current === 'closed') return;
      // `present()` during a close from code: the native side presents again on
      // its own, so ignore the stale `onDismiss` from the prior dismissal.
      if (!native && phaseRef.current === 'open') return;
      appearedRef.current = false;
      setPhaseBoth('closed');
      onChangeRef.current?.(-1, 0, 0 as never);
      onDismissRef.current?.();
    },
    [phaseRef, setPhaseBoth]
  );

  const dismiss = React.useCallback(() => {
    if (phaseRef.current !== 'open') return;
    onAnimateRef.current?.(detentAtRef.current, -1, 0, 0);
    if (!appearedRef.current) {
      phaseRef.current = 'closing';
      finish(false);
      return;
    }
    setPhaseBoth('closing');
  }, [finish, phaseRef, setPhaseBoth]);

  React.useImperativeHandle(
    presentedRef,
    () => ({
      dismiss,
      onReopen: () => {
        setExpanded(false);
        setDetentAt(initialIndex);
      },
      snapToIndex: (to: number) => {
        if (to < 0) dismiss();
        else {
          setExpanded(false);
          setDetentAt(to);
        }
      },
      snapToPosition: (position: string | number) => {
        const full = typeof position === 'string' ? position.trim() === '100%' : position >= maxHeight;
        if (full) setExpanded(true);
      },
      expand: () => setExpanded(true),
      collapse: () => setExpanded(false),
    }),
    [dismiss, initialIndex, maxHeight]
  );

  // A body that never lays out must not leave the sheet unopened: after
  // `MEASURE_FALLBACK_MS` it presents at the full detent.
  const waitingForHeight = fit && phase === 'open' && contentHeight === null;
  React.useEffect(() => {
    if (!waitingForHeight) return;
    const timer = setTimeout(() => setContentHeight((now) => now ?? maxHeight), MEASURE_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [waitingForHeight, maxHeight]);

  const footerPosition = Reanimated.useSharedValue(0);
  const { colorScheme } = useColorScheme();

  const explicitBackground = (RN.StyleSheet.flatten(backgroundStyle) as ViewStyle | undefined)?.backgroundColor as
    | string
    | undefined;
  const background = explicitBackground ?? (SYSTEM_SHEET_GLASS ? undefined : getSheetBg(colorScheme === 'dark'));
  const api = React.useMemo<NativeSheetApi>(() => ({ dismiss, surface: background ?? null }), [dismiss, background]);
  // A content-sized detent is measured above the home indicator: UIKit puts
  // the bottom safe area under the content (\`RNSFormSheetDetentResolver.mm\`,
  // a custom detent). A body that pads \`insets.bottom\` would pad it twice, so
  // inside a content-sized sheet the bottom inset reads 0. A fixed-detent
  // sheet's content reaches the screen edge and keeps the real inset.
  const contentInsets = React.useMemo(() => ({ ...insets, bottom: 0 }), [insets]);

  // A content-sized sheet presents once its body has a height, at that height.
  const measuring = fit && contentHeight === null;
  const onContentLayout = fit
    ? (event: RN.LayoutChangeEvent) => {
        const height = Math.ceil(event.nativeEvent.layout.height);
        latestHeightRef.current = height;
        // The first layout is the measurement. After it, only a sheet at rest
        // follows its content: while UIKit presents it the box can lay out at
        // a width that is not yet the sheet's (the host has no size yet).
        if (contentHeight === null || (settled && height !== contentHeight)) setContentHeight(height);
      }
    : undefined;

  if (!FormSheet) return null;

  const Footer = footerComponent;
  // A content-sized sheet is as tall as this box: capped at the maximum detent
  // (so a long body scrolls instead of running off the sheet), and held at it
  // while expanded.
  const cap = Math.min(maxHeight, maxDynamicContentSize ?? Number.POSITIVE_INFINITY);
  const boxStyle: ViewStyle = fit
    ? {
        maxHeight: cap,
        minHeight: expanded ? cap : undefined,
        // Before it is presented the host has no width: measure at the sheet's.
        ...(measuring ? { width: nativeSheetContentWidth(windowWidth, SYSTEM_SHEET_GLASS) } : null),
      }
    : {
        ...styles.fill,
        // The native host initially has no size. Bound Yoga before its first
        // layout: otherwise a long list sizes the host to its content, leaving
        // no scroll range and putting bottom controls below the screen.
        height: maxHeight + insets.bottom,
        maxHeight: maxHeight + insets.bottom,
      };
  const body = (
    typeof children === 'function' ? (children as (props: { data?: unknown }) => React.ReactNode)({ data }) : children
  ) as React.ReactNode;

  return (
    <FormSheet
      isOpen={phase === 'open' && !measuring}
      detents={fit ? [contentDetent(contentHeight ?? maxHeight, maxHeight)] : detents}
      initialDetentIndex={fit ? 0 : Math.min(initialIndex, (detents as number[]).length - 1)}
      // No grabber on any sheet (owner, 2026-12-08): the title row's × and a swipe down close it.
      prefersGrabberVisible={false}
      preferredCornerRadius={SHEET_RADIUS}
      preventNativeDismiss={enablePanDownToClose === false}
      prefersScrollingExpandsWhenScrolledToEdge={enableContentPanningGesture !== false}
      nativeContainerStyle={background ? { backgroundColor: background } : undefined}
      onWillAppear={() => {
        appearedRef.current = true;
      }}
      onWillDisappear={() => {
        // A close from code was reported by `dismiss`.
        if (phaseRef.current === 'open') onAnimateRef.current?.(detentAt, -1, 0, 0);
      }}
      onDidAppear={() => {
        // If a dismiss interrupted the open, the native side finishes opening before it closes.
        if (phaseRef.current !== 'open') return;
        onAnimateRef.current?.(-1, detentAt, 0, 0);
        setSettled(true);
        // A body that changed height while the sheet presented (a list that
        // loaded) sends no new layout once it rests: apply the latest one.
        if (fit && latestHeightRef.current !== null) setContentHeight(latestHeightRef.current);
        onChangeRef.current?.(fit ? 0 : initialIndex, 0, 0 as never);
      }}
      onDetentChanged={(event) => {
        const at = event.nativeEvent.index;
        // While expanded a fixed-detent sheet lists only the full detent.
        const reported = !fit && expanded ? (baseDetents as number[]).length - 1 : at;
        setDetentAt(reported);
        onChangeRef.current?.(reported, 0, 0 as never);
      }}
      onDismiss={() => finish(false)}
      onNativeDismiss={() => finish(true)}>
      <NativeSheetContext.Provider value={api}>
        <SurfaceContext.Provider value={background ? 'sheet' : 'glass'}>
          <SheetSettledContext.Provider value={settled}>
            {/* A sheet opened from inside another sheet's `SheetFill` must not inherit its shift. */}
            <PinnedBarShiftContext.Provider value={null}>
             <ScreenInsetsContext.Provider value={insets}>
             <SafeAreaInsetsContext.Provider value={fit ? contentInsets : insets}>
              {/* A fixed-detent sheet can stand at full height, where UIKit
                  does not move it for the keyboard: the box shrinks above the
                  keyboard instead, so a Save row under a scrolling form stays
                  reachable. A content-sized sheet is lifted by UIKit itself. */}
              <SheetBox
                fit={fit}
                avoid={!fit && (expanded || (baseDetents as number[])[detentAt] === 1)}
                fraction={fit || expanded ? 1 : ((baseDetents as number[])[detentAt] ?? 1)}
                maxHeight={maxHeight}
                bottomInset={insets.bottom}
                windowHeight={windowHeight}
                settled={settled}
                onContentLayout={onContentLayout}
                style={boxStyle}>
                {header}
                {body}
                {/* gorhom renders `footerComponent` as a component, so does this. */}
                {Footer ? <Footer animatedFooterPosition={footerPosition} /> : null}
              </SheetBox>
             </SafeAreaInsetsContext.Provider>
             </ScreenInsetsContext.Provider>
            </PinnedBarShiftContext.Provider>
          </SheetSettledContext.Provider>
        </SurfaceContext.Provider>
      </NativeSheetContext.Provider>
    </FormSheet>
  );
}

const styles = { fill: { flex: 1 } } satisfies Record<string, ViewStyle>;

/** How long a content-sized sheet waits for its body's first layout before it presents anyway. */
const MEASURE_FALLBACK_MS = 400;

/**
 * Minimum wall-clock window before accepting a stabilized partial-detent frame.
 * Covers 120 Hz ProMotion where a fixed frame count (~12 frames = 100 ms) captured mid-flight Y.
 */
const MEASURE_MIN_ELAPSED_MS = 320;
/** Minimum steady window before concluding window Y stopped moving. */
const MEASURE_STABLE_WINDOW_MS = 32;
/** Hard wall-clock ceiling so continuously shifting frames still terminate. */
const MEASURE_MAX_ELAPSED_MS = 600;
/** Frame safety cap for synchronous test harnesses where wall time does not advance. */
const MEASURE_SAFETY_MAX_FRAMES = 120;
/** Duration of the smooth bottom-inset transition on detent snaps (iOS sheet curve). */
const DETENT_INSET_DURATION_MS = 220;

/** A host view's `measureInWindow` (optional: a test renderer has none). */
type MeasurableNode = { measureInWindow?: (callback: (x: number, y: number, width: number, height: number) => void) => void };

/**
 * The screen's real safe-area insets, carried past an override: a
 * content-sized sheet's bottom 0, and the Settings page sheet's top 0
 * (`SettingsSheet.tsx`). The sheet's height comes from these: a top 0 made a
 * sheet opened from Settings ~59pt taller than the visible sheet, and its
 * bottom bar (Fire now, Create schedule, Save) sat below the screen.
 */
const ScreenInsetsContext = React.createContext<ReturnType<typeof useSafeAreaInsets> | null>(null);
/** Provide it above a safe-area override, with the insets read before the override. */
export const NativeSheetScreenInsets = ScreenInsetsContext;

/** Loaded on the first fixed-detent native sheet only (the app root's `KeyboardProvider` has loaded the package on iOS). */
let keyboardAvoidingView: typeof import('react-native-keyboard-controller').KeyboardAvoidingView | null = null;

/**
 * The sheet's content box. At the full detent the box shrinks above the
 * keyboard: UIKit cannot raise a full-height sheet, so the keyboard would
 * cover its bottom (a Save row under a form). The box's frame is relative to
 * the sheet (y 0), so the offset is the sheet's top on screen,
 * `windowHeight − boxHeight`, and the padding comes out as the keyboard's
 * overlap with the box. Below the full detent UIKit lifts the sheet itself, so
 * the avoider is off there (`enabled`) and never pads twice. A content-sized
 * sheet is lifted by UIKit too and keeps a plain View.
 *
 * At a partial detent the box can keep the full detent's height while only
 * its top is on screen (`nativeSheetHiddenBottom`). The content then ends that
 * much above the box's bottom, so `flex: 1`, a `PinnedBar` and a list's last
 * row end at the visible edge, as in gorhom's `SheetFill`. Without it the
 * picker's Agent · Model tabs sat below the screen on iOS.
 *
 * Once the sheet rests, the box measures its frame in the window
 * (`measureInWindow`, polled each frame until it holds still) and the part
 * below the screen replaces the estimate (`nativeSheetBoxBelowScreen`). A
 * detent change drops the measurement until the sheet rests again.
 */
function SheetBox({
  fit,
  avoid,
  fraction,
  maxHeight,
  bottomInset,
  windowHeight,
  settled,
  onContentLayout,
  style,
  children,
}: {
  fit: boolean;
  /** A content-sized sheet's box height, for its detent. */
  onContentLayout?: (event: RN.LayoutChangeEvent) => void;
  avoid: boolean;
  /** The detent the sheet rests at, as a fraction of the maximum detent. */
  fraction: number;
  maxHeight: number;
  bottomInset: number;
  windowHeight: number;
  /** The sheet finished presenting (`onDidAppear`): its frame can be measured. */
  settled: boolean;
  style: ViewStyle;
  children: React.ReactNode;
}) {
  const [boxHeight, setBoxHeight] = React.useState<number | null>(null);
  /** The content view: its top is the box's top (the box has no padding). */
  const contentRef = React.useRef<React.ComponentRef<typeof RN.View> | null>(null);
  /** The measured part below the screen, for the detent `fraction` it was taken at. */
  const [measured, setMeasured] = React.useState<{ fraction: number; below: number } | null>(null);
  const estimate = nativeSheetHiddenBottom({ boxHeight: boxHeight ?? 0, fraction, maxHeight, bottomInset });
  // Full detent (`fraction >= 1`) never hides content below the screen.
  const hidden = fraction >= 1 ? 0 : measured && measured.fraction === fraction ? measured.below : estimate;
  const reducedMotion = useReduceMotion();
  const animatedHidden = Reanimated.useSharedValue(hidden);
  const hasLaidOutRef = React.useRef(false);

  React.useEffect(() => {
    if (fit) return;
    if (!hasLaidOutRef.current) {
      if (boxHeight === null) {
        animatedHidden.value = 0;
        return;
      }
      hasLaidOutRef.current = true;
      // Snap on the first layout so pinned bars start on the visible edge without sliding in.
      animatedHidden.value = hidden;
      return;
    }
    animatedHidden.value =
      reducedMotion || typeof Reanimated.withTiming !== 'function'
        ? hidden
        : Reanimated.withTiming(hidden, {
            duration: DETENT_INSET_DURATION_MS,
            easing: Reanimated.Easing.bezier(0.32, 0.72, 0, 1),
          });
  }, [fit, boxHeight, hidden, reducedMotion, animatedHidden]);

  const animatedInsetStyle = Reanimated.useAnimatedStyle(
    () => ({
      marginBottom: animatedHidden.value,
    }),
    [animatedHidden],
  );

  React.useEffect(() => {
    if (fit) return;
    // Full detent (`fraction >= 1`): `below` is always 0. Do not poll `measureInWindow`
    // mid-flight during a partial -> full snap (on 120 Hz ProMotion that locked a stale
    // non-zero marginBottom at full height).
    if (fraction >= 1) {
      setMeasured(null);
      return;
    }
    const node = contentRef.current as MeasurableNode | null;
    const measureInWindow = node?.measureInWindow?.bind(node);
    if (!settled || boxHeight === null || !measureInWindow) return;
    const raf = globalThis.requestAnimationFrame;
    const cancel = globalThis.cancelAnimationFrame;
    const startedAt = Date.now();
    let live = true;
    let handle: number | undefined;
    let frames = 0;
    let still = 0;
    let lastY = Number.NaN;
    let stableSince = 0;
    const tick = () => {
      measureInWindow((_x, y) => {
        if (!live) return;
        const elapsed = Date.now() - startedAt;
        if (Math.abs(y - lastY) < 0.5) {
          still += 1;
        } else {
          still = 0;
          stableSince = elapsed;
        }
        lastY = y;
        frames += 1;
        const stabilized =
          still >= 2 &&
          elapsed >= MEASURE_MIN_ELAPSED_MS &&
          elapsed - stableSince >= MEASURE_STABLE_WINDOW_MS;
        const timedOut = elapsed >= MEASURE_MAX_ELAPSED_MS || frames >= MEASURE_SAFETY_MAX_FRAMES;
        if (!stabilized && !timedOut && raf) {
          handle = raf(tick);
          return;
        }
        // Ignore bogus Fabric modal-local coordinates (`y <= 16`) at a partial detent:
        // keep the analytical `nativeSheetHiddenBottom` estimate so pinned controls stay visible.
        if (y <= BOGUS_PARTIAL_SHEET_Y) {
          setMeasured(null);
          return;
        }
        const below = nativeSheetBoxBelowScreen({
          y,
          height: boxHeight,
          windowHeight,
          detentFraction: fraction,
        });
        setMeasured({ fraction, below });
      });
    };
    tick();
    return () => {
      live = false;
      if (handle !== undefined) cancel?.(handle);
    };
  }, [fit, settled, fraction, boxHeight, windowHeight]);

  // One element type per sheet (a detent change must not remount the form):
  // a fixed-detent sheet always renders the avoider and switches it with `enabled`.
  if (fit)
    return (
      <RN.View onLayout={onContentLayout} style={style}>
        {children}
      </RN.View>
    );
  keyboardAvoidingView ??= (require('react-native-keyboard-controller') as typeof import('react-native-keyboard-controller'))
    .KeyboardAvoidingView;
  const Avoiding = keyboardAvoidingView;
  const AnimatedView = Reanimated.default.View;
  return (
    <Avoiding
      behavior="padding"
      enabled={avoid}
      keyboardVerticalOffset={boxHeight === null ? 0 : Math.max(0, windowHeight - boxHeight)}
      onLayout={(e) => setBoxHeight(e.nativeEvent.layout.height)}
      style={style}>
      <RN.View ref={contentRef} style={styles.fill}>
        <AnimatedView style={[styles.fill, animatedInsetStyle]}>
          {children}
        </AnimatedView>
      </RN.View>
    </Avoiding>
  );
}
