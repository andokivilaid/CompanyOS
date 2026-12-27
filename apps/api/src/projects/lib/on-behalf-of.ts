/**
 * `on_behalf_of` — the human an agent session acts for.
 *
 * Stored on the session token (`kortix.account_tokens.on_behalf_of_user_id`).
 * It decides ONLY that human's personal resources (member-owned connector
 * connections, personal secrets, personal provider keys, own computer), and
 * only in that human's private session. It never widens the agent's shared
 * authority, which is the agent's own (iam/agent-principal.ts).
 *
 *   - Mint: the launching human for a human-initiated session; NULL for every
 *     unattended run (trigger, cron, webhook, email/Telegram, a Slack/Teams
 *     message without a linked user, a backend service account). A child
 *     session inherits its parent session's value, never the token user. A
 *     PRIVATE session acts for its creator only: any other value mints NULL.
 *   - Turn: every turn a member starts binds the session token to that member
 *     (`bindSessionTurnIdentity`): `user_id` and `on_behalf_of` both become the
 *     prompter, so a person never acts through another person's authority or
 *     accounts (closes V6). In a private session that is not the prompter's,
 *     `on_behalf_of` is cleared instead: no one's personal accounts. A turn from
 *     a non-person (trigger, channel sender, service account) clears
 *     `on_behalf_of`, and `user_id` becomes the agent's own service account:
 *     nobody drives the session, so the agent acts as itself, never as the
 *     last person who prompted (My Kortix and an ungoverned agent included;
 *     `ensureSessionTokenAgents` gives a My Kortix token its service account
 *     first). A person's turn on a My Kortix token drops that service account
 *     again: My Kortix acts for its person while that person drives it.
 *
 * Readers: `getRequestOnBehalfOf(c)` (fresh, per request, from the auth
 * middleware) or the token row itself. No memo carries it: it changes per turn.
 */
import { type SQL, and, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { accountTokens, projectSessions, readStoredAgentGrant } from '@kortix/db';
import { MY_KORTIX_AGENT_NAME, isMyKortixAgentName } from '@kortix/shared';
import { config } from '../../config';
import { logger } from '../../lib/logger';
import { db } from '../../shared/db';
import { membershipExistsSql, membershipRow } from '../../iam/membership-read';
import { errorMessage } from '../../shared/error-message';
import { REACHED_BY_OTHERS } from '../../drives/session-reach';
import { loadTokenBinding } from '../../iam/actor';
import { ensureAgentServiceAccount } from '../../repositories/service-accounts';

// The request reader `getRequestOnBehalfOf` lives in `middleware/on-behalf-of.ts`.
// Re-exported here so every importer and mock keeps working.
export { getRequestOnBehalfOf } from '../../middleware/on-behalf-of';

/** Session metadata key stamped when a prompt cleared `on_behalf_of`. A
 *  re-mint of the session credential reads it and never restores the value. */
export const ON_BEHALF_OF_CLEARED_KEY = 'on_behalf_of_cleared_at';

const UNATTENDED_ORIGINS: ReadonlySet<string> = new Set(['trigger', 'schedule', 'system']);

export interface OnBehalfOfInput {
  /** The session's authorization user (the launcher, or the owner stand-in). */
  userId: string;
  /** `project_sessions.origin`. */
  origin: string | null;
  /** `project_sessions.metadata`. */
  metadata: Record<string, unknown> | null;
  /** Is `userId` a member of the session's account (i.e. a human)? */
  isAccountMember: boolean;
  /** For a child session: the parent's live token value. `undefined` = the
   *  parent token was not found (fail closed). Ignored for a root session. */
  parentOnBehalfOf?: string | null;
  /** `project_sessions.visibility` and `created_by`. A PRIVATE session acts
   *  on behalf of its creator only: see `privateSessionOnBehalfOf`. */
  visibility?: string | null;
  createdBy?: string | null;
  slackRequiresUserIdentity: boolean;
  teamsRequiresUserIdentity: boolean;
}

/** Pure mint rule. Returns the human id, or null for an unattended run. */
export function decideSessionOnBehalfOf(input: OnBehalfOfInput): string | null {
  return privateSessionOnBehalfOf(input, mintCandidate(input));
}

/**
 * The turn rule (`bindSessionTurnIdentity`), applied at mint too: a PRIVATE
 * session never acts for a person who did not create it. Without it a child
 * inherited its parent's value even when the parent had been handed to a
 * colleague: the wake of the owner's private child minted a token on behalf
 * of the colleague, whose personal accounts then ran in a transcript the
 * owner reads.
 */
function privateSessionOnBehalfOf(input: OnBehalfOfInput, candidate: string | null): string | null {
  if (candidate === null || input.visibility !== 'private') return candidate;
  return input.createdBy === candidate ? candidate : null;
}

function mintCandidate(input: OnBehalfOfInput): string | null {
  const meta = input.metadata ?? {};
  if (typeof meta[ON_BEHALF_OF_CLEARED_KEY] === 'string') return null;
  if (input.origin && UNATTENDED_ORIGINS.has(input.origin)) return null;
  if (meta.trigger_kind != null || meta.trigger_slug != null || meta.trigger_source != null) return null;
  const source = typeof meta.source === 'string' ? meta.source : '';
  // Email, Telegram and Discord sessions run as the account-owner stand-in: the
  // sender is not a Kortix identity.
  if (source === 'email' || source === 'telegram' || source === 'discord' || source === 'phone') return null;
  if (source === 'slack' && !input.slackRequiresUserIdentity) return null;
  if (source === 'teams' && !input.teamsRequiresUserIdentity) return null;
  if (typeof meta.spawned_by_session === 'string' && meta.spawned_by_session) {
    return input.parentOnBehalfOf ?? null;
  }
  return input.isAccountMember ? input.userId : null;
}

/**
 * Pure rule for a prompt that did NOT come through the HTTP prompt route: a
 * trigger fire or a channel message. Returns the prompter to compare against
 * `on_behalf_of` — a human id, or `null` for a non-human prompter, which clears
 * any value — or `undefined` when this source never changes it (the HTTP
 * sources, which mark their human prompts `bindTurnIdentity`, and platform
 * notifications such as `system:connector-connected`, which the session's own
 * human caused).
 *
 * The channel identities mirror the mint rule above: email and Telegram
 * senders are never Kortix identities, and a Slack/Teams message carries its
 * sender's Kortix user only when the deployment requires a linked identity.
 */
export function channelPrompterForOnBehalfOf(input: {
  source: string;
  userId: string | null;
  slackRequiresUserIdentity: boolean;
  teamsRequiresUserIdentity: boolean;
}): string | null | undefined {
  if (typeof input.source !== 'string') return undefined;
  // A reminder the session's own agent set is that session's background work:
  // its fire leaves the identity as is. A reminder a person set is marked
  // `bindTurnIdentity` at fire time instead (trigger-fire.ts) and never gets here.
  if (input.source === 'trigger:reminder') return undefined;
  if (input.source.startsWith('trigger:')) return null;
  if (input.source === 'email' || input.source === 'telegram' || input.source === 'discord' || input.source === 'phone') return null;
  if (input.source === 'slack') return input.slackRequiresUserIdentity ? input.userId : null;
  if (input.source === 'teams') return input.teamsRequiresUserIdentity ? input.userId : null;
  return undefined;
}

/**
 * Mint-time resolution for session `sessionId`. Reads the session row, the
 * launcher's account membership, and — for a child — the parent's live
 * token. Any read failure resolves to NULL: a missing value costs personal
 * resources only, never shared authority.
 */
export async function resolveSessionOnBehalfOf(input: {
  accountId: string;
  sessionId: string;
  userId: string;
}): Promise<string | null> {
  try {
    const [session] = await db
      .select({
        origin: projectSessions.origin,
        metadata: projectSessions.metadata,
        visibility: projectSessions.visibility,
        createdBy: projectSessions.createdBy,
      })
      .from(projectSessions)
      .where(and(eq(projectSessions.sessionId, input.sessionId), eq(projectSessions.accountId, input.accountId)))
      .limit(1);
    if (!session) return null;
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;
    const parentId = typeof metadata.spawned_by_session === 'string' ? metadata.spawned_by_session : null;
    const [membership, parent] = await Promise.all([
      membershipRow(input.accountId, input.userId),
      parentId
        ? db
            .select({ onBehalfOfUserId: accountTokens.onBehalfOfUserId })
            .from(accountTokens)
            .where(
              and(
                eq(accountTokens.sessionId, parentId),
                eq(accountTokens.accountId, input.accountId),
                eq(accountTokens.status, 'active'),
                isNull(accountTokens.revokedAt),
              ),
            )
            .limit(1)
        : Promise.resolve([]),
    ]);
    return decideSessionOnBehalfOf({
      userId: input.userId,
      origin: session.origin,
      metadata,
      visibility: session.visibility,
      createdBy: session.createdBy,
      isAccountMember: membership.length > 0,
      parentOnBehalfOf: parentId ? (parent[0] ? (parent[0].onBehalfOfUserId ?? null) : undefined) : undefined,
      slackRequiresUserIdentity: config.SLACK_REQUIRE_USER_IDENTITY !== false,
      teamsRequiresUserIdentity: config.TEAMS_REQUIRE_USER_IDENTITY !== false,
    });
  } catch (err) {
    console.warn('[on-behalf-of] mint resolution failed; minting without a human', {
      sessionId: input.sessionId,
      error: errorMessage(err),
    });
    return null;
  }
}

/**
 * Someone other than the session's `on_behalf_of` human prompted session
 * `sessionId`. When the session's token acts on behalf of a DIFFERENT human —
 * or of any human, when `prompterUserId` is null (a trigger or an unlinked
 * channel sender) — clear it on every live token of the session and stamp the
 * session so a re-mint never restores it. Returns true when it cleared a
 * value. Idempotent.
 */
export async function clearSessionOnBehalfOfForPrompt(input: {
  accountId: string;
  sessionId: string;
  prompterUserId: string | null;
}): Promise<boolean> {
  // Nobody asked: every agent's token names the agent itself from now on,
  // never the person who prompted before (platform/services/session-sandbox.ts
  // sessionTokenUserId). A My Kortix token gets its service account first.
  await ensureSessionTokenAgents(input);
  const cleared = await db
    .update(accountTokens)
    .set({
      onBehalfOfUserId: null,
      userId: sql`coalesce(${accountTokens.serviceAccountId}, ${accountTokens.userId})`,
    })
    .where(
      and(
        eq(accountTokens.sessionId, input.sessionId),
        eq(accountTokens.accountId, input.accountId),
        eq(accountTokens.status, 'active'),
        isNull(accountTokens.revokedAt),
        input.prompterUserId === null
          ? or(
              isNotNull(accountTokens.onBehalfOfUserId),
              sql`${accountTokens.userId} is distinct from coalesce(${accountTokens.serviceAccountId}, ${accountTokens.userId})`,
            )
          : and(isNotNull(accountTokens.onBehalfOfUserId), ne(accountTokens.onBehalfOfUserId, input.prompterUserId)),
      ),
    )
    .returning({ tokenId: accountTokens.tokenId });
  for (const row of cleared) loadTokenBinding.invalidate(row.tokenId);
  if (cleared.length === 0) return false;
  await db
    .update(projectSessions)
    .set({
      metadata: sql`coalesce(${projectSessions.metadata}, '{}'::jsonb) || jsonb_build_object(${ON_BEHALF_OF_CLEARED_KEY}::text, now()::text)`,
    })
    .where(eq(projectSessions.sessionId, input.sessionId));
  return true;
}

/** SQL over a token aliased `t`: its grant is My Kortix's. */
const MY_KORTIX_TOKEN_SQL = sql.raw(`(t.agent_grant->>'agent') in ('${MY_KORTIX_AGENT_NAME}', 'meta')`);

/**
 * SQL over a token aliased `t`: this turn rewrites it. A member's turn names
 * the member (and drops a My Kortix token's service account); a turn of no
 * person names the agent itself; either may change `on_behalf_of`.
 */
function tokenTurnChangesSql(member: SQL, prompter: SQL): SQL {
  return sql`((${member} and (t.user_id is distinct from ${prompter}
                 or (t.service_account_id is not null and ${MY_KORTIX_TOKEN_SQL})))
              or (not ${member} and t.user_id is distinct from coalesce(t.service_account_id, t.user_id))
              or t.on_behalf_of_user_id is distinct from (select on_behalf_of from target))`;
}

/**
 * Every live token of session `sessionId` that names no service account gets
 * its agent's, before a turn that no person drives names the agent: My Kortix
 * (minted with none while its person drove it), or a token whose service
 * account could not be ensured at mint. The agent is the token's grant, else
 * the session's. Throws when one cannot be ensured: the turn is refused and
 * its delivery retried, never run as the last person.
 */
export async function ensureSessionTokenAgents(input: { accountId: string; sessionId: string }): Promise<void> {
  const rows = await db
    .select({
      tokenId: accountTokens.tokenId,
      agentGrant: accountTokens.agentGrant,
      projectId: projectSessions.projectId,
      sessionAgent: projectSessions.agentName,
    })
    .from(accountTokens)
    .innerJoin(projectSessions, eq(projectSessions.sessionId, accountTokens.sessionId))
    .where(
      and(
        eq(accountTokens.sessionId, input.sessionId),
        eq(accountTokens.accountId, input.accountId),
        eq(projectSessions.accountId, input.accountId),
        eq(accountTokens.status, 'active'),
        isNull(accountTokens.revokedAt),
        isNull(accountTokens.serviceAccountId),
      ),
    );
  for (const row of rows) {
    const named = readStoredAgentGrant(row.agentGrant)?.agent ?? row.sessionAgent;
    const myKortix = isMyKortixAgentName(named);
    const serviceAccountId = await ensureAgentServiceAccount({
      accountId: input.accountId,
      projectId: row.projectId,
      agentName: myKortix ? MY_KORTIX_AGENT_NAME : named,
      ...(myKortix ? { displayName: 'My Kortix' } : {}),
    });
    await db
      .update(accountTokens)
      .set({ serviceAccountId })
      .where(and(eq(accountTokens.tokenId, row.tokenId), isNull(accountTokens.serviceAccountId)));
    loadTokenBinding.invalidate(row.tokenId);
  }
}

/**
 * `prompterUserId` started a turn in session `sessionId`. From this turn on,
 * the session token acts as them:
 *
 *   - a member of the account: `user_id` (authorization, LLM usage and member
 *     budgets, audit) becomes the prompter. `on_behalf_of` (personal resources)
 *     becomes the prompter too, and the cleared stamp is removed so a re-mint
 *     follows them — except in a PRIVATE session the prompter did not create.
 *     There `on_behalf_of` is cleared and stamped: an admin (through
 *     oversight) or a Slack thread participant may prompt someone's private
 *     session, but neither their own mailbox, Drive, secrets, keys and screen
 *     history (which would land in a transcript the creator owns) nor the
 *     creator's (which they would then drive) belong in that turn;
 *   - anyone else (a service account, an API-key caller): `on_behalf_of` is
 *     cleared and stamped, and `user_id` becomes the agent's own service
 *     account — the same result as `clearSessionOnBehalfOfForPrompt`.
 *
 * A prompter who is not the session's `created_by` (another member, an admin
 * through oversight, a Slack thread participant, a service account or an
 * API-key caller) sets the session's reach mark (drives/session-reach.ts): the
 * session never mounts its creator's personal folders again. Before each of
 * their turns, not only the one that sets the mark, the box loses those
 * folders. When a folder stays (a synced box, a refused detach, the mount
 * lease held past the prompt's deadline), the box's mount pass is queued and
 * this throws: the turn is refused (the proxy answers 502) and its delivery is
 * retried. The creator's own turn marks nothing and drops nothing.
 *
 * One statement: the token UPDATE, then one UPDATE of the session row that
 * writes the stamp and the mark, so they land together and the prompt waits
 * for one round trip, not two. It writes nothing when the token already acts as the
 * prompter, which is every turn but the first after a change of hands.
 * A token whose user changed, or a turn of another person, also brings the
 * box's `/Project` to the token user's level before this returns or throws
 * (`followTokenUser`): a refused turn's token change is committed, and its
 * retry finds no change. Returns true when it changed a token.
 */
export async function bindSessionTurnIdentity(input: {
  accountId: string;
  sessionId: string;
  prompterUserId: string;
}): Promise<boolean> {
  const prompter = sql`${input.prompterUserId}::uuid`;
  const member = membershipExistsSql(prompter, input.accountId);
  // A turn of no person names the agent itself: a My Kortix token gets its
  // service account first. A member's turn needs none.
  const isMember = (await db.execute<{ member: boolean }>(sql`select ${member} as member`))[0]?.member === true;
  if (!isMember) await ensureSessionTokenAgents(input);
  // The turn's `on_behalf_of`: the prompter, unless they are not a member, or
  // the session is private and not theirs. A session row that is missing
  // answers no row, which reads as null: fail closed.
  const onBehalfOf = sql`(
    select case
      when not ${member} then null
      when s.visibility <> 'private' or s.created_by = ${prompter} then ${prompter}
      else null end
      from kortix.project_sessions s
     where s.session_id = ${input.sessionId}
  )`;
  // `locked` locks the tokens this turn rewrites and reads them as they are
  // when the lock is held: a bind of another turn that committed after this
  // statement began is in that read, so `user_changed` compares the user this
  // update replaces, not an older one. A turn that rewrites nothing locks
  // nothing.
  const rows = await db.execute<{ token_id: string | null; user_changed: boolean; foreign_turn: boolean; project_id: string | null }>(sql`
    with target as (select ${onBehalfOf} as on_behalf_of),
    locked as (
      select t.token_id, t.user_id from kortix.account_tokens t
       where t.session_id = ${input.sessionId}
         and t.account_id = ${input.accountId}
         and t.status = 'active'
         and t.revoked_at is null
         and ${tokenTurnChangesSql(member, prompter)}
       order by t.token_id
         for update of t
    ),
    changed as (
      update kortix.account_tokens t
         set user_id = case
               when ${member} then ${prompter}
               -- Not a person: the token names the agent itself.
               else coalesce(t.service_account_id, t.user_id) end,
             -- My Kortix acts for the person driving it, with no service account of its own.
             service_account_id = case when ${member} and ${MY_KORTIX_TOKEN_SQL} then null else t.service_account_id end,
             on_behalf_of_user_id = (select on_behalf_of from target)
        from locked l
       where t.token_id = l.token_id
         and t.status = 'active'
         and t.revoked_at is null
         and ${tokenTurnChangesSql(member, prompter)}
      returning t.token_id, t.user_id, l.user_id as old_user_id
    ),
    -- Before any update of this statement: whether this turn sets the mark.
    marks as (
      select ${turnMarksSql('s', prompter)} as marks
        from kortix.project_sessions s
       where s.session_id = ${input.sessionId}
    ),
    -- One UPDATE of the session row: the on_behalf_of stamp and the reach
    -- mark. Two data-modifying CTEs on one row would apply only one of them.
    session as (
      update kortix.project_sessions s
         set metadata = case
               when not exists (select 1 from changed) then s.metadata
               when (select on_behalf_of from target) is not null
               then coalesce(s.metadata, '{}'::jsonb) - ${ON_BEHALF_OF_CLEARED_KEY}::text
               else coalesce(s.metadata, '{}'::jsonb) || jsonb_build_object(${ON_BEHALF_OF_CLEARED_KEY}::text, now()::text) end,
             reached_by_others_at = case when (select marks from marks) then coalesce(s.reached_by_others_at, now()) else s.reached_by_others_at end
       where s.session_id = ${input.sessionId}
         and (exists (select 1 from changed) or (select marks from marks))
      returning s.session_id
    )
    select c.token_id, c.user_id is distinct from c.old_user_id as user_changed, false as foreign_turn,
           (select project_id from kortix.project_sessions where session_id = ${input.sessionId}) as project_id
      from changed c
    union all
    -- A turn of anyone but the creator: the session carries the mark (set now
    -- or before), and its box must hold none of the creator's folders. A turn
    -- of the creator on a marked session too: a box the mark found running
    -- (the backfill, a share) may still hold a folder.
    select null, false, true, s.project_id from kortix.project_sessions s
     where s.session_id = ${input.sessionId}
       and (s.created_by is distinct from ${prompter} or s.reached_by_others_at is not null)
  `);
  const tokens = rows.filter((row) => row.token_id !== null);
  for (const row of tokens) loadTokenBinding.invalidate(row.token_id!);
  // Every turn of another person, and every turn on a marked session, drops
  // the creator's personal folders first, not only the turn that sets the
  // mark: an earlier turn's drop may have failed, or come before this rule.
  const foreign = rows.find((row) => row.foreign_turn);
  // Only the token's user is an input of the box's level: a change of
  // `on_behalf_of` alone re-plans nothing. A turn of another person checks
  // the level too: a refused turn's token change is committed, so its retry
  // finds no change, and the box may still hold `/Project` at the creator's
  // level (`followRepositoryAccess` costs one read when the box is in line).
  const follow = tokens.find((row) => row.user_changed) ?? foreign;
  try {
    if (foreign) await dropCreatorFolders(input.sessionId);
  } finally {
    // Also when the drop refuses the turn. `followTokenUser` never throws,
    // so the refusal is what propagates.
    if (follow?.project_id) await followTokenUser(input.sessionId, follow.project_id);
  }
  return tokens.length > 0;
}

/**
 * The reach mark of a turn (drives/session-reach.ts): one statement that
 * answers whether the turn must run without the creator's personal folders
 * (a row): it reaches session `sessionId` for someone other than its creator,
 * or the session already carries the mark. It marks the session when it has
 * no mark yet (`marked`). `author`: the person the turn runs for, or null for a sender
 * that is no person (a trigger fire, an email, Telegram, Discord or phone
 * sender, an unlinked Slack or Teams sender). `viaSessionIds`: the sessions
 * whose agents wrote the turn's text (a peer message, a subagent's report, a
 * notice batch); one that another person reached, or reaches now, reaches the
 * session it writes to, whoever the author is.
 */
function markReachedByTurnSql(sessionId: string, author: SQL | null, viaSessionIds: readonly string[]): SQL {
  const via = viaSessionIds.length === 0
    ? sql`false`
    : sql`exists (select 1 from kortix.project_sessions s
                   where s.session_id in (${sql.join(viaSessionIds.map((id) => sql`${id}`), sql`, `)})
                     and (s.reached_by_others_at is not null or s.visibility <> 'private' or ${REACHED_BY_OTHERS}))`;
  const otherAuthor = author === null ? sql`true` : sql`n.created_by is distinct from ${author}`;
  return sql`
    with turn as (
      select 1
        from kortix.project_sessions n
       where n.session_id = ${sessionId}
         and (${otherAuthor} or ${via} or n.reached_by_others_at is not null)
    ),
    marked as (
      update kortix.project_sessions n
         set reached_by_others_at = now()
       where n.session_id = ${sessionId}
         and n.reached_by_others_at is null
         and exists (select 1 from turn)
      returning n.session_id
    )
    select exists (select 1 from marked) as marked from turn t`;
}

/**
 * SQL over a session row aliased `alias`: a turn for `author` (null: no
 * person) sets the reach mark now. The row has none yet, and `author` is not
 * its creator.
 */
function turnMarksSql(alias: 'n' | 's', author: SQL | null): SQL {
  const row = sql.raw(alias);
  return sql`(${row}.reached_by_others_at is null and ${author === null ? sql`true` : sql`${row}.created_by is distinct from ${author}`})`;
}

/**
 * A turn that no person starts reaches session `sessionId` (`author` null: a
 * trigger fire other than the session agent's own reminder, an email,
 * Telegram, Discord or phone sender, an unlinked Slack or Teams sender), or
 * other sessions (`viaSessionIds`) write to it for `author`, or `author`
 * wrote its text with no bind (continue-session.ts `PERSON_TEXT_SOURCES`).
 * When `author` is not the session's creator, or a writing session is reached
 * by another person, the session carries the reach mark from now on. Before
 * every turn on a marked session (the creator's too), its box loses the
 * creator's personal folders. When a folder stays, the box's mount pass is
 * queued and this throws: the delivery is retried. The person turns of the
 * prompt routes mark in `bindSessionTurnIdentity`. Returns true when it set
 * the mark now.
 */
export async function markSessionReachedByTurn(input: { sessionId: string; author: string | null; viaSessionIds?: readonly string[] }): Promise<boolean> {
  const via = [...new Set(input.viaSessionIds ?? [])].filter((id) => id && id !== input.sessionId);
  const rows = await db.execute<{ marked: boolean }>(
    markReachedByTurnSql(input.sessionId, input.author === null ? null : sql`${input.author}::uuid`, via),
  );
  const turn = rows[0];
  if (turn) await dropCreatorFolders(input.sessionId);
  return !!turn?.marked;
}

/**
 * A turn that neither marks nor binds (a platform notice with fixed text, the
 * session agent's own reminder) on a session that carries the reach mark: its
 * box loses the creator's personal folders first, as before the creator's own
 * turn there. A box the mark found running (the backfill, a share) may still
 * hold one, and the turn's transcript is read by the people who reach the
 * session. An unmarked session costs one read. When a folder stays, this
 * throws `PersonalFoldersStayed`: the delivery is retried.
 */
export async function dropCreatorFoldersOfMarkedSession(sessionId: string): Promise<void> {
  const [row] = await db
    .select({ marked: sql<boolean>`${projectSessions.reachedByOthersAt} is not null` })
    .from(projectSessions)
    .where(eq(projectSessions.sessionId, sessionId))
    .limit(1);
  if (row?.marked) await dropCreatorFolders(sessionId);
}

/**
 * The sessions whose agents wrote a delivery's text, from the delivery itself:
 * its author session (a peer message, a subagent's report, an agent's prompt)
 * and every session a notice batch carries (`noticeAuthorSessionIds`). The
 * session itself is left out.
 */
export function deliveryAuthorSessions(sessionId: string, delivery: { authorSessionId?: string | null; noticeAuthorSessionIds?: readonly string[] | null }): string[] {
  const ids = [delivery.authorSessionId, ...(delivery.noticeAuthorSessionIds ?? [])];
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id !== sessionId))];
}

/**
 * A folder of the session's creator stayed in its box before a turn of
 * another person (`dropPersonalFoldersOfReachedSession` answered false; the
 * box's mount pass is queued). The turn is refused: the proxy answers 502,
 * and a queued delivery is retried.
 */
export class PersonalFoldersStayed extends Error {
  constructor(sessionId: string) {
    super(`a folder of the creator of session ${sessionId} is still in its box; the turn waits for the box's mount pass`);
    this.name = 'PersonalFoldersStayed';
  }
}

/**
 * Before a turn of another person, or of no person: the session's box loses
 * its creator's personal folders (`dropPersonalFoldersOfReachedSession`). A
 * box with no such folder costs one read. When one stays, this throws
 * `PersonalFoldersStayed`: no such turn runs while the folder is in the box.
 */
async function dropCreatorFolders(sessionId: string): Promise<void> {
  // Loaded here: the drive service must not load with the session lifecycle modules.
  const { dropPersonalFoldersOfReachedSession } = await import('../../drives/service');
  if (!(await dropPersonalFoldersOfReachedSession(sessionId))) throw new PersonalFoldersStayed(sessionId);
}

/**
 * The session's tokens act as another person from this turn on: its box
 * follows the token's user (`followRepositoryAccess`, drives/service.ts). The
 * token's user decides the level at which the box mounts the project folder
 * `/Project` (drives/project-folder.ts): a turn handed to a person who may
 * land less finds `/Project` read-only or gone, and a turn handed back finds
 * it as a new box would mount it. Both callers wait for the bind, so no turn
 * starts while the box holds `/Project` above the new person's level. With
 * `config_volume` off or no project folder made: one read of the project row.
 * Never throws: a box that is not brought in line is recorded for the drive
 * worker to retry (`enforceDriveMounts`); a failed read is logged.
 */
async function followTokenUser(sessionId: string, projectId: string): Promise<void> {
  try {
    const { followRepositoryAccess } = await import('../../drives/service');
    await followRepositoryAccess(sessionId, projectId);
  } catch (error) {
    logger.error('[on-behalf-of] the session box did not follow the turn identity; its next mount pass brings it in line', {
      session_id: sessionId,
      project_id: projectId,
      error: errorMessage(error),
    });
  }
}
