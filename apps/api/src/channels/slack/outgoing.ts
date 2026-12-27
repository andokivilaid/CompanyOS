/**
 * The arguments of an agent's Slack channel post, shaped before they leave.
 *
 * An agent posts with the Slack channel connector (`send_message`,
 * `update_message`). It writes GitHub-flavored Markdown more often than mrkdwn,
 * and Slack renders that literally. This is the one place every such post
 * passes, so it fixes the text and gives structured answers real blocks:
 *
 * - `blocks` from the agent are sanitized (`sanitizeAgentBlocks`), and `text`
 *   becomes their notification fallback: the agent's text as mrkdwn, or the
 *   first readable line of the blocks.
 * - `text` alone is converted to mrkdwn. A one-line paragraph goes as that
 *   text. Anything longer also carries its `renderAnswerBlocks` blocks, so
 *   headings, lists and tables read as a formatted answer instead of a wall of
 *   text; the text is then only the notification fallback, capped at 3,900
 *   characters.
 * - An edit (`update_message`) keeps its text as written; only its blocks are
 *   sanitized, so an edited message can never gain a platform control either.
 * - `mrkdwn: false` keeps the text literal. The CLI's placeholder text for a
 *   blocks-only post ("New message") is replaced by the blocks' own text.
 *
 * If Slack refuses the shaped blocks, the gateway posts again with
 * `withoutSlackBlocks` (the same text, no blocks), so the post still lands.
 *
 * Pure, and it never throws: a failure returns the arguments unchanged. Every
 * other argument (`channel`, `thread_ts`, `ts`, …) passes through.
 */
import { renderAnswerBlocks, type SlackBlock } from './answer-blocks';
import { fallbackTextFromBlocks, isGeneratedFallbackText, plainTextOfBlocks, sanitizeAgentBlocks } from './agent-blocks';
import { markdownToMrkdwn } from './mrkdwn';

/** The Slack channel connector actions whose arguments are shaped. */
const SHAPED_ACTIONS = new Set(['send_message', 'update_message']);
/** A plain post's text: Slack truncates a message past 40,000 characters. */
const MAX_PLAIN_CHARS = 39_000;

/** `text` of a post: Slack truncates a message's text past 4,000 characters. */
const MAX_TEXT_CHARS = 3900;
/** Blocks an agent's own blocks may use. */
const MAX_AGENT_BLOCKS = 50;
/** Blocks a rendered answer may use: one is kept for the truncation note. */
const MAX_RENDERED_BLOCKS = 49;

const TRUNCATED_NOTE: SlackBlock = {
  type: 'context',
  elements: [{ type: 'mrkdwn', text: '_… truncated._' }],
};

function capText(text: string): string {
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…` : text;
}

/**
 * The agent's own text. Text the in-sandbox CLI generated for a blocks-only
 * post (its first header line, "New message") says nothing beyond the
 * blocks, so it is not kept as the post's text.
 */
function realText(args: Record<string, unknown>): string | undefined {
  const text = typeof args.text === 'string' ? args.text : undefined;
  const blocks = Array.isArray(args.blocks) ? args.blocks : [];
  return text && blocks.length > 0 && isGeneratedFallbackText(text, blocks) ? undefined : text;
}

/** An edit: only the agent's blocks are sanitized; its text goes as written. */
function shapeEdit(args: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(args.blocks) || args.blocks.length === 0) return args;
  const blocks = sanitizeAgentBlocks(args.blocks, { maxBlocks: MAX_AGENT_BLOCKS }).blocks;
  if (blocks.length > 0) return { ...args, blocks };
  const { blocks: _dropped, ...rest } = args;
  return rest;
}

function shape(args: Record<string, unknown>): Record<string, unknown> {
  const text = realText(args);
  const literal = args.mrkdwn === false;

  if (Array.isArray(args.blocks) && args.blocks.length > 0) {
    const blocks = sanitizeAgentBlocks(args.blocks, { maxBlocks: MAX_AGENT_BLOCKS }).blocks;
    if (blocks.length > 0) {
      const fallback = text ? (literal ? text : capText(markdownToMrkdwn(text))) : fallbackTextFromBlocks(blocks);
      return fallback ? { ...args, blocks, text: fallback } : { ...args, blocks };
    }
    // Nothing in the agent's blocks can be posted: drop them and post the text.
    const { blocks: _dropped, ...rest } = args;
    return text && !literal ? { ...rest, text: markdownToMrkdwn(text) } : rest;
  }

  if (text === undefined || !text.trim() || args.mrkdwn === false) return args;
  const mrkdwn = markdownToMrkdwn(text);
  const rendered = renderAnswerBlocks(text, { maxBlocks: MAX_RENDERED_BLOCKS });
  // A one-line paragraph reads the same as text; anything else (more lines,
  // a heading, a list, a reference link) is carried by its blocks.
  const oneLine = !/[\r\n]/.test(text.trim()) && rendered.blocks.length === 1 && isSingleSection(rendered.blocks[0]!);
  if (rendered.blocks.length === 0 || (oneLine && !rendered.truncated)) return { ...args, text: mrkdwn };
  return {
    ...args,
    text: capText(mrkdwn),
    blocks: rendered.truncated ? [...rendered.blocks, TRUNCATED_NOTE] : rendered.blocks,
  };
}

/**
 * The shaped post with the turn's buttons ("Switch agent", "Open in Kortix")
 * at its end: a reply the session posts into its own open turn's thread is
 * that turn's answer, and the newest answer carries the buttons. A one-line
 * reply went out as text only; it is rendered to blocks here so it can carry
 * them. Unchanged when the buttons would not fit (50 blocks) or the post is
 * literal text (`mrkdwn: false`).
 */
export function withSlackFooter(
  shaped: Record<string, unknown>,
  unshaped: Record<string, unknown>,
  footer: SlackBlock[],
): Record<string, unknown> {
  if (footer.length === 0) return shaped;
  let blocks = Array.isArray(shaped.blocks) ? (shaped.blocks as SlackBlock[]) : [];
  if (blocks.length === 0) {
    const text = realText(unshaped);
    if (!text?.trim() || unshaped.mrkdwn === false) return shaped;
    blocks = renderAnswerBlocks(text, { maxBlocks: MAX_RENDERED_BLOCKS }).blocks;
    if (blocks.length === 0) return shaped;
  }
  if (blocks.length + footer.length > MAX_AGENT_BLOCKS) return shaped;
  return { ...shaped, blocks: [...blocks, ...footer] };
}

function isSingleSection(block: SlackBlock): boolean {
  const elements = block.elements as Array<{ type?: string }> | undefined;
  return block.type === 'rich_text' && elements?.length === 1 && elements[0]?.type === 'rich_text_section';
}

/**
 * The post with no blocks, sent when Slack refuses the blocks. Its text is the
 * agent's whole message as mrkdwn, not the 3,900-character notification line,
 * so nothing the blocks carried is lost.
 */
export function withoutSlackBlocks(
  shaped: Record<string, unknown>,
  original: Record<string, unknown>,
): Record<string, unknown> {
  const { blocks, ...rest } = shaped;
  const text = realText(original);
  const own = text && text.trim() ? (original.mrkdwn === false ? text : markdownToMrkdwn(text)) : '';
  // The agent's own blocks were refused: what they said follows its text, so
  // the card or table is not lost. Blocks rendered from the text add nothing.
  const agentBlocks = Array.isArray(original.blocks) && original.blocks.length > 0 && Array.isArray(blocks);
  const fromBlocks = agentBlocks ? plainTextOfBlocks(blocks as unknown[], MAX_PLAIN_CHARS) : '';
  const all = [own, fromBlocks].filter(Boolean).join('\n\n');
  if (all) rest.text = all.slice(0, MAX_PLAIN_CHARS);
  return rest;
}

/**
 * Shape the arguments of a Slack channel connector call. Only `send_message`
 * changes; any other action returns `args` unchanged.
 */
export function shapeSlackPostArgs(actionPath: string, args: Record<string, unknown>): Record<string, unknown> {
  if (!SHAPED_ACTIONS.has(actionPath) || !args || typeof args !== 'object') return args;
  // A null `reply_broadcast` means "not set": Slack never receives a JSON null for it.
  if (actionPath === 'send_message' && args.reply_broadcast === null) {
    const { reply_broadcast: _unset, ...rest } = args;
    args = rest;
  }
  try {
    return actionPath === 'update_message' ? shapeEdit(args) : shape(args);
  } catch {
    return args;
  }
}
