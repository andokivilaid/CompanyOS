import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useBootStore } from '@/stores/boot-store';
import { storage } from '@/stores/in-memory-async-storage';

let appStateListeners: Array<(state: string) => void> = [];
let checkImpl: () => Promise<{ available: boolean; downloaded: boolean; versionCode: number }> = async () => ({
  available: true,
  downloaded: false,
  versionCode: 99,
});
let promptImpl: () => Promise<boolean> = async () => true;
const toastInfos: string[] = [];

(globalThis as Record<string, unknown>).__DEV__ = false;

mock.module('react-native', () => ({
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      appStateListeners.push(listener);
      return {
        remove: () => {
          appStateListeners = appStateListeners.filter((l) => l !== listener);
        },
      };
    },
  },
}));
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
mock.module('@/components/kortix/toast-provider', () => ({
  useToast: () => ({
    info: (msg: string) => toastInfos.push(msg),
  }),
}));
mock.module('@/lib/logger', () => ({
  log: { error: () => {}, warn: () => {}, log: () => {} },
}));
mock.module('@/modules/kortix-play-update', () => ({
  PlayUpdate: {
    check: () => checkImpl(),
    prompt: () => promptImpl(),
    install: async () => {},
    addListener: () => ({ remove: () => {} }),
  },
}));

let PlayUpdatePrompt: typeof import('./PlayUpdatePrompt').PlayUpdatePrompt;
let tree: ReactTestRenderer | undefined;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ PlayUpdatePrompt } = await import('./PlayUpdatePrompt'));
});

beforeEach(() => {
  storage.clear();
  appStateListeners = [];
  toastInfos.length = 0;
  useBootStore.setState({ splashHidden: true, otaInstalling: false });
  checkImpl = async () => ({ available: true, downloaded: false, versionCode: 99 });
  promptImpl = async () => true;
});

afterEach(() => {
  act(() => tree?.unmount());
  tree = undefined;
});

async function renderPrompt() {
  await act(async () => {
    tree = create(<PlayUpdatePrompt />);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('PlayUpdatePrompt', () => {
  test('does not persist cooldown when play.prompt() rejects', async () => {
    promptImpl = async () => {
      throw new Error('Play IPC unavailable');
    };
    await renderPrompt();
    expect(storage.has('play-update-prompt')).toBe(false);
  });

  test('persists cooldown after play.prompt() resolves', async () => {
    promptImpl = async () => false;
    await renderPrompt();
    expect(storage.has('play-update-prompt')).toBe(true);
  });

  test('waits while launch OTA is installing', async () => {
    useBootStore.setState({ splashHidden: true, otaInstalling: true });
    await renderPrompt();
    expect(storage.has('play-update-prompt')).toBe(false);
  });

  test('checks info.downloaded on AppState active resume and shows restart toast once', async () => {
    checkImpl = async () => ({ available: false, downloaded: false, versionCode: 99 });
    await renderPrompt();
    expect(toastInfos).toEqual([]);

    checkImpl = async () => ({ available: false, downloaded: true, versionCode: 99 });
    await act(async () => {
      for (const listener of [...appStateListeners]) listener('active');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toastInfos).toEqual(['appUpdate.ready']);

    await act(async () => {
      for (const listener of [...appStateListeners]) listener('active');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toastInfos).toEqual(['appUpdate.ready']);
  });
});
