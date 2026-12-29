/** Who may read or write a database-stored setting of one agent (its model pin, its fallback chain). */
import { BUILTIN_AGENTS } from '@kortix/shared';
import type { loadProjectForUser } from './access';
import { rethrowDatabaseError } from '../../shared/database-errors';
import { agentNotDeclaredError } from '../agents';
import { rethrowConfigVolumeUnavailable } from '../config-source';
import { readAgentBlockV2 } from './agent-config-v2';
import { builtinAgentWriteRefusal, enabledBuiltinAgentKey, projectBuiltinAgents } from './my-kortix-agent';
import { hiddenResourcesForRequest, hiddenResourcesForWrite } from './project-resources';
import { loadManifestForEdit, manifestReadRefusal } from './triggers';

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/**
 * The agents the caller's agent scope hides (the rule the file routes apply): a setting of one answers as an undeclared
 * agent's. A read hides every agent IAM closes to the caller. A write hides only a declared one, so a stale setting of a
 * removed agent can be cleared: declared in the head config or in `write`, the manifest the write read (null: none, and
 * the head config is read fresh).
 */
export async function hiddenAgentsFor(
  loaded: LoadedProject,
  projectId: string,
  use: 'read' | { write: { raw: Record<string, unknown> } | null },
): Promise<(name: string) => boolean> {
  const hidden =
    use === 'read'
      ? await hiddenResourcesForRequest({ actor: loaded.actor, projectId, row: loaded.row })
      : await hiddenResourcesForWrite({ actor: loaded.actor, projectId, row: loaded.row }, use.write);
  return hidden ? hidden.agent : () => false;
}

/**
 * Why a setting of `agentName` cannot be stored, or null when it can. The agent must exist: a name the manifest does
 * not declare would store an orphan no gateway resolution ever reads (KRTX-2535).
 *
 * `builtinAllowed`: the setting also exists for a built-in agent the project runs. Its default model does: Kortix
 * maintains its prompt and tools, the workspace picks its model. Only under its slug: a session never looks up a
 * setting stored under the legacy alias (`meta`).
 */
export async function agentSettingRefusal(
  loaded: LoadedProject,
  projectId: string,
  agentName: string,
  { builtinAllowed = false }: { builtinAllowed?: boolean } = {},
) {
  let manifest;
  try {
    manifest = await loadManifestForEdit(loaded.row);
  } catch (e) {
    rethrowDatabaseError(e);
    rethrowConfigVolumeUnavailable(e);
    return manifestReadRefusal(e) ?? {
      body: { error: (e as Error).message || 'failed to read manifest', code: 'manifest_read' },
      status: 400 as const,
    };
  }
  // A declared agent outside the caller's agent scope answers as an undeclared one, before its block is read.
  const hiddenAgent = await hiddenAgentsFor(loaded, projectId, { write: manifest });
  if (hiddenAgent(agentName)) return { body: agentNotDeclaredError(manifest, agentName, hiddenAgent)!, status: 409 as const };
  const read = readAgentBlockV2(manifest, agentName);
  if (!read.ok) return { body: { error: read.error, code: 'manifest_malformed' }, status: 400 as const };
  const builtinKey = enabledBuiltinAgentKey(agentName, projectBuiltinAgents(manifest.raw));
  if (builtinKey && builtinAllowed && agentName === BUILTIN_AGENTS[builtinKey].agent) return null;
  if (builtinKey) return { body: builtinAgentWriteRefusal(builtinKey), status: 409 as const };
  const notDeclared = agentNotDeclaredError(manifest, agentName, hiddenAgent);
  return notDeclared ? { body: notDeclared, status: 409 as const } : null;
}
