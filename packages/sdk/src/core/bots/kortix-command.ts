import type { RuntimeEvent } from '../stream/event-stream';

/** A shell command that runs the `kortix` CLI. */
const KORTIX_CLI = /\bkortix\s/;

type Call = { type?: unknown; status?: unknown; input?: unknown };

const ranKortix = (call: Call) => KORTIX_CLI.test(String((call.input as { command?: unknown } | null | undefined)?.command ?? ''));

/**
 * The ids of the finished `kortix` CLI calls a runtime event carries, in either
 * transcript wire: a tool part (`message.part.updated`), or the tool calls of a
 * session-log message (`log.message`). The CLI is how an agent opens what a
 * person decides (a change request, a review), and no event names that.
 */
export function finishedKortixCalls(event: RuntimeEvent): string[] {
  const type: string = event.type;
  const payload = (event as { properties?: unknown }).properties as
    | { part?: Call & { callID?: string; state?: Call }; message?: { blocks?: (Call & { call_id?: string })[] } }
    | undefined;
  if (type === 'message.part.updated') {
    const part = payload?.part;
    return part?.type === 'tool' && part.callID && part.state?.status === 'completed' && ranKortix(part.state) ? [part.callID] : [];
  }
  if (type !== 'log.message') return [];
  return (payload?.message?.blocks ?? []).flatMap((block) =>
    block.type === 'tool_call' && block.call_id && block.status === 'complete' && ranKortix(block) ? [block.call_id] : [],
  );
}
