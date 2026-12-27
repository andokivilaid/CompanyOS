import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globalThis)) {
    Object.assign(globalThis, { [key]: Reflect.get(win, key) });
  }
}

/**
 * KRTX-5442: with no model to run a prompt, Enter and Send open the provider
 * setup. The connection gate is the collaborator stubbed here: whether the
 * project offers a model and whether its provider dialog is reachable. The
 * composer under test is the real one, editor and Send button included.
 */
const gate = {
  canConnectProvider: true,
  hasModel: false,
  openConnectProvider: mock((_tab?: string) => {}),
};
mock.module('../models/use-model-connection-gate', () => ({
  useModelConnectionGate: () => ({
    canConnectProvider: gate.canConnectProvider,
    canWriteProviders: true,
    openConnectProvider: gate.openConnectProvider,
    openUpgrade: () => {},
    modal: null,
    hasSelectableModels: gate.hasModel,
    isSelectableModel: () => gate.hasModel,
    showUpgradeOption: false,
  }),
  projectProviderModalTab: (tab: string) => (tab === 'models' ? 'models' : 'providers'),
  resolveGateProjectId: (id: string | null | undefined) => id ?? null,
}));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { Composer } = await import('./composer');

const DRAFT = 'Summarize the open tasks';
const MODEL = { providerID: 'synthetic', modelID: 'synthetic-model' };

let root: Root | null = null;
let host: HTMLDivElement | null = null;
const onSend = mock((_text: string) => {});

async function mount(onRetryModels?: () => void) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  host = container;
  root = created;
  act(() => {
    created.render(
      <IntlTestProvider locale="en" onError={() => {}}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TooltipProvider>
            <Composer
              onSend={onSend}
              models={[]}
              selectedModel={gate.hasModel ? MODEL : null}
              modelRequired
              onRetryModels={onRetryModels}
              prefill={{ text: DRAFT, id: 1, mode: 'replace' }}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  });
  // TipTap mounts its editor in an effect (`immediatelyRender: false`), then the prefill lands.
  for (let tick = 0; tick < 20 && draft() !== DRAFT; tick++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const editor = () => document.querySelector<HTMLElement>('[role="textbox"]');
const draft = () => editor()?.textContent ?? null;
const sendButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');

async function pressEnter() {
  await act(async () => {
    editor()?.dispatchEvent(
      new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function clickSend() {
  await act(async () => {
    sendButton()?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  gate.canConnectProvider = true;
  gate.hasModel = false;
  gate.openConnectProvider.mockClear();
  onSend.mockClear();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
});

describe('composer send and the provider setup', () => {
  test('Enter opens the provider setup once, keeps the draft and sends nothing', async () => {
    await mount();
    expect(draft()).toBe(DRAFT);
    await pressEnter();
    expect(gate.openConnectProvider).toHaveBeenCalledTimes(1);
    expect(gate.openConnectProvider).toHaveBeenCalledWith('providers');
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe(DRAFT);
  });

  test('Send is enabled and a click opens the provider setup once, keeping the draft', async () => {
    await mount();
    expect(sendButton()?.disabled).toBe(false);
    await clickSend();
    expect(gate.openConnectProvider).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe(DRAFT);
  });

  test('a second attempt after the setup is dismissed opens it again, one call per attempt', async () => {
    await mount();
    await clickSend();
    await pressEnter();
    expect(gate.openConnectProvider).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe(DRAFT);
  });

  test('without a reachable provider dialog Send stays off and Enter sends nothing', async () => {
    gate.canConnectProvider = false;
    await mount();
    expect(sendButton()?.disabled).toBe(true);
    await pressEnter();
    expect(gate.openConnectProvider).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(draft()).toBe(DRAFT);
  });

  // KRTX-5451: a catalog that failed to load says nothing about the models
  // the workspace has. Like a catalog still loading, it never sends the person
  // to add a provider key, and Enter sends with the workspace default model.
  test('a failed catalog sends like a pending one and never asks for a provider key', async () => {
    await mount(() => {});
    expect(document.querySelector('[data-testid="no-model-reason"]')).toBeNull();
    await pressEnter();
    expect(gate.openConnectProvider).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(DRAFT);
  });

  test('with a usable model Enter submits the draft and never opens the setup', async () => {
    gate.hasModel = true;
    await mount();
    await pressEnter();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(DRAFT);
    expect(gate.openConnectProvider).not.toHaveBeenCalled();
  });

  test('with a usable model Send submits the draft and never opens the setup', async () => {
    gate.hasModel = true;
    await mount();
    await clickSend();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe(DRAFT);
    expect(gate.openConnectProvider).not.toHaveBeenCalled();
  });
});
