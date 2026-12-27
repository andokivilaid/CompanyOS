/**
 * One tool of a Kortix agent-identity MCP server. The schema helpers and the
 * argument readers are the Google servers' (../google/tool.ts).
 */
import type { ToolAnnotations } from '../google/tool';
import type { InProcessCaller } from '../../shared/in-process-caller';
import type { AccountState } from './state';

export { DESTRUCTIVE, READ, WRITE, ToolInputError, b, optInt, optStr, reqStr, s, i, schema, strList, strs } from '../google/tool';

export interface AgentToolContext<D> {
  /** The account's state, decrypted from its credential. */
  state: AccountState<D>;
  /**
   * Change the account's data atomically: `mutate` gets the CURRENT stored
   * data (another session may have changed it) and returns the new data.
   * Returns what was written; `state` then holds it too.
   */
  update(mutate: (data: D) => D): Promise<D>;
  /** The clock, in ms. */
  now(): number;
  /** Wait `ms` on the same clock. */
  sleep(ms: number): Promise<void>;
  /**
   * Who called: the Kortix session and the person, from the gateway's per-call
   * token. Set only for services whose Bearer is that token (the Browser
   * connector, ./browser/call-token.ts); null for the others.
   */
  caller?: { sessionId: string | null; userId: string | null } | null;
  /** The calling session (set by the gateway), or null for a call outside a session. */
  sessionId?: string | null;
  /** The caller the gateway signed (`x-kortix-caller`), or null; the `kortix` connector acts as it. */
  inProcessCaller?: InProcessCaller | null;
}

export interface AgentTool<D = Record<string, unknown>> {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  run(args: Record<string, unknown>, ctx: AgentToolContext<D>): Promise<unknown>;
}
