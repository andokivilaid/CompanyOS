/**
 * SelectableMarkdownText
 *
 * Renders chat markdown with react-native-markdown-display. Every size,
 * margin, and colour comes from `lib/markdown/markdown-layout.ts` and
 * `components/markdown/markdown-theme.ts` (THEME tokens). Beyond CommonMark it
 * reads task lists, callouts, footnotes, `<u>`, `<mark>`, `<kbd>`, `<sub>`,
 * `<sup>` (`lib/markdown/inline-html-plugin.ts`) and `<details>` sections
 * (`lib/markdown/details-block.ts`). Fenced code renders through `components/markdown/
 * code-block.tsx` with Shiki `min-light` / `min-dark` highlighting; inline code
 * through `components/markdown/inline-code.tsx`.
 *
 * Math: `$…$`, `$$…$$`, and ```math / latex / tex / katex fences render as SVG
 * (`components/markdown/math.tsx`). The text first goes through
 * `prepareMarkdownForMath` and the markdown-it math rule
 * (`lib/markdown/math-plugin.ts`), which pair dollars the way web's remark-math
 * does. Mermaid fences, and unlabelled fences that start with a diagram type,
 * render as diagrams (`components/markdown/mermaid/MermaidBlock.tsx`).
 * ```openui fences (`openui-lang`, `openui-vN`) render as generative UI
 * (`components/genui/genui-message-block.tsx`).
 *
 * Selection is native on both platforms: long press selects a range, and the
 * handles extend it within one block (a paragraph, heading, list item, or
 * table cell). Android uses React Native's selectable `Text`. iOS uses a
 * `UITextView` (`react-native-uitextview`), because React Native's iOS `Text`
 * only copies a whole paragraph. A binary built before that native view keeps
 * the old double-tap sheet (`IOS_TEXT_VIEW`).
 *
 * Streaming: the text is split into top-level blocks (`splitMarkdown`), and
 * each block renders in its own memoized component keyed by its position.
 * When a message grows, only the last block's string changes, so completed
 * blocks are neither re-parsed nor remounted. The last block re-parses on every
 * change; its AST keys are node paths
 * (`patches/react-native-markdown-display+7.0.2.patch`), so its native views
 * update in place instead of remounting. The words that just arrived fade from
 * faint to full ink (`lib/markdown/reveal-fade.ts`), and marks that are still
 * open (`**bold`) render as if closed (`lib/markdown/streaming-inline.ts`), so
 * no syntax flashes. A fence that is still open renders plain and highlights
 * once it closes.
 *
 * Find in chat: a `FindScopeContext` around the message highlights the query in
 * every block; `markdown-parse.ts` counts the same matches without rendering.
 *
 * Untrusted content: message markdown comes from the agent. Links open only for
 * http(s), mailto, and an artifact's app path (`openExternalLink`), and images
 * are never fetched; they render as a placeholder that opens the source in the
 * browser on tap.
 */

import React, { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  StyleSheet,
  TextStyle,
  View,
  Text as RNText,
  LogBox,
  Platform,
  Pressable,
  useWindowDimensions,
  type StyleProp,
  type TextProps,
} from 'react-native';
import Animated, { Easing, Keyframe } from 'react-native-reanimated';
import Markdown, { type MarkdownProps } from 'react-native-markdown-display';
import { useColorScheme } from 'nativewind';
import { MOTION } from '@/lib/utils/theme';
import { FONT_FAMILY } from '@/lib/utils/fonts';
import { isMathFenceLanguage, isMermaidCode, prepareMarkdownForMath } from '@kortix/shared';
import { genuiVersionOf, separateGenuiClosers } from '@kortix/sdk/genui/fence';
import { CodeBlock } from '@/components/markdown/code-block';
import { InlineCode, useMarkdownActions } from '@/components/markdown/inline-code';
import { BlockMath, InlineMath } from '@/components/markdown/math';
import { OpenFenceContext, StreamingBlockContext } from '@/components/markdown/markdown-streaming-context';
import { annotateBlock, blockText, countBlockMatches, MARKDOWN_IT, MAX_DETAILS_DEPTH } from '@/components/markdown/markdown-parse';
import {
  FindScopeContext,
  MarkedText,
  RevealView,
  TextMarksContext,
  useReportActiveMatch,
  useRevealAlpha,
  type TextPlace,
} from '@/components/markdown/marked-text';
import { Icon } from '@/components/ui/icon';
import { haptics } from '@/lib/haptics';
import { CaretRightIcon, CheckIcon } from '@/lib/icons';
import { foldDetails, parseDetails } from '@/lib/markdown/details-block';
import { fenceCode, fenceLanguage } from '@/lib/markdown/fence';
import { shiftedText, type AlertKind } from '@/lib/markdown/inline-html-plugin';
import { useRevealRamp } from '@/components/markdown/use-reveal-ramp';
import { fadeColor, type RevealRamp } from '@/lib/markdown/reveal-fade';
import { closeStreamingInline } from '@/lib/markdown/streaming-inline';
import { findRanges, type FindRange, type TextMarks } from '@/lib/markdown/text-marks';
import { markdownPalette, type MarkdownPalette } from '@/components/markdown/markdown-theme';
import { isMarkdownSeparatorBlock, splitMarkdown } from '@/lib/markdown/split-blocks';
import {
  compileProseBlock,
  joinsProseView,
  mergeCompiledProseBlocks,
  type CompiledProseBlock,
  type MarkdownItLike,
  type ProseHeadingLevel,
  type ProseRun,
} from '@/lib/markdown/unified-prose';
import { groupImageBlocks, imageSourceKey } from '@/lib/markdown/markdown-image';
import { MarkdownImage, MarkdownImageGallery, MarkdownImagesContext, type MarkdownRemoteImages } from '@/components/markdown/markdown-image';
import {
  classifyBlock,
  collapsedGap,
  LIST_INDENT,
  LIST_ITEM_GAP,
  TASK_CIRCLE,
  kindOfNode,
  orderedListGutter,
  TYPE,
  type BlockKind,
  type StackContext,
} from '@/lib/markdown/markdown-layout';
import { MarkdownText, IOS_TEXT_VIEW } from '@/components/markdown/markdown-text';
import { openExternalLink } from '@/lib/utils/open-link';
import {
  MarkdownTable,
  MarkdownSurfaceContext,
  TableBleedContext,
  type AstNode,
} from '@/components/markdown/markdown-table';
import { IOSSelectableMarkdown } from '@/components/markdown/ios-selection-fallback';

// Heavy optional block renderers: lazy-required only when a chat actually
// contains a `genui`/`openui` or `mermaid` fence, so normal chats never
// eagerly evaluate 19 GenUI components + WebView at startup.
let cachedGenuiMessageBlock: typeof import('@/components/genui/genui-message-block').GenuiMessageBlock | null = null;
function getGenuiMessageBlock() {
  if (!cachedGenuiMessageBlock) {
    cachedGenuiMessageBlock = (
      require('@/components/genui/genui-message-block') as typeof import('@/components/genui/genui-message-block')
    ).GenuiMessageBlock;
  }
  return cachedGenuiMessageBlock;
}

let cachedMermaidBlock: typeof import('@/components/markdown/mermaid/MermaidBlock').MermaidBlock | null = null;
function getMermaidBlock() {
  if (!cachedMermaidBlock) {
    cachedMermaidBlock = (
      require('@/components/markdown/mermaid/MermaidBlock') as typeof import('@/components/markdown/mermaid/MermaidBlock')
    ).MermaidBlock;
  }
  return cachedMermaidBlock;
}


// Suppress known warning from react-native-markdown-display library
LogBox.ignoreLogs(['A props object containing a "key" prop is being spread into JSX']);


function noop() {}

/**
 * Android: a selectable text node with no press handler of its own never
 * delivers a tap to a nested link (KRTX-562). A no-op handler on the outer node
 * restores the link's `onPress` and keeps native selection (verified on a
 * Pixel 9 emulator, RN 0.85). `accessibilityRole="text"` keeps the handler
 * from announcing every paragraph as a link.
 */
const ANDROID_LINK_TAPS: Partial<TextProps> =
  Platform.OS === 'android' ? { onPress: noop, accessibilityRole: 'text' } : {};

interface SelectableMarkdownTextProps {
  /** The markdown text content to render */
  children: string;
  /** Accepted for compatibility; the markdown renderer does not apply it. */
  style?: TextStyle;
  /** Whether to use dark mode (if not provided, will use color scheme hook) */
  isDark?: boolean;
  /**
   * The message is still streaming. When given, it decides whether an open
   * fence at the end holds its highlighting. When omitted, an open fence
   * highlights after its text has not changed for `OPEN_FENCE_SETTLE_MS`, so
   * a finished message whose last fence was never closed still highlights.
   */
  isStreaming?: boolean;
  /**
   * `'load'` where the project's agent wrote the text (a reply, a project
   * file): remote http(s) images load, as on web. Default `'placeholder'`.
   * Sandbox images load either way.
   */
  remoteImages?: MarkdownRemoteImages;
  /** Whether openui fences can render interactive message UI. */
  allowGenui?: boolean;
  /**
   * The colour behind the text, when it is not the page background (a sheet,
   * a card). Tables fill with it, and their edge fades start from it.
   */
  surface?: string;
}

/**
 * Opens a link from message markdown when its scheme is http(s) or mailto.
 * Any other scheme is ignored, and a failed open never becomes an unhandled

/**
 * `onLinkPress` for library rules the app does not override (`blocklink`, a
 * link around an image). Returning false stops the library from opening the
 * URL itself.
 */
function handleLibraryLinkPress(url: string): boolean {
  openExternalLink(url);
  return false;
}


/**
 * Stacks rendered constructs with CSS-style collapsed margins: the gap between
 * two siblings is the larger of the first's bottom and the second's top
 * margin, and the first sibling has none. `nodes` and `children` are the
 * parallel AST / rendered arrays every library rule receives.
 */
function stack(nodes: AstNode[], children: React.ReactNode[], context: StackContext): React.ReactNode[] {
  let previous: BlockKind | null = null;
  return children.map((child, index) => {
    const node = nodes[index];
    const kind = node ? kindOfNode(node.type) : null;
    if (!kind) return child;
    // The item's own text has no kind of its own (the library drops its paragraph).
    const above = previous ?? (context === 'list' && index > 0 ? 'paragraph' : null);
    const gap = collapsedGap(above, kind, context);
    previous = kind;
    if (!gap) return child;
    return (
      <View key={`stack-${node.key}`} style={{ marginTop: gap }}>
        {child}
      </View>
    );
  });
}

function hasParent(parents: AstNode[], type: string): boolean {
  return parents.some((parent) => parent.type === type);
}

/**
 * false inside a generative-UI fallback: an ```openui fence there renders as
 * code, so a fallback can never re-enter `GenuiBlock`, and the fallback adds
 * no second iOS selection Pressable inside the message's own.
 */
const GenuiRoutingContext = createContext(true);
/** How many `<details>` sections this text sits in (`MAX_DETAILS_DEPTH`). */
const DetailsDepthContext = createContext(0);

/**
 * A generative-UI block's markdown fallback, under the message's remote-image
 * policy. `GenuiBlock` needs a stable renderer, so there is one per theme.
 */
function GenuiFallback({ markdown, isDark }: { markdown: string; isDark: boolean }) {
  const remoteImages = useContext(MarkdownImagesContext);
  return (
    <GenuiRoutingContext.Provider value={false}>
      <SelectableMarkdownText isDark={isDark} remoteImages={remoteImages}>
        {markdown}
      </SelectableMarkdownText>
    </GenuiRoutingContext.Provider>
  );
}
const genuiFallback = (isDark: boolean) => (markdown: string) =>
  markdown ? <GenuiFallback markdown={markdown} isDark={isDark} /> : null;
const GENUI_FALLBACK_LIGHT = genuiFallback(false);
const GENUI_FALLBACK_DARK = genuiFallback(true);

/** Web's `MarkdownCode` routing: generative UI, then Mermaid, then math fences, then code. */
function FencedCode({ node, isDark }: { node: AstNode; isDark: boolean }) {
  const isStreaming = useContext(OpenFenceContext);
  const routeGenui = useContext(GenuiRoutingContext);
  // The raw first word of the info string: `fenceLanguage` may normalize `openui-lang` away.
  const genuiVersion = routeGenui ? genuiVersionOf((node.sourceInfo ?? '').trim().split(/\s+/)[0] ?? '') : null;
  if (genuiVersion !== null) {
    const GenuiMessageBlock = getGenuiMessageBlock();
    return (
      <GenuiMessageBlock
        code={fenceCode(node.content)}
        version={genuiVersion}
        isStreaming={isStreaming}
        renderMarkdown={isDark ? GENUI_FALLBACK_DARK : GENUI_FALLBACK_LIGHT}
      />
    );
  }
  const code = fenceCode(node.content);
  const language = fenceLanguage(node.sourceInfo);
  if (isMermaidCode(language, code)) {
    const MermaidBlock = getMermaidBlock();
    return <MermaidBlock chart={code} language={language} isDark={isDark} isStreaming={isStreaming} />;
  }
  if (isMathFenceLanguage(language)) {
    return <BlockMath tex={code} isDark={isDark} variant="fence" />;
  }
  return <CodeBlock code={code} language={language} isDark={isDark} isStreaming={isStreaming} place={node} />;
}

/** Render rules for react-native-markdown-display, one set per theme. */
/** The six heading levels differ only in the styles key the token picks. */
const headingRule =
  (level: number) =>
  (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
    <View key={node.key} accessibilityRole="header" style={styles[`_VIEW_SAFE_heading${level}`]}>
      {children}
    </View>
  );

/** Both lists stack their items the same way. */
const listRule =
  () =>
  (node: AstNode, children: React.ReactNode[]) => (
    <View key={node.key}>
      {children.map((child, index) =>
        index === 0 ? child : (
          <View key={`item-${node.children[index]?.key ?? index}`} style={{ marginTop: LIST_ITEM_GAP }}>
            {child}
          </View>
        ),
      )}
    </View>
  );

/** The marker column: a dot at every depth, or the item's number, both on the list's left edge. */
function ListMarker({ count, start, color, place, text }: {
  count: number | null;
  start: number;
  color: string;
  place: TextPlace;
  text: string;
}) {
  const { fontScale } = useWindowDimensions();
  const alpha = useRevealAlpha(place);
  const width = count === null ? LIST_INDENT * Math.max(1, fontScale) : orderedListGutter(count, start, fontScale);
  return (
    <RNText
      accessible={false}
      numberOfLines={1}
      style={[MARKER_STYLE, count === null ? BULLET_STYLE : null, { color: fadeColor(color, alpha), width, top: PROSE_DROP * fontScale }]}>
      {text}
    </RNText>
  );
}
/**
 * iOS: the selectable text view sets a line's spare height above its letters;
 * React Native's own text splits it. The marker moves down by that half, onto
 * the item's baseline (measured: 2.25 pt at 17/26).
 */
const PROSE_DROP = IOS_TEXT_VIEW ? (TYPE.body.lineHeight - 1.264 * TYPE.body.fontSize) / 2 : 0;
const MARKER_STYLE = {
  ...TYPE.body,
  fontFamily: FONT_FAMILY.semibold,
  ...(Platform.OS === 'ios' ? { fontWeight: '600' as const } : null),
  fontVariant: ['tabular-nums'] as 'tabular-nums'[],
} as const;
const BULLET_STYLE = { paddingLeft: 5 } as const;

/** A task item's circle: an open ring, or ink with a check once it is done. */
function TaskCircle({ checked, palette, place }: { checked: boolean; palette: MarkdownPalette; place: TextPlace }) {
  return (
    <RevealView place={place} style={TASK_COLUMN}>
      <View
        accessibilityRole="checkbox"
        accessibilityState={{ checked, disabled: true }}
        accessibilityLabel={checked ? 'Done' : 'Not done'}
        style={[
          TASK_CIRCLE_STYLE,
          checked ? { backgroundColor: palette.strong } : { borderWidth: 1.5, borderColor: palette.taskRing },
        ]}>
        {checked ? <Icon as={CheckIcon} size={14} weight="fill" color={palette.onInk} /> : null}
      </View>
    </RevealView>
  );
}
const TASK_COLUMN = {
  width: TASK_CIRCLE + 10,
  height: TYPE.body.lineHeight,
  justifyContent: 'center',
  // Roobert's letters sit below the middle of their line.
  top: IOS_TEXT_VIEW ? 3 : 2,
} as const;
const TASK_CIRCLE_STYLE = {
  width: TASK_CIRCLE,
  height: TASK_CIRCLE,
  borderRadius: TASK_CIRCLE / 2,
  alignItems: 'center',
  justifyContent: 'center',
} as const;

/** `<sub>` / `<sup>`: Unicode raised or lowered characters, else small text on the line. */
function shiftedStyle(text: string, kind: 'sub' | 'sup', style: TextStyle): { text: string; style: TextStyle } {
  const shifted = shiftedText(text, kind);
  return shifted === null
    ? { text, style: { ...style, fontSize: Math.round((style.fontSize ?? TYPE.body.fontSize) * 0.72 * 10) / 10 } }
    : // Roobert draws few of these characters: the system face has them all.
      { text: shifted, style: { ...style, fontFamily: Platform.OS === 'ios' ? 'System' : 'sans-serif' } };
}

const ALERT_TITLES: Record<AlertKind, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};

/** Runs once the whole block is built, before any of its nodes render: each learns its place in the text. */
function stampText(body: AstNode): null {
  annotateBlock(body.children);
  return null;
}

function hasInlineMathDescendant(node: AstNode): boolean {
  if (node.type === 'math_inline') return true;
  const kids = node.children;
  if (!kids || kids.length === 0) return false;
  for (let i = 0; i < kids.length; i++) {
    if (hasInlineMathDescendant(kids[i])) return true;
  }
  return false;
}

/**
 * Inline math shifts downward by its TeX depth (`translateY`) so its baseline
 * matches prose. Both iOS `RNUITextView` (`clipsToBounds = true`) and Android
 * `Text` clip children to the text view bounds, slicing deep denominators
 * (`2a` in `\frac{...}{2a}`) on the last line of a paragraph. Padding expands
 * the clip box without bloating normal paragraphs.
 */
const INLINE_MATH_TEXTGROUP_STYLE: TextStyle = {
  paddingTop: 4,
  marginTop: -4,
  paddingBottom: 10,
  marginBottom: -6,
};

const createMarkdownRules = (isDark: boolean) => {
  const palette = markdownPalette(isDark);
  return {
    body: (node: AstNode, children: React.ReactNode[], _parent: AstNode[], styles: any) => (
      <View key={node.key} style={styles._VIEW_SAFE_body}>
        {stampText(node) ?? stack(node.children, children, 'root')}
      </View>
    ),
    text: (node: AstNode, _children: unknown, _parent: unknown, styles: any, inheritedStyles: any = {}) => (
      <MarkedText key={node.key} text={node.content ?? ''} place={node} style={[inheritedStyles, styles.text]} />
    ),
    // The outermost text node: the one native selection reads `selectable` from.
    textgroup: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText
        key={node.key}
        style={hasInlineMathDescendant(node) ? [styles.textgroup, INLINE_MATH_TEXTGROUP_STYLE] : styles.textgroup}
        selectable
        {...ANDROID_LINK_TAPS}>
        {children}
      </MarkdownText>
    ),
    // Explicit inline text rules so react-native-markdown-display never falls
    // back to raw `<RNText>` inside `RNUITextView` (which turned line breaks
    // into `\uFFFC` attachment characters and broke native attachment layout).
    hardbreak: (node: AstNode, _children: unknown, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.hardbreak}>
        {'\n'}
      </MarkdownText>
    ),
    softbreak: (node: AstNode, _children: unknown, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.softbreak}>
        {'\n'}
      </MarkdownText>
    ),
    inline: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.inline}>
        {children}
      </MarkdownText>
    ),
    span: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.span}>
        {children}
      </MarkdownText>
    ),
    paragraph: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <View key={node.key} style={styles._VIEW_SAFE_paragraph}>
        {children}
      </View>
    ),
    strong: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.strong}>
        {children}
      </MarkdownText>
    ),
    em: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.em}>
        {children}
      </MarkdownText>
    ),
    s: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.s}>
        {children}
      </MarkdownText>
    ),
    u: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.u}>
        {children}
      </MarkdownText>
    ),
    mark: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText key={node.key} style={styles.mark}>
        {children}
      </MarkdownText>
    ),
    sub: (node: AstNode, _children: unknown, _parent: unknown, _styles: unknown, inheritedStyles: TextStyle = {}) => (
      <MarkedText key={node.key} place={node} {...shiftedStyle(node.content ?? '', 'sub', inheritedStyles)} />
    ),
    sup: (node: AstNode, _children: unknown, _parent: unknown, _styles: unknown, inheritedStyles: TextStyle = {}) => (
      <MarkedText key={node.key} place={node} {...shiftedStyle(node.content ?? '', 'sup', inheritedStyles)} />
    ),
    kbd: (node: AstNode, _children: unknown, _parent: unknown, _styles: unknown, inheritedStyles: TextStyle = {}) => (
      <InlineCode
        key={node.key}
        keycap
        code={node.content ?? ''}
        isDark={isDark}
        place={node}
        line={{
          fontSize: inheritedStyles.fontSize ?? TYPE.body.fontSize,
          lineHeight: inheritedStyles.lineHeight ?? TYPE.body.lineHeight,
        }}
      />
    ),
    // Links: only http(s), mailto, and an artifact's app path open.
    link: (node: AstNode, children: React.ReactNode, _parent: unknown, styles: any) => (
      <MarkdownText
        key={node.key}
        style={styles.link}
        accessibilityRole="link"
        onPress={() => openExternalLink(node.attributes?.href)}
      >
        {children}
      </MarkdownText>
    ),
    // Images: the image itself where it may load (`MarkdownImagesContext`),
    // else the placeholder card. Node keys are positions, so the source is in
    // the key: a different image at the same position mounts fresh load state.
    image: (node: AstNode) => (
      <MarkdownImage
        key={`${node.key}:${imageSourceKey(String(node.attributes?.src ?? ''))}`}
        src={typeof node.attributes?.src === 'string' ? node.attributes.src : ''}
        alt={typeof node.attributes?.alt === 'string' ? node.attributes.alt : ''}
        isDark={isDark}
      />
    ),
    heading1: headingRule(1),
    heading2: headingRule(2),
    heading3: headingRule(3),
    heading4: headingRule(4),
    heading5: headingRule(5),
    heading6: headingRule(6),
    bullet_list: listRule(),
    ordered_list: listRule(),
    // The marker has its own column, so a wrapped line starts under the text.
    list_item: (node: AstNode, children: React.ReactNode[], parent: AstNode[]) => {
      const list = parent[0];
      const ordered = list?.type === 'ordered_list';
      const task = (node.sourceMeta ?? null) as { task?: boolean; checked?: boolean } | null;
      const rawStart = Number(list?.attributes?.start);
      const start = Number.isFinite(rawStart) ? rawStart : 1;
      return (
        <View key={node.key} style={{ flexDirection: 'row' }}>
          {task?.task ? (
            <TaskCircle checked={Boolean(task.checked)} palette={palette} place={node} />
          ) : (
            <ListMarker
              count={ordered ? list.children.length : null}
              start={start}
              color={palette.marker}
              place={node}
              text={ordered ? `${start + node.index}${node.markup ?? '.'}` : '•'}
            />
          )}
          <View style={{ flex: 1, minWidth: 0 }}>{stack(node.children, children, 'list')}</View>
        </View>
      );
    },
    blockquote: (node: AstNode, children: React.ReactNode[]) => {
      const alert = (node.sourceMeta as { alert?: AlertKind } | null)?.alert;
      return (
        <View key={node.key} style={QUOTE_STYLE}>
          <View style={[QUOTE_BAR_STYLE, { backgroundColor: palette.quoteBar }]} />
          {alert ? (
            <RNText
              style={[
                TYPE.body,
                {
                  fontFamily: FONT_FAMILY.semibold,
                  ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
                  color: palette.strong,
                  marginBottom: 4,
                },
              ]}>
              {ALERT_TITLES[alert]}
            </RNText>
          ) : null}
          {stack(node.children, children, 'blockquote')}
        </View>
      );
    },
    hr: (node: AstNode) => <MarkdownRule key={node.key} palette={palette} />,
    fence: (node: AstNode) => <FencedCode key={node.key} node={node} isDark={isDark} />,
    code_block: (node: AstNode) => (
      <CodeBlock key={node.key} code={fenceCode(node.content)} language="" isDark={isDark} place={node} />
    ),
    // Inline code: a soft rounded fill in the line of text around it.
    code_inline: (node: AstNode, _children: unknown, parent: AstNode[], _styles: unknown, inheritedStyles: TextStyle = {}) => (
      <InlineCode
        key={node.key}
        code={node.content ?? ''}
        isDark={isDark}
        insideLink={hasParent(parent, 'link')}
        place={node}
        line={{
          fontSize: inheritedStyles.fontSize ?? TYPE.body.fontSize,
          lineHeight: inheritedStyles.lineHeight ?? TYPE.body.lineHeight,
        }}
      />
    ),
    // Math: `$…$` sits in the line at the surrounding text's size and colour.
    math_inline: (node: AstNode, _children: unknown, _parent: unknown, _styles: unknown, inheritedStyles: TextStyle = {}) => (
      <InlineMath
        key={node.key}
        tex={node.content ?? ''}
        isDark={isDark}
        fontSize={inheritedStyles.fontSize}
        color={typeof inheritedStyles.color === 'string' ? inheritedStyles.color : undefined}
      />
    ),
    math_block: (node: AstNode) => (
      <BlockMath
        key={node.key}
        tex={node.content ?? ''}
        isDark={isDark}
        closed={(node.sourceMeta as { closed?: boolean } | null)?.closed}
      />
    ),
    // Table: rendered whole from the AST so every row shares column widths.
    table: (node: AstNode, _children: unknown, parent: AstNode[]) => {
      const table = <MarkdownTable node={node} palette={palette} isDark={isDark} />;
      // In a list or a quote there is no page edge to run to.
      return parent.length > 1 ? (
        <TableBleedContext.Provider key={node.key} value={0}>
          {table}
        </TableBleedContext.Provider>
      ) : (
        <React.Fragment key={node.key}>{table}</React.Fragment>
      );
    },
  };
};

const QUOTE_STYLE = { paddingLeft: 18 } as const;
const QUOTE_BAR_STYLE = { position: 'absolute', left: 0, top: 1, bottom: 1, width: 4, borderRadius: 2 } as const;

/** `hr`: a hairline in generous space. */
function MarkdownRule({ palette }: { palette: MarkdownPalette }) {
  return <View style={{ height: 1, backgroundColor: palette.border }} />;
}


/** Semibold ink; sizes and margins in markdown-layout. */
const heading = (palette: MarkdownPalette, size: { fontSize: number; lineHeight: number }) => ({
  flexDirection: 'row' as const,
  flexWrap: 'wrap' as const,
  fontSize: size.fontSize,
  lineHeight: size.lineHeight,
  fontFamily: FONT_FAMILY.semibold,
  ...(Platform.OS === 'ios' ? { fontWeight: '600' as const } : null),
  color: palette.strong,
});

/**
 * Style objects for react-native-markdown-display. Text properties cascade to
 * every text node below the element (the library's `inheritedStyles`); view
 * properties apply to the element's own View (`_VIEW_SAFE_*`).
 */
const createMarkdownStyles = (isDark: boolean) => {
  const palette = markdownPalette(isDark);
  return StyleSheet.create({
    body: {
      color: palette.text,
      ...TYPE.body,
      fontFamily: FONT_FAMILY.regular,
      ...(Platform.OS === 'ios' ? { fontWeight: '400' as const } : null),
    },
    text: {},
    textgroup: {},
    paragraph: {
      marginTop: 0,
      marginBottom: 0,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'flex-start',
      justifyContent: 'flex-start',
      width: '100%',
    },
    strong: {
      fontFamily: FONT_FAMILY.semibold,
      ...(Platform.OS === 'ios' ? { fontWeight: '600' as const } : null),
      color: palette.strong,
    },
    em: { fontStyle: 'italic' },
    u: { textDecorationLine: 'underline', textDecorationColor: palette.strong },
    mark: { backgroundColor: palette.highlight, color: palette.strong },
    s: {
      textDecorationLine: 'line-through',
      textDecorationColor: palette.mutedDecoration,
      color: palette.muted,
    },
    link: {
      color: palette.link,
      textDecorationLine: 'underline',
      textDecorationColor: palette.linkDecoration,
    },
    heading1: heading(palette, TYPE.h1),
    heading2: heading(palette, TYPE.h2),
    heading3: heading(palette, TYPE.h3),
    heading4: heading(palette, TYPE.h4),
    heading5: heading(palette, TYPE.base),
    heading6: heading(palette, TYPE.base),
  });
};

// react-native-markdown-display rebuilds its renderer (StyleSheet.create over
// every style key) whenever one of these props changes identity, and its
// defaults are new objects on every render. Module-level values keep one
// renderer per theme (and `MARKDOWN_IT` one markdown-it instance).
const LIGHT_MARKDOWN_RULES = createMarkdownRules(false);
const DARK_MARKDOWN_RULES = createMarkdownRules(true);
const LIGHT_MARKDOWN_STYLES = createMarkdownStyles(false);
const DARK_MARKDOWN_STYLES = createMarkdownStyles(true);
const TOP_LEVEL_MAX_EXCEEDED_ITEM = null;
// The `image` rule never loads images. Without allowed handlers and a default
// handler, the library's own image rule would render nothing as well.
const ALLOWED_IMAGE_HANDLERS: string[] = [];
const DEFAULT_IMAGE_HANDLER = null;

// The library's typings omit props its component accepts.
type MarkdownRendererProps = MarkdownProps & {
  children: string;
  topLevelMaxExceededItem?: React.ReactNode;
  allowedImageHandlers?: string[];
  defaultImageHandler?: string | null;
};
const MarkdownRenderer = Markdown as unknown as React.ComponentType<MarkdownRendererProps>;



/**
 * An open fence at the end of a message highlights once its text has not
 * changed for this long, when the caller does not say whether it streams.
 */
const OPEN_FENCE_SETTLE_MS = 1000;

/**
 * Whether the open fence at the end of `text` is still growing.
 * `isStreaming` decides when given; otherwise the fence counts as growing until
 * `text` stays unchanged for `OPEN_FENCE_SETTLE_MS`.
 */
function useFenceStillGrowing(text: string, endsInOpenFence: boolean, isStreaming: boolean | undefined) {
  const [settledText, setSettledText] = useState<string | null>(null);
  const useTimer = endsInOpenFence && isStreaming === undefined;
  useEffect(() => {
    if (!useTimer) return;
    const timer = setTimeout(() => setSettledText(text), OPEN_FENCE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [text, useTimer]);
  if (!endsInOpenFence) return false;
  if (isStreaming !== undefined) return isStreaming;
  return settledText !== text;
}

/**
 * A block with no words to fade (a picture, a diagram, a rule, a formula) fades
 * up into place while the message streams. Opacity plus a 4pt rise, 200ms, the
 * app's ease-out. Reanimated skips it under the system reduce-motion setting.
 */
const BLOCK_ENTERING = new Keyframe({
  0: { opacity: 0, transform: [{ translateY: 4 }] },
  100: { opacity: 1, transform: [{ translateY: 0 }], easing: Easing.bezier(...MOTION.easing.out) },
}).duration(MOTION.duration.moderate);
const WORDLESS_KINDS: ReadonlySet<BlockKind> = new Set(['hr', 'math', 'code', 'details']);

/**
 * One top-level markdown block. Memoized on its props, so a block that did not
 * change while a message streams skips parsing and keeps its native views.
 */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  isDark,
  openFence,
  streaming,
  marginTop,
  animate,
  ramp,
  after,
  ranges,
}: {
  text: string;
  isDark: boolean;
  /** This block ends in a fence that is still streaming. */
  openFence: boolean;
  /** This block is the tail block of an actively streaming message. */
  streaming: boolean;
  marginTop: number;
  animate: boolean;
  /** The words still fading in, when this block holds some; `after` characters follow the block. */
  ramp: RevealRamp | null;
  after: number;
  /** Find in chat's matches in this block. */
  ranges: readonly FindRange[] | null;
}) {
  // The parse is kept while only the fade or the matches change: those reach
  // the text through `TextMarksContext`.
  const content = useMemo(
    () =>
      isMarkdownSeparatorBlock(text) ? (
        <MarkdownRule palette={markdownPalette(isDark)} />
      ) : (
        <MarkdownRenderer
          style={isDark ? DARK_MARKDOWN_STYLES : LIGHT_MARKDOWN_STYLES}
          rules={isDark ? DARK_MARKDOWN_RULES : LIGHT_MARKDOWN_RULES}
          mergeStyle={true}
          markdownit={MARKDOWN_IT}
          onLinkPress={handleLibraryLinkPress}
          topLevelMaxExceededItem={TOP_LEVEL_MAX_EXCEEDED_ITEM}
          allowedImageHandlers={ALLOWED_IMAGE_HANDLERS}
          defaultImageHandler={DEFAULT_IMAGE_HANDLER}
        >
          {prepareMarkdownForMath(streaming && !openFence && !DISPLAY_MATH.test(text) ? closeStreamingInline(text) : text)}
        </MarkdownRenderer>
      ),
    [text, isDark, streaming, openFence],
  );
  const marks = useMemo<TextMarks | null>(() => (ramp || ranges ? { ramp, after, ranges } : null), [ramp, after, ranges]);
  const ref = useReportActiveMatch(ranges, ranges ? blockText(text).length : 0);
  const body = (
    <TextMarksContext.Provider value={marks}>
      <StreamingBlockContext.Provider value={streaming}>
        <OpenFenceContext.Provider value={openFence}>{content}</OpenFenceContext.Provider>
      </StreamingBlockContext.Provider>
    </TextMarksContext.Provider>
  );
  const containerStyle = marginTop ? { marginTop } : undefined;
  if (!animate) {
    return (
      <View ref={ref} collapsable={false} style={containerStyle}>
        {body}
      </View>
    );
  }
  return (
    <Animated.View entering={BLOCK_ENTERING} style={containerStyle}>
      {body}
    </Animated.View>
  );
});
/** A `$$` block: its TeX is not inline markdown. */
const DISPLAY_MATH = /(?:^|\n)[ \t]*(?:\$\$|\\\[)/;

/**
 * A `<details>` section: a row with its title that opens the body under it.
 * It opens by itself while its body is still arriving, and while Find in chat
 * is on a match inside it.
 */
function DetailsSection({ text, isDark, streaming, marginTop }: { text: string; isDark: boolean; streaming: boolean; marginTop: number }) {
  const palette = markdownPalette(isDark);
  const scope = useContext(FindScopeContext);
  const depth = useContext(DetailsDepthContext);
  const { summary, body, open: startsOpen, closed } = useMemo(
    () => parseDetails(text) ?? { summary: 'Details', body: text, open: false, closed: true },
    [text],
  );
  const [choice, setChoice] = useState<boolean | null>(null);
  const summaryRanges = scope ? findRanges(summary, scope.query, scope.active) : null;
  const summaryCount = summaryRanges?.length ?? 0;
  const activeInside = scope?.active != null && scope.active >= summaryCount;
  const open = activeInside || (choice ?? (startsOpen || (streaming && !closed)));
  const ref = useReportActiveMatch(summaryRanges, summary.length);
  const inner = useMemo(
    () => (scope ? { query: scope.query, active: scope.active === null ? null : scope.active - summaryCount } : null),
    [scope, summaryCount],
  );
  return (
    <View ref={ref} collapsable={false} style={marginTop ? { marginTop } : undefined}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={summary}
        hitSlop={{ top: 9, bottom: 9 }}
        onPress={() => {
          haptics.selection();
          setChoice(!open);
        }}
        style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 6 }}>
        <View style={{ height: TYPE.body.lineHeight, justifyContent: 'center', transform: [{ rotate: open ? '90deg' : '0deg' }] }}>
          <Icon as={CaretRightIcon} size={16} color={palette.muted} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <MarkedText
            text={summary}
            marks={summaryRanges ? { ranges: summaryRanges } : null}
            style={{
              ...TYPE.body,
              fontFamily: FONT_FAMILY.semibold,
              ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
              color: palette.strong,
            }}
          />
        </View>
      </Pressable>
      {open && body ? (
        <Animated.View entering={DETAILS_ENTERING} style={{ marginTop: 8, paddingLeft: 22 }}>
          <FindScopeContext.Provider value={inner}>
            <TableBleedContext.Provider value={0}>
              <DetailsDepthContext.Provider value={depth + 1}>
                <MarkdownBlocks text={body} isDark={isDark} isStreaming={streaming && !closed} />
              </DetailsDepthContext.Provider>
            </TableBleedContext.Provider>
          </FindScopeContext.Provider>
        </Animated.View>
      ) : null}
    </View>
  );
}
const DETAILS_ENTERING = new Keyframe({
  0: { opacity: 0 },
  100: { opacity: 1, easing: Easing.bezier(...MOTION.easing.out) },
}).duration(MOTION.duration.moderate);

type BlockKinds = { first: BlockKind; last: BlockKind };

function blockKinds(block: string): BlockKinds {
  return isMarkdownSeparatorBlock(block) ? { first: 'hr', last: 'hr' } : classifyBlock(block);
}

const PROSE_HEADING_SCALE: Record<ProseHeadingLevel, { fontSize: number; lineHeight: number }> = {
  1: TYPE.h1,
  2: TYPE.h2,
  3: TYPE.h3,
  4: TYPE.h4,
  5: TYPE.base,
  6: TYPE.base,
};

/** One run's look: what the block rules draw for the same markdown, so a message does not move when it settles. */
function proseRunStyle(run: ProseRun, palette: MarkdownPalette): TextStyle {
  const size = run.heading ? PROSE_HEADING_SCALE[run.heading] : TYPE.body;
  let style: TextStyle = { ...size, color: palette.text };
  if (run.heading || run.bold) {
    style = {
      ...style,
      fontFamily: FONT_FAMILY.semibold,
      ...(Platform.OS === 'ios' ? { fontWeight: '600' } : null),
      color: palette.strong,
    };
  }
  if (run.italic) style = { ...style, fontStyle: 'italic' };
  if (run.mark) style = { ...style, backgroundColor: palette.highlight, color: palette.strong };
  if (run.underline) style = { ...style, textDecorationLine: 'underline', textDecorationColor: palette.strong };
  if (run.strike) {
    style = {
      ...style,
      textDecorationLine: 'line-through',
      textDecorationColor: palette.mutedDecoration,
      color: palette.muted,
    };
  }
  if (run.linkHref) {
    style = { ...style, textDecorationLine: 'underline', textDecorationColor: palette.linkDecoration, color: palette.link };
  }
  return style;
}

/**
 * Renders one contiguous run of settled prose blocks (paragraphs, headings,
 * inside a SINGLE native selectable text view so users can drag selection
 * handles seamlessly across paragraphs and headings.
 */
const UnifiedProseBlock = memo(function UnifiedProseBlock({
  runs,
  isDark,
  marginTop,
  allowFallbackTextInput,
  query,
  active,
}: {
  /** Find in chat: the query, and the ordinal here of the match the reader is on. */
  query: string | null;
  active: number | null;
  runs: readonly ProseRun[];
  isDark: boolean;
  marginTop: number;
  allowFallbackTextInput: boolean;
}) {
  const palette = markdownPalette(isDark);
  // The runs end to end, without the blank spacer lines, are the text the
  // matches count over; `placed` is each run with where it starts in it.
  const { text, placed } = useMemo(() => {
    let joined = '';
    const list = runs.map((run) => {
      const start = joined.length;
      if (!run.spacerHeight) joined += run.text;
      return { run, start };
    });
    return { text: joined, placed: list };
  }, [runs]);
  const ranges = useMemo(() => (query ? findRanges(text, query, active) : null), [text, query, active]);
  const marks = useMemo<TextMarks | null>(() => (ranges ? { ranges } : null), [ranges]);
  const ref = useReportActiveMatch(ranges, text.length);

  const bodyStyle = useMemo<TextStyle>(
    () => ({
      color: palette.text,
      ...TYPE.body,
      fontFamily: FONT_FAMILY.regular,
      ...(Platform.OS === 'ios' ? { fontWeight: '400' } : null),
    }),
    [palette.text],
  );

  return (
    <View ref={ref} collapsable={false} style={marginTop ? { marginTop } : undefined}>
      <TextMarksContext.Provider value={marks}>
        <MarkdownText selectable iosFallbackTextInput={allowFallbackTextInput} style={bodyStyle} {...ANDROID_LINK_TAPS}>
          {placed.map(({ run, start }, index) => {
            const next = placed[index + 1]?.run;
            const place = {
              textStart: start,
              textFromEnd: text.length - start,
              chipNext: Boolean(next && (next.code || next.kbd || next.mark)),
            };
            if (run.spacerHeight) {
              return (
                <MarkdownText
                  // biome-ignore lint/suspicious/noArrayIndexKey: Flat compiled runs carry no internal state.
                  key={index}
                  style={{ fontSize: run.spacerHeight, lineHeight: run.spacerHeight }}
                >
                  {run.text}
                </MarkdownText>
              );
            }
            if (run.code || run.kbd) {
              const code = (
                <InlineCode
                  key={index}
                  code={run.text}
                  isDark={isDark}
                  keycap={run.kbd}
                  insideLink={Boolean(run.linkHref)}
                  line={run.heading ? PROSE_HEADING_SCALE[run.heading] : TYPE.body}
                  place={place}
                />
              );
              if (!run.linkHref) return code;
              const href = run.linkHref;
              return (
                <MarkdownText
                  key={index}
                  style={proseRunStyle(run, palette)}
                  accessibilityRole="link"
                  onPress={() => openExternalLink(href)}
                >
                  {code}
                </MarkdownText>
              );
            }
            const style = proseRunStyle(run, palette);
            const shifted = run.shift ? shiftedStyle(run.text, run.shift, style) : { text: run.text, style };
            const href = run.linkHref;
            return (
              <MarkedText
                key={index}
                text={shifted.text}
                place={place}
                style={shifted.style}
                accessibilityRole={href ? 'link' : undefined}
                onPress={href ? () => openExternalLink(href) : undefined}
              />
            );
          })}
        </MarkdownText>
      </TextMarksContext.Provider>
    </View>
  );
});

const COMPILED_PROSE_CACHE_MAX = 4096;
/**
 * The cache is bounded by the text it holds too. A count of 128 held a
 * fraction of a 1 MB reply's ~2,000 blocks, so its settle re-parsed nearly
 * all of them at once.
 */
const COMPILED_PROSE_CACHE_MAX_CHARS = 2_000_000;
const compiledProseCache = new Map<string, CompiledProseBlock | null>();
let compiledProseCacheChars = 0;

/**
 * Bounded LRU cache around `compileProseBlock` so stream settle
 * (`isStreaming: true -> false`) and remounts reuse already-parsed blocks
 * instead of synchronously re-parsing every prose block in long replies.
 */
function cachedCompileProseBlock(
  prepared: string,
  md: MarkdownItLike,
  allowInteractiveSpans: boolean,
): CompiledProseBlock | null {
  const key = `${allowInteractiveSpans ? '1' : '0'}:${prepared}`;
  if (compiledProseCache.has(key)) {
    const hit = compiledProseCache.get(key) ?? null;
    compiledProseCache.delete(key);
    compiledProseCache.set(key, hit);
    return hit;
  }
  const compiled = compileProseBlock(prepared, md, { allowInteractiveSpans });
  while (
    compiledProseCache.size > 0 &&
    (compiledProseCache.size >= COMPILED_PROSE_CACHE_MAX ||
      compiledProseCacheChars + key.length > COMPILED_PROSE_CACHE_MAX_CHARS)
  ) {
    const oldest = compiledProseCache.keys().next().value as string;
    compiledProseCache.delete(oldest);
    compiledProseCacheChars -= oldest.length;
  }
  compiledProseCache.set(key, compiled);
  compiledProseCacheChars += key.length;
  return compiled;
}

type RenderItem =
  | ReturnType<typeof groupImageBlocks>[number]
  | {
      kind: 'prose';
      index: number;
      last: number;
      runs: ProseRun[];
      hasInteractiveSpan: boolean;
    };

function MarkdownBlocks({ text, isDark, isStreaming }: { text: string; isDark: boolean; isStreaming?: boolean }) {
  // Split raw text first so `splitMarkdown`'s prefix cache stays O(delta) while
  // streaming; math normalization runs inside each memoized `MarkdownBlock` so
  // settled prefix blocks are never re-scanned from byte 0 on every tick.
  const { blocks, endsInOpenFence } = useMemo(() => {
    const split = splitMarkdown(text);
    return { blocks: foldDetails(split.blocks), endsInOpenFence: split.endsInOpenFence };
  }, [text]);
  const ramp = useRevealRamp(text, Boolean(isStreaming));
  // How much text follows each block, for the blocks the fading edge still reaches.
  const afterOf = useMemo(() => {
    const after = new Map<number, number>();
    if (!ramp) return after;
    const reach = ramp[ramp.length - 1].upTo;
    let from = text.length;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const at = text.lastIndexOf(blocks[i], from);
      if (at < 0) break;
      const following = text.length - at - blocks[i].length;
      if (following >= reach) break;
      after.set(i, following);
      from = at - 1;
      if (from < 0) break;
    }
    return after;
  }, [ramp, text, blocks]);
  const scope = useContext(FindScopeContext);
  const depth = useContext(DetailsDepthContext);
  const query = scope?.query || null;
  const matchCounts = useMemo(
    () => (query ? blocks.map((block) => countBlockMatches(block, query, depth)) : null),
    [blocks, query, depth],
  );
  // Matches before each block, summed once: summing per block was O(blocks²).
  const matchesBefore = useMemo(() => {
    if (!matchCounts) return null;
    const before = new Array<number>(matchCounts.length);
    let sum = 0;
    for (let i = 0; i < matchCounts.length; i++) {
      before[i] = sum;
      sum += matchCounts[i];
    }
    return before;
  }, [matchCounts]);
  /** The ordinal, counted from block `index`, of the match the reader is on. */
  const activeFrom = (index: number): number | null => {
    if (!matchesBefore || scope?.active == null) return null;
    return scope.active - matchesBefore[index];
  };
  const fenceGrowing = useFenceStillGrowing(text, endsInOpenFence, isStreaming);

  // Blocks present on the first render (history, a remount, a recycled row)
  // appear at once; only blocks that arrive afterwards animate in. Text that is
  // not an extension of the previous text is a different message: reset.
  const firstCount = useRef<number | null>(null);
  const warmedPrefixCount = useRef(0);
  const previousText = useRef(text);
  if (firstCount.current === null || !text.startsWith(previousText.current)) {
    firstCount.current = blocks.length;
    warmedPrefixCount.current = 0;
  }
  previousText.current = text;

  // `classifyBlock` reads only a block's first and last lines, so this costs
  // little per block however long the message grows.
  const kinds = useMemo(() => blocks.map(blockKinds), [blocks]);

  // A run of image-only blocks with two or more images is one swipeable
  // gallery; every other block renders as markdown. When the message is settled
  // (`!isStreaming`), consecutive pure-prose blocks merge into ONE selectable
  // text view so drag handles cross paragraphs, headings, and list items.
  const items = useMemo<RenderItem[]>(() => {
    const grouped = groupImageBlocks(blocks);
    const allowInteractiveSpans = IOS_TEXT_VIEW || Platform.OS !== 'ios';
    const md = MARKDOWN_IT as unknown as MarkdownItLike;
    if (isStreaming) {
      // Pre-warm completed prefix blocks (excluding the growing tail block)
      // one block at a time so stream settle only parses the final block.
      if (typeof md?.parse === 'function' && grouped.length - 1 > warmedPrefixCount.current) {
        for (let i = warmedPrefixCount.current; i < grouped.length - 1; i++) {
          const item = grouped[i];
          if (item.kind === 'markdown' && !isMarkdownSeparatorBlock(item.text) && !parseDetails(item.text)) {
            cachedCompileProseBlock(prepareMarkdownForMath(item.text), md, allowInteractiveSpans);
          }
        }
        warmedPrefixCount.current = grouped.length - 1;
      }
      return grouped;
    }
    if (typeof md?.parse !== 'function') return grouped;

    const merged: RenderItem[] = [];
    let pending: { index: number; last: number; compiled: CompiledProseBlock[]; chars: number } | null = null;
    const flushPending = () => {
      if (!pending) return;
      merged.push({
        kind: 'prose',
        index: pending.index,
        last: pending.last,
        runs: mergeCompiledProseBlocks(pending.compiled),
        hasInteractiveSpan: pending.compiled.some((c) => c.hasInteractiveSpan),
      });
      pending = null;
    };

    for (let i = 0; i < grouped.length; i++) {
      const item = grouped[i];
      if (item.kind === 'markdown' && !isMarkdownSeparatorBlock(item.text) && !parseDetails(item.text)) {
        const compiled = cachedCompileProseBlock(prepareMarkdownForMath(item.text), md, allowInteractiveSpans);
        if (compiled) {
          if (pending && !joinsProseView(pending.chars, item.text.length)) flushPending();
          if (!pending) {
            pending = { index: item.index, last: item.index, compiled: [compiled], chars: item.text.length };
          } else {
            pending.last = item.index;
            pending.compiled.push(compiled);
            pending.chars += item.text.length;
          }
          continue;
        }
      }
      flushPending();
      merged.push(item);
    }
    flushPending();
    return merged;
  }, [blocks, isStreaming]);

  return (
    <View>
      {items.map((item, itemIndex) => {
        // Position is the identity: streaming only appends, so block N stays
        // block N, and a gallery keeps the index of its first block.
        const index = item.index;
        const previous = itemIndex === 0 ? null : items[itemIndex - 1];
        const previousLast = previous
          ? previous.kind === 'gallery' || previous.kind === 'prose'
            ? previous.last
            : previous.index
          : null;
        const marginTop = collapsedGap(previousLast === null ? null : kinds[previousLast].last, kinds[index].first);
        if (item.kind === 'gallery') {
          return (
            <View key={index} style={marginTop ? { marginTop } : undefined}>
              <MarkdownImageGallery images={item.images} isDark={isDark} />
            </View>
          );
        }
        if (item.kind === 'prose') {
          return (
            <UnifiedProseBlock
              key={`prose-${index}`}
              runs={item.runs}
              isDark={isDark}
              marginTop={marginTop}
              allowFallbackTextInput={!item.hasInteractiveSpan}
              query={query}
              active={activeFrom(index)}
            />
          );
        }
        const isTail = index === blocks.length - 1;
        if (kinds[index].first === 'details' && depth < MAX_DETAILS_DEPTH) {
          return (
            <FindScopeContext.Provider key={index} value={query ? { query, active: activeFrom(index) } : null}>
              <DetailsSection text={item.text} isDark={isDark} streaming={Boolean(isStreaming) && isTail} marginTop={marginTop} />
            </FindScopeContext.Provider>
          );
        }
        const after = afterOf.get(index);
        return (
          <MarkdownBlock
            key={index}
            text={item.text}
            isDark={isDark}
            openFence={fenceGrowing && isTail}
            streaming={Boolean(isStreaming) && isTail}
            marginTop={marginTop}
            animate={index >= (firstCount.current ?? 0) && WORDLESS_KINDS.has(kinds[index].first)}
            ramp={after === undefined ? null : ramp}
            after={after ?? 0}
            ranges={query && matchCounts?.[index] ? findRanges(blockText(item.text), query, activeFrom(index)) : null}
          />
        );
      })}
    </View>
  );
}


/**
 * SelectableMarkdownText
 *
 * Renders markdown with natively selectable text. On an iOS binary without
 * the `UITextView` native view, a double tap opens a selection sheet instead.
 */
export const SelectableMarkdownText: React.FC<SelectableMarkdownTextProps> = memo(
  function SelectableMarkdownText({ children, isDark: isDarkProp, isStreaming, remoteImages = 'placeholder', allowGenui = true, surface }: SelectableMarkdownTextProps) {
    const { colorScheme } = useColorScheme();
    const isDark = isDarkProp ?? colorScheme === 'dark';
    // A generative-UI fallback sits inside its message: the message's double tap covers it.
    const isOutermost = useContext(GenuiRoutingContext);

    // Trailing whitespace would add empty space below the last block. A closer the model glued to the
    // last statement of a generative-UI block moves to its own line, so the block ends where it should.
    const text = separateGenuiClosers(typeof children === 'string' ? children.trimEnd() : String(children || '').trimEnd());

    return (
      <MarkdownImagesContext.Provider value={remoteImages}>
        <MarkdownSurfaceContext.Provider value={surface}>
          <GenuiRoutingContext.Provider value={isOutermost && allowGenui}>
            {Platform.OS === 'ios' && !IOS_TEXT_VIEW && isOutermost ? (
              <IOSSelectableMarkdown text={text} isDark={isDark}>
                <MarkdownBlocks text={text} isDark={isDark} isStreaming={isStreaming} />
              </IOSSelectableMarkdown>
            ) : (
              <MarkdownBlocks text={text} isDark={isDark} isStreaming={isStreaming} />
            )}
          </GenuiRoutingContext.Provider>
        </MarkdownSurfaceContext.Provider>
      </MarkdownImagesContext.Provider>
    );
  },
);
