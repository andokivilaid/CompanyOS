import type { BotMessage, BotRun } from '@kortix/sdk';

import { parseSessionLink } from '../../markdown/session-link';

/** A session a reply draws on: the line over the reply lists it. */
export interface ReplySession {
  sessionId: string;
  /** The words of its link, so the list and the reply say one name; else the name the Agent gave the work. Null: the session's own title. */
  title: string | null;
}

const MARKDOWN_LINK = /\[([^\]\n]*)\]\(([^)\s]+)\)|(https?:\/\/[^\s)>\]]+)/g;

/**
 * The sessions behind each Agent post, by message id: the ones its text links
 * to, in order, then the ones its own session started for this ask that have
 * ended. Work that outlasts a post stands under that post, which said it
 * started, and again under the post that brings its result; while it runs, the
 * end of the chat shows it. Otherwise a session that an earlier post of the
 * same answer listed is not listed again. One session that the text links to
 * needs no line: the link says it. Pure.
 */
export function replySessions(messages: readonly BotMessage[], runs: readonly BotRun[]): Map<string, ReplySession[]> {
  const out = new Map<string, ReplySession[]>();
  const titles = new Map(runs.map((run) => [run.session_id.toLowerCase(), run.title.trim()]));
  const children = runs.filter((run) => run.trigger === 'child' && run.parent_session_id && run.finished_at);
  const ends = new Map(children.map((run) => [run.session_id.toLowerCase(), Date.parse(run.finished_at!)]));
  /** Per thread: when its last ask came, what its answer has listed since, and the work it said it started. */
  const asks = new Map<string, { at: number; listed: Set<string>; started: Set<string> }>();
  for (const message of messages) {
    const thread = message.thread_root_id ?? message.message_id;
    const at = Date.parse(message.created_at);
    if (message.author === 'person') {
      if (message.source !== 'notice') asks.set(thread, { at, listed: new Set(), started: new Set() });
      continue;
    }
    const ask = asks.get(thread) ?? { at, listed: new Set<string>(), started: new Set<string>() };
    const found = new Map<string, ReplySession>();
    const add = (id: string, words: string | null) => {
      const sessionId = id.toLowerCase();
      if (sessionId === message.session_id?.toLowerCase() || ask.listed.has(sessionId) || found.has(sessionId)) return;
      found.set(sessionId, { sessionId, title: words || titles.get(sessionId) || null });
    };
    for (const [, words, href, bare] of message.text.matchAll(MARKDOWN_LINK)) {
      const session = parseSessionLink(href ?? bare ?? '');
      if (session) add(session.sessionId, words?.trim() || null);
    }
    const linked = found.size;
    for (const run of children) {
      if (run.parent_session_id !== message.session_id) continue;
      const began = Date.parse(run.created_at);
      if (began < ask.at || began > at) continue;
      const id = run.session_id.toLowerCase();
      if (Date.parse(run.finished_at!) > at) {
        if (ask.started.has(id)) continue;
        ask.started.add(id);
      }
      add(run.session_id, null);
    }
    if (found.size === 0 || (found.size === 1 && linked === 1)) continue;
    for (const id of found.keys()) if (!ask.started.has(id) || ends.get(id)! <= at) ask.listed.add(id);
    out.set(message.message_id, [...found.values()]);
  }
  return out;
}
