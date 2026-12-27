/**
 * Agent-authored Block Kit (`slack send --blocks …`) made safe to post.
 *
 * Slack rejects a whole message for one field over its limit (`invalid_blocks`),
 * and a rejected answer used to reach the thread as its bare `--text` line, or
 * "Done.". The sanitizer fixes what it can instead of failing the message:
 *
 * - Lengths and counts are clamped to Slack's limits (header 150, section 3,000,
 *   fields 10 × 2,000, context 10, actions 25, button label 75, card 150/200 and
 *   3 buttons, carousel 10 cards, `block_id`/`action_id` 255).
 * - mrkdwn text written as Markdown (`**bold**`, `[label](url)`) is converted.
 * - A `markdown` block is rendered by the answer renderer, so an agent can mix
 *   prose with cards and every reply reads the same.
 * - Blocks a message cannot hold are converted or dropped: `alert` (modals
 *   only) becomes a section; a second `table` becomes monospace text; a third
 *   `data_visualization`, `file`, `auth_provider`, an agent `plan` (the
 *   platform owns the plan) and `context_actions` (its feedback buttons would
 *   start an agent turn) are dropped.
 * - An `action_id` that a Kortix handler owns (`approval_…`, `stop_run`, …) is
 *   renamed, so an agent button can never act as a platform control.
 * - `block_id`s are made unique and never reuse the platform's own.
 * - A section with no text and no fields is dropped; an empty table cell
 *   becomes a space (`blocks.validate` rejects `""`).
 * - Garbage never throws: a non-array input is empty, a block that is not an
 *   object is dropped, and nesting past 32 levels is cut.
 *
 * Unknown block types pass through: Slack adds blocks faster than this list,
 * and the caller's fallback ladder handles a rejection.
 */
import { markdownToMrkdwn } from './mrkdwn';
import { SLACK_LIMITS, renderAnswerBlocks, type SlackBlock } from './answer-blocks';
import { SLACK_STOP_ACTION, SLACK_SWITCH_AGENT_ACTION } from './stop-action';

type Json = Record<string, unknown>;

/** `block_id`s the platform's own blocks use on an answer message. */
const RESERVED_BLOCK_IDS = new Set(['answer_controls', 'follow_up_controls', 'live_run_controls']);

/**
 * `action_id`s that `handleBlockAction` (interactivity.ts) routes to a Kortix
 * handler. Anything else is an agent button.
 */
const RESERVED_ACTION_PREFIXES = [
  'qa_',
  'approval_',
  'review_',
  'set_agent',
  'set_model',
  'cfg_open_',
  'panel_open_',
  'whoami_',
  'slack_login_',
  'slack_open_access_review',
  'slack_request_access',
  'slack_thread_join_',
  'pick_project',
  'switch_project_',
];
const RESERVED_ACTION_IDS = new Set([SLACK_STOP_ACTION, SLACK_SWITCH_AGENT_ACTION, 'session_open']);

export function isPlatformActionId(id: string): boolean {
  return RESERVED_ACTION_IDS.has(id) || RESERVED_ACTION_PREFIXES.some((p) => id.startsWith(p));
}

/** Blocks a message cannot hold, dropped with a warning. */
const DROPPED_TYPES = new Set(['file', 'auth_provider', 'plan', 'context_actions']);

const ALERT_ICON: Record<string, string> = {
  info: ':information_source:',
  warning: ':warning:',
  error: ':x:',
  success: ':white_check_mark:',
};

export interface SanitizeOptions {
  /** Blocks the agent's content may use (the caller reserves its plan and footer). */
  maxBlocks?: number;
}

export interface SanitizedBlocks {
  blocks: SlackBlock[];
  /** What was changed or dropped, for the log. */
  warnings: string[];
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Object nesting kept in an agent block; deeper values are dropped (and a cycle ends here). */
const MAX_DEPTH = 32;

/** JSON the agent's blocks may take of the message's `blocksJson`. */
const MAX_BLOCKS_JSON = SLACK_LIMITS.blocksJson - 10_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A text object with Markdown fixed and its length clamped; null when it is empty. */
function textObject(value: unknown, max: number, plainOnly = false): Json | null {
  if (typeof value === 'string') value = { type: plainOnly ? 'plain_text' : 'mrkdwn', text: value };
  if (!isObj(value) || typeof value.text !== 'string') return null;
  const type = plainOnly || value.type === 'plain_text' ? 'plain_text' : 'mrkdwn';
  let text = type === 'mrkdwn' ? markdownToMrkdwn(value.text) : value.text;
  if (type === 'plain_text') text = text.replace(/\*\*(.+?)\*\*/g, '$1');
  if (!text.trim()) return null;
  // `emoji` is plain_text only and `verbatim` mrkdwn only: Slack rejects either on the other.
  const { emoji, verbatim, ...rest } = value;
  const out: Json = { ...rest, type, text: clip(text, max) };
  if (type === 'plain_text' && typeof emoji === 'boolean') out.emoji = emoji;
  if (type === 'mrkdwn' && typeof verbatim === 'boolean') out.verbatim = verbatim;
  return out;
}

class Sanitizer {
  readonly warnings: string[] = [];
  private readonly blockIds = new Set<string>();
  private tables = 0;
  private charts = 0;
  private markdownChars = 0;

  warn(message: string): void {
    if (this.warnings.length < 20) this.warnings.push(message);
  }

  blockId(block: Json): void {
    if (typeof block.block_id !== 'string') return;
    let id = block.block_id.slice(0, SLACK_LIMITS.blockId - 4);
    if (RESERVED_BLOCK_IDS.has(id)) id = `agent_${id}`;
    let unique = id;
    for (let i = 2; this.blockIds.has(unique); i++) unique = `${id}_${i}`;
    this.blockIds.add(unique);
    block.block_id = unique;
  }

  /** Rename platform `action_id`s and clamp element fields, anywhere in a block. */
  element(el: unknown, depth = 0): unknown {
    if (depth > MAX_DEPTH) {
      this.warn(`cut nesting deeper than ${MAX_DEPTH} levels`);
      return undefined;
    }
    if (Array.isArray(el)) return el.map((e) => this.element(e, depth + 1)).filter((e) => e !== undefined);
    if (!isObj(el)) return el;
    const out: Json = {};
    for (const [k, v] of Object.entries(el)) {
      if (!isObj(v) && !Array.isArray(v)) {
        out[k] = v;
        continue;
      }
      const kept = this.element(v, depth + 1);
      if (kept !== undefined) out[k] = kept;
    }
    if (typeof out.action_id === 'string') {
      let id = out.action_id;
      if (isPlatformActionId(id)) {
        this.warn(`renamed platform action_id "${id}"`);
        id = `agent_${id}`;
      }
      out.action_id = id.slice(0, SLACK_LIMITS.actionId);
    }
    if (out.type === 'button') {
      const text = textObject(out.text, SLACK_LIMITS.buttonText, true);
      if (text) out.text = text;
    }
    return out;
  }

  /** `raw` without `key`, its other fields through `element` (the caller sanitizes `key` itself). */
  without(raw: Json, key: string): Json {
    const { [key]: _skip, ...rest } = raw;
    return this.element(rest) as Json;
  }

  /** Each element of an `actions` block or a card's `actions`, buttons and the like. */
  actions(elements: unknown, max: number, buttonsOnly = false): Json[] {
    if (!Array.isArray(elements)) return [];
    let list = elements.filter(isObj);
    if (buttonsOnly) list = list.filter((e) => e.type === 'button');
    if (list.length > max) this.warn(`kept ${max} of ${list.length} actions`);
    return list.slice(0, max).map((e) => this.element(e) as Json);
  }

  card(card: Json): Json | null {
    const out = this.element(card) as Json;
    for (const key of ['title', 'subtitle'] as const) {
      if (key in out) {
        const t = textObject(out[key], SLACK_LIMITS.cardTitle);
        if (t) out[key] = t;
        else delete out[key];
      }
    }
    for (const key of ['body', 'subtext'] as const) {
      if (key in out) {
        const t = textObject(out[key], SLACK_LIMITS.cardBody);
        if (t) out[key] = t;
        else delete out[key];
      }
    }
    if ('actions' in out) {
      // `out.actions` already went through `element`: renaming again would warn twice.
      const actions = this.actions(out.actions, SLACK_LIMITS.cardActions, true);
      if (actions.length) out.actions = actions;
      else delete out.actions;
    }
    if (!out.title && !out.body && !out.hero_image && !out.actions) return null;
    return out;
  }

  /** One agent block as zero or more blocks Slack accepts in a message. */
  block(raw: unknown): SlackBlock[] {
    if (!isObj(raw) || typeof raw.type !== 'string') {
      this.warn('dropped a block with no type');
      return [];
    }
    const type = raw.type;
    if (DROPPED_TYPES.has(type)) {
      this.warn(`dropped a "${type}" block`);
      return [];
    }
    switch (type) {
      case 'markdown': {
        const text = typeof raw.text === 'string' ? raw.text : '';
        const left = SLACK_LIMITS.markdownChars - this.markdownChars;
        this.markdownChars += text.length;
        if (left <= 0) {
          this.warn('dropped markdown past 12,000 characters');
          return [];
        }
        const rendered = renderAnswerBlocks(text, { maxChars: left, table: this.tables === 0, maxBlocks: SLACK_LIMITS.messageBlocks - 1 });
        if (rendered.blocks.some((b) => b.type === 'table')) this.tables++;
        if (!rendered.truncated) return rendered.blocks;
        this.warn('a markdown block was cut to fit the message');
        return [...rendered.blocks, { type: 'context', elements: [{ type: 'mrkdwn', text: '_… truncated._' }] }];
      }
      case 'alert': {
        const text = textObject(raw.text, SLACK_LIMITS.sectionText);
        if (!text) return [];
        const icon = ALERT_ICON[String(raw.level ?? '')] ?? ':speech_balloon:';
        this.warn('converted an alert (modals only) to a section');
        return [{ type: 'section', text: { type: 'mrkdwn', text: clip(`${icon} ${text.text as string}`, SLACK_LIMITS.sectionText) } }];
      }
      case 'header': {
        const text = textObject(raw.text, SLACK_LIMITS.headerText, true);
        if (!text) return [];
        const out: Json = { ...this.without(raw, 'text'), text };
        this.blockId(out);
        return [out];
      }
      case 'section': {
        const out = this.element(raw) as Json;
        const text = 'text' in raw ? textObject(raw.text, SLACK_LIMITS.sectionText) : null;
        if (text) out.text = text;
        else delete out.text;
        if (Array.isArray(raw.fields)) {
          const fields = raw.fields
            .map((f) => textObject(f, SLACK_LIMITS.fieldText))
            .filter((f): f is Json => f !== null)
            .slice(0, SLACK_LIMITS.sectionFields);
          if (fields.length) out.fields = fields;
          else delete out.fields;
        }
        if (!out.text && !out.fields) {
          this.warn('dropped a section with no text');
          return [];
        }
        this.blockId(out);
        return [out];
      }
      case 'context': {
        const elements = (Array.isArray(raw.elements) ? raw.elements : [])
          .map((e) => (isObj(e) && e.type === 'image' ? e : textObject(e, SLACK_LIMITS.sectionText)))
          .filter((e): e is Json => e !== null)
          .slice(0, SLACK_LIMITS.contextElements);
        if (!elements.length) return [];
        const out: Json = { ...this.without(raw, 'elements'), elements };
        this.blockId(out);
        return [out];
      }
      case 'actions': {
        const elements = this.actions(raw.elements, SLACK_LIMITS.actionsElements);
        if (!elements.length) return [];
        const out: Json = { ...this.without(raw, 'elements'), elements };
        this.blockId(out);
        return [out];
      }
      case 'card': {
        const out = this.card(raw);
        if (!out) return [];
        this.blockId(out);
        return [out];
      }
      case 'carousel': {
        const cards = (Array.isArray(raw.elements) ? raw.elements : [])
          .filter((c): c is Json => isObj(c) && (c.type === 'card' || c.type === undefined))
          .map((c) => this.card({ ...c, type: 'card' }))
          .filter((c): c is Json => c !== null);
        if (!cards.length) return [];
        if (cards.length > SLACK_LIMITS.carouselCards) this.warn(`kept ${SLACK_LIMITS.carouselCards} of ${cards.length} cards`);
        const out: Json = { ...this.without(raw, 'elements'), elements: cards.slice(0, SLACK_LIMITS.carouselCards) };
        this.blockId(out);
        return [out];
      }
      case 'table': {
        const rows = Array.isArray(raw.rows) ? raw.rows.filter(Array.isArray) : [];
        if (!rows.length) return [];
        if (this.tables > 0) {
          this.warn('rendered a second table as text (one table per message)');
          return [tableAsPreformatted(rows)];
        }
        this.tables++;
        const out = this.element(raw) as Json;
        out.rows = (out.rows as unknown[][])
          .filter(Array.isArray)
          .slice(0, SLACK_LIMITS.tableRows)
          .map((r) =>
            r
              .slice(0, SLACK_LIMITS.tableColumns)
              // `blocks.validate` rejects an empty `raw_text` cell.
              .map((c) => (isObj(c) && c.type === 'raw_text' && (typeof c.text !== 'string' || !c.text) ? { ...c, text: ' ' } : c)),
          );
        // Slack refuses a table past 10,000 characters across its cells: keep
        // the header and the rows that fit, and say how many were left out.
        const allRows = (raw.rows as unknown[]).filter(Array.isArray);
        const rowsOut = out.rows as unknown[][];
        let chars = 0;
        let fit = 0;
        for (const r of rowsOut) {
          const len = r.reduce<number>((n, c) => n + cellText(c).length, 0);
          if (fit > 0 && chars + len > SLACK_LIMITS.tableChars) break;
          chars += len;
          fit++;
        }
        if (fit < allRows.length) {
          this.warn(`kept ${fit} of ${allRows.length} table rows (100 rows, 10,000 characters per table)`);
          out.rows = rowsOut.slice(0, fit);
          const omitted = allRows.length - fit;
          if (Array.isArray(out.column_settings)) {
            out.column_settings = out.column_settings.slice(0, SLACK_LIMITS.tableColumns).map((s) => (isObj(s) ? s : { align: 'left' }));
          }
          this.blockId(out);
          return [out, { type: 'context', elements: [{ type: 'mrkdwn', text: `_${omitted} more row${omitted === 1 ? '' : 's'} not shown._` }] }];
        }
        if (Array.isArray(out.column_settings)) {
          // `blocks.validate` rejects the `null` the docs offer for "skip a column".
          out.column_settings = out.column_settings
            .slice(0, SLACK_LIMITS.tableColumns)
            .map((s) => (isObj(s) ? s : { align: 'left' }));
        }
        this.blockId(out);
        return [out];
      }
      case 'data_visualization': {
        if (this.charts >= SLACK_LIMITS.dataVisualizations) {
          this.warn('dropped a third data_visualization (two per message)');
          return [];
        }
        this.charts++;
        const out = this.element(raw) as Json;
        this.blockId(out);
        return [out];
      }
      case 'container': {
        const out = this.element(raw) as Json;
        if (Array.isArray(raw.child_blocks)) {
          // A markdown child is invalid in a container; rendered it is rich_text.
          out.child_blocks = raw.child_blocks.flatMap((c) => this.block(c)).slice(0, 10);
        }
        this.blockId(out);
        return [out];
      }
      default: {
        const out = this.element(raw) as Json;
        this.blockId(out);
        return [out];
      }
    }
  }
}

/** A rich_text element tree as plain text: list items and sections on their own lines. */
function richPlain(node: unknown, depth = 0): string {
  if (!isObj(node) || depth > MAX_DEPTH) return '';
  switch (node.type) {
    case 'text':
      return typeof node.text === 'string' ? node.text : '';
    case 'link':
      return typeof node.text === 'string' && node.text ? node.text : typeof node.url === 'string' ? node.url : '';
    case 'emoji':
      return typeof node.name === 'string' ? `:${node.name}:` : '';
    case 'user':
      return typeof node.user_id === 'string' ? `<@${node.user_id}>` : '';
    case 'channel':
      return typeof node.channel_id === 'string' ? `<#${node.channel_id}>` : '';
    case 'usergroup':
      return typeof node.usergroup_id === 'string' ? `<!subteam^${node.usergroup_id}>` : '';
    case 'broadcast':
      return typeof node.range === 'string' ? `@${node.range}` : '';
    case 'date':
      return typeof node.fallback === 'string' ? node.fallback : '';
  }
  const children = Array.isArray(node.elements) ? node.elements : [];
  if (node.type === 'rich_text_list') return children.map((c) => `• ${richPlain(c, depth + 1)}`).join('\n');
  const parts = children.map((c) => richPlain(c, depth + 1));
  return node.type === 'rich_text' ? parts.filter(Boolean).join('\n') : parts.join('');
}

function cellText(cell: unknown): string {
  if (!isObj(cell)) return '';
  if (typeof cell.text === 'string') return cell.text;
  if (typeof cell.value === 'number') return String(cell.value);
  return richPlain(cell);
}

function tableAsPreformatted(rows: unknown[][]): SlackBlock {
  const full = rows
    .slice(0, SLACK_LIMITS.tableRows)
    .map((r) => r.map(cellText).join('  ·  '))
    .join('\n');
  const cut = full.length > SLACK_LIMITS.sectionText ? full.lastIndexOf('\n', SLACK_LIMITS.sectionText - 2) : -1;
  const text = full.length <= SLACK_LIMITS.sectionText ? full : `${full.slice(0, cut > 0 ? cut : SLACK_LIMITS.sectionText - 2)}\n…`;
  return { type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: text || ' ' }] }] };
}

/** Make agent-authored blocks postable. Never throws. */
export function sanitizeAgentBlocks(input: readonly unknown[], opts: SanitizeOptions = {}): SanitizedBlocks {
  const max = Math.max(1, opts.maxBlocks ?? SLACK_LIMITS.messageBlocks);
  const s = new Sanitizer();
  const blocks: SlackBlock[] = [];
  for (const raw of Array.isArray(input) ? input : []) {
    try {
      for (const block of s.block(raw)) blocks.push(block);
    } catch {
      s.warn('dropped a block the sanitizer could not read');
    }
  }
  if (blocks.length > max) {
    s.warn(`kept ${max} of ${blocks.length} blocks`);
    blocks.length = max;
  }
  // Slack rejects a `blocks` argument of 100,001+ characters of JSON; the
  // caller's plan and footer need the last 10,000.
  let json = 0;
  for (let i = 0; i < blocks.length; i++) {
    json += JSON.stringify(blocks[i]).length + 1;
    if (json > MAX_BLOCKS_JSON) {
      s.warn(`kept ${i} of ${blocks.length} blocks (message over ${MAX_BLOCKS_JSON} characters of JSON)`);
      blocks.length = i;
      break;
    }
  }
  return { blocks, warnings: s.warnings };
}

/**
 * The `text` of a blocks message: the first header, section, rich text or card
 * title, as plain mrkdwn. Notifications and screen readers show only this.
 */
export function fallbackTextFromBlocks(blocks: readonly unknown[], max = 300): string {
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!isObj(b)) continue;
    const t = b.text;
    if (isObj(t) && typeof t.text === 'string' && t.text.trim()) return clip(t.text.trim(), max);
    if (typeof t === 'string' && t.trim()) return clip(markdownToMrkdwn(t.trim()), max);
    if (b.type === 'rich_text') {
      const text = richPlain(b).trim();
      if (text) return clip(text, max);
    }
    if (b.type === 'card' && isObj(b.title) && typeof b.title.text === 'string') return clip(b.title.text, max);
    if (b.type === 'carousel' && Array.isArray(b.elements)) {
      const first = b.elements.find(isObj);
      if (first && isObj(first.title) && typeof first.title.text === 'string') return clip(first.title.text, max);
    }
  }
  return '';
}

/**
 * The readable text of every block, one block per line, for a plain-text
 * post when Slack refused the blocks: nothing the cards carried is lost.
 */
export function plainTextOfBlocks(blocks: readonly unknown[], max: number): string {
  const lines: string[] = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!isObj(b)) continue;
    if (b.type === 'carousel' && Array.isArray(b.elements)) {
      for (const card of b.elements) {
        const line = fallbackTextFromBlocks([card], max);
        const body = isObj(card) && isObj(card.body) && typeof card.body.text === 'string' ? ` — ${card.body.text}` : '';
        if (line) lines.push(`• ${line}${body}`);
      }
      continue;
    }
    if (b.type === 'container' && Array.isArray(b.child_blocks)) {
      const title = isObj(b.title) && typeof b.title.text === 'string' ? b.title.text : '';
      if (title) lines.push(title);
      const inner = plainTextOfBlocks(b.child_blocks, max);
      if (inner) lines.push(inner);
      continue;
    }
    if (b.type === 'layout' && Array.isArray(b.rows)) {
      const children = b.rows.flatMap((r) => (isObj(r) && Array.isArray(r.items) ? r.items.map((i) => (isObj(i) ? i.block : null)) : []));
      const inner = plainTextOfBlocks(children, max);
      if (inner) lines.push(inner);
      continue;
    }
    if ((b.type === 'table' || b.type === 'data_table') && Array.isArray(b.rows)) {
      for (const r of b.rows) if (Array.isArray(r)) lines.push(r.map(cellText).join(' · '));
      continue;
    }
    const line = fallbackTextFromBlocks([b], max);
    if (line) lines.push(line);
    if (b.type === 'card' && isObj(b.body) && typeof b.body.text === 'string') lines.push(b.body.text);
    if (isObj(b) && Array.isArray(b.fields)) {
      for (const f of b.fields) if (isObj(f) && typeof f.text === 'string') lines.push(f.text);
    }
  }
  return clip(lines.join('\n'), max);
}

/**
 * The text the in-sandbox CLI writes for a blocks-only post when the agent
 * gave none: the first header or section text (`deriveFallbackText`), or a
 * placeholder. It says nothing beyond the blocks.
 */
export function isGeneratedFallbackText(text: string, blocks: readonly unknown[]): boolean {
  const t = text.trim();
  if (t === 'New message' || t === 'Done.') return true;
  // The CLI's rule: the first header or section with text, trimmed, cut to 200.
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!isObj(b) || (b.type !== 'header' && b.type !== 'section')) continue;
    const bt = b.text;
    if (!isObj(bt) || typeof bt.text !== 'string' || !bt.text.trim()) continue;
    return bt.text.trim().slice(0, 200) === t;
  }
  return false;
}

/**
 * Slack refused the payload itself, so nothing was posted and a simpler body
 * may be sent. Any other failure (`timeout`, `internal_error`, `fatal_error`,
 * a 5xx) may have posted the message, and a second post could duplicate it.
 */
export function isSlackBlockRejection(error: string | null | undefined, blocks?: readonly unknown[]): boolean {
  if (typeof error !== 'string') return false;
  if (/^(invalid_blocks(_format)?|msg_blocks_too_long|msg_too_long|block_mismatch|invalid_arguments|markdown_text_conflict)$/.test(error)) return true;
  // A channel that bars images refuses the post; the same answer without them may land.
  return error === 'posting_to_channel_denied' && JSON.stringify(blocks ?? []).includes('"type":"image"');
}
