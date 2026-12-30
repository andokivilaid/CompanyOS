'use client';

import type { SessionLogTurn } from '@kortix/sdk';
import { useRuntimeSessionTodo } from '@kortix/sdk/react';
import { useEffect, useMemo } from 'react';
import { create } from 'zustand';

import { parseTodos, type TodoItem } from '../tool/shared/todo-helpers';
import { PLAN_TOOL } from './plan-anchor';

/** The plan of a session, read from its own log: the steps of the last `update_plan` call that was not refused. Empty: it wrote none. Pure. */
export function planOfTurns(turns: readonly Pick<SessionLogTurn, 'blocks'>[]): TodoItem[] {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const blocks = turns[t]!.blocks;
    for (let b = blocks.length - 1; b >= 0; b -= 1) {
      const block = blocks[b]!;
      if (block.type !== 'tool_call' || block.name !== PLAN_TOOL || block.status === 'error' || block.result?.is_error) continue;
      const steps = (block.input as { steps?: unknown } | null)?.steps;
      // Arguments still streaming in are not a plan yet: the one before stays.
      const plan = Array.isArray(steps) ? parseTodos(steps.map((step) => ({ content: (step as { title?: unknown } | null)?.title, status: (step as { status?: unknown } | null)?.status }))) : [];
      if (plan.length > 0) return plan;
    }
  }
  return [];
}

const NONE: TodoItem[] = [];
const same = (a: readonly TodoItem[], b: readonly TodoItem[]) =>
  a.length === b.length && a.every((step, i) => step.content === b[i]!.content && step.status === b[i]!.status);

/** The plan the open transcript holds, by runtime session id: the panel's card reads it without the log. */
const usePlans = create<Record<string, TodoItem[]>>(() => ({}));

/** The transcript says which plan its log holds. */
export function usePublishSessionPlan(sessionId: string, turns: readonly SessionLogTurn[]) {
  const plan = useMemo(() => planOfTurns(turns), [turns]);
  useEffect(() => {
    if (sessionId && !same(usePlans.getState()[sessionId] ?? NONE, plan)) usePlans.setState({ [sessionId]: plan });
  }, [sessionId, plan]);
}

/** A session's plan: the one in its log, else the todo list of a session an older runtime wrote. */
export function useSessionPlan(sessionId: string): TodoItem[] {
  const { data } = useRuntimeSessionTodo(sessionId);
  const written = usePlans((state) => state[sessionId] ?? NONE);
  return useMemo(() => (written.length > 0 ? written : parseTodos(data)), [written, data]);
}
