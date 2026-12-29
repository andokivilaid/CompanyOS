/**
 * Bots (project flag `kortix_v2_ux`). Bots v1 (Bots = Agents): a Bot IS a
 * primary agent of kortix.yaml (`agents.<slug>.primary: true`), and `bot_id`
 * is the agent's slug. Name, description and instructions are the agent's
 * title, description and prompt; who may use it is the agent's IAM grants.
 * My Kortix, when the workspace has it, is the first Bot (`builtin: true`).
 *
 * - Each person has one chat with each Bot (`openBotChat`): a one-to-one DM.
 *   Open its `session_id` with `useSession`. The API replaces the session
 *   when it can no longer continue (`generation` + 1); the older sessions are
 *   in `previous_session_ids`. `markBotRead` clears the `unread` dot.
 * - Work the Bot starts runs in background sessions (`BotRun`): one Bot's
 *   with `listBotRuns`, every Bot's of the caller with `listAllBotRuns`.
 * - What waits on the caller across the workspace is one feed: `getNeedsYou`
 *   (`./needs-you`).
 * - `Bot.access` says what the caller may do: `use`, `configure`, `share`.
 *
 * The v0 routes with no v1 equivalent (archive, unarchive, inbox, channels,
 * members, iMessage) answer `410 bot_route_retired`. Their functions stay
 * exported, unchanged, and carry `@deprecated`.
 *
 * The API owns every rule (`/v1/workspaces/:projectId/bots/*`, also mounted
 * as `/v1/projects/:projectId/bots/*`). A refusal rejects with an `ApiError`:
 * 404 `bot_not_found`, 403 `bot_forbidden`, 400 `bot_invalid`, 409
 * `bot_exists`. The wire types mirror `@kortix/api-contract` bots.ts; this
 * package does not import it (`src/contract-drift.test.ts` holds the two equal).
 */

import { backendApi } from '../../http/api-client';
import { unwrap } from './shared';

/** `private` (default): the owner and the Bot's members can use the Bot. `workspace`: every workspace member can. */
export type BotVisibility = 'private' | 'workspace';

/** `idle`: nothing runs or waits. `working`: a run is in progress. `waiting`: an inbox item waits for a person. */
export type BotStatus = 'idle' | 'working' | 'waiting' | 'archived';

/**
 * Experimental capabilities a Bot may use. Each one also needs its workspace
 * flag: `vault` (agent_vault), `payments` (agent_payments), `browser`
 * (platinum_browser). Email and phone are channel features, not capabilities.
 */
export const BOT_CAPABILITIES = ['vault', 'payments', 'browser'] as const;
export type BotCapability = (typeof BOT_CAPABILITIES)[number];

/** The last message of the caller's chat with a Bot, for its sidebar row. */
export interface BotLastMessage {
  /** Plain text, at most 160 characters. */
  text: string;
  at: string;
  from: 'bot' | 'person';
}

/** The caller's rights on one Bot. */
export interface BotAccess {
  use: boolean;
  configure: boolean;
  share: boolean;
}

interface ReviewRule {
  mode: 'human' | 'agent' | 'automatic';
  reviewer?: string;
  instructions?: string;
}

/** Applies to future requests. Existing merge permissions remain in force. */
export interface AgentReviewPolicy extends Partial<ReviewRule> {
  /** An absent default preserves existing merge settings outside these workflows. */
  workflows?: Record<string, ReviewRule>;
}

/**
 * Sculptured Pixel Bot avatar configuration stored on `agents.<slug>.avatar`
 * in `kortix.yaml`. Every field is optional and composes with deterministic
 * defaults derived from the agent slug and `color`.
 */
export interface BotAvatar {
  kind?: 'pixel-bot';
  shape?:
    | 'soft-pod'
    | 'studio-pod'
    | 'halo-crown'
    | 'vinyl-neko'
    | 'sprout-dome'
    | 'fluted-arch'
    | 'faceted-gem'
    | 'puffy-pillow'
    | 'astro-helmet'
    | 'wavy-toy'
    | 'jelly-frame'
    | 'cloud-clover'
    | 'crest-badge'
    | 'stacked-totem'
    | 'soft-diamond'
    | 'aero-capsule'
    | 'bear-vinyl'
    | 'aero-wings'
    | 'crown-crest'
    | 'hex-pill'
    | 'bunny-pod'
    | 'fox-ears'
    | 'dino-crest'
    | 'owl-tuft'
    | 'frog-dome'
    | 'retro-tv'
    | 'pocket-egg'
    | 'deep-diver'
    | 'cozy-beanie'
    | 'boombox-pod'
    | 'saturn-orb'
    | 'crescent-moon'
    | 'samurai-crest'
    | 'star-plush'
    | 'mecha-visor'
    | 'wave-lantern'
    | 'lotus-bloom'
    | 'acorn-cap'
    | 'ribbon-bow'
    | 'twin-antenna';
  color?: string;
  finish?: 'ceramic' | 'voxel' | 'dither' | 'metal' | 'stealth' | 'flat2d';
  grid_size?: 20 | 24 | 28 | 32 | 36;
  led_color?: string;
  display_mode?: 'eyes' | 'icon';
  eye_style?: 'blocks' | 'ovals' | 'wink' | 'happy' | 'hearts' | 'cat' | 'visor' | 'chill';
  work_style?: 'scan' | 'wave' | 'bounce' | 'sweep';
  icon_name?: string;
}

/** The work a Bot does now, for its row in a list (`Bot.current_work`). */
export interface BotCurrentWork {
  session_id: string;
  /** The step in progress; null while the work has no plan. */
  step: string | null;
  /** The place of that step, from 1, and how many there are. Both 0 without a plan. */
  step_number: number;
  steps_total: number;
  /** ISO 8601: when the person asked for it, or when the Bot started it. */
  started_at: string;
}

export interface Bot {
  review_policy?: AgentReviewPolicy;
  bot_id: string;
  project_id: string;
  name: string;
  description: string;
  /** Standing instructions a person wrote. The Bot's learned memory lives in Drive (`memory_paths`). */
  instructions: string;
  /**
   * v1: true only when the Bot's prompt file could not be read. `instructions`
   * is then a blank stand-in, and an update that sets `instructions` answers
   * `409 bot_prompt_unreadable`. Absent or false: `instructions` is the prompt.
   */
  instructions_unavailable?: boolean;
  /** The Agent this Bot runs on; null = the project default agent. */
  agent_name: string | null;
  owner_user_id: string;
  visibility: BotVisibility;
  status: BotStatus;
  /** Drive folders. `bot`: shared with everyone who can use the Bot. `mine`: private to the caller. */
  memory_paths: { bot: string; mine: string };
  /**
   * The memory layer keys of the same two folders, for the memory hooks
   * (`useWorkspaceMemoryPages`, `useAddBotMemoryNote`). `bot`: written by
   * people with `access.configure`. `mine`: read and written by the caller only.
   */
  memory_layer_keys: { bot: string; mine: string };
  /**
   * Connector slugs the Bot's sessions may not use; empty = every connector its
   * agent may use. A change reaches the Bot's open chats and every session it
   * starts later. The agent's own grant never changes.
   */
  blocked_connectors: string[];
  /** Open inbox items the caller can see. */
  open_inbox_count: number;
  access: BotAccess;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  // v1 (Bots = Agents): optional so a reader of an older server keeps compiling. A v1 server always sends them.
  /** The agent's color from kortix.yaml, for its mark. */
  color?: string | null;
  /** The agent's Sculptured Pixel Bot avatar customization from kortix.yaml. */
  avatar?: BotAvatar | null;
  /** My Kortix: the platform's own agent, listed first, not editable. */
  builtin?: boolean;
  /** The caller created it as a Personal Bot. */
  personal?: boolean;
  /** The last message of the caller's chat with it; null before the first one. */
  last_message?: BotLastMessage | null;
  /** The Bot wrote after the caller last read the chat (`markBotRead` clears it). */
  unread?: boolean;
  /**
   * The current session of the caller's chat with it (`BotChat.session_id`):
   * a host can tell a Bot chat from any other session without opening it.
   * Null before the first open, or when the request's credential may not open it.
   */
  chat_session_id?: string | null;
  /** Open "needs you" items from this Bot's sessions that the caller may decide. */
  needs_you_count?: number;
  /** Working sessions of the caller's chat that are still running. */
  working_count?: number;
  /** What it works on now for the caller: the newest running work with a plan, else the newest running work. Null while it rests. Absent from an older server. */
  current_work?: BotCurrentWork | null;
  /** Working sessions of the caller's chat, running or finished in the last 30 days. */
  sessions_count?: number;
  /** The Bot's own Drive folder (`drive_path`) mounts at `/drives/agent` in its sessions. */
  drive_enabled?: boolean;
  /** The Drive path of that folder (`/Agents/<slug>`). */
  drive_path?: string;
  /** The capabilities the Bot may use now: its own list, or every capability whose workspace flag is on when it has none. */
  capabilities?: BotCapability[];
  /** The Bot has its own capability list (false: it follows the workspace flags). */
  capabilities_limited?: boolean;
  /** The agent's model pin from kortix.yaml; null = the workspace default. */
  model?: string | null;
  /**
   * The Agent page's tabs after Chat, in order: the same for every member who
   * opens the agent. Replace them with `setBotTabs`. Absent on older APIs (read it as `[]`).
   */
  tabs?: BotTab[];
}

/**
 * What an Agent page's tab shows. `artifact`: an artifact id. `app`: an App
 * id or slug. `goal`: a goal id. `session`, `terminal`, `browser`: a session id, for
 * its chat, its shell or its preview browser. `page`: one of {@link BotTabPage}.
 */
export type BotTabKind = 'artifact' | 'app' | 'goal' | 'session' | 'terminal' | 'browser' | 'page';

/** The sections a `page` tab opens in the Agent's panel. */
export type BotTabPage = 'drive' | 'review' | 'skills' | 'triggers' | 'connectors' | 'artifacts' | 'apps' | 'goals';

/** One tab of an Agent page after Chat. Chat is always the first tab and is never listed. */
export interface BotTab {
  /** Stable; 1–64 of `A-Za-z0-9_-`, once per list. */
  id: string;
  /** 1–60 characters. */
  title: string;
  kind: BotTabKind;
  /** The target, once per list with its `kind`. A `page` tab: a {@link BotTabPage}. */
  ref: string;
}

/** The answer of `deleteBot`. */
export interface BotDeleteResponse {
  bot_id: string;
  /** The slugs of the kortix.yaml triggers that started the agent and went with it. */
  removed_triggers: string[];
}

/** One section of the Agents list. The section `top` has no name: its Agents list above every heading. */
export interface BotLayoutSection {
  id: string;
  name: string;
  /** `bot_id`s. One that names no Agent any more is kept; skip it. */
  agents: string[];
}

/** One person's own arrangement of the Agents list in one workspace. */
export interface BotLayout {
  /** In order. */
  sections: BotLayoutSection[];
  /** `top`: listed first in the Agents list. `rail`: shown on the icon rail. */
  pins: { top: string[]; rail: string[] };
}

/** `getBotLayout`, `setBotLayout`: both null when the caller saved none. */
export interface BotLayoutResponse {
  layout: BotLayout | null;
  updated_at: string | null;
}

/** The tabs of one Agent page (`setBotTabs`). */
export interface BotTabsResponse {
  bot_id: string;
  tabs: BotTab[];
  /** The caller may replace them: a person with `access.configure`, or the agent's own session. */
  can_edit: boolean;
}

export interface BotCreateInput {
  /** 1–80 characters after trimming. */
  name: string;
  description?: string;
  instructions?: string;
  /** null = the project default agent. */
  agent_name?: string | null;
  visibility?: BotVisibility;
  /** v1: the agent's color, at most 32 characters. */
  color?: string | null;
  /** v1: the agent's Sculptured Pixel Bot avatar customization. */
  avatar?: BotAvatar | null;
  /** v1: the agent's model pin; null = the workspace default. */
  model?: string | null;
}

/** Every field optional. `visibility` needs `access.share`. */
export type BotUpdateInput = Partial<BotCreateInput> & {
  review_policy?: AgentReviewPolicy;
  /** The full new list of connector slugs the Bot may not use (replaces the old one). */
  blocked_connectors?: string[];
  /** v1: mount the Bot's own Drive folder in its sessions. Needs `access.configure`. */
  drive_enabled?: boolean;
  /** v1: the full new capability list (replaces the old one). Needs `access.configure`. */
  capabilities?: BotCapability[];
};

/** `running`: the worker's turn runs now. `done` / `failed`: its last turn ended. */
export type BotChatWorkerStatus = 'running' | 'done' | 'failed';

/** A session working on one thread of a chat. A reply in the thread reaches it. */
export interface BotChatWorker {
  run_id: string;
  session_id: string;
  /** The thread it works on: the `message_id` of the thread's root message. */
  thread_root_id: string;
  status: BotChatWorkerStatus;
  /** `running`, and no model works yet: its computer boots or its prompt is on the way. Absent otherwise and from an older server. */
  starting?: boolean;
  /** ISO 8601. */
  created_at: string;
  /** ISO 8601: when its last turn ended. Absent while it runs and from an older server. */
  finished_at?: string;
  /** The plan of its current or last answer, in order. Absent: it wrote none, or an older server. */
  steps?: BotRunStep[];
}

/**
 * The caller's one-to-one chat with a Bot. A chat with threads (`workers`
 * present) has no session of its own: each thread has its worker session, and
 * a person writes with `sendBotMessage`. Without `workers` (an older server),
 * `session_id` is the chat session to open.
 */
export interface BotChat {
  bot_id: string;
  /**
   * The current session. In a chat with threads: the newest worker's session
   * (or the chat's session from before threads), `''` when there is none yet.
   */
  session_id: string;
  /** Starts at 1; +1 each time the API replaces a session that can no longer continue. Always 1 in a chat with threads. */
  generation: number;
  /** The chat's older sessions, newest first, at most 20; read-only history. */
  previous_session_ids: string[];
  /** The chat's id (`BotMessage.chat_id`). Absent from an older server. */
  chat_id?: string;
  /** The sessions working on the chat's threads: every running one, then the newest finished ones. Absent from an older server. */
  workers?: BotChatWorker[];
  /** The threads (their root messages) that wait for a worker to start, the first in line first. Absent from an older server. */
  waiting_thread_root_ids?: string[];
  /** People in the chat. v1: always 1 (a one-to-one chat). */
  member_count: number;
}

/** `member`: a person (a user id). `group`: an IAM group of the workspace's account (a group id). */
export type BotMemberPrincipalType = 'member' | 'group';

/** One grant to use a private Bot. The owner has none. */
export interface BotMember {
  principal_type: BotMemberPrincipalType;
  principal_id: string;
  added_by_user_id: string;
  created_at: string;
}

export type BotRunTrigger = 'chat' | 'channel' | 'child' | 'schedule';
export type BotRunStatus = 'running' | 'done' | 'failed';
/** `in_progress` marks the step the task works on now. */
export type BotRunStepStatus = 'pending' | 'in_progress' | 'completed';

/** One step of a Bot task's plan, as the task's session last wrote it. */
export interface BotRunStep {
  /** Short and verb-first, e.g. "Install the repo". */
  title: string;
  status: BotRunStepStatus;
  /** ISO 8601: when it was first in progress, and when it was done. The API stamps them. Absent on an older server. */
  started_at?: string;
  finished_at?: string;
}

/** One run = one session the Bot owns: who asked, what started it, where. */
export interface BotRun {
  run_id: string;
  bot_id: string;
  session_id: string;
  parent_session_id: string | null;
  trigger: BotRunTrigger;
  /** The person whose request started the run; null for a schedule. */
  requested_by_user_id: string | null;
  /** The Channel the run belongs to; null for a private chat. */
  space_id: string | null;
  title: string;
  status: BotRunStatus;
  created_at: string;
  finished_at: string | null;
  /** The task's plan, in order; empty until the task writes one. Absent from a server older than plans. */
  steps?: BotRunStep[];
}

/** `decision`: pick one of `options`. `review`: accept or reject a result. `permission`: allow an action. `report`: an FYI. */
export type BotInboxKind = 'decision' | 'review' | 'permission' | 'report';
export type BotInboxStatus = 'open' | 'resolved';

/** What the Bot asks a person to do ("Needs you"). */
export interface BotInboxItem {
  item_id: string;
  bot_id: string;
  kind: BotInboxKind;
  title: string;
  body: string;
  options: string[];
  /** The Bot's pick among `options`. */
  recommended: string | null;
  /** The result under review (PR, file path, URL); null when none. */
  link: string | null;
  /** The session that raised it; the answer goes back there. */
  session_id: string;
  /** The person the item is for; null = anyone with `use` on the Bot. */
  for_user_id: string | null;
  space_id: string | null;
  status: BotInboxStatus;
  answer: string | null;
  answered_by_user_id: string | null;
  created_at: string;
  resolved_at: string | null;
}

/** A person's answer. It is delivered to the item's session as a message. A `report` needs none. */
export interface BotInboxResolveInput {
  answer?: string;
}

/** A Bot's membership in a Channel (space). */
export interface BotChannel {
  bot_id: string;
  space_id: string;
  added_by_user_id: string;
  created_at: string;
}

/**
 * A one-time pairing code for the caller and one Bot (flag `kortix_v2_ux`, on a
 * server with an iMessage provider).
 * The person sends `Connect to <Bot>: <code>` from their phone to `line_handle`;
 * `sms_url` opens Messages with that text filled in. `qr_url` is the same link
 * for a QR code on another device.
 */
export interface BotImessagePairing {
  /** 6 characters, uppercase; single use. */
  code: string;
  /** ISO time; the code stops working after it (15 minutes). */
  expires_at: string;
  /** `sms:<line>&body=<text>`: opens Messages with the pairing text. */
  sms_url: string;
  /** The link to encode in a QR code. */
  qr_url: string;
  /** The Kortix iMessage line: a phone number (E.164) or an email. */
  line_handle: string;
}

/** A phone number or email the caller paired with a Bot: texts from it reach the Bot's chat as the caller. */
export interface BotImessageHandle {
  /** E.164 (`+15551230001`) or a lowercase email. */
  handle: string;
  bot_id: string;
  user_id: string;
  created_at: string;
  last_message_at: string | null;
}

/**
 * The caller's paired numbers for one Bot. `available` is false when the
 * server has no iMessage provider: then `handles` is empty and pairing rejects
 * with 404 `imessage_unavailable`.
 */
export interface BotImessageHandleList {
  available: boolean;
  handles: BotImessageHandle[];
}

function segment(value: string, what: string): string {
  if (value === '.' || value === '..' || !value) {
    throw new Error(`Refused the ${what} "${value}": a "." or ".." segment would send the request to another endpoint. Pass ids exactly as Kortix prints them.`);
  }
  return encodeURIComponent(value);
}

const botsPath = (projectId: string) => `/workspaces/${segment(projectId, 'workspace id')}/bots`;
const botPath = (projectId: string, botId: string) => `${botsPath(projectId)}/${segment(botId, 'bot id')}`;

/** The Bots the caller can use. `archived: true` adds the archived ones the caller can configure. */
export async function listBots(projectId: string, options?: { archived?: boolean }): Promise<Bot[]> {
  const suffix = options?.archived ? '?archived=1' : '';
  return unwrap(await backendApi.get<{ bots: Bot[] }>(`${botsPath(projectId)}${suffix}`), 'Bots request failed').bots;
}

/** Create a Bot; the caller owns it. */
export async function createBot(projectId: string, input: BotCreateInput): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(botsPath(projectId), input, { showErrors: false }), 'Bot create failed');
}

export async function getBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.get<Bot>(botPath(projectId, botId)), 'Bot request failed');
}

/** Change a Bot (`access.configure`; `visibility` needs `access.share`). */
export async function updateBot(projectId: string, botId: string, input: BotUpdateInput): Promise<Bot> {
  return unwrap(await backendApi.patch<Bot>(botPath(projectId, botId), input, { showErrors: false }), 'Bot update failed');
}

/**
 * Delete a Bot (`access.configure`): the agent and the triggers that start it
 * leave the workspace in one save. Its chats, sessions and files stay. Deletes
 * sent at the same time never refuse each other: the API saves them together.
 * A refusal rejects with an `ApiError`: 409 `bot_is_default` (the default agent
 * while My Kortix is off), 403 `bot_triggers_need_delete`, 403 `bot_forbidden`.
 */
export async function deleteBot(projectId: string, botId: string): Promise<BotDeleteResponse> {
  return unwrap(await backendApi.delete<BotDeleteResponse>(botPath(projectId, botId), { showErrors: false }), 'Bot delete failed');
}

/**
 * Replace the Agent page's tabs after Chat with `tabs`, in order: add, remove,
 * rename and reorder in one call (at most 20). Needs `access.configure`; the
 * agent's own session may too. A refusal (403 `bot_forbidden`, 400
 * `bot_invalid`) rejects with an `ApiError` and never reaches the host error
 * handler. Resolves the tabs as stored.
 */
export async function setBotTabs(projectId: string, botId: string, tabs: BotTab[]): Promise<BotTabsResponse> {
  return unwrap(await backendApi.put<BotTabsResponse>(`${botPath(projectId, botId)}/tabs`, { tabs }, { showErrors: false }), 'Bot tabs update failed');
}

const botLayoutPath = (projectId: string) => `/workspaces/${segment(projectId, 'workspace id')}/bot-layout`;

/**
 * The caller's own sections and pins of the Agents list. Nobody reads another
 * person's. An API without the route rejects with a 404 `ApiError`. A
 * background read: a refusal never reaches the host error handler.
 */
export async function getBotLayout(projectId: string): Promise<BotLayoutResponse> {
  return unwrap(await backendApi.get<BotLayoutResponse>(botLayoutPath(projectId), { showErrors: false }), 'Bot layout request failed');
}

/**
 * Replace the caller's own sections and pins of the Agents list; the last
 * write wins. `keepalive`: the request outlives a page that is closing. A
 * refusal never reaches the host error handler.
 */
export async function setBotLayout(projectId: string, layout: BotLayout, options?: { keepalive?: boolean }): Promise<BotLayoutResponse> {
  return unwrap(
    await backendApi.put<BotLayoutResponse>(botLayoutPath(projectId), layout, {
      showErrors: false,
      ...(options?.keepalive ? { keepalive: true } : {}),
    }),
    'Bot layout update failed',
  );
}

/**
 * Archive a Bot (`access.configure`). Only people who can configure it still see it.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function archiveBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(`${botPath(projectId, botId)}/archive`, {}), 'Bot archive failed');
}

/** @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently. */
export async function unarchiveBot(projectId: string, botId: string): Promise<Bot> {
  return unwrap(await backendApi.post<Bot>(`${botPath(projectId, botId)}/unarchive`, {}), 'Bot unarchive failed');
}

/** How `openBotChat` opens the chat. */
export interface BotChatOpenOptions {
  /**
   * Open the chat with threads (`?threads=1`): the API creates no session, and
   * each thread gets its own worker (`BotChat.workers`). Post with
   * `sendBotMessage`. Without it the API keeps the behavior an older client
   * expects: it gets or creates the chat's one session (`session_id`).
   */
  threads?: boolean;
}

/**
 * Get or create the caller's chat with the Bot (`access.use`). Safe to call on
 * every mount. With `threads: true` the chat comes back with its `workers` and
 * no session is created. Without it, open `session_id` with `useSession`: the
 * same session comes back until the API replaces it.
 */
export async function openBotChat(projectId: string, botId: string, options?: BotChatOpenOptions): Promise<BotChat> {
  const query = options?.threads ? '?threads=1' : '';
  return unwrap(await backendApi.post<BotChat>(`${botPath(projectId, botId)}/chat${query}`, {}), 'Bot chat request failed');
}

/** The Bot's runs: the caller's own and channel runs, or all of them with `access.configure`. */
export async function listBotRuns(projectId: string, botId: string): Promise<BotRun[]> {
  return unwrap(await backendApi.get<{ runs: BotRun[] }>(`${botPath(projectId, botId)}/runs`), 'Bot runs request failed').runs;
}

/**
 * Mark the caller's chat with the Bot read (`access.use`): the Bot's `unread`
 * turns false. Idempotent.
 */
export async function markBotRead(projectId: string, botId: string): Promise<void> {
  unwrap(await backendApi.post<unknown>(`${botPath(projectId, botId)}/read`, {}, { showErrors: false }), 'Bot read failed');
}

/** Mark the caller's chat with a Bot unread: `unread` is true again until the next `markBotRead`. A chat the Bot never wrote in stays read. */
export async function markBotUnread(projectId: string, botId: string): Promise<void> {
  unwrap(await backendApi.post<unknown>(`${botPath(projectId, botId)}/read`, { unread: true }, { showErrors: false }), 'Bot unread failed');
}

/** The working sessions of all the caller's Bot chats, newest first. */
export async function listAllBotRuns(projectId: string): Promise<BotRun[]> {
  return unwrap(
    await backendApi.get<{ runs: BotRun[] }>(`/workspaces/${segment(projectId, 'workspace id')}/bot-runs`),
    'Bot runs request failed',
  ).runs;
}

/*
 * Bot chat messages (flag `kortix_v2_ux`): the stored DM of the caller's chat
 * with a Bot, apart from the sessions that do the work. A `person` message is
 * stored when a prompt reaches the chat session (web, mobile and CLI alike).
 * An `agent` message is a post: `kortix board post` from the chat session or
 * one of its task sessions (`cli`), or the turn-end post of a chat session
 * turn (`auto`), which carries the turn's last visible text. `seq` orders one
 * chat, from 1, across every session the chat has had.
 */

/** `person`: a prompt the person sent. `agent`: a post of the Bot. */
export type BotMessageAuthor = 'person' | 'agent';
/**
 * `person`: a message the person sent. `cli`: `kortix board post`. `auto`: the
 * turn-end post. `notice`: an outcome the Bot could not report itself (its
 * work could not start, or failed); a host draws it as a quiet error row.
 */
export type BotMessageSource = 'person' | 'cli' | 'auto' | 'notice';

/** What an agent's message came from, when that is not the person's message above it. */
export interface BotMessageOrigin {
  /** `task`: the report of work it ran in the background. `suggestions`: the person asked what it can do. The rest: what woke it. */
  kind: 'task' | 'suggestions' | 'reminder' | 'trigger' | 'channel' | 'change_request';
  /** The task's id, the trigger's slug, the channel (`slack`, `email`, …) or the change request's id. */
  id: string | null;
  /** The task's title, the first words of the reminder, the trigger's slug, the channel's place (`#general`, an email's subject) or sender, or the change request's number. */
  label: string | null;
  /** What fires a `trigger`: `cron`, `webhook`, `monitor`, `event`, `app`, `log`, `change_request` or `manual`. Absent for other kinds and from an older server. */
  trigger_type?: string | null;
}

/** A file a message carries: a path in the workspace of the session that posted it. */
export interface BotMessageFile {
  path: string;
  kind: string;
}

/** A Kortix artifact a chat message hands over. */
export interface BotMessageArtifact {
  artifact_id: string;
  /** `/workspaces/<project_id>/artifacts/<artifact_id>`. */
  url: string;
}

/** One message of the DM. */
export interface BotMessage {
  message_id: string;
  chat_id: string;
  /** The message's place in its chat, from 1. */
  seq: number;
  author: BotMessageAuthor;
  /** The person who wrote a `person` message; null for an `agent` message. */
  user_id: string | null;
  /** The session the message reached (person) or came from (agent); null when none. */
  session_id: string | null;
  /** The chat run of that session; null when it has none. */
  run_id: string | null;
  /** The task whose session posted it; null when none. */
  task_id: string | null;
  /**
   * The thread the message belongs to: the `message_id` of its root. Null for
   * a top-level message, which is itself a thread root. Absent from an older server.
   */
  thread_root_id?: string | null;
  /**
   * In a channel (`./board`): the agent a person addressed (person rows) or the
   * agent that wrote it (agent rows). Null in a 1:1 chat. Absent from an older server.
   */
  agent_name?: string | null;
  /** Markdown. */
  text: string;
  files: BotMessageFile[];
  /** Kortix artifacts the message hands over, oldest first. Each opens at `url`. */
  artifacts?: BotMessageArtifact[];
  source: BotMessageSource;
  /** What an agent message came from. Null: it answers the person, or its origin is not known. Absent outside a page of messages and from an older server. */
  origin?: BotMessageOrigin | null;
  /** ISO 8601. */
  created_at: string;
}

/** One page of the DM: the newest messages before `before`, oldest first. */
export interface BotMessagesResponse {
  messages: BotMessage[];
  /** Older messages exist: ask again with `before` = the first message's `seq`. */
  has_more: boolean;
}

/**
 * `before`: only messages with a lower `seq`. `limit`: 1–200, the server's default 50. `q`: only messages whose text contains it, case-insensitive.
 * `thread_root_id`: only one thread, its root message and every reply in it.
 */
export interface BotMessageListOptions {
  before?: number;
  limit?: number;
  q?: string;
  thread_root_id?: string;
}

/**
 * One page of the caller's DM with a Bot (`access.use`): the newest messages,
 * or the ones before `options.before`, oldest first. Rejects with an
 * `ApiError` 404 `bot_not_found` when the flag is off or the caller has no
 * chat with the Bot.
 */
export async function listBotMessages(projectId: string, botId: string, options?: BotMessageListOptions): Promise<BotMessagesResponse> {
  const params = new URLSearchParams();
  if (options?.before !== undefined) params.set('before', String(options.before));
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.q) params.set('q', options.q);
  if (options?.thread_root_id) params.set('thread_root_id', options.thread_root_id);
  const query = params.toString();
  return unwrap(
    // The caller decides what a refusal means (a host draws the chat without its DM): no toast here.
    await backendApi.get<BotMessagesResponse>(`${botPath(projectId, botId)}/messages${query ? `?${query}` : ''}`, { showErrors: false }),
    'Bot messages request failed',
  );
}

/** A person's message to their chat with a Bot (`sendBotMessage`). */
export interface BotMessageSendInput {
  /** A v4 UUID the client makes (`generateSessionId()`): a retry with the same id returns the same message and starts nothing new. */
  message_id: string;
  /** Markdown, at most 32,000 characters. */
  text: string;
  /** Files already uploaded to the workspace, by path; at most 10. */
  files?: { path: string }[];
  /** Reply in this thread: the `message_id` of a top-level message of the same chat. Absent: a new thread, or with `continue_thread` the chat's last thread. */
  thread_root_id?: string;
  /**
   * True, with no `thread_root_id`: the server picks the thread. The message continues the chat's last thread
   * when that thread can take it, or a recent thread it follows up on, and starts a new thread otherwise.
   * The stored message's `thread_root_id` says where it went.
   * Absent: a message with no `thread_root_id` always starts a new thread.
   */
  continue_thread?: boolean;
}

/**
 * Send a person's message to the caller's chat with a Bot (`access.use`,
 * `POST …/bots/:botId/messages`). The message is stored first and comes back
 * at once; the Bot's work starts after: a top-level message starts a thread
 * with its own worker session (`BotChat.workers`), a reply reaches the worker
 * of its thread. The Bot answers in the chat. A retry with the same
 * `message_id` resolves the same message. Rejects with an `ApiError`: 429
 * `bot_thread_limit` (25 threads already work or wait; past 5 running, a new thread waits its turn), 409
 * `message_id_conflict` (the id names another message), 404 `bot_not_found`,
 * 403 `bot_forbidden` (a session token), 403 `feature_disabled` (flag off).
 */
export async function sendBotMessage(projectId: string, botId: string, input: BotMessageSendInput): Promise<BotMessage> {
  return unwrap(
    await backendApi.post<{ message: BotMessage }>(`${botPath(projectId, botId)}/messages`, input, { showErrors: false }),
    'Bot message send failed',
  ).message;
}

/**
 * The inbox items the caller can see, optionally only `open` or `resolved` ones.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently. Read `getNeedsYou`.
 */
export async function listBotInbox(projectId: string, botId: string, options?: { status?: BotInboxStatus }): Promise<BotInboxItem[]> {
  const suffix = options?.status ? `?status=${encodeURIComponent(options.status)}` : '';
  return unwrap(await backendApi.get<{ items: BotInboxItem[] }>(`${botPath(projectId, botId)}/inbox${suffix}`), 'Bot inbox request failed').items;
}

/**
 * Answer an inbox item. The answer goes to the session that raised it.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function resolveBotInboxItem(projectId: string, botId: string, itemId: string, input: BotInboxResolveInput = {}): Promise<BotInboxItem> {
  return unwrap(
    await backendApi.post<BotInboxItem>(`${botPath(projectId, botId)}/inbox/${segment(itemId, 'inbox item id')}/resolve`, input, { showErrors: false }),
    'Bot inbox resolve failed',
  );
}

/**
 * The Channels the Bot is a member of.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function listBotChannels(projectId: string, botId: string): Promise<BotChannel[]> {
  return unwrap(await backendApi.get<{ channels: BotChannel[] }>(`${botPath(projectId, botId)}/channels`), 'Bot channels request failed').channels;
}

/**
 * Add the Bot to a Channel (`access.configure`, and the caller is a member of the Channel). Idempotent.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function addBotChannel(projectId: string, botId: string, spaceId: string): Promise<BotChannel> {
  return unwrap(
    await backendApi.put<BotChannel>(`${botPath(projectId, botId)}/channels/${segment(spaceId, 'space id')}`, {}, { showErrors: false }),
    'Bot channel add failed',
  );
}

/**
 * Remove the Bot from a Channel (`access.configure`).
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function removeBotChannel(projectId: string, botId: string, spaceId: string): Promise<void> {
  unwrap(await backendApi.delete<unknown>(`${botPath(projectId, botId)}/channels/${segment(spaceId, 'space id')}`, { showErrors: false }), 'Bot channel remove failed');
}

const memberPath = (projectId: string, botId: string, principalType: BotMemberPrincipalType, principalId: string) =>
  `${botPath(projectId, botId)}/members/${segment(principalType, 'principal type')}/${segment(principalId, 'principal id')}`;

/**
 * The people and groups the Bot is shared with, oldest first (`access.use` or `access.share`).
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function listBotMembers(projectId: string, botId: string): Promise<BotMember[]> {
  return unwrap(await backendApi.get<{ members: BotMember[] }>(`${botPath(projectId, botId)}/members`), 'Bot members request failed').members;
}

/**
 * Share the Bot with a workspace person (`member`) or a group of the
 * workspace's account (`group`). Needs `access.share`. Idempotent. The Bot's
 * chat is shared with them too. Anyone else rejects with 400 `bot_invalid`.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function addBotMember(projectId: string, botId: string, principalType: BotMemberPrincipalType, principalId: string): Promise<BotMember> {
  return unwrap(await backendApi.put<BotMember>(memberPath(projectId, botId, principalType, principalId), {}, { showErrors: false }), 'Bot member add failed');
}

/**
 * Stop sharing the Bot with a person or a group (`access.share`; a person may remove themselves). A non-member is a no-op.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function removeBotMember(projectId: string, botId: string, principalType: BotMemberPrincipalType, principalId: string): Promise<void> {
  unwrap(await backendApi.delete<unknown>(memberPath(projectId, botId, principalType, principalId), { showErrors: false }), 'Bot member remove failed');
}

/**
 * Issue a pairing code so the caller can text the Bot over iMessage (`access.use`,
 * flag `kortix_v2_ux`). The code lives 15 minutes; a new code past 3 live ones
 * retires the oldest. With the flag off, rejects with an `ApiError` 403
 * `feature_disabled`; with no iMessage provider on the server, 404 `imessage_unavailable`.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function createBotImessagePairing(projectId: string, botId: string): Promise<BotImessagePairing> {
  return unwrap(
    await backendApi.post<BotImessagePairing>(`${botPath(projectId, botId)}/imessage/pairing`, {}, { showErrors: false }),
    'iMessage pairing failed',
  );
}

/**
 * The caller's own phone numbers and emails paired with the Bot, and whether the server offers iMessage (`available`).
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function listBotImessageHandles(projectId: string, botId: string): Promise<BotImessageHandleList> {
  return unwrap(
    await backendApi.get<BotImessageHandleList>(`${botPath(projectId, botId)}/imessage/handles`, { showErrors: false }),
    'iMessage handles request failed',
  );
}

/**
 * Disconnect a phone number or email from the Bot (its owner, or `access.configure`). Texts from it stop reaching the Bot.
 * @deprecated Bots v1 retired this route (410 bot_route_retired). Kept permanently.
 */
export async function removeBotImessageHandle(projectId: string, botId: string, handle: string): Promise<void> {
  unwrap(
    await backendApi.delete<unknown>(`${botPath(projectId, botId)}/imessage/handles/${segment(handle, 'handle')}`, { showErrors: false }),
    'iMessage handle remove failed',
  );
}

/*
 * Bot tasks (flag `kortix_v2_ux`): one unit of Bot work a person sees, opens,
 * replies to and closes. Every task belongs to the caller's chat with one Bot
 * and is private to the caller, also on a Team Bot. Its child session
 * (`session_id`) is also its reply thread: reply with `createSessionPrompt`.
 * Opening a task never needs `/start`: `getBotTask` reads the server.
 *
 * Refusals reject with an `ApiError`: 404 `bot_task_not_found` (no such task,
 * or another person's), 409 `bot_task_exists` (`task_id` names
 * another chat's task), 400 `bot_invalid`, 404 `bot_not_found`, 403
 * `bot_forbidden`, 403 `feature_disabled` (flag off).
 */

/**
 * The status a person sees, derived by the server on every read; first match wins:
 * `archived`, `done`, `suggested`, `needs_you` (an open ask on the task session),
 * `working` (its run runs), `scheduled` (an active reminder; `next_at`), `failed`,
 * `ready_for_review` (its run finished).
 */
export type BotTaskStatus = 'suggested' | 'needs_you' | 'working' | 'scheduled' | 'failed' | 'ready_for_review' | 'done' | 'archived';
/** The stored state: only the person's decisions. */
export type BotTaskState = 'suggested' | 'started' | 'done' | 'archived';
/** `person`: the quick-add field. `bot`: a background session the Bot started from its chat. `suggestion`: a task the Bot suggested (started by the person or not yet). */
export type BotTaskOrigin = 'person' | 'bot' | 'suggestion';
/**
 * `open`: started, not done or archived. `scheduled`: also the chat sessions' own reminders (`kind: 'reminder'`).
 * `done`: closed in the last 30 days. `suggested`: the tasks a Bot suggested that the person has not started or dismissed.
 */
export type BotTaskView = 'open' | 'scheduled' | 'done' | 'suggested';

/** A file the task's report names. */
export interface BotTaskOutput {
  path: string;
  kind: string;
}

/** An active reminder on a task session (or, as a `kind: 'reminder'` row, on a chat session). */
export interface BotTaskReminder {
  reminder_id: string;
  session_id: string;
  /** The next fire; null for a reminder that waits on no clock. */
  next_at: string | null;
  recurring: boolean;
}

export interface BotTask {
  /** `task`: a task. `reminder` (`view: 'scheduled'` only): a reminder the Bot chat holds; `task_id` is the reminder id and it takes no update. */
  kind: 'task' | 'reminder';
  task_id: string;
  /** The Bot (agent slug). */
  bot_id: string;
  title: string;
  /** The person's full text when it is longer than the title; `''` when none. */
  brief: string;
  state: BotTaskState;
  origin: BotTaskOrigin;
  status: BotTaskStatus;
  /** The task's child session, also its reply thread; null until its session exists. */
  session_id: string | null;
  run_id: string | null;
  /** The title of the step in progress (else the first pending one); null without a plan. */
  current_step: string | null;
  /** The plan, in order; empty until the task writes one ("Planning the steps…"). */
  steps: BotRunStep[];
  /** The first sentence of the report, at most 160 characters; null without one. */
  summary: string | null;
  /** The next fire of the earliest active reminder on the task session; null without one. */
  next_at: string | null;
  created_at: string;
  /** Drives the sort and "Updated 9m ago". */
  updated_at: string;
  started_at: string | null;
  done_at: string | null;
  archived_at: string | null;
}

/** One task with its full report, outputs, active reminders and open asks (`getBotTask`). */
export interface BotTaskDetail extends BotTask {
  report: string | null;
  outputs: BotTaskOutput[];
  reminders: BotTaskReminder[];
  /** Ids of the open asks on the task session. */
  open_ask_ids: string[];
}

/** The caller's open tasks by status, whatever the view. The sidebar Tasks count is `needs_you + ready`. */
export interface BotTaskCounts {
  needs_you: number;
  ready: number;
  working: number;
  scheduled: number;
  /** The suggestions the person has not started or dismissed. Absent from an older server: read it as 0. */
  suggested?: number;
}

export interface BotTaskListResponse {
  /** Newest `updated_at` first. */
  tasks: BotTask[];
  counts: BotTaskCounts;
}

/** `bot`: one Bot's tasks (its slug). `view`: default `open`. `limit`: 1–200. */
export interface BotTaskListOptions {
  bot?: string;
  view?: BotTaskView;
  limit?: number;
}

export interface BotTaskCreateInput {
  /** A v4 UUID the client makes (`generateSessionId()`): a retried create with the same id returns the same task. */
  task_id: string;
  /** 1–200 characters. */
  title: string;
  /** Up to 8,000 characters: the person's full text when it is longer than the title. */
  brief?: string;
  /** Not taken yet: a non-empty list is 400 `bot_invalid`. */
  attachment_ids?: string[];
}

/**
 * At least one field. `done` and `archived` close the task and cancel its session's active reminders; `started` re-opens it without a new turn.
 * On a suggestion (`state: 'suggested'`): `started` starts it in its own session,
 * `archived` dismisses it, and `done` is 400 `bot_invalid`.
 * `suggested` undoes a dismissal: only a dismissed suggestion that was never started returns to the suggestions
 * (400 `bot_invalid` for any other task, 409 `bot_suggestion_limit` when the chat already holds 10).
 */
export interface BotTaskUpdateInput {
  title?: string;
  state?: 'started' | 'done' | 'archived' | 'suggested';
}

const workspacePath = (projectId: string) => `/workspaces/${segment(projectId, 'workspace id')}`;
const botTaskPath = (projectId: string, taskId: string) => `${workspacePath(projectId)}/bot-tasks/${segment(taskId, 'task id')}`;

/** The caller's tasks (`GET /workspaces/:id/bot-tasks`), with the counts the sidebar shows. */
export async function listBotTasks(projectId: string, options?: BotTaskListOptions): Promise<BotTaskListResponse> {
  const params = new URLSearchParams();
  if (options?.bot) params.set('bot', options.bot);
  if (options?.view) params.set('view', options.view);
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  const query = params.toString();
  return unwrap(
    await backendApi.get<BotTaskListResponse>(`${workspacePath(projectId)}/bot-tasks${query ? `?${query}` : ''}`),
    'Bot tasks request failed',
  );
}

/** One of the caller's tasks, with its report, outputs, reminders and open asks. Never boots the task's box. */
export async function getBotTask(projectId: string, taskId: string): Promise<BotTaskDetail> {
  return unwrap(await backendApi.get<BotTaskDetail>(botTaskPath(projectId, taskId)), 'Bot task request failed');
}

/**
 * Start a task with a Bot (a person only). The Bot starts at once: the task
 * comes back with status `working`. Idempotent on `task_id`.
 */
export async function createBotTask(projectId: string, botId: string, input: BotTaskCreateInput): Promise<BotTask> {
  return unwrap(await backendApi.post<BotTask>(`${botPath(projectId, botId)}/tasks`, input, { showErrors: false }), 'Bot task create failed');
}

/** Rename, mark as done, archive or re-open one of the caller's tasks; start or dismiss a suggestion. */
export async function updateBotTask(projectId: string, taskId: string, input: BotTaskUpdateInput): Promise<BotTask> {
  return unwrap(await backendApi.patch<BotTask>(botTaskPath(projectId, taskId), input, { showErrors: false }), 'Bot task update failed');
}

/** The answer of `requestBotSuggestions`. */
export interface BotSuggestionsRequestResponse {
  /**
   * True: the request is queued for the Bot. False: the Bot holds no connected
   * app, so there is nothing to look through and nothing is queued.
   */
  requested: boolean;
  /**
   * The names of the connected apps the Bot looks through. Empty with
   * `requested: true` when the server could not read them.
   */
  apps: string[];
}

/**
 * Ask a Bot what it can do now (a person only). The Bot looks at what is open
 * in its connected apps (`apps`) and records up to 3 suggestions in the next
 * minute or two; `listBotTasks({ view: 'suggested' })` then lists them. A Bot
 * with no connected app answers `requested: false` at once. At most one
 * request per chat and minute: a repeat in that minute answers the same and
 * queues nothing. 409 `bot_suggestion_limit` when the chat already holds 10
 * suggestions.
 */
export async function requestBotSuggestions(projectId: string, botId: string): Promise<BotSuggestionsRequestResponse> {
  return unwrap(
    await backendApi.post<BotSuggestionsRequestResponse>(`${botPath(projectId, botId)}/suggestions`, {}, { showErrors: false }),
    'Bot suggestions request failed',
  );
}
