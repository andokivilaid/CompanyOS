/**
 * Whether an agent's `kortix` call has no person behind it, for the `@call`
 * default: read as the HTTP gate reads it, the request's on-behalf-of user,
 * and unattended when it cannot be placed.
 */
import { expect, test } from 'bun:test';
import { unattendedCaller } from './db-deps-gateway';

const grant = { agent: 'worker', permissions: 'all' as const, connectors: 'all' as const };

test('the request names a person: attended; it names none: unattended, whatever the agent principal says', () => {
  expect(unattendedCaller({ agentGrant: grant, requestOnBehalfOfUserId: 'person-1', agentPrincipal: null })).toBe(false);
  expect(unattendedCaller({ agentGrant: grant, requestOnBehalfOfUserId: null, agentPrincipal: { onBehalfOfUserId: 'person-1' } })).toBe(true);
});

test('no request value: the agent principal decides; neither known: unattended', () => {
  expect(unattendedCaller({ agentGrant: grant, agentPrincipal: { onBehalfOfUserId: 'person-1' } })).toBe(false);
  expect(unattendedCaller({ agentGrant: grant, agentPrincipal: { onBehalfOfUserId: null } })).toBe(true);
  // My Kortix and a token with no service-account binding have no agent principal.
  expect(unattendedCaller({ agentGrant: grant, agentPrincipal: null })).toBe(true);
});

test('a person calling, with no agent grant, is never an unattended agent', () => {
  expect(unattendedCaller({ agentGrant: null, agentPrincipal: null })).toBe(false);
});
