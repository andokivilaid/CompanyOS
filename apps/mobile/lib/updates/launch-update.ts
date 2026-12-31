/** Decisions for the two launch-time updates: over the air, and Google Play. */

/** A slow download never holds the launch longer than this. */
export const LAUNCH_INSTALL_TIMEOUT_MS = 8_000;

/**
 * Set by `PushNotificationsBridge` when `getLastNotificationResponse()` is
 * non-null at cold start, before it calls `clearLastNotificationResponse()`.
 * Read by `LaunchUpdateScreen` so a cold-start notification tap is never
 * overwritten by a launch-time OTA reload.
 */
let launchedFromNotification = false;

export function markLaunchedFromNotification(): void {
  launchedFromNotification = true;
}

export function wasLaunchedFromNotification(): boolean {
  return launchedFromNotification;
}

export function resetLaunchedFromNotificationForTest(): void {
  launchedFromNotification = false;
}

const SUPPORTED_ANDROID_RELOAD_URI = /^(https?|file|data):/i;

/**
 * Reload-screen image config for `Updates.reloadAsync`. On Android release
 * builds `Image.resolveAssetSource` returns a scheme-less drawable name (e.g.
 * `assets_images_splash`), which `expo-updates`'s `ReloadScreenView.kt` fails
 * to load and replaces with a native ProgressBar spinner even when
 * `spinner.enabled` is false. Omit the image when Android cannot load the URI.
 */
export function reloadScreenImageOption(
  platformOs: string,
  uri: string | undefined,
  size: number,
): { url: string; width: number; height: number; scale: number } | undefined {
  if (!uri) return undefined;
  if (platformOs === 'android' && !SUPPORTED_ANDROID_RELOAD_URI.test(uri)) {
    return undefined;
  }
  return { url: uri, width: size, height: size, scale: 1 };
}

export interface LaunchInstallInput {
  /** Over-the-air updates run in this build (off in Expo Go and dev builds). */
  enabled: boolean;
  /** The launch check found an update, or already downloaded it. */
  updateFound: boolean;
  /** The first screen is on: from here the app is never reloaded. */
  splashHidden: boolean;
  /** JS restarts since the cold start. One install per launch, so no loop. */
  restartCount: number;
  /** A link or a notification opened the app: go straight to its target. */
  openedFromOutside: boolean;
}

/** Install the found update now, while the launch screen still covers the app. */
export function shouldInstallAtLaunch(input: LaunchInstallInput): boolean {
  return (
    input.enabled &&
    input.updateFound &&
    !input.splashHidden &&
    input.restartCount === 0 &&
    !input.openedFromOutside
  );
}

const PROMPT_AGAIN_MS = 7 * 24 * 60 * 60 * 1000;

export interface PlayPromptRecord {
  versionCode: number;
  at: number;
}

/** One Play dialog per version, then again after a week. */
export function shouldPromptPlayUpdate(
  info: { available: boolean; versionCode: number },
  last: PlayPromptRecord | null,
  now: number
): boolean {
  if (!info.available) return false;
  return last?.versionCode !== info.versionCode || now - last.at >= PROMPT_AGAIN_MS;
}
