/**
 * The iOS selection fallback, moved out of `selectable-markdown.tsx`
 * (KRTX-1292): on an iOS binary without `RNUITextView` (`IOS_TEXT_VIEW`
 * false), a double tap on the message opens this selection sheet with
 * selectable `MarkdownText` (avoiding stock `TextInput` responder clashes
 * with `KeyboardGestureArea`). This module imports only leaf modules; the main
 * markdown module passes the rendered blocks in as `children`, so nothing here
 * imports back into it.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text as RNText, View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import {
  SheetScrollView,
  SheetView,
  SheetTouchableOpacity as BottomSheetTouchable,
} from '@/components/kortix/sheet-parts';
import * as Haptics from 'expo-haptics';
import * as Clipboard from 'expo-clipboard';
import { genuiToMarkdown } from '@kortix/sdk/genui';

import { CopyIcon as Copy } from '@/lib/icons';
import { THEME } from '@/lib/utils/theme';
import { TYPE } from '@/lib/markdown/markdown-layout';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { log } from '@/lib/logger';
import { KortixBottomSheetModal } from '@/components/kortix/sheet';
import { MarkdownText } from './markdown-text';

interface TextSelectionModalProps {
  sheetRef: React.RefObject<BottomSheetModal | null>;
  text: string;
  isDark: boolean;
  onDismiss: () => void;
}

function TextSelectionModal({ sheetRef, text, isDark, onDismiss }: TextSelectionModalProps) {
  const insets = useSafeAreaInsets();
  const snapPoints = useMemo(() => ['70%', '95%'], []);
  const [copied, setCopied] = useState(false);
  // The sheet shows and copies the raw message text, so a generative UI block
  // becomes its markdown here: selecting or copying never yields OpenUI source.
  // The sheet mounts on the first double tap, so this runs off the render path.
  const markdown = useMemo(() => genuiToMarkdown(text), [text]);

  const colors = {
    text: isDark ? THEME.dark.foreground : THEME.light.foreground,
    muted: isDark ? THEME.dark.mutedForeground : THEME.light.mutedForeground,
  };

  const handleCopyAll = useCallback(async () => {
    try {
      await Clipboard.setStringAsync(markdown);
      setCopied(true);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      log.error('Failed to copy:', err);
    }
  }, [markdown]);

  return (
    <KortixBottomSheetModal
      ref={sheetRef}
      snapPoints={snapPoints}
      index={0}
      enablePanDownToClose
      enableContentPanningGesture={false}
      enableDynamicSizing={false}
      onDismiss={onDismiss}
      style={{
        zIndex: 999,
        elevation: Platform.OS === 'android' ? 50 : undefined,
      }}
    >
      <SheetView style={{ flex: 1 }}>
        {/* Header - fixed at top */}
        <View style={[drawerStyles.header, { paddingHorizontal: 24 }]}>
          <RNText style={[drawerStyles.title, { color: colors.text }]}>
            Select Text
          </RNText>
          <BottomSheetTouchable
            onPress={handleCopyAll}
            hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
            style={[drawerStyles.copyButton, {
              backgroundColor: 'transparent',
              borderColor: isDark ? THEME.dark.border : THEME.light.border,
            }]}
          >
            <Copy size={16} color={colors.text} />
            <RNText style={[drawerStyles.copyButtonText, { color: colors.text }]}>
              {copied ? 'Copied!' : 'Copy All'}
            </RNText>
          </BottomSheetTouchable>
        </View>

        {/* Hint */}
        <RNText style={[drawerStyles.hint, { color: colors.muted, paddingHorizontal: 24 }]}>
          Tap and hold text to select
        </RNText>

        {/* Scrollable + natively selectable text (`RNUITextView` on iOS when available, read-only `UITextView` via `TextInput` otherwise) */}
        <SheetScrollView
          contentContainerStyle={{
            paddingHorizontal: 24,
            paddingBottom: insets.bottom + 24,
          }}
        >
          <MarkdownText
            selectable
            iosFallbackTextInput
            style={[
              drawerStyles.textContent,
              {
                color: colors.text,
              },
            ]}
          >
            {markdown}
          </MarkdownText>
        </SheetScrollView>
      </SheetView>
    </KortixBottomSheetModal>
  );
}

const drawerStyles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 16,
  },
  title: {
    fontSize: 20,
    fontFamily: 'Roobert-SemiBold',
  },
  hint: {
    fontSize: 13,
    fontFamily: 'Roobert-Regular',
    marginBottom: 16,
  },
  copyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 20,
    borderWidth: 1,
  },
  copyButtonText: {
    fontSize: 14,
    fontFamily: 'Roobert-Medium',
  },
  textContent: {
    ...TYPE.body,
    fontFamily: 'Roobert-Regular',
  },
});

const DOUBLE_TAP_DELAY_MS = 300;

function noop() {}

/**
 * iOS binary without `RNUITextView` only: a double tap opens the selection sheet. The sheet mounts on the first
 * double tap, not with every text part, and stays mounted after dismiss.
 * `Pressable` is deliberate, NOT `Button`: this is a gesture target over body
 * text, so it must have no press animation at all.
 */
export function IOSSelectableMarkdown({
  text,
  isDark,
  children,
}: {
  text: string;
  isDark: boolean;
  /** The rendered markdown blocks: the Pressable's content, passed in so this
   * module never imports the main renderer. */
  children: React.ReactNode;
}) {
  const bottomSheetRef = useRef<BottomSheetModal>(null);
  const lastTapRef = useRef(0);
  const presentOnMountRef = useRef(false);
  const [sheetMounted, setSheetMounted] = useState(false);

  useEffect(() => {
    if (sheetMounted && presentOnMountRef.current) {
      presentOnMountRef.current = false;
      bottomSheetRef.current?.present();
    }
  }, [sheetMounted]);

  const handlePress = useCallback(() => {
    const now = Date.now();
    if (now - lastTapRef.current >= DOUBLE_TAP_DELAY_MS) {
      lastTapRef.current = now;
      return;
    }
    lastTapRef.current = 0;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (sheetMounted) {
      bottomSheetRef.current?.present();
    } else {
      presentOnMountRef.current = true;
      setSheetMounted(true);
    }
  }, [sheetMounted]);

  return (
    <>
      <Pressable onPress={handlePress}>{children}</Pressable>
      {sheetMounted ? (
        <TextSelectionModal sheetRef={bottomSheetRef} text={text} isDark={isDark} onDismiss={noop} />
      ) : null}
    </>
  );
}
