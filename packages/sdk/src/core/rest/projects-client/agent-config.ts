import { ApiError } from '../../http/api/errors';
import { backendApi } from '../../http/api-client';
import type { AgentCapabilityGrant } from './agent-capabilities';
import type { BotAvatar } from './bots';
import { canonicalizeRequiredConnectors } from './agent-connectors';
import type { ConfigChangeHeld } from './config-versions';
import type { ConnectorPolicyRule } from './connectors';
import { errorBody, heldAnswerOf, unwrap } from './shared';

// ── Full agent-config editor (the "agent builder", agent-first spec §2.2,
// redirected 2026-07-05 — "one home per concern") ──
// Round-trips the agent's TWO homes as one wire shape: `block` (governance —
// connectors/secrets/skills/kortix_permissions/enabled, written to
// kortix.yaml) and `block.behavior` (the agent's BEHAVIOR — mode/model/
// temperature/top_p/steps/variant/color/hidden/tool_permissions/prompt, written to
// the agent's own `.md` (`block.file`, e.g. `agents/<name>.md`) frontmatter +
// body). The backend route is what merges the two files into this one
// response/request shape — see apps/api/src/projects/routes/agent-config.ts.
// Distinct from setAgentScope (agent-scope.ts), which writes only the
// secrets/connectors grant subset. Manager-gated server-side
// (project.agent.write). `editable` on the GET is the server's verdict; the UI
// shows a read-only page when it is false. A block also carries the per-agent
// grants of the project registries (`commands`, `extensions`).

/** A Kortix governance grant on the wire: an allowlist, or the sentinels. */
export type AgentGrantSetV2 = 'all' | 'none' | string[];

/** A single permission action. */
export type PermissionAction = 'ask' | 'allow' | 'deny';

/** A permission rule: a bare action, or a glob-pattern → action map. */
export type PermissionRule = PermissionAction | Record<string, PermissionAction>;

/** The tool permissions tree (`tool_permissions`): a bare action, or a per-tool object. */
export type PermissionConfig = PermissionAction | Record<string, PermissionRule | PermissionAction>;

/** The agent's BEHAVIOR half — everything that lives in the agent's own
 *  `.md` frontmatter (+ `prompt`, the file's BODY text, not a path). */
export interface RuntimeAgentConfig {
  description?: string;
  /** `agents.<name>.primary`: shown up front, in the sidebar and the composer's
   *  agent list. The only difference between agents. */
  primary?: boolean;
  /** @deprecated Replaced by `primary`. A save that sends `primary` deletes it. */
  mode?: 'primary' | 'subagent' | 'all';
  model?: string;
  variant?: string;
  temperature?: number;
  top_p?: number;
  /** The agent's system prompt — the `.md`'s BODY text (frontmatter stripped),
   *  not a file path/reference. */
  prompt?: string;
  /** @deprecated Ignored: `primary` alone decides what is shown up front. */
  hidden?: boolean;
  options?: Record<string, unknown>;
  color?: string;
  avatar?: BotAvatar;
  steps?: number;
  /**
   * Tool permissions (`agents.<name>.tool_permissions`): which tool calls run
   * (`allow`), ask a person (`ask`), or never run (`deny`). Omitted: `allow`.
   */
  tool_permissions?: PermissionConfig;
  /**
   * @deprecated Use `tool_permissions` (same value). A read carries both
   * names; a write that carries both with the same rules sends only
   * `tool_permissions`. Kept permanently.
   */
  permission?: PermissionConfig;
}

/** The full agent block on the wire — mirrors `AgentBlockV3` in
 *  @kortix/manifest-schema PLUS the merged `behavior` half (a wire-only
 *  convenience; kortix.yaml itself never nests it — see the module doc
 *  above). */
/** One repository a session clones when it starts (`environments.<name>.repos`). */
export interface AgentWorkspaceRepo {
  /** `/workspace` or a folder under it. Default `/workspace`. */
  path?: string;
  /** Monorepo subset: the folders a cone sparse-checkout keeps. */
  sparse?: string[];
}

/**
 * @deprecated kortix.yaml keeps `repos` and `setup` on the agent's environment
 * (`environments.<name>`), and the server no longer returns `workspace`. Kept permanently.
 */
export interface AgentWorkspaceConfig {
  /** @deprecated An environment name: use `AgentConfigBlock.environment`. Kept permanently. */
  sandbox?: string;
  /** Explicit clones, on the session branch. Needs `workspace.gitops.read`. */
  repos?: AgentWorkspaceRepo[];
  /**
   * Steps run in order after the clones, each in its own shell, in the first clone's folder.
   * A string is a command; `{ run, cwd }` runs in `cwd` (relative, or under `/workspace`).
   */
  setup?: Array<string | { run: string; cwd?: string }>;
}

/**
 * An agent's own rule set on one connector, written inline in its block
 * (`agents.<a>.policy_sets.<slug>: { description, policies }`). The server
 * stores and grants it as the set `@<agent>` of that connector. First match
 * wins, before the connector's base rules.
 */
export interface AgentConfigInlinePolicySet {
  description?: string;
  /** `[]`: no rule of its own. */
  policies: ConnectorPolicyRule[];
}

/**
 * One account an agent runs as on a connector (`agents.<a>.accounts.<slug>[]`).
 * An account is named by its label, never by a connection id or a secret.
 */
export interface AgentConfigAccount {
  /** The account's label. */
  account: string;
  /** The user id of a private account's owner. Omitted: a shared account. */
  owner?: string;
  /** A set the connector declares, or `own` for the agent's inline set on that connector. Omitted: the base rules. */
  policy_set?: string;
  /** The account a call runs as when it names none. At most one per connector; none marked: the first. */
  default?: boolean;
}

export interface AgentConfigBlock {
  /** Repo-relative path of the agent's `.md` (e.g. `agents/support.md`). The
   *  server owns it: it records the path it read or wrote. Send back the value
   *  a read returned; a different value is refused. */
  file?: string;
  enabled?: boolean;
  /**
   * The `environments` entry in kortix.yaml the agent's sessions run in: its image, size,
   * network, repos and setup. `default` is the Kortix image with open internet. Omitted: the
   * project's `default_environment`.
   */
  environment?: string;
  /** @deprecated Use `environment` (same value: a template slug is the environment of that name). Kept permanently. */
  sandbox?: string;
  /** The space the agent works in (a `spaces:` key, or a bare slug).
   *  Grouping only. Empty string clears it. */
  space?: string;
  connectors?: AgentGrantSetV2;
  /** Connectors that must resolve before the session starts. */
  connectors_required?: string[];
  /** @deprecated Input alias for `connectors_required`. Responses use only
   *  `connectors_required`. */
  connectors_personal?: string[];
  /** Connector slug → policy set name (`connectors[].policy_sets`), or the
   *  agent's own set written inline ({@link AgentConfigInlinePolicySet}). A slug
   *  without an entry uses the connector's base rules. Omitted on a write keeps
   *  the declared value; send a read's value back unchanged to keep it; a
   *  change needs `project.connector.write`. */
  policy_sets?: Record<string, string | AgentConfigInlinePolicySet>;
  /** Connector slug → the accounts the agent runs as there
   *  ({@link AgentConfigAccount}), the first or the marked one by default.
   *  Omitted on a write keeps the declared value; send a read's value back
   *  unchanged to keep it; a change needs `project.connector.write`. */
  accounts?: Record<string, AgentConfigAccount[]>;
  secrets?: AgentGrantSetV2;
  /** The skills this agent may load. v3 also takes `{ exclude: [...] }`: every skill but those. */
  skills?: AgentCapabilityGrant;
  /** v3: the tools this agent may call. Omitted: all. `{ exclude: [...] }`: every tool but those. */
  tools?: AgentCapabilityGrant;
  /** v3: pi's codemode tool. Omitted: `on`. */
  codemode?: 'on' | 'only' | 'off';
  /** v3: a program agent. The shell command each turn runs in place of a model (flag `program_agents`). */
  run?: string;
  /** v3: a program agent's run limit, a duration such as `30m` (default) up to `6h`. */
  timeout?: string;
  /** v3: what a full context does. `record` (omitted): the agent continues in a fresh context and
   *  searches the session's full record. `summary`: pi's own compaction writes a summary. */
  context?: 'record' | 'summary';
  /**
   * @deprecated Since 2026-12-07 it grants nothing and the API never serves it:
   * which agents an agent may call is a rule on its Kortix page (`@call`). The
   * API accepts it from older clients and drops it on save.
   */
  subagents?: AgentGrantSetV2;
  /** v3: the registered commands this agent may run. */
  commands?: AgentGrantSetV2;
  /** v3: the registered extensions a session of this agent loads. `{ exclude: [...] }`: every one but those. */
  extensions?: AgentCapabilityGrant;
  /** Kortix Apps (by App slug) this agent may open when the App is
   *  `restricted` or `private`. Deny by default. A `project`-mode App needs
   *  only `project.app.read` in `kortix_permissions`. */
  apps?: AgentGrantSetV2;
  /** Kortix permissions: the `project.*` actions this agent may exercise. */
  kortix_permissions?: AgentGrantSetV2;
  /** @deprecated Renamed to `kortix_permissions`. Servers accept it as an input
   *  alias and answer with `kortix_permissions`. Removed in the next major. */
  kortix_cli?: AgentGrantSetV2;
  /**
   * @deprecated Ignored since 2026-11-08: a session never checks out the project
   * repository at boot, so there is nothing to grant. The SDK neither sends nor
   * returns it. An agent that needs the files runs `kortix workspaces clone`.
   */
  repository_access?: boolean;
  /**
   * @deprecated Repos and setup live on the agent's environment (`environments.<name>` in
   * kortix.yaml; the agent names it with `environment`). The server drops it on a write and
   * no longer returns it. Kept permanently.
   */
  workspace?: AgentWorkspaceConfig | 'runtime' | 'read' | 'branch';
  /** The agent's behavior half: its `.md` frontmatter, plus the body as `prompt`. */
  behavior?: RuntimeAgentConfig;
  /**
   * @deprecated The pre-W4 name of `behavior`. An older API answers both with
   * one value; the current API reads and answers only `behavior`. Send the
   * behavior once, as `behavior`. Removed in the next major.
   */
  opencode?: RuntimeAgentConfig;
}

export interface AgentConfigResponse {
  agent: string;
  /** @deprecated The manifest has no version: one schema. Do not branch on it. Removed in the next major. */
  schema_version: number;
  /** True iff the full block is editable. The server decides. */
  editable: boolean;
  /** The manifest's top-level `default_agent`, or null when it names none. */
  default_agent: string | null;
  /** The declared block, or null for an agent not declared yet. */
  block: AgentConfigBlock | null;
  /** The harness a new session of this project runs (`pi`; an older API can answer `opencode`). Absent from an older API. */
  harness?: string;
  /** The `behavior` settings that harness ignores (pi: `options`, `color`). Absent from an older API. */
  ignored_settings?: string[];
  /** Set for a built-in agent (`my_kortix` for `mykortix`): platform-owned, never
   *  editable, `block` is null. Absent for a declared agent and from an older API. */
  builtin?: 'my_kortix';
  /**
   * With `path_access` on, for a person: their level on the agent's file
   * `/Config/agents/<name>.yaml` and what it saves. `manage` saves every change;
   * `write` saves the keys in `saves` (the agent's content: prompt, model,
   * skills, ...) and sends a change of any other key (a permission line:
   * connectors, secrets, apps, Kortix permissions, ...) as a suggestion a
   * person with manage accepts; `read` saves nothing. Absent with the flag off,
   * for an agent session, and from an older API: `project.agent.write` decides.
   */
  access?: AgentConfigAccess;
  /**
   * With `path_access` on: the caller's own open suggestion that holds this
   * agent's file. `block` is then the suggestion's copy, so an edit builds on
   * it and its save joins it as a new revision. Absent when they have none.
   */
  suggestion?: AgentConfigSuggestion;
}

/** The caller's level on an agent's file and the keys that level saves ({@link AgentConfigResponse.access}). */
export interface AgentConfigAccess {
  level: 'read' | 'write' | 'manage';
  /** The agent's keys a save at `write` applies; any other key's change waits as a suggestion. Every key at `manage`. */
  saves: string[];
}

/** The caller's open suggestion that holds an agent's file ({@link AgentConfigResponse.suggestion}). */
export interface AgentConfigSuggestion {
  cr_id: string;
  number: number;
  /** The suggestion's revision: one more at each save that joins it. Absent from an API that keeps none. */
  revision?: number;
}

/**
 * The caller draws every failure of this read (the agent page's not-found and
 * error states), so it does not also reach the host's global `onError` toast.
 */
export async function getAgentConfig(projectId: string, agentName: string) {
  const response = unwrap(
    await backendApi.get<AgentConfigResponse>(
      `/workspaces/${projectId}/agents/${encodeURIComponent(agentName)}/config`,
      { showErrors: false },
    ),
  );
  return {
    ...response,
    block: response.block ? canonicalizeAgentBlock(response.block) : null,
  };
}

/** `ApiError.code` of an agent config save the API held as a suggestion ({@link agentConfigHeld}). */
const AGENT_CONFIG_HELD_CODE = 'agent_config_held';

/**
 * Save an agent's whole block. A save the API holds for a person (202) is
 * thrown as an `ApiError` (`status` 202, `code` `agent_config_held`), never
 * resolved as saved: read it with {@link agentConfigHeld}. A caller that shows
 * the failure itself passes `showErrors: false`, so it does not also reach the
 * host's global `onError`.
 */
export async function updateAgentConfig(
  projectId: string,
  agentName: string,
  block: AgentConfigBlock,
  options?: { showErrors?: boolean },
) {
  const canonicalBlock = canonicalizeAgentBlock(block, true);
  const response = unwrap(
    await backendApi.put<{
      ok: boolean;
      agent: string;
      schema_version: number;
      block: AgentConfigBlock | null;
    }>(`/workspaces/${projectId}/agents/${encodeURIComponent(agentName)}/config`, canonicalBlock, { showErrors: options?.showErrors }),
  );
  const held = heldAnswerOf(response);
  if (held) throw new ApiError(held.message, { status: 202, code: AGENT_CONFIG_HELD_CODE, details: held, data: held });
  return {
    ...response,
    block: response.block ? canonicalizeAgentBlock(response.block) : null,
  };
}

/**
 * The suggestion an agent config save became, or `null` when the error is
 * not one.
 *
 * With the config volume on, a save of an agent's block that needs a level
 * the writer lacks (with `path_access` on: a permission line such as
 * `connectors` or `secrets` at write on `/Config/agents/<name>.yaml`, any change at
 * read), or an agent session's save its agent may not apply alone, is held
 * for a person: the API answers 202 and saves nothing. `updateAgentConfig`
 * throws that answer as an `ApiError` (`status` 202, `code`
 * `agent_config_held`, `message` the API's sentence). The answer names the
 * change request a person accepts (`change_request`, see
 * `listConfigSuggestions`) and why it waits (`reason`,
 * `ConfigHoldReasonCode`).
 */
export function agentConfigHeld(error: unknown): ConfigChangeHeld | null {
  if (!error || typeof error !== 'object' || (error as { code?: unknown }).code !== AGENT_CONFIG_HELD_CODE) return null;
  return heldAnswerOf(errorBody(error));
}

function canonicalizeAgentBlock(block: AgentConfigBlock, writing = false): AgentConfigBlock {
  // `repository_access` and the legacy `workspace` shapes are obsolete: a session never
  // checks out the project repository at boot. An older API may still answer them, and an
  // older caller may still send them; neither reaches the other side. The current
  // `workspace` map travels both ways.
  const { repository_access: _access, workspace, ...next } = canonicalizeRequiredConnectors(block);
  const kept: AgentConfigBlock = next;
  if (typeof workspace === 'object' && workspace !== null && !('project_repository' in workspace)) kept.workspace = workspace;
  if (kept.behavior) kept.behavior = canonicalizeToolPermissions(kept.behavior, writing);
  return kept;
}

/**
 * `permission` is the old name of `tool_permissions` (AD93). A read carries
 * both names, whichever the API answered. A write that carries both with the
 * same rules (a block read back and saved) sends only `tool_permissions`.
 * Every other write travels as sent: one name alone, because an API built
 * before the rename reads only `permission`; both names with different rules,
 * because the API keeps the one that changed the stored rules.
 */
function canonicalizeToolPermissions(behavior: RuntimeAgentConfig, writing: boolean): RuntimeAgentConfig {
  const { tool_permissions: rules, permission: oldRules, ...rest } = behavior;
  if (rules === undefined && oldRules === undefined) return behavior;
  if (!writing) return { ...rest, tool_permissions: rules ?? oldRules, permission: oldRules ?? rules };
  if (rules !== undefined && oldRules !== undefined && sameRules(rules, oldRules)) return { ...rest, tool_permissions: rules };
  return behavior;
}

/** Equal rules, whatever the key order. */
function sameRules(a: PermissionConfig, b: PermissionConfig): boolean {
  const sorted = (value: unknown): unknown =>
    value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([key, v]) => [key, sorted(v)]))
      : value;
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

export interface GrantSecretToAgentResponse {
  identifier: string;
  agent: string;
  /** True when the agent's list already admitted the identifier, so no commit ran. */
  already_granted: boolean;
  /** True when this edit wrote the manifest's FIRST `agents:` block. From then
   *  on an agent that is not listed receives no project secrets. */
  adopted_governance: boolean;
}

/**
 * Grant one project secret to one agent: merge the IDENTIFIER into that agent's
 * `secrets:` list in kortix.yaml, upserting the agent entry when the manifest
 * does not declare it yet.
 *
 * Broker and network-boundary delivery reach a session only through such an
 * explicit list — `secrets: all` withholds both — so this is the one-click fix
 * for the `no_agent_grant` verdict `ProjectSecret.delivery_blocked_reason`
 * reports. Distinct from `setAgentScope` (agent-scope.ts), which REPLACES an
 * already-declared agent's grant set.
 */
export async function grantSecretToAgent(
  projectId: string,
  identifier: string,
  agentName: string,
) {
  return unwrap(
    await backendApi.post<GrantSecretToAgentResponse>(
      `/workspaces/${projectId}/secrets/${encodeURIComponent(identifier)}/grant`,
      { agent: agentName },
    ),
  );
}

/** @deprecated Use `UpdateWorkspaceDefaultAgentResponse`. Kept permanently. */
export interface UpdateProjectDefaultAgentResponse {
  ok: boolean;
  default_agent: string;
}

/** The workspace name of {@link UpdateProjectDefaultAgentResponse}: the same type. */
export type UpdateWorkspaceDefaultAgentResponse = UpdateProjectDefaultAgentResponse;

/** Set the declared project default in `kortix.yaml` (v2 and v3 projects). */
export async function updateWorkspaceDefaultAgent(projectId: string, agentName: string) {
  return unwrap(
    await backendApi.put<UpdateProjectDefaultAgentResponse>(
      `/workspaces/${projectId}/default-agent`,
      { agent: agentName },
    ),
  );
}

/** @deprecated Use `updateWorkspaceDefaultAgent`. Kept permanently. */
export const updateProjectDefaultAgent = updateWorkspaceDefaultAgent;
