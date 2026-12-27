/**
 * Mounts the app's side of the live session stream (`lib/session/runtime-stream.ts`):
 * cues, whether the computer answers, and the lifecycle signals the SDK
 * cannot observe on React Native. Mounted once, by `SandboxProvider`.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { notifyHostSignal } from '@kortix/sdk';
import { subscribeRuntimeStream } from '@kortix/sdk/react';
import { haptics } from '@/lib/haptics';
import { subscribeOnlineStatus } from '@/lib/network/use-online-status';
import { playSound } from '@/lib/sounds';
import { createStreamSignalBridge, useRuntimeAnsweringStore } from '@/lib/session/runtime-stream';
import { resumeSignals } from '@/lib/session/resume-signal';

export function useRuntimeStream(): void {
  useEffect(() => {
    const stopStream = subscribeRuntimeStream(
      createStreamSignalBridge({
        setRuntimeAnswering: (answering) => useRuntimeAnsweringStore.setState(answering),
        // `playSound` and `haptics` read the Sounds settings.
        playCue: (cue) => {
          void playSound(cue.sound);
          if (cue.haptic === 'success') haptics.success();
        },
        isForeground: () => AppState.currentState !== 'background' && AppState.currentState !== 'inactive',
      }),
    );
    // React Native has no `visibilitychange` or `online` event: report both.
    // The SDK reconnects on `visible` only after a minute of silence, so a
    // longer stay in the background also asks for a fresh connection
    // (`resumeSignals`).
    let backgroundedAtMs: number | null = null;
    const appState = AppState.addEventListener('change', (next) => {
      if (next === 'background') {
        backgroundedAtMs = Date.now();
        return;
      }
      if (next !== 'active') return;
      for (const signal of resumeSignals(backgroundedAtMs, Date.now())) notifyHostSignal(signal);
      backgroundedAtMs = null;
    });
    // The status source notifies only on a change, so `true` is always an
    // offline → online transition.
    const stopOnline = subscribeOnlineStatus((isOnline) => {
      if (isOnline) notifyHostSignal('online');
    });
    return () => {
      stopStream();
      appState.remove();
      stopOnline();
    };
  }, []);
}
