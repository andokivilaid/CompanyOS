/**
 * Unsaved changes: with the workspace's files in `/workspace`
 * (services/workspace-tree) nothing is saved until the agent runs
 * `kortix config push`. A turn that ends with changes the agent was not told
 * of gets one hidden note with their count and the command (the mechanism of
 * `reply-guard.ts`). The agent decides: a save is never made for it.
 */
import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import { PLAIN_NAME } from '@/services/workspace-tree'

export const UNSAVED_NOTE_TYPE = 'kortix-unsaved'

export interface UnsavedEdit {
  path: string
  /** Differs when the change does. */
  key: string
}

const NAMED = 5

export function unsavedNote(edits: readonly UnsavedEdit[]): string {
  const named = edits.filter(({ path }) => PLAIN_NAME.test(path)).slice(0, NAMED)
  const more = edits.length - named.length
  const list = [...named.map(({ path }) => `\`${path}\``), ...(more ? [`${named.length ? 'and ' : ''}${more} more`] : [])].join(', ')
  const count = `${edits.length} file${edits.length === 1 ? '' : 's'}`
  return [
    `[unsaved] ${count} you changed in the workspace ${edits.length === 1 ? 'is' : 'are'} not saved: ${list}.`,
    'If this work is done and meant to last, save it now: `kortix config push -m "<what and why>"`. `kortix config status` lists every file.',
    'If it is unfinished, or the person asked you not to save, leave it. Then answer with nothing, or with one line when the person needs to know. Do not repeat your reply.',
  ].join('\n')
}

export interface UnsavedChangesOptions {
  /** What is not saved now. */
  unsaved: () => Promise<readonly UnsavedEdit[]>
  /** Called with each note sent, for the log. */
  onNudge?: (count: number) => void
}

export function unsavedChanges(options: UnsavedChangesOptions): InlineExtension {
  return {
    name: UNSAVED_NOTE_TYPE,
    hidden: true,
    factory: (pi) => {
      /** The changes the agent knows of. */
      let told = ''
      let nudged = false
      pi.on('agent_settled', () => {
        nudged = false
      })
      pi.on('agent_before_settle', async (event) => {
        if (nudged || event.outcome !== 'completed') return undefined
        const edits = await options.unsaved().catch(() => null)
        if (!edits) return undefined
        const now = JSON.stringify(edits.map(({ path, key }) => [path, key]))
        if (!edits.length || now === told) {
          told = now
          return undefined
        }
        told = now
        nudged = true
        options.onNudge?.(edits.length)
        // pi replaces the entries with each hook's result: keep what an earlier hook added.
        return { entries: [...event.entries, { type: 'custom_message' as const, customType: UNSAVED_NOTE_TYPE, content: unsavedNote(edits), display: false }], continue: true }
      })
    },
  }
}
