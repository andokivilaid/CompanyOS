/**
 * What session create does for a Bot chat (v1, flag `kortix_v2_ux`). Read by
 * `session-create.ts`; imports no session-lifecycle code.
 *
 * - A chat session: only `ensureAgentChat` passes its chat id
 *   (`CreateSessionCommand.botChatId`, never read from a request body). The
 *   session gets the chat note and the stamp of what it runs on
 *   (`agentChatSessionContext`), and its `chat` run is recorded before the box
 *   boots (`recordAgentChatSessionRun`).
 * - A child: a session whose parent is the caller's own session credential
 *   (the server-written spawn edge) and a Bot chat session or child run is a
 *   Bot task: `kortix.bot.task = true` gives it `update_plan`
 *   (`agentChatChildContext`), and it is recorded as a `child` run
 *   (`recordAgentChatChildRun`, runs.ts).
 */
import { AGENT_CHAT_NOTE_CONTEXT_KEY } from '@kortix/api-contract';
import { agentChats } from '@kortix/db/schema';
import { and, eq } from 'drizzle-orm';
import { resolveFeatureFlag } from '../../../feature-flags/registry';
import { logger } from '../../../lib/logger';
import { sandboxFrontendBaseUrl } from '../../../platform/sandbox-frontend-url';
import { getAccountModelDefaults } from '../../../repositories/model-preferences';
import { db } from '../../../shared/db';
import { isUuid } from '../../../shared/validate';
import type { ParsedManifest } from '../../trigger-types';
import { BOT_CONTEXT_KEYS } from '../bots/keys';
import type { ProjectRow } from '../serializers';
import { agentChatNote, agentChatVersion } from './chat-note';
import { loadAgentProfiles, profileOf, type AgentProfile } from './profiles';
import { botPrompts, loadBotRoster, type BotAgent } from './roster';
import { agentChatOwnerOfSession } from './runs';

/**
 * `runtime_context` key of a chat session: the stamp of what it was booted
 * with (`agentChatVersion`). Reserved (`kortix.bot.*`): session create drops
 * any caller's copy (`withoutBotContextKeys`), so only the platform sets it.
 */
export const AGENT_CHAT_VERSION_CONTEXT_KEY = BOT_CONTEXT_KEYS.version;

/**
 * The note and the stamp a chat session with `bot` runs on. `version` is null
 * when the prompt (`botPrompts`) or the model could not be read: the stamp is unknown, and
 * an unknown stamp never replaces a chat session.
 */
export async function agentChatStamp(
  project: ProjectRow,
  manifest: ParsedManifest | null,
  bot: BotAgent,
  profile: AgentProfile,
  /** Set: the note of this thread's worker (threads.ts). */
  threadRootId: string | null = null,
): Promise<{ note: string; version: string | null }> {
  const prompt = (await botPrompts(project, manifest, [bot])).get(bot.slug) ?? null;
  // The note follows the mount policy: My Kortix never mounts /drives/agent (`agentFolderEligible`), whatever its switch.
  const note = agentChatNote({ name: bot.name, projectId: project.projectId, webUrl: sandboxFrontendBaseUrl(), driveEnabled: profile.driveEnabled && !bot.builtin, memoryV2: !bot.builtin && resolveFeatureFlag(project.metadata, 'memory_v2'), threadRootId });
  if (prompt === null) return { note, version: null };
  // My Kortix has no config block: its model is the workspace's default for it (`PUT /model-defaults`, scope `agent`).
  // A read that fails leaves the stamp unknown, as an unread prompt does.
  let model = bot.model;
  if (bot.builtin) {
    try {
      model = (await getAccountModelDefaults(project.accountId, project.projectId)).agents[bot.slug] ?? null;
    } catch (error) {
      logger.warn('[agent-bots] agent default model not read', { project_id: project.projectId, error: error instanceof Error ? error.message : String(error) });
      return { note, version: null };
    }
  }
  return { note, version: agentChatVersion({ note, title: bot.name, prompt, model }) };
}

export interface AgentChatSessionContext {
  chatId: string;
  /** The person the chat belongs to. */
  userId: string;
  agentName: string;
  /** The `chat` run's title. */
  title: string;
  /** The runtime_context entries the platform sets on the chat session. */
  context: Record<string, string | boolean>;
}

/**
 * The context of a chat session of chat `chatId` in `project`, or null when
 * `chatId` names no v1 chat there (a v0 Bot id: session create then takes the
 * v0 path) or the chat's agent is no Bot any more. `threadRootId`: the
 * session is that thread's worker, and its note says so.
 */
export async function agentChatSessionContext(
  project: ProjectRow,
  chatId: string,
  threadRootId: string | null = null,
): Promise<AgentChatSessionContext | null> {
  if (!isUuid(chatId)) return null;
  const [row] = await db
    .select({ chatId: agentChats.chatId, agentName: agentChats.agentName, userId: agentChats.userId })
    .from(agentChats)
    .where(and(eq(agentChats.chatId, chatId), eq(agentChats.projectId, project.projectId)))
    .limit(1);
  if (!row?.agentName || !row.userId) return null;
  const chat = { chatId: row.chatId, agentName: row.agentName, userId: row.userId };
  try {
    const roster = await loadBotRoster(project);
    // No stamp: one of an unread config would read as a changed agent and replace the session.
    if (roster.readFailed === 'unavailable') throw new Error('The workspace config could not be read');
    const bot = roster.bots.find((entry) => entry.slug === chat.agentName);
    const profile = profileOf(await loadAgentProfiles(project.projectId, [chat.agentName]), chat.agentName);
    // The agent left the roster between the open and the create: the session still runs it, with the note of a Bot named as its slug.
    const stamp = await agentChatStamp(project, roster.manifest, bot ?? fallbackBot(chat.agentName), profile, threadRootId);
    return {
      chatId: chat.chatId,
      userId: chat.userId,
      agentName: chat.agentName,
      title: `Chat with ${bot?.name ?? chat.agentName}`,
      context: { [AGENT_CHAT_NOTE_CONTEXT_KEY]: stamp.note, ...(stamp.version === null ? {} : { [AGENT_CHAT_VERSION_CONTEXT_KEY]: stamp.version }) },
    };
  } catch (error) {
    logger.warn('[agent-bots] chat context not built', { chat_id: chatId, error: error instanceof Error ? error.message : String(error) });
    return { chatId: chat.chatId, userId: chat.userId, agentName: chat.agentName, title: `Chat with ${chat.agentName}`, context: {} };
  }
}

function fallbackBot(slug: string): BotAgent {
  return { slug, name: slug, title: null, description: '', color: null, avatar: null, model: null, enabled: true, builtin: false, inlinePrompt: null, promptFile: null };
}

/**
 * The context of a child a Bot chat session (or one of its child runs)
 * starts: a Bot task (`kortix.bot.task = true`). Null for any other create:
 * flag off, no parent, or a parent that is not the caller's own session (only
 * the server-written spawn edge counts). Best effort: a read failure answers null.
 */
export async function agentChatChildContext(input: {
  projectMetadata: unknown;
  parentSessionId: string | null | undefined;
  callerSessionId: string | null | undefined;
}): Promise<Record<string, boolean> | null> {
  if (!input.parentSessionId || input.parentSessionId !== input.callerSessionId) return null;
  if (!resolveFeatureFlag(input.projectMetadata, 'kortix_v2_ux')) return null;
  try {
    return (await agentChatOwnerOfSession(input.parentSessionId)) ? { [BOT_CONTEXT_KEYS.task]: true } : null;
  } catch (error) {
    logger.warn('[agent-bots] parent chat read failed', { parent_session_id: input.parentSessionId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
