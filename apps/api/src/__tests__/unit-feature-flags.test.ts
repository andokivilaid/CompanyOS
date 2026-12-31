import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { FEATURE_FLAG_KEYS } from '@kortix/api-contract';

import { config } from '../config';
import { FEATURE_DISABLED_CODE, featureDisabledBody } from '../feature-flags/gate';
import {
  REGISTERED_FEATURE_FLAGS,
  RENAMED_FROM,
  buildFeatureFlagCatalog,
  configVolumesSwitch,
  featureFlagWriteKey,
  isFeatureFlagKey,
  isOperatorOnlyFeatureFlag,
  pathAccessFoldsIn,
  pathAccessSwitch,
  requiredFeatureFlag,
  resolveFeatureFlag,
  resolveFeatureFlags,
} from '../feature-flags/registry';

const STABILITIES = ['experimental', 'beta', 'stable'];
const ENFORCEMENTS = ['routes', 'behavioral', 'ui-only'];

function findCatalogFlag(key: string) {
  const flag = buildFeatureFlagCatalog({}).find((f) => f.key === key);
  if (!flag) throw new Error(`Missing feature flag: ${key}`);
  return flag;
}

/** Registered but deliberately not offered as a toggle — see "Hidden flags" in
 *  the registry header. */
const HIDDEN_KEYS = REGISTERED_FEATURE_FLAGS.filter((f) => f.catalogHidden).map((f) => f.key);

describe('registry ↔ contract', () => {
  // Compared as sets: the registry's order is the Settings display order and is
  // deliberately independent of the contract schema's field order. Membership
  // is the invariant — a flag added to one side and not the other fails here.
  test('the catalog covers exactly the contract key list, minus hidden flags that are off', () => {
    expect(
      buildFeatureFlagCatalog({})
        .map((f) => f.key)
        .sort(),
    ).toEqual(
      [...FEATURE_FLAG_KEYS]
        .filter((key) => {
          const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === key);
          // A withdrawn flag is never listed; a hidden flag is listed (read-only) only while it resolves on.
          if (def?.withdrawn) return false;
          return !def?.catalogHidden || resolveFeatureFlag({}, key);
        })
        .sort(),
    );
  });

  test('every registered flag declares a complete, valid definition', () => {
    expect(REGISTERED_FEATURE_FLAGS.length).toBe(FEATURE_FLAG_KEYS.length);
    for (const def of REGISTERED_FEATURE_FLAGS) {
      expect(def.name.length).toBeGreaterThan(0);
      expect(def.description.length).toBeGreaterThan(0);
      expect(STABILITIES).toContain(def.stability);
      expect(ENFORCEMENTS).toContain(def.enforcement);
      // A flag the server deliberately does not enforce must say why, so
      // "the switch does nothing" is a reviewed decision, not silent drift.
      if (def.enforcement === 'ui-only') {
        expect(typeof def.enforcementNote).toBe('string');
        expect((def.enforcementNote ?? '').length).toBeGreaterThan(0);
      }
    }
  });
});

describe('isFeatureFlagKey', () => {
  test('accepts known keys, rejects others', () => {
    for (const key of FEATURE_FLAG_KEYS) {
      expect(isFeatureFlagKey(key)).toBe(true);
    }
    expect(isFeatureFlagKey('nope')).toBe(false);
    expect(isFeatureFlagKey(undefined)).toBe(false);
    expect(isFeatureFlagKey(null)).toBe(false);
    expect(isFeatureFlagKey(42)).toBe(false);
    // Prototype members are not keys — the lookup uses hasOwnProperty.
    expect(isFeatureFlagKey('toString')).toBe(false);
    expect(isFeatureFlagKey('constructor')).toBe(false);
  });
});

describe('resolveFeatureFlag — explicit override wins', () => {
  test('per-project map overrides the platform default', () => {
    expect(resolveFeatureFlag({ experimental: { reminders: true } }, 'reminders')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { reminders: false } }, 'reminders')).toBe(false);
  });

  test('agent_principal graduated: no flag, and a stored override is inert', () => {
    // A governed agent always authorizes as itself (spec 2026-09-22 §5): the
    // one-release escape hatch back to the launcher model is gone.
    expect(isFeatureFlagKey('agent_principal')).toBe(false);
    const metadata = { experimental: { agent_principal: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('agent_principal');
  });

  test('agent_tunnel graduated: computers need no flag and a stored override is inert', () => {
    expect(isFeatureFlagKey('agent_tunnel')).toBe(false);
    const metadata = { experimental: { agent_tunnel: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('agent_tunnel');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('agent_tunnel');
  });

  test('email_channel is an explicit opt-in', () => {
    // The Resend inbox channel ships behind its own flag; the retired
    // `agentmail_email` key stays graduated and inert.
    expect(resolveFeatureFlag({}, 'email_channel')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { email_channel: true } }, 'email_channel')).toBe(true);
    expect(findCatalogFlag('email_channel')).toMatchObject({ stability: 'experimental', enabled: false });
  });

  test('agentmail_email graduated: every project can connect email and a stored override is inert', () => {
    // 2026-10-24: the email channel is on for every project. Turning it on
    // never created an inbox (only an explicit connect does), so graduating
    // provisions nothing. A stored `experimental.agentmail_email` stays in
    // metadata; it must not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('agentmail_email')).toBe(false);
    const metadata = { experimental: { agentmail_email: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('agentmail_email');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('agentmail_email');
  });

  test('apps graduated: Apps is generally available and a stored override is inert', () => {
    // Apps went GA (2026-10-14, spec §28): every project can create and deploy
    // Apps — no flag, no Settings row, no operator lever, no 403. A project
    // that stored `experimental.apps` while it was a flag keeps the value in
    // metadata; it must not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('apps')).toBe(false);
    const metadata = { experimental: { apps: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('apps');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('apps');
  });

  test('llm_gateway graduated: the gateway is the only model path and a stored override is inert', () => {
    // 2026-10-20: no flag, no native OpenCode provider mode, no operator lever.
    // A project that stored `experimental.llm_gateway` keeps the value in
    // metadata; it must not resurface as a key or a catalog row.
    expect(isFeatureFlagKey('llm_gateway')).toBe(false);
    const metadata = { experimental: { llm_gateway: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('llm_gateway');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('llm_gateway');
  });

  test('workspace_volume graduated: stateless sandboxes need no flag and a stored override is inert', () => {
    // 2026-11-23: every new Platinum session keeps /workspace on its own volume
    // (platform/services/workspace-volume.ts); KORTIX_WORKSPACE_VOLUMES=off is
    // the only off switch. A stored `false` must not resurface as a key, a
    // catalog row, or an operator-only refusal.
    expect(isFeatureFlagKey('workspace_volume')).toBe(false);
    const metadata = { experimental: { workspace_volume: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('workspace_volume');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('workspace_volume');
  });

  test('chrome graduated: Kortix in Chrome needs no flag and a stored override is inert', () => {
    // 2026-11-24: every project gets Kortix in Chrome wherever the API serves
    // /v1/chrome (KORTIX_CHROME_ENABLED, the only off switch). A stored `false`
    // must not resurface as a key or a catalog row.
    expect(isFeatureFlagKey('chrome')).toBe(false);
    const metadata = { experimental: { chrome: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('chrome');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('chrome');
  });

  test('pooled_provider_secrets graduated: provider keys need no flag and a stored override is inert', () => {
    // 2026-11-12: named provider keys, sharing, per-session key selection and
    // named ChatGPT/Claude sign-ins are on for every project. A stored `false`
    // must not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('pooled_provider_secrets')).toBe(false);
    const metadata = { experimental: { pooled_provider_secrets: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('pooled_provider_secrets');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('pooled_provider_secrets');
  });

  test('notification_center graduated: notifications are on for every project and a stored override is inert', () => {
    // 2026-11-06: inbox rows, Web Push, mobile push, follows and alerts run for
    // every project; email is opt-in per kind. A project that stored
    // `experimental.notification_center` keeps the value in metadata; it must
    // not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('notification_center')).toBe(false);
    const metadata = { experimental: { notification_center: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('notification_center');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('notification_center');
  });

  test('event_triggers is a beta, explicit opt-in flag offered everywhere', () => {
    expect(findCatalogFlag('event_triggers')).toMatchObject({
      name: 'Composio event triggers',
      stability: 'beta',
      enabled: false,
      operator_only: false,
    });
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'event_triggers')!;
    expect(def.enforcement).toBe('routes');
    expect(def.available()).toBe(true);
    expect(def.platformDefault()).toBe(false);
    expect(resolveFeatureFlag({}, 'event_triggers')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { event_triggers: true } }, 'event_triggers')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { event_triggers: false } }, 'event_triggers')).toBe(false);
  });

  test('sidebar_rail is an experimental, explicit opt-in flag: off by default, a stored true turns the rail on', () => {
    expect(findCatalogFlag('sidebar_rail')).toMatchObject({
      name: 'Sidebar rail',
      stability: 'experimental',
      enabled: false,
      operator_only: false,
    });
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'sidebar_rail')!;
    expect(def.enforcement).toBe('ui-only');
    expect(def.platformDefault()).toBe(false);
    expect(resolveFeatureFlag({}, 'sidebar_rail')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { sidebar_rail: true } }, 'sidebar_rail')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { sidebar_rail: false } }, 'sidebar_rail')).toBe(false);
  });

  test('review_outcome is on by default and enforced on its routes; a stored false turns it off', () => {
    expect(findCatalogFlag('review_outcome')).toMatchObject({ enabled: true, default_enabled: true, wip: false });
    expect(resolveFeatureFlag({}, 'review_outcome')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { review_outcome: false } }, 'review_outcome')).toBe(false);
  });

  test('review_automation is an experimental, explicit opt-in flag enforced by its jobs: off by default, a stored true turns it on', () => {
    expect(findCatalogFlag('review_automation')).toMatchObject({
      name: 'Review reminders',
      stability: 'experimental',
      enabled: false,
      operator_only: false,
    });
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'review_automation')!;
    expect(def.enforcement).toBe('behavioral');
    expect(def.platformDefault()).toBe(false);
    expect(resolveFeatureFlag({}, 'review_automation')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { review_automation: true } }, 'review_automation')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { review_automation: false } }, 'review_automation')).toBe(false);
  });

  test('review_home graduated: it is no flag, and the project still sends true for older clients', () => {
    expect(buildFeatureFlagCatalog({}).some((f) => (f.key as string) === 'review_home')).toBe(false);
    expect(REGISTERED_FEATURE_FLAGS.some((f) => (f.key as string) === 'review_home')).toBe(false);
  });

  test('workspace settings no longer have a switch, even with an old opt-out', () => {
    const catalog = buildFeatureFlagCatalog({ experimental: { simple_workspace: false } });
    expect(catalog.some((flag) => (flag.key as string) === 'simple_workspace')).toBe(false);
  });

  test('agent_rail is an experimental, explicit opt-in flag: off by default, a stored true turns the agent rail on', () => {
    expect(findCatalogFlag('agent_rail')).toMatchObject({ name: 'Agent rail', stability: 'experimental', enabled: false, operator_only: false });
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'agent_rail')!;
    expect(def.enforcement).toBe('ui-only');
    expect(resolveFeatureFlag({}, 'agent_rail')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { agent_rail: true } }, 'agent_rail')).toBe(true);
  });

  test('connectors_v2 and connectors_api_discover graduated: one catalog for every project, a stored override is inert', () => {
    // 2026-10-24: the Kortix catalog (MCP apps, integrations.sh, Composio) is the
    // only connectors path. Projects that stored either key keep the value in
    // metadata; it must not resurface as a key, a catalog row, or a gate.
    for (const key of ['connectors_v2', 'connectors_api_discover']) {
      expect(isFeatureFlagKey(key)).toBe(false);
      const metadata = { experimental: { [key]: false } };
      expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain(key);
      expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain(key);
    }
  });

  test('channels (legacy, on Spaces) is hidden: off by default, listed read-only only while on, listed right before chat was', () => {
    expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain('channels');
    expect(resolveFeatureFlag({}, 'channels')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { channels: true } }, 'channels')).toBe(true);
    expect(buildFeatureFlagCatalog({ experimental: { channels: true } }).find((f) => f.key === 'channels')).toMatchObject({
      stability: 'experimental',
      enabled: true,
      operator_only: true,
    });
    const keys = REGISTERED_FEATURE_FLAGS.map((flag) => flag.key);
    expect(keys.indexOf('channels')).toBe(keys.indexOf('chat') - 1);
  });

  test('chat is withdrawn into channels: not listed, and resolves exactly as channels', () => {
    expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain('chat');
    expect(resolveFeatureFlag({}, 'chat')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { channels: true } }, 'chat')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { channels: true, chat: false } }, 'chat')).toBe(true);
    // A stored chat override from before the merge no longer counts: the project turns on channels.
    expect(resolveFeatureFlag({ experimental: { chat: true } }, 'chat')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { channels: false, chat: true } }, 'chat')).toBe(false);
    expect(resolveFeatureFlags({ experimental: { channels: true } })).toMatchObject({ channels: true, chat: true });
  });

  test('chat_input, chat_front and spaces_proactive are withdrawn: never listed, always off', () => {
    const on = { experimental: { channels: true, chat: true, chat_input: true, chat_front: true, spaces_proactive: true } };
    for (const key of ['chat_input', 'chat_front', 'spaces_proactive'] as const) {
      expect(resolveFeatureFlag(on, key)).toBe(false);
      expect(buildFeatureFlagCatalog(on).map((f) => f.key)).not.toContain(key);
    }
  });

  test('the legacy Channels and One chat overrides are inert: chat follows channels only', () => {
    expect(resolveFeatureFlag({ experimental: { project_channels: true } }, 'chat')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { infinichat: true } }, 'chat')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { project_channels: true, infinichat: true, channels: true } }, 'chat')).toBe(true);
    for (const key of ['project_channels', 'infinichat']) {
      expect(isFeatureFlagKey(key)).toBe(false);
      expect(buildFeatureFlagCatalog({}).map((flag) => flag.key as string)).not.toContain(key);
    }
  });

  test('session_transcript_history graduated: saved history has no off switch and a stored override is inert', () => {
    // Saved history is how web, mobile and the CLI show a session while its
    // computer is off. Projects that stored `false` keep theirs too.
    expect(isFeatureFlagKey('session_transcript_history')).toBe(false);
    const metadata = { experimental: { session_transcript_history: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('session_transcript_history');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain(
      'session_transcript_history',
    );
  });

  test('shared_drives defaults ON platform-wide and is turned off only explicitly', () => {
    expect(resolveFeatureFlag({}, 'shared_drives')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { shared_drives: false } }, 'shared_drives')).toBe(false);
  });

  test('marketplace withdrawn: the marketplace was removed and a stored override is inert', () => {
    // 13 prod workspaces stored a value (11 true, 2 false) before 2026-11-20.
    // It must not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('marketplace')).toBe(false);
    const metadata = { experimental: { marketplace: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('marketplace');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('marketplace');
  });

  test('calendar withdrawn: the calendar was removed and a stored override is inert', () => {
    // Dev workspaces stored `calendar: true` before 2026-12-04. It must not
    // resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('calendar')).toBe(false);
    const metadata = { experimental: { calendar: true } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('calendar');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('calendar');
  });

  test('teams graduated: every project can connect Teams and a stored override is inert', () => {
    // Projects that turned Teams on or off while it was a flag keep the value
    // in metadata. It must not resurface as a key, a catalog row, or a gate.
    expect(isFeatureFlagKey('teams')).toBe(false);
    const metadata = { experimental: { teams: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('teams');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('teams');
    expect(config).not.toHaveProperty('TEAMS_CHANNEL_ENABLED');
  });

  test('config_releases graduated: every session runs a config release and a stored override is inert', () => {
    // A project that turned config releases on or off while they were a flag
    // keeps the value in metadata. It must not resurface as a key, a catalog
    // row, or a gate: a stored `false` no longer sends a session back to its
    // workspace config dir.
    expect(isFeatureFlagKey('config_releases')).toBe(false);
    const metadata = { experimental: { config_releases: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('config_releases');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('config_releases');
  });


  test('session_log_restore graduated (2026-11-05): every box restores from the log when behind, and a stored override is inert', () => {
    // A project an operator turned off keeps `experimental.session_log_restore: false` in metadata.
    // It must not resurface as a key, a catalog row, or a deployment default.
    expect(isFeatureFlagKey('session_log_restore')).toBe(false);
    const metadata = { experimental: { session_log_restore: false } };
    expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain('session_log_restore');
    expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain('session_log_restore');
    expect(config).not.toHaveProperty('SESSION_LOG_RESTORE_DEFAULT_ENABLED');
  });

  test('non-boolean stored values are treated as "no override"', () => {
    for (const garbage of ['true', 1, 0, null, [], {}, 'yes']) {
      expect(resolveFeatureFlag({ experimental: { shared_drives: garbage } }, 'shared_drives')).toBe(
        resolveFeatureFlag({}, 'shared_drives'),
      );
    }
  });

  test('a malformed experimental subtree never throws', () => {
    for (const metadata of [null, undefined, {}, { experimental: null }, { experimental: 'x' }, []]) {
      expect(typeof resolveFeatureFlag(metadata, 'reminders')).toBe('boolean');
      expect(typeof resolveFeatureFlag(metadata, 'shared_drives')).toBe('boolean');
    }
  });
});

describe('resolveFeatureFlags', () => {
  test('returns a boolean for every registered key', () => {
    const map = resolveFeatureFlags({ experimental: { reminders: false } });
    expect(Object.keys(map).sort()).toEqual([...FEATURE_FLAG_KEYS].sort());
    for (const key of FEATURE_FLAG_KEYS) {
      expect(typeof map[key]).toBe('boolean');
    }
    expect(map.reminders).toBe(false);
  });

  test('a stored override for a graduated key is inert', () => {
    // Review Center graduated out of the flag system. Projects that toggled it
    // before graduation still carry `experimental.review_center` in metadata.
    // That value must not resurface as a key, a catalog row, or a gate.
    // `meta_agent` was removed the same way on 2026-11-02, and
    // `warm_sessions` on 2026-11-03: a stored `true` turns nothing on.
    const metadata = { experimental: { review_center: false, meta_agent: false, warm_sessions: true, reminders: false } };
    for (const key of ['review_center', 'meta_agent', 'warm_sessions']) {
      expect(isFeatureFlagKey(key)).toBe(false);
      expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key as string)).not.toContain(key);
    }
    expect(Object.keys(resolveFeatureFlags(metadata)).sort()).toEqual([...FEATURE_FLAG_KEYS].sort());
    expect(resolveFeatureFlags(metadata).reminders).toBe(false);
  });
});

describe('buildFeatureFlagCatalog', () => {
  test('describes each flag with effective + overridden state', () => {
    const catalog = buildFeatureFlagCatalog({ experimental: { reminders: false } });

    const reminders = catalog.find((f) => f.key === 'reminders');
    if (!reminders) throw new Error('Missing Reminders flag');
    expect(reminders.name).toBeTruthy();
    expect(reminders.description).toBeTruthy();
    expect(reminders.enabled).toBe(false);
    expect(reminders.overridden).toBe(true);
    expect(typeof reminders.available).toBe('boolean');
  });

  test('an override keeps reporting the platform default it replaced', () => {
    // Loops (`reminders`) is available everywhere and on by default. A project
    // that switched it off and on again is overridden either way, and the
    // catalog still says what a reset would return it to.
    for (const choice of [false, true]) {
      const reminders = buildFeatureFlagCatalog({ experimental: { reminders: choice } }).find(
        (f) => f.key === 'reminders',
      );
      expect(reminders?.overridden).toBe(true);
      expect(reminders?.enabled).toBe(choice);
      expect(reminders?.default_enabled).toBe(true);
    }
    // Without an override the default is the effective state.
    for (const f of buildFeatureFlagCatalog({})) expect(f.default_enabled).toBe(f.enabled);
  });

  test('an unavailable flag is never enabled', () => {
    const everythingOn = Object.fromEntries(FEATURE_FLAG_KEYS.map((key) => [key, true]));
    for (const f of buildFeatureFlagCatalog({ experimental: everythingOn })) {
      if (!f.available) expect(f.enabled).toBe(false);
    }
  });
});

/**
 * A hidden flag is RESOLVABLE but UNADVERTISED (registry header, "Hidden
 * flags"). The four properties below are the whole contract, and each one is a
 * different way to get it wrong: `available: () => false` would break (a);
 * dropping the entry from FLAGS would break (b); listing it while off would
 * break (c); hiding it while on would break (c2) and leave agents blind to an
 * enabled surface; filtering `isFeatureFlagKey` through the catalog would
 * break (d) and take the operator lever with it.
 */
describe('catalogHidden', () => {
  test('eight flags are hidden today: hiding one is a dated, reviewed decision', () => {
    // `apps` graduated (2026-10-14), `session_log` (2026-10-22), `session_log_restore` (2026-11-05),
    // `workspace_volume` (2026-11-23) and `meta_agent` was removed (2026-11-02): none is a flag.
    // The Config Volume Plan adds `config_volume`, `change_request_automerge` and
    // `change_request_lifecycle`: operator-only until the plan graduates them.
    // The Drive-style Access Plan adds `path_access` until A8.5 folds it into `config_volume`.
    // Managed PI adds `managed_pi` (2026-12-11): operator-only while sessions on Platinum's
    // managed agents are experimental.
    // Kortix core v2 hides the legacy `channels` (2026-12-15): Settings offers one switch, `kortix_v2_ux`;
    // `channels` is deleted with Spaces.
    // Memory v2 (KRTX-5903, 2026-12-22) is operator-only during rollout.
    // The One Tree Plan adds `config_one_tree` (2026-12-23): operator-only until its last phase makes it
    // the behavior of `config_volume`.
    expect([...HIDDEN_KEYS].sort()).toEqual(['change_request_automerge', 'change_request_lifecycle', 'channels', 'config_one_tree', 'config_volume', 'managed_pi', 'memory_v2', 'path_access']);
  });

  for (const key of HIDDEN_KEYS) {
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === key);
    if (!def) throw new Error(`Missing registered flag: ${key}`);
    // A flag that builds on another (`requires`) is checked with that one on.
    const required = def.requires ? { [def.requires]: true } : {};
    const requiredOn = def.requires ? resolveFeatureFlag({ experimental: required }, def.requires) : true;

    test(`${key}: (a) still resolves to its platform default`, () => {
      // Hidden means "not offered", never "forced off".
      expect(resolveFeatureFlag({}, key)).toBe(def.available() && def.platformDefault());
      expect(resolveFeatureFlags({})[key]).toBe(resolveFeatureFlag({}, key));
    });

    test(`${key}: (b) still honours an explicit project override`, () => {
      expect(resolveFeatureFlag({ experimental: { ...required, [key]: false } }, key)).toBe(false);
      expect(resolveFeatureFlag({ experimental: { ...required, [key]: true } }, key)).toBe(def.available() && requiredOn);
    });

    test(`${key}: (c) is absent from the catalog while off`, () => {
      // An overridden-off hidden flag must not reappear as a row someone can flip.
      if (!resolveFeatureFlag({}, key)) expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain(key);
      expect(buildFeatureFlagCatalog({ experimental: { [key]: false } }).map((f) => f.key)).not.toContain(key);
    });

    test(`${key}: (c2) is listed read-only (operator_only) while on, so agents see it`, () => {
      const row = buildFeatureFlagCatalog({ experimental: { ...required, [key]: true } }).find((f) => f.key === key);
      if (!def.available() || !requiredOn) {
        // Unavailable on this host: it resolves off, so it stays unlisted.
        expect(row).toBeUndefined();
        return;
      }
      expect(row).toMatchObject({ key, enabled: true, overridden: true, operator_only: true });
    });

    test(`${key}: (d) is a known key, writable only by a platform operator`, () => {
      // The route validates the body with `isFeatureFlagKey`, then refuses an
      // operator-only flag to anyone but a platform operator
      // (project-settings.ts patchFeatureFlagHandler). Flows APP-CVX-1 and
      // AGP-3 cover the HTTP round trip.
      expect(isFeatureFlagKey(key)).toBe(true);
      expect(isOperatorOnlyFeatureFlag(key)).toBe(true);
    });
  }

  test('every offered flag is a project flag writable by project admins (operator_only false); a hidden flag that is on is listed read-only', () => {
    for (const f of buildFeatureFlagCatalog({})) {
      expect(f.scope).toBe('project');
      const hidden = HIDDEN_KEYS.includes(f.key);
      expect(f.operator_only).toBe(hidden);
      expect(isOperatorOnlyFeatureFlag(f.key)).toBe(hidden);
    }
  });
});

describe('path_access and KORTIX_PATH_ACCESS', () => {
  const saved = { pathAccess: config.KORTIX_PATH_ACCESS, configVolumes: config.KORTIX_CONFIG_VOLUMES, platinumKey: config.PLATINUM_API_KEY };
  beforeEach(() => {
    // `config_volume` is available only with a Platinum key and without its kill switch.
    config.PLATINUM_API_KEY = 'pt_synthetic_path_access';
    config.KORTIX_CONFIG_VOLUMES = '';
  });
  afterEach(() => {
    config.KORTIX_PATH_ACCESS = saved.pathAccess;
    config.KORTIX_CONFIG_VOLUMES = saved.configVolumes;
    config.PLATINUM_API_KEY = saved.platinumKey;
  });
  const withSwitch = (value: string | undefined, run: () => void) => {
    config.KORTIX_PATH_ACCESS = value ?? '';
    run();
  };
  const stored = (pathAccess: boolean | undefined, configVolume: boolean | undefined) => ({
    experimental: {
      ...(pathAccess === undefined ? {} : { path_access: pathAccess }),
      ...(configVolume === undefined ? {} : { config_volume: configVolume }),
    },
  });

  test('is an operator-only, hidden, experimental flag that builds on config_volume', () => {
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'path_access')!;
    expect(def.catalogHidden).toBe(true);
    expect(def.stability).toBe('experimental');
    expect(def.enforcement).toBe('behavioral');
    expect(def.requires).toBe('config_volume');
    expect(requiredFeatureFlag('path_access')).toBe('config_volume');
    expect(requiredFeatureFlag('config_volume')).toBeNull();
    expect(isOperatorOnlyFeatureFlag('path_access')).toBe(true);
  });

  test('unset: the project decides, default off; on only while config_volume is on', () => {
    for (const value of [undefined, '', '  ', 'maybe']) {
      withSwitch(value, () => {
        expect(pathAccessSwitch()).toBeNull();
        expect(resolveFeatureFlag({}, 'path_access')).toBe(false);
        expect(resolveFeatureFlag(stored(true, true), 'path_access')).toBe(true);
        expect(resolveFeatureFlag(stored(true, false), 'path_access')).toBe(false);
        expect(resolveFeatureFlag(stored(true, undefined), 'path_access')).toBe(false);
        expect(resolveFeatureFlag(stored(false, true), 'path_access')).toBe(false);
        expect(resolveFeatureFlags(stored(true, true)).path_access).toBe(true);
      });
    }
  });

  test('the fold (A8.5): no `on` any more, never a default; a workspace switches with config_volume unless it stores false or the kill switch is off', () => {
    for (const value of ['on', 'ON', ' on ', '1', 'true', 'yes', undefined]) {
      withSwitch(value, () => {
        expect(pathAccessSwitch()).toBeNull();
        expect(resolveFeatureFlag(stored(undefined, true), 'path_access')).toBe(false);
        expect(pathAccessFoldsIn(stored(undefined, true))).toBe(true);
        expect(pathAccessFoldsIn(stored(true, true))).toBe(true);
        expect(pathAccessFoldsIn(stored(false, true))).toBe(false);
      });
    }
    withSwitch('off', () => expect(pathAccessFoldsIn(stored(undefined, true))).toBe(false));
  });

  test('off (or 0/false/no): the kill switch, off for every project whatever is stored', () => {
    for (const value of ['off', 'OFF', '0', 'false', 'no']) {
      withSwitch(value, () => {
        expect(pathAccessSwitch()).toBe('off');
        expect(resolveFeatureFlag(stored(true, true), 'path_access')).toBe(false);
        expect(buildFeatureFlagCatalog(stored(true, true)).map((f) => f.key)).not.toContain('path_access');
      });
    }
  });

  test('the config_volume kill switch turns path_access off too', () => {
    withSwitch(undefined, () => {
      config.KORTIX_CONFIG_VOLUMES = 'off';
      expect(resolveFeatureFlag(stored(true, true), 'path_access')).toBe(false);
    });
  });
});

describe('config_volume and KORTIX_CONFIG_VOLUMES', () => {
  const original = config.KORTIX_CONFIG_VOLUMES;
  const originalPlatinumKey = config.PLATINUM_API_KEY;
  // A config volume is a Platinum volume: the flag is available only with a Platinum key.
  beforeAll(() => {
    config.PLATINUM_API_KEY = 'pt_synthetic_feature_flags';
  });
  afterAll(() => {
    config.PLATINUM_API_KEY = originalPlatinumKey;
  });
  const withSwitch = (value: string | undefined, run: () => void) => {
    config.KORTIX_CONFIG_VOLUMES = value ?? '';
    try {
      run();
    } finally {
      config.KORTIX_CONFIG_VOLUMES = original;
    }
  };
  const stored = (value: boolean) => ({ experimental: { config_volume: value } });

  test('is an operator-only, hidden, experimental flag that no code reads yet', () => {
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'config_volume')!;
    expect(def.catalogHidden).toBe(true);
    expect(def.stability).toBe('experimental');
    expect(def.enforcement).toBe('behavioral');
    expect(isOperatorOnlyFeatureFlag('config_volume')).toBe(true);
  });

  test('unset: the project decides, default off', () => {
    for (const value of [undefined, '', '  ', 'maybe']) {
      withSwitch(value, () => {
        expect(configVolumesSwitch()).toBeNull();
        expect(resolveFeatureFlag({}, 'config_volume')).toBe(false);
        expect(resolveFeatureFlag(stored(true), 'config_volume')).toBe(true);
        expect(resolveFeatureFlag(stored(false), 'config_volume')).toBe(false);
      });
    }
  });

  test('on (or 1/true/yes): the default is on for a project with no choice, and an explicit false keeps one project off', () => {
    for (const value of ['on', 'ON', ' on ', '1', 'true', 'yes']) {
      withSwitch(value, () => {
        expect(configVolumesSwitch()).toBe('on');
        expect(resolveFeatureFlag({}, 'config_volume')).toBe(true);
        expect(resolveFeatureFlag(stored(true), 'config_volume')).toBe(true);
        expect(resolveFeatureFlag(stored(false), 'config_volume')).toBe(false);
        expect(resolveFeatureFlag(null, 'config_volume')).toBe(true);
      });
    }
  });

  test('off (or 0/false/no): the kill switch, off for every project whatever is stored', () => {
    for (const value of ['off', 'OFF', '0', 'false', 'no']) {
      withSwitch(value, () => {
        expect(configVolumesSwitch()).toBe('off');
        expect(resolveFeatureFlag({}, 'config_volume')).toBe(false);
        expect(resolveFeatureFlag(stored(true), 'config_volume')).toBe(false);
        expect(resolveFeatureFlags(stored(true)).config_volume).toBe(false);
        expect(buildFeatureFlagCatalog(stored(true)).map((f) => f.key)).not.toContain('config_volume');
      });
    }
  });

  test('without a Platinum key: off for a stored true and for the switch on, and not in the catalog', () => {
    config.PLATINUM_API_KEY = '';
    try {
      for (const value of [undefined, 'on']) {
        withSwitch(value, () => {
          expect(REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'config_volume')!.available()).toBe(false);
          expect(resolveFeatureFlag(stored(true), 'config_volume')).toBe(false);
          expect(resolveFeatureFlag({}, 'config_volume')).toBe(false);
          expect(buildFeatureFlagCatalog(stored(true)).map((f) => f.key)).not.toContain('config_volume');
        });
      }
    } finally {
      config.PLATINUM_API_KEY = 'pt_synthetic_feature_flags';
    }
  });

  test('absent from the catalog Settings reads while off; listed read-only (operator_only) while on', () => {
    withSwitch(undefined, () => {
      expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain('config_volume');
      expect(buildFeatureFlagCatalog(stored(false)).map((f) => f.key)).not.toContain('config_volume');
      expect(buildFeatureFlagCatalog(stored(true)).find((f) => f.key === 'config_volume')).toMatchObject({
        enabled: true,
        overridden: true,
        operator_only: true,
      });
    });
  });
});

describe('change_request_automerge', () => {
  test('is a hidden, operator-only flag, default off (auto-merge reads it: change-request-automerge.ts)', () => {
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'change_request_automerge')!;
    expect(def.catalogHidden).toBe(true);
    expect(def.available()).toBe(true);
    expect(def.platformDefault()).toBe(false);
    expect(def.enforcement).toBe('behavioral');
    expect(isOperatorOnlyFeatureFlag('change_request_automerge')).toBe(true);
  });

  test('off: the default, and an explicit false', () => {
    expect(resolveFeatureFlag({}, 'change_request_automerge')).toBe(false);
    expect(resolveFeatureFlag(null, 'change_request_automerge')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { change_request_automerge: false } }, 'change_request_automerge')).toBe(false);
    expect(resolveFeatureFlags({}).change_request_automerge).toBe(false);
  });

  test('on: only a stored true turns it on', () => {
    expect(resolveFeatureFlag({ experimental: { change_request_automerge: true } }, 'change_request_automerge')).toBe(true);
    expect(resolveFeatureFlags({ experimental: { change_request_automerge: true } }).change_request_automerge).toBe(true);
  });

  test('absent from the catalog Settings reads while off; listed read-only (operator_only) while on', () => {
    expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain('change_request_automerge');
    expect(
      buildFeatureFlagCatalog({ experimental: { change_request_automerge: false } }).map((f) => f.key),
    ).not.toContain('change_request_automerge');
    expect(
      buildFeatureFlagCatalog({ experimental: { change_request_automerge: true } }).find(
        (f) => f.key === 'change_request_automerge',
      ),
    ).toMatchObject({ enabled: true, overridden: true, operator_only: true, default_enabled: false });
  });
});

describe('change_request_lifecycle', () => {
  test('is a hidden, operator-only flag, default off', () => {
    const def = REGISTERED_FEATURE_FLAGS.find((f) => f.key === 'change_request_lifecycle')!;
    expect(def.catalogHidden).toBe(true);
    expect(def.available()).toBe(true);
    expect(def.platformDefault()).toBe(false);
    expect(def.enforcement).toBe('behavioral');
    expect(isOperatorOnlyFeatureFlag('change_request_lifecycle')).toBe(true);
  });

  test('off: the default, and an explicit false', () => {
    expect(resolveFeatureFlag({}, 'change_request_lifecycle')).toBe(false);
    expect(resolveFeatureFlag(null, 'change_request_lifecycle')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { change_request_lifecycle: false } }, 'change_request_lifecycle')).toBe(false);
    expect(resolveFeatureFlags({}).change_request_lifecycle).toBe(false);
  });

  test('on: only a stored true turns it on', () => {
    expect(resolveFeatureFlag({ experimental: { change_request_lifecycle: true } }, 'change_request_lifecycle')).toBe(true);
    expect(resolveFeatureFlags({ experimental: { change_request_lifecycle: true } }).change_request_lifecycle).toBe(true);
  });

  test('absent from the catalog Settings reads while off; listed read-only (operator_only) while on', () => {
    expect(buildFeatureFlagCatalog({}).map((f) => f.key)).not.toContain('change_request_lifecycle');
    expect(
      buildFeatureFlagCatalog({ experimental: { change_request_lifecycle: false } }).map((f) => f.key),
    ).not.toContain('change_request_lifecycle');
    expect(
      buildFeatureFlagCatalog({ experimental: { change_request_lifecycle: true } }).find(
        (f) => f.key === 'change_request_lifecycle',
      ),
    ).toMatchObject({ enabled: true, overridden: true, operator_only: true, default_enabled: false });
  });
});

describe('featureDisabledBody', () => {
  test('a chat-gated route points at the legacy channels, the switch that exists', () => {
    expect(featureDisabledBody('chat')).toMatchObject({ feature: 'channels', error: expect.stringContaining('channels is not enabled') });
  });

  test('a route gated on kortix_bot points at v2 UX, the switch that exists', () => {
    expect(featureDisabledBody('kortix_bot')).toMatchObject({ feature: 'kortix_v2_ux', error: expect.stringContaining('Workspace settings') });
  });

  test('carries the machine-readable code and the flag key; points at Settings, or at Kortix for a hidden flag', () => {
    const withdrawnInto: Record<string, string> = { chat: 'channels', kortix_bot: 'kortix_v2_ux' };
    for (const key of FEATURE_FLAG_KEYS) {
      const body = featureDisabledBody(key);
      expect(body.code).toBe(FEATURE_DISABLED_CODE);
      expect(body.code).toBe('feature_disabled');
      // A flag withdrawn into another names the switch a person turns on (`chat` -> `channels`, `kortix_bot` -> `kortix_v2_ux`).
      expect(body.feature).toBe((withdrawnInto[key] ?? key) as typeof body.feature);
      expect(typeof body.error).toBe('string');
      // A hidden flag has no toggle in Settings to point at. No message names an organization.
      expect(body.error).toContain(HIDDEN_KEYS.includes(body.feature) ? 'Contact Kortix' : 'Workspace settings');
      expect(body.error).not.toContain('organization');
    }
  });
});

describe("kortix_v2_ux: one switch for the v2 UX; off equals today's product (Kortix core v2, rule 3)", () => {
  const V2_KEYS = ['kortix_v2_ux', 'kortix_bot'];

  test('no override: kortix_v2_ux and kortix_bot are both off', () => {
    expect(resolveFeatureFlag({}, 'kortix_v2_ux')).toBe(false);
    expect(resolveFeatureFlag({}, 'kortix_bot')).toBe(false);
    expect(resolveFeatureFlags({})).toMatchObject({ kortix_v2_ux: false, kortix_bot: false });
  });

  test('off changes no other flag: every other flag resolves the same with the switch on, off or unset', () => {
    for (const metadata of [{}, { experimental: { channels: true, goals: true, reminders: false } }]) {
      const experimental = (metadata as { experimental?: Record<string, boolean> }).experimental ?? {};
      const unset = resolveFeatureFlags(metadata);
      const off = resolveFeatureFlags({ experimental: { ...experimental, kortix_v2_ux: false } });
      const on = resolveFeatureFlags({ experimental: { ...experimental, kortix_v2_ux: true } });
      for (const key of FEATURE_FLAG_KEYS) {
        if (V2_KEYS.includes(key)) continue;
        expect([key, off[key]]).toEqual([key, unset[key]]);
        expect([key, on[key]]).toEqual([key, unset[key]]);
      }
    }
  });

  test('a project that stored kortix_bot on has both on; its own kortix_v2_ux choice wins', () => {
    expect(resolveFeatureFlag({ experimental: { kortix_bot: true } }, 'kortix_v2_ux')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { kortix_bot: true } }, 'kortix_bot')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { kortix_bot: true, kortix_v2_ux: false } }, 'kortix_v2_ux')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { kortix_bot: true, kortix_v2_ux: false } }, 'kortix_bot')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { kortix_bot: false } }, 'kortix_v2_ux')).toBe(false);
  });

  test('a project that stored kortix_v2_ux on has kortix_bot on: released clients and boxes keep reading it', () => {
    expect(resolveFeatureFlag({ experimental: { kortix_v2_ux: true } }, 'kortix_bot')).toBe(true);
    expect(resolveFeatureFlags({ experimental: { kortix_v2_ux: true } })).toMatchObject({ kortix_v2_ux: true, kortix_bot: true });
  });

  test('the catalog lists kortix_v2_ux and never kortix_bot; it lists channels only while channels is on', () => {
    const off = buildFeatureFlagCatalog({});
    expect(off.map((f) => f.key)).not.toContain('kortix_bot');
    expect(off.map((f) => f.key)).not.toContain('channels');
    expect(off.find((f) => f.key === 'kortix_v2_ux')).toMatchObject({
      name: 'v2 UX',
      stability: 'experimental',
      enabled: false,
      overridden: false,
      default_enabled: false,
      operator_only: false,
      wip: true,
    });
    const carried = buildFeatureFlagCatalog({ experimental: { kortix_bot: true } });
    expect(carried.map((f) => f.key)).not.toContain('kortix_bot');
    expect(carried.find((f) => f.key === 'kortix_v2_ux')).toMatchObject({ enabled: true, overridden: true });
    const legacy = buildFeatureFlagCatalog({ experimental: { channels: true } });
    expect(legacy.find((f) => f.key === 'channels')).toMatchObject({ enabled: true, operator_only: true });
    expect(legacy.find((f) => f.key === 'kortix_v2_ux')).toMatchObject({ enabled: false });
  });

  test('a write of kortix_bot stores kortix_v2_ux; kortix_bot is kortix_v2_ux\'s earlier key', () => {
    expect(featureFlagWriteKey('kortix_bot')).toBe('kortix_v2_ux');
    expect(featureFlagWriteKey('chat')).toBe('channels');
    expect(featureFlagWriteKey('kortix_v2_ux')).toBe('kortix_v2_ux');
    expect(featureFlagWriteKey('goals')).toBe('goals');
    // write.ts stores kortix_bot with every write of kortix_v2_ux (MIRRORED_EARLIER) and clears it on a reset
    // (integration-feature-flag-toggle-http.test.ts reads the stored keys back).
    expect(RENAMED_FROM.kortix_v2_ux).toEqual(['kortix_bot']);
  });

  test('sidebar_rail is its own switch: neither flag changes the other', () => {
    for (const v2 of [undefined, false, true]) {
      for (const rail of [undefined, false, true]) {
        const experimental = { ...(v2 === undefined ? {} : { kortix_v2_ux: v2 }), ...(rail === undefined ? {} : { sidebar_rail: rail }) };
        const resolved = resolveFeatureFlags({ experimental });
        expect([v2, rail, resolved.kortix_v2_ux, resolved.sidebar_rail]).toEqual([v2, rail, v2 === true, rail === true]);
      }
    }
    expect(featureFlagWriteKey('sidebar_rail')).toBe('sidebar_rail');
  });

  test('channels: a project admin may turn it off or reset it; only an operator turns it on', () => {
    expect(isOperatorOnlyFeatureFlag('channels', true)).toBe(true);
    expect(isOperatorOnlyFeatureFlag('channels', false)).toBe(false);
    expect(isOperatorOnlyFeatureFlag('channels', null)).toBe(false);
    expect(isOperatorOnlyFeatureFlag('channels')).toBe(true);
    expect(isOperatorOnlyFeatureFlag('config_volume', false)).toBe(true);
    expect(isOperatorOnlyFeatureFlag('kortix_v2_ux', true)).toBe(false);
  });
});


describe('artifacts graduated and artifact_comments removed (2026-11-06)', () => {
  test('neither is a flag, and a stored override of either is inert', () => {
    const metadata = { experimental: { artifacts: false, artifact_comments: true } };
    for (const key of ['artifacts', 'artifact_comments']) {
      expect(isFeatureFlagKey(key)).toBe(false);
      expect(Object.keys(resolveFeatureFlags(metadata))).not.toContain(key);
      expect(buildFeatureFlagCatalog(metadata).map((flag) => flag.key)).not.toContain(key);
    }
  });
});

test('agent_vault keeps the choice a workspace made under its earlier key, agent_authenticator', () => {
  expect(resolveFeatureFlag({ experimental: { agent_authenticator: true } }, 'agent_vault')).toBe(true);
  expect(resolveFeatureFlag({ experimental: { agent_authenticator: true, agent_vault: false } }, 'agent_vault')).toBe(false);
  expect(resolveFeatureFlag({}, 'agent_vault')).toBe(false);
});

describe('platinum_browser: one switch for the Platinum browser (2026-12-05)', () => {
  const settings = config as { PLATINUM_API_URL?: string; PLATINUM_API_KEY?: string };
  const before = { url: settings.PLATINUM_API_URL, key: settings.PLATINUM_API_KEY };
  beforeAll(() => {
    settings.PLATINUM_API_URL = 'https://platinum.example.test';
    settings.PLATINUM_API_KEY = 'test-key';
  });
  afterAll(() => {
    settings.PLATINUM_API_URL = before.url;
    settings.PLATINUM_API_KEY = before.key;
  });

  test('a workspace that had either earlier flag on has it on; its own choice wins; off by default', () => {
    expect(resolveFeatureFlag({ experimental: { browser_accounts: true } }, 'platinum_browser')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { session_browser: true } }, 'platinum_browser')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { browser_accounts: false, session_browser: true } }, 'platinum_browser')).toBe(true);
    expect(resolveFeatureFlag({ experimental: { browser_accounts: false, session_browser: false } }, 'platinum_browser')).toBe(false);
    expect(resolveFeatureFlag({ experimental: { browser_accounts: true, platinum_browser: false } }, 'platinum_browser')).toBe(false);
    expect(resolveFeatureFlag({}, 'platinum_browser')).toBe(false);
  });

  test('Settings lists one entry, Agent browser, and neither earlier key is a flag', () => {
    const browsers = buildFeatureFlagCatalog({ experimental: { session_browser: true } }).filter((flag) => /browser/i.test(`${flag.key} ${flag.name}`));
    expect(browsers).toEqual([expect.objectContaining({ key: 'platinum_browser', name: 'Agent browser', enabled: true, overridden: true, wip: true })]);
    for (const key of ['browser_accounts', 'session_browser']) expect(isFeatureFlagKey(key)).toBe(false);
  });
});

describe('experimental flags (Marko, 2026-12-04)', () => {
  const listed = REGISTERED_FEATURE_FLAGS.filter((f) => !f.withdrawn && !f.catalogHidden);

  test('a listed flag that is not experimental is on by default for every project', () => {
    const notExperimental = listed.filter((f) => !f.wip);
    expect(notExperimental.map((f) => f.key).sort()).toEqual(['reminders', 'review_outcome', 'shared_drives']);
    for (const f of notExperimental) expect(f.platformDefault()).toBe(true);
  });

  test('the catalog carries the experimental mark', () => {
    expect(findCatalogFlag('agent_rail').wip).toBe(true);
    expect(findCatalogFlag('us_region').wip).toBe(true);
    expect(findCatalogFlag('reminders').wip).toBe(false);
  });
});
