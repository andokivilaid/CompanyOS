/**
 * Project feature flags as the CLI sees them. A flagged command or system
 * skill is shown and runs ONLY where its flag is known on; anywhere else it is
 * hidden, and running it prints that the flag is off.
 *
 * Where the CLI learns the flags:
 *   • in a session box — KORTIX_FEATURE_FLAGS, the project's enabled flags the
 *     API sets at provisioning (apps/api projects/lib/feature-flag-env.ts);
 *   • elsewhere — the linked project's `experimental_features` from
 *     `GET /projects/:id`. No project, no credential or no answer in time
 *     means the flags are unknown, and a flagged item stays hidden.
 */
import { resolveProjectAuth, takeFlagValue } from './command-helpers.ts';
import { createApiClient } from './api/client.ts';
import { resolveProjectRef } from './project-link.ts';

export const FEATURE_FLAGS_ENV_NAME = 'KORTIX_FEATURE_FLAGS';

type Env = Record<string, string | undefined>;

/** The box's enabled flags, or null outside a session box. */
export function boxFeatureFlags(env: Env = process.env): Set<string> | null {
  const raw = env[FEATURE_FLAGS_ENV_NAME];
  if (raw === undefined) return null;
  return new Set(raw.split(',').map((flag) => flag.trim()).filter(Boolean));
}

interface FeatureRow {
  key: string;
  enabled?: boolean;
}

/**
 * Box tokens that are no workspace flag: the server offers the feature or it does not, and no
 * workspace admin can turn it on. Outside a box, the project row's `experimental[key]` says it.
 * `chrome` graduated on 2026-11-24 (off on a self-hosted server).
 */
const SERVER_FEATURES: Record<string, string> = { chrome: 'Kortix in Chrome' };

/**
 * The enabled flags of the project a command acts on: the box's list, else the
 * project's from the API within `timeoutMs`, else null (unknown). Reads
 * `--project` / `--host` from `argv` without consuming them. Never prompts.
 */
export async function enabledFeatureFlags(
  argv: readonly string[] = [],
  opts: { timeoutMs?: number; env?: Env } = {},
): Promise<Set<string> | null> {
  const box = boxFeatureFlags(opts.env);
  if (box) return box;
  const rest = [...argv];
  let projectArg: string | undefined;
  let hostArg: string | undefined;
  try {
    projectArg = takeFlagValue(rest, ['--project', '--workspace']);
    hostArg = takeFlagValue(rest, ['--host']);
  } catch {
    return null; // a flag without its value: the command itself reports it
  }
  const ref = resolveProjectRef(projectArg);
  const { auth } = resolveProjectAuth({ hostArg });
  if (!ref?.projectId || !auth?.token) return null;
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? 10_000);
  return createApiClient({ apiBase: auth.api_base, token: auth.token, signal: deadline })
    .get<{ experimental?: Record<string, unknown>; experimental_features?: FeatureRow[] }>(`/workspaces/${ref.projectId}`)
    .then((project) => {
      const flags = new Set((project.experimental_features ?? []).filter((r) => r.enabled).map((r) => r.key));
      for (const key of Object.keys(SERVER_FEATURES)) if (project.experimental?.[key] === true) flags.add(key);
      return flags;
    })
    .catch(() => null);
}

/** True for an unflagged item, or a flag in `flags`. */
export function featureShown(flag: string | null | undefined, flags: Set<string> | null): boolean {
  return !flag || flags?.has(flag) === true || (flags !== null && (ALSO_SHOWN_BY[flag] ?? []).some((other) => flags.has(other)));
}

/**
 * A flag that shows a flagged item too: `goal_mode` (a chat binds its own goal) needs `kortix goals` without the `goals` flag.
 * `kortix_bot` shows what `kortix_v2_ux` gates: an older or self-hosted API sends only `kortix_bot`.
 */
const ALSO_SHOWN_BY: Record<string, string[]> = { goals: ['goal_mode'], kortix_v2_ux: ['kortix_bot'] };


/** The one line a hidden item prints instead of itself. */
export function featureOffMessage(what: string, flag: string, flags: Set<string> | null): string {
  const server = SERVER_FEATURES[flag];
  if (server && flags !== null) return `${what} is not available: this Kortix server does not offer ${server}.`;
  if (flags === null) {
    return `${what} is behind the \`${flag}\` feature flag, and this workspace's flags could not be read. Link a workspace (kortix workspaces use) or pass --workspace <id>.`;
  }
  return `${what} is behind the \`${flag}\` feature flag, which is off for this workspace. A workspace admin turns it on: kortix workspaces features enable ${flag}`;
}
