/**
 * useAttachmentPicker — opens one attach source directly: the camera, the
 * photo library, the file browser, or the image on the clipboard. `AttachSheet` is the chooser in front of
 * it; there is no native action sheet or alert in between.
 *
 * Picked files go to `onPick`; nothing is uploaded here (see
 * `lib/session/attachments.ts`). The photo library needs no permission on
 * either platform (PHPicker / Android photo picker). The camera does:
 * `onCameraDenied` fires when the user has refused it.
 *
 * A photo or camera shot longer than `MAX_IMAGE_EDGE` on its long edge is
 * scaled down to it before `onPick` (`downscaleImageAsset`): a full-size
 * phone photo is several MB to upload for no visible gain. A GIF, a small
 * image, or any manipulator failure keeps the original.
 *
 * Paste writes the clipboard's image to a cache PNG and scales it the same
 * way. On iOS 16+ the attach sheet reads the clipboard through the system
 * Paste control (`ClipboardPasteButton`), which needs no "Allow Paste"
 * prompt, and hands the image in; elsewhere this hook reads it.
 *
 * If Android kills the host activity mid-pick, this hook's in-flight call
 * never resolves; `useRecoverPendingPick` (`useRecoverPendingPick.ts`)
 * recovers the result on the next mount instead.
 */
import { useCallback } from 'react';
import * as Clipboard from 'expo-clipboard';
import type { ClipboardImage } from 'expo-clipboard';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { ImageManipulator, SaveFormat, type ImageManipulatorContext, type ImageRef } from 'expo-image-manipulator';
import * as ImagePicker from 'expo-image-picker';

import { useToast } from '@/components/kortix/toast-provider';
import {
  documentAssetToFile,
  imageAssetToFile,
  type AttachSourceId,
  type ImageAssetLike,
} from '@/lib/session/attach-sources';
import type { AttachedFile } from '@/lib/session/attachments';
import { log } from '@/lib/logger';

const OPEN_FAILED: Record<AttachSourceId, string> = {
  camera: 'Unable to open the camera. Try again.',
  photos: 'Unable to open your photos. Try again.',
  files: 'Unable to open your files. Try again.',
  paste: 'Unable to paste the image. Copy it again, then try again.',
};

/** The longest edge, in pixels, a picked photo uploads at. */
export const MAX_IMAGE_EDGE = 2048;
/** JPEG quality of a scaled-down photo. */
const DOWNSCALED_JPEG_QUALITY = 0.85;

/** A picked image with the pixel size the picker reports. */
export interface SizedImageAsset extends ImageAssetLike {
  width?: number | null;
  height?: number | null;
}

/**
 * How to scale `asset` down, or null to keep it as it is: a GIF (it may
 * move), an unknown size, or a long edge at or under `MAX_IMAGE_EDGE`. A PNG
 * or WebP stays lossless PNG (it may be transparent); anything else becomes
 * JPEG.
 */
export function downscalePlan(
  asset: SizedImageAsset,
): { resize: { width: number } | { height: number }; format: 'png' | 'jpeg' } | null {
  const mime = (asset.mimeType ?? '').toLowerCase();
  const ext = (asset.fileName ?? asset.uri).split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  if (mime === 'image/gif' || ext === 'gif') return null;
  const { width, height } = asset;
  if (!width || !height || Math.max(width, height) <= MAX_IMAGE_EDGE) return null;
  const lossless = mime === 'image/png' || mime === 'image/webp' || ext === 'png' || ext === 'webp';
  return {
    resize: width >= height ? { width: MAX_IMAGE_EDGE } : { height: MAX_IMAGE_EDGE },
    format: lossless ? 'png' : 'jpeg',
  };
}

/** `name` with the extension of `format` (`IMG_1.HEIC` -> `IMG_1.jpg`). */
function renamed(name: string | null | undefined, format: 'png' | 'jpeg'): string | undefined {
  if (!name) return undefined;
  const base = name.replace(/\.[^./]+$/, '');
  return `${base}.${format === 'png' ? 'png' : 'jpg'}`;
}

/** `asset` scaled down per `downscalePlan`; the original on any failure. */
export async function downscaleImageAsset<T extends SizedImageAsset>(asset: T): Promise<T> {
  const plan = downscalePlan(asset);
  if (!plan) return asset;
  let context: ImageManipulatorContext | null = null;
  let image: ImageRef | null = null;
  try {
    context = ImageManipulator.manipulate(asset.uri).resize(plan.resize);
    image = await context.renderAsync();
    const result = await image.saveAsync(
      plan.format === 'png'
        ? { format: SaveFormat.PNG }
        : { format: SaveFormat.JPEG, compress: DOWNSCALED_JPEG_QUALITY },
    );
    return {
      ...asset,
      uri: result.uri,
      width: result.width,
      height: result.height,
      mimeType: plan.format === 'png' ? 'image/png' : 'image/jpeg',
      fileName: renamed(asset.fileName, plan.format) ?? asset.fileName,
      // The new file's size is not known here; the upload reads it.
      fileSize: undefined,
    };
  } catch (error) {
    log.warn('[attach] could not scale the image down; attaching the original', error);
    return asset;
  } finally {
    context?.release?.();
    image?.release?.();
  }
}

/**
 * The clipboard's image as a cache file: the attachment pipeline reads a
 * local file URI (`readLocalBlob`), as it does a picked photo. A long edge
 * over `MAX_IMAGE_EDGE` is scaled down: a full-size copied photo is a PNG of
 * tens of MB. `image` is what the iOS Paste control already read; without
 * it the clipboard is read here, which asks for paste permission on iOS.
 */
async function pastedImageFile(image?: ClipboardImage | null): Promise<AttachedFile> {
  const pasted = image ?? (await Clipboard.getImageAsync({ format: 'png' }));
  if (!pasted?.data) throw new Error('The clipboard holds no image.');
  const name = `pasted_${Date.now()}.png`;
  const uri = `${FileSystem.cacheDirectory}${name}`;
  await FileSystem.writeAsStringAsync(uri, pasted.data.slice(pasted.data.indexOf(',') + 1), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return imageAssetToFile(
    await downscaleImageAsset({
      uri,
      fileName: name,
      mimeType: 'image/png',
      width: pasted.size?.width,
      height: pasted.size?.height,
    }),
  );
}

export function useAttachmentPicker(
  onPick: (files: AttachedFile[]) => void,
  onCameraDenied: () => void,
  /** True while picked photos are still being scaled down: Send waits for them. */
  onPreparingChange?: (preparing: boolean) => void,
): (source: AttachSourceId, pastedImage?: ClipboardImage) => void {
  const toast = useToast();

  return useCallback(
    (source: AttachSourceId, pastedImage?: ClipboardImage) => {
      const run = async () => {
        if (source === 'paste') {
          onPreparingChange?.(true);
          try {
            onPick([await pastedImageFile(pastedImage)]);
          } finally {
            onPreparingChange?.(false);
          }
          return;
        }

        if (source === 'camera') {
          const { granted } = await ImagePicker.requestCameraPermissionsAsync();
          if (!granted) {
            onCameraDenied();
            return;
          }
          const result = await ImagePicker.launchCameraAsync({ quality: 0.9 });
          if (result.canceled) return;
          onPreparingChange?.(true);
          try {
            onPick([imageAssetToFile(await downscaleImageAsset(result.assets[0]), `photo_${Date.now()}.jpg`)]);
          } finally {
            onPreparingChange?.(false);
          }
          return;
        }

        if (source === 'photos') {
          const result = await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'],
            allowsMultipleSelection: true,
            quality: 0.9,
          });
          if (result.canceled) return;
          // One decode at a time: a batch of full-size photos decoded at once
          // can exhaust native memory. Each tile shows as its photo is ready.
          onPreparingChange?.(true);
          try {
            for (const asset of result.assets) onPick([imageAssetToFile(await downscaleImageAsset(asset))]);
          } finally {
            onPreparingChange?.(false);
          }
          return;
        }

        const result = await DocumentPicker.getDocumentAsync({
          multiple: true,
          copyToCacheDirectory: true,
        });
        if (result.canceled) return;
        onPick(result.assets.map(documentAssetToFile));
      };

      // A picker throws when the device has no such source (no camera on a
      // simulator) or when another picker is still open. Paste throws when
      // the clipboard has no image any more, or iOS paste was refused.
      run().catch((error) => {
        log.warn(`[attach] ${source} failed`, error);
        toast.error(OPEN_FAILED[source]);
      });
    },
    [onPick, onCameraDenied, onPreparingChange, toast],
  );
}
