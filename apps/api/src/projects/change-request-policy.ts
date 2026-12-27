/**
 * Change-request authorization decisions that are ABOUT the session, not about
 * the caller's role — pure, no I/O, so both are testable and neither can drift
 * into a route handler where nobody finds it.
 *
 * These are the second half of the git ref policy. `git-proxy/ref-policy.ts`
 * stops a session pushing anywhere but its own branch; without the two rules
 * here that would be one hop from useless, because a change request is the
 * sanctioned way to move commits onto another branch and the merge writes that
 * branch SERVER-side, never passing through the proxy at all.
 */
import { normalizeImportPath, normalizeTriggerEntry, parseManifestText, policySetsWithoutPermissionRules, resourceImportCollection, type OneFileCollection } from '@kortix/manifest-schema';
import { isMap, isScalar, parseDocument } from 'yaml';
import {
  CAPABILITY_EVENTS,
  capabilitiesSourceNeeds,
  DELIVERY_SAFE_TRIGGER_FIELDS,
  triggerEntryEnabled,
  type TriggerSource,
} from './events/capability-events';
import { configPathClass, configReferences, isContentPath } from './config-source/config-paths';
import { agentFilesFolder } from './agent-files';
import { describeSecretFindings, type SecretFinding, type SecretScan } from './secret-scan';

// The git proxy reads the capability events through this module
// (git-proxy/ref-policy.ts): a person's push to the default branch.
export { CAPABILITY_EVENTS };

/** Which branch does a change request opened from a session target? */
export type CrBaseDecision =
  | { ok: true; baseRef: string }
  | { ok: false; code: string; error: string };

export function resolveChangeRequestBase(input: {
  /** `base_ref` as supplied by the caller, if any. */
  requested: string | null;
  /** The originating session's own base, when the CR is attached to a session. */
  sessionBase: string | null;
  /** The project's default branch. */
  projectDefault: string;
  /** True when the caller is a session/agent principal rather than a person. */
  actorIsSession: boolean;
}): CrBaseDecision {
  // A change request opened from a session targets the branch that session was
  // STARTED from — not the project default. Those differ whenever a team keeps
  // a long-lived branch as its trunk and the default branch for production: a
  // session branched off `dev` used to produce a change request into `main`,
  // proposing to ship to production work only ever meant for `dev`.
  const derived = input.sessionBase ?? input.projectDefault;
  if (!input.requested) return { ok: true, baseRef: derived };
  if (input.requested === derived) return { ok: true, baseRef: derived };
  // A person may retarget: choosing where work lands is a review decision, and
  // `kortix cr open --base` is how it is made. An agent may not — otherwise the
  // rule is advisory and the first thing a confused agent does is aim at main.
  if (input.actorIsSession) {
    return {
      ok: false,
      code: 'CR_BASE_NOT_SESSION_BASE',
      error:
        `This session was started from "${derived}", so its change request targets "${derived}" — ` +
        `it cannot be retargeted at "${input.requested}". ` +
        'Ask the user to open the change request against a different base.',
    };
  }
  return { ok: true, baseRef: input.requested };
}

/**
 * May this caller merge this change request?
 *
 * A session may merge its own change request only when its agent has an
 * explicit merge grant. Without this, an ungoverned agent (null grant) could
 * open and merge a change request to bypass the direct-push ref policy.
 *
 * A session merging a change request another actor opened still follows the
 * ordinary role and agent-scope gates on the route.
 */
export function refusesSelfMerge(input: {
  /** Session id of the acting token, or null for a person. */
  actingSessionId: string | null;
  /** The session the change request was opened from, if any. */
  originSessionId: string | null;
  /** Whether the agent's manifest explicitly grants project.gitops.merge. */
  hasExplicitMergeGrant: boolean;
}): boolean {
  return Boolean(input.actingSessionId)
    && input.actingSessionId === input.originSessionId
    && !input.hasExplicitMergeGrant;
}

/** Bind a session-opened CR to the authenticated session, not a body field. */
export function resolveChangeRequestOrigin(input: {
  actorIsSession: boolean;
  actingSessionId: string | null;
  requestedSessionId: string | null;
}): { ok: true; originSessionId: string | null } | { ok: false; code: string; error: string } {
  if (!input.actorIsSession) return { ok: true, originSessionId: input.requestedSessionId };
  if (!input.actingSessionId) {
    return { ok: false, code: 'CR_SESSION_ID_REQUIRED', error: 'Session identity is required.' };
  }
  if (input.requestedSessionId && input.requestedSessionId !== input.actingSessionId) {
    return {
      ok: false,
      code: 'CR_SESSION_ID_MISMATCH',
      error: 'session_id must match the authenticated session.',
    };
  }
  return { ok: true, originSessionId: input.actingSessionId };
}

/**
 * A merge needs what the direct write of each section it changes needs, for an
 * agent as for a person. One row per top-level `kortix.yaml` key, with the
 * permission its direct writer asserts; a key with no dedicated route gets the
 * permission of what it configures. `agents.<name>.policy_sets` is the one
 * field whose writer asks more than its section (`agent-config.ts`,
 * `agent-scope.ts`); triggers ask create, update or delete by what changed. A
 * key this table does not name (a key added to the schema later) needs
 * `UNLISTED_SECTION_ACTION`, and `change-request-policy.test.ts` fails until
 * the schema's every key has a row.
 *
 * The Manager role holds every one of these; the web role editor adds them to a
 * role that gets `project.gitops.merge` (its catalog `implies`), but the API
 * accepts a custom role without them, so the merge asks. An agent's
 * `kortix_permissions` list is flat, so it must name them (or `all`).
 */
export const MANIFEST_SECTION_ACTIONS: ReadonlyArray<readonly [section: string, action: string]> = [
  // PUT /agents/:name/config|scope, PUT /default-agent; what every agent loads
  ['agents', 'project.agent.write'],
  ['default_agent', 'project.agent.write'],
  ['builtin_agents', 'project.agent.write'],
  ['tools', 'project.agent.write'],
  ['extensions', 'project.agent.write'],
  ['evals', 'project.agent.write'],
  // POST|DELETE /connectors, PUT /connectors/:slug/*, PUT /policies (connectors/manifest-*.ts)
  ['connectors', 'project.connector.write'],
  ['policies', 'project.connector.write'],
  ['policy', 'project.connector.write'],
  ['approvals', 'project.connector.write'],
  // App create and PATCH (apps/app-manifest.ts, apps/route-access.ts)
  ['apps', 'project.app.write'],
  // Skill registration (projects/routes/project-skills.ts); removing one also
  // asks project.agent.write, as its route does (below)
  ['skills', 'project.skill.write'],
  ['commands', 'project.command.write'],
  // The machines agents work on: image, size, repos, setup and outbound network. POST|PATCH|DELETE /sandbox-templates too.
  ['environments', 'project.sandbox.write'],
  ['default_environment', 'project.sandbox.write'],
  ['sandbox', 'project.sandbox.write'], // deprecated spelling of environments
  ['sandboxes', 'project.sandbox.write'], // deprecated spelling of environments
  // The secret names sessions receive
  ['env', 'project.secret.write'],
  ['trigger_session_readers', 'project.trigger.update'],
  // PATCH /projects/:id (manifest-project-name.ts) and the file's own shape
  ['config_validator', 'project.settings.write'],
  ['project', 'project.settings.write'],
  ['spaces', 'project.settings.write'],
  ['runtime', 'project.settings.write'],
  ['imports', 'project.settings.write'],
  ['kortix_version', 'project.settings.write'],
];

/** What a change to a top-level key with no row in `MANIFEST_SECTION_ACTIONS` needs. */
export const UNLISTED_SECTION_ACTION = 'project.settings.write';

/**
 * Every permission `requiredManifestActions` can ask. A session's push straight
 * to the default branch skips the merge, so it needs all of them
 * (git-proxy/ref-policy.ts).
 */
export const MANIFEST_WRITE_ACTIONS = [
  'project.agent.write',
  'project.trigger.create',
  'project.trigger.update',
  'project.trigger.delete',
  'project.connector.write',
  'project.app.write',
  'project.skill.write',
  'project.command.write',
  'project.sandbox.write',
  'project.secret.write',
  'project.settings.write',
  // A trigger whose source can match a capability event (`capabilitiesSourceNeeds`).
  'project.gitops.read',
  'project.trigger.read',
] as const;

const SECTION_ACTION = new Map(MANIFEST_SECTION_ACTIONS);

/**
 * Whether `imports` moves from `before` to `after` only by the one entry
 * `entry` (the agent folder, `agents/`), added or removed, every other entry
 * the same and in the same order. An absent key is an empty list.
 */
function onlyAgentFolderImport(before: unknown, after: unknown, entry: string): boolean {
  const list = (value: unknown): unknown[] | null => (value === undefined || value === null ? [] : Array.isArray(value) ? value : null);
  const [was, now] = [list(before), list(after)];
  if (!was || !now || Math.abs(was.length - now.length) !== 1) return false;
  const [longer, shorter] = was.length > now.length ? [was, now] : [now, was];
  return longer.some((value, i) => value === entry && canonicalJson([...longer.slice(0, i), ...longer.slice(i + 1)]) === canonicalJson(shorter));
}

/**
 * The section action of one one-file import entry (AD91) added or removed:
 * what creating or deleting an entry of its collection asks. Triggers ask
 * create to add the folder and delete to drop it, as their entries do.
 */
const ONE_FILE_IMPORT_ACTION: Readonly<Record<OneFileCollection, { add: string; remove: string }>> = {
  agents: { add: 'project.agent.write', remove: 'project.agent.write' },
  connectors: { add: 'project.connector.write', remove: 'project.connector.write' },
  triggers: { add: 'project.trigger.create', remove: 'project.trigger.delete' },
  apps: { add: 'project.app.write', remove: 'project.app.write' },
  environments: { add: 'project.sandbox.write', remove: 'project.sandbox.write' },
  tools: { add: 'project.agent.write', remove: 'project.agent.write' },
  commands: { add: 'project.command.write', remove: 'project.command.write' },
  extensions: { add: 'project.agent.write', remove: 'project.agent.write' },
};

/**
 * `path_access` on (AD91): the actions an `imports` change asks when every
 * entry it adds or removes is a one-file import entry (`triggers/`,
 * `connectors/<slug>/connector.yaml`, …; manifest-schema
 * `resourceImportCollection`) and every other entry stays, in order: the
 * action of each such entry's collection ({@link ONE_FILE_IMPORT_ACTION}).
 * Null for any other `imports` change, and for one that adds and removes no
 * entry. The files an added or removed entry covers take their own path
 * rights in the write decision (apply-change.ts `redeclared`).
 */
function oneFileImportActions(before: unknown, after: unknown, manifestPath: string): string[] | null {
  const list = (value: unknown): unknown[] | null => (value === undefined || value === null ? [] : Array.isArray(value) ? value : null);
  const [was, now] = [list(before), list(after)];
  if (!was || !now) return null;
  const collection = (value: unknown) => {
    const entry = normalizeImportPath(value);
    return entry === null ? null : resourceImportCollection(manifestPath, entry);
  };
  if (canonicalJson(was.filter((v) => collection(v) === null)) !== canonicalJson(now.filter((v) => collection(v) === null))) return null;
  const counted = (values: unknown[]) => {
    const out = new Map<string, number>();
    for (const v of values) if (collection(v) !== null) out.set(canonicalJson(v), (out.get(canonicalJson(v)) ?? 0) + 1);
    return out;
  };
  const [had, has] = [counted(was), counted(now)];
  const actions = new Set<string>();
  for (const value of new Set([...was, ...now])) {
    const key = collection(value);
    if (key === null) continue;
    const diff = (has.get(canonicalJson(value)) ?? 0) - (had.get(canonicalJson(value)) ?? 0);
    if (diff > 0) actions.add(ONE_FILE_IMPORT_ACTION[key].add);
    if (diff < 0) actions.add(ONE_FILE_IMPORT_ACTION[key].remove);
  }
  // A change that adds and removes no entry (a reorder) is no collection's: it asks settings.write.
  return actions.size > 0 ? [...actions] : null;
}

/**
 * Which of `MANIFEST_WRITE_ACTIONS` moving the manifest from `baseText` to
 * `headText` needs. Compared on parsed values, so formatting and key order do
 * not count. `null` = no manifest on that side. A side that does not parse
 * needs every one of them: the check fails closed.
 *
 * An `imports` change that only adds or removes the exact entry of the agent
 * folder beside the manifest (`agents/` for `kortix.yaml`; `manifestPath`
 * names another root) is an agent write, `project.agent.write`: with
 * `path_access` on, the first agent a writer creates adds it and the last one
 * it removes drops it (projects/agent-files.ts). The files that entry imports
 * take their own rights (the `agents` folder, and each section they change).
 * Any other `imports` change needs `project.settings.write`.
 *
 * With `ownFile` (`path_access` on, AD91), an `imports` change that only
 * adds or removes one-file import entries (`triggers/`,
 * `connectors/<slug>/connector.yaml`, …) asks the action of each entry's
 * collection ({@link oneFileImportActions}), as creating or deleting such an
 * entry does: a writer that creates the first trigger adds `triggers/`.
 *
 * `ownFile` (Drive-style Access Plan A3.1, `path_access` on): the agents
 * each side declares in their own file (`agents/<name>.yaml` beside the
 * manifest, {@link ownFileAgents}). That file's path level decided their
 * entry, so their `agents.<name>` entry asks no section action here. Every
 * other entry still does (T4, T5): an agent declared in the root or in
 * another agent's file, a collection inside an agent file (a smuggled
 * `connectors:` asks `project.connector.write`), and each root section. The
 * field actions see every agent: `policy_sets` asks
 * `project.connector.write`, `environment` asks `project.sandbox.write`.
 */
export function requiredManifestActions(
  baseText: string | null,
  headText: string | null,
  manifestPath?: string | null,
  ownFile?: { before: ReadonlySet<string>; after: ReadonlySet<string> },
): string[] {
  const read = (text: string | null): Record<string, unknown> | null => {
    if (text === null || !text.trim()) return {};
    try {
      return parseManifestText(text);
    } catch {
      return null;
    }
  };
  const before = read(baseText);
  const after = read(headText);
  if (before === null || after === null) return [...MANIFEST_WRITE_ACTIONS];
  const required = new Set<string>();
  const agentFolderEntry = `${agentFilesFolder(manifestPath || 'kortix.yaml')}/`;
  for (const section of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (section === 'triggers') continue;
    if (section === 'agents' && ownFile) {
      if (canonicalJson(withoutAgents(before.agents, ownFile.before)) !== canonicalJson(withoutAgents(after.agents, ownFile.after))) required.add(SECTION_ACTION.get('agents')!);
      continue;
    }
    if (canonicalJson(before[section]) === canonicalJson(after[section])) continue;
    if (section === 'imports' && onlyAgentFolderImport(before.imports, after.imports, agentFolderEntry)) {
      required.add(SECTION_ACTION.get('agents')!);
      continue;
    }
    const oneFile = section === 'imports' && ownFile ? oneFileImportActions(before.imports, after.imports, manifestPath || 'kortix.yaml') : null;
    if (oneFile) {
      for (const action of oneFile) required.add(action);
      continue;
    }
    required.add(SECTION_ACTION.get(section) ?? UNLISTED_SECTION_ACTION);
  }
  // An agent's rules: its set names or inline sets, and the accounts it runs as with their sets (AD42), by content.
  if (agentFieldChanged(before.agents, after.agents, 'policy_sets') || agentFieldChanged(before.agents, after.agents, 'accounts')) required.add('project.connector.write');
  // Moving an agent onto another environment can change what its sandbox reaches.
  if (agentFieldChanged(before.agents, after.agents, 'environment')) required.add('project.sandbox.write');
  if (keysRemoved(before.skills, after.skills)) required.add('project.agent.write');
  const was = triggersByKey(before.triggers);
  const now = triggersByKey(after.triggers);
  for (const [key, { json, item }] of now) {
    const before = was.get(key);
    if (before?.json === json) continue;
    required.add(before ? 'project.trigger.update' : 'project.trigger.create');
    // An edit of delivery-safe fields only, that does not turn the trigger
    // on: what its PATCH asks (lib/trigger-source-access.ts).
    if (before && deliverySafeEdit(before.item, item)) continue;
    // A trigger that can hear a capability event: what its route asks
    // (lib/trigger-source-access.ts). One that cannot be read asks them all.
    const source = triggerSource(item);
    for (const action of source ? capabilitiesSourceNeeds(source) : Object.values(CAPABILITY_EVENTS)) required.add(action);
  }
  for (const key of was.keys()) if (!now.has(key)) required.add('project.trigger.delete');
  return MANIFEST_WRITE_ACTIONS.filter((action) => required.has(action));
}

/**
 * The top-level entries of one manifest file's text, for
 * {@link bytesOutsideSectionsChanged}: the text before the first entry
 * (`lead`), and each entry's key and bytes. An entry's bytes run from the
 * comment lines directly above its key (no blank line between) to the next
 * entry's. Null when the text is no YAML, or no block map at its top: no
 * byte of it can be told to a section. An empty text, or one of comments
 * only, has no entry.
 */
function topLevelEntries(text: string): { lead: string; entries: Array<{ key: string; text: string }> } | null {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return null;
  const contents = doc.contents;
  if (contents === null) return { lead: text, entries: [] };
  if (!isMap(contents) || contents.flow) return null;
  const starts: Array<{ key: string; at: number }> = [];
  for (const pair of contents.items) {
    if (!isScalar(pair.key) || !pair.key.range) return null;
    // The key's line, then each comment line directly above it.
    let at = text.lastIndexOf('\n', pair.key.range[0] - 1) + 1;
    while (at > 0) {
      const above = text.lastIndexOf('\n', at - 2) + 1;
      if (!text.slice(above, at - 1).trimStart().startsWith('#')) break;
      at = above;
    }
    starts.push({ key: String(pair.key.value), at });
  }
  const lead = text.slice(0, starts[0]?.at ?? text.length);
  return { lead, entries: starts.map((s, i) => ({ key: s.key, text: text.slice(s.at, starts[i + 1]?.at ?? text.length) })) };
}

/**
 * Whether a change of one manifest file (the root, or a file it imports that
 * is no agent file) changes bytes that no changed section accounts for
 * (Drive-style Access Plan AD29, `path_access` on): a comment, a quote or
 * the formatting of a section whose data does not change, or of the text
 * before the first section. The bytes of a section whose data changes
 * (`parseManifestText`, as {@link requiredManifestActions} compares it) are
 * that section's, and its section action covers them. Trailing whitespace of
 * a section, and of the text before it, does not count. A side that is no
 * block map (`topLevelEntries`) or does not parse: any byte change counts. No
 * text (null): an empty file.
 */
export function bytesOutsideSectionsChanged(baseText: string | null, headText: string | null): boolean {
  const before = baseText ?? '';
  const after = headText ?? '';
  if (before === after) return false;
  const was = topLevelEntries(before);
  const now = topLevelEntries(after);
  const data = (text: string): Record<string, unknown> | null => {
    if (!text.trim()) return {};
    try {
      return parseManifestText(text);
    } catch {
      return null;
    }
  };
  const wasData = data(before);
  const nowData = data(after);
  if (!was || !now || !wasData || !nowData) return true;
  if (was.lead.trimEnd() !== now.lead.trimEnd()) return true;
  const unchanged = (key: string) => canonicalJson(wasData[key]) === canonicalJson(nowData[key]);
  const kept = (entries: Array<{ key: string; text: string }>) => entries.filter((e) => unchanged(e.key)).map((e) => [e.key, e.text.trimEnd()]);
  return JSON.stringify(kept(was.entries)) !== JSON.stringify(kept(now.entries));
}

/**
 * Which agents a change to the config configures, for the agent boundary
 * (`decideAgentBoundaryFor`): an agent whose `agents.<name>` entry changes,
 * whose `prompt_file` (before or after) is among `changedPaths`, that a
 * changed trigger runs (before or after; no `agent` = the default agent), or
 * that holds a skill, tool, extension or command the change edits (its
 * registry entry or a file under it). Any other changed top-level key, and a
 * changed config file no entry names (`configuresEveryAgent`), configure every
 * agent (`*`).
 * `null` when a side does not parse: the caller fails closed.
 */
/** The agents either side of a manifest declares; an unreadable side declares none. */
export function manifestAgentNames(baseText: string | null, headText: string | null): string[] {
  const names = new Set<string>();
  for (const text of [baseText, headText]) {
    if (!text?.trim()) continue;
    try {
      const agents = parseManifestText(text).agents;
      if (agents && typeof agents === 'object' && !Array.isArray(agents)) for (const name of Object.keys(agents)) names.add(name);
    } catch {
      // agentsChangedByConfig already answered null for an unreadable side.
    }
  }
  return [...names];
}

export function agentsChangedByConfig(
  baseText: string | null,
  headText: string | null,
  changedPaths: readonly string[],
  manifestPath?: string | null,
  /** The files the release builder lists for any agent, at either side (`agentReleaseClosure`). */
  closure?: ReadonlySet<string>,
  /** The workspace's `config_one_tree`: a tool or an extension may import app source, so a change there counts too. */
  oneTree = false,
): string[] | null {
  const read = (text: string | null): Record<string, unknown> | null => {
    if (text === null || !text.trim()) return {};
    try {
      return parseManifestText(text);
    } catch {
      return null;
    }
  };
  const before = read(baseText);
  const after = read(headText);
  if (before === null || after === null) return null;
  const changed = new Set<string>();
  const agentsOf = (raw: Record<string, unknown>): Record<string, unknown> =>
    raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents) ? (raw.agents as Record<string, unknown>) : {};
  const [was, now] = [agentsOf(before), agentsOf(after)];
  const paths = new Set(changedPaths.map((path) => path.replace(/^\.?\//, '')));
  const promptFile = (spec: unknown): string | null => {
    const file = spec && typeof spec === 'object' ? (spec as Record<string, unknown>).prompt_file : undefined;
    return typeof file === 'string' ? file.replace(/^\.?\//, '') : null;
  };
  for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (canonicalJson(was[name]) !== canonicalJson(now[name])) changed.add(name);
    for (const file of [promptFile(was[name]), promptFile(now[name])]) if (file && paths.has(file)) changed.add(name);
  }
  const defaultAgent = (raw: Record<string, unknown>) => (typeof raw.default_agent === 'string' && raw.default_agent.trim() ? raw.default_agent.trim() : 'default');
  // Read as the trigger parser reads it (`normalizeTriggerEntry` flattens
  // `on:` and `run:`). An app target runs no agent; an `agent` that is not a
  // name may be any agent's (`*`); no `agent` is the default agent.
  const agentOf = (entry: { item: unknown } | undefined, raw: Record<string, unknown>): string | null => {
    if (entry === undefined) return null;
    const trigger = normalizeTriggerEntry(entry.item);
    if (!isRow(trigger)) return '*';
    if (isRow(trigger.target) && trigger.target.app !== undefined && trigger.agent === undefined) return null;
    const agent = trigger.agent;
    if (agent === undefined || agent === null) return defaultAgent(raw);
    if (typeof agent !== 'string' || !agent.trim()) return '*';
    return agent.trim() === 'default' ? defaultAgent(raw) : agent.trim();
  };
  const [triggersWere, triggersNow] = [triggersByKey(before.triggers), triggersByKey(after.triggers)];
  for (const key of new Set([...triggersWere.keys(), ...triggersNow.keys()])) {
    if (triggersWere.get(key)?.json === triggersNow.get(key)?.json) continue;
    for (const agent of [agentOf(triggersWere.get(key), before), agentOf(triggersNow.get(key), after)]) if (agent) changed.add(agent);
  }
  // Every other top-level key (`default_agent`, `builtin_agents`, connectors
  // and their rules, the workspace's rules, and any key added later) may
  // configure any agent: a change to one configures every agent (`*`). Rules
  // decide what every agent may do, the agent boundary included (the Kortix
  // connector's `@agents`), so a rule change is a person's.
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (ATTRIBUTED_KEYS.has(key)) continue;
    if (canonicalJson(before[key]) !== canonicalJson(after[key])) changed.add('*');
  }
  // Skills, tools, extensions and commands run in each agent that holds them:
  // a change to one configures each holder, as a direct write does
  // (projects/lib/agent-boundary-targets.ts).
  const attributed = new Set<string>();
  for (const [registry, grantKey, absentHoldsAll] of REGISTRIES) {
    const entries = (raw: Record<string, unknown>) => {
      const value = raw[registry];
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    };
    const [regWas, regNow] = [entries(before), entries(after)];
    for (const name of new Set([...Object.keys(regWas), ...Object.keys(regNow)])) {
      const roots = [registryRoot(regWas[name]), registryRoot(regNow[name])].filter((root): root is string => root !== null);
      const touched = [...paths].filter((path) => roots.some((root) => path === root || path.startsWith(`${root}/`)));
      for (const path of touched) attributed.add(path);
      if (canonicalJson(regWas[name]) === canonicalJson(regNow[name]) && touched.length === 0) continue;
      for (const raw of [before, after]) {
        for (const [agent, spec] of Object.entries(agentsOf(raw))) {
          const grant = spec && typeof spec === 'object' ? (spec as Record<string, unknown>)[grantKey] : undefined;
          if (holdsGrant(grant, name, absentHoldsAll)) changed.add(agent);
        }
      }
    }
  }
  for (const spec of [...Object.values(was), ...Object.values(now)]) {
    const file = promptFile(spec);
    if (file) attributed.add(file);
  }
  // Every agent's release reads the root instructions by name
  // (`AGENT_ROOT_FILES`, config-releases/builder.ts): an entry that names one
  // never makes it that entry's alone.
  for (const path of ROOT_INSTRUCTIONS) attributed.delete(path);
  if ([...paths].some((path) => !attributed.has(path) && configuresEveryAgent(path, before, after, manifestPath, closure, oneTree))) changed.add('*');
  return [...changed].sort();
}

/**
 * A changed file no agent entry or registry names configures every agent when
 * a config reader needs it (`config-source/config-paths.ts`: the root
 * `AGENTS.md` and `CLAUDE.md`, the fixed config folders, a file either side's
 * manifest references, a file an agent's release ships such as one a skill
 * links to), or when it is a module or module-resolution file and
 * either side runs a local tool or extension module: a tool's imports can sit
 * anywhere outside workspace content. The manifest itself is read key by key
 * above.
 */
function configuresEveryAgent(
  path: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  manifestPath: string | null | undefined,
  closure: ReadonlySet<string> | undefined,
  oneTree: boolean,
): boolean {
  // The class is asked without `oneTree`: a tree file no reader reads configures no agent.
  if (isContentPath(path, { oneTree })) return false;
  const refsOf = (raw: Record<string, unknown>) => configReferences(raw);
  const [was, now] = [refsOf(before), refsOf(after)];
  const references = { files: new Set([...was.files, ...now.files]), folders: [...was.folders, ...now.folders] };
  const kind = configPathClass(path, { manifestPath, references, ...(closure ? { closure } : {}) });
  if (kind === 'manifest') return false;
  if (kind !== null || AGENT_HOME_FOLDER.test(path)) return true;
  return MODULE_FILE.test(path) && (runsLocalModules(before) || runsLocalModules(after));
}

/** The instruction files at the repository root every agent's release reads. */
const ROOT_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md'];

/** Folders a harness reads agent config from by convention (`.agents/skills`, `.kortix/`, `extensions/`). */
const AGENT_HOME_FOLDER = /^(?:\.agents|\.kortix|extensions)\//;

/** A file a tool or extension module's resolution can read: source, JSON, lock and package files. */
const MODULE_FILE = /(?:\.(?:[cm]?[jt]sx?|json)|(?:^|\/)(?:bunfig\.toml|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|\.npmrc))$/;

/** Does the manifest register a tool or extension whose module is a repository file? */
function runsLocalModules(raw: Record<string, unknown>): boolean {
  return ['tools', 'extensions'].some((registry) => {
    const value = raw[registry];
    return isRow(value) && Object.values(value).some((entry) => registryRoot(entry) !== null);
  });
}

/** The top-level keys whose changes are named agent by agent above; any other key's change configures every agent. */
const ATTRIBUTED_KEYS: ReadonlySet<string> = new Set(['agents', 'triggers', 'skills', 'tools', 'extensions', 'commands']);

/** The registries whose entries run inside the agents that hold them: [registry, agent grant key, absent grant holds all]. */
const REGISTRIES: readonly (readonly [string, string, boolean])[] = [
  ['skills', 'skills', false],
  ['tools', 'tools', true],
  ['extensions', 'extensions', false],
  ['commands', 'commands', false],
];

/** The repo folder or file a registry entry points at: a path string, a command's `prompt_file`, or an extension's `pi` (a path or `{ source }`) or `opencode` module. */
function registryRoot(entry: unknown): string | null {
  const local = (value: unknown): string | null => {
    if (typeof value !== 'string' || value.startsWith('npm:')) return null;
    const root = value.replace(/^\.?\//, '').replace(/\/+$/, '');
    return root || null;
  };
  if (typeof entry === 'string') return local(entry);
  if (!entry || typeof entry !== 'object') return null;
  const spec = entry as Record<string, unknown>;
  // An extension's `pi` is a path, or pi's `{ source, … }` form; `opencode` is a module path.
  const pi = spec.pi && typeof spec.pi === 'object' ? (spec.pi as Record<string, unknown>).source : spec.pi;
  return local(spec.prompt_file) ?? local(pi) ?? local(spec.opencode) ?? local(spec.path);
}

/** Does an agent's grant hold `name`? `*`/`all`, a list naming it, or `{ exclude }` without it; absent as `absentHoldsAll`. */
function holdsGrant(grant: unknown, name: string, absentHoldsAll: boolean): boolean {
  if (grant === undefined || grant === null) return absentHoldsAll;
  if (typeof grant === 'string') return ['*', 'all'].includes(grant.trim().toLowerCase());
  if (Array.isArray(grant)) return grant.some((item) => typeof item === 'string' && (item.trim() === '*' || item.trim() === name));
  if (typeof grant === 'object' && Array.isArray((grant as { exclude?: unknown }).exclude)) {
    return !((grant as { exclude: unknown[] }).exclude).includes(name);
  }
  return false;
}

/** Does `after` lack a key `before` has? A `skills` registry is a map (or a list of names). */
function keysRemoved(before: unknown, after: unknown): boolean {
  const keysOf = (value: unknown): Set<string> => {
    if (Array.isArray(value)) return new Set(value.map((item) => canonicalJson(item)));
    if (value && typeof value === 'object') return new Set(Object.keys(value));
    return new Set();
  };
  const now = keysOf(after);
  return [...keysOf(before)].some((key) => !now.has(key));
}

/** An `agents` map without the entries `names` names, and absent when none is left; any other shape as it is. */
function withoutAgents(agents: unknown, names: ReadonlySet<string>): unknown {
  if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return agents;
  const left = Object.entries(agents as Record<string, unknown>).filter(([name]) => !names.has(name));
  return left.length ? Object.fromEntries(left) : undefined;
}

/**
 * The agents a merged manifest declares in their own file: an entry of
 * `agents` whose origin (`origins.agents`, the import resolver's) is
 * `<agent folder beside the root>/<name>.yaml` or `.yml`. An agent declared
 * in the root, or in another agent's file, is not one.
 */
export function ownFileAgents(origins: Record<string, string> | undefined, manifestPath: string | null | undefined): Set<string> {
  const folder = `${agentFilesFolder(manifestPath || 'kortix.yaml')}/`;
  const own = new Set<string>();
  for (const [name, origin] of Object.entries(origins ?? {})) {
    if (origin === `${folder}${name}.yaml` || origin === `${folder}${name}.yml`) own.add(name);
  }
  return own;
}

/**
 * Does any agent's `field` differ (`policy_sets`, `accounts`, `environment`)? An agent
 * added or removed with the field set counts: deleting an agent and declaring
 * it again must not move it onto the base rules (the same rule as
 * `changedPolicySet` in iam/agent-grant-ceiling.ts).
 */
function agentFieldChanged(before: unknown, after: unknown, field: string): boolean {
  const setsOf = (agents: unknown): Map<string, string> => {
    const out = new Map<string, string>();
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) return out;
    for (const [name, spec] of Object.entries(agents as Record<string, unknown>)) {
      const raw = spec && typeof spec === 'object' ? (spec as Record<string, unknown>)[field] : undefined;
      // AD95: the permission rules on `kortix` are the agent's permissions (project.agent.write, as
      // `kortix_permissions` was), not a rule set: only the set's other rules need project.connector.write.
      const value = field === 'policy_sets' ? policySetsWithoutPermissionRules(raw) : raw;
      out.set(name, canonicalJson(value ?? null));
    }
    return out;
  };
  const was = setsOf(before);
  const now = setsOf(after);
  for (const name of new Set([...was.keys(), ...now.keys()])) {
    if ((was.get(name) ?? 'null') !== (now.get(name) ?? 'null')) return true;
  }
  return false;
}

/** Triggers keyed by slug (a list of `{slug}` or a slug-keyed map), each as canonical JSON. */
function triggersByKey(value: unknown): Map<string, { json: string; item: unknown }> {
  const out = new Map<string, { json: string; item: unknown }>();
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const slug = item && typeof item === 'object' ? (item as Record<string, unknown>).slug : undefined;
      out.set(typeof slug === 'string' ? slug : `#${index}`, { json: canonicalJson(item), item });
    });
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) out.set(key, { json: canonicalJson(item), item });
  }
  return out;
}

const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Does the edit of one trigger entry change only `DELIVERY_SAFE_TRIGGER_FIELDS`
 * without turning the trigger on? Both sides are read as the trigger parser
 * reads them (`normalizeTriggerEntry`), so an `on:` entry and its flat form
 * compare equal. An entry that is not a table is no safe edit.
 */
function deliverySafeEdit(before: unknown, after: unknown): boolean {
  const was = normalizeTriggerEntry(before);
  const now = normalizeTriggerEntry(after);
  if (!isRow(was) || !isRow(now)) return false;
  if (!triggerEntryEnabled(was.enabled) && triggerEntryEnabled(now.enabled)) return false;
  return canonicalJson(withoutDeliverySafeFields(was)) === canonicalJson(withoutDeliverySafeFields(now));
}

/** A copy of a normalized trigger entry without its delivery-safe fields. */
function withoutDeliverySafeFields(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const { manifestField } of DELIVERY_SAFE_TRIGGER_FIELDS) delete out[manifestField];
  return out;
}

/**
 * A kortix.yaml trigger entry's source, read as the trigger parser reads it
 * (`on:` forms normalized, `type` and `events` trimmed). Null when the entry
 * names no type, or a log entry no event type.
 */
function triggerSource(item: unknown): TriggerSource | null {
  const row = normalizeTriggerEntry(item);
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const { type, events } = row as Record<string, unknown>;
  if (typeof type !== 'string' || !type.trim()) return null;
  if (type.trim() !== 'log') return { type: type.trim() };
  const raw = Array.isArray(events) ? events : typeof events === 'string' ? [events] : [];
  const types = raw.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean);
  return types.length ? { type: 'log', log: { types } } : null;
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** The refusal body of a merge the secret check stops. Never carries a value. */
export interface SecretMergeRefusalBody {
  error: string;
  code: 'CR_SECRET_DETECTED' | 'CR_SECRET_SCAN_INCOMPLETE' | 'CR_SECRET_OVERRIDE_REFUSED';
  findings: SecretFinding[];
  findings_total: number;
  /** Why the scan could not read the whole change, when it could not. */
  unscanned?: string;
  remediation: string;
}

/**
 * May a change whose commits add what looks like a secret merge?
 *
 * - Nothing found and everything read: yes.
 * - Found: 409 `CR_SECRET_DETECTED`. A person who checked the finding (a test
 *   fixture, a public key the rule cannot tell apart) overrides with
 *   `allow_secrets`.
 * - Nothing found, but the scan could not read it all (`scan.unscanned`: a
 *   long-lived trunk merged into main is over the bounds): a person merges it
 *   as is, and the route records the skipped check. Any other principal gets
 *   409 `CR_SECRET_SCAN_INCOMPLETE`: unread is not clean for automation.
 *
 * An override from anything but a person — an agent session, the principal
 * the check exists for, or a service account, workspace key or OAuth token —
 * answers 403 `CR_SECRET_OVERRIDE_REFUSED`.
 */
export function secretMergeRefusal(input: {
  crNumber: number;
  baseRef: string;
  scan: SecretScan;
  /** The person's full identity (iam/person-credential.ts), not a session or automation. */
  actorIsPerson: boolean;
  allowSecrets: boolean;
  /**
   * `revert`: the change is the revert of a merged request
   * (change-request-revert.ts), which can bring back a key its merge removed.
   * The same rules; only the words differ. Default `merge`.
   */
  operation?: 'merge' | 'revert';
}): { status: 403 | 409; body: SecretMergeRefusalBody } | null {
  const found = input.scan.total > 0;
  if (!found && !input.scan.unscanned) return null;
  if (input.actorIsPerson && (input.allowSecrets || !found)) return null;
  const revert = input.operation === 'revert';
  const override = `\`kortix cr merge ${input.crNumber} --allow-secrets\``;
  const subject = revert ? `Reverting change request #${input.crNumber}` : `Change request #${input.crNumber}`;
  const nothing = revert ? 'Nothing was reverted.' : 'Nothing was merged.';
  const what = found
    ? `adds what looks like a secret: ${describeSecretFindings(input.scan)}`
    : `is too large to check for secrets (${input.scan.unscanned})`;
  const stored = 'Store the value as a Kortix secret (`kortix secrets request <NAME>`) and read it from the environment. ';
  const remediation = revert
    ? found
      ? `${stored}Then undo the change with a new change request that leaves the value out. ` +
        'A person who checked the finding may revert anyway: send `allow_secrets: true` with the revert.'
      : 'Ask a person to revert it: their revert records the skipped check.'
    : found
      ? stored +
        `Then remove it from every commit of the branch: \`git reset --soft $(git merge-base origin/${input.baseRef} HEAD)\`, ` +
        'commit again, `git push --force-with-lease origin HEAD`. ' +
        `A person who checked the finding may merge anyway: ${override}.`
      : 'Split it into smaller change requests, or ask a person to merge it: their merge records the skipped check.';
  const common = {
    findings: input.scan.findings,
    findings_total: input.scan.total,
    ...(input.scan.unscanned ? { unscanned: input.scan.unscanned } : {}),
    remediation,
  };
  if (input.allowSecrets) {
    const onlyPerson = revert
      ? found
        ? 'Only a person reverts past the secret check: ask one to review it and revert with `allow_secrets: true`.'
        : 'Only a person reverts a change the secret check could not read: ask one to revert it.'
      : found
        ? `Only a person merges past the secret check: ask one to review it and run ${override}.`
        : 'Only a person merges a change the secret check could not read: ask one to merge it.';
    return {
      status: 403,
      body: {
        error: `${subject} ${what}. ${onlyPerson} ${nothing}`,
        code: 'CR_SECRET_OVERRIDE_REFUSED',
        ...common,
      },
    };
  }
  return {
    status: 409,
    body: {
      error: `${subject} ${what}. ${nothing}`,
      code: found ? 'CR_SECRET_DETECTED' : 'CR_SECRET_SCAN_INCOMPLETE',
      ...common,
    },
  };
}
