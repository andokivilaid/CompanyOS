import { describe, expect, test } from 'bun:test';
import type { ApiReviewItem, ApiReviewWork, Artifact } from '@kortix/sdk';

import { groupReviewOutputs, narrowReviewFolders, NO_SESSION, reviewFileKind } from './review-folders';

const work = (revision: number, paths: string[], events: { revision: number; kind: 'changes' | 'submitted' }[] = []) =>
  ({
    revision, next: '', reviewer_id: 'reviewer', files: paths.map((path) => ({ path, ref: 'v1' })),
    events: events.map((e, i) => ({ ...e, id: String(i), at: '', actor_id: '' })),
  }) as ApiReviewWork;

const item = (id: string, over: Partial<ApiReviewItem> = {}): ApiReviewItem => ({
  review_item_id: id, account_id: 'acc', project_id: 'p', origin_session_id: 's1', origin_session_title: 'Launch plan',
  kind: 'output', status: 'approved', risk: 'low', source: 'agent', title: id, summary: '', detail: {}, agent: 'designer',
  created_by: '', acted_by: null, acted_at: null, feedback: null, metadata: {},
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
});

const names = { fallbackName: (agent: string, at: string) => `${agent} ${at.slice(0, 10)}`, noSessionName: 'No session' };
const group = (items: ApiReviewItem[], artifacts: Artifact[] = []) => groupReviewOutputs(items, names, artifacts);
const made = (id: string, over: Partial<Artifact> = {}) =>
  ({
    artifact_id: id, project_id: 'p', title: id, description: null, type: 'html', kind: 'page', path: `/Users/a/Artifacts/${id}`,
    entry: 'index.html', created_by_session_id: 's1', created_by_session_title: 'Launch plan', agent: 'designer',
    created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-03T00:00:00Z', ...over,
  }) as Artifact;
const all = { query: '', tab: 'all', sort: 'activity' } as const;

describe('artifacts a session made and never submitted', () => {
  test('they show in the folder of their session, waiting on nobody', () => {
    const folders = group([item('a', { status: 'needs_you' })], [made('deck'), made('site', { created_by_session_id: 's2', created_by_session_title: null })]);
    expect(folders.map((f) => [f.key, f.name, f.needsYou, f.files])).toEqual([['s1', 'Launch plan', 1, 2], ['s2', 'designer 2026-10-02', 0, 1]]);
    expect(folders[0]!.outputs.map((o) => o.state)).toEqual(['needsYou', 'notSubmitted']);
    expect(folders[0]!.updated).toBe('2026-10-03T00:00:00Z');
  });

  test('one that is in a review shows once, as its review', () => {
    const submitted = item('r1', { metadata: { work: { ...work(1, []), files: [{ path: 'deck/index.html', ref: 'v1', artifact_id: 'deck' }] } } });
    expect(group([submitted], [made('deck')])[0]!.outputs.map((o) => o.id)).toEqual(['r1']);
  });

  test('one a person made is not listed', () => {
    expect(group([], [made('mine', { created_by_session_id: null })])).toEqual([]);
  });

  test('the kind filter reads the kind of the artifact, not only its file name', () => {
    const folders = group([], [made('deck', { kind: 'slides' })]);
    expect(narrowReviewFolders(folders, { ...all, tab: 'slides' })).toHaveLength(1);
    expect(narrowReviewFolders(folders, { ...all, tab: 'page' })).toEqual([]);
  });
});

describe('groupReviewOutputs', () => {
  test('one folder per session, holding every output of it', () => {
    const folders = group([item('a'), item('b'), item('c', { origin_session_id: 's2', origin_session_title: 'Pricing' })]);
    expect(folders.map((f) => [f.key, f.name, f.outputs.length])).toEqual([['s1', 'Launch plan', 2], ['s2', 'Pricing', 1]]);
  });

  test('a hidden session title falls back to the agent and its first day; no session has its own folder', () => {
    const folders = group([
      item('a', { origin_session_title: null, created_at: '2026-10-05T00:00:00Z' }),
      item('b', { origin_session_title: null }),
      item('c', { origin_session_id: null, origin_session_title: null }),
    ]);
    expect(folders.map((f) => [f.key, f.name])).toEqual([['s1', 'designer 2026-10-01'], [NO_SESSION, 'No session']]);
  });

  test('an item a paged walk returned twice counts once, as last read', () => {
    const [folder] = group([item('a', { status: 'needs_you' }), item('a')]);
    expect(folder!.outputs.map((o) => o.state)).toEqual(['approved']);
    expect(folder!.needsYou).toBe(0);
  });

  test('a folder counts the files inside, and an output that is only text as one', () => {
    const [folder] = group([item('site', { metadata: { work: work(1, ['site/index.html', 'prices.pdf']) } }), item('note')]);
    expect(folder!.files).toBe(3);
  });

  test('only outputs are listed', () => {
    expect(group([item('a', { kind: 'decision' })])).toEqual([]);
  });

  test('an output the reader put off reads as snoozed, with or without versions', () => {
    const snooze = { until: null };
    const states = group([
      item('plain', { status: 'waiting', snooze }),
      item('versioned', { status: 'waiting', snooze, metadata: { work: work(1, ['a.md']) } }),
    ])[0]!.outputs.map((o) => o.state);
    expect(states).toEqual(['snoozed', 'snoozed']);
  });

  test('waiting tells a sent-back version from one another person decides', () => {
    const states = group([
      item('back', { status: 'waiting', metadata: { work: work(2, ['a.md'], [{ revision: 2, kind: 'changes' }]) } }),
      item('other', { status: 'waiting', metadata: { work: work(2, ['a.md'], [{ revision: 1, kind: 'changes' }]) } }),
      item('asked', { status: 'changes_requested' }),
    ])[0]!.outputs.map((o) => [o.id, o.state]);
    expect(states).toEqual([['back', 'waitingForChanges'], ['other', 'withReviewer'], ['asked', 'waitingForChanges']]);
  });
});

describe('narrowReviewFolders', () => {
  const folders = group([
    item('Old deck', { status: 'needs_you', metadata: { work: work(1, ['launch/deck.pptx']) } }),
    item('Brief', { updated_at: '2026-10-09T00:00:00Z', metadata: { work: work(3, ['brief.pdf', 'hero.png']) } }),
    item('Prices', { origin_session_id: 's2', origin_session_title: 'Pricing', updated_at: '2026-10-20T00:00:00Z', metadata: { work: work(1, ['prices.xlsx']) } }),
    item('Copy', { origin_session_id: 's3', origin_session_title: 'Copy review', updated_at: '2026-10-10T00:00:00Z', metadata: { work: work(1, ['copy.md']) } }),
  ]);

  test('what needs the person leads, then the newest', () => {
    const shown = narrowReviewFolders(folders, all);
    expect(shown.map((f) => f.key)).toEqual(['s1', 's2', 's3']);
    expect(shown[0]!.outputs.map((o) => o.title)).toEqual(['Old deck', 'Brief']);
  });

  test('a search finds a file or a title, and a folder found by name keeps all it holds', () => {
    const keep = (query: string) => narrowReviewFolders(folders, { ...all, query }).map((f) => [f.key, f.outputs.length]);
    expect(keep('hero.png')).toEqual([['s1', 1]]);
    expect(keep('launch plan')).toEqual([['s1', 2]]);
    expect(keep('nothing')).toEqual([]);
  });

  test('a kind keeps the outputs that hold one, and the count follows', () => {
    const shown = narrowReviewFolders(folders, { ...all, tab: 'doc' });
    expect(shown.map((f) => [f.key, f.outputs.length, f.needsYou])).toEqual([['s3', 1, 0], ['s1', 1, 0]]);
  });
});

test('a file’s kind comes from its name', () => {
  expect(['a/index.html', 'b/canvas.json', 'c.PDF', 'd.png', 'noext'].map(reviewFileKind)).toEqual(['page', 'canvas', 'pdf', null, null]);
});
