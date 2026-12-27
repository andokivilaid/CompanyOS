#!/usr/bin/env node
// slack-release-announce.mjs — post the "Kortix vX is live" message to the
// releases channel, then the full release notes as a reply in its thread.
//
// The notes are the markdown that promote.yml committed as RELEASE_NOTES.md
// (the public GitHub Release and /changelog). Slack mrkdwn has no headings,
// `**bold**` or `[text](url)`, so the raw markdown showed its syntax, and a
// 1,200-byte cut dropped whole sections. This script converts the markdown:
//
//   - the channel message is a digest: the title, the first few items of each
//     section cut to one line, and "+N more";
//   - the thread reply carries every item, converted, never cut.
//
// Environment (set by the `announce` job in deploy-prod.yml):
//   SLACK_BOT_TOKEN, SLACK_RELEASE_CHANNEL  skip with a notice when missing
//   VERSION, TAG, TITLE, NOTES               from the version job
//   SHA                                      the commit /v1/health serves
//   ACTOR, REPO_URL, REL_URL, COMMIT_URL, RUN_URL
//
// `--dry-run` prints both payloads as JSON and posts nothing.

import { pathToFileURL } from 'node:url';

const HEADING_EMOJI = new Map([
  ['new', '✨'],
  ['improved', '⚡'],
  ['fixed', '🐛'],
  ['removed', '🗑️'],
  ['security', '🔒'],
  ['internal', '🧰'],
]);

/** Items the digest shows per section before "+N more". */
const DIGEST_LIMIT = { new: 5, improved: 3, fixed: 3 };
const DIGEST_LIMIT_OTHER = 3;
const DIGEST_LIMIT_UNTITLED = 8;
/** A digest line longer than this is cut at a word and ends with "…". */
const DIGEST_LINE_CHARS = 100;
/** Slack: a section block's text holds at most 3,000 characters. */
const SECTION_CHARS = 3000;
/** Slack: a message holds at most 50 blocks. */
const MAX_BLOCKS = 50;
/**
 * The thread reply's text budget. Slack documents 12,000 characters for a
 * message's `markdown` blocks and none for section blocks; this bound keeps
 * the reply clear of any client limit. Real notes run 3,000-6,000.
 */
const THREAD_CHARS = 12000;

const PERMANENT_ERRORS = new Set([
  'invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'channel_not_found',
  'not_in_channel', 'is_archived', 'missing_scope', 'invalid_blocks', 'msg_too_long',
]);

/**
 * Split release-notes markdown into sections. A section starts at a heading
 * (`#`..`######`, or a line that is only `**Heading**`). An item is a
 * top-level bullet with its continuation lines, or a paragraph.
 * @returns {{ heading: string | null, items: string[] }[]}
 */
export function parseNotes(markdown) {
  const sections = [];
  let section = null;
  let item = null;
  const open = (heading) => {
    section = { heading, items: [] };
    sections.push(section);
    item = null;
  };
  for (const raw of String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    // A bold line is a heading only when it reads like one: short, no full stop.
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/) ?? line.match(/^\*\*([^*.]{1,40})\*\*:?$/);
    if (heading) {
      open(heading[1].trim());
      continue;
    }
    if (!line.trim()) {
      item = null;
      continue;
    }
    if (!section) open(null);
    const bullet = line.match(/^(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      item = { text: bullet[1].trim() };
      section.items.push(item);
    } else if (item) {
      // A wrapped line or a nested bullet belongs to the item above it.
      item.text += /^\s+(?:[-*+]|\d+[.)])\s+/.test(line) ? `\n${line}` : ` ${line.trim()}`;
    } else {
      item = { text: line.trim() };
      section.items.push(item);
    }
  }
  return sections
    .map((s) => ({ heading: s.heading, items: s.items.map((i) => i.text) }))
    .filter((s) => s.items.length > 0);
}

const escapeSlack = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Convert inline markdown to Slack mrkdwn. Code spans stay as written. */
export function inlineMrkdwn(text) {
  return String(text)
    .split(/(`[^`]*`)/)
    .map((part, i) => {
      if (i % 2 === 1) return part.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return escapeSlack(part)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => `<${url}|${label.replace(/\|/g, '/')}>`)
        .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '\u0000$1\u0000')
        .replace(/__(?=\S)(.+?)(?<=\S)__/g, '\u0000$1\u0000')
        .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?!\w)/g, '$1_$2_')
        .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '~$1~')
        .replace(/\u0000/g, '*');
    })
    .join('');
}

/** Drop pull request references such as " (#13345)" or " (#1, #2)". */
const stripPrRefs = (text) => text.replace(/\s*\((?:#\d+(?:,\s*)?)+\)/g, '');

/** The first sentence of an item: a period, `!` or `?` followed by a new sentence. */
function firstSentence(text) {
  let inCode = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') inCode = !inCode;
    if (inCode || !'.!?'.includes(text[i])) continue;
    let j = i + 1;
    while (text[j] === '*' || text[j] === '_') j += 1;
    if (/\s/.test(text[j] ?? '') && /^\s+[*_`"(]*[A-Z0-9`]/.test(text.slice(j))) return text.slice(0, j);
  }
  return text;
}

/** Close the markdown a cut left open: a code span, bold, or a link. */
function closeOpenMarkdown(text) {
  let out = text.replace(/\[[^\]]*(\]\([^)]*)?$/, '').trimEnd();
  if ((out.match(/`/g) ?? []).length % 2) out = out.slice(0, out.lastIndexOf('`')).trimEnd();
  if ((out.match(/\*\*/g) ?? []).length % 2) out += '**';
  return out;
}

/**
 * One digest line: the first sentence, at most DIGEST_LINE_CHARS visible
 * characters. A bold label of three words or fewer ("**Workspace events.**")
 * says nothing alone, so the next sentence joins it.
 */
export function digestLine(item) {
  const flat = stripPrRefs(item.split('\n')[0]).trim();
  let sentence = firstSentence(flat);
  const label = sentence.match(/^\*\*([^*]+)\*\*$/);
  if (label && label[1].trim().split(/\s+/).length <= 3 && flat.length > sentence.length) {
    sentence = `${sentence} ${firstSentence(flat.slice(sentence.length).trim())}`;
  }
  const visible = (s) => s.replace(/\*\*|`|\[|\]\([^)]*\)/g, '');
  if (visible(sentence).length <= DIGEST_LINE_CHARS) return sentence;
  let cut = sentence;
  while (visible(cut).length > DIGEST_LINE_CHARS - 1) {
    const space = cut.lastIndexOf(' ', cut.length - 2);
    if (space <= 0) break;
    cut = cut.slice(0, space);
  }
  return `${closeOpenMarkdown(cut.replace(/[\s,;:(–—-]+$/, ''))}…`;
}

function formatHeading(heading) {
  return `*${HEADING_EMOJI.get(heading.toLowerCase()) ?? '📝'} ${escapeSlack(heading)}*`;
}

function digestLimit(heading) {
  if (heading === null) return DIGEST_LIMIT_UNTITLED;
  return DIGEST_LIMIT[heading.toLowerCase()] ?? DIGEST_LIMIT_OTHER;
}

/** Split text into chunks of at most `max` characters, at line breaks. */
function chunks(text, max) {
  const out = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = line.length > max ? `${line.slice(0, max - 1)}…` : line;
    if (current && current.length + 1 + piece.length > max) {
      out.push(current);
      current = piece;
    } else {
      current = current ? `${current}\n${piece}` : piece;
    }
  }
  if (current) out.push(current);
  return out;
}

const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text } });

/** Link "#13345" to its pull request. Runs on mrkdwn, outside code and links. */
function linkPrRefs(mrkdwn, repoUrl) {
  if (!repoUrl) return mrkdwn;
  return mrkdwn
    .split(/(`[^`]*`|<[^>]*>)/)
    .map((part, i) => (i % 2 ? part : part.replace(/(^|[\s(,])#(\d{2,})\b/g, `$1<${repoUrl}/pull/$2|#$2>`)))
    .join('');
}

function bulletLines(item, repoUrl) {
  const [first, ...nested] = item.split('\n');
  const line = (text) => linkPrRefs(inlineMrkdwn(text), repoUrl);
  return [
    `• ${line(first)}`,
    ...nested.map((text) => `    ◦ ${line(text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ''))}`),
  ];
}

/**
 * Both Slack payloads. `thread` is null when there are no notes.
 * @returns {{ message: object, thread: object | null }}
 */
export function buildPayloads({ channel, version, tag, title, notes, sha, actor, repoUrl, relUrl, commitUrl, runUrl }) {
  const sections = parseNotes(notes);
  const header = `🚀 Kortix ${tag} is live`;
  const sha8 = (sha || '').slice(0, 8) || 'unknown';
  const blocks = [{ type: 'header', text: { type: 'plain_text', text: header, emoji: true } }];
  if (title) blocks.push(section(`*${escapeSlack(title)}*`));
  for (const s of sections) {
    const limit = digestLimit(s.heading);
    const lines = s.items.slice(0, limit).map((item) => `• ${inlineMrkdwn(digestLine(item))}`);
    const more = s.items.length - limit;
    if (more > 0) lines.push(`_+${more} more in the thread_`);
    const head = s.heading ? `${formatHeading(s.heading)}\n` : '';
    blocks.push(section(`${head}${lines.join('\n')}`.slice(0, SECTION_CHARS)));
  }
  const commit = commitUrl && sha ? `<${commitUrl}|\`${sha8}\`>` : `\`${sha8}\``;
  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: `\`${version}\` · ${commit} · released by ${escapeSlack(actor || 'unknown')} · verified on api.kortix.com` }],
  });
  const buttons = [];
  if (relUrl) buttons.push({ type: 'button', style: 'primary', text: { type: 'plain_text', text: 'Full release notes' }, url: relUrl });
  if (runUrl) buttons.push({ type: 'button', text: { type: 'plain_text', text: 'Pipeline' }, url: runUrl });
  if (buttons.length) blocks.push({ type: 'actions', elements: buttons });

  const message = {
    channel,
    text: title ? `${header}: ${title}` : header,
    blocks,
    unfurl_links: false,
    unfurl_media: false,
  };
  if (sections.length === 0) return { message, thread: null };

  const threadBlocks = [];
  let used = 0;
  let cut = false;
  for (const s of sections) {
    const body = [
      ...(s.heading ? [formatHeading(s.heading)] : []),
      ...s.items.flatMap((item) => bulletLines(item, repoUrl)),
    ].join('\n');
    for (const text of chunks(body, SECTION_CHARS)) {
      if (threadBlocks.length >= MAX_BLOCKS - 1 || used + text.length > THREAD_CHARS) {
        cut = true;
        break;
      }
      threadBlocks.push(section(text));
      used += text.length;
    }
    if (cut) break;
  }
  if (cut) {
    threadBlocks.push(section(relUrl ? `<${relUrl}|The rest is in the release notes.>` : 'The rest is in the release notes.'));
  }
  const thread = {
    channel,
    text: `Release notes for Kortix ${tag}`,
    blocks: threadBlocks,
    unfurl_links: false,
    unfurl_media: false,
  };
  return { message, thread };
}

/** POST chat.postMessage with up to 5 attempts. Returns the response body. */
export async function postMessage(token, payload, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let error = 'no_response';
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (body.ok) return body;
      error = body.error ?? `http_${res.status}`;
    } catch (e) {
      error = e?.message ?? String(e);
    }
    console.log(`::warning::Slack attempt ${attempt}/5 failed: ${error}`);
    if (PERMANENT_ERRORS.has(error)) break;
    if (attempt < 5) await sleep(attempt * 3000);
  }
  throw new Error(`Slack chat.postMessage failed: ${error}`);
}

export async function main({ env = process.env, argv = process.argv, post = postMessage } = {}) {
  const payloads = buildPayloads({
    channel: env.SLACK_RELEASE_CHANNEL ?? '',
    version: env.VERSION ?? '',
    tag: env.TAG || `v${env.VERSION ?? ''}`,
    title: (env.TITLE ?? '').trim(),
    notes: env.NOTES ?? '',
    sha: env.SHA ?? '',
    actor: env.ACTOR ?? '',
    repoUrl: env.REPO_URL ?? '',
    relUrl: env.REL_URL ?? '',
    commitUrl: env.COMMIT_URL ?? '',
    runUrl: env.RUN_URL ?? '',
  });
  if (argv.includes('--dry-run')) {
    console.log(JSON.stringify(payloads, null, 2));
    return;
  }
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_RELEASE_CHANNEL) {
    console.log('::notice::SLACK_BOT_TOKEN / SLACK_RELEASE_CHANNEL not set — skipping Slack.');
    return;
  }
  const posted = await post(env.SLACK_BOT_TOKEN, payloads.message);
  console.log(`✓ Slack notified (${env.SLACK_RELEASE_CHANNEL})`);
  if (!payloads.thread) return;
  try {
    await post(env.SLACK_BOT_TOKEN, { ...payloads.thread, thread_ts: posted.ts });
    console.log('✓ Full release notes posted in the thread');
  } catch (error) {
    // The announcement is out. A missing thread reply is not worth a red release.
    console.log(`::warning::Release notes thread reply failed: ${error.message}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.log(`::error::${error.message}. Check SLACK_BOT_TOKEN (xoxb + chat:write), SLACK_RELEASE_CHANNEL (channel ID), and that the bot is in the channel.`);
    process.exit(1);
  });
}
