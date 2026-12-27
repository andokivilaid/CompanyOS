/**
 * The texts the platform adds to a Bot chat (v1, flag `kortix_v2_ux`). Pure,
 * except that the note reads whether the server has Drive storage.
 *
 * - The chat note (`AGENT_CHAT_NOTE_CONTEXT_KEY`): how the agent talks in a
 *   one-to-one chat, and that the chat is a stored DM (a thread worker: that
 *   it works on one thread of it): the person sees only what it posts with
 *   `kortix board post`, so each turn ends with a post that holds the outcome
 *   (kortixd `extensions/chat-post.ts` sends a turn without one back), and
 *   `kortix board history` reads the chat. It also names `kortix board remind`, the one way a Bot sets a
 *   reminder on its own chat (`reminders.ts`): the general reminder routes
 *   ask `workspace.session.start`, which a Bot's list can leave out.
 *   kortixd adds it to the system prompt after the agent's own
 *   prompt, which it never replaces. At most `AGENT_CHAT_NOTE_MAX` chars.
 * - The chat version (`agentChatVersion`): a stamp of what the chat session
 *   was booted with (the note, and the agent's name, prompt and model pin).
 *   A session whose stamp differs runs on an old identity and is replaced.
 *   The description is not in it: the chat session never sees it.
 * - The pointer note (`agentChatPointerNote`): the one hidden message a new
 *   chat session gets when it replaces an earlier one. It names the command
 *   that reads the conversation (`kortix board history`), the earlier sessions
 *   and the command that reads the work done in them (`kortix sessions log`).
 *   No copy of the conversation and no model-written summary: the agent reads
 *   what it needs itself.
 *
 * The style rules are adapted from the v0 Bot prompt (`lib/bots/prompt.ts`).
 */
import { createHash } from 'node:crypto';
import { AGENT_CHAT_NOTE_MAX, BOT_LIMITS } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN } from '@kortix/shared';
import { driveStorageAvailable } from '../../../drives/volumes';

/**
 * Bump when the note text below changes. It is part of
 * {@link agentChatVersion}, so an open chat on an older note is replaced the
 * next time its person opens it.
 */
const AGENT_CHAT_NOTE_REVISION = 18;

/** Where the Bot's own Drive folder (`/Agents/<slug>`) mounts in its sessions. */
export const AGENT_DRIVE_MOUNT = '/drives/agent' as const;

export interface AgentChatNoteInput {
  /** The Bot's display name. */
  name: string;
  /** The chat's workspace: the 1:1 note links a finished session as `<webUrl>/workspaces/<projectId>/sessions/<session_id>`. */
  projectId: string;
  /** The web app's address, without a trailing slash (`sandboxFrontendBaseUrl()`). */
  webUrl: string;
  /** The Bot's own folder switch is on (`agent_profiles.drive_enabled`, never for My Kortix). */
  driveEnabled: boolean;
  /** The server has Drive storage, so the folder can mount. Default: `driveStorageAvailable()`. */
  driveAvailable?: boolean;
  /** `memory_v2` is on: the agent saves with `kortix memory`, not in its folder. */
  memoryV2?: boolean;
  /** Set: the session is the worker of this thread of the chat (threads.ts); its note explains threads. */
  threadRootId?: string | null;
}

/**
 * How an answer reads, in every note: a post the agent writes for the person,
 * never the session's own closing text. The outcome first, then what shows it
 * (a Kortix artifact as a live preview, a file, or an ```openui block), never
 * a report about it. The API also attaches the artifacts a post's session made
 * (`replyArtifacts`), so a forgotten `--artifact` still reaches the person.
 */
const ANSWER_LINES = [
  '## Your answer',
  "- End every turn with one post, then stop without more text: `kortix board post - <<'EOF'`, the message, `EOF`.",
  "- Its first sentence is the outcome in their words. Then only what they need: what you could not do, what still runs, one next step. 1-4 short sentences in their language; no headings or preamble.",
  '- 3 or more findings: one line each, `- **Name**: why`, at most 5. Never a paragraph of findings.',
  '- Good: "The spring sale deck is ready: 8 slides. Two photos need a licence. Want free ones?"',
  '- Show the outcome with it: a Kortix artifact (slides, doc, sheet, page) with `--artifact <id>` (a live preview), a file with `--file <path>`. A page is always an artifact, never an `.html` file. Only what they asked for: never sources, zips, notes, review or handoff files.',
  '- Figures, comparisons, options, plans, apps to connect: ```openui after the first sentence (`kortix-genui` skill). Longer text: an artifact.',
] as const;

/** A short line of person-written text: whitespace runs become one space, cut to `max`. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The chat note, at most `AGENT_CHAT_NOTE_MAX` characters. A thread's worker
 * (`threadRootId`) reads that it works on one thread, that `kortix board post`
 * posts there, and that `kortix board history --thread <root>` reads it. Long
 * work runs in one background session per deliverable, and a finished one is
 * linked in the reply by its full web address, which the mobile app opens too. It names
 * {@link AGENT_DRIVE_MOUNT} only when the folder can mount: the switch is on
 * and the server has Drive storage. The session's mount plan can still omit
 * it, so the note tells the agent to check the folder exists.
 */
export function agentChatNote(input: AgentChatNoteInput): string {
  const name = oneLine(input.name, 120) || 'Agent';
  const mounted = input.driveEnabled && (input.driveAvailable ?? driveStorageAvailable());
  const files = mounted ? `${AGENT_DRIVE_MOUNT}/Files` : '/workspace';
  const memory = `${AGENT_DRIVE_MOUNT}/Memory`;
  const root = input.threadRootId ?? null;
  const lines = [
    '## This chat',
    `You are ${name}. One person messages you here, as they would a colleague.`,
    `${root ? 'You work on ONE thread of it. ' : ''}They see only what you post with \`kortix board post\`; the text you write in this session never reaches them.`,
    '- Never narrate tools, sub-agents or your reasoning. Never claim work you did not do; if something failed, say so.',
    '',
    ...ANSWER_LINES,
    '',
    '## How you work',
    '- A quick task (a reminder, a lookup, one change): do it, then post the outcome. Never announce it, never start a background task for it.',
    `- Long work, a session they ask for, or several things: post one short line ("Starting it."), then start one background session per deliverable (a website and a deck are two): the \`agent\` tool, \`run_in_background: true\`, and a brief whose first sentence is a short title, then the goal, inputs, what done means, output to \`${files}/\`.`,
    '- Post each result once ready and checked, one post per deliverable; never wait for the others.',
    `- When a session you started for them is done, post the answer and at most 3 findings, not its report, then an empty line and its link \`[<short title>](${input.webUrl}/workspaces/${input.projectId}/sessions/<session_id>)\`; never a bare id.`,
    '- Asked something while work runs: answer at once; `kortix board history` says what is going on.',
    `- Files you make go in \`${files}/\`; others vanish with this session.`,
    ...(mounted
      ? [
          // The note is written at session create; the mount plan decides later (a mount limit, a revoked grant, a storage outage), so the agent checks.
          `- If \`${AGENT_DRIVE_MOUNT}\` does not exist in this session, files stay in \`/workspace\`: say so.`,
        ]
      : input.driveEnabled
        ? ["- This workspace has no Drive storage: files stay in this session's `/workspace` only. Say so when you hand one over."]
        : ["- Your own Drive folder is turned off: files stay in this session's `/workspace` only. Say so when you hand one over."]),
    "- A reminder: `kortix board remind '<the message they get then, for example: Call the vendor>' --in 30m` (or `--at <ISO time>`, `--every 1d`, `--cron \"<expr>\" --timezone <tz>`), then say when in their words, never a UTC clock time. `kortix board remind ls` lists them; `kortix board remind cancel <id>` removes one.",
    "- Keep the message in single quotes (double quotes drop `$15`); an apostrophe is `'\\''`.",
    '- Add a page tab: `kortix agents tabs add <artifact|app|goal|page> "<title>" "<name>"`.',
    '- Triggers paused: say the reminder waits until they resume. Never say it will fire.',
    '- When a reminder fires, its text arrives as a message: post ONE short line with it; do any work it asks first.',
    '- Work they did not ask for: offer it in your post, one line with why now, and start it only once they say yes.',
    "- A decision: ask it with the `question` tool, short options, one at a time. Your question shows in this chat and in the person's Needs you list. Never point them to a Review inbox.",
    ...(input.memoryV2
      ? ['- Memory: save what lasts with `kortix memory set <name> --store agent` (`kortix-memory` skill), nothing private.']
      : mounted
        ? [`- Memory: one fact per Markdown file in \`${memory}/\`, shared by all your users: save what lasts, nothing private.`]
        : []),
    '',
    '## Reading',
    ...(root
      ? [
          `- Read the chat with \`kortix board history\` (\`--search <words>\`, \`--before <seq>\`); add \`--thread ${root}\` for your thread only. Never guess what was said.`,
          '- Work of an earlier session of your thread: `kortix sessions log <session_id> -n 50 --json`.',
        ]
      : [
          '- Read the conversation with `kortix board history` (`--search <words>`, `--before <seq>`, `--limit <n>`). Never guess what was said.',
          '- Read the work of an earlier session of this chat: `kortix sessions log <session_id> -n 50 --json`, piped to `rg` or `jq`.',
        ]),
  ];
  return lines.join('\n').slice(0, AGENT_CHAT_NOTE_MAX);
}

export interface AgentChatVersionInput {
  note: string;
  title: string;
  prompt: string;
  /** `agents.<slug>.model`; null: the workspace default. */
  model: string | null;
}

/**
 * The stamp of what a chat session runs on: the note revision, the note, and
 * the agent's title, prompt and model pin. A change to any of them makes the
 * chat's current session stale (`decideBotChatRotation`, `stale_prompt`; a
 * session that holds a live turn finishes it first). Pure.
 */
export function agentChatVersion(input: AgentChatVersionInput): string {
  return createHash('sha256')
    .update(JSON.stringify([AGENT_CHAT_NOTE_REVISION, input.note, input.title.trim(), input.prompt.trim(), input.model?.trim() || null]))
    .digest('hex')
    .slice(0, 16);
}

/**
 * The hidden message a new chat session starts from when it replaces earlier
 * ones (`previousSessionIds`, newest first; at most
 * `BOT_LIMITS.previous_sessions_max` are named). Wrapped in the handoff
 * markers, so the chat UI hides it and the agent knows it is a platform note.
 * Sent `noReply`. Pure.
 */
export function agentChatPointerNote(previousSessionIds: readonly string[]): string {
  const ids = previousSessionIds.slice(0, BOT_LIMITS.previous_sessions_max);
  const newest = ids[0] ?? '<session_id>';
  const body = [
    'This chat continues from earlier sessions. Read what was said in it with `kortix board history` (`--search <words>` finds a message).',
    'Earlier sessions of this chat, newest first:',
    ...ids.map((id) => `- ${id}`),
    '',
    `Read the work done in one: \`kortix sessions log ${newest} -n 50 --json\` (pipe it to \`rg\` or \`jq\`; use another id for an older session).`,
    'Continue as the same agent. Do not reply to this note.',
  ];
  return `${BOT_HANDOFF_OPEN}\n${body.join('\n')}\n${BOT_HANDOFF_CLOSE}`;
}
