/**
 * Where Claude Code's model calls go in a sandbox: the Kortix gateway's Claude
 * Code passthrough, never with a Claude login in the box. Two places run
 * Claude Code: the pi harness (`harness/pi/claude/`) and a person's own
 * terminal (`services/computer-link/terminal-env.ts`). Both take the gateway
 * from here.
 */

/**
 * Claude Code's login when the localhost LLM proxy runs: a fixed, non-secret placeholder in the
 * shape of a subscription token. The proxy replaces the `Authorization` header with the live
 * session credential (services/llm-proxy/llm-proxy.ts), so no credential is in Claude Code's env.
 */
export const CLAUDE_GATEWAY_PLACEHOLDER_TOKEN = 'sk-ant-oat01-kortix-gateway-placeholder'

export interface ClaudeGateway {
  /** Claude Code's `ANTHROPIC_BASE_URL`: the gateway's Claude Code passthrough. */
  baseUrl: string
  /** Claude Code's `CLAUDE_CODE_OAUTH_TOKEN`: the placeholder (proxy) or the session's gateway token. */
  token: string
}

/** Where Claude Code's model calls go: the localhost proxy when it runs, else the gateway itself. Null without a gateway. */
export function claudeGateway(env: Record<string, string | undefined> = process.env): ClaudeGateway | null {
  const proxy = env.KORTIX_LLM_PROXY_URL?.trim()
  if (proxy && env.KORTIX_LLM_PROXY_DISABLE !== '1') {
    return { baseUrl: `${proxy.replace(/\/+$/, '')}/claude-code`, token: CLAUDE_GATEWAY_PLACEHOLDER_TOKEN }
  }
  const base = env.KORTIX_LLM_BASE_URL?.trim()
  const token = env.KORTIX_TOKEN?.trim()
  if (!base || !token) return null
  return { baseUrl: `${base.replace(/\/+$/, '')}/claude-code`, token }
}
