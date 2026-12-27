import { eq } from 'drizzle-orm';

import { config } from '../../config';
import { agentCapabilityLimit } from '../../connectors/kortix-agent/agent-capabilities-db';
import { withheldCapabilityFlags } from '../../connectors/kortix-agent/agent-capabilities';
import { type FeatureFlagKey, resolveFeatureFlag, resolveFeatureFlags } from '../../feature-flags/registry';
import { db } from '../../shared/db';
import { isPlatinumConfigured } from '../../shared/platinum';
import { AGENT_BROWSER_SESSION_BROWSER_PLUGINS } from '../../snapshots/dockerfile-layer';
import { projectsView } from '../../workspaces/rows';

/**
 * Read by kortixd (lib/config/feature-flags.ts) and the CLI (feature-flags.ts): the project's
 * enabled flags, comma-separated. A managed skill or CLI command behind a flag exists in the box
 * only while the flag is listed. Set at boot; kortixd then keeps the config flags (`config_volume`,
 * `path_access`, `config_one_tree`) current from each config release answer.
 */
export const FEATURE_FLAGS_ENV_NAME = 'KORTIX_FEATURE_FLAGS';

/** kortixd's cap on nested separate sessions (harness/pi/config.ts); its default is 2. */
const SUBAGENT_MAX_DEPTH_ENV_NAME = 'KORTIX_PI_CLOUD_SUBAGENTS_MAX_DEPTH';
/** A talk-only front (`chat_front`) is one level above its worker: one more level keeps the worker's own subagents. */
const FRONT_THREAD_MAX_DEPTH = 3;

/**
 * Graduated keys still listed for sandbox images built before they graduated: such an image
 * withholds the kortix-genui skill unless `genui` is listed. Delete once every served image
 * is newer than 2026-10-24.
 */
const LEGACY_IMAGE_FLAGS = ['genui'];

/**
 * Graduated and still listed wherever the platform stores a Drive: boxes, CLIs
 * and managed skills built before then gate these features on them. `drives`
 * and `volumes` graduated 2026-11-02; `artifacts` (paths in the Drive)
 * 2026-11-06: an older image withholds the kortix-artifacts skill and an older
 * CLI hides `kortix artifacts` unless it is listed.
 */
const DRIVE_FLAGS = ['artifacts', 'drives', 'volumes'];

/**
 * Graduated 2026-11-24 and listed wherever the API serves Kortix in Chrome
 * (KORTIX_CHROME_ENABLED): kortixd withholds the kortix-chrome skill
 * (`kortix-feature-flag: chrome`) and CLIs built before then hide
 * `kortix chrome` unless it is listed.
 */
const CHROME_BOX_FLAG = 'chrome';

/**
 * Goal mode: a chat binds a goal to itself (`kortix goals new --here`) with no
 * `goals` flag. Not a registry flag: the box token that shows `kortix goals`
 * and loads kortixd's goal extension, wherever a Drive can hold a goal. The
 * `goals` flag still gates the Goals page, page goals and the on-idle check.
 */
export const GOAL_MODE_BOX_FLAG = 'goal_mode';

/**
 * `platinum_browser` replaced these two keys on 2026-12-05, and they are listed while it is on: images and
 * CLIs built before then gate the kortix-browser-accounts and kortix-session-browser skills and
 * `kortix browser` on them. Delete once every served image is newer than 2026-12-05.
 */
const PLATINUM_BROWSER_LEGACY_BOX_FLAGS = ['browser_accounts', 'session_browser'];

// replica-local: an empty set that is never written; every replica holds the same one.
const NOTHING_WITHHELD: ReadonlySet<FeatureFlagKey> = new Set();

/**
 * The enabled flags, sorted. `withheld`: capability flags the session's agent
 * may not use (Bots, `kortix_v2_ux`: connectors/kortix-agent/agent-capabilities.ts
 * `withheldCapabilityFlags`); they are left out with everything they add.
 */
export function featureFlagsEnvValue(metadata: unknown, withheld: ReadonlySet<FeatureFlagKey> = NOTHING_WITHHELD): string {
  const flags = Object.entries(resolveFeatureFlags(metadata))
    .filter(([key, on]) => on && !withheld.has(key as FeatureFlagKey))
    .map(([key]) => key);
  return [
    ...flags,
    ...LEGACY_IMAGE_FLAGS,
    ...(isPlatinumConfigured() ? [...DRIVE_FLAGS, GOAL_MODE_BOX_FLAG] : []),
    ...(config.KORTIX_CHROME_ENABLED ? [CHROME_BOX_FLAG] : []),
    // A phone number's calls talk through the box's voice relay (`@kortix/voice`), which
    // kortixd starts only while `voice_call` is listed.
    ...(flags.includes('phone_channel') && !flags.includes('voice_call') ? ['voice_call'] : []),
    ...(flags.includes('platinum_browser') ? PLATINUM_BROWSER_LEGACY_BOX_FLAGS : []),
  ]
    .sort()
    .join(',');
}

/**
 * Characters of page output (snapshot, get text, read) one agent-browser command prints before it cuts the rest
 * with a note: "[truncated: showing 12000 of N chars. Use --max-output to adjust]". The agent reads every byte a
 * command prints in its next model step: on the dev web bench (12-06, 871 steps) a step after more than 12,000
 * characters took 3.5 s p50 against 2.5-2.7 s after a smaller one, and the 4% of outputs above 12,000 characters
 * held 36% of all output characters. Every answer the bench found in an agent-browser output sat within its first
 * 4,100 characters (Booking, eBay and Amazon result pages included); the agent can pass `--max-output` for more.
 */
export const AGENT_BROWSER_MAX_OUTPUT_CHARS = 12_000;

/**
 * The Platinum browser (`platinum_browser`): every agent-browser command in the
 * box launches through the `kortix` plugin, which asks the API for the
 * session's browser: the one the Browser connector opened, else a fresh one
 * (apps/cli/src/commands/browser-provider.ts). Without these two variables
 * agent-browser starts the image's Chromium, as it does in every box without
 * the flag. Its page output is capped at {@link AGENT_BROWSER_MAX_OUTPUT_CHARS}.
 * Boot-only: the box never updates it.
 */
export function sessionBrowserSandboxEnv(metadata: unknown, withheld: ReadonlySet<FeatureFlagKey> = NOTHING_WITHHELD): Record<string, string> {
  if (!resolveFeatureFlag(metadata, 'platinum_browser') || withheld.has('platinum_browser')) return {};
  return {
    AGENT_BROWSER_PROVIDER: 'kortix',
    AGENT_BROWSER_PLUGINS: AGENT_BROWSER_SESSION_BROWSER_PLUGINS,
    AGENT_BROWSER_MAX_OUTPUT: String(AGENT_BROWSER_MAX_OUTPUT_CHARS),
  };
}

/**
 * The box's flag env. `agentName`: the session's agent. With `kortix_v2_ux` on
 * and a capability list on that agent (`agent_profiles.capabilities`), the
 * capability flags it does not hold are withheld; with the flag off no
 * profile is read and the env is the project's alone.
 */
export async function buildFeatureFlagSandboxEnv(projectId: string, agentName?: string | null): Promise<Record<string, string>> {
  const [row] = await db
    .select({ metadata: projectsView.metadata })
    .from(projectsView)
    .where(eq(projectsView.projectId, projectId))
    .limit(1);
  const limit = row ? await agentCapabilityLimit(projectId, row.metadata, agentName) : null;
  const withheld = withheldCapabilityFlags(row?.metadata, limit);
  return {
    [FEATURE_FLAGS_ENV_NAME]: featureFlagsEnvValue(row?.metadata, withheld),
    ...(resolveFeatureFlag(row?.metadata, 'chat_front') ? { [SUBAGENT_MAX_DEPTH_ENV_NAME]: String(FRONT_THREAD_MAX_DEPTH) } : {}),
    ...sessionBrowserSandboxEnv(row?.metadata, withheld),
  };
}
