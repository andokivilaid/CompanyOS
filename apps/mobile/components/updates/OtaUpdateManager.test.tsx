import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- react-test-renderer types lag React 19
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

type UpdatesState = {
  isUpdateAvailable: boolean;
  isUpdatePending: boolean;
  isDownloading: boolean;
  availableUpdate?: { updateId?: string; type?: string };
};

let updatesState: UpdatesState = {
  isUpdateAvailable: false,
  isUpdatePending: false,
  isDownloading: false,
  availableUpdate: undefined,
};
let updatesEnabled = true;

const fetchUpdateAsync = mock(async () => ({ isNew: true }));
const checkForUpdateAsync = mock(async () => ({ isAvailable: false }));
const logLog = mock((..._args: unknown[]) => {});
const logError = mock((..._args: unknown[]) => {});

let resumeCallback: (() => void) | null = null;
let resumeDelayMs: number | null = null;
const resumeUnsubscribe = mock(() => {
  resumeCallback = null;
});
const addResumeListener = mock((cb: () => void, delayMs: number) => {
  resumeCallback = cb;
  resumeDelayMs = delayMs;
  return resumeUnsubscribe;
});

mock.module('expo-updates', () => ({
  get isEnabled() {
    return updatesEnabled;
  },
  useUpdates: () => updatesState,
  fetchUpdateAsync,
  checkForUpdateAsync,
}));

mock.module('@/lib/utils/app-resume', () => ({
  addResumeListener,
}));

mock.module('@/lib/logger', () => ({
  log: { log: logLog, error: logError },
}));

const { OtaUpdateManager } = await import('./OtaUpdateManager');

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const originalDateNow = Date.now;
const originalDev = (globalThis as Record<string, unknown>).__DEV__;
let nowMs = 1_000_000;
let tree: ReactTestRenderer | undefined;

const flushAsync = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  nowMs = 1_000_000;
  Date.now = () => nowMs;
  (globalThis as Record<string, unknown>).__DEV__ = false;
  updatesEnabled = true;
  updatesState = {
    isUpdateAvailable: false,
    isUpdatePending: false,
    isDownloading: false,
    availableUpdate: undefined,
  };
  fetchUpdateAsync.mockReset();
  fetchUpdateAsync.mockResolvedValue({ isNew: true });
  checkForUpdateAsync.mockReset();
  checkForUpdateAsync.mockResolvedValue({ isAvailable: false });
  logLog.mockReset();
  logError.mockReset();
  addResumeListener.mockClear();
  resumeUnsubscribe.mockClear();
  resumeCallback = null;
  resumeDelayMs = null;
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
  Date.now = originalDateNow;
  (globalThis as Record<string, unknown>).__DEV__ = originalDev;
});

test('failed Updates.fetchUpdateAsync() does not infinite-loop when isDownloading toggles', async () => {
  let rejectFetch: ((err: Error) => void) | null = null;
  fetchUpdateAsync.mockImplementation(
    () =>
      new Promise((_, reject) => {
        rejectFetch = reject;
      }),
  );

  updatesState = {
    isUpdateAvailable: true,
    isUpdatePending: false,
    isDownloading: false,
    availableUpdate: { updateId: 'upd-1', type: 'normal' },
  };

  act(() => {
    tree = create(<OtaUpdateManager />);
  });
  expect(fetchUpdateAsync).toHaveBeenCalledTimes(1);

  // Native module reports download in progress, then fails and flips isDownloading back to false.
  updatesState = { ...updatesState, isDownloading: true };
  act(() => {
    tree!.update(<OtaUpdateManager />);
  });

  rejectFetch!(new Error('network timeout'));
  await flushAsync();

  updatesState = { ...updatesState, isDownloading: false };
  act(() => {
    tree!.update(<OtaUpdateManager />);
  });
  await flushAsync();

  // Repeated isDownloading toggles within the 15-minute backoff must NOT re-trigger fetchUpdateAsync.
  for (let i = 0; i < 3; i++) {
    nowMs += 60_000;
    updatesState = { ...updatesState, isDownloading: true };
    act(() => {
      tree!.update(<OtaUpdateManager />);
    });
    updatesState = { ...updatesState, isDownloading: false };
    act(() => {
      tree!.update(<OtaUpdateManager />);
    });
    await flushAsync();
  }

  expect(fetchUpdateAsync).toHaveBeenCalledTimes(1);
  expect(logError).toHaveBeenCalledTimes(1);

  // After the 15-minute backoff elapses, a retry is allowed once.
  fetchUpdateAsync.mockResolvedValue({ isNew: true });
  nowMs += 15 * 60 * 1000;
  updatesState = { ...updatesState, isDownloading: true };
  act(() => {
    tree!.update(<OtaUpdateManager />);
  });
  updatesState = { ...updatesState, isDownloading: false };
  act(() => {
    tree!.update(<OtaUpdateManager />);
  });
  await flushAsync();

  expect(fetchUpdateAsync).toHaveBeenCalledTimes(2);
});

test('failed resume checkForUpdateAsync() does not trigger a 6-hour lockout', async () => {
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  act(() => {
    tree = create(<OtaUpdateManager />);
  });

  expect(addResumeListener).toHaveBeenCalledTimes(1);
  expect(resumeDelayMs).toBe(800);
  expect(resumeCallback).not.toBeNull();

  // First foreground check after 6 hours fails (e.g. offline).
  nowMs += SIX_HOURS_MS;
  checkForUpdateAsync.mockRejectedValueOnce(new Error('offline'));
  resumeCallback!();
  await flushAsync();

  expect(checkForUpdateAsync).toHaveBeenCalledTimes(1);
  expect(logError).toHaveBeenCalledTimes(1);

  // Returning to foreground 1 minute later retries immediately (no 6-hour lockout).
  nowMs += 60_000;
  checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: false });
  resumeCallback!();
  await flushAsync();

  expect(checkForUpdateAsync).toHaveBeenCalledTimes(2);

  // Once a check succeeds, the 6-hour cooldown IS enforced.
  nowMs += 60_000;
  resumeCallback!();
  await flushAsync();

  expect(checkForUpdateAsync).toHaveBeenCalledTimes(2);
});

test('failed fetchUpdateAsync() during foreground resume check does not lock out for 6 hours', async () => {
  const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

  act(() => {
    tree = create(<OtaUpdateManager />);
  });

  nowMs += SIX_HOURS_MS;
  checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  fetchUpdateAsync.mockRejectedValueOnce(new Error('download interrupted'));
  resumeCallback!();
  await flushAsync();

  expect(checkForUpdateAsync).toHaveBeenCalledTimes(1);
  expect(fetchUpdateAsync).toHaveBeenCalledTimes(1);

  // Retry 1 minute later still runs because the download step failed.
  nowMs += 60_000;
  checkForUpdateAsync.mockResolvedValueOnce({ isAvailable: true });
  fetchUpdateAsync.mockResolvedValueOnce({ isNew: true });
  resumeCallback!();
  await flushAsync();

  expect(checkForUpdateAsync).toHaveBeenCalledTimes(2);
  expect(fetchUpdateAsync).toHaveBeenCalledTimes(2);
});
