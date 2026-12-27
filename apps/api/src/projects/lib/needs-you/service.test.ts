import { describe, expect, test } from 'bun:test';
import type { Actor } from '../../../iam/actor';
import { byBotKey } from './service';
import type { NeedsYouCaller } from './stores';

const PROJECT = '00000000-0000-4000-8000-000000000001';

function caller(over: Partial<NeedsYouCaller> = {}): NeedsYouCaller {
  return {
    projectId: PROJECT,
    userId: 'user-1',
    loaded: null as never,
    visibility: { callerSessionId: null, boundCredentialSessionId: null },
    boundSessionId: null,
    approvalCaller: () => Promise.reject(new Error('not read')),
    reviewView: null,
    reviewAct: false,
    goalUserId: 'user-1',
    ...over,
  };
}

const actor = (credential: Actor['credential'], ctx: Actor['ctx'] = {}): Actor => ({ userId: 'user-1', accountId: 'acct', credential, ctx });

describe('byBotKey', () => {
  test('one person with two credentials or two authority sets gets two cache entries', () => {
    const jwt = byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }) }));
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }) }))).toBe(jwt);
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'pat', tokenId: 't1', projectId: PROJECT }) }))).not.toBe(jwt);
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'pat', tokenId: 't1', projectId: PROJECT }) }))).not.toBe(
      byBotKey(PROJECT, caller({ actor: actor({ kind: 'pat', tokenId: 't2', projectId: PROJECT }) })),
    );
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }, { mfaAal: 'aal2' }) }))).not.toBe(jwt);
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }), reviewView: {} as never }))).not.toBe(jwt);
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }), reviewAct: true }))).not.toBe(jwt);
    expect(byBotKey(PROJECT, caller({ actor: actor({ kind: 'jwt' }), goalUserId: null }))).not.toBe(jwt);
  });
});
