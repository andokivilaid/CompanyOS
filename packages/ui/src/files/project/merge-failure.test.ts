import { describe, expect, test } from 'bun:test';

import en from '../../../../../apps/web/translations/en.json';
import { isStillMerging, mergeFailure, readMergeError } from './merge-failure';

/** Echoes the key and its count, so a test reads which sentence was picked. */
const t = (key: string, values?: Record<string, string | number>) =>
  values && 'count' in values ? `${key}:${values.count}` : key;

/** An `ApiError` as the SDK throws it: the body in `data`, the code copied up. */
const apiError = (status: number, body: Record<string, unknown>) =>
  Object.assign(new Error(String(body.error ?? 'failed')), {
    status,
    code: (body.code as string | undefined) ?? String(status),
    data: body,
  });

describe('mergeFailure', () => {
  test('a conflict names the file count, says nothing merged and offers the agent', () => {
    const f = mergeFailure(
      apiError(409, { error: 'conflict', code: 'MERGE_CONFLICT', conflicts: ['a.md', 'b.md'] }),
      'merge',
      t,
    );
    expect(f).toMatchObject({
      kind: 'failed',
      title: 'conflict:2',
      description: 'nothingMerged',
      action: 'solve_with_agent',
      actionLabel: 'action.solveWithAgent',
      conflicts: ['a.md', 'b.md'],
    });
  });

  test.each([
    ['CR_HEAD_MOVED', 'headMoved', 'open'],
    ['repository_push_rejected', 'pushRejected', 'repository_settings'],
    ['repository_disconnected', 'disconnected', 'reconnect'],
    ['CR_HEAD_GONE', 'headGone', 'dismiss'],
    ['CR_RISK_NOT_LOW', 'riskNotLow', 'open'],
    ['CR_MERGE_FAILED', 'generic', 'try_again'],
  ])('%s → %s with %s', (code, title, action) => {
    const f = mergeFailure(apiError(409, { error: 'raw git text', code }), 'merge', t);
    expect(f.kind).toBe('failed');
    expect(f.title).toBe(title);
    expect(f.action).toBe(action as never);
  });

  test('a host outage (503) says the repository did not answer and offers Try again', () => {
    const f = mergeFailure(apiError(503, { error: 'git mirror is temporarily unavailable', code: 'git_mirror_unavailable' }), 'merge', t);
    expect(f).toMatchObject({ kind: 'failed', title: 'unavailable', description: 'nothingMerged', action: 'try_again' });
  });

  test('a timeout is not a failure: the merge may still land', () => {
    const deadline = apiError(503, { error: 'Request exceeded the 25s server processing deadline' });
    deadline.code = 'request_deadline';
    expect(isStillMerging(deadline)).toBe(true);
    expect(mergeFailure(deadline, 'merge', t).kind).toBe('pending');
    expect(mergeFailure(deadline, 'merge', t).title).toBe('stillMerging');
    const clientTimeout = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    expect(mergeFailure(clientTimeout, 'undo', t)).toMatchObject({ kind: 'pending', title: 'stillUndoing' });
  });

  test.each(['CR_HELD_MERGE_BUSY', 'config_save_queued', 'config_save_unknown', 'config_head_not_recorded'])(
    '%s: a merge of this change is running or may have landed, so it is not a failure and offers no second try',
    (code) => {
      const busy = apiError(409, { error: 'Another merge of change request #7 runs right now. Nothing was merged.', code });
      expect(isStillMerging(busy)).toBe(true);
      const f = mergeFailure(busy, 'merge', t);
      expect(f).toMatchObject({ kind: 'pending', title: 'stillMerging' });
      expect(f.action).toBeUndefined();
    },
  );

  test('a held change whose files or base version are gone cannot merge: dismiss it, no endless Try again', () => {
    expect(mergeFailure(apiError(409, { code: 'CR_HELD_FILES_GONE' }), 'merge', t)).toMatchObject({ title: 'headGone', action: 'dismiss' });
    expect(mergeFailure(apiError(409, { code: 'CR_HELD_BASE_UNAVAILABLE' }), 'merge', t)).toMatchObject({
      title: 'outdated',
      description: 'outdatedHint',
      action: 'dismiss',
    });
  });

  test('a 503 without its own words says nothing merged and offers Try again', () => {
    expect(mergeFailure(apiError(503, { code: 'config_volume_unavailable' }), 'merge', t)).toMatchObject({
      kind: 'failed',
      title: 'busy',
      description: 'nothingMerged',
      action: 'try_again',
    });
  });

  test('nothing to merge is a landed merge, not an error', () => {
    expect(mergeFailure(apiError(409, { code: 'CR_NOTHING_TO_MERGE' }), 'merge', t).kind).toBe('landed');
  });

  test('someone else already acted: merged or dismissed, read from the body', () => {
    expect(mergeFailure(apiError(409, { code: 'CR_NOT_OPEN', status: 'merged' }), 'merge', t)).toMatchObject({
      kind: 'stale',
      title: 'alreadyMerged',
    });
    expect(mergeFailure(apiError(409, { code: 'CR_NOT_OPEN', status: 'closed' }), 'merge', t).title).toBe(
      'alreadyDismissed',
    );
    expect(mergeFailure(apiError(409, { code: 'CR_ALREADY_MERGED' }), 'merge', t)).toMatchObject({ kind: 'stale', title: 'alreadyMerged' });
  });

  test('a secret counts its findings and asks the agent to remove it', () => {
    const f = mergeFailure(apiError(409, { code: 'CR_SECRET_DETECTED', findings_total: 2 }), 'merge', t);
    expect(f).toMatchObject({ title: 'secret:2', description: 'secretHint', action: 'ask_agent' });
  });

  test('an invalid manifest counts its issues', () => {
    const f = mergeFailure(apiError(422, { code: 'MANIFEST_INVALID', issues: [{}, {}, {}] }), 'merge', t);
    expect(f).toMatchObject({ title: 'manifest:3', action: 'fix_with_agent' });
  });

  test('a 403 with no code says who can act, per operation', () => {
    expect(mergeFailure(apiError(403, { error: 'Forbidden' }), 'merge', t)).toMatchObject({
      title: 'forbidden',
      description: 'forbiddenHint',
    });
    expect(mergeFailure(apiError(403, { error: 'Forbidden' }), 'undo', t).title).toBe('undoForbidden');
  });

  test('a config path the person may not write names that path, and does not send them to a manager', () => {
    const sentence = 'Saving this change needs write on /Config/agents. Its author has no access there.';
    const f = mergeFailure(apiError(403, { error: sentence, code: 'config_level_insufficient' }), 'merge', t);
    expect(f).toMatchObject({ kind: 'failed', title: 'forbidden', description: sentence });
    expect(f.action).toBeUndefined();
    expect(mergeFailure(apiError(403, { code: 'config_level_insufficient' }), 'merge', t).description).toBe('nothingMerged');
  });

  test.each(['removal_needs_manage', 'skill_not_readable', 'agent_not_accessible'])('%s says which access is missing, in the server\'s sentence', (code) => {
    const sentence = 'Accepting this change needs manage on /Config/agents.';
    expect(mergeFailure(apiError(403, { error: sentence, code }), 'merge', t)).toMatchObject({ title: 'forbidden', description: sentence });
  });

  test('a code-less 409 reads the generic sentence for its operation, never the raw text', () => {
    const raw = apiError(409, { error: 'fatal: push to base branch rejected' });
    expect(mergeFailure(raw, 'merge', t).title).toBe('generic');
    expect(mergeFailure(raw, 'undo', t).title).toBe('undoGeneric');
  });

  test.each([
    ['CR_ALREADY_REVERTED', 'stale', 'alreadyUndone'],
    ['CR_NOT_MERGED', 'stale', 'notMerged'],
    ['CR_REVERT_CARRIED', 'failed', 'undoNotAttributable'],
    ['CR_REVERT_EMPTY', 'stale', 'undoEmpty'],
    ['CR_REVERT_FAILED', 'failed', 'undoGeneric'],
    ['CR_REVERT_UNAVAILABLE', 'failed', 'undoGeneric'],
    ['CR_REVERT_NOT_ON_BASE', 'failed', 'undoGeneric'],
    ['agent_human_only_action', 'failed', 'personOnly'],
  ])('undo refusal %s → %s %s', (code, kind, title) => {
    const f = mergeFailure(apiError(409, { code }), 'undo', t);
    expect(f.kind).toBe(kind as never);
    expect(f.title).toBe(title);
  });

  test('an undo conflict counts the files and says nothing was undone', () => {
    const f = mergeFailure(apiError(409, { code: 'CR_REVERT_CONFLICT', conflicts: ['x.md'] }), 'undo', t);
    expect(f).toMatchObject({ title: 'undoConflict:1', description: 'nothingUndone', conflicts: ['x.md'] });
  });

  test('readMergeError ignores a status-only code and keeps the body', () => {
    expect(readMergeError(apiError(409, { error: 'x' }))).toEqual({ code: undefined, status: 409, data: { error: 'x' } });
    expect(readMergeError('boom')).toEqual({ data: {} });
  });
});

describe('the mergeFailure strings', () => {
  const words = JSON.stringify(en.hardcodedUi.mergeFailure);
  test('use no git words a person cannot act on', () => {
    expect(words).not.toMatch(/\b(base|push|pushed|branch|revert|fast-forward|commit)\b/i);
  });
  test('every key the mapping can pick exists', () => {
    const keys = new Set<string>();
    const collect = (prefix: string, node: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === 'string') keys.add(prefix + key);
        else collect(`${prefix}${key}.`, value as Record<string, unknown>);
      }
    };
    collect('', en.hardcodedUi.mergeFailure as Record<string, unknown>);
    const picked: string[] = [];
    const record = (key: string) => {
      picked.push(key);
      return key;
    };
    for (const code of [
      'MERGE_CONFLICT', 'CR_HEAD_MOVED', 'CR_NOTHING_TO_MERGE', 'CR_NOT_OPEN', 'CR_HEAD_GONE', 'CR_SECRET_DETECTED',
      'CR_SECRET_SCAN_INCOMPLETE', 'MANIFEST_INVALID', 'CR_GOVERNANCE_UNVERIFIED', 'repository_disconnected',
      'repository_push_rejected', 'git_mirror_unavailable', 'CR_RISK_NOT_LOW', 'CR_SELF_MERGE_REFUSED', 'CR_NOT_MERGED',
      'CR_ALREADY_REVERTED', 'CR_REVERT_CONFLICT', 'CR_REVERT_CARRIED', 'CR_REVERT_EMPTY', 'CR_REVERT_NOT_ON_BASE',
      'CR_REVERT_UNAVAILABLE', 'CR_REVERT_FAILED', 'agent_human_only_action', 'CR_ALREADY_MERGED', 'CR_HEAD_NOT_PUSHED',
      'CR_MERGE_FAILED', 'request_deadline',
    ]) {
      for (const op of ['merge', 'undo'] as const) {
        mergeFailure(apiError(code === 'request_deadline' ? 503 : 409, { code }), op, record);
        mergeFailure(apiError(403, {}), op, record);
      }
    }
    for (const key of picked) expect(keys.has(key)).toBe(true);
  });
});
