import { expect, test } from 'bun:test';
import type { ConnectionShare } from '@kortix/sdk';

import { connectionAudience, connectionAudiencePlan } from './access-dialog-share';

const share = (principal_type: ConnectionShare['principal_type'], principal_id: string) =>
  ({ grant_id: `g-${principal_id}`, principal_type, principal_id, label: principal_id }) as ConnectionShare;
const picked = (memberIds: string[], groupIds: string[] = [], agentIds: string[] = []) => ({ memberIds, groupIds, agentIds });
const SHARED = {};
const OWN = { privateOwner: { userId: 'me', label: 'Me' } };

test('a shared account with no grant opens on Everyone, with nothing to save', () => {
  const value = connectionAudience(SHARED, []);
  expect(value.audience).toBe('project');
  expect(connectionAudiencePlan(SHARED, [], value, 'p1')).toBeNull();
});

test('narrowing adds the picked ones and revokes the dropped ones', () => {
  const now = [share('member', 'u1'), share('group', 'g1')];
  expect(connectionAudience(SHARED, now)).toEqual({ audience: 'members', picked: picked(['u1'], ['g1']) });
  expect(connectionAudiencePlan(SHARED, now, { audience: 'members', picked: picked(['u1', 'u2'], [], ['sa1']) }, 'p1')).toEqual({
    add: [
      { type: 'user', id: 'u2' },
      { type: 'service_account', id: 'sa1' },
    ],
    revoke: ['g-g1'],
  });
});

test('from the workspace grant to specific people revokes the workspace grant', () => {
  expect(connectionAudiencePlan(SHARED, [share('project', 'p1')], { audience: 'members', picked: picked(['u1']) }, 'p1')).toEqual({
    add: [{ type: 'user', id: 'u1' }],
    revoke: ['g-p1'],
  });
});

test('Everyone adds the workspace grant and keeps the others', () => {
  expect(connectionAudiencePlan(SHARED, [share('member', 'u1')], { audience: 'project', picked: picked(['u1']) }, 'p1')).toEqual({
    add: [{ type: 'project', id: 'p1' }],
    revoke: [],
  });
});

test('Specific with nobody picked is never saved: it would open the account to everyone', () => {
  expect(connectionAudiencePlan(SHARED, [share('member', 'u1')], { audience: 'members', picked: picked([]) }, 'p1')).toBeNull();
});

test('an own private account opens on Only you; sharing sends one audience, owner kept or dropped', () => {
  const value = connectionAudience(OWN, []);
  expect(value).toEqual({ audience: 'private', picked: { memberIds: ['me'], groupIds: [] } });
  expect(connectionAudiencePlan(OWN, [], value, 'p1')).toBeNull();
  expect(connectionAudiencePlan(OWN, [], { audience: 'project', picked: picked(['me']) }, 'p1')).toEqual({ shareWith: [] });
  const both = connectionAudiencePlan(OWN, [], { audience: 'members', picked: picked(['me', 'u2']) }, 'p1');
  expect(both && 'shareWith' in both && both.shareWith.map((p) => p.principal_id).sort()).toEqual(['me', 'u2']);
  expect(connectionAudiencePlan(OWN, [], { audience: 'members', picked: picked(['u2']) }, 'p1')).toEqual({ shareWith: [{ principal_type: 'user', principal_id: 'u2' }] });
});
