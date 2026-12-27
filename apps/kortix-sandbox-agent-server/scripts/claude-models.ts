/**
 * The Claude subscription model list, read from the pinned Claude Code itself.
 *
 *   bun scripts/claude-models.ts           prints the list Claude Code reports
 *   bun scripts/claude-models.ts --check   exits 1 when packages/api-contract/src/claude-agent.ts differs
 *   bun scripts/claude-models.ts --write   rewrites that list
 *
 * Run it after every `@anthropic-ai/claude-agent-sdk` bump: Claude Code's aliases (`opus`,
 * `sonnet`, ...) move to new models with a new release, and the picker shows the names written
 * here. No Claude login is needed: Claude Code lists its models before any sign-in.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { CLAUDE_AGENT_MODELS, type ClaudeAgentModel } from '@kortix/api-contract/claude-agent'
import { CLAUDE_AGENT_SDK_VERSION } from '../src/harness/pi/claude/install'
import { loadClaudeSdk } from '../src/harness/pi/claude/sdk'

const CONTRACT = resolve(import.meta.dir, '../../../packages/api-contract/src/claude-agent.ts')

/** Context and output limits are not in `supportedModels()`: a known alias keeps its own, a new one gets Claude Code's 1M / 64k. */
function limits(id: string): Pick<ClaudeAgentModel, 'context' | 'output'> {
  const known = CLAUDE_AGENT_MODELS.find((model) => model.id === id)
  return { context: known?.context ?? 1_000_000, output: known?.output ?? 64_000 }
}

/** `Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok` → name and description, without the price. */
export function fromClaudeCode(info: ModelInfo): ClaudeAgentModel {
  const [version, description = ''] = info.description.split(' · ')
  return {
    id: info.value,
    name: `Claude ${version.trim()}`,
    resolved: info.resolvedModel ?? info.value,
    description: description.trim(),
    ...limits(info.value),
  }
}

async function listed(): Promise<ClaudeAgentModel[]> {
  const home = mkdtempSync(join(tmpdir(), 'claude-models-'))
  const { query } = await loadClaudeSdk()
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), 60_000)
  const q = query({
    prompt: (async function* () {
      await new Promise(() => undefined)
    })(),
    // No `pathToClaudeCodeExecutable`: the SDK runs the binary of its own pinned platform package,
    // never an older `claude` on PATH.
    options: { cwd: home, abortController: abort, env: { ...process.env, HOME: home } },
  })
  try {
    const models = await q.supportedModels()
    return models.filter((model) => model.value !== 'default').map(fromClaudeCode)
  } finally {
    clearTimeout(timer)
    abort.abort()
    rmSync(home, { recursive: true, force: true })
  }
}

function render(models: ClaudeAgentModel[]): string {
  const row = (m: ClaudeAgentModel) =>
    `  { id: '${m.id}', name: '${m.name}', resolved: '${m.resolved}', description: '${m.description.replace(/[\\']/g, '\\$&')}', context: ${m.context.toLocaleString('en-US').replace(/,/g, '_')}, output: ${m.output.toLocaleString('en-US').replace(/,/g, '_')} },`
  return `export const CLAUDE_AGENT_MODELS: readonly ClaudeAgentModel[] = [\n${models.map(row).join('\n')}\n]`
}

const models = await listed()
const source = readFileSync(CONTRACT, 'utf8')
const current = /export const CLAUDE_AGENT_MODELS: readonly ClaudeAgentModel\[\] = \[\n[\s\S]*?\n\]/
const next = render(models)
const mode = process.argv[2]
if (mode === '--write') {
  writeFileSync(CONTRACT, source.replace(current, next))
  console.log(`Wrote ${models.length} models from Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}.`)
} else if (mode === '--check') {
  if (current.exec(source)?.[0] !== next) {
    console.error(`packages/api-contract/src/claude-agent.ts differs from Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}'s list. Run with --write.\n\n${next}`)
    process.exit(1)
  }
  console.log(`The model list matches Claude Agent SDK ${CLAUDE_AGENT_SDK_VERSION}.`)
} else {
  console.log(next)
}
process.exit(0)
