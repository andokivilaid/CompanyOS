import type { ChangeRequest } from '@kortix/sdk';
import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

// The card's data: the request, its diff and merge preview, set per test.
let cr: Partial<ChangeRequest> = {};
let canMerge = true;
let conflicts: string[] = [];

// What the card asks of each read: whether its request polls, whether its diff and preview load.
let asked: { poll?: boolean; diff?: boolean; preview?: boolean } = {};

mock.module('../../files/project/hooks/use-change-requests', () => ({
  useChangeRequest: (_crId: string, options?: { poll?: boolean }) => {
    asked.poll = options?.poll;
    return { data: { change_request: cr } };
  },
  useChangeRequestDiff: (_crId: string, _headRef?: string, options?: { enabled?: boolean }) => {
    asked.diff = options?.enabled;
    return { data: { files_changed: 2, additions: 5, deletions: 1 } };
  },
  useChangeRequestMergePreview: (_crId: string, enabled?: boolean) => {
    asked.preview = enabled;
    return { data: { is_up_to_date: false, can_merge: canMerge, conflicts } };
  },
  useMergeChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useCloseChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useReopenChangeRequest: () => ({ isPending: false, mutate: () => {} }),
}));
// The viewer may do every review action here: permissions are not under test.
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCans: (_projectId: string, actions: readonly string[]) =>
    Object.fromEntries(actions.map((action) => [action, { allowed: true, reason: null, isLoading: false, isError: false }])),
}));
// Review's merge toast (failure wording, Undo): not under test here.
mock.module('../../files/project/merge-feedback', () => ({
  FAILURE_TOAST_MS: 8000,
  useMergeFeedback: () => ({ report: () => {} }),
  useUndoMerge: () => () => {},
}));
let recovered: Array<{ target: { originSessionId?: string | null }; blocker: unknown }> = [];
mock.module('../../files/project/hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({
    startRecovery: (target: { originSessionId?: string | null }, blocker: unknown) => void recovered.push({ target, blocker }),
    startingCrId: null,
  }),
}));

const { ChangeRequestLinkCard } = await import('./change-request-link-card');
const { useChangeRequestDecision } = await import('./use-change-request-decision');

function render(
  status: ChangeRequest['status'],
  opts: { conflicts?: string[]; extra?: Partial<ChangeRequest> } = {},
) {
  cr = {
    cr_id: 'cr-synthetic-1',
    number: 7,
    title: 'Add notes file',
    status,
    base_ref: 'main',
    created_at: new Date().toISOString(),
    ...opts.extra,
  };
  conflicts = opts.conflicts ?? [];
  canMerge = conflicts.length === 0;
  return renderToStaticMarkup(<ChangeRequestLinkCard projectId="synthetic-project" crId="cr-synthetic-1" />);
}

/** The state chip: the first rounded-full span, its classes and its text. */
function chip(markup: string): { className: string; text: string } {
  const match = markup.match(/<span class="([^"]*rounded-full[^"]*)">(.*?)<\/span>/);
  if (!match) throw new Error('state chip not rendered');
  return { className: match[1], text: match[2].replace(/<[^>]+>/g, '') };
}

// KRTX-5400: a merged request read as an error because its chip was purple.
describe('ChangeRequestLinkCard state chip', () => {
  test('merged reads as success: the green tint, the word Merged, and the title still opens the request', () => {
    const markup = render('merged');
    const { className, text } = chip(markup);
    expect(className).toContain('bg-kortix-green/15');
    expect(className).toContain('text-kortix-green/85');
    expect(className).not.toMatch(/kortix-(purple|red)/);
    expect(text).toBe('Merged');
    expect(markup).toContain('href="/workspaces/synthetic-project/review?id=cr:cr-synthetic-1"');
  });

  test('the other states keep their own tones and words', () => {
    expect(chip(render('open'))).toEqual({ className: expect.stringContaining('bg-kortix-green/15'), text: 'Open' });
    expect(chip(render('open', { conflicts: ['a.md'] })).className).toContain('bg-kortix-orange/15');
    expect(chip(render('closed'))).toEqual({ className: expect.stringContaining('bg-muted'), text: 'Closed' });
  });
});

describe('ChangeRequestLinkCard while the server still merges', () => {
  test('its button says "Merging…" and is disabled; without it, Merge is offered', () => {
    const button = (markup: string) => markup.match(/<button[^>]*>(?:(?!<\/button>).)*Merg(?:e|ing…)<\/button>/)?.[0] ?? '';
    const running = button(render('open', { extra: { merging: true } }));
    expect(running).toContain('Merging…');
    expect(running).toContain('disabled=""');
    const idle = button(render('open'));
    expect(idle).toContain('Merge<');
    expect(idle).not.toContain('disabled=""');
  });
});

// Config Volume P1.8: the card reads `merge_mode`, `auto_merge` and `revert`.
describe('ChangeRequestLinkCard auto-merge and revert', () => {
  const autoMerge = (
    status: 'held' | 'checking',
    reason: string | null,
    over: { code?: string | null; retryable?: boolean } = {},
  ) => ({
    status,
    code: status === 'held' ? 'CR_AUTOMERGE_NOT_PERMITTED' : null,
    reason,
    agent: 'kortix',
    head_commit_sha: null,
    checked_at: '2026-12-04T08:01:00.000Z',
    ...over,
  });

  test('a request auto-merge merged reads "Merged automatically"', () => {
    expect(chip(render('merged', { extra: { merge_mode: 'auto' } })).text).toBe('Merged automatically');
  });

  test('a reverted request reads "Reverted" and names the revert commit', () => {
    const markup = render('merged', {
      extra: {
        merge_mode: 'auto',
        revert: { commit_sha: '9f8e7d6c5b4a3210', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
      },
    });
    expect(chip(markup)).toEqual({ className: expect.stringContaining('bg-muted'), text: 'Reverted' });
    expect(markup).toContain('Reverted in commit 9f8e7d6.');
  });

  test('a held request shows the reason; a request a run checks now reads "Checking"', () => {
    const held = render('open', { extra: { auto_merge: autoMerge('held', 'The agent may not merge configuration changes.') } });
    expect(held).toContain('Waits for a person to review and merge it. The agent may not merge configuration changes.');
    expect(chip(render('open', { extra: { auto_merge: autoMerge('checking', null) } })).text).toBe('Checking');
  });

  test('a held request says what happens next, in the CLI\'s words', () => {
    const retry = render('open', { extra: { auto_merge: autoMerge('held', 'The check could not run.', { retryable: true }) } });
    expect(retry).toContain('Not merged yet. It is checked again on the next push. The check could not run.');
    const fix = render('open', { extra: { auto_merge: autoMerge('held', 'kortix.yaml does not parse.', { code: 'MANIFEST_INVALID' }) } });
    expect(fix).toContain('Not merged. Fix it and push: the push checks it again. kortix.yaml does not parse.');
  });

  test('"Checking" has the neutral tint every other surface gives it', () => {
    expect(chip(render('open', { extra: { auto_merge: autoMerge('checking', null) } })).className).toContain('bg-muted');
  });
});

// A transcript can hold dozens of these cards. Each one that polls its request costs the
// API a read a minute, so only a card near the screen polls, and a card loads its diff
// and merge preview once it first comes near.
describe('ChangeRequestLinkCard reads only near the screen', () => {
  test('a card not yet near the screen does not poll and loads no diff or preview', () => {
    const io = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class {
      observe() {}
      disconnect() {}
    } as unknown as typeof IntersectionObserver;
    try {
      asked = {};
      render('open');
      expect(asked).toEqual({ poll: false, diff: false, preview: false });
    } finally {
      globalThis.IntersectionObserver = io;
    }
  });

  test('without IntersectionObserver a card polls and loads as before', () => {
    expect(typeof IntersectionObserver).toBe('undefined');
    asked = {};
    render('open');
    expect(asked).toEqual({ poll: true, diff: true, preview: true });
    asked = {};
    render('merged');
    expect(asked).toEqual({ poll: true, diff: true, preview: false });
  });
});

test('Resolve conflict goes to the session that proposed the change, not to a new one', () => {
  recovered = [];
  let resolve = () => {};
  function Probe() {
    resolve = useChangeRequestDecision({ projectId: 'synthetic-project', crId: 'cr-synthetic-1', undoAction: () => ({ label: '', onClick: () => {} }) }).onResolve;
    return null;
  }
  render('open', { conflicts: ['skills/notes/SKILL.md'], extra: { origin_session_id: 'session-origin', head_ref: 'held:session-origin' } });
  renderToStaticMarkup(<Probe />);
  resolve();
  expect(recovered).toEqual([
    {
      target: expect.objectContaining({ headRef: 'held:session-origin', originSessionId: 'session-origin' }),
      blocker: { kind: 'merge_conflict', conflicts: ['skills/notes/SKILL.md'] },
    },
  ]);
});
