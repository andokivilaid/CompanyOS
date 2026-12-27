/**
 * What a person's terminal adds to the daemon's env, so it feels like a
 * terminal on their own computer:
 *
 * - the computer-link shims first on PATH and `BROWSER` at their `xdg-open`
 *   (`shims.ts`): clipboard, links and notifications reach the computer;
 * - `claude`, signed in: Claude Code on PATH, its model calls to the Kortix
 *   gateway's Claude Code passthrough (`ANTHROPIC_BASE_URL`), and the login
 *   the gateway takes (`CLAUDE_CODE_OAUTH_TOKEN`). With the localhost LLM
 *   proxy that login is a fixed placeholder the proxy swaps for the session
 *   credential, so no secret enters the terminal. `CLAUDE_CONFIG_DIR` stays
 *   unset: the person's own `~/.claude` is theirs.
 *
 * Only the terminals the PTY registry creates get this. The agent's tools
 * never do.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { claudeGateway } from '@/lib/claude-gateway'
import { shimDir } from './shims'

/** Where every Kortix image installs Claude Code (`CLAUDE_CODE_PATH` in @kortix/shared). */
export const IMAGE_CLAUDE_PATH = '/opt/kortix/claude/bin/claude'

/** Variables that pick another login or endpoint for Claude Code: the gateway is the one it uses. */
const OTHER_CLAUDE_LOGINS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']

type Env = Record<string, string | undefined>

/** The `claude` binary: `KORTIX_CLAUDE_PATH`, else the image's. Undefined when neither exists. */
export function claudeBinary(env: Env): string | undefined {
  const configured = env.KORTIX_CLAUDE_PATH?.trim()
  if (configured) return existsSync(configured) ? configured : undefined
  return existsSync(IMAGE_CLAUDE_PATH) ? IMAGE_CLAUDE_PATH : undefined
}

/**
 * The env a person's terminal spawns with: `env` plus the shims, Claude Code
 * and its gateway login. Values set to `undefined` are removed.
 */
export function personTerminalEnv(env: Env = process.env): Env {
  const out: Env = {}
  const front: string[] = []
  const shims = shimDir(env)
  if (existsSync(join(shims, 'xdg-open'))) {
    front.push(shims)
    out.BROWSER = join(shims, 'xdg-open')
    // The env file (`agent-env-file.ts`) puts the shims back first on PATH
    // after a login profile resets it.
    out.KORTIX_TERMINAL_SHIM_DIR = shims
  }
  const claude = claudeBinary(env)
  const gateway = claudeGateway(env)
  if (claude) front.push(dirname(claude))
  if (claude && gateway) {
    out.ANTHROPIC_BASE_URL = gateway.baseUrl
    out.CLAUDE_CODE_OAUTH_TOKEN = gateway.token
    for (const name of OTHER_CLAUDE_LOGINS) out[name] = undefined
  }
  if (front.length > 0) {
    const rest = (env.PATH ?? '').split(':').filter((entry) => entry && !front.includes(entry))
    out.PATH = [...front, ...rest].join(':')
  }
  return out
}
