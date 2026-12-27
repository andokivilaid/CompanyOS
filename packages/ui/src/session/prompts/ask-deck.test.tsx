import type { ComponentProps } from 'react';
import type { SessionAsk, SessionAskAnswer } from '@kortix/sdk';
import { afterEach, describe, expect, jest, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Window } from 'happy-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
// The deck card listens for its keys on `window`.
const win = new Window();
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;

/** Every answer the deck sends, after its Undo window or on leaving the page. */
const sent: { askId: string; answer: SessionAskAnswer }[] = [];
const undoMessages: string[] = [];
const undoAction: { current?: () => void } = {};
let asks: SessionAsk[] = [];

const realSdk = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...realSdk,
  useSessionAsks: () => ({ data: { asks, total: asks.length }, isLoading: false, isError: false, refetch: async () => undefined }),
  useAnswerSessionAsk: () => ({
    mutateAsync: async (variables: { askId: string; answer: SessionAskAnswer }) => {
      sent.push(variables);
      return { ok: true, delivery: 'message' };
    },
  }),
}));
const realToast = await import('../../primitives/toast');
mock.module('../../primitives/toast', () => ({
  ...realToast,
  undoToast: (message: string, options: { onUndo: () => void }) => {
    undoMessages.push(message);
    undoAction.current = options.onUndo;
  },
}));

const { useProjectContext } = await import('../../files/project/context');
mock.module('../../files/project/hooks/use-binary-blob', () => ({
  binaryBlobKeys: {},
  useBinaryBlob: (path: string) => {
    const project = useProjectContext();
    return path === 'missing.png'
      ? { error: '404' }
      : { blobUrl: `blob:${project?.projectId}/${project?.ref}/${path}` };
  },
}));

const { AskDeck } = await import('./ask-deck');

const accessAsk = {
  id: 'access:a1',
  kind: 'access',
  session_id: 'session-my-kortix',
  surface_session_id: 'session-my-kortix',
  request_id: 'a1',
  title: 'A colleague for "Invoice check" needs connector gmail and secret STRIPE_KEY',
  asked_at: '2026-11-09T10:00:00.000Z',
  expires_at: '2026-11-10T10:00:00.000Z',
  access: { colleague: 'Invoice check', connectors: ['gmail'], secrets: ['STRIPE_KEY'] },
} as SessionAsk;

const questionAsk = {
  id: 'question:q1',
  kind: 'question',
  session_id: 'session-q',
  surface_session_id: 'session-q',
  request_id: 'q1',
  title: 'Which report should I prepare?',
  asked_at: '2026-11-09T09:00:00.000Z',
  expires_at: null,
  question: {
    questions: [{ question: 'Which report should I prepare?', header: 'Report', options: [{ label: 'Weekly' }, { label: 'Monthly' }] }],
  },
} as SessionAsk;

function text(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(text).join('');
}

async function mountDeck(props: Omit<ComponentProps<typeof AskDeck>, 'projectId'> = {}): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <QueryClientProvider client={new QueryClient()}>
        <AskDeck projectId="project-1" {...props} />
      </QueryClientProvider>,
    );
  });
  return renderer;
}

afterEach(() => {
  sent.length = 0;
  undoMessages.length = 0;
  undoAction.current = undefined;
  asks = [];
});

describe('AskDeck access asks', () => {
  for (const [label, decision, toast] of [['Allow', 'allow', 'Allowed'], ['Deny', 'deny', 'Denied']] as const) {
    test(`${label} draws the access card and sends { decision: '${decision}' }, never a permission reply`, async () => {
      asks = [accessAsk];
      const renderer = await mountDeck();
      const card = text(renderer.root);
      expect(card).toContain('My Kortix asks to give a colleague access');
      expect(card).toContain('Invoice check');
      expect(card).toContain('gmail');
      expect(card).toContain('STRIPE_KEY');
      // Not the permission card: no "Allow once" / "Allow for session".
      expect(card).not.toContain('Allow once');

      const choice = renderer.root.findAllByType('button').find((node) => text(node) === label);
      if (!choice) throw new Error(`Missing ${label}`);
      await act(async () => {
        choice.props.onClick();
      });
      expect(undoMessages).toEqual([toast]);
      // Leaving the deck sends what waits for its Undo window.
      await act(async () => renderer.unmount());
      expect(sent).toEqual([{ askId: 'access:a1', answer: { decision } }]);
    });
  }

  test('a kind the deck does not know is left out, not drawn as an empty card', async () => {
    asks = [{ ...accessAsk, id: 'future:f1', kind: 'future' } as unknown as SessionAsk];
    const renderer = await mountDeck();
    expect(text(renderer.root)).toContain('Nothing waits on you');
    await act(async () => renderer.unmount());
  });
});

describe('AskDeck question asks', () => {
  test('visual alternatives keep their revisions and keyboard answers even if a preview fails', async () => {
    await import('../../workspace/review/work-preview');
    const first = 'a'.repeat(40);
    const second = 'b'.repeat(40);
    asks = [{
      ...questionAsk,
      question: { questions: [{
        header: 'Layout',
        question: 'Which layout?',
        options: [
          { label: 'Columns', preview: { path: 'layout.png', ref: first } },
          { label: 'Rows', preview: { path: 'layout.png', ref: second } },
          { label: 'Grid', preview: { path: 'missing.png', ref: second } },
        ],
      }] },
    }];
    const renderer = await mountDeck();
    try {
      expect(renderer.root.findAllByType('img').map((node) => node.props.src)).toEqual([
        `blob:project-1/${first}/layout.png`,
        `blob:project-1/${second}/layout.png`,
      ]);
      expect(text(renderer.root)).toContain('This version couldn’t load.');
      expect(sent).toEqual([]);
      const card = renderer.root.find((node) => node.type === 'div' && !!node.props.onKeyDown && 'aria-busy' in node.props);
      await act(async () => card.props.onKeyDown({ target: { tagName: 'BUTTON' }, key: '2', preventDefault() {} }));
    } finally {
      await act(async () => renderer.unmount());
    }
    expect(sent).toEqual([{ askId: questionAsk.id, answer: { answers: [['Rows']] } }]);
  });

  test('a plain date question has no preview and accepts a typed answer', async () => {
    asks = [{ ...questionAsk, question: { questions: [{ header: 'Date', question: 'Which date?', options: [] }] } }];
    const renderer = await mountDeck();
    expect(renderer.root.findAllByType('img')).toHaveLength(0);
    const input = renderer.root.findByType('input');
    await act(async () => input.props.onChange({ target: { value: '2027-01-01' } }));
    const submit = renderer.root.findAllByType('button').find((node) => text(node) === 'Submit answer');
    await act(async () => submit?.props.onClick());
    await act(async () => renderer.unmount());
    expect(sent).toEqual([{ askId: questionAsk.id, answer: { answers: [['2027-01-01']] } }]);
  });

  test('draw the session question card: its own answer row and Submit, no second answer box or Yes/No keys', async () => {
    asks = [questionAsk];
    const renderer = await mountDeck();
    try {
      expect(renderer.root.findAll((node) => node.type === 'input' && node.props['aria-label'] === 'Custom answer')).toHaveLength(1);
      expect(renderer.root.findAllByType('button').some((node) => text(node) === 'Submit answer')).toBe(true);
      expect(renderer.root.findAllByType('textarea')).toHaveLength(0);
      // The deck's swipe keys decide a yes/no card; a question needs a chosen answer.
      expect(text(renderer.root)).not.toContain('→');
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  test('an answer typed in the card is sent as the answer after the Undo window', async () => {
    asks = [questionAsk];
    const renderer = await mountDeck();
    const input = renderer.root.find((node) => node.type === 'input' && node.props['aria-label'] === 'Custom answer');
    await act(async () => input.props.onChange({ target: { value: 'Quarterly' } }));
    const submit = renderer.root.findAllByType('button').find((node) => text(node) === 'Submit answer');
    if (!submit) throw new Error('Missing Submit answer');
    await act(async () => submit.props.onClick());
    expect(undoMessages).toEqual(['Answer sent']);
    await act(async () => renderer.unmount());
    expect(sent).toEqual([{ askId: questionAsk.id, answer: { answers: [['Quarterly']] } }]);
  });

  test('a picked option is sent once; the arrow keys never dismiss a question', async () => {
    asks = [questionAsk];
    const renderer = await mountDeck();
    await act(async () => {
      win.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    });
    expect(undoMessages).toEqual([]);
    const monthly = renderer.root.findAllByType('button').find((node) => text(node).includes('Monthly'));
    if (!monthly) throw new Error('Missing Monthly');
    await act(async () => monthly.props.onClick());
    await act(async () => renderer.unmount());
    expect(sent).toEqual([{ askId: questionAsk.id, answer: { answers: [['Monthly']] } }]);
  });

  test('Next moves an unanswered question back, so the ask behind it stays reachable', async () => {
    asks = [questionAsk, accessAsk];
    const renderer = await mountDeck();
    try {
      const next = renderer.root.findAllByType('button').find((node) => text(node).startsWith('Next'));
      if (!next) throw new Error('Missing Next');
      await act(async () => next.props.onClick());
      expect(text(renderer.root)).toContain('Invoice check');
      expect(sent).toEqual([]);
    } finally {
      await act(async () => renderer.unmount());
    }
  });
});

test('selecting an inbox ask opens its card instead of the oldest card', async () => {
  asks = [accessAsk, {
    ...accessAsk,
    id: 'access:a2',
    asked_at: '2026-11-09T11:00:00.000Z',
    access: { colleague: 'Report check', connectors: [], secrets: [] },
  }];
  const renderer = await mountDeck({ selectedAskId: 'access:a2' });
  try {
    expect(text(renderer.root)).toContain('Report check');
    expect(text(renderer.root)).not.toContain('Invoice check');
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('an ask card copies the Review link of the ask on show', async () => {
  asks = [accessAsk, questionAsk];
  const copied: string[] = [];
  Object.defineProperty(win.navigator, 'clipboard', {
    value: { writeText: async (link: string) => void copied.push(link) },
    configurable: true,
  });
  const renderer = await mountDeck({ selectedAskId: questionAsk.id });
  try {
    const copy = renderer.root.find((node) => node.type === 'button' && node.props['aria-label'] === 'Copy link');
    // The button sits in a tooltip trigger, which reads the click's native event.
    await act(async () => copy.props.onClick({ nativeEvent: new win.MouseEvent('click') }));
    expect(copied).toEqual([`${win.location.origin}/workspaces/project-1/review?${new URLSearchParams({ id: questionAsk.id })}`]);
  } finally {
    await act(async () => renderer.unmount());
  }
});

describe('a Review link names one exact ask', () => {
  const decisionButtons = (renderer: ReactTestRenderer) =>
    renderer.root.findAllByType('button').map(text).filter((label) => label === 'Allow' || label === 'Deny');

  test('a link to an ask that is gone shows it is unavailable, never another ask', async () => {
    asks = [accessAsk];
    const current: { id?: string | null } = {};
    let cleared = 0;
    const renderer = await mountDeck({
      selectedAskId: 'question:already-resolved',
      onCurrentAskChange: (id) => { current.id = id; },
      onClearSelection: () => { cleared += 1; },
    });
    try {
      expect(text(renderer.root)).toContain('This request is no longer open');
      expect(text(renderer.root)).not.toContain('Invoice check');
      expect(decisionButtons(renderer)).toEqual([]);
      expect(current.id).toBe(null);
      const showAll = renderer.root.findAllByType('button').find((node) => text(node) === 'Show what waits on you');
      if (!showAll) throw new Error('Missing Show what waits on you');
      await act(async () => showAll.props.onClick());
      expect(cleared).toBe(1);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  test('the linked ask answered elsewhere (gone on a poll) turns unavailable, not into the next ask', async () => {
    const secondAsk = { ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z', access: { colleague: 'Report check', connectors: [], secrets: [] } } as SessionAsk;
    asks = [accessAsk, secondAsk];
    const client = new QueryClient();
    const tree = () => (
      <QueryClientProvider client={client}>
        <AskDeck projectId="project-1" selectedAskId="access:a2" />
      </QueryClientProvider>
    );
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(tree()); });
    try {
      expect(text(renderer.root)).toContain('Report check');
      asks = [accessAsk];
      await act(async () => renderer.update(tree()));
      expect(text(renderer.root)).toContain('This request is no longer open');
      expect(text(renderer.root)).not.toContain('Invoice check');
      expect(decisionButtons(renderer)).toEqual([]);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  test('deciding the linked ask here moves on to the next card, not to unavailable', async () => {
    const secondAsk = { ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z', access: { colleague: 'Report check', connectors: [], secrets: [] } } as SessionAsk;
    asks = [accessAsk, secondAsk];
    // The host clears the link a beat later; until then the deck still gets the decided id.
    const renderer = await mountDeck({ selectedAskId: 'access:a2', onClearSelection: () => undefined });
    try {
      const allow = renderer.root.findAllByType('button').find((node) => text(node) === 'Allow');
      if (!allow) throw new Error('Missing Allow');
      await act(async () => allow.props.onClick());
      expect(text(renderer.root)).toContain('Invoice check');
      expect(text(renderer.root)).not.toContain('This request is no longer open');
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  test('a host that keeps the link after a decision shows the linked ask is no longer open', async () => {
    const secondAsk = { ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z', access: { colleague: 'Report check', connectors: [], secrets: [] } } as SessionAsk;
    asks = [accessAsk, secondAsk];
    // No `onClearSelection`: the link stays on the decided ask.
    const renderer = await mountDeck({ selectedAskId: 'access:a2' });
    try {
      const allow = renderer.root.findAllByType('button').find((node) => text(node) === 'Allow');
      if (!allow) throw new Error('Missing Allow');
      await act(async () => allow.props.onClick());
      expect(text(renderer.root)).toContain('This request is no longer open');
      expect(decisionButtons(renderer)).toEqual([]);
    } finally {
      await act(async () => renderer.unmount());
    }
  });

  test('reopening the link of an ask decided here shows it is unavailable, not the next ask', async () => {
    const secondAsk = { ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z', access: { colleague: 'Report check', connectors: [], secrets: [] } } as SessionAsk;
    asks = [accessAsk, secondAsk];
    const client = new QueryClient();
    const tree = (selectedAskId: string | null) => (
      <QueryClientProvider client={client}>
        <AskDeck projectId="project-1" selectedAskId={selectedAskId} onClearSelection={() => undefined} />
      </QueryClientProvider>
    );
    let renderer!: ReactTestRenderer;
    jest.useFakeTimers();
    await act(async () => { renderer = create(tree('access:a2')); });
    try {
      const allow = renderer.root.findAllByType('button').find((node) => text(node) === 'Allow');
      if (!allow) throw new Error('Missing Allow');
      await act(async () => allow.props.onClick());
      // The Undo window passes: the answer is sent.
      await act(async () => {
        jest.advanceTimersByTime(5_000);
      });
      expect(sent).toEqual([{ askId: 'access:a2', answer: { decision: 'allow' } }]);
      // The host cleared the link, then a poll no longer lists the decided ask.
      await act(async () => renderer.update(tree(null)));
      asks = [accessAsk];
      await act(async () => renderer.update(tree(null)));
      expect(text(renderer.root)).toContain('Invoice check');
      // The same link, opened again in the same Review page.
      await act(async () => renderer.update(tree('access:a2')));
      expect(text(renderer.root)).toContain('This request is no longer open');
      expect(text(renderer.root)).not.toContain('Invoice check');
      expect(decisionButtons(renderer)).toEqual([]);
    } finally {
      jest.useRealTimers();
      await act(async () => renderer.unmount());
    }
  });
});

test('a staged answer hides its inbox row until Undo restores it', async () => {
  asks = [accessAsk];
  let hidden: ReadonlySet<string> = new Set();
  const renderer = await mountDeck({ onHiddenAskIdsChange: (ids) => { hidden = ids; } });
  try {
    const allow = renderer.root.findAllByType('button').find((node) => text(node) === 'Allow');
    if (!allow) throw new Error('Missing Allow');
    await act(async () => allow.props.onClick());
    expect(hidden.has(accessAsk.id)).toBe(true);
    expect(text(renderer.root)).not.toContain('Invoice check');
    await act(async () => undoAction.current?.());
    expect(hidden.has(accessAsk.id)).toBe(false);
    expect(text(renderer.root)).toContain('Invoice check');
    expect(sent).toEqual([]);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('the inbox highlight follows the default card and Skip', async () => {
  asks = [accessAsk, {
    ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z',
    access: { colleague: 'Report check', connectors: [], secrets: [] },
  }];
  const current: { id?: string | null } = {};
  const renderer = await mountDeck({ onCurrentAskChange: (id) => { current.id = id; } });
  try {
    expect(current.id).toBe(accessAsk.id);
    const skip = renderer.root.findAllByType('button').find((node) => text(node).startsWith('Skip'));
    if (!skip) throw new Error('Missing Skip');
    await act(async () => skip.props.onClick());
    expect(current.id).toBe('access:a2');
    expect(text(renderer.root)).toContain('Report check');
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('a filtered-out Review link cannot substitute another question', async () => {
  asks = [accessAsk, {
    ...accessAsk,
    id: 'access:a2',
    access: { colleague: 'Report check', connectors: [], secrets: [] },
  }];
  const renderer = await mountDeck({ selectedAskId: accessAsk.id, visibleAskIds: ['access:a2'] });
  try {
    expect(text(renderer.root)).toContain('This request is no longer open');
    expect(text(renderer.root)).not.toContain('Report check');
    expect(text(renderer.root)).not.toContain('Invoice check');
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('an empty Review search leaves no actionable question', async () => {
  asks = [accessAsk];
  const renderer = await mountDeck({ visibleAskIds: [], empty: null });
  try {
    expect(renderer.toJSON()).toBeNull();
  } finally {
    await act(async () => renderer.unmount());
  }
});

describe('the yes / no keys', () => {
  const secondAsk = { ...accessAsk, id: 'access:a2', asked_at: '2026-11-09T11:00:00.000Z' } as SessionAsk;
  const press = (key: string, init: { repeat?: boolean } = {}, handled = false) =>
    act(async () => {
      const event = new win.KeyboardEvent('keydown', { key, cancelable: true, ...init });
      if (handled) event.preventDefault();
      win.dispatchEvent(event);
    });

  test('an ask opened from the list leaves the arrows to the list; Y and N decide it', async () => {
    asks = [accessAsk, secondAsk];
    const renderer = await mountDeck({ selectedAskId: 'access:a2' });
    expect(text(renderer.root)).not.toContain('→');
    await press('ArrowRight');
    await press('ArrowLeft');
    expect(undoMessages).toEqual([]);
    await press('y');
    expect(undoMessages).toEqual(['Allowed']);
    await act(async () => renderer.unmount());
  });

  test('the deck on its own keeps its arrows', async () => {
    asks = [accessAsk];
    const renderer = await mountDeck();
    expect(text(renderer.root)).toContain('→');
    await press('ArrowRight');
    expect(undoMessages).toEqual(['Allowed']);
    await act(async () => renderer.unmount());
  });

  test('a held key, a key already handled, and a key under an open menu or dialog decide nothing', async () => {
    asks = [accessAsk, secondAsk];
    const renderer = await mountDeck();
    await press('ArrowRight', { repeat: true });
    await press('y', { repeat: true });
    await press('y', {}, true);
    for (const role of ['menu', 'dialog']) {
      const layer = win.document.createElement('div');
      layer.setAttribute('role', role);
      layer.setAttribute('data-state', 'open');
      win.document.body.append(layer);
      await press('y');
      await press('n');
      layer.remove();
    }
    expect(undoMessages).toEqual([]);
    await act(async () => renderer.unmount());
  });

  test('the host can turn the keys off while its list is in select mode', async () => {
    asks = [accessAsk];
    const renderer = await mountDeck({ selectedAskId: accessAsk.id, keysOff: true });
    await press('y');
    expect(undoMessages).toEqual([]);
    await act(async () => renderer.unmount());
  });
});
