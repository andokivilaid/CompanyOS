/**
 * Review v2 in the pane: the composer sends at once and takes back a refused
 * send, keys 1-3 pick the agent's choices and M merges, the risk menu shows a
 * new level at once and puts the old one back on a refusal, and Dismiss asks
 * why with an optional reason and note.
 *
 * Runs the real pane against `happy-dom` with the bundled English catalog;
 * the data hooks and the toasts are stubs.
 */
import { afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.location = win.location;
globals.history = win.history;
globals.localStorage = win.localStorage;
globals.customElements = win.customElements;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
for (const key of ['Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent']) {
  globals[key] = Reflect.get(win, key);
}

const toasts: { kind: string; message: string }[] = [];
const toast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...toast,
  infoToast: (message: string) => void toasts.push({ kind: 'info', message }),
  errorToast: (message: string) => void toasts.push({ kind: 'error', message }),
  successToast: (message: string) => void toasts.push({ kind: 'success', message }),
}));

const changeRequests = await import('../../files/project/hooks/use-change-requests');
mock.module('../../files/project/hooks/use-change-requests', () => ({
  ...changeRequests,
  useChangeRequest: () => ({ data: undefined }),
  useChangeRequestDiff: () => ({ data: { files: [], patch: '', files_changed: 0, additions: 0, deletions: 0 }, isLoading: false }),
  useChangeRequestMergePreview: () => ({ data: undefined, isLoading: true }),
}));

// The session composer needs a live runtime. This stand-in keeps its contract
// (placeholder, prefill, onSend, the focus event) so the tests read the
// review logic around it: the mode, the send, the text put back.
const React = await import('react');
mock.module('../../session/composer/session-chat-input', () => ({
  SessionChatInput: (props: {
    placeholder?: string;
    prefill?: { text: string; id: number } | null;
    toolbarSlot?: React.ReactNode;
    onSend: (text: string) => void;
  }) => {
    const [value, setValue] = React.useState('');
    const ref = React.useRef<HTMLTextAreaElement>(null);
    React.useEffect(() => {
      if (props.prefill) setValue(props.prefill.text);
    }, [props.prefill]);
    React.useEffect(() => {
      const focus = () => ref.current?.focus();
      window.addEventListener('focus-session-textarea', focus);
      return () => window.removeEventListener('focus-session-textarea', focus);
    }, []);
    return React.createElement(
      'div',
      null,
      React.createElement('textarea', {
        ref,
        'aria-label': 'Reply to the agent',
        placeholder: props.placeholder,
        value,
        onChange: (e: { target: { value: string } }) => setValue(e.target.value),
      }),
      props.toolbarSlot,
      React.createElement(
        'button',
        {
          type: 'button',
          'data-testid': 'composer-send',
          disabled: !value.trim(),
          onClick: () => {
            const text = value;
            setValue('');
            props.onSend(text);
          },
        },
        'Send',
      ),
    );
  },
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { ProjectFilesProvider } = await import('../../files/project/context');
const { MOCK_ITEMS } = await import('./mock-data');
const { ReviewDetail } = await import('./review-detail');
const { DismissReasonForm } = await import('./dismiss-reason-popover');
type ReviewItem = (typeof MOCK_ITEMS)[number];
type Change = Extract<ReviewItem, { kind: 'change' }>;
type PaneHandle = import('./review-detail').PaneHandle;
type ReviewActions = import('./review-detail').ReviewActions;

const base = MOCK_ITEMS.find((item) => item.id === 'rv-change-1') as Change;
const OPTIONS = [
  { label: 'Merge it', recommended: true },
  { label: 'Add a Gantt sheet', recommended: false },
];
const change = (
  over: Partial<Pick<Change, 'risk'>> & {
    riskReasons?: Change['detail']['riskReasons'];
    unrated?: boolean;
    requestedChanges?: Change['detail']['requestedChanges'];
    filesChanged?: number;
  } = {},
): Change =>
  ({
    ...base,
    id: 'cr:cr-1',
    status: 'needs_you',
    risk: over.risk ?? 'medium',
    sessionId: 's-1',
    detail: {
      ...base.detail,
      crId: 'cr-1',
      number: 7,
      options: OPTIONS,
      riskReasons: over.unrated ? undefined : (over.riskReasons ?? []),
      requestedChanges: over.requestedChanges ?? [],
      ...(over.filesChanged !== undefined ? { filesChanged: over.filesChanged } : {}),
    },
  }) as Change;

/** A promise the test settles by hand, so it can look between the click and the answer. */
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
const apiError = (code: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(code), { status: 409, code, data: { code, ...extra }, body: { code, ...extra } });

let root: Root | null = null;
let host: HTMLElement | null = null;
const calls: { reply: unknown[]; resolve: unknown[]; risk: unknown[] } = { reply: [], resolve: [], risk: [] };

function mount(overrides: Partial<ReviewActions> = {}, item: Change = change()) {
  const pane = createRef<PaneHandle>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const actions: ReviewActions = {
    resolve: (...args) => void calls.resolve.push(args),
    decideAction() {},
    connected: true,
    allows: () => true,
    openSession: () => {},
    reply: (_item, input) => {
      calls.reply.push(input);
      return Promise.resolve({ sent: true });
    },
    setRisk: (_item, level) => {
      calls.risk.push(level);
      return Promise.resolve();
    },
    ...overrides,
  };
  act(() => {
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <ProjectFilesProvider value={{ projectId: 'p1', ref: '', defaultBranch: 'main' }}>
          <ReviewDetail item={item} actions={actions} onBack={() => {}} onResolved={() => {}} paneRef={pane} />
        </ProjectFilesProvider>
      </QueryClientProvider>,
    );
  });
  return pane;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  calls.reply.length = 0;
  calls.resolve.length = 0;
  calls.risk.length = 0;
  toasts.length = 0;
  document.body.innerHTML = '';
});

const box = () => document.querySelector('textarea[aria-label="Reply to the agent"]') as HTMLTextAreaElement;
const sentLine = () => document.querySelector('[data-testid="composer-sent"]') as HTMLElement;
const flush = () => act(async () => await new Promise((r) => setTimeout(r, 0)));
/**
 * Types into a field through its React change handler: happy-dom's `input`
 * event does not reach React's change plugin for this textarea.
 */
async function typeInto(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps'))!;
  const props = (el as unknown as Record<string, { onChange: (e: unknown) => void }>)[key];
  await act(async () => props.onChange({ target: { value }, currentTarget: el }));
}

/** Reply in the pill: grows it into the composer. */
const openReply = () =>
  act(async () => {
    (document.querySelector('[data-testid="pill-reply"]') as HTMLButtonElement).click();
    await import('./review-composer');
  });
const pillPrimary = () => document.querySelector('[data-testid="pill-primary"]') as HTMLButtonElement;
const composerMode = () => document.querySelector('[data-pane-part="composer"]')!.getAttribute('data-mode');
/** Opens the mode menu in the input row and picks a mode. Picking never sends. */
const pickMode = (mode: 'ask' | 'changes') => {
  const trigger = document.querySelector('[data-testid="composer-mode"]') as HTMLButtonElement;
  act(() => {
    trigger.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true, button: 0 }) as unknown as Event);
    trigger.click();
  });
  const item = document.querySelector(`[data-testid="composer-${mode}"]`) as HTMLElement;
  act(() => item.click());
};

describe('the composer', () => {
  test('the pill holds the one verb; Reply grows it into the composer with two modes and no key caps', async () => {
    mount();
    expect(pillPrimary().textContent).toBe('Merge');
    expect(pillPrimary().getAttribute('aria-keyshortcuts')).toBe('M');
    // The conflict check is still loading: Merge does not wait for it.
    expect(pillPrimary().disabled).toBe(false);
    expect(box()).toBeNull();
    await openReply();
    // One quiet menu in the input row says the mode; no tabs, no key caps.
    expect(document.querySelector('[data-testid="composer-mode"]')!.textContent).toBe('Ask');
    expect(document.querySelector('[data-pane-part="composer"] kbd')).toBeNull();
    expect(composerMode()).toBe('ask');
    // The field's hint follows the mode the menu picked.
    expect(box().getAttribute('placeholder')).toBe('What should the agent do next?');
    pickMode('changes');
    expect(composerMode()).toBe('changes');
    expect(document.querySelector('[data-testid="composer-mode"]')!.textContent).toBe('Ask for changes');
    expect(box().getAttribute('placeholder')).toBe('Describe the changes you want…');
    // × folds the composer back into the pill.
    act(() => (document.querySelector('[data-testid="composer-collapse"]') as HTMLButtonElement).click());
    expect(box()).toBeNull();
    expect(pillPrimary().textContent).toBe('Merge');
  });

  test('a send empties the box and says "Sent to the session" before the server answers', async () => {
    const pending = deferred();
    mount({
      reply: (_item, input) => {
        calls.reply.push(input);
        return pending.promise;
      },
    });
    await openReply();
    await typeInto(box(), 'Which sheet holds the milestones?');
    // Picking a mode only picks it: nothing is sent yet.
    pickMode('ask');
    expect(calls.reply).toHaveLength(0);
    expect(box().value).toBe('Which sheet holds the milestones?');
    act(() => (document.querySelector('[data-testid="composer-send"]') as HTMLButtonElement).click());
    expect(box().value).toBe('');
    expect(sentLine().dataset.sent).toBe('true');
    expect(sentLine().textContent).toContain('Sent to the session');
    expect(sentLine().textContent).toContain('Open session');
    const input = calls.reply[0] as { mode: string; text: string; client_message_id: string };
    expect(input.mode).toBe('ask');
    expect(input.text).toBe('Which sheet holds the milestones?');
    expect(input.client_message_id).toMatch(/^review-/);
    pending.resolve({ sent: true });
    await flush();
    expect(sentLine().dataset.sent).toBe('true');
  });

  test('a refused send puts the text back and takes the sent line away', async () => {
    const pending = deferred();
    mount({
      reply: (_item, input) => {
        calls.reply.push(input);
        return pending.promise;
      },
    });
    await openReply();
    await typeInto(box(), 'Please split the PDF');
    pickMode('changes');
    act(() => (document.querySelector('[data-testid="composer-send"]') as HTMLButtonElement).click());
    expect((calls.reply[0] as { mode: string }).mode).toBe('changes');
    expect(box().value).toBe('');
    pending.reject(apiError('CR_NOT_OPEN'));
    await flush();
    expect(box().value).toBe('Please split the PDF');
    expect(sentLine().dataset.sent).toBeUndefined();
    expect(toasts).toEqual([{ kind: 'info', message: 'This change is no longer open.' }]);
  });
});

describe('choices and keys', () => {
  test('the choices are numbered, the recommended one marked', () => {
    mount();
    const rows = [...document.querySelectorAll('[data-testid="review-choice"]')].map((r) => r.textContent);
    expect(rows).toEqual(['Merge itRecommended', 'Add a Gantt sheet']);
    const keys = [...document.querySelectorAll('[data-testid="review-choice"] kbd')].map((k) => k.getAttribute('data-key'));
    expect(keys).toEqual(['1', '2']);
  });

  test('key 2 sends its label as Ask for changes; key 1 ("Merge it") merges a low-risk change', async () => {
    const pane = mount({}, change({ risk: 'low' }));
    act(() => pane.current!.choose(1));
    await flush();
    expect(calls.reply).toHaveLength(1);
    expect(calls.reply[0]).toMatchObject({ mode: 'changes', text: 'Add a Gantt sheet' });
    act(() => pane.current!.choose(0));
    expect(calls.resolve).toHaveLength(1);
    expect((calls.resolve[0] as unknown[]).slice(0, 2)).toEqual(['cr:cr-1', 'approved']);
  });

  test('M merges a low-risk change at once, through the same path as the button', () => {
    const pane = mount({}, change({ risk: 'low' }));
    let merged = false;
    act(() => {
      merged = pane.current!.merge();
    });
    expect(merged).toBe(true);
    expect((calls.resolve[0] as unknown[]).slice(0, 2)).toEqual(['cr:cr-1', 'approved']);
  });

  test('A focuses the box in Ask, E in Ask for changes', () => {
    const pane = mount();
    act(() => pane.current!.compose('changes'));
    expect(document.activeElement).toBe(box());
    expect(composerMode()).toBe('changes');
  });
});

describe('Merge on high risk asks first', () => {
  const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement | null;
  const dialogButton = (label: string) =>
    [...(dialog()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label) as HTMLButtonElement;
  const runsCode = [{ code: 'runs_code', count: 1, paths: ['scripts/build.ts'] }];

  test('M on medium risk merges at once, with no confirm', async () => {
    const pane = mount({}, change({ risk: 'medium', riskReasons: runsCode }));
    let handled = false;
    act(() => {
      handled = pane.current!.merge();
    });
    await flush();
    expect(handled).toBe(true);
    expect(dialog()).toBeNull();
    expect(calls.resolve).toHaveLength(1);
    expect((calls.resolve[0] as unknown[]).slice(0, 2)).toEqual(['cr:cr-1', 'approved']);
  });

  test('M on high risk opens the confirm with the first reason; Merge then merges', async () => {
    const pane = mount({}, change({ risk: 'high', riskReasons: runsCode }));
    act(() => void pane.current!.merge());
    await flush();
    expect(calls.resolve).toHaveLength(0);
    expect(dialog()?.textContent).toContain('Merge #7?');
    expect(dialog()?.textContent).toContain('It is rated high risk: Changes code that runs.');
    act(() => dialogButton('Merge').click());
    await flush();
    expect(calls.resolve).toHaveLength(1);
    expect((calls.resolve[0] as unknown[]).slice(0, 2)).toEqual(['cr:cr-1', 'approved']);
  });

  test('Cancel merges nothing', async () => {
    const pane = mount({}, change({ risk: 'high' }));
    act(() => void pane.current!.merge());
    await flush();
    expect(dialog()?.textContent).toContain('It is rated high risk.');
    act(() => dialogButton('Cancel').click());
    await flush();
    expect(calls.resolve).toHaveLength(0);
    expect(dialog()).toBeNull();
  });

  test('the "Merge it" choice and the pill\'s Merge ask first too', async () => {
    const pane = mount({}, change({ risk: 'high', riskReasons: runsCode }));
    act(() => pane.current!.choose(0));
    await flush();
    expect(calls.resolve).toHaveLength(0);
    expect(dialog()?.textContent).toContain('It is rated high risk: Changes code that runs.');
    act(() => dialogButton('Cancel').click());
    await flush();
    act(() => pillPrimary().click());
    await flush();
    expect(calls.resolve).toHaveLength(0);
    expect(dialog()?.textContent).toContain('Merge #7?');
  });
});

describe('an unrated change and the notes of a request', () => {
  const dialog = () => document.querySelector('[role="alertdialog"]') as HTMLElement | null;

  test('M on a change not rated yet says so instead of a risk line', async () => {
    const pane = mount({}, change({ unrated: true }));
    act(() => void pane.current!.merge());
    await flush();
    expect(dialog()?.textContent).toContain('Not rated yet');
    expect(dialog()?.textContent).not.toContain('It is rated');
    expect(calls.resolve).toHaveLength(0);
  });

  test('"You asked for changes" lists the pinned notes under the request; an old request has none', () => {
    mount(
      {},
      change({
        requestedChanges: [
          { text: 'Older ask', by: 'u', at: '2026-12-01T10:00:00Z' },
          {
            text: 'Fix the dates',
            by: 'u',
            at: '2026-12-02T10:00:00Z',
            anchors: [
              { path: 'onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'Wrong start date' },
              { path: 'docs/onboarding-plan.docx', page: 2, note: 'Shorter intro' },
            ],
          },
        ],
      }),
    );
    const items = [...document.querySelectorAll('[data-testid="asked-change"]')];
    expect(items.map((li) => li.querySelector('[data-testid="asked-text"]')?.textContent)).toEqual(['Older ask', 'Fix the dates']);
    expect(items[0].querySelectorAll('[data-testid="asked-anchor"]')).toHaveLength(0);
    const anchors = [...items[1].querySelectorAll('[data-testid="asked-anchor"]')].map((a) => a.textContent);
    expect(anchors).toEqual([
      'onboarding-tasks.xlsx · Onboarding Tasks!E5Wrong start date',
      'onboarding-plan.docx · page 2Shorter intro',
    ]);
  });
});

describe('the risk menu', () => {
  const chip = () => document.querySelector('[data-testid="risk-menu"]') as HTMLElement;
  async function pick(level: string) {
    act(() => {
      chip().dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, button: 0 }) as unknown as Event);
      chip().click();
    });
    await flush();
    const row = document.querySelector(`[data-level="${level}"]`) as HTMLElement;
    act(() => row.click());
  }

  test('a medium change names why: the first reason on the chip, every reason in the menu', async () => {
    mount(
      {},
      change({
        risk: 'medium',
        riskReasons: [
          { code: 'steers_agent', count: 1, paths: ['.kortix/skills/a/SKILL.md'] },
          { code: 'large', count: 0, paths: [] },
        ],
        filesChanged: 1,
      }),
    );
    expect(chip().textContent).toContain("Medium risk•Changes an agent's instructions");
    act(() => {
      chip().dispatchEvent(new win.PointerEvent('pointerdown', { bubbles: true, button: 0 }) as unknown as Event);
      chip().click();
    });
    await flush();
    const reasons = [...document.querySelectorAll('[data-testid="risk-reasons"] li')].map((li) => li.textContent);
    expect(reasons).toEqual(["Changes an agent's instructions", 'Large change: 1 file']);
  });

  test('a lower level the server has not accepted yet does not skip the high-risk confirm', async () => {
    const pending = deferred();
    const pane = mount(
      {
        setRisk: (_item, level) => {
          calls.risk.push(level);
          return pending.promise;
        },
      },
      change({ risk: 'high' }),
    );
    await pick('medium');
    expect(chip().textContent).toContain('Medium');
    act(() => void pane.current!.merge());
    await flush();
    expect(calls.resolve).toHaveLength(0);
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('It is rated high risk.');
  });

  test('a raise shows at once and is sent', async () => {
    mount();
    expect(chip().textContent).toContain('Medium');
    await pick('high');
    expect(chip().textContent).toContain('High');
    expect(calls.risk).toEqual(['high']);
  });

  test('a refused lower puts the old level back and names the reason in a toast', async () => {
    const pending = deferred();
    mount({
      setRisk: (_item, level) => {
        calls.risk.push(level);
        return pending.promise;
      },
    });
    await pick('low');
    expect(chip().textContent).toContain('Low');
    pending.reject(apiError('CR_RISK_OVERRIDE_REFUSED', { reason: 'not_content' }));
    await flush();
    expect(chip().textContent).toContain('Medium');
    expect(toasts).toEqual([{ kind: 'info', message: 'Only a change to documents, tables or images can be lowered.' }]);
  });
});

describe('Dismiss reasons', () => {
  function form() {
    const dismissed: unknown[] = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<DismissReasonForm onDismiss={(input) => dismissed.push(input)} />));
    return dismissed;
  }
  const enterIn = (el: Element) =>
    act(() => {
      el.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event);
    });

  test('Enter with nothing picked dismisses without a reason', () => {
    const dismissed = form();
    enterIn(document.querySelector('input')!);
    expect(dismissed).toEqual([{}]);
  });

  test('a picked reason and a note go with the dismiss', async () => {
    const dismissed = form();
    act(() => (document.querySelector('[data-reason="not_my_area"]') as HTMLButtonElement).click());
    expect(document.querySelector('[data-reason="not_my_area"]')!.getAttribute('aria-pressed')).toBe('true');
    const input = document.querySelector('input') as HTMLInputElement;
    await typeInto(input, '  Docs team owns this  ');
    enterIn(input);
    expect(dismissed).toEqual([{ reason: 'not_my_area', note: 'Docs team owns this' }]);
  });

  test('a second click takes the reason back', () => {
    const dismissed = form();
    const chip = document.querySelector('[data-reason="duplicate"]') as HTMLButtonElement;
    act(() => chip.click());
    act(() => chip.click());
    act(() => (document.querySelector('[data-testid="dismiss-confirm"]') as HTMLButtonElement).click());
    expect(dismissed).toEqual([{}]);
  });
});
