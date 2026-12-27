/**
 * A call that waits on the person: it started a connector sign-in the person
 * finishes on its Connect card, or it asked the person to take over the
 * browser (`request_human`, its card under the call). Like a question or a
 * setup link in text, it waits on the person: it
 * stands alone (`segment-turn.ts`), stays out of the settled-turn fold
 * (`work-split.ts`) and out of an agent's run (`session-log/turns/agent-runs.ts`).
 * A call that failed started nothing: an error, a shell command that exited
 * non-zero, or a `kortix_connectors` result with `ok: false`
 * (`toolCallConnectorSignIns`, `toolCallBrowserRequest`). Internal: not exported from the segments barrel.
 */
import type { Part } from '../../runtime/client';
import type { ToolCallBlock } from '../../session-log/types';
import { isToolPart } from '../parts';
import { toolCallBrowserRequest } from '../tools/browser-request';
import { toolCallConnectorSignIns } from '../tools/connector-sign-in';

/** A session-log tool call that started a connector sign-in or asked the person to take over the browser. */
export function callWaitsOnPerson(call: ToolCallBlock): boolean {
  return toolCallConnectorSignIns(call).length > 0 || toolCallBrowserRequest(call) !== null;
}

/**
 * The same rule for a v1 tool part, read as the block it came from: its
 * output is the result text, and its exit code rides `state.metadata.exit`.
 */
export function partWaitsOnPerson(part: Part): boolean {
  if (!isToolPart(part)) return false;
  const state = part.state as { status?: string; input?: unknown; output?: unknown; metadata?: { exit?: unknown } };
  const status = state.status === 'error' ? 'error' : state.status === 'completed' ? 'complete' : 'running';
  const exit = state.metadata?.exit;
  const call: Pick<ToolCallBlock, 'name' | 'input' | 'status' | 'result'> = {
    name: part.tool,
    input: state.input,
    status,
    result:
      status === 'complete'
        ? {
            content: [{ type: 'text', text: typeof state.output === 'string' ? state.output : '' }],
            is_error: false,
            ...(typeof exit === 'number' ? { exit_code: exit } : {}),
          }
        : undefined,
  };
  return toolCallConnectorSignIns(call).length > 0 || toolCallBrowserRequest(call) !== null;
}
