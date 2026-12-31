/**
 * Google Play in-app updates (Android). Play draws the "Update available"
 * dialog and downloads the new version in the background.
 *
 * `null` on iOS, in Expo Go and on a binary built before this module.
 */
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

export interface PlayUpdateInfo {
  /** Play has a newer version this device may install in the background. */
  available: boolean;
  /** An update is on the device and waits for `install()`. */
  downloaded: boolean;
  versionCode: number;
}

interface PlayUpdateModule {
  check(): Promise<PlayUpdateInfo>;
  /** Shows Play's dialog. `true` when the user accepted. */
  prompt(): Promise<boolean>;
  /** Installs the downloaded update; Play restarts the app. */
  install(): Promise<void>;
  addListener(event: 'onDownloaded', listener: () => void): { remove(): void };
}

export const PlayUpdate: PlayUpdateModule | null =
  Platform.OS === 'android' ? requireOptionalNativeModule<PlayUpdateModule>('KortixPlayUpdate') : null;
