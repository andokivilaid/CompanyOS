import type { ApiReviewItem } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';

import { PRIMARY_ACTION, SECONDARY_ACTION, isSuggestionItem, isSuggestionRef, mapApiReviewItem } from './map';
import { suggestionNeeds } from '../../files/project/components/suggestion-facts';

// Drive-style Access Plan A6.3: a held config change (a suggestion, `held:…`)
// is accepted or rejected in Review; a git change keeps Ship it / Ask for changes.
const change = (headRef: string): ApiReviewItem => ({
  review_item_id: 'cr:cr-1',
  account_id: 'acc-1',
  project_id: 'proj-1',
  origin_session_id: null,
  kind: 'change',
  status: 'needs_you',
  risk: 'low',
  source: 'agent',
  title: 'Give scout the mail connector',
  summary: '#7',
  detail: { cr_id: 'cr-1', number: 7, base_ref: 'main', head_ref: headRef, description: '' },
  agent: 'writer@example.test',
  created_by: 'user-1',
  acted_by: null,
  acted_at: null,
  feedback: null,
  metadata: {},
  created_at: '2026-12-12T10:00:00.000Z',
  updated_at: '2026-12-12T10:00:00.000Z',
});

describe('suggestion actions in Review', () => {
  test('a person\'s suggestion (held:person): Accept suggestion / Reject suggestion', () => {
    const item = mapApiReviewItem(change('held:person'), 'P');
    expect(isSuggestionItem(item)).toBe(true);
    expect(item.primaryAction).toBe('Accept suggestion');
    expect(item.secondaryAction).toBe('Reject suggestion');
  });

  test('an agent session\'s held change and a git change request keep Ship it / Ask for changes (flag off reads as before)', () => {
    for (const ref of ['held:session-1', 'session/footer']) {
      const item = mapApiReviewItem(change(ref), 'P');
      expect(isSuggestionItem(item)).toBe(false);
      expect(item.primaryAction).toBe(PRIMARY_ACTION.change);
      expect(item.secondaryAction).toBe(SECONDARY_ACTION.change);
    }
  });
});

describe('suggestionNeeds', () => {
  test('groups the paths by the level the accept needs, manage first', () => {
    expect(
      suggestionNeeds({
        requires: {
          paths: [
            { tree: '/Agents/scout.yaml', need: 'manage' },
            { tree: '/Skills/notes', need: 'write' },
            { tree: '/Agents/helper.yaml', need: 'manage' },
          ],
          actions: [],
          agents: [],
          skills: [],
        },
      }),
    ).toEqual([
      ['manage', ['/Agents/scout.yaml', '/Agents/helper.yaml']],
      ['write', ['/Skills/notes']],
    ]);
  });

  test('no requirements (an agent\'s held change, an older record): no line', () => {
    expect(suggestionNeeds({})).toEqual([]);
    expect(suggestionNeeds(null)).toEqual([]);
  });

  test('isSuggestionRef: a person\'s suggestion only', () => {
    expect(isSuggestionRef('held:person')).toBe(true);
    expect(isSuggestionRef('held:session-1')).toBe(false);
    expect(isSuggestionRef('session/footer')).toBe(false);
    expect(isSuggestionRef(undefined)).toBe(false);
  });
});
