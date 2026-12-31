/**
 * The markdown text node and the external-link opener, shared by every
 * markdown renderer module (KRTX-1292: moved out of `selectable-markdown.tsx`
 * so the table and selection-fallback renderers import them without a cycle
 * through the main module).
 */
import { createContext, useContext } from 'react';
// Namespace import for `Text` / `UIManager`: component tests that mock
// `react-native` with only the names their own graph uses still load this
// module safely. `Platform` is imported directly for Metro platform shaking.
import * as RN from 'react-native';
import { Platform, type StyleProp, type TextProps, type TextStyle } from 'react-native';
import { literalChildren } from '@/lib/ui/literal-text';
import { StreamingBlockContext } from '@/components/markdown/markdown-streaming-context';

const ANDROID_MARKDOWN_TEXT_STYLE: TextStyle = { includeFontPadding: false };

function flattenTextStyle(style: StyleProp<TextStyle>): TextStyle | undefined {
  if (!style) return undefined;
  const raw = RN.StyleSheet?.flatten?.(style) ?? style;
  if (Array.isArray(raw)) {
    const merged: Record<string, unknown> = {};
    for (const item of raw) {
      const part = flattenTextStyle(item as StyleProp<TextStyle>);
      if (part) Object.assign(merged, part);
    }
    return merged as TextStyle;
  }
  return typeof raw === 'object' ? (raw as TextStyle) : undefined;
}

/**
 * Android applies synthetic `FAKE_BOLD` (or falls back to Roboto) when a custom
 * `Roobert*` / `RoobertMono*` face is paired with `fontWeight`. Strip `fontWeight`
 * on Android whenever a Roobert family is active and disable extra font padding.
 */
function resolveAndroidMarkdownStyle(style: StyleProp<TextStyle>): StyleProp<TextStyle> {
  if (!style) return ANDROID_MARKDOWN_TEXT_STYLE;
  const flat = flattenTextStyle(style);
  if (flat?.fontWeight != null && typeof flat.fontFamily === 'string' && flat.fontFamily.startsWith('Roobert')) {
    return [ANDROID_MARKDOWN_TEXT_STYLE, style, { fontWeight: undefined }];
  }
  return [ANDROID_MARKDOWN_TEXT_STYLE, style];
}

/**
 * The running iOS binary has `react-native-uitextview`'s native view. An OTA
 * update or Expo Go session runs without it: there, selectable non-interactive
 * prose renders inside a read-only multiline `TextInput` (native UIKit
 * `UITextView`) so users still get drag selection handles and the full edit
 * menu (`Copy | Select All | Look Up | Translate`) instead of RN `Text`'s
 * single-block Copy popover.
 */
export const IOS_TEXT_VIEW =
  Platform.OS === 'ios' && Boolean(RN.UIManager?.hasViewManagerConfig?.('RNUITextView'));

/**
 * True when nested inside a read-only iOS fallback `TextInput`: nested
 * `MarkdownText` spans render as plain `RN.Text` children so Fabric's
 * `BaseTextInputShadowNode` builds one rich `NSAttributedString`.
 */
const IosFallbackInputContext = createContext(false);

/**
 * True inside a code fence that is still open: hundreds of lines grow there, so
 * they render as plain `RN.Text` and turn selectable when the fence closes and
 * its colours land.
 */
export const PlainTextContext = createContext(false);

const READONLY_TEXT_INPUT_STYLE: TextStyle = {
  padding: 0,
  paddingTop: 0,
  paddingBottom: 0,
  paddingHorizontal: 0,
  paddingVertical: 0,
  margin: 0,
  backgroundColor: 'transparent',
};

let cachedUITextView: typeof import('react-native-uitextview').UITextView | null = null;
function getUITextView() {
  if (!cachedUITextView) {
    cachedUITextView = (
      require('react-native-uitextview') as typeof import('react-native-uitextview')
    ).UITextView;
  }
  return cachedUITextView;
}

export interface MarkdownTextProps extends TextProps {
  /**
   * On iOS runtimes without `RNUITextView` (e.g. Expo Go), use a read-only
   * multiline `TextInput` (native `UITextView`) for true range selection
   * handles when `selectable` is true and there are no tappable links inside.
   */
  iosFallbackTextInput?: boolean;
}

/**
 * Every text node of the markdown. On iOS it is a `UITextView`: the outermost
 * one is the selectable view, nested ones are its styled spans, so every text
 * rule must use this and never `RNText`. It is a `UITextView` while the block
 * streams too: one view from the first word to the last, so nothing remounts or
 * moves when the message settles, and inline code keeps its rounded fill.
 * Elsewhere it is React Native's `Text`, which reads `selectable` from the
 * outermost node only; a block still streaming is not selectable there.
 */
export function MarkdownText({ iosFallbackTextInput = false, style, children, ...rest }: MarkdownTextProps) {
  const isStreamingBlock = useContext(StreamingBlockContext);
  const inFallbackInput = useContext(IosFallbackInputContext);
  const inPlainText = useContext(PlainTextContext);
  const RNText = RN.Text;
  const props = { ...rest, children: Platform.OS === 'android' ? literalChildren(children) : children };
  const resolvedStyle = Platform.OS === 'android' ? resolveAndroidMarkdownStyle(style) : style;
  if (inPlainText || (isStreamingBlock && !IOS_TEXT_VIEW)) {
    return <RNText {...props} style={resolvedStyle} selectable={false} />;
  }
  if (IOS_TEXT_VIEW) {
    const UITextView = getUITextView();
    return <UITextView uiTextView {...props} style={style} />;
  }
  if (
    Platform.OS === 'ios' &&
    iosFallbackTextInput &&
    !inFallbackInput &&
    props.selectable &&
    !props.onPress &&
    !props.onLongPress &&
    RN.TextInput
  ) {
    const RNTextInput = RN.TextInput;
    const {
      selectionColor,
      allowFontScaling,
      maxFontSizeMultiplier,
      accessibilityLabel,
      accessibilityRole,
      testID,
    } = props;
    return (
      <IosFallbackInputContext.Provider value={true}>
        <RNTextInput
          editable={false}
          multiline
          scrollEnabled={false}
          caretHidden
          contextMenuHidden={false}
          selectionColor={selectionColor}
          allowFontScaling={allowFontScaling}
          maxFontSizeMultiplier={maxFontSizeMultiplier}
          accessibilityLabel={accessibilityLabel}
          accessibilityRole={accessibilityRole}
          testID={testID}
          style={[style, READONLY_TEXT_INPUT_STYLE]}
        >
          {children}
        </RNTextInput>
      </IosFallbackInputContext.Provider>
    );
  }
  return <RNText {...props} style={resolvedStyle} />;
}
