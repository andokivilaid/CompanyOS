import { describe, expect, test } from 'bun:test';
import type { ChangeRequest } from '@kortix/sdk';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create } from 'react-test-renderer';

import { ChangeRequestStatusBadge } from './change-request-status-badge';

// KRTX-3031: the dialog of a request an agent replaced read only "Dismissed".
function cr(over: Partial<ChangeRequest>): ChangeRequest {
  return {
    cr_id: 'cr_12',
    number: 12,
    title: 'Store page',
    status: 'closed',
    superseded_by: null,
    ...over,
  } as ChangeRequest;
}

describe('ChangeRequestStatusBadge', () => {
  test('a superseded request names its replacement as a button that opens it', async () => {
    const opened: string[] = [];
    const replaced = cr({ superseded_by: { cr_id: 'cr_13', number: 13 } });

    const html = renderToStaticMarkup(
      <ChangeRequestStatusBadge cr={replaced} onOpenChangeRequest={(id) => opened.push(id)} />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('Superseded by #13');

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(<ChangeRequestStatusBadge cr={replaced} onOpenChangeRequest={(id) => opened.push(id)} />);
    });
    await act(async () => {
      renderer!.root.findByType('button').props.onClick();
    });
    expect(opened).toEqual(['cr_13']);
  });

  test('without a way to open it, the replacement is still named, as plain text', () => {
    const html = renderToStaticMarkup(
      <ChangeRequestStatusBadge cr={cr({ superseded_by: { cr_id: 'cr_13', number: 13 } })} />,
    );
    expect(html).toContain('Superseded by #13');
    expect(html).not.toContain('<button');
  });

  test('closed for another reason reads "Dismissed", applied reads "Applied", open shows nothing', () => {
    expect(renderToStaticMarkup(<ChangeRequestStatusBadge cr={cr({})} />)).toContain('Dismissed');
    expect(renderToStaticMarkup(<ChangeRequestStatusBadge cr={cr({ status: 'merged' })} />)).toContain('Applied');
    expect(renderToStaticMarkup(<ChangeRequestStatusBadge cr={cr({ status: 'open' })} />)).toBe('');
  });

  // Config Volume P1.8: the cards read `merge_mode`, `auto_merge` and `revert`.
  test('a request auto-merge merged reads "Merged automatically"', () => {
    const html = renderToStaticMarkup(<ChangeRequestStatusBadge cr={cr({ status: 'merged', merge_mode: 'auto' })} />);
    expect(html).toContain('Merged automatically');
    expect(html).not.toContain('Applied');
  });

  test('a reverted request reads "Reverted", not merged', () => {
    const html = renderToStaticMarkup(
      <ChangeRequestStatusBadge
        cr={cr({
          status: 'merged',
          merge_mode: 'auto',
          revert: { commit_sha: 'abcdef1234', reverted_by: 'u-1', reverted_at: '2026-12-04T09:00:00.000Z' },
        })}
      />,
    );
    expect(html).toContain('Reverted');
    expect(html).not.toContain('Merged automatically');
  });

  test('an open request a run checks now reads "Checking"; a held one shows no badge', () => {
    const autoMerge = {
      code: null,
      reason: null,
      agent: 'kortix',
      head_commit_sha: null,
      checked_at: '2026-12-04T09:00:00.000Z',
    };
    expect(
      renderToStaticMarkup(<ChangeRequestStatusBadge cr={cr({ status: 'open', auto_merge: { ...autoMerge, status: 'checking' } })} />),
    ).toContain('Checking');
    expect(
      renderToStaticMarkup(
        <ChangeRequestStatusBadge cr={cr({ status: 'open', auto_merge: { ...autoMerge, status: 'held', reason: 'Needs a person.' } })} />,
      ),
    ).toBe('');
  });
});
