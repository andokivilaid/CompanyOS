import { afterEach, describe, expect, mock, test } from 'bun:test';
import type { App, Artifact, Bot, BotTask, ChangeRequest, NeedsYouItem } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

// Synthetic values only: every id, name and path below is invented.

const PROJECT = 'project-1';
const BOT: Bot = {
  bot_id: 'ledger',
  project_id: PROJECT,
  name: 'Ledger',
  description: '',
  instructions: '',
  agent_name: 'ledger',
  owner_user_id: 'user-1',
  visibility: 'private',
  status: 'idle',
  memory_paths: { bot: '/Agents/ledger', mine: '/Agents/ledger/me' },
  memory_layer_keys: { bot: 'agent:ledger', mine: 'agent:ledger:me' },
  blocked_connectors: [],
  open_inbox_count: 0,
  access: { use: true, configure: true, share: true },
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  archived_at: null,
};

/** The workspace flags this render answers: Agents (`kortix_v2_ux`) on unless a test turns it off, Drive and the live browser per test. The Agent read, per test. */
let v2 = true;
let drives = false;
let liveBrowser = false;
let browserState: string | null = null;
let tasks: BotTask[] = [];
let bot: Bot = BOT;
let artifacts: Artifact[] = [];
/** What waits on the person in the workspace, and the change requests that touch this Agent's own file. */
let waiting: NeedsYouItem[] = [];
let updates: string[] = [];
const real = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...real,
  useFeatureFlag: (_projectId: string | null | undefined, key: string) => ({ enabled: (key === 'kortix_v2_ux' && v2) || (key === 'drives' && drives) || (key === 'platinum_browser' && liveBrowser), isLoading: false }),
  useDriveAvailability: () => ({ enabled: drives, isLoading: false }),
  useBot: () => ({ data: bot, isLoading: false, isError: false, error: null, isPlaceholderData: false, refetch: () => {} }),
  useNeedsYou: (_projectId: string, options?: { bot?: string }) => ({ data: { items: waiting.filter((item) => !options?.bot || item.bot_id === options.bot) }, refetch: () => {} }),
  useConfigSuggestions: (_projectId: string, { path }: { path: string }) => ({ data: { suggestions: path === '/Config/agents/ledger.yaml' ? updates.map((cr_id) => ({ change_request: { cr_id } })) : [] }, refetch: () => {} }),
  useSetBotTabs: () => ({ mutate: () => {} }),
  useArtifacts: () => ({ data: artifacts, isError: false, refetch: () => {} }),
  useArtifact: () => ({ data: undefined, isError: false }),
  useProjectApps: () => ({ data: [] as App[], isLoading: false }),
  useBotTasks: (_projectId: string, { view }: { view: string }) => ({
    data: { tasks: tasks.filter((task) => (view === 'done' ? task.status === 'done' : view === 'suggested' ? task.state === 'suggested' : task.state === 'started')) },
    isError: false,
    refetch: () => {},
  }),
  useBotMessages: () => ({ messages: [] }),
  useSessionBrowser: () => ({ data: browserState ? { browser: { state: browserState } } : undefined, isFetched: true, isError: false }),
  // The chat is still opening: the page draws its frame (header, panel) around the chat's skeleton.
  useBotChat: () => ({ data: undefined, isError: false, isFetching: true, error: null, isFetchedAfterMount: false, refetch: () => {} }),
}));

/** The chat's computer (its session panel), per test: null until the chat mounts a session. */
let computer: Record<string, () => void> | null = null;
const realPanel = await import('../../session/panel/session-panel-provider');
mock.module('../../session/panel/session-panel-provider', () => ({
  ...realPanel,
  useOptionalSessionPanel: () => computer,
}));
const noop = () => {};
const COMPUTER = { openBrowser: noop, openFiles: noop, openTerminal: noop };

const { BotView } = await import('./bot-view');
const { browserSession, useBotBrowser } = await import('./use-bot-browser');
const { BotBrowserPanel } = await import('./bot-browser-panel');
const { BotPanel } = await import('./bot-panel');
const { useBotPanelTabs } = await import('./bot-panel-tabs');
const { TooltipProvider } = await import('../../primitives/tooltip');

function render(node: ReactNode, search = ''): string {
  return renderToStaticMarkup(tree(node, search));
}

function tree(node: ReactNode, search = '') {
  return (
    <IntlTestProvider>
      <TestUiHost params={{ id: PROJECT }} pathname={`/workspaces/${PROJECT}/agent/ledger`} searchParams={search}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TooltipProvider>{node}</TooltipProvider>
        </QueryClientProvider>
      </TestUiHost>
    </IntlTestProvider>
  );
}

const TABS: NonNullable<Bot['tabs']> = [
  { id: 'tab-1', title: 'Orders board', kind: 'app', ref: 'app-1' },
  { id: 'tab-2', title: 'Stock board', kind: 'app', ref: 'app-2' },
];

/** The accessible names of the page's buttons, in order. */
function buttonLabels(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*>/g)].map((tag) => tag[0].match(/aria-label="([^"]*)"/)?.[1] ?? '');
}

describe('the Agent page header', () => {
  test('Tasks sits before Settings; the panel starts closed, also with an old ?pane=tasks link', () => {
    for (const search of ['', 'pane=tasks&task=task-1', 'pane=tasks&view=scheduled']) {
      const html = render(<BotView projectId={PROJECT} botId="ledger" />, search);
      const labels = buttonLabels(html);
      expect(labels.indexOf('Tasks')).toBeGreaterThan(-1);
      // The browser is a tab of the panel, not a button here.
      expect(labels).not.toContain('Agent browser');
      expect(labels.indexOf('Tasks')).toBeLessThan(labels.lastIndexOf('Settings'));
      expect(html).not.toContain('data-bot-panel');
    }
  });

  test('its open change requests show before Tasks with their count; without one there is no icon', () => {
    const item = (id: string, bot_id: string | null, kind: NeedsYouItem['kind'] = 'change_request'): NeedsYouItem => ({ id, kind, bot_id, title: id, detail: null, agent_name: bot_id, session_id: null, created_at: '2026-12-01T00:00:00.000Z', resolved_at: null, href: '/review' });
    const labels = () => buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />));
    const shown = () => labels().filter((label) => label.includes('change request'));
    try {
      // Another Agent's change, and a question of this one: no icon.
      waiting = [item('cr:other', 'stock'), item('ask:question:1', 'ledger', 'question')];
      expect(shown()).toEqual([]);
      waiting = [...waiting, item('cr:own', 'ledger')];
      expect(shown()).toEqual(['1 change request']);
      // One that another Agent opened to change this Agent counts too, and one that is both counts once.
      waiting = [...waiting, item('cr:update', 'stock')];
      updates = ['update', 'own'];
      expect(shown()).toEqual(['2 change requests']);
      expect(labels().indexOf('2 change requests')).toBe(labels().indexOf('Tasks') - 1);
      expect(render(<BotView projectId={PROJECT} botId="ledger" />)).toMatch(/data-slot="change-request-count"[^>]*>2</);
      v2 = false;
      expect(shown()).toEqual([]);
    } finally {
      v2 = true;
      waiting = [];
      updates = [];
    }
  });

  test('without the flag there is no Tasks button, no tab and no browser button', () => {
    v2 = false;
    liveBrowser = true;
    bot = { ...BOT, tabs: TABS };
    try {
      const html = render(<BotView projectId={PROJECT} botId="ledger" />);
      expect(buttonLabels(html)).toContain('Settings');
      expect(buttonLabels(html)).not.toContain('Tasks');
      expect(buttonLabels(html)).not.toContain('Agent browser');
      expect(html).not.toContain('Orders board');
    } finally {
      v2 = true;
      liveBrowser = false;
      bot = BOT;
    }
  });

  test('every Agent has the panel button; without the flag, only one with a folder or a computer', () => {
    drives = true;
    try {
      expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).toContain('Details');
      v2 = false;
      expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).not.toContain('Details');
    } finally {
      v2 = true;
      drives = false;
    }
  });

  test('without a folder, the chat that mounts a computer keeps the details panel button', () => {
    // Drive off, and on with a Bot that keeps no folder (My Kortix keeps none).
    for (const drive of [false, true]) {
      drives = drive;
      computer = COMPUTER;
      try {
        expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).toContain('Details');
      } finally {
        drives = false;
        computer = null;
      }
    }
  });

  test('without a folder the panel lists the chat\'s Browser, Files and Terminal', () => {
    computer = COMPUTER;
    try {
      const html = render(<BotPanel projectId={PROJECT} bot={{ ...BOT, drive_path: '/Agents/ledger' }} folder={false} onClose={() => {}} />);
      expect(html).toMatch(/<h2[^>]*>Details<\/h2>/);
      expect([...html.matchAll(/<button\b[^>]*>(?:<svg[\s\S]*?<\/svg>)?([^<]*)<\/button>/g)].map((m) => m[1])).toEqual(
        expect.arrayContaining(['Browser', 'Files', 'Terminal']),
      );
      expect(html).not.toMatch(/<h2[^>]*>Folder<\/h2>/);
    } finally {
      computer = null;
    }
  });

  test('with its own Drive folder the details panel button opens the folder', () => {
    drives = true;
    bot = { ...BOT, drive_path: '/Agents/ledger' };
    try {
      expect(buttonLabels(render(<BotView projectId={PROJECT} botId="ledger" />))).toContain('Details');
    } finally {
      drives = false;
      bot = BOT;
    }
  });

  test('the panel is the Folder: no task list, add field or Suggest tasks', () => {
    const html = render(<BotPanel projectId={PROJECT} bot={{ ...BOT, drive_path: '/Agents/ledger' }} folder onClose={() => {}} />);
    expect(html).toMatch(/<h2[^>]*>Folder<\/h2>/);
    expect(html).not.toMatch(/>Tasks</);
    expect(html).not.toContain('Add a task');
    expect(html).not.toContain('Suggest tasks');
    expect(html).not.toContain('Scheduled');
  });
});

const TASK: BotTask = {
  kind: 'task',
  task_id: 'task-1',
  bot_id: 'ledger',
  title: 'Check invoices',
  brief: '',
  state: 'started',
  origin: 'person',
  status: 'working',
  session_id: 'session-1',
  run_id: 'run-1',
  current_step: null,
  steps: [],
  summary: null,
  next_at: null,
  created_at: '2026-12-11T10:00:00.000Z',
  updated_at: '2026-12-11T10:00:00.000Z',
  started_at: '2026-12-11T10:00:00.000Z',
  done_at: null,
  archived_at: null,
};

const ARTIFACT = {
  artifact_id: 'artifact-1',
  project_id: PROJECT,
  title: 'Quarter report',
  type: 'doc',
  agent: 'ledger',
  created_by_session_id: null,
  created_at: '2026-12-11T10:00:00.000Z',
  updated_at: '2026-12-11T10:00:00.000Z',
} as unknown as Artifact;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  useBotPanelTabs.setState({ agents: {}, closed: {}, open: {}, sizes: {} });
  bot = BOT;
  tasks = [];
  artifacts = [];
});

/** The page in a DOM, so a click opens the panel. */
async function mount() {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const page = new Window({ url: 'https://app.example.test' });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const put = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  put('window', page);
  for (const key of ['document', 'navigator', 'localStorage', 'Node', 'Element', 'HTMLElement', 'HTMLInputElement', 'HTMLIFrameElement', 'SVGElement', 'ShadowRoot', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'CSS'])
    put(key, (page as unknown as Record<string, unknown>)[key]);
  const { createRoot } = await import('react-dom/client');
  const host = page.document.createElement('div');
  page.document.body.append(host);
  const root = createRoot(host as unknown as Element);
  cleanup = async () => {
    await act(async () => root.unmount());
    await page.happyDOM.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  await act(async () => root.render(tree(<BotView projectId={PROJECT} botId="ledger" />)));
  // The panels load on first use: have them in before a click.
  await Promise.all([import('./chat-side-panel'), import('./bot-tab-panel')]);
  await settle();
  const el = host as unknown as HTMLElement;
  const button = (name: string) => {
    const found = [...el.querySelectorAll('button')].find((node) => (node.getAttribute('aria-label') ?? node.textContent) === name);
    if (!found) throw new Error(`no button "${name}"`);
    return found;
  };
  return {
    el,
    button,
    chat: () => el.querySelector('#bot-chat, [data-panel-id="bot-chat"]') as HTMLElement,
    panel: () => el.querySelector('[data-panel-id="bot-beside"], [data-panel-id="bot-details"]') as HTMLElement | null,
    click: async (name: string) => {
      await act(async () => button(name).click());
      await settle();
    },
    press: async (key: string, init: { metaKey?: boolean } = {}) => {
      await act(async () => {
        page.document.body.dispatchEvent(new page.KeyboardEvent('keydown', { key, ...init, bubbles: true, cancelable: true }));
      });
      await settle();
    },
  };
}

describe('the right panel of tabs beside the chat', () => {
  /** The panel's own tab strip, by name. */
  const strip = (page: Awaited<ReturnType<typeof mount>>) =>
    [...page.panel()!.querySelectorAll('[role="tablist"]')[0]!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
  const field = (page: Awaited<ReturnType<typeof mount>>) => page.panel()!.querySelector('input') as HTMLInputElement;
  const type = async (page: Awaited<ReturnType<typeof mount>>, value: string) => {
    await act(async () => {
      const input = field(page);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  };

  test('the header shows no tab and no "+" until something is pinned', async () => {
    const page = await mount();
    expect(page.el.querySelector('nav[aria-label="Pinned"]')).toBeNull();
    expect([...page.el.querySelectorAll('button')].some((node) => node.getAttribute('aria-label') === 'Add')).toBe(false);
  });

  test('a pin opens its tab beside a chat that stays on screen; pressed again it closes the panel', async () => {
    bot = { ...BOT, tabs: TABS };
    const page = await mount();
    expect(page.panel()).toBeNull();
    const chatBody = page.chat().lastElementChild;
    const pin = (name: string) => [...page.el.querySelectorAll('nav[aria-label="Pinned"] button')].find((node) => node.textContent === name) as HTMLButtonElement;
    const press = async (name: string) => {
      await act(async () => pin(name).click());
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    };

    await press('Orders board');
    expect(strip(page)).toEqual(['Artifacts', 'Apps', 'Tasks', 'Orders board']);
    // The same chat, still mounted and not hidden.
    expect(page.chat().lastElementChild).toBe(chatBody);
    expect(chatBody?.classList.contains('hidden')).toBe(false);
    expect(pin('Orders board').getAttribute('aria-pressed')).toBe('true');

    await press('Stock board');
    expect(strip(page).slice(-2)).toEqual(['Orders board', 'Stock board']);
    expect(pin('Orders board').getAttribute('aria-pressed')).toBe('false');
    await press('Stock board');
    expect(page.panel()).toBeNull();
  });

  test('what the chat opens takes a tab, and the way to the others stays', async () => {
    const { useChatSidePanelStore } = await import('../../internal/stores/chat-side-panel-store');
    const page = await mount();
    await act(async () => useChatSidePanelStore.setState({ target: { kind: 'artifact', url: 'https://app.example.test/none' } }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(useChatSidePanelStore.getState().target).toBeNull();
    expect(strip(page)).toEqual(['Artifacts', 'Apps', 'Tasks', 'Artifact']);
    await page.click('Close Artifact');
    expect(strip(page)).toEqual(['Artifacts', 'Apps', 'Tasks']);
    expect(page.panel()).not.toBeNull();
  });

  test('several files opened at once take a tab each, the last one in front', async () => {
    const { openInChatSidePanel } = await import('../../internal/stores/chat-side-panel-store');
    const page = await mount();
    await act(async () => ['c.md', 'b.csv', 'a.md'].forEach((name) => void openInChatSidePanel({ kind: 'file', path: `/drives/agent/${name}` })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(strip(page)).toEqual(['Artifacts', 'Apps', 'Tasks', 'c.md', 'b.csv', 'a.md']);
  });

  test('"+" opens a page, not a menu: sections as cards, and a search that also finds things by name', async () => {
    artifacts = [ARTIFACT, { ...ARTIFACT, artifact_id: 'artifact-2', title: 'Another agent\'s plan', agent: 'scribe' }];
    const page = await mount();
    await page.press('i', { metaKey: true });
    await page.click('Add a tab');
    expect(page.el.ownerDocument.querySelector('[role="menu"]')).toBeNull();
    expect(strip(page).at(-1)).toBe('New tab');
    const options = () => [...page.panel()!.querySelectorAll('[role="option"]')].map((node) => node.querySelector('.text-foreground')?.textContent);
    // Goals and Drive are off in this workspace, so neither is offered.
    expect(options()).toEqual(['Artifacts', 'Apps', 'Tasks', 'Browser', 'Review', 'Triggers', 'Skills', 'Connectors', 'Terminal', 'Quarter report']);
    await type(page, 'plan');
    expect(options()).toEqual(['Another agent\'s plan']);
    await act(async () => { field(page).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    // The page gives its place to what was picked.
    expect(strip(page)).toEqual(['Artifacts', 'Apps', 'Tasks', 'Another agent\'s plan']);
  });

  test('Artifacts shows this agent\'s, then everyone\'s; the search says when nothing matches', async () => {
    artifacts = [ARTIFACT, { ...ARTIFACT, artifact_id: 'artifact-2', title: 'Another agent\'s plan', agent: 'scribe' }];
    const page = await mount();
    await page.press('i', { metaKey: true });
    expect(page.panel()?.textContent).toContain('Quarter report');
    expect(page.panel()?.textContent).not.toContain('Another agent');
    await act(async () => {
      const all = [...page.panel()!.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === 'All agents') as HTMLElement;
      all.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      all.click();
    });
    expect(page.panel()?.textContent).toContain('Another agent');
    await type(page, 'zzz');
    expect(page.panel()?.textContent).toContain('Nothing matches.');
    await page.click('Clear search and filter');
    expect(page.panel()?.textContent).toContain('Quarter report');
    await page.press('i', { metaKey: true });
    expect(page.panel()).toBeNull();
  });

  test('Tasks opens in the panel with All, Suggestions and Done, and closes', async () => {
    tasks = [TASK, { ...TASK, task_id: 'task-2', title: 'Sort receipts', state: 'done', status: 'done' }];
    const page = await mount();
    await page.click('Tasks');
    expect(page.el.querySelectorAll('[data-bot-panel]')).toHaveLength(1);
    expect([...page.panel()!.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(['Artifacts', 'Apps', 'Tasks', 'All', 'Suggestions', 'Done']);
    expect(page.panel()?.textContent).toContain('Check invoices');
    expect(page.panel()?.textContent).toContain('Sort receipts');
    expect(page.button('Tasks').getAttribute('aria-pressed')).toBe('true');
    await page.press('Escape');
    expect(page.panel()).toBeNull();
    await page.click('Tasks');
    await page.click('Tasks');
    expect(page.panel()).toBeNull();
  });

  test('with no tasks the panel says so in one line', async () => {
    const page = await mount();
    await page.click('Tasks');
    expect(page.panel()?.textContent).toContain('No tasks yet');
  });
});

test('a pin just clicked keeps its icon: only hover, the open menu or keyboard focus on ⋯ hides it', () => {
  bot = { ...BOT, tabs: TABS };
  const html = render(<BotView projectId={PROJECT} botId="ledger" />);
  expect(html).not.toContain('group-focus-within/tab:opacity-0');
  expect(html).toContain('data-tab-menu');
});

test('the browser shown is the working session\'s, else the newest', () => {
  const at = (session_id: string, status: 'running' | 'done', day: number) => ({ session_id, status, created_at: `2026-12-0${day}T00:00:00.000Z` });
  expect(browserSession([])).toBeNull();
  expect(browserSession([at('old', 'done', 1), at('new', 'done', 3)])?.session_id).toBe('new');
  expect(browserSession([at('busy', 'running', 1), at('new', 'done', 3)])?.session_id).toBe('busy');
});

test('the running browser is found only with the flags on', () => {
  const Probe = ({ on = true }: { on?: boolean }) => <>{useBotBrowser(PROJECT, [{ session_id: 'busy', status: 'running', created_at: '' }], on) ?? 'none'}</>;
  try {
    browserState = 'running';
    expect(render(<Probe />)).toBe('none');
    liveBrowser = true;
    expect(render(<Probe />)).toBe('busy');
    expect(render(<Probe on={false} />)).toBe('none');
    for (const state of [null, 'stopped', 'suspended']) {
      browserState = state;
      expect(render(<Probe />)).toBe('none');
    }
  } finally {
    liveBrowser = false;
    browserState = null;
  }
});

test('the browser panel says why it is empty: off in the workspace, or none started yet', () => {
  const panel = () => render(<BotBrowserPanel projectId={PROJECT} sessionId={null} onClose={noop} />);
  expect(panel()).toContain('The Agent browser is off for this workspace.');
  liveBrowser = true;
  try {
    const html = panel();
    expect(html).toContain('No Agent browser yet.');
    expect(html).not.toContain('is off for this workspace');
  } finally {
    liveBrowser = false;
  }
});
