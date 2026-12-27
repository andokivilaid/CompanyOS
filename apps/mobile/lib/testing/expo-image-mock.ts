/**
 * `bun test` preload: `expo-image` is a native view, and its module loads
 * native code that bun cannot run. Every test draws it as a plain `image` host
 * element with the props it was given, the element a test of React Native's
 * `Image` already looks for.
 */
import { mock } from 'bun:test';
import React from 'react';

type Props = React.PropsWithChildren<Record<string, unknown>>;
const Image = Object.assign(({ children, ...props }: Props) => React.createElement('image', props, children), {
  prefetch: async () => true,
  // A decoded picture: a test reads back what it was loaded from.
  loadAsync: async (source: unknown) => ({ source }),
  clearMemoryCache: async () => true,
  clearDiskCache: async () => true,
});

mock.module('expo-image', () => ({ Image, ImageBackground: Image }));
