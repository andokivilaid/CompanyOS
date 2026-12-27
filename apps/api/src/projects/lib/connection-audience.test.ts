import { describe, expect, test } from 'bun:test';
import { audienceReachOf } from './connection-audience';

const noGroups = new Set<string>();

describe('audienceReachOf', () => {
  test('an account nobody narrowed is open', () => {
    expect(audienceReachOf(undefined, 'user-1', noGroups)).toBe('open');
    expect(audienceReachOf([], null, noGroups)).toBe('open');
  });

  test('a grant to everyone in the project keeps it open, beside any other grant', () => {
    const grants = [
      { principalType: 'group', principalId: 'sales' },
      { principalType: 'project', principalId: 'project-1' },
    ];
    expect(audienceReachOf(grants, 'user-1', noGroups)).toBe('open');
    expect(audienceReachOf(grants, null, noGroups)).toBe('open');
  });

  test('a narrowed account names a member directly or through a group', () => {
    const grants = [
      { principalType: 'user', principalId: 'user-1' },
      { principalType: 'group', principalId: 'sales' },
    ];
    expect(audienceReachOf(grants, 'user-1', noGroups)).toBe('in');
    expect(audienceReachOf(grants, 'user-2', new Set(['sales']))).toBe('in');
    expect(audienceReachOf(grants, 'user-2', new Set(['eng']))).toBe('out');
  });

  test('a workspace owner or admin, as a person, is in every narrowed audience; with no person nobody is', () => {
    const grants = [{ principalType: 'user', principalId: 'someone-else' }];
    expect(audienceReachOf(grants, 'admin-1', noGroups, null, true)).toBe('in');
    expect(audienceReachOf(grants, 'admin-1', noGroups, null, false)).toBe('out');
    expect(audienceReachOf(grants, null, noGroups, 'agent-sa', true)).toBe('out');
  });

  test('an unattended run is in no narrowed audience', () => {
    const grants = [{ principalType: 'group', principalId: 'sales' }];
    expect(audienceReachOf(grants, null, new Set(['sales']))).toBe('out');
  });

  test('a grant to the calling agent reaches every session of that agent, even when its person is named too', () => {
    const grants = [
      { principalType: 'user', principalId: 'user-1' },
      { principalType: 'service_account', principalId: 'agent-1' },
    ];
    // The agent grant reaches shared sessions; the person's own grant only a
    // private one. Both name the call, so the broader reach applies.
    expect(audienceReachOf(grants, 'user-1', noGroups, 'agent-1')).toBe('agent');
    expect(audienceReachOf(grants, 'user-2', noGroups, 'agent-1')).toBe('agent');
    expect(audienceReachOf(grants, 'user-1', noGroups, 'agent-2')).toBe('in');
    expect(audienceReachOf(grants, 'user-2', noGroups, 'agent-2')).toBe('out');
  });
});
