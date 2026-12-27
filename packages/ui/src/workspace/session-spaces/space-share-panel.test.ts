import { expect, test } from 'bun:test';
import type { ProjectSessionGroup } from '@kortix/sdk';

import { spaceSharingAudience, spaceSharingInput } from './space-share-panel';

const space = (visibility: 'private' | 'project', member_ids: string[] = []) => ({ visibility, member_ids }) as unknown as ProjectSessionGroup;
const picked = (memberIds: string[]) => ({ memberIds, groupIds: [] });

test('a space opens on who can open it now, with nothing to save', () => {
  for (const [now, audience] of [[space('private'), 'private'], [space('private', ['u1']), 'members'], [space('project'), 'project']] as const) {
    expect(spaceSharingAudience(now).audience).toBe(audience);
    expect(spaceSharingInput(now, spaceSharingAudience(now))).toBeNull();
  }
});

test('each choice sends the space sharing request', () => {
  expect(spaceSharingInput(space('private', ['u1']), { audience: 'project', picked: picked(['u1']) })).toEqual({ visibility: 'project' });
  expect(spaceSharingInput(space('project'), { audience: 'private', picked: picked([]) })).toEqual({ visibility: 'private', member_ids: [] });
  expect(spaceSharingInput(space('private', ['u1']), { audience: 'members', picked: picked(['u1', 'u2']) })).toEqual({ visibility: 'private', member_ids: ['u1', 'u2'] });
  expect(spaceSharingInput(space('project'), { audience: 'members', picked: picked([]) })).toBeNull();
});
