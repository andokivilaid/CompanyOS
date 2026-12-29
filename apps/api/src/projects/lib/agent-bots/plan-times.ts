import type { BotRunStep } from '@kortix/api-contract';

/**
 * The plan to store: each step keeps the time it was first in progress and the
 * time it was done, whoever sends the plan again. A step is the same one while
 * its title stays. A step nobody saw in progress has no start. Pure.
 */
export function withStepTimes(before: readonly BotRunStep[], next: readonly Pick<BotRunStep, 'title' | 'status'>[], now: Date): BotRunStep[] {
  const kept = [...before];
  const at = now.toISOString();
  return next.map(({ title, status }) => {
    const index = kept.findIndex((step) => step.title === title);
    // Two steps of one title: each takes its own times, in order.
    const old = index >= 0 ? kept.splice(index, 1)[0] : undefined;
    if (status === 'pending') return { title, status };
    const started = old?.started_at ?? (status === 'in_progress' ? at : undefined);
    if (status === 'in_progress') return { title, status, started_at: started! };
    return { title, status, ...(started ? { started_at: started } : {}), finished_at: old?.finished_at ?? at };
  });
}
