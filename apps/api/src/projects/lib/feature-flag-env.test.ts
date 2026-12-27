import { describe, expect, test } from 'bun:test';

import { config } from '../../config';
import { withheldCapabilityFlags } from '../../connectors/kortix-agent/agent-capabilities';
import { AGENT_BROWSER_PLUGIN_CONFIG } from '../../snapshots/dockerfile-layer';
import {
  FEATURE_FLAGS_ENV_NAME,
  featureFlagsEnvValue,
  sessionBrowserSandboxEnv,
} from './feature-flag-env';

describe('featureFlagsEnvValue', () => {
  test('lists the enabled flags, sorted, comma-separated', () => {
    const value = featureFlagsEnvValue({ experimental: { voice_call: true } }).split(',');
    expect(value).toContain('voice_call');
    expect([...value].sort()).toEqual(value);
  });
  test('a flag that is off is absent', () => {
    expect(featureFlagsEnvValue({ experimental: { voice_call: false } }).split(',')).not.toContain('voice_call');
  });
  test('genui is always listed, also over a stored flag-era `genui: false`, so an older image keeps the skill', () => {
    expect(featureFlagsEnvValue({ experimental: { genui: false } }).split(',')).toContain('genui');
    expect(featureFlagsEnvValue(null).split(',')).toContain('genui');
  });
  test('artifacts is listed exactly where Drive flags are, over a stored flag-era `artifacts: false`; artifact_comments never', () => {
    const value = featureFlagsEnvValue({ experimental: { artifacts: false, artifact_comments: true } }).split(',');
    expect(value.includes('artifacts')).toBe(value.includes('drives'));
    expect(value).not.toContain('artifact_comments');
  });
  test('goal_mode is listed wherever a Drive can hold a goal, with the goals flag off: a chat binds its own goal', () => {
    const settings = config as { PLATINUM_API_KEY?: string };
    const before = settings.PLATINUM_API_KEY;
    try {
      settings.PLATINUM_API_KEY = '';
      expect(featureFlagsEnvValue({ experimental: { goals: false } }).split(',')).not.toContain('goal_mode');
      settings.PLATINUM_API_KEY = 'test-key';
      const value = featureFlagsEnvValue({ experimental: { goals: false } }).split(',');
      expect(value).toContain('goal_mode');
      expect(value).not.toContain('goals');
    } finally {
      settings.PLATINUM_API_KEY = before;
    }
  });
  test('chrome is listed exactly where the API serves Kortix in Chrome, over a stored flag-era `chrome: false`', () => {
    // Graduated 2026-11-24: kortixd withholds the kortix-chrome skill (`kortix-feature-flag: chrome`)
    // and CLIs built before then hide `kortix chrome` unless the box lists it.
    const before = config.KORTIX_CHROME_ENABLED;
    try {
      config.KORTIX_CHROME_ENABLED = true;
      expect(featureFlagsEnvValue({ experimental: { chrome: false } }).split(',')).toContain('chrome');
      expect(featureFlagsEnvValue(null).split(',')).toContain('chrome');
      config.KORTIX_CHROME_ENABLED = false;
      expect(featureFlagsEnvValue({ experimental: { chrome: true } }).split(',')).not.toContain('chrome');
    } finally {
      config.KORTIX_CHROME_ENABLED = before;
    }
  });
  test('env name is the one kortixd and the CLI read', () => {
    expect(FEATURE_FLAGS_ENV_NAME).toBe('KORTIX_FEATURE_FLAGS');
  });
});


describe('sessionBrowserSandboxEnv', () => {
  const settings = config as { PLATINUM_API_URL?: string; PLATINUM_API_KEY?: string };
  const withPlatinum = (fn: () => void) => {
    const before = { url: settings.PLATINUM_API_URL, key: settings.PLATINUM_API_KEY };
    settings.PLATINUM_API_URL = 'https://platinum.example.test';
    settings.PLATINUM_API_KEY = 'test-key';
    try {
      fn();
    } finally {
      settings.PLATINUM_API_URL = before.url;
      settings.PLATINUM_API_KEY = before.key;
    }
  };

  test('flag off: no agent-browser variable, so the box starts its own Chromium as before', () => {
    withPlatinum(() => {
      expect(sessionBrowserSandboxEnv({ experimental: { platinum_browser: false } })).toEqual({});
      expect(sessionBrowserSandboxEnv(null)).toEqual({});
      // The person's own choice wins over an earlier key that was on.
      expect(sessionBrowserSandboxEnv({ experimental: { platinum_browser: false, session_browser: true } })).toEqual({});
    });
  });

  test('either earlier flag on turns the Platinum browser on, and an older image still sees both old tokens', () => {
    withPlatinum(() => {
      for (const earlier of ['browser_accounts', 'session_browser']) {
        const metadata = { experimental: { [earlier]: true } };
        expect(sessionBrowserSandboxEnv(metadata).AGENT_BROWSER_PROVIDER).toBe('kortix');
        expect(featureFlagsEnvValue(metadata).split(',')).toEqual(expect.arrayContaining(['platinum_browser', 'browser_accounts', 'session_browser']));
      }
      expect(featureFlagsEnvValue({ experimental: { browser_accounts: false } }).split(',')).not.toContain('browser_accounts');
    });
  });

  test('flag on without Platinum: no variable (the flag is unavailable)', () => {
    const before = settings.PLATINUM_API_KEY;
    settings.PLATINUM_API_KEY = '';
    try {
      expect(sessionBrowserSandboxEnv({ experimental: { platinum_browser: true } })).toEqual({});
    } finally {
      settings.PLATINUM_API_KEY = before;
    }
  });

  test('flag on: the kortix plugin is the provider, and the credential plugin stays registered', () => {
    withPlatinum(() => {
      const env = sessionBrowserSandboxEnv({ experimental: { platinum_browser: true } });
      expect(env.AGENT_BROWSER_PROVIDER).toBe('kortix');
      expect(env.AGENT_BROWSER_MAX_OUTPUT).toBe('12000');
      const plugins = JSON.parse(env.AGENT_BROWSER_PLUGINS!) as Array<{ name: string; command: string; args: string[]; capabilities: string[] }>;
      expect(plugins).toHaveLength(1);
      const baked = AGENT_BROWSER_PLUGIN_CONFIG.plugins[0]!;
      expect(plugins[0]).toMatchObject({ name: 'kortix', command: baked.command, args: [...baked.args] });
      expect(plugins[0]!.capabilities).toEqual(['credential.read', 'browser.provider']);
    });
  });
});

describe('per-agent capabilities (Bots, kortix_v2_ux)', () => {
  const settings = config as { PLATINUM_API_URL?: string; PLATINUM_API_KEY?: string };
  const withPlatinum = (fn: () => void) => {
    const before = { url: settings.PLATINUM_API_URL, key: settings.PLATINUM_API_KEY };
    settings.PLATINUM_API_URL = 'https://platinum.example.test';
    settings.PLATINUM_API_KEY = 'test-key';
    try {
      fn();
    } finally {
      settings.PLATINUM_API_URL = before.url;
      settings.PLATINUM_API_KEY = before.key;
    }
  };
  const every = { agent_vault: true, agent_payments: true, platinum_browser: true, email_channel: true, phone_channel: true };

  test('an agent with no capability list gets exactly the env it got before Bots', () => {
    withPlatinum(() => {
      for (const metadata of [{ experimental: every }, { experimental: { ...every, kortix_v2_ux: true } }]) {
        const withheld = withheldCapabilityFlags(metadata, null);
        expect(featureFlagsEnvValue(metadata, withheld)).toBe(featureFlagsEnvValue(metadata));
        expect(sessionBrowserSandboxEnv(metadata, withheld)).toEqual(sessionBrowserSandboxEnv(metadata));
      }
    });
  });

  test('kortix_v2_ux off: a stored list still withholds (turning the Bots UI off lifts no restriction)', () => {
    withPlatinum(() => {
      const metadata = { experimental: every };
      const withheld = withheldCapabilityFlags(metadata, ['vault']);
      expect([...withheld].sort()).toEqual(['agent_payments', 'platinum_browser']);
      expect(featureFlagsEnvValue(metadata, withheld).split(',')).not.toContain('agent_payments');
    });
  });

  test('kortix_v2_ux on: each capability left out of the list is withheld from the box, with what it adds', () => {
    withPlatinum(() => {
      const metadata = { experimental: { ...every, kortix_v2_ux: true } };
      const withheld = withheldCapabilityFlags(metadata, ['vault']);
      const value = featureFlagsEnvValue(metadata, withheld).split(',');
      // email and phone are channel features, not capabilities: a Bot list never withholds them.
      // `kortix_bot` (withdrawn into `kortix_v2_ux`) stays listed with it: released boxes and skills gate on it.
      expect(value).toEqual(expect.arrayContaining(['agent_vault', 'email_channel', 'phone_channel', 'voice_call', 'kortix_v2_ux', 'kortix_bot']));
      for (const gone of ['agent_payments', 'platinum_browser', 'browser_accounts', 'session_browser']) {
        expect(value).not.toContain(gone);
      }
      // The Platinum browser env goes with its flag.
      expect(sessionBrowserSandboxEnv(metadata, withheld)).toEqual({});
      // An empty list withholds every capability; non-capability flags stay.
      const none = featureFlagsEnvValue(metadata, withheldCapabilityFlags(metadata, [])).split(',');
      for (const gone of ['agent_vault', 'agent_payments', 'platinum_browser']) expect(none).not.toContain(gone);
      expect(none).toEqual(expect.arrayContaining(['kortix_v2_ux', 'email_channel', 'phone_channel']));
    });
  });

  test('an empty Bot list keeps the phone channel and its voice relay', () => {
    const metadata = { experimental: { kortix_v2_ux: true, phone_channel: true } };
    expect(featureFlagsEnvValue(metadata, withheldCapabilityFlags(metadata, [])).split(',')).toEqual(expect.arrayContaining(['phone_channel', 'voice_call']));
  });
});
