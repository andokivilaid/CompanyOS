import { describe, expect, test } from 'bun:test';
import {
  AGENT_CAPABILITY_FLAGS,
  anyCapabilityFlagOn,
  capabilityOfConnectorSlug,
  capabilityOfService,
  resolveAgentCapabilities,
  storedCapabilityList,
  withheldAgentCapabilities,
  withheldCapabilityFlags,
} from './agent-capabilities';

/** A project's metadata with these flags on. */
const flags = (...on: string[]) => ({ experimental: Object.fromEntries(on.map((key) => [key, true])) });
const ALL_CAPABILITY_FLAGS = ['agent_vault', 'agent_payments', 'platinum_browser'];

describe('resolveAgentCapabilities', () => {
  test('kortix_v2_ux off: a stored list still narrows; no list means every capability whose flag is on', () => {
    const metadata = flags('agent_vault', 'agent_payments');
    expect(resolveAgentCapabilities(metadata, null)).toEqual(['vault', 'payments']);
    expect(resolveAgentCapabilities(metadata, [])).toEqual([]);
    expect(resolveAgentCapabilities(metadata, ['payments'])).toEqual(['payments']);
  });

  test('kortix_v2_ux on, no per-agent list (null or no row): today\'s behavior', () => {
    const metadata = flags('kortix_v2_ux', 'agent_vault', 'agent_payments');
    expect(resolveAgentCapabilities(metadata, null)).toEqual(['vault', 'payments']);
    expect(resolveAgentCapabilities(metadata, undefined)).toEqual(['vault', 'payments']);
  });

  test('kortix_v2_ux on with a list: the list, narrowed to what the workspace has on', () => {
    // `platinum_browser` is available only where Platinum is configured; the unit env has none.
    const metadata = flags('kortix_v2_ux', 'agent_vault', 'agent_payments');
    expect(resolveAgentCapabilities(metadata, [])).toEqual([]);
    expect(resolveAgentCapabilities(metadata, ['payments', 'vault'])).toEqual(['vault', 'payments']);
    // browser is in the list but its workspace flag is off: the workspace flag still decides availability.
    expect(resolveAgentCapabilities(metadata, ['browser', 'payments'])).toEqual(['payments']);
  });

  test('an unknown stored value never names a capability', () => {
    const metadata = flags('kortix_v2_ux', ...ALL_CAPABILITY_FLAGS);
    expect(resolveAgentCapabilities(metadata, ['imessage', 'root', 'vault'])).toEqual(['vault']);
    // email and phone are channel features, not capabilities: a stored list that names them names nothing.
    expect(resolveAgentCapabilities(flags('kortix_v2_ux', 'agent_vault', 'email_channel', 'phone_channel'), ['email', 'phone'])).toEqual([]);
  });
});

describe('withheld capabilities and flags', () => {
  test('withheld = on in the workspace and left out of the agent list', () => {
    const metadata = flags('kortix_v2_ux', 'agent_vault', 'agent_payments', 'phone_channel', 'email_channel');
    expect(withheldAgentCapabilities(metadata, ['vault'])).toEqual(['payments']);
    // A channel flag is never withheld from the box.
    expect([...withheldCapabilityFlags(metadata, ['vault'])].sort()).toEqual(['agent_payments']);
  });

  test('nothing is withheld without a list', () => {
    expect(withheldAgentCapabilities(flags('kortix_v2_ux', ...ALL_CAPABILITY_FLAGS), null)).toEqual([]);
    expect(withheldAgentCapabilities(flags(...ALL_CAPABILITY_FLAGS), null)).toEqual([]);
  });

  test('kortix_v2_ux off: a stored list is still enforced', () => {
    expect(withheldAgentCapabilities(flags('agent_vault', 'agent_payments'), ['vault'])).toEqual(['payments']);
    expect([...withheldCapabilityFlags(flags('agent_vault', 'agent_payments'), [])].sort()).toEqual(['agent_payments', 'agent_vault']);
  });

  test('anyCapabilityFlagOn: false when no capability flag is on (the read can be skipped)', () => {
    expect(anyCapabilityFlagOn(flags('kortix_v2_ux', 'email_channel'))).toBe(false);
    expect(anyCapabilityFlagOn(null)).toBe(false);
    expect(anyCapabilityFlagOn(flags('agent_payments'))).toBe(true);
  });

  test('a capability whose workspace flag is off is never listed as withheld', () => {
    expect(withheldAgentCapabilities(flags('kortix_v2_ux'), [])).toEqual([]);
  });
});

describe('capability lookups', () => {
  test('each capability maps to its workspace flag', () => {
    expect(AGENT_CAPABILITY_FLAGS).toEqual({
      vault: 'agent_vault',
      payments: 'agent_payments',
      browser: 'platinum_browser',
    });
  });

  test('services and connector slugs name their capability; the platform connectors need none', () => {
    expect(capabilityOfService('vault')).toBe('vault');
    expect(capabilityOfService('browser')).toBe('browser');
    expect(capabilityOfService('kortix')).toBeNull();
    expect(capabilityOfService('toolbox')).toBeNull();
    expect(capabilityOfConnectorSlug('kortix_payments')).toBe('payments');
    expect(capabilityOfConnectorSlug('kortix-agent-authenticator')).toBe('vault');
    expect(capabilityOfConnectorSlug('kortix_toolbox')).toBeNull();
    expect(capabilityOfConnectorSlug('github')).toBeNull();
  });

  test('storedCapabilityList reads only an array, in canonical order', () => {
    expect(storedCapabilityList(null)).toBeNull();
    expect(storedCapabilityList('vault')).toBeNull();
    expect(storedCapabilityList({ vault: true })).toBeNull();
    expect(storedCapabilityList(['browser', 'vault', 'x'])).toEqual(['vault', 'browser']);
    expect(storedCapabilityList(['email', 'phone', 'payments'])).toEqual(['payments']);
  });
});
