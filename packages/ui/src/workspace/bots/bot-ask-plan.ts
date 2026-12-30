import type { NeedsYouItem, SessionAsk } from '@kortix/sdk';

import { askCameAfter } from '../../session/status/work-waits-on-ask';
import type { ConversationItem } from './bot-conversation-items';

/** One session whose question, tool permission or connector approval is answered at the end of the Agent's chat. */
export interface BotSessionAsk {
  sessionId: string;
  /** The thread it works for; null for a session that is no thread worker (a background task, an older chat). */
  root: string | null;
  item: NeedsYouItem;
}

export interface BotAskPlan {
  /** The thread workers first, then the other sessions, each once. */
  sessions: BotSessionAsk[];
  /** Access an agent or a person asked for. It needs no session on screen: the asks API decides it. */
  access: SessionAsk[];
  /** Finished work the review card asks about: submitted outputs, then change requests. */
  work: NeedsYouItem[];
  /** What needs its own page: a decision, a goal, an access request no session carries. */
  pages: NeedsYouItem[];
  /** Access items the asks list does not hold yet: it is older than the feed, or the ask was just decided. */
  missing: string[];
}

const isOutput = (item: NeedsYouItem) => item.kind === 'review' && item.review_kind === 'output';
const isFinishedWork = (item: NeedsYouItem) => isOutput(item) || item.kind === 'change_request';
/** The id the item has in its own store (`review:<uuid>`, `cr:<id>`). */
const storeId = (item: NeedsYouItem) => item.id.slice(item.id.indexOf(':') + 1);

/** Finished work as the card counts it. Pure. */
export const reviewOfItem = (item: NeedsYouItem) => ({ id: item.id, at: item.created_at });

/**
 * When the person last wrote in the chat (ISO). With none in the loaded pages
 * and older ones left, the oldest loaded message stands in: they wrote before
 * it at the latest. Pure.
 */
export function lastWroteAt(messages: readonly { author: string; created_at: string }[], hasOlder: boolean): string | null {
  const last = messages.findLast((message) => message.author === 'person')?.created_at;
  return last ?? (hasOlder ? (messages[0]?.created_at ?? null) : null);
}

/** The finished work as the card reads it. Pure. */
export function finishedWork(items: readonly NeedsYouItem[]) {
  return {
    outputs: items.filter(isOutput).map((item) => ({ id: storeId(item), title: item.title })),
    requests: items.filter((item) => item.kind === 'change_request').map((item) => ({ cr_id: storeId(item), title: item.title })),
  };
}

/** Sort what waits on the person for one Agent by where it is answered. Pure. */
export function botAskPlan(input: {
  botId: string;
  items: readonly NeedsYouItem[];
  /** The open asks the viewer may decide; undefined while they load. */
  asks: readonly SessionAsk[] | undefined;
  /** Worker session id → its thread. */
  roots: ReadonlyMap<string, string>;
  /** A session whose asks the chat draws already. */
  drawnSessionId?: string | null;
}): BotAskPlan {
  const askByItem = new Map((input.asks ?? []).map((ask) => [`ask:${ask.id}`, ask]));
  const sessions = new Map<string, BotSessionAsk>();
  const plan: BotAskPlan = { sessions: [], access: [], work: [], pages: [], missing: [] };
  for (const item of input.items) {
    // A ready task is no ask: its own card says it.
    if (item.bot_id !== input.botId || item.kind === 'task_ready') continue;
    if (item.kind === 'access' || (item.kind === 'grant' && item.session_id)) {
      const ask = askByItem.get(item.id);
      if (!ask) plan.missing.push(item.id);
      else if (!input.drawnSessionId || (ask.session_id !== input.drawnSessionId && ask.surface_session_id !== input.drawnSessionId)) plan.access.push(ask);
    } else if (item.session_id && (item.kind === 'question' || item.kind === 'permission' || item.kind === 'approval')) {
      if (item.session_id !== input.drawnSessionId && !sessions.has(item.session_id)) {
        sessions.set(item.session_id, { sessionId: item.session_id, root: input.roots.get(item.session_id) ?? null, item });
      }
    } else if (isFinishedWork(item)) plan.work.push(item);
    else plan.pages.push(item);
  }
  const all = [...sessions.values()];
  plan.sessions = [...all.filter((ask) => ask.root), ...all.filter((ask) => !ask.root)];
  return plan;
}

/**
 * Whether a session's read audit is older than the connector approval that
 * waits: it does not list the call, so its card would draw nothing. Pure.
 */
export function auditMissesApproval(item: Pick<NeedsYouItem, 'id' | 'kind'>, actions: readonly { execution_id: string }[] | undefined): boolean {
  return item.kind === 'approval' && actions !== undefined && !actions.some((action) => `call:${action.execution_id}` === item.id);
}

/**
 * Whether the chat's working line gives way to the card that asks the person:
 * the Agent waits, it does not work. True for the line of the work that asked,
 * and for a line with nothing newer than the ask behind it. A message the
 * person sent after the ask is new work, so its line stays. `sentAt`: when the
 * person last wrote (ISO). Pure.
 */
export function workWaitsOnAsk(work: Extract<ConversationItem, { kind: 'working' }>, plan: Pick<BotAskPlan, 'sessions' | 'access'>, sentAt: string | null): boolean {
  const asks = [
    ...plan.sessions.map((ask) => ({ sessions: [ask.sessionId], root: ask.root, at: ask.item.created_at })),
    ...plan.access.map((ask) => ({ sessions: [ask.session_id, ask.surface_session_id], root: null, at: ask.asked_at })),
  ];
  return asks.some((ask) => {
    if (ask.root !== null && ask.root === work.rootId) return true;
    if ([work.sessionId, work.workSessionId].some((id) => id && ask.sessions.includes(id))) return true;
    // A named line is other work, by its title: it goes on beside the ask.
    return !work.about && askCameAfter(ask.at, sentAt);
  });
}
