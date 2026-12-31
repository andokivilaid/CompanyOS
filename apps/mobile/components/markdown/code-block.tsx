/**
 * A fenced code block in a message: one flat grey card (Jay, 2026-12-22). The
 * language's name in the text font, then copy and full screen, over the
 * scrollable, syntax-highlighted code, with no divider between them. Full
 * screen opens the code in the app's bottom sheet (`CodeSheet`): title, Copy
 * at the far right, the whole block scrolling vertically, as the file preview.
 *
 * Highlighting uses the one app palette (Shiki `min-light` / `min-dark`, see
 * `lib/highlight/shiki.ts`). While the fence is still streaming the body
 * renders plain in the theme's base colour and follows the newest line; the
 * block highlights once, when the fence closes.
 */
import { createContext, memo, useCallback, useContext, useEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import {
  Pressable,
  Text as RNText,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CopyContentButton, KortixBottomSheetModal } from '@/components/kortix/sheet';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { ArrowsOutSimpleIcon } from '@/lib/icons';

import { languageTitle } from '@/lib/code-theme';
import { ensureLanguage } from '@/lib/highlight/shiki';
import { useCodeTokens } from '@/lib/highlight/use-code-tokens';
import { CODE_BLOCK, MARKDOWN_BORDER_WIDTH } from '@/lib/markdown/markdown-layout';
import { FONT_FAMILY } from '@/lib/utils/fonts';

import { CopyButton } from './copy-button';
import { markdownPalette, MONO_FONT } from './markdown-theme';
import { CodeText } from './code-text';
import type { TextPlace } from './marked-text';

interface CodeBlockProps {
  code: string;
  /** The fence's info-string language hint, raw (`ts`, `py`, `""`). */
  language: string;
  isDark: boolean;
  /** The fence has no closing marker yet: render plain and pin to the newest line. */
  isStreaming?: boolean;
  /** Where the code stands in its block, for the streaming fade and Find in chat. */
  place?: TextPlace;
  /** Replaces the language's name: a diagram's Code / Preview control. */
  caption?: ReactNode;
  /** Replaces the full-screen sheet: a diagram opens its own. */
  onExpand?: () => void;
  style?: StyleProp<ViewStyle>;
}

/**
 * `true` inside a surface that already scrolls vertically (the activity
 * sheet's detail view). The body then renders at full height, so the one
 * outer scroller moves it; a capped inner scroller would trap the gesture.
 */
export const CodeBlockFullHeightContext = createContext(false);

/** Blocks with at most this many lines fit under `bodyMaxHeight` without nested vertical scrolling. */
const VERTICAL_SCROLL_LINE_THRESHOLD = 22;
/** Distance from bottom (pt) within which streaming re-arms auto-follow. */
const FOLLOW_BOTTOM_SLOP = 24;

export const CodeBlock = memo(function CodeBlock({
  code,
  language,
  isDark,
  isStreaming = false,
  place,
  caption,
  onExpand,
  style,
}: CodeBlockProps) {
  const palette = markdownPalette(isDark);
  const scheme = isDark ? 'dark' : 'light';
  const { lines } = useCodeTokens(code, language || 'text', scheme, { enabled: !isStreaming });

  // Load the grammar while the fence streams, so the block colours in the
  // same frame its closing fence arrives instead of one grammar-load later.
  useEffect(() => {
    if (isStreaming && language) void ensureLanguage(language);
  }, [isStreaming, language]);

  const fullHeight = useContext(CodeBlockFullHeightContext);
  const needsVerticalScroll = !fullHeight && lines.length > VERTICAL_SCROLL_LINE_THRESHOLD;
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const followRef = useRef(true);
  useEffect(() => {
    if (isStreaming) followRef.current = true;
  }, [isStreaming]);
  const handleScrollBeginDrag = useCallback(() => {
    followRef.current = false;
  }, []);
  const handleMomentumScrollEnd = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    if (contentSize.height - (contentOffset.y + layoutMeasurement.height) <= FOLLOW_BOTTOM_SLOP) {
      followRef.current = true;
    }
  }, []);
  const handleScrollEndDrag = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const velocityY = event.nativeEvent.velocity?.y ?? 0;
    if (Math.abs(velocityY) >= 0.05) return;
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    if (contentSize.height - (contentOffset.y + layoutMeasurement.height) <= FOLLOW_BOTTOM_SLOP) {
      followRef.current = true;
    }
  }, []);
  // Web pins the scroll to the newest lines while tokens arrive; without it the
  // 520pt clamp holds the reader at the top of a block growing underneath.
  // Respect a reader who scrolled up (`followRef`) so streaming never snaps back.
  const onContentSizeChange = useCallback(() => {
    if (isStreaming && followRef.current) scrollRef.current?.scrollToEnd({ animated: false });
  }, [isStreaming]);

  const [sheetOpen, setSheetOpen] = useState(false);
  const openSheet = useCallback(() => {
    haptics.tap();
    setSheetOpen(true);
  }, []);
  const closeSheet = useCallback(() => setSheetOpen(false), []);
  const body = <CodeLines lines={lines} color={palette.strong} streaming={isStreaming} place={place} />;

  return (
    <CodeCard
      isDark={isDark}
      style={style}
      caption={
        caption ?? (
          <RNText
            selectable={false}
            numberOfLines={1}
            accessibilityLabel={`${languageTitle(language)} code`}
            style={{
              flexShrink: 1,
              fontFamily: FONT_FAMILY.medium,
              fontSize: CODE_BLOCK.captionFontSize,
              lineHeight: CODE_BLOCK.captionLineHeight,
              fontWeight: '500',
              color: palette.strong,
            }}
          >
            {languageTitle(language)}
          </RNText>
        )
      }
      actions={
        code ? (
          <>
            <CopyButton code={code} color={palette.strong} />
            {/* Inside a sheet that already scrolls the whole block: no second sheet. */}
            {fullHeight ? null : (
              <ExpandButton color={palette.strong} onPress={onExpand ?? openSheet} label="Open code full screen" />
            )}
          </>
        ) : null
      }
    >
      <View>
        {needsVerticalScroll ? (
          <ScrollView
            ref={scrollRef}
            style={{ maxHeight: CODE_BLOCK.bodyMaxHeight }}
            nestedScrollEnabled
            scrollsChildToFocus={false}
            overScrollMode="never"
            showsVerticalScrollIndicator
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={handleScrollEndDrag}
            onMomentumScrollEnd={handleMomentumScrollEnd}
            onContentSizeChange={onContentSizeChange}
          >
            {body}
          </ScrollView>
        ) : (
          body
        )}
      </View>
      {/* Mounted only while open: a transcript holds many code blocks. */}
      {sheetOpen ? (
        <CodeSheet
          code={code}
          title={languageTitle(language)}
          lines={lines}
          color={palette.strong}
          onDismiss={closeSheet}
        />
      ) : null}
    </CodeCard>
  );
});

/** The flat grey card of a code block and a diagram: a header row over its content. */
export function CodeCard({ isDark, caption, actions, style, children }: {
  isDark: boolean;
  caption: ReactNode;
  actions?: ReactNode;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const palette = markdownPalette(isDark);
  return (
    <View
      style={[
        {
          backgroundColor: palette.codeFrame,
          borderColor: palette.codeEdge,
          borderWidth: MARKDOWN_BORDER_WIDTH,
          borderRadius: CODE_BLOCK.radius,
          borderCurve: 'continuous',
          overflow: 'hidden',
        },
        style,
      ]}
    >
      <View
        style={{
          minHeight: CODE_BLOCK.captionMinHeight,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingLeft: CODE_BLOCK.captionPaddingLeft,
          paddingRight: CODE_BLOCK.captionPaddingRight,
        }}
      >
        {caption}
        {actions ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>{actions}</View> : null}
      </View>
      {children}
    </View>
  );
}

type CodeTokenLines = ReturnType<typeof useCodeTokens>['lines'];

/**
 * The highlighted lines. In the block they scroll sideways; `wrap` (the full
 * screen sheet) wraps them instead, so the sheet has one vertical scroll and
 * no sideways one (Jay, 2026-10-20).
 */
function CodeLines({
  lines,
  color,
  wrap = false,
  streaming = false,
  place,
}: {
  lines: CodeTokenLines;
  color: string;
  wrap?: boolean;
  streaming?: boolean;
  place?: TextPlace;
}) {
  const text = (
    <CodeText
      lines={lines}
      plain={streaming}
      place={place}
      style={{
        fontFamily: MONO_FONT,
        fontSize: CODE_BLOCK.fontSize,
        lineHeight: CODE_BLOCK.lineHeight,
        letterSpacing: CODE_BLOCK.letterSpacing,
        color,
      }}
    />
  );
  if (wrap) return <View style={SHEET_CODE_PADDING}>{text}</View>;
  return (
    <ScrollView
      horizontal
      nestedScrollEnabled
      scrollsChildToFocus={false}
      overScrollMode="never"
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={CODE_PADDING}
    >
      {text}
    </ScrollView>
  );
}

const CODE_PADDING = {
  paddingHorizontal: CODE_BLOCK.bodyPaddingX,
  paddingTop: CODE_BLOCK.bodyPaddingTop,
  paddingBottom: CODE_BLOCK.bodyPaddingBottom,
} as const;
/** The full-screen sheet: 20pt sides, wider than the block's 16pt (Jay, 2026-10-20). */
const SHEET_CODE_PADDING = { paddingHorizontal: 20, paddingVertical: 10 } as const;

/** Spread to the 44pt minimum touch target around the visible button. */
const EXPAND_HIT_SLOP = (44 - CODE_BLOCK.copyButtonSize) / 2;

/** Full screen: the copy button's twin (size, press fill, touch target), beside it. */
export function ExpandButton({ color, onPress, label }: { color: string; onPress: () => void; label: string }) {
  return (
    <Pressable
      onPress={onPress}
      hitSlop={EXPAND_HIT_SLOP}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="items-center justify-center rounded-full active:bg-accent"
      style={{ width: CODE_BLOCK.copyButtonSize, height: CODE_BLOCK.copyButtonSize }}
    >
      <Icon as={ArrowsOutSimpleIcon} size={CODE_BLOCK.expandIconSize} color={color} />
    </Pressable>
  );
}

/** The whole of `code`, highlighted and wrapped, for a full-screen sheet. */
export function WrappedCode({ code, language, isDark }: { code: string; language: string; isDark: boolean }) {
  const { lines } = useCodeTokens(code, language || 'text', isDark ? 'dark' : 'light');
  return <CodeLines lines={lines} color={markdownPalette(isDark).strong} wrap />;
}

/** Gorhom wants a stable array. Opens at full screen, as the file preview. */
const FULL_SCREEN = ['100%'];

/**
 * The whole block in the app's bottom sheet: the language as the title, Copy
 * at the far right (`CopyContentButton`), the code below on the sheet itself
 * (no card, no border: Jay, 2026-10-20), wrapped, in one vertical scroll.
 * Presents on mount; swipe down closes.
 */
function CodeSheet({
  code,
  title,
  lines,
  color,
  onDismiss,
}: {
  code: string;
  title: string;
  lines: CodeTokenLines;
  color: string;
  onDismiss: () => void;
}) {
  const sheetRef = useRef<BottomSheetModal>(null);
  const insets = useSafeAreaInsets();
  useEffect(() => {
    sheetRef.current?.present();
  }, []);
  return (
    <KortixBottomSheetModal
      ref={sheetRef}
      title={title}
      titleTrailing={<CopyContentButton text={code} label="Copy code" />}
      snapPoints={FULL_SCREEN}
      enableDynamicSizing={false}
      enablePanDownToClose
      enableContentPanningGesture={false}
      onDismiss={onDismiss}
    >
      {/* The lines' own side padding keeps the code off the sheet's edges. */}
      <SheetScrollView contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 16 }}>
        <CodeLines lines={lines} color={color} wrap />
      </SheetScrollView>
    </KortixBottomSheetModal>
  );
}
