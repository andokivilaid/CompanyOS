/**
 * System notifications of the desktop app: each one says who needs what, and
 * takes the answer where the system has buttons and a reply field.
 *
 * A question or an approval is looked up first (`listSessionAsks`), so the
 * notification carries the agent's name, what it wants, and the ask to answer.
 * With no ask found it still shows, and a click opens the chat.
 */

import {
  answerSessionAsk,
  listSessionAsks,
  resolveApproval,
  type SessionAsk,
  type SessionAsksResponse,
} from '@kortix/sdk';
import { findCachedProjectSession, qk } from '@kortix/sdk/react';
import { agentDisplayName } from '@kortix/shared';

import {
  closeDesktopNotification,
  showDesktopNotification,
  type DesktopNotificationAnswer,
} from './desktop';
import { getSharedQueryClient } from './query-client-singleton';
import { quickOptions } from './quick-options';
import type { WebNotificationPayload } from './web-notifications';

/** The words, set by `NotificationHost`. Without them a notification keeps its payload's own. */
export interface DesktopNotificationCopy {
  needsOk: (agent: string) => string;
  hasQuestion: (agent: string) => string;
  finished: (agent: string) => string;
  stopped: (agent: string) => string;
  allow: string;
  deny: string;
  reply: string;
  notSent: string;
  notSentBody: string;
}

let copy: DesktopNotificationCopy | null = null;
export function setDesktopNotificationCopy(next: DesktopNotificationCopy | null) {
  copy = next;
}

/** What a button or a reply does. */
type AskReply = { ask: SessionAsk; options: string[] };

export interface DesktopNotificationPlan {
  title: string;
  body: string;
  actions: string[];
  reply: string | undefined;
  answer: AskReply | null;
}

/** Longer than this, the system may cut the line: then nobody allows it unread, the chat shows it whole. */
const DECIDE_CHARS = 140;
/** macOS and Windows show this many buttons. */
const MAX_BUTTONS = 3;

/** The open ask a notification is about: the newest of its session, of its kind. Pure. */
export function askOf(asks: readonly SessionAsk[], payload: Pick<WebNotificationPayload, 'type' | 'sessionId'>): SessionAsk | null {
  if (payload.type !== 'question' && payload.type !== 'permission') return null;
  return (
    asks.find(
      (ask) =>
        (ask.session_id === payload.sessionId || ask.surface_session_id === payload.sessionId) &&
        (ask.kind === 'question') === (payload.type === 'question'),
    ) ?? null
  );
}

/** What the notification says and offers. Pure. */
export function planDesktopNotification(
  payload: WebNotificationPayload,
  { ask, agent, words }: { ask: SessionAsk | null; agent: string; words: DesktopNotificationCopy | null },
): DesktopNotificationPlan {
  const plain = { title: payload.title, body: payload.body, actions: [], reply: undefined, answer: null };
  if (!words) return plain;
  const subject = payload.entityLabel;
  switch (payload.type) {
    case 'completion':
      return { ...plain, title: words.finished(agent), body: [subject, payload.changeRequest?.detail].filter(Boolean).join(' · ') || payload.body };
    case 'error':
      return { ...plain, title: words.stopped(agent), body: [subject, payload.preview].filter(Boolean).join(': ') || payload.body };
    case 'permission': {
      if (!ask) return { ...plain, title: words.needsOk(agent) };
      // Standing access is a bigger yes than one call: it is read in the chat.
      const oneCall = ask.kind === 'permission' || ask.kind === 'approval';
      const decide = oneCall && ask.title.length <= DECIDE_CHARS;
      return {
        title: words.needsOk(agent),
        body: ask.title,
        actions: decide ? [words.allow, words.deny] : [],
        reply: undefined,
        answer: decide ? { ask, options: [] } : null,
      };
    }
    case 'question': {
      const questions = ask?.question?.questions ?? [];
      const only = questions.length === 1 ? questions[0]! : null;
      if (!ask || !only) return { ...plain, title: words.hasQuestion(agent) };
      const options = quickOptions(ask);
      const buttons = options.length <= MAX_BUTTONS ? options : [];
      const free = only.custom !== false && !only.multiple;
      return {
        title: words.hasQuestion(agent),
        body: only.question,
        actions: buttons,
        reply: free ? words.reply : undefined,
        answer: buttons.length > 0 || free ? { ask, options: buttons } : null,
      };
    }
    default:
      return plain;
  }
}

/** Send what the person pressed or typed. Throws when Kortix refuses it (already answered, no access). */
export async function sendAskAnswer(
  projectId: string,
  { ask, options }: AskReply,
  answer: { type: 'action'; index: number } | { type: 'reply'; text: string },
): Promise<void> {
  if (answer.type === 'reply') {
    if (ask.kind !== 'question') throw new Error('Only a question takes a reply.');
    await answerSessionAsk(projectId, ask.id, { answers: [[answer.text]] });
  } else if (ask.kind === 'question') {
    const label = options[answer.index];
    if (label === undefined) throw new Error('Unknown answer.');
    await answerSessionAsk(projectId, ask.id, { answers: [[label]] });
  } else {
    // Exactly the two buttons it was shown with: anything else decides nothing.
    if (answer.index !== 0 && answer.index !== 1) throw new Error('Unknown answer.');
    const allow = answer.index === 0;
    if (ask.kind === 'approval') await resolveApproval(projectId, ask.request_id, allow ? 'approve' : 'deny');
    else await answerSessionAsk(projectId, ask.id, { reply: allow ? 'once' : 'reject' });
  }
}

/** The live stream can be ahead of the stored ask: look again before giving up. */
const LOOKUP_WAITS_MS = [0, 500, 1200];

async function findAsk(projectId: string, payload: WebNotificationPayload): Promise<SessionAsk | null> {
  if (payload.type !== 'question' && payload.type !== 'permission') return null;
  for (const wait of LOOKUP_WAITS_MS) {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const found = await listSessionAsks(projectId)
      .then(({ asks }) => askOf(asks, payload))
      .catch(() => null);
    if (found) return found;
  }
  return null;
}

type Shown = { projectId: string | null; answer: AskReply | null; at: number; open: () => void };
const shown = new Map<string, Shown>();
const MAX_SHOWN = 50;
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener('kortix-desktop-notification', (event) => {
    let answer: DesktopNotificationAnswer;
    try {
      answer = JSON.parse((event as CustomEvent<string>).detail);
    } catch {
      return;
    }
    void onAnswer(answer);
  });
  // An ask settled anywhere else takes its notification away.
  getSharedQueryClient()?.getQueryCache().subscribe(({ query, type }) => {
    if (type !== 'updated' || shown.size === 0) return;
    const data = query.state.data as SessionAsksResponse | undefined;
    if (!Array.isArray(data?.asks) || data.total > data.asks.length) return;
    for (const [id, { projectId, answer, at }] of shown) {
      if (!answer || !projectId || query.state.dataUpdatedAt <= at) continue;
      if (JSON.stringify(query.queryKey) !== JSON.stringify(qk.project.asks(projectId))) continue;
      if (data.asks.some((ask) => ask.id === answer.ask.id)) continue;
      shown.delete(id);
      void closeDesktopNotification(id);
    }
  });
}

async function onAnswer(answer: DesktopNotificationAnswer) {
  const one = shown.get(answer.id);
  if (!one) return;
  if (answer.type === 'click') return one.open();
  shown.delete(answer.id);
  if (!one.answer || !one.projectId) return one.open();
  const { projectId } = one;
  try {
    await sendAskAnswer(projectId, one.answer, answer);
  } catch {
    // The window may be hidden: say it where the person answered.
    if (!copy) return;
    shown.set(answer.id, { ...one, answer: null, at: Date.now() });
    await showDesktopNotification({ id: answer.id, title: copy.notSent, body: copy.notSentBody });
  } finally {
    const client = getSharedQueryClient();
    for (const key of [qk.project.asks, qk.project.needsInput, qk.project.reviewSummary, qk.project.needsYou]) {
      void client?.invalidateQueries({ queryKey: key(projectId) });
    }
  }
}

/** Show `payload` as a system notification. False: the system refused it. */
export async function notifyOnDesktop(
  payload: WebNotificationPayload,
  { projectId, silent, open }: { projectId: string | null; silent: boolean; open: () => void },
): Promise<boolean> {
  listen();
  const ask = projectId ? await findAsk(projectId, payload) : null;
  const cache = getSharedQueryClient();
  const session =
    projectId && payload.sessionId && cache
      ? findCachedProjectSession(cache, projectId, (row) => row.session_id === payload.sessionId)
      : undefined;
  const slug = ask?.agent_name ?? session?.agent_name;
  const plan = planDesktopNotification(payload, { ask, agent: slug ? agentDisplayName(slug) : 'Kortix', words: copy });
  const id = payload.tag ?? `notification:${Date.now()}`;
  shown.delete(id);
  shown.set(id, { projectId, answer: plan.answer, at: Date.now(), open });
  if (shown.size > MAX_SHOWN) shown.delete(shown.keys().next().value!);
  const ok = await showDesktopNotification({ id, title: plan.title, body: plan.body, actions: plan.actions, reply: plan.reply, silent });
  if (!ok) shown.delete(id);
  return ok;
}
