/**
 * Bots: `/v1/workspaces/:workspaceId/bots/*` (workspace flag `kortix_v2_ux`).
 *
 * v1 (Bots = Agents). A Bot IS a primary agent of kortix.yaml
 * (`agents.<slug>.primary: true`, "Show in sidebar"). `bot_id` is the agent's
 * slug. Name, description and instructions are the agent's `title`,
 * `description` and own prompt; who may use it is the agent's IAM grants.
 * There is no second prompt and no second access model. A non-primary agent
 * never renders as a Bot. My Kortix, when the workspace has it, is the first
 * Bot (`builtin: true`).
 *
 * - One chat per (Bot, person) (`BotChat`): a one-to-one DM. Under the hood the
 *   chat is one current session at a time; the API replaces it when the session
 *   can no longer continue (`generation` + 1) and keeps the older ones
 *   (`previous_session_ids`). The agent reads its earlier sessions itself
 *   (`kortix sessions log`), so nothing is copied over.
 * - The DM itself is stored apart from those sessions (`BotMessage`,
 *   `BOT_MESSAGE_ROUTES`): the person's prompts and the agent's posts.
 * - Work the Bot starts runs in background sessions (`BotRun`, trigger
 *   `child`): the Bot's working sessions.
 * - Personal or Team: a Personal Bot was created by the caller
 *   (`personal: true`) and is granted to them alone. Any member may create a
 *   Personal Bot; a Team Bot (granted to the whole workspace) needs the right
 *   to write agents.
 * - `configure` belongs to the Personal Bot's owner and to people who may write
 *   agents. `share` is the same set.
 * - Per-agent switches the platform holds (never kortix.yaml):
 *   `drive_enabled` (the Bot's own Drive folder, `drive_path`, mounted at
 *   `/drives/agent` in its sessions) and `capabilities` (`BOT_CAPABILITIES`),
 *   each also needing its workspace flag.
 *
 * v0 routes with no v1 equivalent (`archive`, `unarchive`, `inbox*`,
 * `channels*`, `members*`, `imessage*`) answer `410 bot_route_retired`.
 * "Needs you" is one feed for the whole workspace (`needs-you.ts`).
 *
 * Errors: `404 bot_not_found` (no such primary agent, or the caller may not
 * use it), `403 bot_forbidden` (visible, but the action needs a right the
 * caller lacks), `400 bot_invalid`, `409 bot_exists` (create: the slug is
 * taken), `409 bot_is_default` (delete: the workspace default, with My Kortix
 * off), `403 bot_triggers_need_delete` (delete: it has triggers the caller may
 * not delete), `410 bot_route_retired`. With the flag off every route answers like
 * any flag-gated route (`requireFeatureFlag`).
 */
import { z } from 'zod';

import { BotRunStepSchema } from './multi-agent';
import { SPACE_TABS_MAX, TabIdSchema, TabRefSchema, TabTitleSchema, uniqueTabIds } from './tab-fields';

export const BOT_LIMITS = {
  name_chars: 80,
  description_chars: 500,
  instructions_chars: 20_000,
  inbox_title_chars: 200,
  inbox_body_chars: 10_000,
  inbox_options_max: 6,
  list_max: 200,
  /** Most connector slugs in `blocked_connectors`. */
  blocked_connectors_max: 128,
  /** Most member grants (`BotMember`) on one Bot. */
  members_max: 100,
  /** Most older sessions listed in `BotChat.previous_session_ids`. */
  previous_sessions_max: 20,
  /** Longest `Bot.last_message.text`. */
  last_message_chars: 160,
  /** Longest `BotMessage.text` a post may carry (`PostChatMessageBody.text`). */
  message_text_max: 20_000,
  /** Most messages one page of a chat's DM returns (`BotMessagesQuery.limit`). */
  messages_page_max: 200,
} as const;

/**
 * The memory layer key of a Bot (`/v1/projects/:id/memory/layers/:key/*`).
 * `bot`: `bot:<bot_id>`, the Bot-wide memory everyone who uses the Bot reads;
 * only people who can configure the Bot write it. `mine`: `bot:<bot_id>:me`,
 * the caller's private memory with the Bot; only the caller reads and writes it.
 * Clients read the keys from `Bot.memory_layer_keys` and never build them.
 */
export const BOT_MEMORY_LAYER_KEY_RE = /^bot:([0-9a-f-]{36})(:me)?$/i;

export function botMemoryLayerKey(botId: string, scope: 'bot' | 'mine'): string {
  return scope === 'bot' ? `bot:${botId}` : `bot:${botId}:me`;
}

/**
 * The memory layer key of an agent (`/v1/workspaces/:id/memory/layers/:key/*`):
 * `agent:<slug>`, the pages that agent reads and saves, shared by everyone who
 * uses it. The API answers it in `Bot.memory_layer_keys.bot`; clients never build it.
 */
export const AGENT_MEMORY_LAYER_KEY_RE = /^agent:([a-z0-9][a-z0-9_-]{0,127})$/;

export const agentMemoryLayerKey = (slug: string): string => `agent:${slug}`;

export const BotVisibilitySchema = z.enum(['private', 'workspace']);

/**
 * runtime_context key on a Bot chat session (v1): how the agent talks in a
 * one-to-one chat. The box adds it to the system prompt after the agent's own
 * prompt. Only the API writes it (a person cannot set a `kortix.` key).
 */
export const AGENT_CHAT_NOTE_CONTEXT_KEY = 'kortix.agent.chat_note';
/** Longest `AGENT_CHAT_NOTE_CONTEXT_KEY` value (one runtime_context value is at most 4,096 chars). */
export const AGENT_CHAT_NOTE_MAX = 4_000;

/**
 * Experimental capabilities a Bot may use. Each one also needs its workspace
 * flag: `vault` (agent_vault), `payments` (agent_payments), `browser`
 * (platinum_browser). Email and phone are channel features, not capabilities.
 */
export const BOT_CAPABILITIES = ['vault', 'payments', 'browser'] as const;
export const BotCapabilitySchema = z.enum(BOT_CAPABILITIES);
export type BotCapability = z.infer<typeof BotCapabilitySchema>;

/** The last message of the caller's chat with a Bot, for the sidebar row. */
export const BotLastMessageSchema = z.object({
  /** Plain text, at most `BOT_LIMITS.last_message_chars`. */
  text: z.string(),
  at: z.string(),
  from: z.enum(['bot', 'person']),
});
export type BotLastMessage = z.infer<typeof BotLastMessageSchema>;
export type BotVisibility = z.infer<typeof BotVisibilitySchema>;

/**
 * What the Bot is doing right now, derived from its runs and inbox:
 * - `idle`: no run in progress, nothing open in the inbox;
 * - `working`: at least one run in progress;
 * - `waiting`: an inbox item waits for a person;
 * - `archived`: the Bot is archived.
 */
export const BotStatusSchema = z.enum(['idle', 'working', 'waiting', 'archived']);
export type BotStatus = z.infer<typeof BotStatusSchema>;

/** The caller's rights on one Bot. */
export const BotAccessSchema = z.object({
  use: z.boolean(),
  configure: z.boolean(),
  share: z.boolean(),
});
export type BotAccess = z.infer<typeof BotAccessSchema>;

const reviewRule = z.object({
  mode: z.enum(['human', 'agent', 'automatic']),
  reviewer: z.string().trim().min(1).max(128).optional(),
  instructions: z.string().trim().max(4000).optional(),
}).strict();

export const AgentReviewPolicySchema = reviewRule.partial({ mode: true }).extend({
  workflows: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i), reviewRule)
    .refine((rules) => Object.keys(rules).length <= 50).optional(),
});

export const BOT_AVATAR_SHAPES = [
  'soft-pod', 'studio-pod', 'halo-crown', 'vinyl-neko', 'sprout-dome',
  'fluted-arch', 'faceted-gem', 'puffy-pillow', 'astro-helmet', 'wavy-toy',
  'jelly-frame', 'cloud-clover', 'crest-badge', 'stacked-totem', 'soft-diamond',
  'aero-capsule', 'bear-vinyl', 'aero-wings', 'crown-crest', 'hex-pill',
  'bunny-pod', 'fox-ears', 'dino-crest', 'owl-tuft', 'frog-dome',
  'retro-tv', 'pocket-egg', 'deep-diver', 'cozy-beanie', 'boombox-pod',
  'saturn-orb', 'crescent-moon', 'samurai-crest', 'star-plush', 'mecha-visor',
  'wave-lantern', 'lotus-bloom', 'acorn-cap', 'ribbon-bow', 'twin-antenna',
] as const;

export const BOT_AVATAR_FINISHES = ['ceramic', 'voxel', 'dither', 'metal', 'stealth', 'flat2d'] as const;
export const BOT_AVATAR_GRID_SIZES = [20, 24, 28, 32, 36] as const;
export const BOT_AVATAR_DISPLAY_MODES = ['eyes', 'icon'] as const;
export const BOT_AVATAR_EYE_STYLES = ['blocks', 'ovals', 'wink', 'happy', 'hearts', 'cat', 'visor', 'chill'] as const;
export const BOT_AVATAR_WORK_STYLES = ['scan', 'wave', 'bounce', 'sweep'] as const;
export const BOT_AVATAR_LED_PRESETS = ['cyan', 'amber', 'mint', 'rose', 'white', 'match'] as const;

const BOT_AVATAR_HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const BOT_AVATAR_ICON_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Sculptured Pixel Bot avatar customization stored in `kortix.yaml` (`agents.<slug>.avatar`). */
export const BotAvatarSchema = z.object({
  kind: z.literal('pixel-bot').optional(),
  shape: z.enum(BOT_AVATAR_SHAPES).optional(),
  color: z.string().regex(BOT_AVATAR_HEX_RE, 'a hex color').optional(),
  finish: z.enum(BOT_AVATAR_FINISHES).optional(),
  grid_size: z
    .union([
      z.literal(BOT_AVATAR_GRID_SIZES[0]),
      z.literal(BOT_AVATAR_GRID_SIZES[1]),
      z.literal(BOT_AVATAR_GRID_SIZES[2]),
      z.literal(BOT_AVATAR_GRID_SIZES[3]),
      z.literal(BOT_AVATAR_GRID_SIZES[4]),
    ])
    .optional(),
  led_color: z
    .union([z.enum(BOT_AVATAR_LED_PRESETS), z.string().regex(BOT_AVATAR_HEX_RE, 'a hex color')])
    .optional(),
  display_mode: z.enum(BOT_AVATAR_DISPLAY_MODES).optional(),
  eye_style: z.enum(BOT_AVATAR_EYE_STYLES).optional(),
  work_style: z.enum(BOT_AVATAR_WORK_STYLES).optional(),
  icon_name: z.string().regex(BOT_AVATAR_ICON_NAME_RE, 'an icon name').optional(),
});
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

/**
 * What an Agent page's tab shows, after Chat. Chat is not a kind: it is
 * always the first tab and is never stored. `ref` names the target: an
 * artifact id (`artifact`), an App id or slug (`app`), a goal id (`goal`), a
 * session id (`session`: its chat, `terminal`: its shell, `browser`: its
 * preview browser), or one of {@link BOT_TAB_PAGES} (`page`).
 */
export const BOT_TAB_KINDS = ['artifact', 'app', 'goal', 'session', 'terminal', 'browser', 'page'] as const;
/** The sections of the Agent's panel a `page` tab opens. */
export const BOT_TAB_PAGES = ['drive', 'review', 'skills', 'triggers', 'connectors', 'artifacts', 'apps', 'goals'] as const;

/**
 * One stored tab of an Agent page (`agent_profiles.tabs`): the same shape as
 * a channel's tab (`SpaceTabSchema`), with the Agent page's own kinds. Every
 * member who opens the Agent sees the same tabs.
 */
export const BotTabSchema = z
  .object({
    /** Stable: the client's key for the tab. 1–64 of `A-Za-z0-9_-`. */
    id: TabIdSchema,
    title: TabTitleSchema,
    kind: z.enum(BOT_TAB_KINDS),
    ref: TabRefSchema,
  })
  .strict()
  .superRefine((tab, ctx) => {
    if (tab.kind === 'page' && !(BOT_TAB_PAGES as readonly string[]).includes(tab.ref)) {
      ctx.addIssue({ code: 'custom', path: ['ref'], message: `A page tab names one of: ${BOT_TAB_PAGES.join(', ')}.` });
    }
  });
export type BotTab = z.infer<typeof BotTabSchema>;

/**
 * `PUT /workspaces/:id/bots/:botId/tabs`: the whole ordered list, replacing
 * the stored one (add, remove, rename and reorder in one call). Ids are
 * unique, and so is each target (`kind` + `ref`).
 */
export const BotTabsInputSchema = z
  .object({
    tabs: z
      .array(BotTabSchema)
      .max(SPACE_TABS_MAX)
      .superRefine(uniqueTabIds)
      .superRefine((tabs, ctx) => {
        const seen = new Set<string>();
        tabs.forEach((tab, index) => {
          const target = `${tab.kind}:${tab.ref}`;
          if (seen.has(target)) ctx.addIssue({ code: 'custom', path: [index, 'ref'], message: `The ${tab.kind} "${tab.ref}" is in the list twice.` });
          seen.add(target);
        });
      }),
  })
  .strict();
export type BotTabsInput = z.infer<typeof BotTabsInputSchema>;

/** `DELETE /workspaces/:id/bots/:botId`. */
export const BotDeleteResponseSchema = z.object({
  bot_id: z.string(),
  /** The slugs of the kortix.yaml triggers that started the agent and went with it. */
  removed_triggers: z.array(z.string()),
});
export type BotDeleteResponse = z.infer<typeof BotDeleteResponseSchema>;

/** `GET` and `PUT /workspaces/:id/bots/:botId/tabs`. */
export const BotTabsResponseSchema = z.object({
  bot_id: z.string(),
  /** The tabs after Chat, in order. */
  tabs: z.array(BotTabSchema),
  /** The caller may replace them: a person who may configure the Agent, or the Agent's own session. */
  can_edit: z.boolean(),
});
export type BotTabsResponse = z.infer<typeof BotTabsResponseSchema>;

/** What one person's saved arrangement of the Agents list may hold. */
export const BOT_LAYOUT_LIMITS = {
  sections: 100,
  nameLength: 100,
  idLength: 128,
  /** Agents in one section, or in one pin list. */
  agents: 500,
  /** The whole arrangement as JSON, in characters. */
  jsonLength: 48_000,
} as const;

/** Postgres `jsonb` refuses U+0000 and a lone surrogate. */
const storableText = (value: string) => !/[\u0000\p{Cs}]/u.test(value);
const layoutText = (max: number) => z.string().max(max).refine(storableText, 'Holds a character that cannot be stored.');
const layoutAgents = z
  .array(layoutText(BOT_LAYOUT_LIMITS.idLength).min(1))
  .max(BOT_LAYOUT_LIMITS.agents);

/** One section: its name and the Agents filed in it. The section `top` has no name: its Agents list above every heading. */
export const BotLayoutSectionSchema = z
  .object({
    id: layoutText(BOT_LAYOUT_LIMITS.idLength).min(1),
    name: layoutText(BOT_LAYOUT_LIMITS.nameLength),
    agents: layoutAgents,
  })
  .strict();
export type BotLayoutSection = z.infer<typeof BotLayoutSectionSchema>;

/**
 * One person's arrangement of the Agents list in one workspace: the sections
 * in order, and the pinned Agents. A slug that names no Agent any more is
 * kept and draws nowhere. Whether a section is folded stays on the device.
 */
export const BotLayoutSchema = z
  .object({
    sections: z.array(BotLayoutSectionSchema).max(BOT_LAYOUT_LIMITS.sections),
    pins: z
      .object({
        /** Listed first in the Agents list. */
        top: layoutAgents,
        /** Shown as their own button on the icon rail. */
        rail: layoutAgents,
      })
      .strict(),
  })
  .strict()
  .refine((layout) => JSON.stringify(layout).length <= BOT_LAYOUT_LIMITS.jsonLength, 'The arrangement is too large.');
export type BotLayout = z.infer<typeof BotLayoutSchema>;

/** `GET` and `PUT /workspaces/:id/bot-layout`: null when the person saved none. */
export const BotLayoutResponseSchema = z.object({
  layout: BotLayoutSchema.nullable(),
  updated_at: z.string().nullable(),
});
export type BotLayoutResponse = z.infer<typeof BotLayoutResponseSchema>;

export const BotSchema = z.object({
  review_policy: AgentReviewPolicySchema.optional(),
  bot_id: z.string(),
  project_id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Standing instructions a person wrote. The Bot's own learned memory lives in Drive (`memory_paths`). */
  instructions: z.string(),
  /**
   * v1: true only when the Bot's prompt file could not be read. `instructions`
   * is then a blank stand-in, and a PATCH that sets `instructions` answers
   * `409 bot_prompt_unreadable`. Absent or false: `instructions` is the prompt.
   */
  instructions_unavailable: z.boolean().optional(),
  /** The Agent this Bot runs on; null = the project default agent. */
  agent_name: z.string().nullable(),
  owner_user_id: z.string(),
  visibility: BotVisibilitySchema,
  status: BotStatusSchema,
  /** Drive folders. `bot`: shared with everyone who can use the Bot. `mine`: private to the caller. */
  memory_paths: z.object({ bot: z.string(), mine: z.string() }),
  /** The memory layer keys of the same two folders, for the memory routes (`botMemoryLayerKey`). */
  memory_layer_keys: z.object({ bot: z.string(), mine: z.string() }),
  /**
   * Connector slugs the Bot's sessions may not use. Empty: every connector its
   * agent may use. A change applies to the Bot's open chats and to every
   * session it starts after the change; the agent's own grant never changes.
   */
  blocked_connectors: z.array(z.string()),
  /** Open inbox items the caller can see. */
  open_inbox_count: z.number().int().nonnegative(),
  access: BotAccessSchema,
  created_at: z.string(),
  updated_at: z.string(),
  archived_at: z.string().nullable(),
  // ── v1 (Bots = Agents). Optional on the wire type so older readers keep compiling; the v1 API always sends them. ──
  /** The agent's color from kortix.yaml, for its mark. */
  color: z.string().nullable().optional(),
  /** The agent's Sculptured Pixel Bot avatar customization from kortix.yaml. */
  avatar: BotAvatarSchema.nullable().optional(),
  /** My Kortix: the platform's own agent, listed first, not editable. */
  builtin: z.boolean().optional(),
  /** The caller created it as a Personal Bot. */
  personal: z.boolean().optional(),
  /** The last message of the caller's chat with it; null before the first one. */
  last_message: BotLastMessageSchema.nullable().optional(),
  /** The Bot wrote after the caller last read the chat. */
  unread: z.boolean().optional(),
  /** The current session of the caller's chat with it (`BotChat.session_id`); null before the first open, or when the request's credential may not open it. */
  chat_session_id: z.string().nullable().optional(),
  /** Open "needs you" items from this Bot's sessions that the caller may decide. */
  needs_you_count: z.number().int().nonnegative().optional(),
  /** Working sessions of the caller's chat that are still running. */
  working_count: z.number().int().nonnegative().optional(),
  /** What it works on now for the caller; null while it rests. `step` null and both numbers 0: the work has no plan. */
  current_work: z.object({ session_id: z.string(), step: z.string().nullable(), step_number: z.number().int().nonnegative(), steps_total: z.number().int().nonnegative(), started_at: z.string() }).nullable().optional(),
  /** Working sessions of the caller's chat, running or finished in the last 30 days. */
  sessions_count: z.number().int().nonnegative().optional(),
  /** The Bot's own Drive folder (`/Agents/<slug>`) mounts at `/drives/agent` in its sessions. */
  drive_enabled: z.boolean().optional(),
  /** The Drive path of that folder. */
  drive_path: z.string().optional(),
  /** The capabilities the Bot may use now: its own list, or every capability whose workspace flag is on when it has none. */
  capabilities: z.array(BotCapabilitySchema).optional(),
  /** The Bot has its own capability list (false: it follows the workspace flags). */
  capabilities_limited: z.boolean().optional(),
  /** The agent's model pin from kortix.yaml; null = the workspace default. */
  model: z.string().nullable().optional(),
  /** The Agent page's tabs after Chat, in order, the same for every member (`PUT …/bots/:botId/tabs`). */
  tabs: z.array(BotTabSchema).optional(),
});
export type Bot = z.infer<typeof BotSchema>;

export const BotListResponseSchema = z.object({ bots: z.array(BotSchema) });
export type BotListResponse = z.infer<typeof BotListResponseSchema>;

export const BotCreateInputSchema = z.object({
  name: z.string().trim().min(1).max(BOT_LIMITS.name_chars),
  description: z.string().max(BOT_LIMITS.description_chars).optional(),
  instructions: z.string().max(BOT_LIMITS.instructions_chars).optional(),
  agent_name: z.string().min(1).nullable().optional(),
  visibility: BotVisibilitySchema.optional(),
  /** v1: the agent's color. */
  color: z.string().max(32).nullable().optional(),
  /** v1: the agent's Sculptured Pixel Bot avatar customization. */
  avatar: BotAvatarSchema.nullable().optional(),
  /** v1: the agent's model pin; null = the workspace default. */
  model: z.string().max(200).nullable().optional(),
});
export type BotCreateInput = z.infer<typeof BotCreateInputSchema>;

const ConnectorSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/, 'a connector slug');

export const BotUpdateInputSchema = BotCreateInputSchema.partial().extend({
  review_policy: AgentReviewPolicySchema.optional(),
  /** The full new list (replaces the old one). Needs `configure`. */
  blocked_connectors: z.array(ConnectorSlugSchema).max(BOT_LIMITS.blocked_connectors_max).optional(),
  /** v1: mount the Bot's own Drive folder in its sessions. Needs `configure`. */
  drive_enabled: z.boolean().optional(),
  /** v1: the full new capability list (replaces the old one). Needs `configure`. */
  capabilities: z.array(BotCapabilitySchema).max(BOT_CAPABILITIES.length).optional(),
});
export type BotUpdateInput = z.infer<typeof BotUpdateInputSchema>;

/**
 * The caller's one-to-one chat with a Bot. `POST .../bots/:botId/chat` gets or
 * creates it and returns the session to open with `useSession`.
 */
/** A session working on one thread of a chat. */
export const BotChatWorkerSchema = z.object({
  run_id: z.string().uuid(),
  session_id: z.string(),
  /** The thread it works on: its root message. */
  thread_root_id: z.string().uuid(),
  status: z.enum(['running', 'done', 'failed']),
  /** `running`, and no model works yet: its computer boots or its prompt is on the way. Absent otherwise and from an older server. */
  starting: z.boolean().optional(),
  /** ISO 8601. */
  created_at: z.string(),
  /** ISO 8601: when its last turn ended. Absent while it runs and from an older server. */
  finished_at: z.string().optional(),
  /** The plan of its current or last answer, in order. Absent: it wrote none, or an older server. */
  steps: z.array(BotRunStepSchema).optional(),
});
export type BotChatWorker = z.infer<typeof BotChatWorkerSchema>;

export const BotChatSchema = z.object({
  bot_id: z.string(),
  /**
   * @deprecated With `?threads=1` the chat has no session of its own: each
   * thread has its worker (`workers`), and this is the newest worker's session
   * (or the chat's session from before threads), `''` when there is none yet.
   * Without it (a client from before threads): the chat's one session, which
   * the client prompts itself.
   */
  session_id: z.string(),
  /** @deprecated Always 1 with `?threads=1`; without it, +1 each time the chat's session is replaced. */
  generation: z.number().int().positive(),
  /** @deprecated The chat's earlier sessions (with `?threads=1`: from before threads), newest first; read-only history. */
  previous_session_ids: z.array(z.string()),
  /** The chat's id (`BotMessage.chat_id`). Sent with `?threads=1`; absent without it and from an older server. */
  chat_id: z.string().uuid().optional(),
  /**
   * The sessions working on the chat's threads: every running one, then the newest finished ones.
   * Sent with `?threads=1`; absent without it and from an older server (a client then uses `session_id`).
   */
  workers: z.array(BotChatWorkerSchema).optional(),
  /**
   * The threads (their root messages) that wait for a worker to start, the first in line first: each
   * is in no `workers` row yet. Sent with `?threads=1`; absent without it and from an older server.
   */
  waiting_thread_root_ids: z.array(z.string().uuid()).optional(),
  /** People in the chat. v1: always 1 (a one-to-one chat). */
  member_count: z.number().int().nonnegative(),
});
export type BotChat = z.infer<typeof BotChatSchema>;

/**
 * One grant to use a private Bot: a person (`member`, a user id) or an IAM
 * group (`group`, a group id). Owner and admins manage grants (`share`).
 */
export const BotMemberSchema = z.object({
  principal_type: z.enum(['member', 'group']),
  principal_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotMember = z.infer<typeof BotMemberSchema>;

export const BotMemberListResponseSchema = z.object({ members: z.array(BotMemberSchema) });
export type BotMemberListResponse = z.infer<typeof BotMemberListResponseSchema>;

export const BotRunTriggerSchema = z.enum(['chat', 'channel', 'child', 'schedule']);
export type BotRunTrigger = z.infer<typeof BotRunTriggerSchema>;

export const BotRunStatusSchema = z.enum(['running', 'done', 'failed']);
export type BotRunStatus = z.infer<typeof BotRunStatusSchema>;

/** One run = one session the Bot owns. The audit trail: who asked, what started it, where. */
// A Bot task's plan lives with the multi-agent contract: kortixd's `update_plan` imports it from there.
export {
  BOT_RUN_STEP_TITLE_MAX,
  BOT_RUN_STEPS_MAX,
  BotRunPlanBodySchema,
  BotRunStepSchema,
  BotRunStepStatusSchema,
  type BotRunPlanBody,
  type BotRunStep,
  type BotRunStepStatus,
} from './multi-agent';
export const BotRunSchema = z.object({
  run_id: z.string(),
  bot_id: z.string(),
  session_id: z.string(),
  parent_session_id: z.string().nullable(),
  trigger: BotRunTriggerSchema,
  /** The person whose request started the run; null for a schedule. */
  requested_by_user_id: z.string().nullable(),
  /** Channel the run belongs to; null for a private chat. */
  space_id: z.string().nullable(),
  title: z.string(),
  status: BotRunStatusSchema,
  created_at: z.string(),
  finished_at: z.string().nullable(),
  /** The task's plan as its session last wrote it; empty until it writes one. */
  steps: z.array(BotRunStepSchema),
});
export type BotRun = z.infer<typeof BotRunSchema>;

export const BotRunListResponseSchema = z.object({ runs: z.array(BotRunSchema) });
export type BotRunListResponse = z.infer<typeof BotRunListResponseSchema>;

/**
 * "Needs you": what the Bot asks a person to do.
 * - `decision`: pick one of `options`; `recommended` is the Bot's pick;
 * - `review`: look at a result (a PR, a file, a link) and accept or reject it;
 * - `permission`: allow an action the Bot may not take on its own;
 * - `report`: an FYI; resolving it only marks it read.
 */
export const BotInboxKindSchema = z.enum(['decision', 'review', 'permission', 'report']);
export type BotInboxKind = z.infer<typeof BotInboxKindSchema>;

export const BotInboxStatusSchema = z.enum(['open', 'resolved']);
export type BotInboxStatus = z.infer<typeof BotInboxStatusSchema>;

export const BotInboxItemSchema = z.object({
  item_id: z.string(),
  bot_id: z.string(),
  kind: BotInboxKindSchema,
  title: z.string(),
  body: z.string(),
  options: z.array(z.string()),
  recommended: z.string().nullable(),
  /** A link to the result under review (PR, file path, URL); null when none. */
  link: z.string().nullable(),
  /** The session that raised it; the answer goes back there. */
  session_id: z.string(),
  /** The person the item is for; null = anyone with `use` on the Bot (channel work). */
  for_user_id: z.string().nullable(),
  space_id: z.string().nullable(),
  status: BotInboxStatusSchema,
  answer: z.string().nullable(),
  answered_by_user_id: z.string().nullable(),
  created_at: z.string(),
  resolved_at: z.string().nullable(),
});
export type BotInboxItem = z.infer<typeof BotInboxItemSchema>;

export const BotInboxListResponseSchema = z.object({ items: z.array(BotInboxItemSchema) });
export type BotInboxListResponse = z.infer<typeof BotInboxListResponseSchema>;

/** Raised by a Bot session (agent session credential only). */
export const BotInboxCreateInputSchema = z.object({
  kind: BotInboxKindSchema,
  title: z.string().trim().min(1).max(BOT_LIMITS.inbox_title_chars),
  body: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
  options: z.array(z.string().min(1)).max(BOT_LIMITS.inbox_options_max).optional(),
  recommended: z.string().nullable().optional(),
  link: z.string().nullable().optional(),
});
export type BotInboxCreateInput = z.infer<typeof BotInboxCreateInputSchema>;

/** A person answers. The answer is delivered to `session_id` as a message. */
export const BotInboxResolveInputSchema = z.object({
  answer: z.string().max(BOT_LIMITS.inbox_body_chars).optional(),
});
export type BotInboxResolveInput = z.infer<typeof BotInboxResolveInputSchema>;

/** A Bot's membership in a Channel (space). */
export const BotChannelSchema = z.object({
  bot_id: z.string(),
  space_id: z.string(),
  added_by_user_id: z.string(),
  created_at: z.string(),
});
export type BotChannel = z.infer<typeof BotChannelSchema>;

export const BotChannelListResponseSchema = z.object({ channels: z.array(BotChannelSchema) });
export type BotChannelListResponse = z.infer<typeof BotChannelListResponseSchema>;

/** iMessage pairing limits. A code is single use. */
export const BOT_IMESSAGE_LIMITS = {
  /** Characters in a pairing code (no 0, O, 1, I, L). */
  code_chars: 6,
  /** Minutes a pairing code stays valid. */
  code_ttl_minutes: 15,
  /** Most live (unused, unexpired) codes per person per Bot; a new code expires the oldest. */
  live_codes_max: 3,
} as const;

/**
 * A pairing code for the caller and one Bot. The person texts
 * `Connect to <Bot name>: <code>` to `line_handle` from their phone.
 * `sms_url` opens Messages with that text filled in; `qr_url` encodes the same link.
 */
export const BotImessagePairingSchema = z.object({
  code: z.string(),
  expires_at: z.string(),
  sms_url: z.string(),
  qr_url: z.string(),
  /** The Kortix iMessage line: a phone number (E.164) or an Apple ID email. */
  line_handle: z.string(),
});
export type BotImessagePairing = z.infer<typeof BotImessagePairingSchema>;

/** One phone number (or Apple ID email) paired with a Bot. Texts from it prompt the Bot's chat as `user_id`. */
export const BotImessageHandleSchema = z.object({
  /** Normalized: E.164 (`+15551230001`) or a lowercase email. */
  handle: z.string(),
  bot_id: z.string(),
  user_id: z.string(),
  created_at: z.string(),
  last_message_at: z.string().nullable(),
});
export type BotImessageHandle = z.infer<typeof BotImessageHandleSchema>;

/**
 * The caller's paired numbers. `available` is false when the server has no
 * iMessage provider: then `handles` is empty and pairing answers
 * `404 imessage_unavailable`.
 */
export const BotImessageHandleListResponseSchema = z.object({ available: z.boolean(), handles: z.array(BotImessageHandleSchema) });
export type BotImessageHandleListResponse = z.infer<typeof BotImessageHandleListResponseSchema>;

/**
 * Routes (all under `/v1/projects/:projectId`):
 * - `GET    /bots`                               → BotListResponse (Bots the caller can use; `?archived=1` adds archived ones the caller can configure)
 * - `POST   /bots`                               → Bot (201)
 * - `GET    /bots/:botId`                        → Bot
 * - `PATCH  /bots/:botId`                        → Bot (configure; `visibility` needs share)
 * - `POST   /bots/:botId/archive`                → Bot (configure)
 * - `POST   /bots/:botId/unarchive`              → Bot (configure)
 * - `POST   /bots/:botId/chat`                   → BotChat (use)
 * - `GET    /bots/:botId/runs`                   → BotRunListResponse (use: own + channel runs; configure: all)
 * - `GET    /bots/:botId/inbox`                  → BotInboxListResponse (`?status=open|resolved`)
 * - `POST   /bots/:botId/inbox`                  → BotInboxItem (201; the Bot's own session only)
 * - `POST   /bots/:botId/inbox/:itemId/resolve`  → BotInboxItem
 * - `GET    /bots/:botId/channels`               → BotChannelListResponse
 * - `PUT    /bots/:botId/channels/:spaceId`      → BotChannel (configure + member of the channel)
 * - `DELETE /bots/:botId/channels/:spaceId`      → 204 (configure)
 * - `GET    /bots/:botId/members`                → BotMemberListResponse (use or share)
 * - `PUT    /bots/:botId/members/:principalType/:principalId`    → BotMember (share; idempotent)
 * - `DELETE /bots/:botId/members/:principalType/:principalId`    → 204 (share, or the member themselves)
 * - `POST   /bots/:botId/imessage/pairing`                       → BotImessagePairing (201; use; 404 imessage_unavailable without a provider)
 * - `GET    /bots/:botId/imessage/handles`                       → BotImessageHandleListResponse (use; the caller's own numbers; `available`)
 * - `DELETE /bots/:botId/imessage/handles/:handle`               → 204 (the number's owner, or configure)
 */
export const BOT_ROUTES = {
  list: '/bots',
  create: '/bots',
  get: '/bots/:botId',
  update: '/bots/:botId',
  archive: '/bots/:botId/archive',
  unarchive: '/bots/:botId/unarchive',
  chat: '/bots/:botId/chat',
  runs: '/bots/:botId/runs',
  inbox: '/bots/:botId/inbox',
  inboxResolve: '/bots/:botId/inbox/:itemId/resolve',
  channels: '/bots/:botId/channels',
  channel: '/bots/:botId/channels/:spaceId',
  members: '/bots/:botId/members',
  member: '/bots/:botId/members/:principalType/:principalId',
  imessagePairing: '/bots/:botId/imessage/pairing',
  imessageHandles: '/bots/:botId/imessage/handles',
  imessageHandle: '/bots/:botId/imessage/handles/:handle',
  /** v1: mark the caller's chat with the Bot read. */
  read: '/bots/:botId/read',
  /** v1: the working sessions of all the caller's Bot chats (`BotRunListResponse`), newest first. */
  allRuns: '/bot-runs',
} as const;

/**
 * Bot tasks (v1, flag `kortix_v2_ux`): one unit of Bot work a person sees,
 * opens, replies to and closes. Every task belongs to one person's chat with
 * one Bot and is private to that person, also on a Team Bot.
 *
 * - Three paths create one: the quick-add field (`origin: person`), a
 *   background child the Bot starts from its chat (`origin: bot`), and an
 *   accepted suggestion (`origin: suggestion`, later).
 * - `state` is what is stored (`started`, `done`, `archived`; `suggested`
 *   later). `status` is derived on every read, first match wins:
 *   `archived`, `done`, `suggested`, `needs_you` (an open ask on the task
 *   session), `working` (its run is running), `scheduled` (an active reminder
 *   on the task session; `next_at`), `failed`, `ready_for_review`.
 * - Only the person closes a task (`done`, `archived`). A reply to a done task
 *   re-opens it.
 * - A task's child session (`session_id`) is also its reply thread.
 *
 * Errors: `404 bot_task_not_found` (no such task, or another person's),
 * `409 bot_task_exists` (`task_id` names a task of another chat),
 * `409 bot_suggestion_limit` (the chat holds `suggestions_max` suggestions),
 * `400 bot_invalid`, `404 bot_not_found`, `403 bot_forbidden`.
 *
 * A suggestion is a task the Bot proposes and has not started: `state: suggested`,
 * `origin: suggestion`, no session. The Bot records it from its chat (`kortix board suggest`).
 * The person starts it (`PATCH { state: started }`: its session is created then) or
 * dismisses it (`PATCH { state: archived }`); `PATCH { state: suggested }` undoes a dismissal.
 */
export const BOT_TASK_LIMITS = {
  title_chars: 200,
  brief_chars: 8_000,
  /** Longest `BotTask.summary`: the first sentence of the report. */
  summary_chars: 160,
  list_max: 200,
  /** The `done` view lists tasks closed in the last this-many days. */
  done_days: 30,
  /** The most suggestions one chat holds: a new one is `409 bot_suggestion_limit` until the person starts or dismisses one. */
  suggestions_max: 10,
} as const;

/** The status a person sees, derived on read. */
export const BotTaskStatusSchema = z.enum(['suggested', 'needs_you', 'working', 'scheduled', 'failed', 'ready_for_review', 'done', 'archived']);
export type BotTaskStatus = z.infer<typeof BotTaskStatusSchema>;

/** The stored state: only the person's decisions. */
export const BotTaskStateSchema = z.enum(['suggested', 'started', 'done', 'archived']);
export type BotTaskState = z.infer<typeof BotTaskStateSchema>;

export const BotTaskOriginSchema = z.enum(['person', 'bot', 'suggestion']);
export type BotTaskOrigin = z.infer<typeof BotTaskOriginSchema>;

/**
 * `GET /bot-tasks?view=`: `open` (started, not done or archived), `scheduled` (with the chat reminders),
 * `done` (last 30 days), `suggested` (the Bot's suggestions the person has not started or dismissed).
 */
export const BotTaskViewSchema = z.enum(['open', 'scheduled', 'done', 'suggested']);
export type BotTaskView = z.infer<typeof BotTaskViewSchema>;

/** A file the task's report names. */
export const BotTaskOutputSchema = z.object({ path: z.string(), kind: z.string() });
export type BotTaskOutput = z.infer<typeof BotTaskOutputSchema>;

/** An active reminder on a task session (or, as a `kind: reminder` row, on a chat session). */
export const BotTaskReminderSchema = z.object({
  reminder_id: z.string(),
  session_id: z.string(),
  /** The next fire; null for a reminder that waits on no clock. */
  next_at: z.string().nullable(),
  recurring: z.boolean(),
});
export type BotTaskReminder = z.infer<typeof BotTaskReminderSchema>;

export const BotTaskSchema = z.object({
  /**
   * `task`: a row of the task table. `reminder`: a reminder the Bot chat session holds itself, an
   * active one in `view=scheduled` and a one-shot that fired (`status: done`, `done_at` its fire)
   * in `view=done`; `task_id` is the reminder id and it takes no PATCH.
   */
  kind: z.enum(['task', 'reminder']),
  task_id: z.string(),
  /** The Bot (agent slug). */
  bot_id: z.string(),
  title: z.string(),
  brief: z.string(),
  state: BotTaskStateSchema,
  origin: BotTaskOriginSchema,
  status: BotTaskStatusSchema,
  /** The task's child session, also its reply thread; null until its session exists. */
  session_id: z.string().nullable(),
  run_id: z.string().nullable(),
  /** The title of the step in progress (else the first pending one); null without a plan. */
  current_step: z.string().nullable(),
  steps: z.array(BotRunStepSchema),
  /** The first sentence of the report, at most `BOT_TASK_LIMITS.summary_chars`; null without one. */
  summary: z.string().nullable(),
  /** The next fire of the earliest active reminder on the task session; null without one. */
  next_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  started_at: z.string().nullable(),
  done_at: z.string().nullable(),
  archived_at: z.string().nullable(),
});
export type BotTask = z.infer<typeof BotTaskSchema>;

/** `GET /bot-tasks/:taskId`: the task with its full report, outputs, active reminders and open asks. */
export const BotTaskDetailSchema = BotTaskSchema.extend({
  report: z.string().nullable(),
  outputs: z.array(BotTaskOutputSchema),
  reminders: z.array(BotTaskReminderSchema),
  /** Ids of the open asks on the task session (`GET /sessions/:id/asks` reads them). */
  open_ask_ids: z.array(z.string()),
});
export type BotTaskDetail = z.infer<typeof BotTaskDetailSchema>;

/**
 * The caller's open tasks by status, across every view and Bot filter of the request's `bot`: the
 * {@link BOT_TASK_LIMITS.list_max} most recently updated open tasks, the same ones `view=open` lists.
 * The sidebar Tasks count is `needs_you + ready`.
 */
export const BotTaskCountsSchema = z.object({
  needs_you: z.number().int().nonnegative(),
  ready: z.number().int().nonnegative(),
  working: z.number().int().nonnegative(),
  scheduled: z.number().int().nonnegative(),
  /** The suggestions the person has not started or dismissed (`view=suggested`). Absent from an older server: read it as 0. */
  suggested: z.number().int().nonnegative().optional(),
});
export type BotTaskCounts = z.infer<typeof BotTaskCountsSchema>;

export const BotTaskListResponseSchema = z.object({ tasks: z.array(BotTaskSchema), counts: BotTaskCountsSchema });
export type BotTaskListResponse = z.infer<typeof BotTaskListResponseSchema>;

export const BotTaskCreateInputSchema = z.object({
  /** Generated by the client: a retried create with the same id returns the same task. */
  task_id: z.string().uuid(),
  title: z.string().trim().min(1).max(BOT_TASK_LIMITS.title_chars),
  /** The person's full text when it is longer than the title. */
  brief: z.string().max(BOT_TASK_LIMITS.brief_chars).optional(),
  /** Not taken yet: a non-empty list is `400 bot_invalid`. */
  attachment_ids: z.array(z.string()).max(0).optional(),
});
export type BotTaskCreateInput = z.infer<typeof BotTaskCreateInputSchema>;

/** At least one of `title` and `state`; an empty body is `400 bot_invalid`. */
export const BotTaskUpdateInputSchema = z.object({
  title: z.string().trim().min(1).max(BOT_TASK_LIMITS.title_chars).optional(),
  /**
   * `done` / `archived` close it (and cancel its session's active reminders); `started` re-opens it without a new turn.
   * On a suggestion: `started` starts it (its session is created),
   * `archived` dismisses it, `done` is `400 bot_invalid`.
   * `suggested` undoes a dismissal: only a task of origin `suggestion` that is `archived` and was never started
   * (no session) returns to the suggestions. Any other task is `400 bot_invalid`; `409 bot_suggestion_limit` when
   * the chat already holds `BOT_TASK_LIMITS.suggestions_max` suggestions. A task that is a suggestion stays as it is.
   */
  state: z.enum(['started', 'done', 'archived', 'suggested']).optional(),
});
export type BotTaskUpdateInput = z.infer<typeof BotTaskUpdateInputSchema>;

/** `POST /sessions/:sessionId/chat-suggestions`: the Bot records one suggestion (`kortix board suggest`). */
export const BotSuggestionCreateInputSchema = z.object({
  /** Generated by the caller: a retry with the same id returns the same suggestion. It is the task id. */
  suggestion_id: z.string().uuid(),
  /** What the Bot will do, verb first. */
  title: z.string().trim().min(1).max(BOT_TASK_LIMITS.title_chars),
  /** One line of detail: why it matters now and where. The task's `brief`. */
  brief: z.string().max(BOT_TASK_LIMITS.brief_chars).optional(),
});
export type BotSuggestionCreateInput = z.infer<typeof BotSuggestionCreateInputSchema>;

/** `created`: false when the chat already held it (the same `suggestion_id`, or an open task with the same title). */
export const BotSuggestionCreateResponseSchema = z.object({ task: BotTaskSchema, created: z.boolean() });
export type BotSuggestionCreateResponse = z.infer<typeof BotSuggestionCreateResponseSchema>;

/**
 * `POST /bots/:botId/suggestions`. `apps`: the names of the connected apps the
 * Bot looks through (the workspace's connectors it holds with an account to run
 * as; Kortix's own connectors are not listed). `requested`: true when the
 * request is queued into the person's chat with the Bot (`202`). False with no
 * app (`200`): there is nothing to look through, and nothing is queued. `apps`
 * is also empty when the server could not read them: the request is then queued.
 */
export const BotSuggestionsRequestResponseSchema = z.object({ requested: z.boolean(), apps: z.array(z.string()) });
export type BotSuggestionsRequestResponse = z.infer<typeof BotSuggestionsRequestResponseSchema>;

/**
 * Routes (under `/v1/workspaces/:workspaceId`, flag `kortix_v2_ux`):
 * - `GET   /bot-tasks`               → BotTaskListResponse (`?bot=<slug>&view=open|scheduled|done|suggested&limit≤200`)
 * - `GET   /bot-tasks/:taskId`       → BotTaskDetail (the owner)
 * - `POST  /bots/:botId/tasks`       → BotTask (201; a person; idempotent on `task_id`)
 * - `PATCH /bot-tasks/:taskId`       → BotTask (the owner; starts or dismisses a suggestion, undoes a dismissal)
 * - `POST  /bots/:botId/suggestions` → BotSuggestionsRequestResponse (202; a person asks the Bot what it can do now)
 * - `POST  /sessions/:sessionId/chat-suggestions` → BotSuggestionCreateResponse (201 new, 200 already held; the chat
 *   session or one of its task sessions, with its own token; idempotent on `suggestion_id`)
 */
export const BOT_TASK_ROUTES = {
  list: '/bot-tasks',
  get: '/bot-tasks/:taskId',
  create: '/bots/:botId/tasks',
  update: '/bot-tasks/:taskId',
  requestSuggestions: '/bots/:botId/suggestions',
  suggest: '/sessions/:sessionId/chat-suggestions',
} as const;

/**
 * Bot chat messages (v1, flag `kortix_v2_ux`): the stored DM of one person's chat
 * with a Bot, apart from the sessions that do the work (Slack-CLI style).
 *
 * - A `person` message is stored when a prompt reaches the chat session (web,
 *   mobile and CLI alike), idempotent on the prompt's own message id.
 * - An `agent` message is a post the agent writes for the person (`cli`,
 *   `kortix board post` from the chat session or one of its task sessions): the
 *   outcome in words, with the files, artifacts or ```openui blocks that show
 *   it. What a session writes as its own text is not a message.
 * - `auto` is the safety net: a turn a person asked for that ended well with no
 *   post gets its last text as one message. A turn that posted gets nothing
 *   more. A task session never auto-posts.
 * - `seq` orders one chat, from 1. A page is the newest messages before
 *   `before`, returned oldest first.
 *
 * Errors: `404 bot_not_found` (the flag is off, no such chat, or a session that
 * is not the chat session or one of its runs), `400 bot_invalid`.
 */
export const BOT_MESSAGE_AUTHORS = ['person', 'agent'] as const;
export const BotMessageAuthorSchema = z.enum(BOT_MESSAGE_AUTHORS);
export type BotMessageAuthor = z.infer<typeof BotMessageAuthorSchema>;

/**
 * `person`: a message the person sent. `cli`: `kortix board post`. `auto`: the
 * last text of a turn that posted nothing. `notice`: an outcome the agent could
 * not report itself (its work could not start, failed, or was stopped); the UI
 * shows it as a quiet error row.
 */
export const BOT_MESSAGE_SOURCES = ['person', 'cli', 'auto', 'notice'] as const;
export const BotMessageSourceSchema = z.enum(BOT_MESSAGE_SOURCES);
export type BotMessageSource = z.infer<typeof BotMessageSourceSchema>;

/**
 * A Kortix artifact a chat message hands over. The client reads its title,
 * kind and preview from the artifact itself; `url` opens it.
 */
export const BotMessageArtifactSchema = z.object({
  artifact_id: z.string().uuid(),
  /** `/workspaces/<project_id>/artifacts/<artifact_id>`. */
  url: z.string(),
});
export type BotMessageArtifact = z.infer<typeof BotMessageArtifactSchema>;

/**
 * What an agent's message came from, when that is not the person's message
 * above it. `task`: the report of work it ran in the background. `suggestions`:
 * the person asked what it can do. `reminder`, `trigger`, `channel` and
 * `change_request`: what woke it.
 */
export const BOT_MESSAGE_ORIGIN_KINDS = ['task', 'suggestions', 'reminder', 'trigger', 'channel', 'change_request'] as const;
export const BotMessageOriginSchema = z.object({
  kind: z.enum(BOT_MESSAGE_ORIGIN_KINDS),
  /** The task's id, the trigger's slug, the channel (`slack`, `email`, …) or the change request's id. */
  id: z.string().nullable(),
  /** The task's title, the first words of the reminder, the trigger's slug, the channel's place (`#general`, an email's subject) or sender, or the change request's number. */
  label: z.string().nullable(),
  /** What fires a `trigger`: `cron`, `webhook`, `monitor`, `event`, `app`, `log`, `change_request` or `manual`. Optional on the wire. */
  trigger_type: z.string().nullable().optional(),
});
export type BotMessageOrigin = z.infer<typeof BotMessageOriginSchema>;

export const BotMessageSchema = z.object({
  message_id: z.string().uuid(),
  chat_id: z.string().uuid(),
  /** The message's place in its chat, from 1. */
  seq: z.number().int().min(1),
  author: BotMessageAuthorSchema,
  /** The person who wrote a `person` message; null for an `agent` message. */
  user_id: z.string().uuid().nullable(),
  /** The session the message reached (person) or came from (agent); null when none. */
  session_id: z.string().nullable(),
  /** The chat run of that session; null when it has none. */
  run_id: z.string().uuid().nullable(),
  /** The task whose session posted it; null when none. */
  task_id: z.string().uuid().nullable(),
  /**
   * The thread the message belongs to: the `message_id` of its root. Null for
   * a top-level message, which is itself a thread root. Optional on the wire
   * so older readers keep compiling; the API always sends it.
   */
  thread_root_id: z.string().uuid().nullable().optional(),
  /**
   * In a channel (`board.ts`): the agent a person addressed (person rows) or the
   * agent that wrote it (agent rows). In a 1:1 chat: the chat's agent on agent rows, null on
   * person rows. Optional on the wire.
   */
  agent_name: z.string().nullable().optional(),
  /** Markdown. */
  text: z.string(),
  /** Files the message carries (paths in the session's workspace). */
  files: z.array(z.object({ path: z.string(), kind: z.string() })),
  /**
   * Kortix artifacts the message hands over (a deck, doc, sheet or page),
   * oldest first. A client shows each as a live preview that opens the
   * artifact. Optional on the wire so older readers keep compiling; the API
   * always sends it.
   */
  artifacts: z.array(BotMessageArtifactSchema).optional(),
  source: BotMessageSourceSchema,
  /** Sent in a page of messages, on agent messages; null: it answers the person, or its origin is not known. Optional on the wire. */
  origin: BotMessageOriginSchema.nullable().optional(),
  /** ISO 8601. */
  created_at: z.string(),
});
export type BotMessage = z.infer<typeof BotMessageSchema>;

export const BotMessagesResponseSchema = z.object({
  /** Oldest first. */
  messages: z.array(BotMessageSchema),
  /** Older messages exist: ask again with `before` = the first message's `seq`. */
  has_more: z.boolean(),
});
export type BotMessagesResponse = z.infer<typeof BotMessagesResponseSchema>;

/** The query of both list routes. Query values arrive as strings and are coerced. */
export const BotMessagesQuerySchema = z.object({
  /** Only messages with a lower `seq` (exclusive). Absent: the newest page. */
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(BOT_LIMITS.messages_page_max).default(50),
  /** Only messages whose text contains this, case-insensitive. */
  q: z.string().max(200).optional(),
  /** Only one thread: its root and its replies. */
  thread_root_id: z.string().uuid().optional(),
});
export type BotMessagesQuery = z.infer<typeof BotMessagesQuerySchema>;

/**
 * A post from a Bot session (`kortix board post`): the outcome message, with
 * the outcome itself as files, artifacts, or ```openui blocks in the text.
 */
export const PostChatMessageBodySchema = z.object({
  /**
   * Markdown for the person, the outcome first. It may hold ```openui blocks
   * (`@kortix/sdk/genui`) after at least one line of words; a block that does
   * not render as written answers `400 bot_invalid` with the reason.
   */
  text: z.string().min(1).max(BOT_LIMITS.message_text_max),
  /** Files to attach, as paths in the posting session's workspace. */
  files: z.array(z.object({ path: z.string() })).max(10).optional(),
  /**
   * Kortix artifacts to hand over, each as its id or its URL
   * (`kortix board post --artifact`). The poster must be able to read each one.
   */
  artifacts: z.array(z.string().min(1).max(1_024)).max(10).optional(),
  /** Generated by the caller: a retried post with the same id returns the same message. */
  message_id: z.string().uuid().optional(),
});
export type PostChatMessageBody = z.infer<typeof PostChatMessageBodySchema>;

export const PostChatMessageResponseSchema = z.object({ message: BotMessageSchema });
export type PostChatMessageResponse = z.infer<typeof PostChatMessageResponseSchema>;

/**
 * A person's message to their chat with an agent (`POST /bots/:botId/messages`).
 * The message is stored first; the agent's work starts after the answer
 * (a top-level message starts a thread with its own working session; a reply
 * reaches the session working on its thread).
 */
export const PostPersonMessageBodySchema = z.object({
  /** Generated by the client: a retried post with the same id returns the same message and starts nothing new. */
  message_id: z.string().uuid(),
  text: z.string().max(BOT_LIMITS.message_text_max),
  /** Files already uploaded to the workspace, as paths. */
  files: z.array(z.object({ path: z.string().min(1).max(1_024) })).max(10).optional(),
  /** Reply in this thread: the `message_id` of a top-level message of the same chat. Absent: a new thread, or with `continue_thread` the chat's last thread. */
  thread_root_id: z.string().uuid().optional(),
  /**
   * True, with no `thread_root_id`: the server picks the thread. The message continues the chat's last thread
   * when that thread can take it (its worker has not started, or it is idle and recent), and starts a new
   * thread otherwise; where a thread router is set up, a follow-up joins the recent thread it is about. The stored
   * message's `thread_root_id` says where it went. Absent: a message with no `thread_root_id` always starts a new thread.
   */
  continue_thread: z.boolean().optional(),
});
export type PostPersonMessageBody = z.infer<typeof PostPersonMessageBodySchema>;

/**
 * Routes (under `/v1/workspaces`, the same mount as `BOT_ROUTES`; flag `kortix_v2_ux`, off: `403 feature_disabled`):
 * - `GET  list`        `bots.messages.list`           → BotMessagesResponse. The caller's own chat with
 *   the agent; `404 bot_not_found` when the caller has no chat with it; a session token `403 bot_forbidden`.
 * - `POST sessionPost` `sessions.chatMessages.create` → PostChatMessageResponse (201). Only the
 *   session's own token (`403 bot_forbidden`); the session is the chat session or one of its tasks,
 *   else `404 bot_not_found` ("This session is not an agent chat or one of its tasks.").
 * - `GET  sessionList` `sessions.chatMessages.list`   → BotMessagesResponse. Same auth as
 *   `sessionPost`; the chat's whole history across every session; `q` filters.
 */
export const BOT_MESSAGE_ROUTES = {
  list: '/{workspaceId}/bots/{botId}/messages',
  /** A person's message (`PostPersonMessageBody`) → `201 PostChatMessageResponse` (`200` for a retried id). */
  personPost: '/{workspaceId}/bots/{botId}/messages',
  sessionPost: '/{workspaceId}/sessions/{sessionId}/chat-messages',
  sessionList: '/{workspaceId}/sessions/{sessionId}/chat-messages',
} as const;
