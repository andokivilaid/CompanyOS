/**
 * A Mermaid fence in a message: one grey card with a Code / Preview control.
 *
 * - While the fence streams, and until the diagram has rendered, the card holds
 *   the diagram's place with the loader.
 * - The diagram draws in a static WebView (no script, no scrolling, no
 *   touches). Not `SvgXml`: Mermaid keeps its colours in a `<style>` element,
 *   which `react-native-svg` ignores, so labels were black on the dark card.
 *   The height comes from the SVG viewBox, so the card has its final height
 *   before the diagram paints.
 * - A tap on the diagram, or the full-screen button, opens it in the app's
 *   sheet with the `Code | Preview` toggle directly in the header center slot
 *   (no "Diagram" title label): pinch to zoom the diagram, or read the code.
 *   Long press copies the source.
 * - On iOS 26+ the `Code | Preview` control uses native Liquid Glass; Android
 *   and older iOS use the default opaque segmented pill.
 * - A diagram Mermaid rejects (syntax error, unknown type, timeout) or that
 *   throws during preview rendering falls back cleanly to a plain code block.
 */
import * as Clipboard from 'expo-clipboard';
import React, { Component, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, View, type LayoutChangeEvent } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import Reanimated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { LiquidGlass, useLiquidGlassAvailable } from '@/components/kortix/liquid-glass';
import { CopyContentButton, KortixBottomSheetModal } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { log } from '@/lib/logger';
import { THEME, withAlpha } from '@/lib/utils/theme';

import { CodeBlock, CodeCard, ExpandButton, WrappedCode } from '../code-block';
import { CopyButton } from '../copy-button';
import { markdownPalette } from '../markdown-theme';
import {
  allowInlineDocumentLoad,
  displayHtml,
  mermaidDisplayHeight,
} from './mermaid-html';
import {
  mermaidRenderQueue,
  type MermaidDiagram,
  type MermaidOutcome,
} from './mermaid-render-queue';
import { MermaidRendererPortal } from './MermaidRendererHost';

/** The room a diagram gets before it has rendered, and the least it ever takes. */
const PREVIEW_MIN_HEIGHT = 200;
/** A tall diagram is fitted into this; full screen shows it larger. */
const PREVIEW_MAX_HEIGHT = 420;
const PREVIEW_PADDING = 16;
const ORIGIN_WHITELIST = ['*'];

interface MermaidErrorBoundaryProps {
  resetKey: string;
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface MermaidErrorBoundaryState {
  hasError: boolean;
}

/** Isolates render errors so a broken diagram never crashes the chat screen. */
class MermaidErrorBoundary extends Component<MermaidErrorBoundaryProps, MermaidErrorBoundaryState> {
  state: MermaidErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): MermaidErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error): void {
    log.error('Mermaid preview render failed:', error);
  }

  componentDidUpdate(prevProps: MermaidErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render(): React.ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

interface MermaidBlockProps {
  chart: string;
  /** The fence language as written (`mermaid`, or empty for a detected diagram). */
  language: string;
  isDark: boolean;
  /** The fence has no closing marker yet. */
  isStreaming?: boolean;
}

/** The render outcome for `chart`: from the cache at once, otherwise after the renderer answers. */
function useMermaidOutcome(chart: string, dark: boolean, enabled: boolean): MermaidOutcome | null {
  const [state, setState] = useState<{ chart: string; dark: boolean; outcome: MermaidOutcome | null }>(() => ({
    chart,
    dark,
    outcome: enabled ? mermaidRenderQueue.peek(chart, dark) : null,
  }));

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void mermaidRenderQueue.render(chart, dark).then((outcome) => {
      if (live) setState({ chart, dark, outcome });
    });
    return () => {
      live = false;
    };
  }, [chart, dark, enabled]);

  if (!enabled) return null;
  return state.chart === chart && state.dark === dark ? state.outcome : mermaidRenderQueue.peek(chart, dark);
}

type DiagramView = 'code' | 'preview';

export const MermaidBlock = memo(function MermaidBlock({
  chart,
  language,
  isDark,
  isStreaming = false,
}: MermaidBlockProps) {
  const outcome = useMermaidOutcome(chart, isDark, !isStreaming);
  const [view, setView] = useState<DiagramView>('preview');
  const [fullscreen, setFullscreen] = useState(false);
  const open = useCallback(() => {
    haptics.tap();
    setFullscreen(true);
  }, []);
  const palette = markdownPalette(isDark);
  const failed = outcome !== null && !outcome.ok;
  const toggle = <DiagramToggle view={view} onChange={setView} isDark={isDark} size="inline" />;
  const codeFallback = <CodeBlock code={chart} language={language || 'mermaid'} isDark={isDark} />;

  return (
    <>
      {/* Keeps the shared renderer WebView mounted while this block can ask it for a render. */}
      {isStreaming ? null : <MermaidRendererPortal />}
      {failed ? (
        <CodeBlock code={chart} language={language} isDark={isDark} />
      ) : view === 'code' ? (
        <CodeBlock
          code={chart}
          language={language || 'mermaid'}
          isDark={isDark}
          isStreaming={isStreaming}
          caption={toggle}
          onExpand={outcome?.ok ? open : undefined}
        />
      ) : (
        <MermaidErrorBoundary resetKey={`${chart}:${isDark}`} fallback={codeFallback}>
          <CodeCard
            isDark={isDark}
            caption={toggle}
            actions={
              <>
                <CopyButton code={chart} color={palette.strong} />
                {outcome?.ok ? (
                  <ExpandButton color={palette.strong} onPress={open} label="Open diagram full screen" />
                ) : null}
              </>
            }>
            {outcome?.ok ? (
              <DiagramPreview chart={chart} diagram={outcome.diagram} onOpen={open} />
            ) : (
              <View
                accessibilityRole="progressbar"
                accessibilityLabel="Drawing the diagram"
                style={{ height: PREVIEW_MIN_HEIGHT, alignItems: 'center', justifyContent: 'center' }}>
                <KortixLoader size="small" />
              </View>
            )}
          </CodeCard>
        </MermaidErrorBoundary>
      )}
      {fullscreen && outcome?.ok ? (
        <DiagramSheet
          chart={chart}
          language={language || 'mermaid'}
          svg={outcome.diagram.svg}
          isDark={isDark}
          initialView={view}
          onDismiss={() => setFullscreen(false)}
        />
      ) : null}
    </>
  );
});

const TOGGLE_ITEMS: ReadonlyArray<{ value: DiagramView; label: string }> = [
  { value: 'code', label: 'Code' },
  { value: 'preview', label: 'Preview' },
];
const TOGGLE_SPRING = { duration: 280, dampingRatio: 0.88 }; // audit:allow Reanimated duration in ms (0.28s)
const TOGGLE_HIT_SLOP = { top: 8, bottom: 8 };

/**
 * Code | Preview segmented toggle (Code on left, Preview on right).
 * Uses native Apple Liquid Glass on iOS 26+ (`LiquidGlass` + translucent spring
 * thumb matching `FloatingTabCapsule`) and the default opaque pill on Android /
 * older iOS / Reduce Transparency.
 */
function DiagramToggle({
  view,
  onChange,
  isDark,
  size = 'inline',
}: {
  view: DiagramView;
  onChange: (view: DiagramView) => void;
  isDark: boolean;
  size?: 'inline' | 'header';
}) {
  const glassAvailable = useLiquidGlassAvailable();
  const reduced = useReduceMotion();
  const activeIndex = view === 'code' ? 0 : 1;
  const height = size === 'header' ? 40 : 32;
  const padding = size === 'header' ? 4 : 3;
  const segmentWidth = size === 'header' ? 84 : 72;
  const radius = height / 2;

  const thumbX = useSharedValue(activeIndex * segmentWidth);
  const mounted = useRef(false);
  useEffect(() => {
    const target = activeIndex * segmentWidth;
    if (!mounted.current || reduced) {
      thumbX.value = target;
      mounted.current = true;
    } else {
      thumbX.value = withSpring(target, TOGGLE_SPRING);
    }
  }, [activeIndex, segmentWidth, reduced, thumbX]);

  const thumbAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: thumbX.value }],
  }));

  const palette = THEME[isDark ? 'dark' : 'light'];
  const thumbSurfaceStyle = useMemo(
    () =>
      glassAvailable
        ? {
            backgroundColor: withAlpha(palette.foreground, isDark ? 0.18 : 0.1),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: withAlpha(isDark ? palette.foreground : palette.background, isDark ? 0.18 : 0.72),
          }
        : {
            backgroundColor: isDark ? palette.card : palette.background,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: isDark ? palette.border : withAlpha(palette.foreground, 0.08),
          },
    [glassAvailable, isDark, palette.background, palette.border, palette.card, palette.foreground],
  );

  const track = (
    <View
      accessibilityRole="tablist"
      style={[
        {
          height,
          padding,
          borderRadius: radius,
          flexDirection: 'row',
          alignItems: 'center',
        },
        !glassAvailable && size === 'inline' ? { marginLeft: -6 } : null,
        glassAvailable
          ? null
          : {
              backgroundColor: palette.muted,
              borderWidth: isDark ? StyleSheet.hairlineWidth : 0,
              borderColor: palette.border,
            },
      ]}>
      <View style={{ position: 'relative', flexDirection: 'row', height: '100%' }}>
        <Reanimated.View
          pointerEvents="none"
          style={[
            {
              position: 'absolute',
              top: 0,
              bottom: 0,
              left: 0,
              width: segmentWidth,
              borderRadius: radius - padding,
            },
            thumbSurfaceStyle,
            thumbAnimatedStyle,
          ]}
        />
        {TOGGLE_ITEMS.map((item) => {
          const selected = view === item.value;
          return (
            <Pressable
              key={item.value}
              testID={`mermaid-tab-${item.value}`}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={item.label}
              hitSlop={TOGGLE_HIT_SLOP}
              onPress={() => {
                if (item.value === view) return;
                haptics.selection();
                onChange(item.value);
              }}
              style={{
                width: segmentWidth,
                height: '100%',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: radius - padding,
              }}>
              <Text
                numberOfLines={1}
                style={{
                  fontFamily: 'Roobert-Medium',
                  fontSize: size === 'header' ? 14 : 13,
                  lineHeight: size === 'header' ? 18 : 16,
                  color: selected ? palette.foreground : palette.mutedForeground,
                }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  return glassAvailable ? (
    <LiquidGlass radius={radius} interactive={false} style={size === 'inline' ? { marginLeft: -6 } : undefined}>
      {track}
    </LiquidGlass>
  ) : (
    track
  );
}

async function copySource(chart: string): Promise<void> {
  try {
    await Clipboard.setStringAsync(chart);
    haptics.success();
  } catch (error) {
    log.error('Failed to copy diagram source:', error);
  }
}

function DiagramPreview({ chart, diagram, onOpen }: { chart: string; diagram: MermaidDiagram; onOpen: () => void }) {
  const [width, setWidth] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setWidth(Math.round(event.nativeEvent.layout.width));
  }, []);

  const height = width > 0 ? Math.min(PREVIEW_MAX_HEIGHT, mermaidDisplayHeight(diagram.viewBox, width)) : 0;

  return (
    // Pressable, not Button: the whole diagram is the tap and long-press
    // target, and it must not dim or scale like a button.
    <Pressable
      onPress={onOpen}
      onLongPress={() => void copySource(chart)}
      accessibilityRole="imagebutton"
      accessibilityLabel="Diagram"
      accessibilityHint="Opens the diagram full screen. Long press copies its source."
      style={{
        minHeight: PREVIEW_MIN_HEIGHT,
        justifyContent: 'center',
        paddingHorizontal: PREVIEW_PADDING,
        paddingTop: 4,
        paddingBottom: PREVIEW_PADDING,
      }}>
      <View onLayout={onLayout} pointerEvents="none" style={{ height }}>
        {width > 0 && height > 0 ? (
          <WebView
            source={{ html: displayHtml(diagram.svg, { maxHeight: height }) }}
            originWhitelist={ORIGIN_WHITELIST}
            onShouldStartLoadWithRequest={allowInlineDocumentLoad}
            javaScriptEnabled={false}
            scrollEnabled={false}
            bounces={false}
            overScrollMode="never"
            showsVerticalScrollIndicator={false}
            showsHorizontalScrollIndicator={false}
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            // Android scales page text with the system font size; the height
            // above assumes the SVG's own metrics.
            textZoom={100}
            cacheEnabled={false}
            style={{ backgroundColor: 'transparent' }}
          />
        ) : null}
      </View>
    </Pressable>
  );
}

/** Gorhom wants a stable array. */
const FULL_SCREEN = ['100%'];

/** Full screen: the diagram fitted to the screen with pinch zoom, or its source. Swipe the top down to close. */
function DiagramSheet({ chart, language, svg, isDark, initialView, onDismiss }: {
  chart: string;
  language: string;
  svg: string;
  isDark: boolean;
  initialView: DiagramView;
  onDismiss: () => void;
}) {
  const sheetRef = useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  const [view, setView] = useState(initialView);
  const [previewFailed, setPreviewFailed] = useState(false);
  useEffect(() => {
    sheetRef.current?.present();
  }, []);
  const handlePreviewFailure = useCallback(() => {
    setPreviewFailed(true);
  }, []);
  const codeBody = (
    <SheetScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}>
      <WrappedCode code={chart} language={language} isDark={isDark} />
    </SheetScrollView>
  );
  return (
    <KortixBottomSheetModal
      ref={sheetRef}
      title="Diagram"
      titleCenter={<DiagramToggle view={view} onChange={setView} isDark={isDark} size="header" />}
      titleTrailing={<CopyContentButton text={chart} label="Copy code" />}
      snapPoints={FULL_SCREEN}
      enableDynamicSizing={false}
      enablePanDownToClose
      enableContentPanningGesture={false}
      onDismiss={onDismiss}>
      {view === 'code' || previewFailed ? (
        codeBody
      ) : (
        <MermaidErrorBoundary resetKey={`${svg}:${isDark}`} fallback={codeBody}>
          <WebView
            source={{ html: displayHtml(svg, { zoomable: true }) }}
            originWhitelist={ORIGIN_WHITELIST}
            onShouldStartLoadWithRequest={allowInlineDocumentLoad}
            onError={handlePreviewFailure}
            onContentProcessDidTerminate={handlePreviewFailure}
            onRenderProcessGone={handlePreviewFailure}
            javaScriptEnabled={false}
            scalesPageToFit
            setBuiltInZoomControls
            setDisplayZoomControls={false}
            textZoom={100}
            bounces={false}
            automaticallyAdjustContentInsets={false}
            contentInsetAdjustmentBehavior="never"
            cacheEnabled={false}
            style={{ flex: 1, marginHorizontal: 16, marginBottom: Math.max(insets.bottom, 16), backgroundColor: 'transparent' }}
          />
        </MermaidErrorBoundary>
      )}
    </KortixBottomSheetModal>
  );
}
