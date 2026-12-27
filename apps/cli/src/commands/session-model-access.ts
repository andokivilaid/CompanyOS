import type { AccountState, KortixProject, ProjectDetail } from '@kortix/sdk';
import { ApiError, type ApiClient } from '../api/client.ts';
import { projectWebUrl } from '../web-url.ts';

/** The server's picker catalog includes only models connected for this caller.
 * Enablement is display-only: a hidden model can still run.
 * `agent`: the agent the session runs (the one asked for, or the session's);
 * omitted, the workspace's `default_agent`. A program agent (`run`) never
 * calls a model, so an empty catalog does not stop it: the API decides
 * (it refuses one only with `program_agents` off). */
export async function requireConnectedModel(client: ApiClient, projectId: string, agent?: string | null): Promise<void> {
  let catalog: { models: Record<string, unknown> };
  try {
    catalog = await client.get(`/workspaces/${projectId}/model-picker`);
  } catch (error) {
    // Native-provider projects and older self-hosted APIs have no gateway picker.
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
  if (Object.keys(catalog.models).length > 0) return;
  if (await runsProgram(client, projectId, agent)) return;
  throw new Error(
    `No model connected — connect one to start chatting. Run \`kortix models ls\` to check model access.${await signupTrialHint(client, projectId)}`,
  );
}

/** The Checkout link of the signup trial this person can still start: on this workspace, or on their first one. Empty when there is none, or when billing is off. */
async function signupTrialHint(client: ApiClient, projectId: string): Promise<string> {
  const accountState = (id: string) => client.get<AccountState>(`/billing/account-state?account_id=${id}`);
  try {
    let project = await client.get<KortixProject>(`/workspaces/${projectId}`);
    let state = await accountState(project.account_id);
    const first = state.credits?.free_grant?.claimed_workspace_id;
    if (!state.signup_trial && state.model_access?.requires_provider_key && first) {
      [project, state] = await Promise.all([client.get<KortixProject>(`/workspaces/${first}`), accountState(first)]);
    }
    if (!state.signup_trial) return '';
    const url = projectWebUrl(client.apiBase, project.project_id, project.dashboard_url);
    return `\n     Or start the ${state.signup_trial.days}-day free trial of Kortix models (a card is required): ${url}?signup_trial_resume=${project.account_id}`;
  } catch {
    return '';
  }
}

/** True when the agent declares `run` in kortix.yaml. An unreadable config counts as a model agent. */
async function runsProgram(client: ApiClient, projectId: string, agent?: string | null): Promise<boolean> {
  try {
    const { config } = await client.get<ProjectDetail>(`/workspaces/${projectId}/detail`);
    const name = agent?.trim() || config?.default_agent;
    return Boolean(name && config?.agents.find((candidate) => candidate.name === name)?.run);
  } catch {
    return false;
  }
}
