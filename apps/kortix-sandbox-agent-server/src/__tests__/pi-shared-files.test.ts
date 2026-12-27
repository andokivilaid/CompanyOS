/**
 * The file tools on a shared folder (harness/pi/shared-files.ts): two sessions
 * are two tool sets over one folder. No write of the other session is replaced
 * without the agent being told.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSharedFiles } from '@/harness/pi/shared-files'
import { createWorkspaceTools } from '@/harness/pi/tools'

let dir = ''
let file = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'shared-files-'))
  file = join(dir, 'notes.md')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function session(shared = true, settleMs = 1) {
  const tools = createWorkspaceTools(dir, [], undefined, createSharedFiles({ devices: async () => new Set(shared ? [statSync(dir).dev] : []), settleMs }))
  const run = (name: string, args: Record<string, unknown>) => tools.find((tool) => tool.name === name)!.execute('call', args, undefined, undefined)
  return {
    read: (path = 'notes.md') => run('read', { path }),
    write: (content: string, path = 'notes.md') => run('write', { path, content }),
    edit: (oldText: string, newText: string) => run('edit', { path: 'notes.md', edits: [{ oldText, newText }] }),
  }
}
const now = () => readFileSync(file, 'utf8')

describe('a file two sessions write', () => {
  test('the second write is refused while the first one is unseen, and lands after a read', async () => {
    writeFileSync(file, 'base\n')
    const [a, b] = [session(), session()]
    await a.read()
    await b.read()
    await a.write('base\nfrom a\n')
    await expect(b.write('base\nfrom b\n')).rejects.toThrow('changed')
    expect(now()).toBe('base\nfrom a\n')
    await b.read()
    await b.write('base\nfrom a\nfrom b\n')
    expect(now()).toBe('base\nfrom a\nfrom b\n')
  })

  test('a file the session never read is not replaced', async () => {
    writeFileSync(file, 'theirs\n')
    await expect(session().write('mine\n')).rejects.toThrow('Read the file first')
    expect(now()).toBe('theirs\n')
  })

  test('its own writes and edits follow each other without a read', async () => {
    const a = session()
    await a.write('one\n')
    await a.write('two\n')
    await a.edit('two', 'three')
    await a.write('four\n')
    expect(now()).toBe('four\n')
  })

  test('an edit lands on what the file holds now, also after another session wrote', async () => {
    writeFileSync(file, 'x\ny\n')
    const [a, b] = [session(), session()]
    await a.edit('x', 'from a')
    await b.edit('y', 'from b')
    expect(now()).toBe('from a\nfrom b\n')
  })

  test('two writes at the same moment: the one that was replaced is told', async () => {
    writeFileSync(file, 'base\n')
    const [a, b] = [session(true, 60), session(true, 60)]
    await a.read()
    await b.read()
    const done = await Promise.allSettled([a.write('from a\n'), b.write('from b\n')])
    const told = done.filter((d) => d.status === 'rejected')
    expect(told).toHaveLength(1)
    // The write that was not told is the one the file holds.
    expect(now()).toBe(done[0]!.status === 'fulfilled' ? 'from a\n' : 'from b\n')
  })

  test('a path given from the root or with @ counts as the same file', async () => {
    writeFileSync(file, 'base\n')
    const a = session()
    await a.read(`@${file}`)
    await a.write('mine\n', file)
    expect(now()).toBe('mine\n')
  })
})

test('a file of the session alone is written as before', async () => {
  writeFileSync(file, 'old\n')
  await session(false).write('new\n')
  expect(now()).toBe('new\n')
})
