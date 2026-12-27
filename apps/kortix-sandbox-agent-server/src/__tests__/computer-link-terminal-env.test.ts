import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { personTerminalEnv } from '@/services/computer-link/terminal-env'

let state: string
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'kortix-terminal-env-'))
})
afterEach(() => {
  rmSync(state, { recursive: true, force: true })
})

test("a person's terminal names its shims, so a login profile cannot drop them from PATH", () => {
  const shims = join(state, 'local-bin')
  mkdirSync(shims)
  writeFileSync(join(shims, 'xdg-open'), '#!/bin/sh\n')
  const env = personTerminalEnv({ KORTIX_RUNTIME_STATE_DIR: state, PATH: '/usr/bin:/bin', KORTIX_CLAUDE_PATH: join(state, 'none') })
  expect(env.BROWSER).toBe(join(shims, 'xdg-open'))
  expect(env.KORTIX_TERMINAL_SHIM_DIR).toBe(shims)
  expect(env.PATH).toBe(`${shims}:/usr/bin:/bin`)
})

test('no shims written yet: nothing is named', () => {
  const env = personTerminalEnv({ KORTIX_RUNTIME_STATE_DIR: state, PATH: '/usr/bin:/bin', KORTIX_CLAUDE_PATH: join(state, 'none') })
  expect(env.KORTIX_TERMINAL_SHIM_DIR).toBeUndefined()
  expect(env.BROWSER).toBeUndefined()
})

import { readlinkSync } from 'node:fs'
import { ensureKortixdCommand } from '@/services/computer-link/shims'

test('kortixd is on PATH as a link to the compiled daemon; a source run links nothing', () => {
  const bin = join(state, 'bin')
  mkdirSync(bin)
  expect(ensureKortixdCommand(['/usr/local/bin/kortix-agent'], bin)).toBe(join(bin, 'kortixd'))
  expect(readlinkSync(join(bin, 'kortixd'))).toBe('/usr/local/bin/kortix-agent')
  // Run again: unchanged.
  expect(ensureKortixdCommand(['/usr/local/bin/kortix-agent'], bin)).toBe(join(bin, 'kortixd'))
  expect(ensureKortixdCommand(['/usr/bin/bun', '/repo/src/main.ts'], bin)).toBeNull()
})
