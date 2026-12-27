/**
 * The pi harness every session's agent runs on (runtime.ts `kortixHarness`), cloud-first.
 * - prompt (`prompt.ts`): harness, your computer, outward-facing actions, privacy, skills, memory
 *   and context sections; every skill the agent may read with its description (read on demand,
 *   never inlined); then the agent's own kortix.yaml prompt. The runtime appends the session's
 *   context sections and the turn's date, as before.
 * - tools: every tool the agent's grant allows, as before (bash, read, edit, write, glob, grep,
 *   agent, workflow, messaging, question, show, web search), codemode beside them unless the agent
 *   turns it off. The platform is the `kortix` CLI through bash (the API lists no
 *   platform tool). `bash` adds an optional plain-language `description` the
 *   person sees and a 120 s default timeout, and replaces pi's by name; `monitor` (`monitor.ts`)
 *   streams a background command's lines as messages.
 * - high reasoning effort; threshold compaction.
 */
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { createMonitorTool, type DeliverNotice } from './monitor'

export const HARNESS_BASH_TIMEOUT_S = 120
export const HARNESS_BASH_MAX_TIMEOUT_S = 86_400

const bashSchema = Type.Object(
  {
    command: Type.String({ minLength: 1 }),
    timeout: Type.Optional(Type.Number({ minimum: 1, maximum: HARNESS_BASH_MAX_TIMEOUT_S, description: `seconds before the command is killed (default ${HARNESS_BASH_TIMEOUT_S})` })),
    description: Type.Optional(Type.String({
      description:
        "A clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. " +
        "Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. " +
        "For simple commands keep it brief (about 5-10 words): ls -> 'List files in current directory'; git status -> 'Show working tree status'. " +
        'For commands harder to parse at a glance (pipes, obscure flags), add enough context to clarify what they do.',
    })),
  },
)

/**
 * pi's own `bash` plus a plain-language `description` the person sees as the
 * call's title, and a timeout on every command, 120 s unless the model sets one (pi's has none).
 * pi already kills the process group and returns at once from a detached `nohup` job.
 */
export function createHarnessBash(piBash: AgentTool<any, any>): AgentTool<typeof bashSchema, unknown> {
  return {
    ...piBash,
    description:
      'Run a bash command (bash -lc) in /workspace. Returns combined stdout+stderr and the exit code; the process group is killed after timeout seconds ' +
      `(default ${HARNESS_BASH_TIMEOUT_S}). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.`,
    parameters: bashSchema,
    prepareArguments: undefined,
    execute: (toolCallId, params, signal, onUpdate) =>
      piBash.execute(toolCallId, { command: params.command, timeout: params.timeout ?? HARNESS_BASH_TIMEOUT_S }, signal, onUpdate),
  }
}

/** What the extension reads from the runtime. */
export interface HarnessHost {
  workspace: string
  /** pi's own `bash` as the runtime registers it: bound to this sandbox, sequential. */
  piBash: AgentTool<any, any>
  deliver: DeliverNotice
}

/** The harness's tools. The system prompt is the runtime's (`systemPrompt`, `prompt.ts`). */
export function harnessExtension(host: HarnessHost): InlineExtension {
  return {
    name: 'kortix-harness',
    hidden: true,
    factory: (pi) => {
      pi.registerTool(createHarnessBash(host.piBash) as never)
      pi.registerTool(createMonitorTool({ cwd: host.workspace, deliver: host.deliver }) as never)
    },
  }
}
