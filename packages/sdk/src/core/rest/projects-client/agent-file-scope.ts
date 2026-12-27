import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

// ── Which of your own files a session sees (flag `path_access`) ─────────────
// A session a person starts with an agent sees only the agent's view: none of
// the person's own files (decision AD84). The person adds theirs per session
// (`file_scope` on create: all of them, or picked files and folders) or as a
// saved default per agent (these calls). My Kortix acts as its person and
// sees all of them. A picked folder mounts in the box, a picked file arrives
// as a copy and its saves go back to Files. The person's `Memory` folder
// stays in every scope. The agent's own view never changes.

/** Your file scope default for one agent: the saved one, else the rule. */
export interface AgentFileScope {
  agent_name: string;
  /**
   * Paths relative to your own folder (`notes`, `plan.md`). `null`: your
   * whole folder. `[]`: none of your files. With nothing saved it is the
   * rule: `[]`, or `null` for My Kortix.
   */
  file_scope: string[] | null;
  /** When you saved it. `null`: never saved, `file_scope` is the rule. */
  updated_at: string | null;
}

const fileScopePath = (projectId: string, agentName: string) =>
  `/workspaces/${projectId}/agents/${encodeURIComponent(agentName)}/file-scope`;

/** Your file scope default for `agentName` (saved, else the rule). 404 while the workspace's `path_access` is off. */
export async function getAgentFileScope(projectId: string, agentName: string): Promise<AgentFileScope> {
  return unwrap(await backendApi.get<AgentFileScope>(fileScopePath(projectId, agentName)));
}

/**
 * Save which of your files new sessions of `agentName` see: paths relative to
 * your own folder, `[]` for none, `null` for your whole folder. A running
 * session keeps the scope it was created with.
 */
export async function setAgentFileScope(projectId: string, agentName: string, fileScope: string[] | null): Promise<AgentFileScope> {
  return unwrap(await backendApi.put<AgentFileScope>(fileScopePath(projectId, agentName), { file_scope: fileScope }));
}
