/**
 * AttachSheet — what the composer's `+` opens, on project home and in a
 * thread: one row of three tiles, Camera · Photos · Files. No title.
 *
 * A tile closes the sheet, and the source opens when the sheet has gone
 * (`onDismiss`) — never two overlays at once, and no native chooser in
 * between. `children` render under the tiles (the thread's Recent files row);
 * they close the sheet the same way through `closeThen`.
 *
 * Layout is `PickerSheet`'s: 16pt sides, 4pt under the handle, 16pt between
 * blocks, bottom `max(insets.bottom, 16) + 8`.
 */
import * as React from 'react';
import { Linking, Pressable, View } from 'react-native';
import Reanimated from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Sheet, useCloseThen, type SheetRef } from '@/components/kortix/sheet';
import { useControlFill } from '@/components/kortix/surface-context';
import { useConfirmDialog } from '@/components/kortix/confirm-dialog';
import { Icon } from '@/components/ui/icon';
import { cn } from '@/lib/utils/utils';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { CameraIcon, ClipboardIcon, FilesIcon, ImageIcon, type AppIcon } from '@/lib/icons';
import {
  ATTACH_SOURCES,
  type AttachSource,
  type AttachSourceId,
} from '@/lib/session/attach-sources';
import type { AttachedFile } from '@/lib/session/attachments';
import { useAttachmentPicker } from './useAttachmentPicker';
import { usePressScale } from './use-press-scale';

const SOURCE_ICONS: Record<AttachSourceId, AppIcon> = {
  camera: CameraIcon,
  photos: ImageIcon,
  files: FilesIcon,
  paste: ClipboardIcon,
};

export interface AttachSheetRef extends SheetRef {
  /** Closes the sheet, then runs `action` once it has gone. */
  closeThen: (action: () => void) => void;
}

export interface AttachSheetProps {
  onPick: (files: AttachedFile[]) => void;
  /** True while picked photos are still being scaled down (`useAttachmentPicker`). */
  onPreparingChange?: (preparing: boolean) => void;
  /** More blocks under the tiles. */
  children?: React.ReactNode;
}

/** Memoized: the composer around it re-renders on every keystroke and passes stable props. */
export const AttachSheet = React.memo(React.forwardRef<AttachSheetRef, AttachSheetProps>(
  ({ onPick, onPreparingChange, children }, ref) => {
    const sheetRef = React.useRef<SheetRef>(null);
    const { deferAfterClose, takeAfterClose, clearAfterClose } = useCloseThen();
    const insets = useSafeAreaInsets();
    // Camera permission denied: one confirm that offers Settings (the native
    // alert on iOS, design.md → Confirmations).
    const { confirm, dialog: cameraDeniedDialog } = useConfirmDialog();
    const showCameraDenied = React.useCallback(
      () =>
        confirm({
          title: 'Turn on camera access?',
          description: 'Allow Camera for Kortix in Settings to take a photo.',
          confirmLabel: 'Open Settings',
          onConfirm: () => void Linking.openSettings(),
        }),
      [confirm],
    );
    const openSource = useAttachmentPicker(onPick, showCameraDenied, onPreparingChange);

    const closeThen = React.useCallback(
      (action: () => void) => {
        deferAfterClose(action);
        sheetRef.current?.close();
      },
      [deferAfterClose]
    );

    React.useImperativeHandle(
      ref,
      () => ({
        open: () => {
          clearAfterClose();
          sheetRef.current?.open();
        },
        close: () => sheetRef.current?.close(),
        closeThen,
      }),
      [closeThen, clearAfterClose],
    );

    const handleDismiss = React.useCallback(() => takeAfterClose()?.(), [takeAfterClose]);

    return (
      <>
        <Sheet ref={sheetRef} enablePanDownToClose onDismiss={handleDismiss}>
          <View
            className="gap-4 px-4 pt-1"
            style={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
            <View className="flex-row gap-2">
              {ATTACH_SOURCES.map((source) => (
                <SourceTile
                  key={source.id}
                  source={source}
                  onPress={() => closeThen(() => openSource(source.id))}
                />
              ))}
            </View>
            {children}
          </View>
        </Sheet>

        {cameraDeniedDialog}
      </>
    );
  },
));
AttachSheet.displayName = 'AttachSheet';

/** One source: 24pt icon over its label on a `bg-secondary` tile (the glass fill on the iOS 26 sheet), an equal share of the row. */
function SourceTile({ source, onPress }: { source: AttachSource; onPress: () => void }) {
  const { onPressIn, onPressOut, animatedStyle } = usePressScale(0.96);
  const fill = useControlFill();

  return (
    <Reanimated.View className="flex-1" style={animatedStyle}>
      <Pressable
        onPress={() => {
          haptics.tap();
          onPress();
        }}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        accessibilityRole="button"
        accessibilityLabel={source.label}
        accessibilityHint={source.hint}
        className={cn('min-h-24 items-center justify-center gap-2 rounded-2xl px-2 py-4', fill)}>
        <Icon as={SOURCE_ICONS[source.id]} size={24} className="text-foreground" />
        <Text variant="small" className="leading-5" numberOfLines={1}>
          {source.label}
        </Text>
      </Pressable>
    </Reanimated.View>
  );
}

