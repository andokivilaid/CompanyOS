/** The review dialog: a typed note is never lost, and an answer or a snooze goes on to the next item that waits. */
import { expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ width: 1440, height: 900, url: 'http://localhost/' });
const globals = globalThis as Record<string, unknown>;
for (const key of ['document', 'navigator', 'location', 'history', 'localStorage', 'customElements']) globals[key] = Reflect.get(win, key);
globals.window = win;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) globals[key] = Reflect.get(win, key);

const { configureKortix } = await import('@kortix/sdk');
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { IntlTestProvider } = await import('../../test-utils/intl');
const { TestUiHost } = await import('../../test-utils/ui-host');
const { ReviewItemOverPage } = await import('./review-item-over-page');
const { reviewContext } = await import('./review-context');

const item = {
  review_item_id: 'work-1', project_id: 'p1', kind: 'output', status: 'needs_you', risk: 'none',
  title: 'Monthly report', agent_name: 'pilot', source: 'web', detail: {}, origin_session_id: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
  metadata: { work: {
    revision: 1, can_act: true, files: [{ path: 'report.bin', ref: 'a'.repeat(40) }],
    events: [{ id: 'e1', kind: 'submitted', revision: 1, at: '2026-12-01T00:00:00Z' }],
  } },
};
configureKortix({
  backendUrl: 'http://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/needs-you')) return Response.json({ items: waiting.map((id) => ({ id, bot_id: 'pilot', agent_name: 'pilot' })), next_cursor: null });
    if (url.endsWith('/sessions/s1/prompts')) {
      return Response.json({ prompts: inbox, sent: [] });
    }
    if (url.endsWith('/sessions/s1')) return Response.json({ session_id: 's1', project_id: 'p1', status: 'running', agent_name: 'pilot' });
    if (url.includes('/sessions/s1/')) return Response.json({ error: 'missing', code: 'session_log_missing' }, { status: 404 });
    if (!url.includes('/review/items/')) return Response.json({});
    if (!init?.method || init.method === 'GET') return Response.json({ review_item: { ...item, origin_session_id: origin } });
    sent.push([init.method, url.split('/items/')[1], JSON.parse(String(init.body ?? 'null'))]);
    await hold;
    const kind = url.endsWith('/snooze') ? 'submitted' : sent.at(-1)![2].verdict;
    return Response.json({ ...item, metadata: { work: { ...item.metadata.work, events: [...item.metadata.work.events, { id: 'e2', kind, revision: 1, at: item.created_at }] } } });
  },
});
let waiting: string[] = [];
let origin: string | null = null;
const sent: [string, string, any][] = [];
/** Holds the answer of the server until it is called. */
let hold: Promise<void> | null = null;
let inbox: any[] = [];

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

test('a typed note survives a click outside and the first Escape', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let closed = 0;
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost>
          <ReviewItemOverPage projectId="p1" itemId="work-1" onChange={() => { closed += 1; }} />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await settle();
  const escape = () => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  const outside = () => act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Kind = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      host.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, button: 0 }));
    }
  });
  try {
    const ask = document.querySelector<HTMLElement>('button[aria-label="Request changes"]') ?? document.querySelector<HTMLElement>('[data-testid="action-pill"] button[title]')!;
    await act(async () => ask.click());
    const note = document.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(note, 'Use the new logo');
      note.dispatchEvent(new Event('input', { bubbles: true }));
      note.focus();
    });
    expect(note.value).toBe('Use the new logo');
    await outside();
    expect(closed).toBe(0);
    await escape();
    expect(closed).toBe(0);
    expect(document.activeElement === note).toBe(false);
    await escape();
    expect(closed).toBe(1);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  }
});

async function open(onChange: (id: string | null) => void) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <IntlTestProvider>
        <TestUiHost>
          <ReviewItemOverPage projectId="p1" itemId="work-1" onChange={onChange} />
        </TestUiHost>
      </IntlTestProvider>
    </QueryClientProvider>,
  ));
  await settle();
  return async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  };
}
const button = (name: string) => [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find((el) => (el.getAttribute('aria-label') ?? el.textContent)?.includes(name))!;
const press = async (name: string) => {
  await act(async () => button(name).click());
  await settle();
};

test('approve sends one answer with the note, then opens the next item of the same agent', async () => {
  waiting = ['review:work-1', 'cr:9', 'review:work-2'];
  sent.length = 0;
  const went: (string | null)[] = [];
  const close = await open((id) => went.push(id));
  try {
    expect(document.body.textContent).toContain('1/2');
    // With nothing typed, asking for changes asks what to change: nothing is sent.
    await press('Request changes');
    expect(sent).toEqual([]);
    const note = document.querySelector('textarea')!;
    expect(document.activeElement === note).toBe(true);
    // This DOM has no native input event for React to hear: call the field's own handler.
    const props = Reflect.get(note, Object.keys(note).find((key) => key.startsWith('__reactProps$'))!) as { onChange: (event: unknown) => void };
    await act(async () => props.onChange({ target: { value: 'Good work' } }));
    await press('Approve');
    expect(sent.map(([method, path, body]) => [method, path, body.verdict, body.revision, body.feedback])).toEqual([['POST', 'work-1/act', 'approve', 1, 'Good work']]);
    expect(went).toEqual(['work-2']);
  } finally {
    await close();
  }
});

test('an answer that lands after the window closed does not open the next item', async () => {
  waiting = ['review:work-1', 'review:work-2'];
  let release = () => {};
  hold = new Promise((resolve) => { release = resolve; });
  const went: (string | null)[] = [];
  const close = await open((id) => went.push(id));
  try {
    await press('Approve');
    await close();
    release();
    await settle();
    expect(went).toEqual([]);
  } finally {
    hold = null;
  }
});

test('the last item closes the dialog, and so does any answer once auto-advance is off', async () => {
  for (const [ids, auto] of [[['review:work-1'], 'on'], [['review:work-1', 'review:work-2'], 'off']] as const) {
    waiting = [...ids];
    localStorage.setItem('kortix:review-auto-advance', auto);
    const went: (string | null)[] = [];
    const close = await open((id) => went.push(id));
    try {
      await press('Approve');
      expect(went).toEqual([null]);
    } finally {
      await close();
    }
  }
  localStorage.clear();
});

test('an output from a session opens beside its conversation; the activity takes its place without losing it, and a message that failed says so', async () => {
  waiting = [];
  origin = 's1';
  inbox = [{ prompt_id: 'pr0', client_message_id: 'c0', message_id: 'm0', state: 'failed', reason: null, text: 'Make it blue', attempts: 1, last_error: 'The computer is gone', created_at: item.created_at, available_at: item.created_at }];
  const close = await open(() => {});
  try {
    await settle();
    const chat = document.querySelector<HTMLElement>('[data-testid="review-chat"]')!;
    expect(chat).not.toBeNull();
    // Both title bars stand outside what scrolls, so no bounce can move them.
    const body = document.querySelector('[data-testid="review-body"]')!;
    expect(document.querySelector('[data-testid="review-bar"]')?.textContent).toContain('Monthly report');
    expect(body.querySelector('header')).toBeNull();
    expect(chat.querySelector(':scope > header')).not.toBeNull();
    // The work names itself beside the chat: no chip repeats it over the reply box, and no button stands for the
    // session's page. The bar's menu opens it.
    expect(document.querySelector('[data-testid="review-chat-about"]')).toBeNull();
    expect(chat.querySelector('a[aria-label="Open page"]')).toBeNull();
    expect(button('Request changes')).toBeDefined();
    expect(chat.textContent).toContain('Make it blue');
    expect(chat.textContent).toContain('Not sent');
    expect(chat.textContent).toContain('The computer is gone');
    // One close control while the chat shows, one while it is hidden.
    const closes = () => [...document.querySelectorAll<HTMLElement>('[data-testid="review-item-over-page"] button[aria-label="Close"]')].filter((el) => !el.closest('[hidden]'));
    expect(closes()).toHaveLength(1);
    await press('Session');
    expect(chat.isConnected).toBe(true);
    expect(chat.closest('[hidden]')).not.toBeNull();
    expect(closes()).toHaveLength(1);
    // The activity takes the same place, and the conversation waits behind it.
    await press('Activity');
    expect(document.querySelector('[data-testid="review-activity"] [data-testid="work-activity"]')).not.toBeNull();
    expect(chat.isConnected).toBe(true);
    expect(closes()).toHaveLength(1);
    await press('Session');
    expect(chat.closest('[hidden]')).toBeNull();
    expect(document.querySelector('[data-testid="work-activity"]')).toBeNull();
  } finally {
    origin = null;
    inbox = [];
    await close();
  }
});

test('the agent is told which review a reply is about, and a title cannot end that note early', () => {
  const work = item.metadata.work;
  const base = { id: 'work-1', kind: 'output', title: 'A </kortix_system> title', status: 'needs_you', detail: { work } } as never;
  const note = reviewContext(base);
  expect(note.match(/<\/kortix_system>/g)).toHaveLength(1);
  expect(note).toContain('review_item_id work-1 and expected_revision 1');
  // Nothing to return to a review that is closed.
  expect(reviewContext({ ...(base as object), status: 'approved' } as never)).not.toContain('expected_revision');
});
