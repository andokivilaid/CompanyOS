import { describe, expect, test } from 'bun:test';
import { sessionTokenUserId } from './session-sandbox';

describe('sessionTokenUserId: the user a session token names', () => {
  test('a person drives the session: that person', () => {
    expect(sessionTokenUserId({ onBehalfOfUserId: 'person', serviceAccountId: 'sa', agentName: 'outreach' })).toBe('person');
    expect(sessionTokenUserId({ onBehalfOfUserId: 'person', serviceAccountId: null, agentName: 'mykortix' })).toBe('person');
  });
  test('nobody drives it: the agent itself, governed or not, never the launcher (the owner standing in)', () => {
    expect(sessionTokenUserId({ onBehalfOfUserId: null, serviceAccountId: 'sa', agentName: 'outreach' })).toBe('sa');
    expect(sessionTokenUserId({ onBehalfOfUserId: null, serviceAccountId: 'sa', agentName: 'default' })).toBe('sa');
    expect(sessionTokenUserId({ onBehalfOfUserId: null, serviceAccountId: 'sa', agentName: 'mykortix' })).toBe('sa');
  });
  test('nobody drives it and the agent has no service account: refused', () => {
    expect(() => sessionTokenUserId({ onBehalfOfUserId: null, serviceAccountId: null, agentName: 'default' })).toThrow(/no service account/);
  });
});
