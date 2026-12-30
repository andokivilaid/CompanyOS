/**
 * The caller's rights on one Bot (v1, flag `kortix_v2_ux`). Pure: the service
 * reads the facts (agent grants, the agent profile, the caller's rights) and
 * this file decides.
 *
 * - `use`: the caller may run the agent: the same agent gate a session create
 *   asks (`filterAccessibleObjects` on object `agent`), and the agent is enabled.
 * - `configure`: the Personal Bot's owner (`agent_profiles.owner_user_id`) or a
 *   person who holds `project.agent.write` and whose agent scope does not hide
 *   the agent (`hiddenResourcesForWrite`, the rule of `PUT /agents/:name/config`).
 *   A session-bound credential (a box
 *   token) never configures, whatever its user may do.
 * - `share`: the same set as `configure`.
 *
 * A Bot the caller can neither use nor configure is `404 bot_not_found`
 * (`botVisible`). My Kortix (`builtin`) is configured only by agent writers,
 * and only its capability list (`capabilities`): it never mounts a Drive
 * folder (`agentFolderEligible`), so `drive_enabled` is refused too.
 */
import type { BotAccess } from '@kortix/api-contract';

export interface BotAccessFacts {
  /** The agent gate lets the caller run this agent. */
  mayRun: boolean;
  /** The caller's agent scope hides this agent from their writes. */
  hidden: boolean;
  /** `agents.<slug>.enabled` is not false. */
  enabled: boolean;
  /** My Kortix, the platform's own agent. */
  builtin: boolean;
  /** `agent_profiles.owner_user_id`; null for a Team Bot or an agent made outside Bots. */
  ownerUserId: string | null;
}

export interface BotAccessCaller {
  userId: string;
  mayWriteAgents: boolean;
  sessionBound: boolean;
}

export function agentBotAccess(facts: BotAccessFacts, caller: BotAccessCaller): BotAccess {
  const owner = !facts.builtin && facts.ownerUserId !== null && facts.ownerUserId === caller.userId;
  const configure = !caller.sessionBound && (owner || (caller.mayWriteAgents && !facts.hidden));
  return { use: facts.mayRun && facts.enabled, configure, share: configure };
}

/** The caller sees the Bot: they may use it, or configure it. */
export function botVisible(access: BotAccess): boolean {
  return access.use || access.configure;
}

/**
 * The keys of a Bot change that My Kortix accepts: its prompt and name are
 * platform-owned, its model is a workspace setting (`PUT /model-defaults`, scope
 * `agent`) and not a key of its config block, and it has no Drive folder (`drive_enabled` would be
 * stored and never applied).
 */
export const BUILTIN_BOT_EDITABLE = ['capabilities', 'review_policy'] as const;

/** The first key of `input` a built-in Bot refuses, or null. */
export function builtinBotRefusedKey(input: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if (!(BUILTIN_BOT_EDITABLE as readonly string[]).includes(key)) return key;
  }
  return null;
}
