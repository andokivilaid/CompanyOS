import { describe, expect, test } from 'bun:test';
import { decideAppCaller, resolveAppCaller, type AppCallerApp } from './caller-identity';

const PERSON = 'person-1';
const LAUNCHER = 'launcher-1';
const SA = 'sa-outreach';
const APP: AppCallerApp = { appId: 'app-1', accountId: 'acct-1', projectId: 'proj-1', accessMode: 'project', createdBy: null };

describe('decideAppCaller: who a credential names to an App', () => {
  test("a person's own credential (browser or PAT): the person, no agent", () => {
    expect(decideAppCaller({ userId: PERSON })).toEqual({ subjectUserId: PERSON, personUserId: PERSON, agent: null });
  });

  test('an agent session a person prompted: the agent itself; the person only as on_behalf_of', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1', onBehalfOfUserId: PERSON },
    });
  });

  test('an unattended agent session: the agent itself, never the launcher', () => {
    expect(decideAppCaller({ userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: null }, 'outreach')).toEqual({
      subjectUserId: SA,
      personUserId: null,
      agent: { serviceAccountId: SA, name: 'outreach', sessionId: 's-1', onBehalfOfUserId: null },
    });
  });

  test('an agent key (service account, no session): the agent itself', () => {
    expect(decideAppCaller({ userId: SA, serviceAccountId: SA, sessionId: null }, 'outreach').subjectUserId).toBe(SA);
  });

  test('My Kortix (no service account): its person, else its session, never the token user', () => {
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: PERSON })).toEqual({
      subjectUserId: PERSON,
      personUserId: PERSON,
      agent: { serviceAccountId: null, name: null, sessionId: 's-9', onBehalfOfUserId: PERSON },
    });
    expect(decideAppCaller({ userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: null }).subjectUserId).toBe('session:s-9');
  });

  test('a direct service-account bearer (a bot): that service account, marked as a machine, never a person', () => {
    expect(decideAppCaller({ userId: 'sa-bot', serviceAccount: true })).toEqual({
      subjectUserId: 'sa-bot',
      personUserId: null,
      agent: { serviceAccountId: 'sa-bot', name: null, sessionId: null, onBehalfOfUserId: null },
    });
  });
});

describe('resolveAppCaller', () => {
  test('a named agent is named whatever its person may open: its own access decides', async () => {
    let checked = 0;
    const caller = await resolveAppCaller(APP, { userId: LAUNCHER, serviceAccountId: SA, sessionId: 's-1', onBehalfOfUserId: PERSON }, {
      agentNameOf: async () => 'outreach',
      personMayOpenApp: async () => { checked += 1; return false; },
    });
    expect(caller.subjectUserId).toBe(SA);
    expect(caller.agent?.name).toBe('outreach');
    expect(checked).toBe(0);
  });

  test('My Kortix names its person only when that person may open the App', async () => {
    const credential = { userId: LAUNCHER, sessionId: 's-9', onBehalfOfUserId: PERSON };
    expect((await resolveAppCaller(APP, credential, { personMayOpenApp: async () => true })).subjectUserId).toBe(PERSON);
    expect((await resolveAppCaller(APP, credential, { personMayOpenApp: async () => false })).subjectUserId).toBe('session:s-9');
    expect((await resolveAppCaller(APP, credential, { personMayOpenApp: async () => { throw new Error('db down'); } })).personUserId).toBeNull();
  });
});
