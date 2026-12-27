import { describe, expect, test } from 'bun:test';

import { originOf, type OriginCommand, type OriginTask, type OriginTurn } from './message-origin';

const CHAT = 'chat-session';
const CHILD = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const CR = '00000000-0000-4000-8000-0000000000d1';
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, seconds));

const command = (extra: Partial<OriginCommand>): OriginCommand => ({
  sessionId: CHAT, source: 'ui', key: null, noticeKeys: [], wireIds: [], silent: false, triggerSlug: null, changeRequest: null, createdAt: at(0), ...extra,
});
const turn = (messageId: string | null, startedAt: Date): OriginTurn => ({ sessionId: CHAT, messageId, startedAt });
const tasks = new Map<string, OriginTask>([
  [CHILD, { taskId: 'task-1', title: 'Find competitors' }],
  [OTHER, { taskId: 'task-2', title: 'Draft a reply' }],
]);
const post = (seconds: number, text = 'Done.', sessionId = CHAT) => ({ sessionId, text, createdAt: at(seconds) });
const finished = (id: string) => `subagent-finished:${id}:msg_1`;

describe('originOf', () => {
  test('the report of a finished task names the task', () => {
    const commands = [command({ source: 'system:subagent-finished', key: finished(CHILD), noticeKeys: [finished(CHILD)], wireIds: ['m1'] })];
    expect(originOf(post(5), { turns: [turn('m1', at(2))], commands, tasks, people: [] })).toEqual({ kind: 'task', id: 'task-1', label: 'Find competitors' });
  });

  test('two reports in one turn: the task the post links to, and no guess when it links to neither', () => {
    const commands = [command({ source: 'system:subagent-finished', key: finished(CHILD), noticeKeys: [finished(CHILD), finished(OTHER)], wireIds: ['m1'] })];
    const input = { turns: [turn('m1', at(2))], commands, tasks, people: [] };
    expect(originOf(post(5, `Ready. [Open](https://app.example.test/workspaces/w/sessions/${OTHER})`), input)).toEqual({ kind: 'task', id: 'task-2', label: 'Draft a reply' });
    expect(originOf(post(5), input)).toBeNull();
  });

  test('a report that joined a turn a person started is found by the session it links to', () => {
    const input = { turns: [turn('m1', at(2))], commands: [command({ wireIds: ['m1'] })], tasks, people: [] };
    expect(originOf(post(5, `Ready: https://app.example.test/workspaces/w/sessions/${CHILD}.`), input)?.id).toBe('task-1');
  });

  test('a post of the task\'s own session names that task', () => {
    expect(originOf(post(5, 'Half way.', CHILD), { turns: [], commands: [], tasks, people: [] })?.id).toBe('task-1');
  });

  test('suggestions: the request carries no wire id, so the newest one before the turn started it', () => {
    const commands = [
      command({ source: 'bot', key: `agent-suggest:${CHAT}:1`, createdAt: at(1) }),
      command({ source: 'bot', key: `agent-task-note:${CHAT}:x`, silent: true, createdAt: at(2) }),
    ];
    expect(originOf(post(9), { turns: [turn('m1', at(3))], commands, tasks, people: [] })).toEqual({ kind: 'suggestions', id: null, label: null });
  });

  test('the person wrote while the Agent looked for suggestions: the post may answer them, so it claims no origin', () => {
    const facts = { turns: [turn('m1', at(3))], commands: [command({ source: 'bot', key: `agent-suggest:${CHAT}:1`, createdAt: at(1) })], tasks };
    expect(originOf(post(9), { ...facts, people: [at(5)] })).toBeNull();
    expect(originOf(post(9), { ...facts, people: [at(0), at(12)] })?.kind).toBe('suggestions');
  });

  test('a person\'s message has no origin: a request before it does not claim the answer', () => {
    const commands = [command({ source: 'bot', key: `agent-suggest:${CHAT}:1`, createdAt: at(1) }), command({ wireIds: ['m2'], createdAt: at(4) })];
    expect(originOf(post(9), { turns: [turn('m1', at(2)), turn('m2', at(5))], commands, tasks, people: [] })).toBeNull();
  });

  test('a reminder, a trigger, a channel and a merged change request', () => {
    const from = (extra: Partial<OriginCommand>) => originOf(post(5), { turns: [turn('m1', at(2))], commands: [command({ wireIds: ['m1'], ...extra })], tasks, people: [] });
    expect(from({ source: 'trigger:reminder' })).toEqual({ kind: 'reminder', id: null, label: null });
    expect(from({ source: 'trigger:cron', triggerSlug: 'daily-digest' })).toEqual({ kind: 'trigger', id: 'daily-digest', label: 'daily-digest' });
    expect(from({ source: 'slack' })).toEqual({ kind: 'channel', id: 'slack', label: null });
    expect(from({ source: 'system:cr-merged', key: `cr-merged:${CR}`, noticeKeys: [`cr-merged:${CR}`], changeRequest: '151' })).toEqual({ kind: 'change_request', id: CR, label: '151' });
    expect(from({ source: 'system:approval-resume' })).toBeNull();
  });

  test('no turn yet, or no session: no origin', () => {
    expect(originOf(post(5), { turns: [], commands: [], tasks, people: [] })).toBeNull();
    expect(originOf({ ...post(5), sessionId: null }, { turns: [], commands: [], tasks, people: [] })).toBeNull();
  });
});
