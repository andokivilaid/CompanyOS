import type { ChangeRequest } from '@kortix/sdk';
import { describe, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// The docked card's data, set per test: the request's risk, its preview, what the viewer may do.
let stored: Partial<ChangeRequest> = {};
let conflicts: string[] = [];
let denied: string[] = [];
let probing = false;

mock.module('../../files/project/hooks/use-change-requests', () => ({
  useChangeRequest: () => ({ data: { change_request: stored } }),
  useChangeRequestDiff: () => ({ data: { files_changed: 2, additions: 5, deletions: 1 } }),
  useChangeRequestMergePreview: () => ({
    data: { is_up_to_date: false, can_merge: conflicts.length === 0, conflicts },
  }),
  useMergeChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useCloseChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useReopenChangeRequest: () => ({ isPending: false, mutate: () => {} }),
  useRequestChangesOnChangeRequest: () => ({ isPending: false, mutate: () => {} }),
}));
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCans: (_projectId: string, actions: readonly string[]) =>
    Object.fromEntries(
      actions.map((action) => [action, { allowed: !probing && !denied.includes(action), isLoading: probing }]),
    ),
}));
mock.module('../../files/project/merge-feedback', () => ({
  FAILURE_TOAST_MS: 8000,
  useMergeFeedback: () => ({ report: () => {} }),
  useUndoMerge: () => ({ undoAction: () => ({ label: 'Undo', onClick: () => {} }), confirm: null }),
}));
mock.module('../../files/project/hooks/use-change-request-recovery', () => ({
  useChangeRequestRecovery: () => ({ startRecovery: () => {}, startingCrId: null }),
}));

const { UndoMergeHost } = await import('./session-change-request-prompt');
const { SessionReviewPrompt } = await import('./session-review-prompt');
const { changeRequestsAwaitingPerson } = await import('../outcomes/change-requests-awaiting-person');

const request = (over: Partial<ChangeRequest> = {}) =>
  ({
    cr_id: 'cr-1',
    number: 7,
    title: 'Add notes file',
    status: 'open',
    base_ref: 'main',
    origin_session_id: 'ses-1',
    created_at: '2026-12-01T00:00:00Z',
    metadata: {},
    ...over,
  }) as ChangeRequest;

function render(
  requests: ChangeRequest[],
  over: { conflicts?: string[]; denied?: string[]; probing?: boolean } = {},
): string {
  stored = requests[0]!;
  conflicts = over.conflicts ?? [];
  denied = over.denied ?? [];
  probing = over.probing ?? false;
  return renderToStaticMarkup(
    <UndoMergeHost>
      <SessionReviewPrompt projectId="proj-1" outputs={[]} requests={requests} onOpenChange={() => {}} onHide={() => {}} />
    </UndoMergeHost>,
  );
}

/** The labels of the enabled text buttons in the card. */
const buttons = (markup: string) =>
  [...markup.matchAll(/<button(?![^>]*\sdisabled="")[^>]*>(.*?)<\/button>/g)]
    .map((match) => match[1]!.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean);

describe('changeRequestsAwaitingPerson', () => {
  test('keeps this session’s open requests, newest first', () => {
    const list = [
      request({ cr_id: 'old' }),
      request({ cr_id: 'new', created_at: '2026-12-02T00:00:00Z' }),
      request({ cr_id: 'merged', status: 'merged' }),
      request({ cr_id: 'closed', status: 'closed' }),
      request({ cr_id: 'other', origin_session_id: 'ses-2' }),
      request({ cr_id: 'checking', auto_merge: { status: 'checking' } as ChangeRequest['auto_merge'] }),
      request({ cr_id: 'held', created_at: '2026-11-30T00:00:00Z', auto_merge: { status: 'held' } as ChangeRequest['auto_merge'] }),
    ];
    expect(changeRequestsAwaitingPerson(list, 'ses-1').map((cr) => cr.cr_id)).toEqual(['new', 'old', 'held']);
    expect(changeRequestsAwaitingPerson(list, undefined)).toEqual([]);
  });
});

describe('the change request that waits', () => {
  test('asks for approval with the title, the agent’s summary and the decisions', () => {
    const markup = render([request({ metadata: { outcome: { summary: 'Adds a notes file for the team.' } } })]);
    expect(markup).toContain('Approve this change?');
    expect(markup).toContain('Adds a notes file for the team.');
    expect(markup).toContain('2 files');
    const labels = buttons(markup);
    for (const label of ['Add notes file', 'Ask for changes', 'Merge']) expect(labels).toContain(label);
    expect(markup).not.toContain('1 of ');
    expect(markup).toContain('Ready for review');
  });

  test('several requests step one at a time', () => {
    expect(render([request(), request({ cr_id: 'cr-2' })])).toContain('1 of 2');
  });

  test('conflicts offer to resolve them instead of Merge', () => {
    const labels = buttons(render([request()], { conflicts: ['a.md'] }));
    expect(labels).toContain('Resolve conflict');
    expect(labels).not.toContain('Merge');
  });

  test('a viewer who may not decide sees who it waits for, once that is known', () => {
    const none = ['project.write', 'project.gitops.merge', 'project.review.act'];
    const markup = render([request()], { denied: none });
    expect(markup).toContain('Waiting for someone who can merge in this workspace.');
    expect(buttons(markup)).not.toContain('Merge');
    expect(render([request()], { probing: true })).not.toContain('Waiting for someone');
  });
});

test('a newer request never takes the place of the one on screen; a settled one gives way', async () => {
  const window = new Window();
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const host = document.createElement('div');
  const root = createRoot(host);
  const show = (requests: ChangeRequest[]) =>
    act(async () =>
      root.render(
        <UndoMergeHost>
          <SessionReviewPrompt projectId="proj-1" outputs={[]} requests={requests} onOpenChange={() => {}} onHide={() => {}} />
        </UndoMergeHost>,
      ),
    );
  const shown = () => host.querySelector('[data-cr-id]')?.getAttribute('data-cr-id');

  await show([request({ cr_id: 'first' })]);
  await show([request({ cr_id: 'newer' }), request({ cr_id: 'first' })]);
  expect(shown()).toBe('first');
  await show([request({ cr_id: 'newer' })]);
  expect(shown()).toBe('newer');
  await act(async () => root.unmount());
});
