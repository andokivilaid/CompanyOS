import { resolveFeatureFlag } from '../../feature-flags/registry';

/**
 * Program agents (`agents.<name>.run`, flag `program_agents`): each turn runs
 * the command in the session's sandbox in place of a model step
 * (kortixd harness/pi/program.ts). Such an agent never calls a model, so no
 * gate refuses it for lack of one: session create, trigger save and fire,
 * and the box's boot all ask `agentRunsProgram`. With the flag off, an agent
 * with `run` is an ordinary model agent: its turn fails with "Program agents
 * are off" in the box.
 */

/** The trimmed `run` command of a raw `agents.<name>` block, or null for a model agent. */
export function agentRunCommand(block: unknown): string | null {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  const run = (block as { run?: unknown }).run;
  return typeof run === 'string' && run.trim() ? run.trim() : null;
}

/** True when the project runs program agents (`program_agents`). */
export function programAgentsOn(projectMetadata: unknown): boolean {
  return resolveFeatureFlag(projectMetadata, 'program_agents');
}

/** True when the agent runs a program for each turn, so it needs no model. */
export function agentRunsProgram(spec: { run?: string | null } | null | undefined, projectMetadata: unknown): boolean {
  return Boolean(spec?.run) && programAgentsOn(projectMetadata);
}
