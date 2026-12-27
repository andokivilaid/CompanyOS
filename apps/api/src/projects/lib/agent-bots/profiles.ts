/**
 * `agent_profiles` (v1, flag `kortix_v2_ux`): what the platform keeps about one
 * agent and the agent may never write itself (kortix.yaml is
 * agent-writable): the Personal Bot's owner, its own Drive folder switch and
 * its capability list. A missing row means the defaults: no owner, Drive
 * folder on, no per-agent capability list (`capabilities` null), no tabs.
 * `tabs` (the Agent page's tabs) is the one field the agent's own session may
 * also write (`setAgentProfileTabs`).
 */
import { AgentReviewPolicySchema, type BotTab, BotTabSchema, type BotUpdateInput, BOT_CAPABILITIES, type BotCapability } from '@kortix/api-contract';
import { agentProfiles, roleAssignments } from '@kortix/db/schema';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { AGENT_CAPABILITY_FLAGS } from '../../../connectors/kortix-agent/agent-capabilities';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { objectGrantScoped } from '../../../iam/workspace-scope';
import { db } from '../../../shared/db';

export interface AgentProfile {
  reviewPolicy?: BotUpdateInput['review_policy'];
  ownerUserId: string | null;
  driveEnabled: boolean;
  /** Null: no per-agent list (every capability whose workspace flag is on). */
  capabilities: string[] | null;
  /** The Agent page's tabs after Chat, in order. A stored tab `BotTabSchema` refuses is dropped. */
  tabs: BotTab[];
  /** Null when no row exists. */
  createdAt: Date | null;
  updatedAt: Date | null;
}

export const DEFAULT_AGENT_PROFILE: AgentProfile = { ownerUserId: null, driveEnabled: true, capabilities: null, tabs: [], createdAt: null, updatedAt: null };

/** The stored tabs `BotTabSchema` still accepts, in order (a kind or a page from another version is dropped). */
export function storedBotTabs(value: unknown): BotTab[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((tab) => {
    const parsed = BotTabSchema.safeParse(tab);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The profiles of `agentNames` in one query; a missing row is {@link DEFAULT_AGENT_PROFILE}. */
export async function loadAgentProfiles(projectId: string, agentNames: readonly string[]): Promise<Map<string, AgentProfile>> {
  const profiles = new Map<string, AgentProfile>();
  if (agentNames.length === 0) return profiles;
  const rows = await db
    .select({
      agentName: agentProfiles.agentName,
      reviewPolicy: agentProfiles.reviewPolicy,
      ownerUserId: agentProfiles.ownerUserId,
      driveEnabled: agentProfiles.driveEnabled,
      capabilities: agentProfiles.capabilities,
      tabs: agentProfiles.tabs,
      createdAt: agentProfiles.createdAt,
      updatedAt: agentProfiles.updatedAt,
    })
    .from(agentProfiles)
    .where(and(eq(agentProfiles.projectId, projectId), inArray(agentProfiles.agentName, [...agentNames])));
  for (const row of rows) {
    profiles.set(row.agentName, {
      reviewPolicy: AgentReviewPolicySchema.safeParse(row.reviewPolicy).data,
      ownerUserId: row.ownerUserId,
      driveEnabled: row.driveEnabled,
      capabilities: Array.isArray(row.capabilities) ? row.capabilities.filter((value): value is string => typeof value === 'string') : null,
      tabs: storedBotTabs(row.tabs),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return profiles;
}

export function profileOf(profiles: ReadonlyMap<string, AgentProfile>, agentName: string): AgentProfile {
  return profiles.get(agentName) ?? DEFAULT_AGENT_PROFILE;
}

/**
 * Write the profile switches given (`driveEnabled`, `capabilities`), keeping
 * the others. Creates the row with the defaults for any switch not given.
 * The owner is written only at create (`reserveBotProfile`, `finishBotProfile`).
 */
export async function upsertAgentProfileSwitches(
  projectId: string,
  agentName: string,
  input: { reviewPolicy?: AgentProfile['reviewPolicy']; driveEnabled?: boolean; capabilities?: string[] },
): Promise<void> {
  if (input.driveEnabled === undefined && input.capabilities === undefined && input.reviewPolicy === undefined) return;
  const set: Partial<typeof agentProfiles.$inferInsert> = { updatedAt: new Date() };
  if (input.reviewPolicy !== undefined) set.reviewPolicy = input.reviewPolicy;
  if (input.driveEnabled !== undefined) set.driveEnabled = input.driveEnabled;
  if (input.capabilities !== undefined) set.capabilities = [...input.capabilities];
  await db
    .insert(agentProfiles)
    .values({
      projectId,
      agentName,
      driveEnabled: input.driveEnabled ?? true,
      reviewPolicy: input.reviewPolicy,
      // No row before this write: no per-agent list unless this write sets one.
      capabilities: input.capabilities === undefined ? null : [...input.capabilities],
    })
    .onConflictDoUpdate({ target: [agentProfiles.projectId, agentProfiles.agentName], set });
}

/**
 * Reserve the profile of a Bot being created, before its agent block is
 * written: its creator as owner (Personal and Team alike: the creator is the
 * explicit mark of a pending create), Drive folder on, an empty capability
 * list. The empty list marks the pending create; `finishBotProfile` writes
 * the real list: the capabilities the workspace had on at create time. The
 * agent never exists without an owner, and a flag turned on later adds nothing. A row in that same create-time shape is taken over only when it
 * names this creator (an earlier try of the same create); any other row is
 * kept. True when this request holds the reservation; false when another
 * create or another agent holds the row.
 */
export async function reserveBotProfile(projectId: string, agentName: string, creatorUserId: string): Promise<boolean> {
  const rows = await db
    .insert(agentProfiles)
    .values({ projectId, agentName, ownerUserId: creatorUserId, driveEnabled: true, capabilities: [] })
    .onConflictDoUpdate({
      target: [agentProfiles.projectId, agentProfiles.agentName],
      set: { updatedAt: new Date() },
      setWhere: and(sql`${agentProfiles.capabilities} = '[]'::jsonb`, eq(agentProfiles.driveEnabled, true), eq(agentProfiles.ownerUserId, creatorUserId)),
    })
    .returning({ agentName: agentProfiles.agentName });
  return rows.length > 0;
}

/**
 * True while agent `agentName` holds a live workspace grant (a Team Bot,
 * `grantBotToWorkspace`). A Team create clears its creator as owner only
 * under this test: an update that made the Bot Personal meanwhile removed the
 * grant and keeps the creator as owner.
 */
function workspaceGrantLive(projectId: string, agentName: string) {
  return sql`exists (select 1 from ${roleAssignments}
     where ${objectGrantScoped()}
       and ${roleAssignments.scopeId} = ${projectId}
       and ${roleAssignments.objectType} = 'agent'
       and ${roleAssignments.objectId} = ${agentName}
       and ${roleAssignments.principalType} = 'project'
       and ${roleAssignments.principalId} = ${projectId}
       and (${roleAssignments.expiresAt} is null or ${roleAssignments.expiresAt} > now()))`;
}

/**
 * Finish the profile of a created Bot: its owner (Personal; null for Team),
 * Drive folder on, and `capabilities` as its list. D11: a new Bot starts with
 * the capabilities the workspace has on at create time, as an explicit list.
 * A flag turned on later adds nothing to it. Only the reservation of
 * `creatorUserId` is finished. A Team finish needs the workspace grant still
 * live. True when it was finished; false when the row is no longer that
 * reservation or the Bot is no longer Team.
 */
export async function finishBotProfile(
  projectId: string,
  agentName: string,
  ownerUserId: string | null,
  creatorUserId: string,
  capabilities: readonly BotCapability[],
): Promise<boolean> {
  const rows = await db
    .update(agentProfiles)
    .set({ ownerUserId, driveEnabled: true, capabilities: [...capabilities], updatedAt: new Date() })
    .where(
      and(
        eq(agentProfiles.projectId, projectId),
        eq(agentProfiles.agentName, agentName),
        eq(agentProfiles.ownerUserId, creatorUserId),
        sql`${agentProfiles.capabilities} = '[]'::jsonb`,
        ownerUserId === null ? workspaceGrantLive(projectId, agentName) : undefined,
      ),
    )
    .returning({ agentName: agentProfiles.agentName });
  return rows.length > 0;
}

/**
 * Drop `creatorUserId` as owner of a created Team Bot whose reservation could
 * not be finished (its profile was edited meanwhile). Other fields are kept.
 * An owner other than the creator is kept. A Bot made Personal meanwhile (no
 * live workspace grant) keeps the creator as owner.
 */
export async function releaseBotProfileOwner(projectId: string, agentName: string, creatorUserId: string): Promise<void> {
  await db
    .update(agentProfiles)
    .set({ ownerUserId: null, updatedAt: new Date() })
    .where(
      and(
        eq(agentProfiles.projectId, projectId),
        eq(agentProfiles.agentName, agentName),
        eq(agentProfiles.ownerUserId, creatorUserId),
        workspaceGrantLive(projectId, agentName),
      ),
    );
}

/**
 * The capability list to store when a person sends `input` (the full list the
 * Capabilities switches show: capabilities whose workspace flag is on). A
 * capability of the stored list whose workspace flag is off now is not shown,
 * so it is kept: `input ∪ (stored ∩ flag off)`, in `BOT_CAPABILITIES` order.
 * A null stored list (no per-agent list) allows every capability, so it keeps
 * every capability whose flag is off: the first save never takes away one the
 * person could not see. Pure.
 */
export function capabilityListToStore(metadata: unknown, input: readonly string[], stored: readonly string[] | null): BotCapability[] {
  const hidden = (stored ?? BOT_CAPABILITIES).filter((capability) => {
    const flag = AGENT_CAPABILITY_FLAGS[capability as BotCapability];
    return flag !== undefined && !resolveFeatureFlag(metadata, flag);
  });
  return BOT_CAPABILITIES.filter((capability) => input.includes(capability) || hidden.includes(capability));
}

/**
 * Name `ownerUserId` the owner of agent `agentName` when the profile has no
 * owner (a Team Bot made Personal). Creates the row with the defaults when
 * none exists. An owner already set is kept.
 */
export async function setAgentProfileOwnerIfNone(projectId: string, agentName: string, ownerUserId: string): Promise<void> {
  await db
    .insert(agentProfiles)
    .values({ projectId, agentName, ownerUserId, driveEnabled: true, capabilities: null })
    .onConflictDoUpdate({
      target: [agentProfiles.projectId, agentProfiles.agentName],
      set: { ownerUserId, updatedAt: new Date() },
      setWhere: isNull(agentProfiles.ownerUserId),
    });
}

/**
 * Replace the Agent page's tabs (the whole ordered list; an empty list stores
 * null). Creates the row with the defaults when none exists: no owner, Drive
 * folder on, no per-agent capability list. The other fields are kept.
 * Returns the stored list.
 */
export async function setAgentProfileTabs(projectId: string, agentName: string, tabs: readonly BotTab[]): Promise<BotTab[]> {
  const stored = tabs.map((tab) => ({ id: tab.id, title: tab.title, kind: tab.kind, ref: tab.ref }));
  const value = stored.length > 0 ? stored : null;
  await db
    .insert(agentProfiles)
    .values({ projectId, agentName, driveEnabled: true, capabilities: null, tabs: value })
    .onConflictDoUpdate({ target: [agentProfiles.projectId, agentProfiles.agentName], set: { tabs: value, updatedAt: new Date() } });
  return stored;
}
