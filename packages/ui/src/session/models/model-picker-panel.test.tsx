import { afterEach, expect, jest, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';
import { Command } from '../../primitives/command';
import Hint from '../../primitives/hint';
import { IntlTestProvider } from '../../test-utils/intl';
import type { FlatModel } from '@kortix/sdk/react';
import { ModelPickerPanel, type ModelPickerPanelProps } from './model-picker-panel';

const win = new Window();
Object.defineProperties(globalThis, {
  window: { value: win, configurable: true },
  document: { value: win.document, configurable: true },
  navigator: { value: win.navigator, configurable: true },
  IS_REACT_ACT_ENVIRONMENT: { value: true, configurable: true },
});

afterEach(() => jest.useRealTimers());

test('rail labels open on first hover without changing other hint delays', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <IntlTestProvider>
          <Command>
            <ModelPickerPanel
              browseModels={[]}
              pickableModels={[]}
              searchModels={[]}
              search=""
              onSearchChange={() => {}}
              selected={null}
              onPick={() => {}}
              isFavorite={() => false}
              setFavorite={() => {}}
              loading={false}
              emptyState={null}
              searchEmpty={null}
              onConnectChatGpt={() => {}}
              connectLabel="Connect"
            />
          </Command>
          <Hint label="Unrelated hint"><button>Other control</button></Hint>
        </IntlTestProvider>,
      );
    });
    jest.useFakeTimers();
    const hover = async (button: Element) => {
      await act(async () => {
        button.dispatchEvent(new window.MouseEvent('mouseenter', { bubbles: false }));
        button.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true }));
        jest.advanceTimersByTime(1);
      });
    };
    const chatGpt = host.querySelector('[role="tab"][aria-label="ChatGPT"]');
    expect(chatGpt).not.toBeNull();
    if (!chatGpt) throw new Error('ChatGPT tab missing');
    await hover(chatGpt);
    expect(chatGpt.getAttribute('data-state')).toBe('delayed-open');
    await act(async () => {
      chatGpt.dispatchEvent(new window.MouseEvent('mouseleave', { bubbles: false }));
      jest.advanceTimersByTime(1000);
    });
    const other = Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Other control');
    expect(other).toBeDefined();
    if (!other) throw new Error('Other control missing');
    await hover(other);
    expect(other.getAttribute('data-state')).toBe('closed');
    await act(async () => { jest.advanceTimersByTime(300); });
    expect(other.getAttribute('data-state')).toBe('delayed-open');
  } finally {
    jest.useRealTimers();
    await act(async () => root.unmount());
    host.remove();
  }
});

const managed: FlatModel = { providerID: 'kortix', providerName: 'Kortix', modelID: 'glm-5.3-flash', modelName: 'GLM 5.3 Flash', provider: 'kortix' };
const claudePlan: FlatModel = { providerID: 'claude-agent', providerName: 'Claude subscription', modelID: 'claude-opus-5-5', modelName: 'Opus 5.5', provider: 'claude-agent' };

async function renderPanel(props: Partial<ModelPickerPanelProps>) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlTestProvider>
        <Command>
          <ModelPickerPanel
            browseModels={[managed]}
            pickableModels={[managed]}
            searchModels={[]}
            search=""
            onSearchChange={() => {}}
            selected={null}
            onPick={() => {}}
            isFavorite={() => false}
            setFavorite={() => {}}
            loading={false}
            emptyState={null}
            searchEmpty={<p>No match</p>}
            connectLabel="Connect"
            {...props}
          />
        </Command>
      </IntlTestProvider>,
    );
  });
  const click = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
  };
  const tab = (label: string) => host.querySelector(`[role="tab"][aria-label="${label}"]`);
  const button = (text: string) => Array.from(host.querySelectorAll('button')).find((b) => b.textContent === text);
  const cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { host, click, tab, button, cleanup };
}

test('a disconnected Claude plan gets its own tab with Connect Claude, like ChatGPT', async () => {
  const onConnectClaude = jest.fn();
  const onConnectChatGpt = jest.fn();
  const view = await renderPanel({ onConnectClaude, onConnectChatGpt });
  try {
    const claudeTab = view.tab('Claude');
    expect(claudeTab).not.toBeNull();
    await view.click(claudeTab!);
    const connect = view.button('Connect Claude');
    expect(connect).toBeDefined();
    await view.click(connect!);
    expect(onConnectClaude).toHaveBeenCalledTimes(1);
    expect(onConnectChatGpt).not.toHaveBeenCalled();

    await view.click(view.tab('ChatGPT')!);
    expect(view.button('Connect Claude')).toBeUndefined();
    await view.click(view.button('Connect ChatGPT')!);
    expect(onConnectChatGpt).toHaveBeenCalledTimes(1);
  } finally {
    await view.cleanup();
  }
});

test('no Claude tab when the plan cannot be connected here', async () => {
  const view = await renderPanel({});
  try {
    expect(view.tab('Claude')).toBeNull();
  } finally {
    await view.cleanup();
  }
});

test('a connected Claude plan lists its models in the Claude tab, with no Connect button', async () => {
  const onPick = jest.fn();
  const view = await renderPanel({ browseModels: [managed, claudePlan], pickableModels: [managed, claudePlan], onPick });
  try {
    await view.click(view.tab('Claude')!);
    expect(view.button('Connect Claude')).toBeUndefined();
    const row = Array.from(view.host.querySelectorAll('[cmdk-item]')).find((el) => el.textContent?.includes('Opus'));
    expect(row).toBeDefined();
    await view.click(row!);
    expect(onPick).toHaveBeenCalledWith(claudePlan);
  } finally {
    await view.cleanup();
  }
});

test('a search miss shows the search empty state, never the Claude sign-in', async () => {
  const view = await renderPanel({ search: 'nothing-matches', onConnectClaude: () => {} });
  try {
    expect(view.host.textContent).toContain('No match');
    expect(view.button('Connect Claude')).toBeUndefined();
  } finally {
    await view.cleanup();
  }
});

test('Claude as the only provider: an empty catalog still offers Connect Claude on its tab', async () => {
  const onConnectClaude = jest.fn();
  const view = await renderPanel({ browseModels: [], pickableModels: [], emptyState: <p>No models</p>, onConnectClaude, onConnectChatGpt: () => {} });
  try {
    await view.click(view.tab('Claude')!);
    await view.click(view.button('Connect Claude')!);
    expect(onConnectClaude).toHaveBeenCalledTimes(1);
    // ChatGPT's tab keeps the empty state it showed before.
    await view.click(view.tab('ChatGPT')!);
    expect(view.host.textContent).toContain('No models');
  } finally {
    await view.cleanup();
  }
});
