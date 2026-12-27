import type { CallBinding, CallInput, GatewayConnector, GatewayDeps } from './gateway';
import type { ActionBinding } from './types';
import { mcpJsonRpcError, type ExecResult } from './call';
import { executeComposio } from './composio';

/**
 * The payload of a successful call without its binding's envelope:
 *   - composio: `data.result`;
 *   - mcp: `result.structuredContent ?? result.content`;
 *   - graphql: `data.data`;
 *   - every other binding: `data` itself.
 * `upstreamError` names a failure the upstream reported inside a 2xx answer:
 * an MCP JSON-RPC error or `isError` tool result, or GraphQL `errors` with no
 * data. `data` keeps the raw answer either way.
 */
export function callOutput(
  binding: CallBinding,
  data: unknown,
  secret?: string | null,
): { output: unknown; upstreamError?: string } {
  const body = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  if (binding === 'composio') return { output: body ? (body.result ?? null) : data };
  if (binding === 'mcp') {
    const rpcError = mcpJsonRpcError(data, secret);
    if (rpcError) return { output: null, upstreamError: `JSON-RPC ${rpcError}` };
    const result = body?.result && typeof body.result === 'object' ? (body.result as Record<string, unknown>) : null;
    if (!result) return { output: data };
    const output = result.structuredContent ?? result.content ?? null;
    if (result.isError !== true) return { output };
    const text = Array.isArray(result.content)
      ? result.content
          .map((item) => (item && typeof item === 'object' ? (item as { text?: unknown }).text : null))
          .filter((t): t is string => typeof t === 'string')
          .join('\n')
      : '';
    return { output, upstreamError: (text || 'MCP tool returned isError').slice(0, 2000) };
  }
  if (binding === 'graphql') {
    const output = body ? (body.data ?? null) : data;
    const errors = Array.isArray(body?.errors) ? (body.errors as unknown[]) : [];
    const noData =
      output == null ||
      (typeof output === 'object' && Object.values(output as Record<string, unknown>).every((v) => v == null));
    if (errors.length === 0 || !noData) return { output };
    const messages = errors
      .map((e) => (e && typeof e === 'object' ? (e as { message?: unknown }).message : null))
      .filter((m): m is string => typeof m === 'string');
    return { output, upstreamError: (messages.join('; ') || 'GraphQL errors').slice(0, 2000) };
  }
  return { output: data };
}


/** A Composio tool call on the connection's server-owned account and session. */
export async function runComposioAction(
  deps: GatewayDeps,
  input: CallInput,
  connector: GatewayConnector,
  b: ActionBinding,
  executionArgs: Record<string, unknown>,
  inputSchema?: Record<string, unknown> | null,
  signal?: AbortSignal,
): Promise<ExecResult> {
  if (b.kind !== 'composio') {
    throw new Error(`composio connector has unexpected binding kind "${b.kind}"`);
  }
  if (!connector.connectionId) throw new Error('composio_connection_missing');
  const persistedSessionId =
    typeof connector.connectionMetadata?.session_id === 'string'
      ? connector.connectionMetadata.session_id
      : null;
  const connectedAccountId =
    typeof connector.connectionMetadata?.connected_account_id === 'string'
      ? connector.connectionMetadata.connected_account_id
      : null;
  const runner = deps.executeComposio ?? executeComposio;
  return await runner({
    projectId: input.projectId,
    connectorSlug: input.connectorSlug,
    connectionId: connector.connectionId,
    sessionId: persistedSessionId,
    toolkit: b.toolkit,
    toolSlug: b.toolSlug,
    args: executionArgs,
    connectedAccountId,
    inputSchema,
    ...(signal ? { signal } : {}),
  });
}
