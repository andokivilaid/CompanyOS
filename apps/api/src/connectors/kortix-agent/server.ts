/**
 * Kortix's agent-identity MCP servers: MCP Streamable HTTP, JSON responses.
 *
 * `POST /<service>` with `Authorization: Bearer <the account's credential>`
 * (./state.ts). Answers `initialize`, `ping`, `tools/list` and `tools/call`;
 * HTTP 401 when the credential is missing or not this service's, so the
 * gateway marks it rejected; a tool error (`isError`) for a refused call,
 * and for every call while the workspace's flag for the service is off
 * (`agent_vault`, `agent_payments`, `platinum_browser`): however the connector was added, nothing stored is read.
 * With `kortix_v2_ux` on, also for every call from a session whose agent's own
 * capability list (`agent_profiles.capabilities`, ./agent-capabilities.ts)
 * leaves the service out.
 *
 * Browser (`/browser`) keeps no state in its credential: its
 * Bearer is the gateway's signed per-call token (./browser/call-token.ts),
 * which names the account and the calling session.
 *
 * {@link dispatchKortixAgentMcp} is the in-process entry `../egress.ts` uses
 * for every request to `https://agent.mcp.kortix.com` (./host.ts).
 */
import { featureDisabledBody } from '../../feature-flags/gate';
import { projectFeatureFlagEnabled } from '../../feature-flags/for-project';
import type { FeatureFlagKey } from '../../feature-flags/registry';
import { bearerToken } from '../../shared/bearer-token';
import { logger } from '../../lib/logger';
import { markTiming } from '../../lib/server-timing';
import { kortixAgentTools, toolListing } from './catalog';
import { TOOLBOX_RENAMED_TOOLS } from './toolbox';
import { KORTIX_CALLER_HEADER, verifyCaller } from '../../shared/in-process-caller';
import { KORTIX_CALLER_SESSION_HEADER, kortixAgentServiceForUrl, type KortixAgentService } from './host';
import { readBrowserCallToken } from './browser/call-token';
import { type AccountState, decodeAccountState, InvalidAccountToken, updateAccountState } from './state';
import { type AgentTool, ToolInputError } from './tool';
import { capabilityOfService } from './agent-capabilities';
import { sessionMayUseCapability } from './agent-capabilities-db';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];

const SERVICE_TITLES: Record<KortixAgentService, string> = {
  vault: 'Kortix Vault',
  payments: 'Kortix Agentic Payments',
  browser: 'Browser',
  kortix: 'Kortix',
  toolbox: 'Kortix Toolbox',
};

/** The workspace flag a service ships behind; null: it is in every workspace. */
const SERVICE_FLAGS: Record<KortixAgentService, FeatureFlagKey | null> = {
  vault: 'agent_vault',
  payments: 'agent_payments',
  browser: 'platinum_browser',
  kortix: null,
  toolbox: null,
};

let flagEnabled: (projectId: string, key: FeatureFlagKey) => Promise<boolean> = projectFeatureFlagEnabled;
/** Tests answer the flag; never called in production. */
export function setKortixAgentFlagForTests(fn: ((projectId: string, key: FeatureFlagKey) => Promise<boolean>) | null): void {
  flagEnabled = fn ?? projectFeatureFlagEnabled;
}

type CapabilityCheck = typeof sessionMayUseCapability;
let capabilityAllowed: CapabilityCheck = sessionMayUseCapability;
/** Tests answer the per-agent capability check; never called in production. */
export function setKortixAgentCapabilityForTests(fn: CapabilityCheck | null): void {
  capabilityAllowed = fn ?? sessionMayUseCapability;
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };
interface Rpc { id: string | number; method: string; params: Record<string, unknown> }

const rpcError = (id: unknown, code: number, message: string, status = 400): Answer => ({
  status,
  body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
});

const UNAUTHORIZED = (description: string): Answer => ({
  status: 401,
  body: { error: 'invalid_token', error_description: description },
  headers: { 'WWW-Authenticate': `Bearer error="invalid_token", error_description="${description}"` },
});

/**
 * The result in both MCP shapes. A file's bytes (`content_base64`, the Browser's `downloads`) go in
 * `structuredContent` only: the text names where they are, so the answer carries them once under the
 * gateway's answer cap.
 */
export function toolResult(output: unknown): Record<string, unknown> {
  const structured = output && typeof output === 'object' && !Array.isArray(output) ? (output as Record<string, unknown>) : { result: output };
  const bytes = structured.content_base64;
  const text = typeof bytes === 'string' ? { ...structured, content_base64: `${bytes.length} base64 characters in structuredContent.content_base64` } : structured;
  return { content: [{ type: 'text', text: JSON.stringify(text) }], structuredContent: structured };
}

const toolError = (message: string) => ({ content: [{ type: 'text', text: message }], isError: true });

let clock = () => Date.now();
let sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tests fix the clock and make waits advance it; never called in production. */
export function setKortixAgentClockForTests(fn: (() => number) | null, wait?: (ms: number) => Promise<void>): void {
  clock = fn ?? (() => Date.now());
  sleep = wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

type Caller = { sessionId: string | null; userId: string | null; actingAs?: boolean };

async function callTool(service: KortixAgentService, rpc: Rpc, state: AccountState, caller: Caller | null, request: Request): Promise<Answer> {
  const name = rpc.params.name;
  if (typeof name !== 'string') return rpcError(rpc.id, -32602, 'Invalid params: name must be a tool name');
  // A renamed Toolbox tool answers to its old name too.
  const toolName = service === 'toolbox' ? (TOOLBOX_RENAMED_TOOLS[name] ?? name) : name;
  const tool = kortixAgentTools(service).find((t) => t.name === toolName) as AgentTool<Record<string, unknown>> | undefined;
  if (!tool) return rpcError(rpc.id, -32602, `Unknown tool: ${name}. tools/list names the ${SERVICE_TITLES[service]} tools.`);
  markTiming('mcp');
  const flag = SERVICE_FLAGS[service];
  if (flag && !(await flagEnabled(state.projectId, flag))) {
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(featureDisabledBody(flag).error) } };
  }
  // The calling session's agent must hold the capability too (Bots, `kortix_v2_ux`). The Browser's
  // signed token names its session; the gateway names it for the others, after every declared header.
  const capability = capabilityOfService(service);
  const callerSession = caller?.sessionId ?? (request.headers.get(KORTIX_CALLER_SESSION_HEADER) || null);
  if (capability && !(await capabilityAllowed(state.projectId, callerSession, capability))) {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: rpc.id,
        result: toolError(`${SERVICE_TITLES[service]} is off for this agent. A person who configures the agent can turn it on in the agent's Capabilities.`),
      },
    };
  }
  const args = rpc.params.arguments && typeof rpc.params.arguments === 'object' ? (rpc.params.arguments as Record<string, unknown>) : {};
  let current = state;
  const ctx = {
    get state() { return current; },
    update: async (mutate: (data: Record<string, unknown>) => Record<string, unknown>) => {
      current = await updateAccountState(current, mutate);
      return current.data;
    },
    now: () => clock(),
    sleep: (ms: number) => sleep(ms),
    caller,
    sessionId: request.headers.get(KORTIX_CALLER_SESSION_HEADER) || null,
    inProcessCaller: verifyCaller(request.headers.get(KORTIX_CALLER_HEADER)),
  };
  try {
    markTiming('tool');
    const output = await tool.run(args, ctx);
    markTiming('tool-end');
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolResult(output) } };
  } catch (error) {
    if (error instanceof ToolInputError) {
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(error.message) } };
    }
    logger.warn('[kortix-agent-mcp] tool failed', { service, tool: name, error: error instanceof Error ? error.message : String(error) });
    return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: toolError(`${SERVICE_TITLES[service]} ${name} failed: ${error instanceof Error ? error.message : String(error)}`) } };
  }
}

async function answer(service: KortixAgentService, request: Request): Promise<Answer> {
  if (request.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' }, headers: { Allow: 'POST' } };
  let message: unknown;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (Array.isArray(message)) return rpcError(null, -32600, 'Invalid Request: batches are not supported');
  if (!message || typeof message !== 'object' || (message as { jsonrpc?: unknown }).jsonrpc !== '2.0') {
    return rpcError(null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
  }
  const record = message as Record<string, unknown>;
  if (typeof record.method !== 'string') return { status: 202, body: null };
  if (record.id === undefined || record.id === null) return { status: 202, body: null };
  const rpc: Rpc = {
    id: record.id as string | number,
    method: record.method,
    params: record.params && typeof record.params === 'object' ? (record.params as Record<string, unknown>) : {},
  };
  const token = bearerToken(request.headers.get('authorization') ?? undefined);
  if (!token) return UNAUTHORIZED('A Kortix agent account credential is required');
  let state: AccountState;
  let caller: Caller | null = null;
  try {
    if (service === 'browser') {
      const claims = readBrowserCallToken(token);
      if (!claims) throw new InvalidAccountToken('The Browser connector answers only the Kortix connector gateway');
      // `create_account` runs before any account exists: its token names none.
      state = { projectId: claims.projectId, connectorId: claims.connectorId, connectionId: claims.connectionId ?? '', service, data: {} };
      caller = { sessionId: claims.sessionId, userId: claims.userId, actingAs: claims.actingAs };
    } else {
      state = decodeAccountState(token, service);
    }
  } catch (error) {
    if (error instanceof InvalidAccountToken) return UNAUTHORIZED(error.message);
    throw error;
  }
  switch (rpc.method) {
    case 'initialize': {
      const requested = String(rpc.params.protocolVersion ?? '');
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
            serverInfo: { name: `kortix-${service}`, title: SERVICE_TITLES[service], version: '1' },
            capabilities: { tools: {} },
          },
        },
      };
    }
    case 'ping':
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: {} } };
    case 'tools/list':
      return { status: 200, body: { jsonrpc: '2.0', id: rpc.id, result: { tools: kortixAgentTools(service).map(toolListing) } } };
    case 'tools/call':
      return callTool(service, rpc, state, caller, request);
    default:
      return rpcError(rpc.id, -32601, `Method not found: ${rpc.method}`);
  }
}

/** Serve one request to a Kortix agent MCP URL in-process. */
export async function dispatchKortixAgentMcp(request: Request): Promise<Response> {
  const service = kortixAgentServiceForUrl(request.url);
  if (!service) return Response.json({ error: 'not_found' }, { status: 404 });
  const result = await answer(service, request);
  if (result.status === 202 || result.body === null) return new Response(null, { status: result.status, headers: result.headers });
  return Response.json(result.body, { status: result.status, headers: result.headers });
}
