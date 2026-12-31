import { beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';
import { readFileSync } from 'node:fs';

// A change's "What changed" (web parity): each `path: description` line is a
// file row; a tap previews the file at the change's head, a deleted file opens
// its diff; "What was checked" lists the agent's checks.
// Real: the body, the SDK types and `change-outputs`. Every other import is a stub.

const source = readFileSync(`${import.meta.dir}/ReviewItemBody.tsx`, 'utf8');
const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
const Empty = () => null;
let rows: Record<string, any> = {};
let texts: string[] = [];

const fakes: Record<string, Record<string, unknown>> = {
  'react-native': { View: host('View') },
  'react-i18next': {
    useTranslation: () => ({
      t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${JSON.stringify(values)}` : key),
    }),
  },
  '@/components/kortix/settings-list': {
    SettingsGroup: host('Group'),
    // The Files group's diff rows carry +/− as `value`; output rows do not.
    SettingsRow: (props: any) => {
      if (props.value === undefined) rows[props.label] = props;
      return null;
    },
  },
  '@/components/markdown/markdown-text': {
    MarkdownText: ({ children }: any) => {
      texts.push(String(children));
      return null;
    },
  },
  '@/lib/utils/theme': {
    THEME: {
      light: { foreground: 'fg', mutedForeground: 'muted', muted: 'muted-bg' },
      dark: { foreground: 'fg-dark', mutedForeground: 'muted-dark', muted: 'muted-bg-dark' },
    },
  },
  '@/components/ui/text': {
    Text: ({ children }: any) => {
      texts.push(String(children));
      return null;
    },
  },
  // The agent's report renders as markdown: the stub records its source text.
  '@/components/kortix/selectable-markdown': {
    SelectableMarkdownText: ({ children }: any) => {
      texts.push(String(children));
      return null;
    },
  },
  '@/lib/review/review-detail': {
    splitFilePath: (path: string) => {
      const slash = path.lastIndexOf('/');
      return slash === -1 ? { name: path, dir: '' } : { name: path.slice(slash + 1), dir: path.slice(0, slash) };
    },
  },
  '@/lib/markdown/safe-link': { isSafeExternalLink: (href: unknown) => typeof href === 'string' && href.startsWith('https://') },
  '@/lib/utils/open-link': { openExternalLink: () => {} },
  '@/components/diff/PatchDiffView': { fileStatusMeta: () => ({ icon: Empty, color: 'x' }) },
};
const real = new Set(['react', '@kortix/sdk', '@/lib/review/change-outputs', '@/lib/review/review-v2']);
const stubs: Record<string, Record<string, unknown>> = {};
for (const [, names, name] of source.matchAll(/import\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/gs)) {
  if (real.has(name)) continue;
  const values = (stubs[name] ??= { ...fakes[name] });
  for (const item of names.split(',')) {
    const key = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0];
    if (key && !(key in values)) values[key] = Empty;
  }
}
for (const [name, values] of Object.entries(stubs)) mock.module(name, () => values);

let ReviewBody: typeof import('./ReviewItemBody').ReviewBody;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ReviewBody = (await import('./ReviewItemBody')).ReviewBody;
});

function change(detail: Record<string, unknown>) {
  return {
    id: 'cr:1',
    kind: 'change',
    title: 'Onboarding pack',
    status: 'needs_you',
    detail: {
      crId: 'cr-1',
      number: 4,
      whatChanged: [],
      impact: '',
      verification: [],
      advanced: { headRef: 'h', baseRef: 'main', headSha: 's', baseSha: 'b', additions: 0, deletions: 0, files: [], mergeMode: 'merge' },
      ...detail,
    },
  } as any;
}

function render(item: any, diffFiles: { path: string; status: string }[]) {
  rows = {};
  texts = [];
  const calls = { preview: [] as string[], diff: [] as string[] };
  act(() => {
    create(
      <ReviewBody
        projectId="p"
        item={item}
        onAnswer={() => {}}
        actionable
        diff={{ files: diffFiles.map((f) => ({ ...f, additions: 1, deletions: 0 })) } as any}
        diffLoading={false}
        diffFailed={false}
        onRetryDiff={() => {}}
        onOpenFile={(path) => calls.diff.push(path)}
        onPreviewOutput={(path) => calls.preview.push(path)}
        isDark={false}
      />,
    );
  });
  return calls;
}

describe('What changed', () => {
  test('a reported file row previews the diff file at the head; a deleted one opens its diff', () => {
    const calls = render(
      change({
        whatChanged: ['plan.docx: The onboarding plan', 'Tidied the folders', 'old/notes.md: removed'],
        checked: ['Opened the plan in Word'],
        verification: [{ label: 'Links resolve', tone: 'success' }],
      }),
      [
        { path: 'people/plan.docx', status: 'added' },
        { path: 'old/notes.md', status: 'deleted' },
      ],
    );
    expect(rows['plan.docx'].description).toBe('The onboarding plan');
    rows['plan.docx'].onPress();
    expect(calls.preview).toEqual(['people/plan.docx']);
    rows['notes.md'].onPress();
    expect(calls.diff).toContain('old/notes.md');
    expect(texts).toContain('Tidied the folders');
    expect(texts).toContain('Opened the plan in Word');
    expect(texts).toContain('Links resolve');
    expect(texts).toContain('review.outputs.checked');
  });

  test('with nothing reported, the files the change adds are the rows', () => {
    render(change({ whatChanged: ['#4 · h → main'] }), [
      { path: 'deck/pitch.pptx', status: 'added' },
      { path: 'src/app.ts', status: 'modified' },
    ]);
    expect(Object.keys(rows)).toContain('pitch.pptx');
    expect(Object.keys(rows)).not.toContain('app.ts');
    expect(texts).not.toContain('#4 · h → main');
  });
});

describe('Requested changes', () => {
  test('lists the notes pinned on a request under its text; an old request has none', () => {
    render(
      change({
        requestedChanges: [
          { text: 'Older ask' },
          {
            text: 'Fix the dates',
            anchors: [
              { path: 'onboarding-tasks.xlsx', sheet: 'Onboarding Tasks', cell: 'E5', note: 'Wrong start date' },
              { path: 'docs/onboarding-plan.docx', page: 2, note: 'Shorter intro' },
            ],
          },
        ],
      }),
      [],
    );
    const at = (text: string) => texts.indexOf(text);
    expect(at('Older ask')).toBeGreaterThan(-1);
    expect(texts[at('Older ask') + 1]).toBe('Fix the dates');
    expect(texts.slice(at('Fix the dates') + 1, at('Fix the dates') + 5)).toEqual([
      'onboarding-tasks.xlsx · Onboarding Tasks!E5',
      'Wrong start date',
      'onboarding-plan.docx · review.v2.askedAnchor.page {"n":2}',
      'Shorter intro',
    ]);
  });
});
