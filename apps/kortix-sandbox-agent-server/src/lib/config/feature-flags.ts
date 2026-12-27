/**
 * Set by the API (projects/lib/session-sandbox-env-build.ts) at provisioning:
 * the project's enabled feature flags, comma-separated. A flag change reaches
 * the next new box of a session, except the flags of the config store
 * ({@link followConfigFlags}): those a running box follows.
 */
export const FEATURE_FLAGS_ENV_NAME = 'KORTIX_FEATURE_FLAGS'

/** The project's enabled flags. */
export function enabledFeatureFlags(env: NodeJS.ProcessEnv | Record<string, string | undefined>): Set<string> {
  return new Set(
    (env[FEATURE_FLAGS_ENV_NAME] ?? '')
      .split(',')
      .map((flag) => flag.trim())
      .filter(Boolean),
  )
}

/** The project flag that serves a workspace's config from its config volume (apps/api feature-flags/registry.ts). */
export const CONFIG_VOLUME_FLAG = 'config_volume'
/** Drive-style access: with it, Git is for workspace admins only. */
export const PATH_ACCESS_FLAG = 'path_access'
/** Every file of the workspace on the config volume, laid out in the session's folder (services/workspace-tree). */
export const ONE_TREE_FLAG = 'config_one_tree'

/** What a config release answer says of how the workspace keeps its files. */
export interface ConfigStoreFacts {
  source_commit: string | null
  source_version: string | null
  view?: { key: string } | null
  one_tree?: boolean
}

/**
 * Bring the config store's flags in {@link FEATURE_FLAGS_ENV_NAME} in line
 * with what the API answered this session. The prompt, the managed skills and
 * the agent's shells read them there on each use, so they follow at once.
 * An answer only adds the flags it shows: an older API says less. A release
 * built from git takes all of them away; an answer that names no source says
 * nothing. True: the flags changed.
 */
export function followConfigFlags(env: NodeJS.ProcessEnv, facts: ConfigStoreFacts): boolean {
  const before = enabledFeatureFlags(env)
  const after = new Set(before)
  if (facts.source_version) after.add(CONFIG_VOLUME_FLAG)
  if (facts.view) after.add(PATH_ACCESS_FLAG)
  if (facts.one_tree) after.add(ONE_TREE_FLAG)
  if (facts.source_commit && !facts.source_version) for (const flag of [CONFIG_VOLUME_FLAG, PATH_ACCESS_FLAG, ONE_TREE_FLAG]) after.delete(flag)
  if (before.size === after.size && [...after].every((flag) => before.has(flag))) return false
  env[FEATURE_FLAGS_ENV_NAME] = [...after].join(',')
  return true
}

/**
 * The flag a skill exists behind: `metadata.kortix-feature-flag` in its SKILL.md
 * frontmatter. Null for an unflagged skill.
 */
export function skillFeatureFlag(skillMd: string): string | null {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMd)?.[1] ?? ''
  return /^\s+kortix-feature-flag:\s*["']?([a-z0-9_]+)["']?\s*$/m.exec(frontmatter)?.[1] ?? null
}
