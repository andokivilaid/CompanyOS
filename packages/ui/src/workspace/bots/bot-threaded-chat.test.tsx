import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Bot, BotChat, BotChatDrafts, BotMessage } from '@kortix/sdk';

// Synthetic values only.
const win = new Window({ url: 'http://localhost/workspaces/p1/agent/ledger' });
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, value: true });
Object.assign(globalThis, {
  window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node,
  Event: win.Event, CustomEvent: win.CustomEvent, localStorage: win.localStorage, CSS: win.CSS,
  getComputedStyle: win.getComputedStyle.bind(win), requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  MutationObserver: win.MutationObserver, ResizeObserver: win.ResizeObserver, IntersectionObserver: win.IntersectionObserver,
});

// happy-dom's animations reject when stopped: motion then sets styles itself.
(win.Element.prototype as unknown as { animate?: unknown }).animate = undefined;

const { default: messages } = await import('../../../../../apps/web/translations/en.json');
const BOT = {
  bot_id: 'ledger', project_id: 'p1', name: 'Ledger', description: 'Keeps the books tidy.', instructions: '', status: 'idle',
  access: { use: true, configure: true, share: true },
} as unknown as Bot;
const CHAT: BotChat = { bot_id: 'ledger', session_id: '', generation: 1, previous_session_ids: [], workers: [], waiting_thread_root_ids: [], member_count: 1 };

let v2 = true;
let stored: BotMessage[] = [];
let activity = '';
let live: BotChatDrafts = { drafts: [], adopted: new Map() };
let read: readonly string[] = [];
let older: BotMessage[][] = [];
let drive = async (): Promise<{ driveId: string; personalFolder: string }> => { throw new Error('Drive is offline'); };
const loadOlder = mock(async () => {});
const send = mock((draft: { message_id: string; text: string }): Promise<BotMessage> => new Promise(() => void draft));
const refetch = mock(async () => {});
const sdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdk,
  projectDriveQueryOptions: () => ({ queryKey: ['test-drive'], queryFn: () => drive() }),
  useFeatureFlag: (_id: string, key: string) => ({ enabled: key === 'kortix_v2_ux' ? v2 : key !== 'drives', isLoading: false }),
  useBotMessages: () => ({ messages: stored, hasOlder: older.length > 0, loadOlder, isLoadingOlder: false, isLoading: false, isError: false, error: null, refetch }),
  useBotRuns: () => ({ data: [], refetch }),
  useBotChatDrafts: (_p: string, sessions: readonly string[]) => ((read = sessions), live),
  useSendBotMessage: () => ({ mutateAsync: send }),
  useMarkBotRead: () => ({ mutate: () => {} }),
  useBotThreadLiveReply: (_p: string, session: string | null, options: { enabled: boolean }) => (session && options.enabled ? { activity } : null),
}));
// The page parts around the conversation: not under test here.
const nothing = () => null;
mock.module('../../session/composer/session-chat-input', () => ({ SessionChatInput: nothing }));
mock.module('./bot-model-switcher', () => ({ BotModelSwitcher: nothing }));
mock.module('./review-settings', () => ({ ReviewSettings: nothing }));
let asked: { sessionId: string; root: string | null; item: { kind: string; created_at?: string } }[] = [];
mock.module('./bot-review-card', () => ({ BotReviewCard: nothing }));
mock.module('./bot-ask-cards', () => ({ BotAskCards: nothing, askKindOf: (item: { kind: string }) => item.kind, useBotAskPlan: () => ({ sessions: asked, access: [], work: [], pages: [], missing: [] }) }));

const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { TooltipProvider } = await import('../../primitives/tooltip');
const { BotThreadedChat } = await import('./bot-threaded-chat');
const { sessionDriveFileFor } = await import('../../internal/files/session-drive-files');
const { readFileAsBlob } = await import('../../internal/files/runtime-files');
const { WRITE_STEP_MS } = await import('./use-written-text');

let root: Root;
const draw = async (props: { chat?: BotChat; bot?: Bot; confirmed?: boolean } = {}) =>
  act(async () =>
    root.render(
      createElement(IntlTestProvider, { messages } as never,
        createElement(TestUiHost, { params: { id: 'p1' }, viewerId: 'user-1' } as never,
          createElement(QueryClientProvider, { client } as never,
            createElement(TooltipProvider, null,
              createElement(BotThreadedChat, {
                projectId: 'p1', bot: props.bot ?? BOT, chat: props.chat ?? CHAT, confirmed: props.confirmed ?? true, refetchChat: refetch,
                linkedThreadId: null, onThreadShown: () => {}, layout: (main) => main,
              }))))),
    ),
  );
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const cards = () => [...document.querySelectorAll<HTMLButtonElement>('[data-starter]')];
const dots = () => document.querySelectorAll('[data-testid="typing-indicator"]').length;
const text = () => document.body.textContent ?? '';
const message = (over: Partial<BotMessage>): BotMessage => ({
  message_id: 'm', chat_id: 'c', seq: 1, author: 'person', user_id: 'user-1', session_id: null, run_id: null, task_id: null, thread_root_id: null,
  text: '', files: [], source: 'person', created_at: new Date().toISOString(), ...over,
});

beforeEach(() => {
  v2 = true;
  stored = [];
  older = [];
  loadOlder.mockClear();
  asked = [];
  activity = '';
  live = { drafts: [], adopted: new Map() };
  localStorage.clear();
  send.mockClear();
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

describe('a new chat', () => {
  test('the introduction is sent message by message, any input shows the rest, and a later visit shows it at once', async () => {
    await draw();
    const sent = () => document.querySelectorAll('[data-testid="agent-introduction"] [data-sent="true"]').length;
    expect(sent()).toBe(0);
    expect(dots()).toBe(1);
    expect(cards()[0]!.closest('[inert]')).not.toBeNull();
    await act(async () => void window.dispatchEvent(new Event('keydown')));
    expect(sent()).toBe(3);
    expect(dots()).toBe(0);
    expect(cards()[0]!.closest('[inert]')).toBeNull();
    expect(text()).toContain('Keeps the books tidy.');
    await act(async () => root.render(null));
    await draw();
    expect(sent()).toBe(3);
  });

  test('the orb stands once, before the first message; then the words are written out, one message after the other', async () => {
    await draw({ bot: { ...BOT, bot_id: 'writer' } });
    const shown = () => [...document.querySelectorAll('[data-testid="agent-introduction"] [data-sent="true"] [data-slot="bubble"]:not([aria-hidden])')].map((node) => node.textContent);
    expect(dots()).toBe(1);
    await act(async () => void (await Bun.sleep(700)));
    expect(dots()).toBe(0);
    expect(shown()).toHaveLength(1);
    expect("Hi, I'm Ledger.".startsWith(shown()[0]!)).toBe(true);
    for (let i = 0; i < 40 && shown().length < 3; i += 1) {
      await act(async () => void (await Bun.sleep(50)));
      expect(dots()).toBe(0);
    }
    expect(shown().slice(0, 2)).toEqual(["Hi, I'm Ledger.", 'Keeps the books tidy.']);
  });

  test('an agent with no description says what it can do', async () => {
    await draw({ bot: { ...BOT, description: '' } });
    expect(text()).toContain('I can write documents, build small apps, and check things on a schedule.');
  });

  test('a card sends its message once, as the person, and leaves with the empty chat; the dots show at once', async () => {
    await draw();
    expect(cards().map((card) => card.dataset.starter)).toEqual(['document', 'app', 'check']);
    const card = cards()[0]!;
    await act(async () => {
      card.click();
      card.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ text: messages.botPage.chat.starters.document.message, continue_thread: true });
    expect(cards()).toHaveLength(0);
    expect(text()).toContain(messages.botPage.chat.starters.document.message);
    expect(dots()).toBe(1);
  });

  test('no card before the chat is confirmed can send, and a viewer who may not post sees none', async () => {
    await draw({ confirmed: false });
    expect(cards().every((card) => card.disabled)).toBe(true);
    await draw({ bot: { ...BOT, access: { ...BOT.access, use: false } } });
    expect(cards()).toHaveLength(0);
  });

  test('a chat with a message has no cards, and with the flag off the hello is the plain one', async () => {
    stored = [message({ text: 'Hello there' })];
    await draw();
    expect(cards()).toHaveLength(0);
    stored = [];
    v2 = false;
    await draw();
    expect(cards()).toHaveLength(0);
    expect(document.querySelector('[data-testid="agent-introduction"]')).toBeNull();
    expect(text()).toContain("Hi, I'm Ledger.");
  });
});

test('a Drive file named before any session starts reads from Drive, or says why not: never from a computer', async () => {
  await draw();
  await expect(readFileAsBlob('/drives/me/plan.md')).rejects.toThrow('Drive is offline');
  drive = async () => ({ driveId: 'd1', personalFolder: '/Users/ana' });
  expect(await sessionDriveFileFor('/drives/me/plan.md')).toEqual({ driveId: 'd1', path: '/Users/ana/plan.md' });
  await expect(readFileAsBlob('/drives/other/plan.md')).rejects.toMatchObject({ status: 403, code: 'drive_not_mounted' });
});

describe('the time over the introduction', () => {
  const lines = () => document.querySelectorAll('p > time').length;
  test('one centred time: a first message soon after it adds none', async () => {
    await draw();
    expect(lines()).toBe(1);
    await act(async () => root.render(null));
    stored = [message({ message_id: 'a', text: 'Close the month' })];
    await draw();
    expect(lines()).toBe(1);
  });

  test('a first message a day later keeps its own time', async () => {
    await draw();
    await act(async () => root.render(null));
    stored = [message({ message_id: 'a', text: 'Close the month', created_at: new Date(Date.now() + 86_400_000).toISOString() })];
    await draw();
    expect(lines()).toBe(2);
  });
});

describe('the working state', () => {
  const ask = message({ message_id: 'a', text: 'Close the month' });
  const working: BotChat = { ...CHAT, workers: [{ run_id: 'r', session_id: 's', thread_root_id: 'a', status: 'running', created_at: ask.created_at }] };

  test('beside the orb stands the real step, and Thinking when the log names none', async () => {
    stored = [ask];
    activity = 'Reading files...';
    await draw({ chat: working });
    expect(dots()).toBe(1);
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Reading files');
    // The agent's face stands on its introduction only, never beside its work.
    expect(document.querySelector('[data-testid="typing-indicator"]')?.parentElement?.querySelector('[data-slot="agent-mark"]')).toBeNull();
    activity = 'Working on it...';
    await draw({ chat: { ...working } });
    expect(dots()).toBe(1);
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Thinking');
  });

  test('the chat never shows the tasks of a session: a step in words before the first answer, the name of the work after it', async () => {
    const steps = [{ title: 'Read the books', status: 'completed' }, { title: 'Check the totals', status: 'in_progress' }];
    const old = new Date(Date.now() - 60_000).toISOString();
    const planned = { ...working, workers: [{ ...working.workers![0]!, steps }] } as BotChat;
    const first = { ...ask, text: 'Close the May books' };
    activity = 'Reading files...';
    stored = [first];
    await draw({ chat: { ...planned } });
    expect(document.querySelector('[data-testid="plan-card"]')).toBeNull();
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Reading files');

    stored = [{ ...first, created_at: old }, message({ message_id: 'b', seq: 2, author: 'agent', session_id: 's', thread_root_id: 'a', text: 'On it.', created_at: old })];
    await draw({ chat: { ...planned } });
    expect(document.querySelector('[data-testid="plan-card"]')).toBeNull();
    const line = document.querySelector('[data-testid="background-work"]');
    expect(line?.closest('[data-chat-scroller]')).not.toBeNull();
    expect(line?.textContent).toContain('Close the May books');
    expect(line?.textContent).not.toContain('Check the totals');
  });

  test('a click on the line of a working session opens that session beside the chat, before and after its first answer', async () => {
    const { registerChatSidePanel, useChatSidePanelStore } = await import('../../internal/stores/chat-side-panel-store');
    const leave = registerChatSidePanel();
    const opened = async (label: string) => {
      useChatSidePanelStore.setState({ target: null });
      const line = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes(label));
      await act(async () => line?.click());
      return useChatSidePanelStore.getState().target;
    };
    try {
      const old = new Date(Date.now() - 60_000).toISOString();
      const first = { ...ask, text: 'Close the May books', created_at: old };
      stored = [first];
      await draw({ chat: working });
      expect(await opened('Thinking')).toMatchObject({ kind: 'session', sessionId: 's' });
      // Answered, and still at it: "Working on <ask>".
      stored = [first, message({ message_id: 'b', seq: 2, author: 'agent', session_id: 's', thread_root_id: 'a', text: 'On it.', created_at: old })];
      await draw({ chat: working });
      expect(await opened('Close the May books')).toEqual({ kind: 'session', sessionId: 's', title: 'Close the May books' });
      v2 = false;
      await draw({ chat: { ...working } });
      expect(await opened('Close the May books')).toBeNull();
    } finally {
      leave();
    }
  });

  test("a reply's arrow opens the work behind it, and its menu holds only what a person does to a message, with the flag on or off", async () => {
    const { registerChatSidePanel, useChatSidePanelStore } = await import('../../internal/stores/chat-side-panel-store');
    const leave = registerChatSidePanel();
    const arrow = () => [...document.querySelectorAll('button[aria-label="View work"]')].at(-1) as unknown as HTMLElement | undefined;
    const menu = async () => {
      await act(async () => ([...document.querySelectorAll('[aria-label="More actions"]')].at(-1) as unknown as HTMLElement).click());
      return [...document.querySelectorAll('[role="menuitem"]')].map((node) => node.textContent);
    };
    try {
      stored = [ask, message({ message_id: 'b', seq: 2, author: 'agent', session_id: 's', thread_root_id: 'a', source: 'cli', text: 'Done.' })];
      await draw();
      await act(async () => arrow()!.click());
      expect(useChatSidePanelStore.getState().target).toMatchObject({ kind: 'session', sessionId: 's' });
      const rows = await menu();
      expect(rows).toContain('Ask again');
      // The exact date and time: the first line of the menu, and on the time above the reply.
      expect(document.querySelector('[role="menu"]')?.textContent).toMatch(/^\w+day, .*20\d\d.*\d:\d\d/);
      expect(document.querySelector('[data-time-line] time')?.getAttribute('title')).toMatch(/20\d\d/);
      expect(rows.filter((row) => ['Copy as Markdown', 'View work', 'Sources', 'Terminal', 'Browser'].includes(row ?? ''))).toEqual([]);
      await act(async () => ([...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent === 'Not right') as unknown as HTMLElement).click());
      v2 = false;
      await draw({ chat: { ...CHAT } });
      expect(arrow()).toBeUndefined();
      expect(await menu()).toEqual(rows);
    } finally {
      leave();
    }
  });

  test('a finished reply says neither how long it took nor its steps: the plan stands in the session', async () => {
    const done = (steps: object[]) => ({ ...CHAT, workers: [{ ...working.workers![0]!, status: 'done', finished_at: new Date(Date.parse(ask.created_at) + 23_000).toISOString(), steps }] }) as unknown as BotChat;
    stored = [ask, message({ message_id: 'b', seq: 2, author: 'agent', session_id: 's', thread_root_id: 'a', text: 'Done.' })];
    await draw({ chat: done([{ title: 'Read the brief', status: 'completed' }]) });
    expect(text()).toContain('Done.');
    expect(text()).not.toMatch(/Worked for|Done in|\bsteps?\b|Read the brief/);
  });

  test('a message no worker runs on yet says it starts, never Thinking (KRTX-6061)', async () => {
    stored = [message({ message_id: 'a', text: 'Close the month', created_at: new Date().toISOString() })];
    await draw({ chat: { ...CHAT, waiting_thread_root_ids: ['a'] } });
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Starting…');
  });

  test("a worker whose computer still boots says the same, until its log shows work", async () => {
    stored = [ask];
    activity = '';
    const booting: BotChat = { ...working, workers: [{ ...working.workers![0]!, starting: true }] };
    await draw({ chat: booting });
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Starting…');
    // The label of a still orb: it never says that the Agent types.
    expect(document.querySelector('[data-testid="typing-indicator"]')?.getAttribute('aria-label')).toBe('Starting…');
    // The list can be one read old: the log is the newer word.
    activity = 'Reading files...';
    await draw({ chat: { ...booting } });
    expect(document.querySelector('[data-testid="working-step"]')?.textContent).toBe('Reading files');
  });

  test('a worker that stops before its answer is read keeps the dots, and the answer takes their place', async () => {
    // Older than the wait a message alone gets: only the worker holds the dots.
    stored = [{ ...ask, created_at: new Date(Date.now() - 600_000).toISOString() }];
    await draw({ chat: working });
    const done: BotChat = { ...CHAT, workers: [{ ...working.workers![0]!, status: 'done' }] };
    await draw({ chat: done });
    expect(dots()).toBe(1);
    stored = [...stored, message({ message_id: 'b', seq: 2, author: 'agent', user_id: null, session_id: 's', thread_root_id: 'a', source: 'cli', text: 'The month is closed.' })];
    await draw({ chat: done });
    expect(dots()).toBe(0);
    expect(document.querySelectorAll('[data-item-key="dm:b"]')).toHaveLength(1);
  });

  test('the answer grows in the place of the dots, and its stored message keeps the bubble', async () => {
    // The test steps the timer that writes the text out: on real time a slow runner finishes it between two draws.
    const steps: (() => void)[] = [];
    const every = globalThis.setInterval;
    const timer = spyOn(globalThis, 'setInterval').mockImplementation(((run: () => void, ms?: number) =>
      ms === WRITE_STEP_MS ? (steps.push(run), 0) : every(run, ms)) as typeof setInterval);
    stored = [ask];
    await draw({ chat: working });
    expect(read).toEqual(['s']);
    const draft = { draftId: 'd', sessionId: 's', state: 'writing' as const, text: 'The month', startedAt: new Date().toISOString(), before: [] };
    live = { ...live, drafts: [draft] };
    await draw({ chat: { ...working } });
    expect(dots()).toBe(0);
    const bubble = document.querySelector('[data-item-key="live:d"]');
    expect(bubble).not.toBeNull();
    live = { ...live, drafts: [{ ...draft, text: 'The month is closed.' }] };
    await draw({ chat: { ...working } });
    expect(document.querySelector('[data-item-key="live:d"]')).toBe(bubble);
    // Nothing to copy or answer until it is a message.
    expect(bubble!.querySelectorAll('button')).toHaveLength(0);

    live = { drafts: [], adopted: new Map([['b', 'd']]) };
    stored = [ask, message({ message_id: 'b', seq: 2, author: 'agent', user_id: null, session_id: 's', thread_root_id: 'a', source: 'cli', text: 'The month is closed.' })];
    await draw({ chat: { ...working } });
    expect(document.querySelector('[data-item-key="dm:b"]')).toBe(bubble);
    // The rest is written out, not dropped in: until then there is still nothing to copy.
    expect(bubble!.querySelectorAll('button')).toHaveLength(0);
    for (let step = 0; step < 40 && bubble!.querySelectorAll('button').length === 0; step += 1) await act(async () => steps.forEach((run) => run()));
    timer.mockRestore();
    expect(bubble!.textContent).toContain('The month is closed.');
    expect(bubble!.querySelectorAll('button').length).toBeGreaterThan(0);
  });
});

describe('the Agent waits on the person', () => {
  test('a new answer, and a worker that ends, read what waits on the person at once (a change request)', async () => {
    const reads = spyOn(client, 'invalidateQueries');
    const asksRead = () => reads.mock.calls.filter(([filter]) => JSON.stringify(filter?.queryKey) === JSON.stringify(sdk.qk.project.needsYou('p1'))).length;
    const worker = (status: string) => ({ ...CHAT, workers: [{ run_id: 'r', session_id: 's1', thread_root_id: 'q', status, created_at: new Date().toISOString() }] }) as unknown as BotChat;
    const question = message({ message_id: 'q', text: 'Rename it' });
    const answer = (id: string, seq: number) => message({ message_id: id, seq, author: 'agent', user_id: null, thread_root_id: 'q', text: id });
    stored = [question, answer('a1', 2)];
    await draw({ chat: worker('running') });
    expect(asksRead()).toBe(0);
    stored = [question, answer('a1', 2), answer('a2', 3)];
    await draw({ chat: worker('running') });
    expect(asksRead()).toBe(1);
    await draw({ chat: worker('done') });
    expect(asksRead()).toBe(2);
    reads.mockRestore();
  });

  const waitsOn = { ...CHAT, waiting_thread_root_ids: ['m'] };
  const ask = (over: object) => [{ sessionId: 's1', root: null, item: { kind: 'question', created_at: '2026-12-24T10:01:00.000Z' }, ...over }] as typeof asked;

  test.each(['question', 'permission', 'approval'])('a %s takes the place of the working line', async (kind) => {
    stored = [message({ text: 'Do it', created_at: '2026-12-24T10:00:00.000Z' })];
    await draw({ chat: waitsOn });
    expect(dots()).toBe(1);
    asked = ask({ root: 'm', item: { kind, created_at: '2026-12-24T10:01:00.000Z' } });
    await draw({ chat: { ...waitsOn } });
    expect(dots()).toBe(0);
    expect(text()).not.toContain('Thinking');
  });

  test('an ask of another session does too, but not once the person wrote again', async () => {
    asked = ask({});
    stored = [message({ text: 'Do it', created_at: '2026-12-24T10:00:00.000Z' })];
    await draw({ chat: waitsOn });
    expect(dots()).toBe(0);
    stored = [message({ text: 'And this', created_at: '2026-12-24T10:02:00.000Z' })];
    await draw({ chat: { ...waitsOn } });
    expect(dots()).toBe(1);
  });
});

describe('the button back to the end of the chat', () => {
  const button = () => document.querySelector<HTMLButtonElement>('button[data-status]')!;
  const scrollUp = async () => {
    const list = document.querySelector<HTMLElement>('[data-composer-chat] > .overflow-y-auto')!;
    Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 400 } });
    await act(async () => {
      list.scrollTop = 600;
      list.dispatchEvent(new Event('scroll'));
      list.scrollTop = 450;
      list.dispatchEvent(new Event('scroll'));
    });
  };

  test('it says that the agent works, as soon as the reader leaves the end', async () => {
    stored = [message({ text: 'Do it' })];
    await draw({ chat: { ...CHAT, waiting_thread_root_ids: ['m'] } });
    expect(button().getAttribute('aria-hidden')).toBe('true');
    await scrollUp();
    expect(button().getAttribute('aria-hidden')).toBe('false');
    expect(button().dataset.status).toBe('working');
  });

  test.each([['question', 'question', 'Answer 2 questions'], ['permission', 'permission', 'Approve action'], ['approval', 'permission', 'Approve action']])('a waiting %s is named, before the work', async (kind, status, label) => {
    stored = [message({ text: 'Do it' })];
    asked = ['s1', 's2'].map((sessionId) => ({ sessionId, root: 'm', item: { kind } }));
    await draw({ chat: { ...CHAT, waiting_thread_root_ids: ['m'] } });
    await scrollUp();
    expect(button().dataset.status).toBe(status);
    expect(button().getAttribute('aria-label')).toBe(label);
  });

  test('with nothing going on it stays away near the end', async () => {
    stored = [message({ text: 'Done', author: 'agent' })];
    await draw();
    await scrollUp();
    expect(button().getAttribute('aria-hidden')).toBe('true');
  });
});
