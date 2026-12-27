/**
 * Read/write helpers for one `agents.<name>` block of kortix.yaml: behavior,
 * prompt (`prompt` or `prompt_file`) and grants. The dashboard's agent editor
 * route (`../routes/agent-config.ts`) serves it as `block` (grants) plus
 * `block.behavior` (behavior + prompt); this module only ever touches
 * kortix.yaml.
 *
 * Distinct from `../agents.ts` (`AgentSpec` / `extractAgents`): that module
 * resolves the platform GRANT the session token carries (a narrower view —
 * connectors/secrets/kortix_permissions reduced to the wire `AgentGrant` shape).
 * This module instead reads/writes the agent's declared governance block
 * verbatim so the editor can present (and persist) the complete governance
 * field space, not just the grant subset. Pure — no I/O; callers own
 * load/commit (mirrors `applyAgentScope` in `../agents.ts`).
 */
import {
  agentBlockKortixPermissions,
  defaultAgentFile,
  EVERY_GRANT,
  isEveryGrant,
  KORTIX_PERMISSION_CONNECTOR,
  kortixPermissionRulesIn,
  kortixPermissionsFromGrant,
  kortixSetWithoutPermissionRules,
  normalizePermissionConfig,
  planKortixPermissionsWrite,
  policySetsWithoutPermissionRules,
  resolveGrantSet,
  sameKortixPermissions,
  SLUG_RE,
  type ManifestIssue,
} from '@kortix/manifest-schema';
import { toLegacyAction, toWorkspaceAction } from '@kortix/shared/workspace-actions';
import { addedManifestErrors, type ParsedManifest } from '../triggers';
import { listAdmits } from '../../secrets/strategy';

/** One raw `agents.<name>` block, as kortix.yaml holds it. */
export type AgentBlock = Record<string, unknown>;
import { isDeepStrictEqual } from 'node:util';

/** Slug rule for an agent name — same as every other manifest slug. Reuses
 *  `@kortix/manifest-schema`'s exported `SLUG_RE` directly (it used to be
 *  re-derived here as a local copy under the mistaken assumption that the
 *  regex wasn't exported). */
function isValidAgentName(name: string): boolean {
  return SLUG_RE.test(name);
}

type NormalizeRequiredConnectorsResult =
  | { ok: true; block: Record<string, unknown> }
  | { ok: false; error: string };

/** The raw `agents` map, or the one malformed-map rejection every reader and
 *  writer shares. `map: undefined` means the manifest has no `agents:` yet. */
function agentsMapOf(
  manifest: ParsedManifest,
): { ok: true; map: Record<string, unknown> | undefined } | { ok: false; error: string } {
  const raw = manifest.raw.agents;
  if (raw === undefined || raw === null) return { ok: true, map: undefined };
  if (Array.isArray(raw) || typeof raw !== 'object') {
    return { ok: false, error: '`agents` is malformed in this manifest (expected a map).' };
  }
  return { ok: true, map: raw as Record<string, unknown> };
}

/** One agent's raw block: null when the roster does not name it or names it
 *  with a YAML null (the writers treat both as absent — the read path pins a
 *  null entry as malformed, see `readAgentBlockV2`), the plain object when
 *  not — and the one malformed-entry rejection. */
function agentBlockOf(
  agentName: string,
  entry: unknown,
): { ok: true; block: Record<string, unknown> | null } | { ok: false; error: string } {
  if (entry === undefined || entry === null) return { ok: true, block: null };
  if (typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, error: `agents.${agentName} is malformed (expected a table/object).` };
  }
  return { ok: true, block: entry as Record<string, unknown> };
}

/** Canonicalize both legacy alias pairs in one pass: connectors_personal →
 *  connectors_required, then kortix_cli → kortix_permissions. */
function normalizeGovernanceAliases(block: Record<string, unknown>): NormalizeRequiredConnectorsResult {
  const connectors = normalizeRequiredConnectorAliases(block);
  if (!connectors.ok) return connectors;
  return normalizeKortixPermissionAliases(connectors.block);
}

/** One grant-set write: `all` writes `"*"` (`writeEveryGrant`), `[]` writes deny-by-default
 *  by omitting the key (v2 is deny-by-default), a list writes verbatim. */
function writeGrantSet(
  block: Record<string, unknown>,
  key: string,
  value: readonly string[] | 'all' | undefined,
): void {
  if (value === undefined) return;
  if (value === 'all') writeEveryGrant(block, key);
  else if (value.length === 0) delete block[key];
  else block[key] = value;
}

/**
 * Write "every name" on `block[key]`: `"*"`, the canonical spelling. A value
 * that already means every name (`all`, `["*"]`) is kept, so a save never
 * rewrites a line that says the same thing.
 */
function writeEveryGrant(block: Record<string, unknown>, key: string, current: unknown = block[key]): void {
  block[key] = isEveryGrant(current) ? current : EVERY_GRANT;
}

/** The grant keys the editor's wire spells `all` for "every name" (`GrantSetV2`). The file spells it `"*"`. */
const EVERY_GRANT_WIRE_KEYS: readonly string[] = ['tools', 'skills', 'commands', 'extensions', 'connectors', 'secrets', 'apps', 'kortix_permissions', 'kortix_cli'];

function normalizeConnectorList(value: unknown, field: string): string[] | string {
  if (!Array.isArray(value)) return `${field} must be a list of connector slugs`;
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      return `${field} must contain non-empty connector slugs`;
    }
    const slug = item.trim();
    if (!normalized.includes(slug)) normalized.push(slug);
  }
  return normalized;
}

function equalConnectorSets(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((slug) => rightSet.has(slug));
}

export function normalizeRequiredConnectorAliases(
  source: Record<string, unknown>,
): NormalizeRequiredConnectorsResult {
  const canonicalRaw = source.connectors_required;
  const legacyRaw = source.connectors_personal;
  const canonical =
    canonicalRaw === undefined ? undefined : normalizeConnectorList(canonicalRaw, 'connectors_required');
  if (typeof canonical === 'string') return { ok: false, error: canonical };
  const legacy =
    legacyRaw === undefined ? undefined : normalizeConnectorList(legacyRaw, 'connectors_personal');
  if (typeof legacy === 'string') return { ok: false, error: legacy };

  if (canonical && legacy && !equalConnectorSets(canonical, legacy)) {
    return {
      ok: false,
      error: 'connectors_personal must match connectors_required when both fields are present',
    };
  }

  const block = { ...source };
  delete block.connectors_personal;
  const required = canonical ?? legacy;
  if (canonicalRaw !== undefined || legacyRaw !== undefined) {
    block.connectors_required = required ?? [];
  } else {
    delete block.connectors_required;
  }
  return { ok: true, block };
}

/**
 * Canonicalize the deprecated `kortix_cli` key to `kortix_permissions` (same
 * value). Both present with different values is an error — the manifest
 * validator rejects that too. Mirrors `normalizeRequiredConnectorAliases`.
 */
function normalizeKortixPermissionAliases(
  source: Record<string, unknown>,
): NormalizeRequiredConnectorsResult {
  const legacy = source.kortix_cli;
  if (legacy === undefined) return { ok: true, block: source };
  const canonical = source.kortix_permissions;
  const block = { ...source };
  delete block.kortix_cli;
  if (canonical === undefined || canonical === null) {
    block.kortix_permissions = legacy;
    return { ok: true, block };
  }
  const key = (v: unknown) => {
    const r = resolveGrantSet(v, 'none');
    return Array.isArray(r) ? JSON.stringify([...new Set(r)].sort()) : r;
  };
  if (key(canonical) !== key(legacy)) {
    return {
      ok: false,
      error: 'kortix_cli must match kortix_permissions when both fields are present (kortix_cli is the deprecated alias)',
    };
  }
  return { ok: true, block };
}

function pruneRequiredConnectors(block: Record<string, unknown>): void {
  const required = block.connectors_required;
  if (!Array.isArray(required)) return;
  const connectors = resolveGrantSet(block.connectors, 'none');
  if (connectors === 'all') return;
  const granted = new Set(connectors === 'none' ? [] : connectors);
  const kept = required.filter(
    (value): value is string => typeof value === 'string' && granted.has(value),
  );
  if (kept.length > 0) block.connectors_required = kept;
  else delete block.connectors_required;
}

type ReadAgentBlockResult =
  | { ok: true; block: AgentBlock | null; defaultAgent: string | null }
  | { ok: false; error: string };

/**
 * Read one agent's raw block out of an already-loaded manifest. Never throws.
 * The block carries behavior, the prompt and grants; the route splits it with
 * `agentConfigViewV3`. `block` is `null` when the named agent isn't declared
 * (the GET route turns that into 404 `agent_not_found`, which names the
 * declared agents — see `agentNotDeclaredError` in `agents/parse.ts`).
 */
export function readAgentBlockV2(manifest: ParsedManifest, agentName: string): ReadAgentBlockResult {
  const defaultAgentRaw = manifest.raw.default_agent;
  const defaultAgent =
    typeof defaultAgentRaw === 'string' && defaultAgentRaw.trim() ? defaultAgentRaw.trim() : null;
  const agents = agentsMapOf(manifest);
  if (!agents.ok) return agents;
  // A YAML null entry parses past the manifest validator: the read path pins it
  // as malformed — the editor must show the broken shape, not a blank agent.
  if (agents.map?.[agentName] === null) {
    return { ok: false, error: `agents.${agentName} is malformed (expected a table/object).` };
  }
  const entry = agentBlockOf(agentName, agents.map?.[agentName]);
  if (!entry.ok) return entry;
  if (!entry.block) return { ok: true, block: null, defaultAgent };
  const aliases = normalizeGovernanceAliases(entry.block);
  if (!aliases.ok) return aliases;
  const repository = normalizeRepositoryAccess(aliases.block, true);
  if (!repository.ok) return repository;
  return { ok: true, block: repository.block, defaultAgent };
}

/**
 * `repository_access` and every `workspace` shape are obsolete: the old shapes by the
 * `agent-workspace` deprecation, the `{ sandbox, repos, setup }` map by `environments` (repos
 * and setup moved to the agent's environment). A read gets the rewritten block; a write from
 * an older client that still sends them drops them.
 */
function normalizeRepositoryAccess(
  block: Record<string, unknown>,
  _reading = false,
): NormalizeRequiredConnectorsResult {
  const { repository_access: _access, workspace: _workspace, ...next } = block;
  return { ok: true, block: next };
}

export type ApplyAgentBlockResult =
  | { ok: true; raw: Record<string, unknown> }
  | { ok: false; error: string; issues?: ManifestIssue[] };

/**
 * Whether a write to `manifest` saves the agents' Kortix permissions as rules
 * of their own set on `kortix` (AD95): only in a workspace with Drive-style
 * access (`path_access` on, the config volume: `agentFiles`). Every other
 * workspace writes `kortix_permissions` as before, so an API that predates
 * the rules never meets a rules-only agent there.
 */
export function writesKortixPermissionRules(manifest: Pick<ParsedManifest, 'agentFiles'>): boolean {
  return manifest.agentFiles === true;
}

/**
 * `block` with the permission rules of its `kortix` set left out, where its
 * `kortix_permissions` (or `kortix_cli`) says the permissions: a writer
 * outside Drive-style access writes the key, and the key beside rules would
 * say them twice. In place.
 */
function dropKortixPermissionRulesBesideKey(block: Record<string, unknown>): void {
  if (block.kortix_permissions === undefined && block.kortix_cli === undefined) return;
  const sets = policySetsWithoutPermissionRules(block.policy_sets);
  if (sets === block.policy_sets) return;
  if (sets === undefined) delete block.policy_sets;
  else block.policy_sets = sets;
}

/**
 * Save `value` (an agent's Kortix permissions as a client sends them: `all`,
 * a list, or Off) as permission rules of its own set on `kortix` (AD95,
 * `planKortixPermissionsWrite`): the set's permission rules become the ones
 * for `value`, its other rules stay, and `kortix_permissions` leaves the block.
 * Where the block cannot hold them (a shared set, a malformed set, too many
 * rules), the key is written as before. In place. Only a workspace with
 * Drive-style access writes the rules (`writesKortixPermissionRules`).
 */
export function writeKortixPermissionRules(block: Record<string, unknown>, value: unknown): void {
  delete block.kortix_cli;
  const sets = block.policy_sets;
  const table = sets !== null && typeof sets === 'object' && !Array.isArray(sets) ? (sets as Record<string, unknown>) : undefined;
  const plan = sets === undefined || table ? planKortixPermissionsWrite(value, table?.[KORTIX_PERMISSION_CONNECTOR]) : null;
  if (!plan) {
    const off = value === undefined || value === null || value === 'none' || (Array.isArray(value) && value.length === 0);
    if (off) delete block.kortix_permissions;
    else if (isEveryGrant(value)) writeEveryGrant(block, 'kortix_permissions');
    else block.kortix_permissions = value;
    return;
  }
  delete block.kortix_permissions;
  const next: Record<string, unknown> = { ...(table ?? {}) };
  if (plan.set === undefined) delete next[KORTIX_PERMISSION_CONNECTOR];
  else next[KORTIX_PERMISSION_CONNECTOR] = plan.set;
  if (Object.keys(next).length > 0) block.policy_sets = next;
  else delete block.policy_sets;
}

/**
 * A save that sends the permissions `current` already grants leaves them as
 * written: an old `kortix_permissions` key the reader kept stays (an empty
 * list among them), and so do the permission rules of the `kortix` set, in
 * their order. Only `next`'s other `kortix` rules are the ones it sent. So an
 * edit of another field never rewrites, or needs the level of, a permission
 * change (AD95). In place.
 */
function keepKortixPermissions(next: Record<string, unknown>, current: Record<string, unknown>): void {
  delete next.kortix_permissions;
  delete next.kortix_cli;
  if (current.kortix_permissions !== undefined) next.kortix_permissions = structuredClone(current.kortix_permissions);
  if (current.kortix_cli !== undefined) next.kortix_cli = structuredClone(current.kortix_cli);
  const table = (value: unknown) => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
  // A copy: the manifest writer would write an object the old block also holds as a YAML alias.
  const held = structuredClone(table(current.policy_sets)?.[KORTIX_PERMISSION_CONNECTOR]);
  const rules = kortixPermissionRulesIn(held);
  if (rules.length === 0) return;
  const sets = { ...(table(next.policy_sets) ?? {}) };
  const sent = sets[KORTIX_PERMISSION_CONNECTOR];
  if (sent !== undefined && typeof sent !== 'object') return; // A shared set's name: it holds no rule to keep.
  const without = kortixSetWithoutPermissionRules(held);
  if (isDeepStrictEqual(without ?? undefined, sent)) sets[KORTIX_PERMISSION_CONNECTOR] = held;
  else sets[KORTIX_PERMISSION_CONNECTOR] = { ...(table(sent) ?? {}), policies: [...((table(sent)?.policies as unknown[] | undefined) ?? []), ...rules] };
  next.policy_sets = sets;
}

function applyAgentMapBlock(
  manifest: ParsedManifest,
  agentName: string,
  block: Record<string, unknown>,
): ApplyAgentBlockResult {
  if (!isValidAgentName(agentName)) {
    return {
      ok: false,
      error: `"${agentName}" is not a valid agent name (lowercase letters, digits, dashes, underscores).`,
    };
  }
  const agents = agentsMapOf(manifest);
  if (!agents.ok) return agents;
  const aliases = normalizeGovernanceAliases(block);
  if (!aliases.ok) return aliases;
  pruneRequiredConnectors(aliases.block);
  // A writer that names `kortix_permissions` saves the rules instead with Drive-style access (AD95); elsewhere the key, as before.
  if (aliases.block.kortix_permissions !== undefined) {
    if (writesKortixPermissionRules(manifest)) writeKortixPermissionRules(aliases.block, aliases.block.kortix_permissions);
    else dropKortixPermissionRulesBesideKey(aliases.block);
  }
  const nextAgents: Record<string, unknown> = { ...agents.map };
  const repository = normalizeRepositoryAccess(aliases.block);
  if (!repository.ok) return repository;
  nextAgents[agentName] = repository.block;
  return refuseAddedErrors(manifest, { ...manifest.raw, agents: nextAgents });
}

/** `nextRaw`, unless it adds a validation error (`addedManifestErrors`). */
function refuseAddedErrors(manifest: ParsedManifest, nextRaw: Record<string, unknown>): ApplyAgentBlockResult {
  const errorIssues = addedManifestErrors(manifest.raw, nextRaw);
  if (errorIssues.length > 0) {
    return {
      ok: false,
      error: errorIssues.map((issue) => `${issue.path}: ${issue.message}`).join('; '),
      issues: errorIssues,
    };
  }
  return { ok: true, raw: nextRaw };
}

/**
 * Change the project-wide default agent without touching any agent block.
 * The manifest validator is the authority: the target must be a declared,
 * enabled agent before the caller is allowed to commit the file.
 */
export function applyDefaultAgentV2(
  manifest: ParsedManifest,
  agentName: string,
): ApplyAgentBlockResult {
  if (!isValidAgentName(agentName)) {
    return {
      ok: false,
      error: `"${agentName}" is not a valid agent name (lowercase letters, digits, dashes, underscores).`,
    };
  }
  return refuseAddedErrors(manifest, { ...manifest.raw, default_agent: agentName });
}

/**
 * Write one agent's full block into the manifest's raw object (full replace,
 * upsert-by-name), and validate the RESULT before the caller commits — a
 * malformed permission tree, unknown enum, or ungrantable `kortix_permissions`
 * action is a clean rejection here, never a broken manifest on disk.
 */
export function applyAgentBlockV2(
  manifest: ParsedManifest,
  agentName: string,
  block: AgentBlock,
): ApplyAgentBlockResult {
  return applyAgentMapBlock(manifest, agentName, block);
}

/**
 * Apply a secrets/connectors SCOPE edit to one agent's block. Reads the
 * agent's existing block, merges in JUST the scope grants, and reuses the
 * upsert + validation gate (so every other field on the block is preserved
 * verbatim). The wire `env` is the `secrets` key; grants are deny-by-default,
 * so a none/`[]` selection is written by OMITTING the key. `notFound`
 * distinguishes "agent not declared" (route → 404) from a validation failure
 * (route → 400) — this path scopes an existing agent, it never creates one.
 */
export function applyAgentScopeV2(
  manifest: ParsedManifest,
  agentName: string,
  scope: {
    env?: string[] | 'all';
    connectors?: string[] | 'all';
    connectorsRequired?: string[];
    /** Kortix App slugs, same grant-set shape as `connectors`. */
    apps?: string[] | 'all';
    /** Connector slug → set name; MERGES per slug. `null` or `base` removes. */
    policySets?: Record<string, string | null>;
  },
): ApplyAgentBlockResult & { notFound?: boolean } {
  const rawAgents = manifest.raw.agents;
  const existing =
    rawAgents && typeof rawAgents === 'object' && !Array.isArray(rawAgents)
      ? (rawAgents as Record<string, unknown>)[agentName]
      : undefined;
  const entry = agentBlockOf(agentName, existing);
  if (!entry.ok) return entry;
  if (!entry.block) {
    return {
      ok: false,
      notFound: true,
      error: `No agent "${agentName}" declared in ${manifest.path || 'kortix.yaml'}`,
    };
  }
  const normalized = normalizeRequiredConnectorAliases(entry.block);
  if (!normalized.ok) return normalized;
  const merged: Record<string, unknown> = normalized.block;
  writeGrantSet(merged, 'secrets', scope.env);
  writeGrantSet(merged, 'connectors', scope.connectors);
  writeGrantSet(merged, 'apps', scope.apps);
  if (scope.connectorsRequired !== undefined) {
    const required = Array.from(new Set(scope.connectorsRequired));
    if (required.length === 0) delete merged.connectors_required;
    else merged.connectors_required = required;
  }
  if (scope.policySets !== undefined) {
    const current = merged.policy_sets;
    const sets: Record<string, unknown> =
      current && typeof current === 'object' && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {};
    for (const [slug, name] of Object.entries(scope.policySets)) {
      if (name === null || name === 'base') delete sets[slug];
      else sets[slug] = name;
    }
    merged.policy_sets = sets;
  }
  dropEmptyPolicySets(merged);
  const effectiveConnectors = merged.connectors;
  const effectiveRequired = merged.connectors_required;
  if (Array.isArray(effectiveRequired)) {
    if (effectiveConnectors === undefined || effectiveConnectors === 'none') {
      delete merged.connectors_required;
    } else if (Array.isArray(effectiveConnectors)) {
      const granted = new Set(effectiveConnectors as string[]);
      const kept = (effectiveRequired as string[]).filter((slug) => granted.has(slug));
      if (kept.length === 0) delete merged.connectors_required;
      else merged.connectors_required = kept;
    }
  }
  return applyAgentMapBlock(manifest, agentName, merged);
}

/**
 * Drop an emptied `policy_sets` map (`{}` from an editor that cleared the last
 * set). Entries on connectors the block no longer grants are KEPT: such an
 * entry is inert while the connector is un-granted and applies again on
 * re-grant. Pruning it would let a writer without project.connector.write move
 * the agent onto the base rules by un-granting and re-granting the connector.
 */
export function dropEmptyPolicySets(block: Record<string, unknown>): void {
  const map = block.policy_sets;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  if (Object.keys(map).length === 0) delete block.policy_sets;
}

/** The agent grant lists one item can be added to (`POST /agents/:agentName/grants`). */
export type AgentGrantKind = 'apps' | 'connectors' | 'secrets' | 'kortix_permissions' | 'skills' | 'commands' | 'extensions' | 'tools';

/**
 * Add ONE item to ONE of a declared agent's grant lists: the write behind an
 * approved access request (./grant-requests.ts) and the one-item grant route.
 * Only ever widens: a list that is already `all` or already holds the item is
 * left as it is (`alreadyGranted`, nothing to commit). Every other field of the
 * block is kept verbatim, and the result goes through the same validation as
 * every agent edit (an ungrantable `kortix_permissions` action is refused).
 */
export function widenAgentGrantV2(
  manifest: ParsedManifest,
  agentName: string,
  kind: AgentGrantKind,
  item: string,
): (ApplyAgentBlockResult & { notFound?: boolean; alreadyGranted?: boolean }) {
  const rawAgents = manifest.raw.agents;
  const existing =
    rawAgents && typeof rawAgents === 'object' && !Array.isArray(rawAgents)
      ? (rawAgents as Record<string, unknown>)[agentName]
      : undefined;
  const entry = agentBlockOf(agentName, existing);
  if (!entry.ok) return entry;
  if (!entry.block) {
    return { ok: false, notFound: true, error: `No agent "${agentName}" declared in ${manifest.path || 'kortix.yaml'}` };
  }
  const normalized = normalizeRequiredConnectorAliases(entry.block);
  if (!normalized.ok) return normalized;
  const block: Record<string, unknown> = normalized.block;
  // `kortix_cli` is the deprecated alias of `kortix_permissions`: widen the canonical key.
  if (kind === 'kortix_permissions' && block.kortix_permissions === undefined && block.kortix_cli !== undefined) {
    block.kortix_permissions = block.kortix_cli;
    delete block.kortix_cli;
  }
  // The Kortix permissions may be rules (AD95): widen what the block reads as. The write saves
  // them as rules with Drive-style access, else as the key (`applyAgentMapBlock`).
  const current = kind === 'kortix_permissions' && block.kortix_permissions === undefined ? kortixPermissionsAsGrant(block) : block[kind];
  // An omitted `tools` list is every tool (compile-agent-config.ts): writing one name would narrow it.
  if (kind === 'tools' && current === undefined) return { ok: true, raw: manifest.raw, alreadyGranted: true };
  if (current === 'all' || current === '*' || (Array.isArray(current) && current.includes('*'))) {
    return { ok: true, raw: manifest.raw, alreadyGranted: true };
  }
  const list = Array.isArray(current) ? (current as unknown[]).filter((v): v is string => typeof v === 'string') : [];
  // A permission may be spelled by its workspace or its legacy name.
  const same = (held: string) => held === item || (kind === 'kortix_permissions' && toLegacyAction(held) === toLegacyAction(item));
  if (list.some(same)) return { ok: true, raw: manifest.raw, alreadyGranted: true };
  block[kind] = [...list, item];
  return applyAgentMapBlock(manifest, agentName, block);
}

/** An agent block's Kortix permissions as a grant value: `all`, or a list of workspace names (empty: Off). */
function kortixPermissionsAsGrant(block: Record<string, unknown>): 'all' | string[] {
  const permissions = agentBlockKortixPermissions(block);
  return permissions === 'all' ? 'all' : permissions.map(toWorkspaceAction);
}

type GrantSecretToAgentResult =
  | {
      ok: true;
      raw: Record<string, unknown>;
      /** The list already admitted the identifier — the caller must NOT commit. */
      alreadyGranted: boolean;
      adoptedGovernance: boolean;
    }
  | { ok: false; error: string; issues?: ManifestIssue[] };

/**
 * Add ONE secret identifier to ONE agent's `secrets:` allowlist — the write
 * behind the "No agent can receive this secret" warning
 * (`delivery_blocked_reason: 'no_agent_grant'`, ./serializers.ts). Narrower
 * than `applyAgentScopeV2` on purpose: that route replaces a whole grant set
 * and refuses an undeclared agent, while this one only ever WIDENS, and
 * upserts the agent entry when the roster does not name it yet.
 *
 * Three behaviours here are not obvious:
 *
 * 1. **`secrets: all` is expanded, not overwritten.** `resolveSecretDelivery`
 *    withholds an `egress`/`broker` row from an `'all'` grant
 *    (`agent_grant_unscoped`), so the grant HAS to become an explicit list for
 *    the secret to arrive. Writing just this identifier would silently revoke
 *    every other project secret from the agent, so `projectIdentifiers` — what
 *    `'all'` currently resolves to — is written out alongside it. Delivery
 *    today is unchanged; only a secret added LATER now needs its own grant.
 * 2. **`adoptedGovernance` covers the absent manifest too.** `revision === null`
 *    means no manifest file exists in the repo (`loadManifestForEdit`
 *    synthesized one), so the commit publishes the project's first roster and
 *    default-denies every agent it omits (../agents.ts) — the same hazard as
 *    adding the first `agents:` block to an existing file.
 * 3. **An already-admitting list is reported, never rewritten.** The caller
 *    skips the commit, so the manifest keeps its author's ordering and casing.
 */
export function grantSecretToAgentV2(
  manifest: ParsedManifest,
  agentName: string,
  identifier: string,
  projectIdentifiers: readonly string[] = [],
): GrantSecretToAgentResult {
  const agents = agentsMapOf(manifest);
  if (!agents.ok) return agents;
  const adoptedGovernance =
    (manifest.revision ?? null) === null || !agents.map || Object.keys(agents.map).length === 0;

  const entry = agentBlockOf(agentName, agents.map?.[agentName]);
  if (!entry.ok) return entry;
  if (!entry.block) {
    const applied = applyAgentBlockV2(manifest, agentName, { secrets: [identifier] });
    return applied.ok ? { ...applied, alreadyGranted: false, adoptedGovernance } : applied;
  }
  const normalized = normalizeRequiredConnectorAliases(entry.block);
  if (!normalized.ok) return normalized;
  const merged = normalized.block;

  const current = merged.secrets;
  if (Array.isArray(current)) {
    // No commit, so nothing is adopted either.
    if (listAdmits(current, identifier)) {
      return { ok: true, raw: manifest.raw, alreadyGranted: true, adoptedGovernance: false };
    }
    // Append to the author's entries verbatim. A non-string entry is left in
    // place for `validateManifest` to reject, never quietly dropped.
    merged.secrets = [...current, identifier];
  } else if (resolveGrantSet(current, 'none') === 'all') {
    // Every other project identifier, then the new one last so the diff reads
    // as an addition. Both filters use the same case-insensitive rule the
    // delivery gate does.
    const expanded: string[] = [];
    for (const entry of projectIdentifiers) {
      if (listAdmits([identifier], entry) || listAdmits(expanded, entry)) continue;
      expanded.push(entry);
    }
    merged.secrets = [...expanded, identifier];
  } else {
    merged.secrets = [identifier];
  }

  const applied = applyAgentMapBlock(manifest, agentName, merged);
  return applied.ok ? { ...applied, alreadyGranted: false, adoptedGovernance } : applied;
}

// ─── The editor's view of a block ──────────────────────────────────────────
//
// An agent is ONE block: behavior, prompt (`prompt` or `prompt_file`) and
// grants. The editor's wire shape is `block` (governance) plus
// `block.behavior` (behavior + `prompt`), mapped onto that block and, at most,
// the agent's prompt file. No `.md` frontmatter is ever written.

/** v3 behavior keys: the editor serves and writes them as `behavior`. `mode` and `hidden` are deprecated: read, never written. */
const BEHAVIOR_KEYS_V3: readonly string[] = [
  'primary',
  'description',
  'mode',
  'model',
  'variant',
  'temperature',
  'top_p',
  'steps',
  'options',
  'color',
  'avatar',
  'hidden',
  'tool_permissions',
];

/** The governance keys the editor owns: a PUT replaces them. */
const GOVERNANCE_KEYS_V3: readonly string[] = [
  'enabled',
  'tools',
  'environment',
  // Deprecated spellings: owned so a write clears them.
  'sandbox',
  'skills',
  'connectors',
  'connectors_required',
  'connectors_personal',
  'secrets',
  'apps',
  'kortix_permissions',
  'kortix_cli',
  'repository_access',
  'workspace',
];

/** Grant sets. `none` is the default, so it is written by omitting the key. */
const GRANT_KEYS_V3: readonly string[] = [
  'skills',
  'commands',
  'extensions',
  'connectors',
  'secrets',
  'apps',
  'kortix_permissions',
];

/** The key order of a written v3 agent block. Keys not listed (`space`) follow. */
const BLOCK_ORDER_V3: readonly string[] = [
  'title',
  ...BEHAVIOR_KEYS_V3.filter((key) => key !== 'tool_permissions'),
  'prompt',
  'prompt_file',
  'tool_permissions',
  'enabled',
  'tools',
  'skills',
  'commands',
  'extensions',
  'codemode',
  'context',
  'connectors',
  'connectors_required',
  'policy_sets',
  'accounts',
  'secrets',
  'apps',
  'kortix_permissions',
  'environment',
];

function orderBlockV3(block: Record<string, unknown>): Record<string, unknown> {
  const rank = (key: string) => {
    const index = BLOCK_ORDER_V3.indexOf(key);
    return index === -1 ? BLOCK_ORDER_V3.length : index;
  };
  return Object.fromEntries(Object.entries(block).sort(([a], [b]) => rank(a) - rank(b)));
}

/**
 * The editor's view of a v3 agent block: `governance` is the wire `block`
 * (grants, `file` = the `prompt_file`), `behavior` the
 * behavior keys plus `prompt` (inline, or `promptText`, the prompt file's text).
 */
export function agentConfigViewV3(
  block: Record<string, unknown>,
  promptText: string | null,
): { governance: Record<string, unknown>; behavior: Record<string, unknown> } {
  const behavior: Record<string, unknown> = {};
  const governance: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(block)) {
    // The wire has one spelling per meaning: the rules hold only allow/ask/deny, "every name" is `all`.
    // AD93: served as `tool_permissions`, and as the old name `permission` (same value) so a
    // client built before the rename reads the rules and does not save them away.
    if (key === 'tool_permissions') behavior.tool_permissions = behavior.permission = normalizePermissionConfig(value);
    // Left beside `tool_permissions` only when the file holds both with different rules (an error): never served.
    else if (key === 'permission') continue;
    else if (BEHAVIOR_KEYS_V3.includes(key) || key === 'prompt') behavior[key] = value;
    else if (key === 'prompt_file') governance.file = value;
    // Deprecated and inert (`agent-subagents`): never served, dropped on the next save.
    else if (key === 'subagents') continue;
    else governance[key] = EVERY_GRANT_WIRE_KEYS.includes(key) && isEveryGrant(value) ? 'all' : value;
  }
  if (block.prompt_file !== undefined && promptText?.trim()) behavior.prompt = promptText;
  // AD95: the permissions are rules of the agent's own set on `kortix`. The
  // wire keeps serving them as `kortix_permissions` (`all`, a list of
  // workspace names; Off omits it), read-only from the rules, so every
  // client that reads or round-trips the key keeps working.
  // `policy_sets` is served without them: a client sees the rule sets it
  // always saw, and a PUT writes the permissions back as rules.
  if (governance.kortix_permissions === undefined && governance.kortix_cli === undefined) {
    const permissions = agentBlockKortixPermissions(block);
    if (permissions === 'all') governance.kortix_permissions = 'all';
    else if (permissions.length > 0) governance.kortix_permissions = permissions.map(toWorkspaceAction);
    const sets = policySetsWithoutPermissionRules(governance.policy_sets);
    if (sets === undefined) delete governance.policy_sets;
    else governance.policy_sets = sets;
  }
  // The deprecated `mode: primary` reads as `primary: true`.
  if (isPrimaryBlock(block)) behavior.primary = true;
  const repository = normalizeRepositoryAccess(governance, true);
  return { governance: repository.ok ? repository.block : governance, behavior };
}

/** `primary: true`, or the deprecated `mode: primary`. */
function isPrimaryBlock(block: Record<string, unknown>): boolean {
  return block.primary === true || block.mode === 'primary';
}

/**
 * The tool permissions a save sends (AD93). Writers save `tool_permissions`;
 * an older client sends the old name `permission`, and one that spreads the
 * view and changes one key sends both. Both with different rules: the key
 * whose rules differ from the stored ones (`stored`) is the edit. Both differ
 * from the stored rules: refused, as the editor cannot tell which one counts.
 */
function sentToolPermissions(
  sent: unknown,
  sentOld: unknown,
  stored: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (sentOld === undefined) return { ok: true, value: sent };
  if (sent === undefined) return { ok: true, value: sentOld };
  const same = (a: unknown, b: unknown) => isDeepStrictEqual(normalizePermissionConfig(a), normalizePermissionConfig(b));
  if (same(sent, sentOld) || same(sentOld, stored)) return { ok: true, value: sent };
  if (same(sent, stored)) return { ok: true, value: sentOld };
  return { ok: false, error: '`behavior.permission` and `behavior.tool_permissions` differ. Send the rules once, as `tool_permissions`; `permission` is its old name.' };
}

export type ApplyAgentConfigV3Result =
  | {
      ok: true;
      raw: Record<string, unknown>;
      promptWrite: { path: string; content: string } | null;
      /** `inlinePrompt`: the prompt file the agent named before its prompt went inline. The caller removes it unless anything else names it. */
      promptRemove: string | null;
    }
  | { ok: false; error: string; issues?: ManifestIssue[] };

/**
 * Write the editor's draft onto a v3 agent block. `governance` replaces the
 * governance keys; a v3-only grant (`commands`, `extensions`,
 * `codemode`, `context`) it omits is kept, so an editor that predates them never drops
 * them, and `none` clears one. `behavior`, when sent, replaces the behavior
 * keys and the prompt: the prompt goes to the existing `prompt_file`
 * (`promptWrite`), else stays inline, else a new prompt becomes
 * `agents/<name>.md`. `file` is server-owned: only the current `prompt_file`
 * is accepted. The result is validated like every other manifest write.
 *
 * `inlinePrompt` (flag `path_access`: each agent is one file): the prompt is
 * always written inline as `prompt`, and no prompt file is made. An agent
 * that named a `prompt_file` loses the key, and the file is `promptRemove`.
 */
export function applyAgentConfigV3(
  manifest: ParsedManifest,
  agentName: string,
  input: { governance: Record<string, unknown>; behavior?: Record<string, unknown> },
  opts: { inlinePrompt?: boolean } = {},
): ApplyAgentConfigV3Result {
  const agents = agentsMapOf(manifest);
  if (!agents.ok) return agents;
  const entry = agentBlockOf(agentName, agents.map?.[agentName]);
  if (!entry.ok) return entry;
  const current = entry.block ?? {};
  const currentFile = typeof current.prompt_file === 'string' ? current.prompt_file : undefined;
  const { file, ...governance } = input.governance;
  if (file !== undefined && file !== currentFile) {
    return {
      ok: false,
      error: currentFile
        ? `agents.${agentName}.prompt_file is "${currentFile}" and cannot be changed here. Move the file in the repository and update kortix.yaml in the same commit.`
        : `agents.${agentName} has no prompt_file; send no file.`,
    };
  }

  const next: Record<string, unknown> = { ...current };
  for (const key of GOVERNANCE_KEYS_V3) delete next[key];
  for (const [key, value] of Object.entries(governance)) {
    if (value === undefined) continue;
    // The wire's `all` is written `"*"`, unless the file already says every name another way.
    if (EVERY_GRANT_WIRE_KEYS.includes(key) && isEveryGrant(value)) writeEveryGrant(next, key, current[key]);
    else next[key] = value;
  }
  // The editor owns the Kortix permissions: what it sends (none when it sends
  // nothing, as before). With Drive-style access they become the permission
  // rules of the agent's own set on `kortix` (AD95); the view serves them as
  // `kortix_permissions`, so a GET → PUT round trip writes the same rules.
  // Elsewhere the key is written as sent, as before. The deprecated alias
  // `kortix_cli` sent beside a different `kortix_permissions` is refused.
  const aliases = normalizeKortixPermissionAliases({ kortix_permissions: governance.kortix_permissions, kortix_cli: governance.kortix_cli });
  if (!aliases.ok) return aliases;
  if (writesKortixPermissionRules(manifest)) {
    const sentPermissions = next.kortix_permissions ?? next.kortix_cli ?? 'none';
    if (sameKortixPermissions(kortixPermissionsFromGrant(sentPermissions), agentBlockKortixPermissions(current))) keepKortixPermissions(next, current);
    else writeKortixPermissionRules(next, sentPermissions);
  } else dropKortixPermissionRulesBesideKey(next);

  let promptWrite: { path: string; content: string } | null = null;
  let promptRemove: string | null = null;
  if (input.behavior !== undefined) {
    const { prompt, tool_permissions: sentRules, permission: sentOldRules, ...behavior } = input.behavior;
    const rules = sentToolPermissions(sentRules, sentOldRules, current.tool_permissions);
    if (!rules.ok) return rules;
    // `permission` too: a file that held both keys keeps only the one the editor saves.
    for (const key of [...BEHAVIOR_KEYS_V3, 'permission']) delete next[key];
    for (const [key, value] of Object.entries(behavior)) {
      if (value === undefined) continue;
      next[key] = value;
    }
    if (rules.value !== undefined) {
      // The view served `all` as `allow`: unchanged rules keep the file's spelling.
      next.tool_permissions = isDeepStrictEqual(normalizePermissionConfig(current.tool_permissions), normalizePermissionConfig(rules.value)) ? current.tool_permissions : rules.value;
    }
    const text = typeof prompt === 'string' ? prompt : '';
    if (opts.inlinePrompt) {
      if (text.trim()) next.prompt = text;
      else delete next.prompt;
      if (currentFile) {
        delete next.prompt_file;
        promptRemove = currentFile;
      }
    } else if (currentFile) {
      promptWrite = { path: currentFile, content: text };
    } else if (current.prompt !== undefined || !text.trim()) {
      if (text.trim()) next.prompt = text;
      else delete next.prompt;
    } else {
      const path = defaultAgentFile(agentName);
      next.prompt_file = path;
      promptWrite = { path, content: text };
    }
  }
  // `primary: true` is the one visibility switch. A write drops the deprecated `mode`,
  // `hidden` and `subagents`; a body without `primary` maps an old client's `mode`, else keeps the agent's.
  const sent = input.behavior ?? {};
  const primary = typeof sent.primary === 'boolean' ? sent.primary : typeof sent.mode === 'string' ? sent.mode === 'primary' : isPrimaryBlock(current);
  delete next.mode;
  delete next.hidden;
  delete next.subagents;
  delete next.primary;
  if (primary) next.primary = true;
  for (const key of GRANT_KEYS_V3) {
    if (next[key] === 'none') delete next[key];
  }
  // `record` is the default context: written by omitting the key, so an omitted one is never read as a choice.
  if (next.context === 'record') delete next.context;

  const applied = applyAgentMapBlock(manifest, agentName, orderBlockV3(next));
  if (!applied.ok) return applied;
  const written = applied.raw.agents as Record<string, Record<string, unknown>>;
  written[agentName] = orderBlockV3(written[agentName]!);
  return { ok: true, raw: applied.raw, promptWrite, promptRemove };
}
