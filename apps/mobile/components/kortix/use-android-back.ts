import { useEffect, useRef } from 'react';
import { BackHandler, Platform } from 'react-native';

/**
 * Android's Back button closes an open sheet before it reaches the screen
 * under it. Pass `active` while the sheet is open: the newest handler runs
 * first, so Back closes stacked sheets one at a time, from the top.
 */
export function useAndroidBack(active: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (Platform.OS !== 'android' || !active) return undefined;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      latest.current();
      return true;
    });
    return () => subscription.remove();
  }, [active]);
}
