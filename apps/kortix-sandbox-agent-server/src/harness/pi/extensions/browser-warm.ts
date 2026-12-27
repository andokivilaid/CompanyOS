/**
 * Browser warm: the agent's first agent-browser command finds its Platinum
 * browser connected.
 *
 * With the Platinum browser on (`AGENT_BROWSER_PROVIDER=kortix`), agent-browser
 * launches through the `kortix` plugin: an API round trip and a CDP connect,
 * ~1.1 s on dev (2026-12-05), before the command's own work. This extension
 * runs that launch in the background while the model writes its next step:
 * `agent-browser tab list` (it connects and navigates nowhere), so the agent's
 * own command reuses the connection (~0.2 s for a page).
 *
 * It runs when a person's prompt asks for a website (`asksForWebsite`, the rule
 * the API's prewarm uses to start the browser itself) and when the agent reads
 * the browser skill (it does before it browses). A launch with no browser yet
 * starts one, the same browser the agent's first command would start. One warm at a time; a warm
 * that fails only means the agent's command launches as it did before.
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { asksForWebsite } from '@kortix/api-contract/browser-intent'
import { promptOrigin } from '../prompt-origin'

/** The managed skill the agent reads before it browses. */
const BROWSER_SKILL = /kortix-browser-accounts\/SKILL\.md$/

/** Whether this event should connect agent-browser ahead of the agent. */
export function warmTrigger(event: { type: string; messageType?: string; prompt?: unknown; toolName?: string; input?: unknown }): boolean {
  // A person's prompt only (the API's prewarm rule): a trigger, a peer or a platform notice connects nothing ahead.
  if (event.type === 'before_agent_start') {
    return event.messageType === 'user' && typeof event.prompt === 'string' && promptOrigin(event.prompt) === 'human' && asksForWebsite(event.prompt)
  }
  if (event.type === 'tool_call' && event.toolName === 'read') {
    const path = (event.input as { path?: unknown } | null)?.path
    return typeof path === 'string' && BROWSER_SKILL.test(path)
  }
  return false
}

export function browserWarm(options: {
  /** Runs `agent-browser tab list` in the agent's shell environment; resolves when it ends. */
  warm: () => Promise<void>
}): InlineExtension {
  return {
    name: 'kortix-browser-warm',
    hidden: true,
    factory: (pi) => {
      let running: Promise<void> | null = null
      const start = (event: Parameters<typeof warmTrigger>[0]) => {
        if (running || !warmTrigger(event)) return
        running = options.warm().catch(() => {}).finally(() => {
          running = null
        })
      }
      pi.on('before_agent_start', (event) => {
        start(event as Parameters<typeof warmTrigger>[0])
        return undefined
      })
      pi.on('tool_call', (event) => {
        start(event as Parameters<typeof warmTrigger>[0])
        return undefined
      })
    },
  }
}
