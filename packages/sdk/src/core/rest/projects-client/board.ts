/**
 * Channels on the Board (project flag `kortix_v2_ux`). A channel is a topic
 * chat of the workspace on the same store as a person's 1:1 chat with an
 * agent: its id is the chat id (`BotMessage.chat_id`), and its messages are
 * `BotMessage`s.
 *
 * - Every message is stored first. A top-level message is a thread root; a
 *   reply carries its root's id (`thread_root_id`).
 * - A message that names an agent of the channel (`agent_name`, or the first
 *   `@name` in its text) wakes that agent: the thread gets one worker session
 *   (`BoardChannelWorker`), run as the person who asked. A new thread that
 *   names no agent goes to the channel's lead agent: the first of `agents`
 *   the poster may use. A reply in a thread with a worker reaches it. A reply
 *   that names no agent in a thread without one, and any message in a
 *   channel with no agents, wake nothing.
 * - One agent per thread. The worker answers in its thread.
 *
 * A channel is public to the workspace: every member reads and posts. Waking
 * an agent needs the right to use it. The API owns every rule
 * (`/v1/workspaces/:projectId/board/channels/*`). A refusal rejects with an
 * `ApiError`: 403 `feature_disabled` (flag off), 403 `operation_not_for_agents`
 * (an agent credential; the agent gate answers first), 403 `board_forbidden`
 * (any other session token), 403 `board_agent_forbidden` (a post to an agent
 * of the channel the caller may not use), 404 `board_channel_not_found`,
 * 400 `board_invalid`, 409 `board_channel_name_taken`, 409
 * `board_thread_agent`, 409 `message_id_conflict`, 429 `bot_thread_limit`.
 * No call toasts: the caller shows the refusal.
 *
 * The wire types mirror `@kortix/api-contract` board.ts; this package does
 * not import it (`src/contract-drift.test.ts` holds the two equal).
 *
 * Retired: #14640 removed Channels and their routes. Every function below
 * rejects with `ENDPOINT_RETIRED` and sends no request; the names and types
 * stay exported.
 */

import { retiredEndpointError } from '../../http/api/errors';
import type { BotChatWorker, BotMessage, BotMessageAuthor, BotMessageListOptions, BotMessagesResponse } from './bots';

/** A topic channel of the workspace. */
export interface BoardChannel {
  /** The channel's id: the `chat_id` of its messages. */
  channel_id: string;
  project_id: string;
  /** Unique in the workspace, without the `#`: lower case letters, digits, `-` and `_`. */
  name: string;
  topic: string;
  /** The agents the channel can wake (agent names from kortix.yaml). */
  agents: string[];
  created_by_user_id: string | null;
  /** The newest message, for a list row; null before the first one. */
  last_message: {
    text: string;
    /** ISO 8601. */
    at: string;
    author: BotMessageAuthor;
    /** The agent that wrote it, or the agent a person addressed; null when none. */
    agent_name: string | null;
  } | null;
  /** ISO 8601. */
  created_at: string;
  /** ISO 8601. */
  updated_at: string;
}

/** A new channel (`createBoardChannel`). */
export interface BoardChannelCreateInput {
  /** Lower case letters, digits, `-` and `_`, starting with a letter or digit; at most 80 characters. */
  name: string;
  /** At most 250 characters. */
  topic?: string;
  /** Agent names, at most 20. Each must be an agent the caller may use. */
  agents?: string[];
}

/** A change to a channel (`updateBoardChannel`). */
export interface BoardChannelUpdateInput {
  /** At most 250 characters. */
  topic?: string;
  /** Replaces the list. Each added agent must be one the caller may use. */
  agents?: string[];
}

/** A person's message to a channel (`postBoardChannelMessage`). */
export interface BoardChannelMessageInput {
  /** A v4 UUID the client makes: a retry with the same id returns the same message and starts nothing new. */
  message_id: string;
  /** Markdown, at most 32,000 characters. */
  text: string;
  /** Files already uploaded to the workspace, by path; at most 10. */
  files?: { path: string }[];
  /** Reply in this thread: the `message_id` of a top-level message of the same channel. Absent: a new thread. */
  thread_root_id?: string;
  /**
   * The agent to wake. Absent: the first `@name` in `text` that names an agent
   * of the channel; none: a new thread goes to the channel's lead agent (the
   * first of `agents` the poster may use), and a reply reaches its thread's
   * worker or wakes nothing.
   */
  agent_name?: string;
}

/** A session working on one thread of a channel, and the agent it runs. */
export interface BoardChannelWorker extends BotChatWorker {
  agent_name: string;
}

/** Where a retired channel call points the caller. */
const CHANNELS_INSTEAD = 'Board channels were removed: talk to an agent in its own chat.';

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function listBoardChannels(_projectId: string): Promise<BoardChannel[]> {
  throw retiredEndpointError('listBoardChannels', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function createBoardChannel(_projectId: string, _input: BoardChannelCreateInput): Promise<BoardChannel> {
  throw retiredEndpointError('createBoardChannel', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function getBoardChannel(_projectId: string, _channelId: string): Promise<BoardChannel> {
  throw retiredEndpointError('getBoardChannel', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function updateBoardChannel(_projectId: string, _channelId: string, _input: BoardChannelUpdateInput): Promise<BoardChannel> {
  throw retiredEndpointError('updateBoardChannel', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function listBoardChannelMessages(
  _projectId: string,
  _channelId: string,
  _options?: BotMessageListOptions,
): Promise<BotMessagesResponse> {
  throw retiredEndpointError('listBoardChannelMessages', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function postBoardChannelMessage(_projectId: string, _channelId: string, _body: BoardChannelMessageInput): Promise<BotMessage> {
  throw retiredEndpointError('postBoardChannelMessage', CHANNELS_INSTEAD);
}

/** @deprecated Channels were removed. Always rejects with `ENDPOINT_RETIRED`. Kept permanently. */
export async function listBoardChannelWorkers(_projectId: string, _channelId: string): Promise<BoardChannelWorker[]> {
  throw retiredEndpointError('listBoardChannelWorkers', CHANNELS_INSTEAD);
}
