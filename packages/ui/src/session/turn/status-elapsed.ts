export interface StatusElapsedState {
  status: string;
  working: boolean;
  startedAtMs: number;
  elapsedMs: number;
}

export interface StatusElapsedInput {
  status: string;
  working: boolean;
  nowMs: number;
}

export function statusElapsedFrame(
  previous: StatusElapsedState | undefined,
  input: StatusElapsedInput,
): StatusElapsedState {
  if (!previous || previous.status !== input.status || previous.working !== input.working) {
    return {
      status: input.status,
      working: input.working,
      startedAtMs: input.nowMs,
      elapsedMs: 0,
    };
  }

  const elapsedMs = input.working ? Math.max(0, input.nowMs - previous.startedAtMs) : 0;
  // The same state when nothing moved: a settled turn's mount tick must not
  // re-render the turn (KRTX-5806).
  return elapsedMs === previous.elapsedMs ? previous : { ...previous, elapsedMs };
}
