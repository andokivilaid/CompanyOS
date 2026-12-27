import { expect, mock, test } from 'bun:test';
import type { ApiReviewWork, ReviewWorkAction } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';

const win = new Window();
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  KeyboardEvent: win.KeyboardEvent,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});
win.HTMLElement.prototype.getBoundingClientRect = () => new win.DOMRect(0, 0, 1200, 900);
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');

const sdk = await import('@kortix/sdk');
const actions: ReviewWorkAction[] = [];
const at = '2026-12-01T12:00:00Z';
mock.module('@kortix/sdk', () => ({
  ...sdk,
  actReviewItem: async (_project: string, _id: string, action: ReviewWorkAction) => {
    actions.push(action);
    return {
      metadata: {
        work: {
          events: [
            {
              id: action.key,
              revision: action.revision,
              kind: action.verdict,
              at,
              actor_id: 'reviewer',
            },
          ],
        },
      },
    };
  },
}));
mock.module('../../files/project/hooks/use-binary-blob', () => ({
  useBinaryBlob: () => ({ blobUrl: 'blob:video' }),
  binaryBlobKeys: {},
}));
const { WorkReview } = await import('./work-review');

function version(revision: number): ApiReviewWork {
  const events = Array.from({ length: revision }, (_, i) => ({
    id: String(i + 1),
    revision: i + 1,
    kind: 'submitted' as const,
    at,
    actor_id: 'creator',
    files: [{ path: 'clip.mp4', ref: String(i + 1).repeat(40) }],
  }));
  return {
    revision,
    events,
    files: events.at(-1)!.files,
    reviewer_id: 'reviewer',
    can_act: true,
    next: 'Tell the agent.',
  };
}

test('the current preview gates approval, timestamps feedback, and keeps a replacement read-only until opened', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const qc = new QueryClient();
  let navigation = 0;
  const render = (work: ApiReviewWork, status: 'needs_you' | 'waiting' = 'needs_you', activityTarget?: HTMLElement) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <IntlTestProvider>
            <TestUiHost viewerId="reviewer">
              <WorkReview
                projectId="project"
                onPrev={() => navigation--}
                onNext={() => navigation++}
                work={work}
                activityTarget={activityTarget}
                item={{
                  project: 'Project',
                  actor: { name: 'Editor', initials: 'E' },
                  primaryAction: 'Approve',
                  id: 'out',
                  title: 'Clip',
                  status,
                  kind: 'output',
                  createdAt: at,
                  summary: '',
                  risk: 'none',
                  agent: 'Editor',
                  source: 'agent',
                  detail: { work, artifactKind: 'page', artifactLabel: 'Clip', note: '' },
                }}
              />
            </TestUiHost>
          </IntlTestProvider>
        </QueryClientProvider>,
      ),
    );
  const button = (name: string) =>
    Array.from(host.querySelectorAll('button')).find((el) => el.textContent === name);
  const play = async (seconds: number) => {
    const player = Array.from(host.querySelectorAll('video')).at(-1)!;
    player.currentTime = seconds;
    await act(async () => {
      player.dispatchEvent(new win.Event('loadedmetadata') as unknown as Event);
    });
  };
  try {
    await render({ ...version(1), can_act: false, can_takeover: true }, 'waiting');
    expect(button('Take over review')).toBeDefined();
    expect(button('Approve v1')).toBeUndefined();
    await render({ ...version(1), can_act: false }, 'waiting');
    expect(button('Take over review')).toBeUndefined();
    await render(version(1));
    expect(button('Approve v1')?.disabled).toBe(true);
    expect(host.querySelector('[data-testid="pill-primary"]')).toBe(button('Approve v1')!);
    expect(button('Merge')).toBeUndefined();
    const step = (direction: string) => host.querySelector<HTMLButtonElement>(`[data-testid="pill-${direction}"]`)!;
    step('next').click();
    expect(navigation).toBe(1);
    step('prev').click();
    expect(navigation).toBe(0);
    expect(host.querySelector('[title="clip.mp4"] svg')).toBeTruthy();
    expect(host.querySelector('[data-testid="work-activity"]')).toBeTruthy();
    await play(4.5);
    expect(button('Approve v1')?.disabled).toBe(false);
    await act(async () => button('Request changes')!.click());
    expect(host.querySelector('input')?.value).toBe('00:04');
    const box = host.querySelector('textarea')!;
    const key = Object.keys(box).find((k) => k.startsWith('__reactProps'))!;
    const props = (box as unknown as Record<string, { onChange: (e: unknown) => void }>)[key];
    await act(async () => props.onChange({ target: { value: 'Trim the opening' } }));
    await act(async () => button('Request changes')!.click());
    expect(actions[0]).toMatchObject({
      revision: 1,
      verdict: 'changes',
      feedback: 'Trim the opening',
      anchor: { path: 'clip.mp4', ms: 4500 },
    });
    expect(button('Approve v1')).toBeUndefined();
    const replacement = version(2);
    replacement.events.splice(1, 0, {
      id: 'note', actor_id: 'reviewer', at, kind: 'changes', revision: 1,
      feedback: 'Trim the opening', anchor: { path: 'clip.mp4', ms: 9000 },
    });
    await render(replacement);
    expect(button('Approve v2')).toBeUndefined();
    await act(async () => button('Open latest version (v2)')!.click());
    // With no other member the reviewer is still a menu: an agent can take the review.
    expect(Array.from(host.querySelectorAll('button[aria-haspopup="menu"]')).some((el) => /Reviewer.*You/.test(el.textContent ?? ''))).toBe(true);
    const feedback = host.querySelector('[data-testid="prior-feedback"]');
    expect(feedback?.textContent).toContain('Trim the opening');
    expect(feedback?.textContent).toContain('00:09');
    // Beside the work, the activity says it once: the quote above the work goes.
    const side = document.createElement('div');
    await render(replacement, 'needs_you', side);
    expect(side.querySelector('[data-testid="work-activity"]')?.textContent).toContain('Trim the opening');
    expect(host.querySelector('[data-testid="work-activity"], [data-testid="prior-feedback"]')).toBeNull();
    await render(replacement);
    expect(button('Approve v2')?.disabled).toBe(true);
    await act(async () => button('Compare')!.click());
    expect(host.querySelectorAll('video').length).toBe(2);
    await play(9);
    await act(async () => button('Ask agent')!.click());
    expect(host.querySelector('input')?.value).toBe('00:09');
    await act(async () => button('Cancel')!.click());
    await act(async () => button('Approve v2')!.click());
    expect(actions[1]).toMatchObject({ revision: 2, verdict: 'approve' });
    expect(actions[1].key).not.toBe(actions[0].key);
    // The bar says what was decided, and still leads to the next review.
    expect(host.querySelector('[data-testid="pill-outcome"]')?.textContent).toBe('Version approved.');
    step('next').click();
    expect(navigation).toBe(1);
  } finally {
    act(() => root.unmount());
    qc.clear();
    host.remove();
  }
});

test('only the reviewer is offered to send an answer again, and only when it never arrived', async () => {
  const { WorkActivity } = await import('./work-activity');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let again = 0;
  const offered = async (viewerId: string, delivery: 'failed' | 'pending' | 'sent') => {
    const base = version(1);
    const work = { ...base, events: [...base.events, { id: 'v', revision: 1, kind: 'changes' as const, at, actor_id: 'reviewer', feedback: 'Shorter', delivery }] };
    await act(async () =>
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <IntlTestProvider>
            <TestUiHost viewerId={viewerId}>
              <WorkActivity work={work} agent="Editor" viewing={1} onOpen={() => {}} onResend={() => again++} describe={() => ''} />
            </TestUiHost>
          </IntlTestProvider>
        </QueryClientProvider>,
      ),
    );
    return Array.from(host.querySelectorAll('button')).find((el) => el.textContent === 'Send again');
  };
  try {
    expect(await offered('reviewer', 'sent')).toBeUndefined();
    expect(await offered('reviewer', 'pending')).toBeUndefined();
    expect(await offered('somebody-else', 'failed')).toBeUndefined();
    const button = await offered('reviewer', 'failed');
    await act(async () => button!.click());
    expect(again).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
