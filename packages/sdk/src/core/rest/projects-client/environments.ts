// Workspace environments: the machines a workspace's agents work on (`environments` in kortix.yaml).

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** One `environments.<name>` entry of a workspace's kortix.yaml, as the agent editor shows it. */
export interface WorkspaceEnvironment {
  /** The key in kortix.yaml; an agent names it with `environment`. */
  name: string;
  /** `name:` in kortix.yaml, else the key. */
  display_name: string;
  /** True when it sets an image or machine key: it is built as its own image (template slug = `name`). False: the Kortix image. */
  builds_image: boolean;
  /** Outbound network. `open`: the internet. `allow`: only `allow` (empty = none). `deny`: the internet except `deny`. Kortix's own hosts are always reachable. */
  network: {
    mode: 'open' | 'allow' | 'deny';
    allow: string[] | null;
    deny: string[] | null;
    residential_proxy: boolean;
  };
  /** How many repositories it clones, and how many setup steps it runs, when a session starts. */
  repos: number;
  setup: number;
}

/** `GET /workspaces/:id/environments`. */
export interface WorkspaceEnvironments {
  /** The environment of every agent that names none; null is the Kortix image with open internet. */
  default_environment: string | null;
  environments: WorkspaceEnvironment[];
}

/** The environments a workspace's kortix.yaml declares, on its default branch. */
export async function listWorkspaceEnvironments(workspaceId: string): Promise<WorkspaceEnvironments> {
  return unwrap(await backendApi.get<WorkspaceEnvironments>(`/workspaces/${workspaceId}/environments`));
}
