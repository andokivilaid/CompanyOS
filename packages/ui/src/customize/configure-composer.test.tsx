import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

import type { PendingSessionPrompt } from '@kortix/sdk';

// KRTX-5328: a Customize "ask in chat" action opens a composer; only Send starts a session.

const win = new Window({ url: 'https://example.test/' });
const previous = new Map<string, PropertyDescriptor | undefined>();
for (const key of ['window', 'document', 'navigator', 'getComputedStyle', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'NodeFilter', 'MutationObserver', 'Event', 'CustomEvent', 'FocusEvent', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'IS_REACT_ACT_ENVIRONMENT']) {
  previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'getComputedStyle' ? win.getComputedStyle.bind(win) : Reflect.get(win, key),
  });
}

// The network boundary: creating a project session. Everything above it is real.
type CreateOptions = { create: { pending_prompt: PendingSessionPrompt }; onNavigate?: () => void; onError?: () => void };
const creates: CreateOptions[] = [];
mock.module('../internal/hooks/projects/use-new-project-session', () => ({
  useNewProjectSession: () => (opts: CreateOptions) => creates.push(opts),
}));

const { createRoot } = await import('react-dom/client');
const { placeholderRange } = await import('./configure-composer');
const { useConfigureThread } = await import('./use-configure-thread');

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = '';
  creates.length = 0;
});
afterAll(() => {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  void win.happyDOM.close();
});

const EDIT_AGENT = 'I want to update the "researcher" agent (its config lives at `agents/researcher.md`): [describe the change]. Then open a change request.';

/** One Customize entry point: a button that opens the composer for its resource. */
function EditButton({ prompt }: { prompt: string | PendingSessionPrompt }) {
  const configure = useConfigureThread('synthetic-project');
  return (
    <>
      <button type="button" id="entry" onClick={() => configure.compose(prompt)}>
        Edit
      </button>
      {configure.composer}
    </>
  );
}

async function mount(prompt: string | PendingSessionPrompt = EDIT_AGENT) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<EditButton prompt={prompt} />));
  await act(async () => document.getElementById('entry')?.click());
  // Base UI opens the popup and moves focus over a few frames.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
}

const field = () => document.querySelector('textarea');
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;

async function type(text: string) {
  const el = field();
  if (!el) throw new Error('Expected the composer field');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('placeholderRange', () => {
  test('selects the first [placeholder] of a prompt', () => {
    const [start, end] = placeholderRange(EDIT_AGENT) ?? [0, 0];
    expect(EDIT_AGENT.slice(start, end)).toBe('[describe the change]');
    expect(placeholderRange('connect [a] and [b]')).toEqual([8, 11]);
  });

  test('a prompt without one, or with an empty or line-spanning bracket, has none', () => {
    expect(placeholderRange('Delete the "x" agent.')).toBeNull();
    expect(placeholderRange('a [] b')).toBeNull();
    expect(placeholderRange('a [b\nc] d')).toBeNull();
  });
});

describe('the configure composer', () => {
  test('opening shows the request for the resource, its placeholder selected, and sends nothing', async () => {
    await mount();
    const el = field();
    expect(el?.value).toBe(EDIT_AGENT);
    expect(el?.value.slice(el.selectionStart, el.selectionEnd)).toBe('[describe the change]');
    expect(document.activeElement).toBe(el);
    expect(creates).toEqual([]);
  });

  test('a request without a placeholder puts the caret at its end', async () => {
    await mount('Delete the "researcher" agent.');
    const el = field();
    expect(el).not.toBeNull();
    expect(el?.selectionStart).toBe(el?.value.length);
    expect(el?.selectionEnd).toBe(el?.value.length);
  });

  test('Cancel closes it without a session; reopening starts from the request again', async () => {
    await mount();
    await type('I want to update the "researcher" agent: half typed');
    await act(async () => button('Cancel')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(field()).toBeNull();
    expect(creates).toEqual([]);

    await act(async () => document.getElementById('entry')?.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(field()?.value).toBe(EDIT_AGENT);
    expect(creates).toEqual([]);
  });

  test('Send starts one session with the edited request, keeping the agent the entry point picked', async () => {
    await mount({ text: 'Fix the manifest: [what to fix]', agent: 'kortix', model: null, variant: null });
    await type('Fix the manifest: drop the unknown key');
    await act(async () => button('Send')?.click());
    expect(creates.map((c) => c.create.pending_prompt)).toEqual([
      { text: 'Fix the manifest: drop the unknown key', agent: 'kortix', model: null, variant: null },
    ]);
    // A second click while the session is minted creates nothing more.
    await act(async () => button('Send')?.click());
    expect(creates).toHaveLength(1);
  });

  test('Enter sends, Shift+Enter does not, and an empty request cannot be sent', async () => {
    await mount();
    const el = field();
    if (!el) throw new Error('Expected the composer field');
    await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true })));
    expect(creates).toEqual([]);
    await type('   ');
    expect(button('Send')?.disabled).toBe(true);
    await type('I want to update the "researcher" agent: rename it');
    await act(async () => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(creates.map((c) => c.create.pending_prompt.text)).toEqual(['I want to update the "researcher" agent: rename it']);
  });

  test('a failed create keeps the edited request open, ready to send again', async () => {
    await mount();
    await type('I want to update the "researcher" agent: rename it');
    await act(async () => button('Send')?.click());
    await act(async () => creates[0]?.onError?.());
    expect(field()?.value).toBe('I want to update the "researcher" agent: rename it');
    expect(button('Send')?.disabled).toBe(false);
    await act(async () => creates[0]?.onNavigate?.());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(field()).toBeNull();
  });
});
