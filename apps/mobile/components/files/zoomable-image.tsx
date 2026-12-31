/**
 * One picture that fills its page: pinch or double-tap to zoom, drag to look
 * around while zoomed. At rest a drag is left to the pager, so it swipes to
 * the next one. The same gestures on iOS and Android.
 */
import * as React from 'react';
import { StyleSheet, View } from 'react-native';
import { Image } from 'expo-image';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { Easing, runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import type { SharedImageSource } from '@/lib/files/shared-image';
import { useReduceMotion } from '@/lib/ui/reduce-motion';
import { MOTION } from '@/lib/utils/theme';

const MAX_SCALE = 5;
const DOUBLE_TAP_SCALE = 2.5;
const EASE = Easing.bezier(...MOTION.easing.out);

/** How far the picture may move at `scale`: until its own edge meets the page's. */
export function panLimit(shown: number, page: number, scale: number): number {
  'worklet';
  return Math.max(0, (shown * scale - page) / 2);
}

interface ZoomableImageProps {
  source: SharedImageSource;
  label: string;
  width: number;
  height: number;
  /** False on a page that is not the open one: its zoom resets. */
  active: boolean;
  onZoomChange: (zoomed: boolean) => void;
  onLoad?: () => void;
  onError: () => void;
}

export function ZoomableImage({ source, label, width, height, active, onZoomChange, onLoad, onError }: ZoomableImageProps) {
  const still = useReduceMotion();
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(0);
  const start = useSharedValue({ scale: 1, x: 0, y: 0, focalX: 0, focalY: 0 });
  /** Width over height of the picture; the page's own until it loads. */
  const ratio = useSharedValue(width / Math.max(1, height));
  const [zoomed, setZoomed] = React.useState(false);

  const report = React.useCallback(
    (next: boolean) => {
      setZoomed(next);
      onZoomChange(next);
    },
    [onZoomChange],
  );

  const place = (nextScale: number, nextX: number, nextY: number, animate: boolean) => {
    'worklet';
    const shownWidth = Math.min(width, height * ratio.value);
    const maxX = panLimit(shownWidth, width, nextScale);
    const maxY = panLimit(shownWidth / ratio.value, height, nextScale);
    const toX = Math.min(maxX, Math.max(-maxX, nextX));
    const toY = Math.min(maxY, Math.max(-maxY, nextY));
    const timing = { duration: still ? 0 : MOTION.duration.moderate, easing: EASE };
    scale.value = animate ? withTiming(nextScale, timing) : nextScale;
    x.value = animate ? withTiming(toX, timing) : toX;
    y.value = animate ? withTiming(toY, timing) : toY;
  };

  React.useEffect(() => {
    if (active) return;
    scale.value = 1;
    x.value = 0;
    y.value = 0;
    setZoomed(false);
  }, [active, scale, x, y]);

  const pinch = Gesture.Pinch()
    .onStart((event) => {
      start.value = { scale: scale.value, x: x.value, y: y.value, focalX: event.focalX - width / 2, focalY: event.focalY - height / 2 };
      runOnJS(report)(true);
    })
    .onUpdate((event) => {
      const from = start.value;
      const next = Math.min(MAX_SCALE, Math.max(0.8, from.scale * event.scale));
      // The point under the fingers stays under them.
      const grow = next / from.scale;
      scale.value = next;
      x.value = from.focalX - (from.focalX - from.x) * grow;
      y.value = from.focalY - (from.focalY - from.y) * grow;
    })
    .onEnd(() => {
      const next = scale.value < 1.05 ? 1 : scale.value;
      place(next, next === 1 ? 0 : x.value, next === 1 ? 0 : y.value, true);
      runOnJS(report)(next > 1);
    });

  const pan = Gesture.Pan()
    .enabled(zoomed)
    .maxPointers(1)
    .onStart(() => {
      start.value = { ...start.value, x: x.value, y: y.value };
    })
    .onUpdate((event) => {
      place(scale.value, start.value.x + event.translationX, start.value.y + event.translationY, false);
    });

  const doubleTap = Gesture.Tap()
    .numberOfTaps(2)
    .onEnd((event, success) => {
      if (!success) return;
      if (scale.value > 1) {
        place(1, 0, 0, true);
        runOnJS(report)(false);
        return;
      }
      const grow = 1 - DOUBLE_TAP_SCALE;
      place(DOUBLE_TAP_SCALE, (event.x - width / 2) * grow, (event.y - height / 2) * grow, true);
      runOnJS(report)(true);
    });

  const style = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));

  return (
    <GestureDetector gesture={Gesture.Simultaneous(pinch, pan, doubleTap)}>
      <View style={{ width, height, overflow: 'hidden' }} collapsable={false}>
        <Animated.View style={[StyleSheet.absoluteFill, style]}>
          <Image
            source={source}
            accessible
            accessibilityRole="image"
            accessibilityLabel={label}
            accessibilityHint="Double-tap to zoom"
            contentFit="contain"
            cachePolicy="memory"
            // Zoomed, the picture shows its own pixels, not the page's.
            allowDownscaling={!zoomed}
            onLoad={(event) => {
              const size = event.source;
              if (size.width > 0 && size.height > 0) ratio.value = size.width / size.height;
              onLoad?.();
            }}
            onError={onError}
            style={StyleSheet.absoluteFill}
          />
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
