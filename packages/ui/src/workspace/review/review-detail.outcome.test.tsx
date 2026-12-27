import { expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { qk } from '@kortix/sdk/react';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlTestProvider } from '../../test-utils/intl';
import { TestUiHost } from '../../test-utils/ui-host';
import type { ReviewActions } from './review-detail';
import { ProjectFilesProvider } from '../../files/project/context';
import { changeRequestKeys } from '../../internal/lib/change-request-keys';
import type { ReviewItem } from './types';

const win = new Window({ url: 'https://workspace.example.test/' });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  MutationObserver: win.MutationObserver,
  getComputedStyle: win.getComputedStyle.bind(win),
  requestAnimationFrame: win.requestAnimationFrame.bind(win),
  cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  ShadowRoot: win.ShadowRoot,
  // A menu row dispatches its select event: it must be the DOM's own class.
  Event: win.Event,
  CustomEvent: win.CustomEvent,
});
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
globalThis.ResizeObserver = class {
  observe() {}
  disconnect() {}
  unobserve() {}
} as typeof ResizeObserver;
const { ReviewDetail } = await import('./review-detail');

type Change = Extract<ReviewItem, { kind: 'change' }>;

const change = (status: ReviewItem['status'], risk: ReviewItem['risk'], extra: Record<string, unknown> = {}): Change =>
  ({
    id: 'cr:cr-7',
    kind: 'change',
    status,
    risk,
    title: 'Add yearly billing',
    summary: '',
    agent: 'Growth agent',
    project: 'Synthetic',
    createdAt: '2026-11-30T00:00:00Z',
    primaryAction: 'Merge',
    secondaryAction: 'Ask for changes',
    detail: {
      crId: 'cr-7',
      number: 7,
      whatChanged: ['Adds a yearly toggle'],
      impact: '',
      verification: [],
      requestedChanges: [],
      riskReasons: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
      ...extra,
    },
  }) as unknown as Change;

function actions(over: Partial<ReviewActions> = {}): ReviewActions {
  return { resolve: () => undefined, decideAction: () => undefined, allows: () => true, connected: true, ...over };
}

async function mount(item: ReviewItem, acts: ReviewActions, projectId = 'p1', record?: Record<string, unknown>) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // Review outcomes (flag review_outcome) is on: the artifact pane beside a change is part of it.
  qc.setQueryData(qk.project.summary(projectId), { project_id: projectId, experimental: { review_outcome: true } });
  if (record) {
    qc.setQueryData(changeRequestKeys.detail(projectId, String(record.cr_id)), { change_request: record });
    // The merge check this page read while the change was open and in conflict.
    qc.setQueryData(changeRequestKeys.preview(projectId, String(record.cr_id)), { is_up_to_date: false, can_merge: false, conflicts: ['src/a.ts'] });
  }
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <IntlTestProvider>
          <TestUiHost>
            <ProjectFilesProvider value={{ projectId, ref: '', defaultBranch: 'main' }}>
              <ReviewDetail item={item} actions={acts} onBack={() => undefined} onResolved={() => undefined} />
            </ProjectFilesProvider>
          </TestUiHost>
        </IntlTestProvider>
      </QueryClientProvider>,
    ),
  );
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      window.localStorage.clear();
    },
  };
}

const openDetails = (host: HTMLElement) => act(async () => (host.querySelector('[data-testid="change-details"]') as HTMLElement).click());

const buttons = (host: HTMLElement) => [...host.querySelectorAll('button')].map((b) => b.textContent?.trim());

test('a change with no session and no branch still has a ⋯ menu: Copy link', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      advanced: { headRef: '', baseRef: '', headSha: '', baseSha: '', additions: 0, deletions: 0, files: [], mergeMode: 'merge' },
    }),
    actions({ allows: (_item, verdict) => verdict !== 'dismiss' }),
  );
  try {
    expect(host.querySelector('[data-testid="change-overflow"]')).not.toBeNull();
  } finally {
    unmount();
  }
});

test('parseOutcomeLine reads a path and its note, and leaves a sentence alone', async () => {
  const { parseOutcomeLine } = await import('./review-detail');
  expect(parseOutcomeLine('docs/plan.md: The plan')).toEqual({ path: 'docs/plan.md', description: 'The plan' });
  expect(parseOutcomeLine('`index.html`: Landing page')).toEqual({ path: 'index.html', description: 'Landing page' });
  expect(parseOutcomeLine('- out/a.pdf')).toEqual({ path: 'out/a.pdf' });
  expect(parseOutcomeLine('New page community/board.md: purpose, members')).toEqual({
    path: 'community/board.md',
    description: 'New page · purpose, members',
  });
  expect(parseOutcomeLine('Format script in package.json')).toEqual({
    path: 'package.json',
    description: 'Format script in package.json',
  });
  expect(parseOutcomeLine('Note: nothing else changed')).toBeNull();
  expect(parseOutcomeLine('Adds a yearly toggle')).toBeNull();
  expect(parseOutcomeLine('Bumped the plan to v2.0')).toBeNull();
  expect(parseOutcomeLine('See https://example.test: docs')).toBeNull();
});

test('a reverted merge reads "Reverted" in its status, with no note repeating it', async () => {
  const { host, unmount } = await mount(change('approved', 'low', { revertedAt: '2026-12-01T10:00:00Z' }), actions({}));
  try {
    const status = host.querySelector('[data-testid="change-status"]')!;
    expect(status.getAttribute('data-status')).toBe('undone');
    expect(status.textContent).toBe('Reverted');
    expect(host.querySelector('[data-testid="merge-note"]')).toBeNull();
  } finally {
    unmount();
  }
});

test('the risk glyph reads like a priority: dashes, one or two of three bars, a red square for high', async () => {
  const { RiskSignal } = await import('../../files/project/components/risk-badge');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlTestProvider>
        {(['none', 'low', 'medium', 'high'] as const).map((level) => (
          <RiskSignal key={level} risk={level} pending small />
        ))}
        <RiskSignal risk="high" pending={false} small />
      </IntlTestProvider>,
    ),
  );
  try {
    const glyph = (level: string) => host.querySelectorAll(`[data-risk-glyph="${level}"]`)[0]!;
    // Not rated: three dashes on one line, muted.
    const dashes = [...glyph('none').querySelectorAll('rect')];
    expect(dashes).toHaveLength(3);
    expect(new Set(dashes.map((d) => d.getAttribute('y')))).toEqual(new Set(['7.25']));
    expect(glyph('none').querySelector('svg')?.getAttribute('class')).toContain('text-muted-foreground');
    // Low and medium: three ascending bars, one or two filled, in ink.
    expect(glyph('low').querySelectorAll('rect')).toHaveLength(3);
    expect(glyph('low').querySelectorAll('rect[data-filled]')).toHaveLength(1);
    expect(glyph('medium').querySelectorAll('rect[data-filled]')).toHaveLength(2);
    expect(glyph('medium').querySelector('svg')?.getAttribute('class')).toContain('text-foreground');
    const heights = [...glyph('medium').querySelectorAll('rect')].map((r) => Number(r.getAttribute('height')));
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    // High: one rounded square with "!", the only colour.
    const high = glyph('high');
    // The "!" is a hole, so no theme can paint it the square's own colour.
    expect(high.querySelector('path')?.getAttribute('fill-rule')).toBe('evenodd');
    expect(high.querySelector('svg')?.getAttribute('class')).toContain('text-kortix-red');
    expect(high.getAttribute('aria-label')).toBe('High risk');
    // A settled change draws it muted.
    const settled = host.querySelectorAll('[data-risk-glyph="high"]')[1]!;
    expect(settled.querySelector('svg')?.getAttribute('class')).toContain('text-muted-foreground');
  } finally {
    act(() => root.unmount());
  }
});

test('the state is a tinted badge once a change is not simply open; an open one shows none', async () => {
  const cases = [
    [change('approved', 'low'), 'merged', 'Merged'],
    [change('dismissed', 'low'), 'dismissed', 'Dismissed'],
    [change('approved', 'low', { revertedAt: '2026-12-01T10:00:00Z' }), 'undone', 'Reverted'],
  ] as const;
  for (const [item, state, label] of cases) {
    const { host, unmount } = await mount(item, actions({}));
    try {
      const row = host.querySelector('[data-pane-part="properties"]')!;
      const status = row.querySelector('[data-testid="change-status"]')!;
      expect(status.getAttribute('data-status')).toBe(state);
      expect(status.textContent).toBe(label);
      expect(status.querySelector('svg')).not.toBeNull();
      // The status is a read-only badge: a tint and a 1px inset edge, no shadow.
      expect(status.getAttribute('class')).toContain('shadow-[inset_0_0_0_1px_var(--border)]');
      expect(status.getAttribute('class')).toMatch(/bg-(kortix-blue|kortix-green|muted)/);
      // Every other property stays an icon and a word, with no pill.
      const props = [...row.children].filter((el) => el !== status);
      for (const el of props) {
        expect(el.querySelector('[data-slot="badge"]')).toBeNull();
        expect(el.outerHTML).not.toContain('ring-1');
        expect(el.outerHTML).not.toContain('border');
      }
    } finally {
      unmount();
    }
  }
  const { host, unmount } = await mount(change('needs_you', 'medium'), actions());
  try {
    expect(host.querySelector('[data-testid="change-status"]')).toBeNull();
    expect(host.querySelector('[data-testid="risk-badge"]')?.textContent).toBe('Medium risk');
  } finally {
    unmount();
  }
});

test('the branch and the commit wait behind Details, closed at first', async () => {
  const head = 'kortix/session-3f2b9c1e-8a77-4c1d-9e0f-2b6a1c9d7e55';
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      advanced: { headRef: head, baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' },
    }),
    actions({ allows: (_item, verdict) => verdict !== 'dismiss' }),
  );
  try {
    expect(host.textContent).not.toContain(head);
    expect(host.querySelector('[data-pane-part="details"]')).toBeNull();
    await openDetails(host);
    expect(host.querySelector('[data-testid="change-refs"]')?.textContent).toContain(`${head} → main`);
    expect(host.querySelector('[data-testid="change-counts"]')).not.toBeNull();
  } finally {
    unmount();
  }
});

test('the time property carries the full timestamp in the reader\'s zone', async () => {
  const { formatFullTimestamp } = await import('./review-detail');
  expect(formatFullTimestamp('2026-12-01T08:32:00Z', 'en-GB', 'Asia/Kolkata')).toBe('1 Dec 2026, 14:02 UTC+5:30');
  expect(formatFullTimestamp('not a date')).toBeNull();
  const { host, unmount } = await mount(change('needs_you', 'low'), actions());
  try {
    const time = host.querySelector<HTMLElement>('[data-testid="change-time"]')!;
    expect(time.tagName).toBe('TIME');
    expect(time.getAttribute('datetime')).toBe('2026-11-30T00:00:00Z');
    await act(async () => {
      time.dispatchEvent(new win.FocusEvent('focus', { bubbles: false }) as unknown as Event);
      time.dispatchEvent(new win.FocusEvent('focusin', { bubbles: true }) as unknown as Event);
    });
    const tip = document.body.querySelector('[data-slot="tooltip-content"]');
    expect(tip?.textContent).toBe(formatFullTimestamp('2026-11-30T00:00:00Z') ?? 'invalid');
  } finally {
    unmount();
  }
});


const files = (...paths: string[]) =>
  paths.map((path) => ({ path, status: 'added' as const, additions: 10, deletions: 0 }));
const withFiles = (list: ReturnType<typeof files>, extra: Record<string, unknown> = {}) => ({
  advanced: { headRef: 'h', baseRef: 'main', headSha: 'abc', baseSha: '', additions: 0, deletions: 0, files: list, mergeMode: 'merge' },
  ...extra,
});
const pill = (host: HTMLElement) => host.querySelector('[data-testid="pill-primary"]')?.textContent ?? null;
const shape = (host: HTMLElement) => host.querySelector('[data-output-shape]')?.getAttribute('data-output-shape') ?? null;

test('the page reads title, who and when, one sentence, the output, then a closed Details', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      outcomeSummary: 'The pricing page offers yearly billing',
      checked: ['Page builds'],
      verification: [
        { label: 'Lint passed', tone: 'success' },
        { label: 'The tests did not run', tone: 'warning' },
      ],
      ...withFiles(files('docs/pricing.pdf')),
    }),
    actions(),
  );
  try {
    expect(host.querySelector('h1')?.textContent).toBe('Add yearly billing');
    const crumb = host.querySelector('[data-testid="pane-crumb"]')!.textContent;
    expect(crumb).toBe('Review/#7Add yearly billing');
    const order = [...host.querySelectorAll('[data-pane-part]')].map((el) => el.getAttribute('data-pane-part'));
    // What the agent checked stays off the page; a warning still shows.
    expect(order).toEqual(['message', 'warnings', 'pill']);
    expect(host.textContent).not.toContain('Page builds');
    expect(host.textContent).not.toContain('Lint passed');
    expect(host.querySelector('[data-pane-part="warnings"]')?.textContent).toBe('The tests did not run');
    const message = host.querySelector('[data-pane-part="message"]')!;
    expect(host.querySelector('article')?.textContent).toContain('Growth agent');
    expect(host.querySelector('[data-testid="change-details"]')?.getAttribute('aria-expanded')).toBe('false');
    // Low risk is not worth a word on the page.
    expect(host.querySelector('[data-testid="risk-badge"]')).toBeNull();
    expect(host.textContent).not.toContain('Adds a yearly toggle');
    // A plain ready change has no question line: the pill already says Merge.
    expect(host.querySelector('[data-testid="change-question"]')).toBeNull();
    expect(message.textContent).toContain('The pricing page offers yearly billing');
    // The one verb is in the pill; the header holds no verdict.
    expect(pill(host)).toBe('Merge');
    expect([...host.querySelectorAll('header button')].some((b) => b.textContent === 'Merge')).toBe(false);
  } finally {
    unmount();
  }
});

test('the question and the pill follow the state: conflicts, nothing to merge, revising, merged', async () => {
  const cases: [Change, string, string | null][] = [
    // No change request id: the item's own conflict list stands (no live merge check).
    [change('needs_you', 'low', { crId: undefined, conflicts: ['src/a.ts', 'src/b.ts'] }), 'Someone changed the same files. Fix that first?', 'Fix conflicts'],
    [change('waiting', 'low'), 'Growth agent is making your changes.', null],
    [change('approved', 'low'), 'Merged into your workspace.', null],
    [change('dismissed', 'low'), 'Dismissed. The work is kept.', null],
  ];
  for (const [item, question, verb] of cases) {
    const { host, unmount } = await mount(item, actions());
    try {
      expect(host.querySelector('[data-testid="change-question"]')?.textContent).toBe(question);
      expect(pill(host)).toBe(verb);
    } finally {
      unmount();
    }
  }
  // A change waiting on the agent opens its session from the pill.
  const opened: string[] = [];
  const { host, unmount } = await mount(
    { ...change('waiting', 'low'), sessionId: 's-9' } as Change,
    actions({ openSession: (id) => void opened.push(id) }),
  );
  try {
    expect(pill(host)).toBe('Open session');
    act(() => (host.querySelector('[data-testid="pill-primary"]') as HTMLButtonElement).click());
    expect(opened).toEqual(['s-9']);
  } finally {
    unmount();
  }
});

test('conflicting files are listed behind Details, and Fix conflicts starts the recovery', async () => {
  const recovered: string[][] = [];
  const { host, unmount } = await mount(
    change('needs_you', 'low', { crId: undefined, conflicts: ['src/billing/charge.ts'] }),
    actions({ recoverChange: (_item, conflicts) => void recovered.push(conflicts) }),
  );
  try {
    expect(host.textContent).not.toContain('src/billing/charge.ts');
    await openDetails(host);
    expect(host.querySelector('[data-pane-part="conflicts"]')?.textContent).toContain('src/billing/charge.ts');
    act(() => (host.querySelector('[data-testid="pill-primary"]') as HTMLButtonElement).click());
    expect(recovered).toEqual([['src/billing/charge.ts']]);
  } finally {
    unmount();
  }
});

test('Dismiss is an icon in the pill, not in the ⋯ menu, and resolves the change', async () => {
  const resolved: unknown[][] = [];
  const { host, unmount } = await mount(
    { ...change('needs_you', 'low'), sessionId: 's-1' } as Change,
    actions({ resolve: (...args) => void resolved.push(args), openSession: () => undefined }),
  );
  try {
    const dismiss = host.querySelector('[data-testid="action-pill"] [data-testid="change-dismiss"]') as HTMLButtonElement;
    expect(dismiss.getAttribute('aria-label')).toBe('Dismiss');
    act(() => dismiss.click());
    expect(resolved).toEqual([['cr:cr-7', 'dismissed']]);
  } finally {
    unmount();
  }
});

test('the output block takes the shape of what the change made', async () => {
  const many = Array.from({ length: 120 }, (_, i) => `photos/sku-${i}.webp`);
  const cases: [ReturnType<typeof files>, string | null][] = [
    [[], null],
    [files('out/menu.pdf'), 'single'],
    [files('docs/onboarding.md'), 'single'],
    [files('site/dashboard.html'), 'single'],
    [files('a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'), 'images'],
    [files('launch.mp4', 'captions.srt'), 'video'],
    // Code is not a picture: it waits behind Details.
    [files('src/auth/session.ts'), null],
    [files(...Array.from({ length: 12 }, (_, i) => `src/billing/f${i}.ts`)), null],
    [files(...many), 'many'],
    [files('menu.pdf', 'menu.html', 'build_menu.py'), 'mixed'],
  ];
  for (const [list, expected] of cases) {
    const { host, unmount } = await mount(change('needs_you', 'low', withFiles(list)), actions());
    try {
      expect(shape(host)).toBe(expected);
    } finally {
      unmount();
    }
  }
});

test('one document is shown large, with its name and an Expand button', async () => {
  const { host, unmount } = await mount(change('needs_you', 'low', withFiles(files('out/menu.pdf'))), actions());
  try {
    const hero = host.querySelector('[data-output-hero="out/menu.pdf"]')!;
    expect(hero.querySelector('figcaption')?.textContent).toContain('menu.pdf');
    expect(hero.querySelector('figcaption')?.textContent).toContain('PDF');
    expect(hero.querySelector('[data-output-expand]')?.getAttribute('aria-label')).toBe('Preview menu.pdf');
  } finally {
    unmount();
  }
});

test('six images show three tiles and "+3 more"', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low', withFiles(files('a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'))),
    actions(),
  );
  try {
    expect(host.querySelectorAll('[data-output-tiles] [data-output-file]')).toHaveLength(3);
    expect(host.querySelector('[data-output-more]')?.textContent).toBe('+3 more');
  } finally {
    unmount();
  }
});

test('a large code change is summed up: risky files first with why, the rest by folder, collapsed', async () => {
  const list = [
    ...files(...Array.from({ length: 6 }, (_, i) => `src/billing/f${i}.ts`)),
    ...files(...Array.from({ length: 4 }, (_, i) => `tests/t${i}.test.ts`)),
  ];
  const { host, unmount } = await mount(
    change('needs_you', 'high', {
      ...withFiles(list),
      riskReasons: [{ code: 'runs_code', count: 1, paths: ['src/billing/f0.ts'] }],
    }),
    actions(),
  );
  try {
    await openDetails(host);
    const summary = host.querySelector('[data-output-shape="code-large"]')!;
    expect(summary.textContent).toContain('10 files');
    expect(summary.textContent).toContain('Read first');
    expect(summary.textContent).toContain('Changes code that runs');
    const folders = [...summary.querySelectorAll('[data-output-folder]')].map((el) => el.getAttribute('data-output-folder'));
    expect(folders).toEqual(['src/', 'tests/']);
    const toggle = summary.querySelector('[data-output-folder="src/"] button') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  } finally {
    unmount();
  }
});

test('thousands of outputs are counted by kind with Browse all, never listed', async () => {
  const many = Array.from({ length: 2418 }, (_, i) => `photos/sku-${i}.webp`);
  const { host, unmount } = await mount(
    change('needs_you', 'low', withFiles(files(...many, 'manifest.csv'))),
    actions(),
  );
  try {
    const block = host.querySelector('[data-output-shape="many"]')!;
    expect(block.textContent).toContain('Images');
    expect(block.textContent).toContain('2,418');
    expect(buttons(host)).toContain('Browse all 2,419');
    expect(host.querySelectorAll('[data-output-file]').length).toBe(0);
  } finally {
    unmount();
  }
});

test('different outputs show the main one large and the rest as a short list', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'medium', {
      ...withFiles(files('menu.html', 'build_menu.py', 'menu.pdf')),
      riskReasons: [{ code: 'runs_code', count: 1, paths: ['build_menu.py'] }],
    }),
    actions(),
  );
  try {
    expect(host.querySelector('[data-output-hero]')?.getAttribute('data-output-hero')).toBe('menu.pdf');
    const block = host.querySelector('[data-output-shape="mixed"]')!;
    expect(block.textContent).toContain('1 more');
    const rows = [...block.querySelectorAll('[data-output-file]')].map((el) => el.getAttribute('data-output-file'));
    // The script is not something to look at: it is in the diff behind Details.
    expect(rows).toEqual(['menu.html']);
  } finally {
    unmount();
  }
});

test('asked changes read as earlier rounds of the same change', async () => {
  const { host, unmount } = await mount(
    change('needs_you', 'low', {
      requestedChanges: [{ text: 'Use £ signs on every price', at: '2026-11-29T00:00:00Z' }],
    }),
    actions(),
  );
  try {
    const rounds = host.querySelector('[data-pane-part="rounds"]')!;
    expect(rounds.textContent).toContain('You asked for changes');
    expect(rounds.textContent).toContain('“Use £ signs on every price”');
    expect(host.querySelector('article')?.textContent).toContain('Round 2');
  } finally {
    unmount();
  }
});

test('a workspace artifact gets its own pane and the change stays reachable', async () => {
  const project = '00000000-0000-4000-8000-000000000001';
  const previewUrl = `https://workspace.example.test/workspaces/${project}/artifacts/00000000-0000-4000-8000-000000000002`;
  const { host, unmount } = await mount(change('needs_you', 'low', { previewUrl }), actions(), project);
  try {
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[0]?.textContent).toBe('Changes');
    expect(host.textContent).not.toContain('workspace.example.test');
    await act(async () => tabs[0]!.click());
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(pill(host)).toBe('Merge');
  } finally {
    unmount();
  }
});

test('an external URL with an artifact path stays a link', async () => {
  const project = '00000000-0000-4000-8000-000000000001';
  const previewUrl = `https://external.example.test/workspaces/${project}/artifacts/00000000-0000-4000-8000-000000000002`;
  const { host, unmount } = await mount(change('needs_you', 'low', { previewUrl }), actions(), project);
  try {
    expect(host.querySelector('a')?.href).toBe(previewUrl);
    expect(host.querySelector('[role="tab"]')).toBeNull();
  } finally {
    unmount();
  }
});

test('an output whose link is a workspace artifact shows it in place, with its own words in the first tab', async () => {
  const project = '00000000-0000-4000-8000-000000000001';
  const previewUrl = `https://workspace.example.test/workspaces/${project}/artifacts/00000000-0000-4000-8000-000000000002`;
  const output = {
    ...change('needs_you', 'none'),
    id: 'rv-1',
    kind: 'output',
    detail: { artifactKind: 'page', artifactLabel: '', note: 'The page is ready', previewUrl },
  } as unknown as ReviewItem;
  const { host, unmount } = await mount(output, actions(), project);
  try {
    const tabs = host.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs[0]?.textContent).toBe('About');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('a[target="_blank"]')).toBeNull();
  } finally {
    unmount();
  }
});

const HELD_REFS = { headRef: 'held:11111111-2222-4333-8444-555555555555', baseRef: 'main', headSha: '', baseSha: '', additions: 3, deletions: 1, files: [], mergeMode: 'merge' };

test('a held config change names no internal reference and waits for no risk rating: Kortix does not rate it', async () => {
  const { host, unmount } = await mount(change('needs_you', 'medium', { riskReasons: undefined, advanced: HELD_REFS }), actions({ setRisk: async () => undefined }));
  try {
    expect(host.textContent).not.toContain('Checking risk');
    await openDetails(host);
    expect(host.querySelector('[data-testid="change-refs"]')).toBeNull();
    expect(host.textContent).not.toContain('held:');
    expect(host.querySelector('[data-testid="risk-badge"]')).toBeNull();
  } finally {
    unmount();
  }
  // A git change still says its rating is on the way.
  const git = await mount(change('needs_you', 'medium', { riskReasons: undefined }), actions());
  try {
    expect(git.host.textContent).toContain('Checking risk');
  } finally {
    git.unmount();
  }
});

test('a change the agent replaced links to its replacement instead of asking for a fix', async () => {
  const closed = change('dismissed', 'low', { advanced: HELD_REFS });
  const { host, unmount } = await mount(closed, actions(), 'p1', {
    cr_id: 'cr-7', number: 7, status: 'closed', head_ref: HELD_REFS.headRef, metadata: {}, superseded_by: { cr_id: 'cr-9', number: 9 },
  });
  try {
    const link = host.querySelector('[data-testid="change-question"] a');
    expect(link?.textContent).toBe('Replaced by #9');
    expect(link?.getAttribute('href')).toContain('id=cr%3Acr-9');
    expect(pill(host)).toBeNull();
    // Replaced, not rejected; and the conflict it had is over.
    expect(host.querySelector('[data-testid="change-status"]')).toBeNull();
    await openDetails(host);
    expect(host.querySelector('[data-pane-part="conflicts"]')).toBeNull();
  } finally {
    unmount();
  }
});
