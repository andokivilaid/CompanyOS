import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTerminalConnectQuery } from '@kortix/api-contract/terminal'
import { KORTIX_USER_CONTEXT_HEADER } from '@/lib/kortix-api/kortix-user-context'
import { startProxy } from '@/app/server'
import { createPtyRegistry } from '@/routes/kortix/pty'
import { createComputerLinkService } from '@/services/computer-link/service'
import { SHIM_TOOLS, shimDir, writeShims } from '@/services/computer-link/shims'
import { TEST_SANDBOX_TOKEN, fakeHarness, signTestUserContext, testConfig } from './helpers/daemon-test-app'

const PACKAGE_DIR = join(import.meta.dir, '..', '..')
const ENTRY = join(PACKAGE_DIR, 'src', 'main.ts')

let root: string
let stateDir: string
let dir: string
let realBin: string
const savedStateDir = process.env.KORTIX_RUNTIME_STATE_DIR

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kortixd-shims-'))
  stateDir = join(root, 'state')
  dir = shimDir({ KORTIX_RUNTIME_STATE_DIR: stateDir })
  realBin = join(root, 'real-bin')
  mkdirSync(realBin)
  mkdirSync(join(root, 'empty'))
  process.env.KORTIX_RUNTIME_STATE_DIR = stateDir
})

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.KORTIX_RUNTIME_STATE_DIR
  else process.env.KORTIX_RUNTIME_STATE_DIR = savedStateDir
  rmSync(root, { recursive: true, force: true })
})

/** A stand-in for `kortixd`: records its arguments, then runs `body`. */
function fakeDaemon(body: string): string[] {
  const path = join(root, 'fake-kortixd')
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(join(root, 'daemon-calls'))}\n${body}\n`, { mode: 0o755 })
  return [path]
}

function realTool(name: string): void {
  writeFileSync(join(realBin, name), `#!/bin/sh\nprintf 'real ${name}:'\nprintf ' %s' "$@"\nprintf '\\n'\n[ -t 0 ] || cat\n`, { mode: 0o755 })
}

function daemonCalls(): string[] {
  const path = join(root, 'daemon-calls')
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
}

async function run(tool: string, args: string[], opts: { path: string; stdin?: string }) {
  const proc = Bun.spawn([join(dir, tool), ...args], {
    env: { PATH: opts.path, KORTIX_RUNTIME_STATE_DIR: stateDir, HOME: root },
    stdin: opts.stdin === undefined ? 'ignore' : new TextEncoder().encode(opts.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((b) => new Uint8Array(b)),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, text: new TextDecoder().decode(stdout), stderr }
}

describe('the shim scripts', () => {
  test('one executable script per tool, rewritten at every start', () => {
    writeShims(['/opt/kortix/kortixd'], dir)
    for (const tool of SHIM_TOOLS) {
      const path = join(dir, tool)
      expect(statSync(path).mode & 0o777).toBe(0o755)
      expect(readFileSync(path, 'utf8')).toContain(`'/opt/kortix/kortixd' local "$tool" -- "$@"`)
    }
    writeFileSync(join(dir, 'xclip'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(dir, 'xclip'), 0o600)
    writeShims(['/opt/kortix/kortixd'], dir)
    expect(readFileSync(join(dir, 'xclip'), 'utf8')).toContain('local "$tool"')
    expect(statSync(join(dir, 'xclip')).mode & 0o777).toBe(0o755)
  })

  test('the daemon answers: its stdout (binary too), stderr and exit code pass through', async () => {
    writeShims(fakeDaemon(`printf '\\211PNG\\000\\377'; exit 0`), dir)
    realTool('xclip')
    const png = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { path: `${dir}:${realBin}:/usr/bin:/bin` })
    expect(png.code).toBe(0)
    expect([...png.stdout]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
    expect(daemonCalls()).toEqual(['local xclip -- -selection clipboard -t image/png -o'])

    writeShims(fakeDaemon(`echo 'Error: target image/png not available' >&2; exit 1`), dir)
    const missing = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { path: `${dir}:${realBin}:/usr/bin:/bin` })
    expect(missing).toMatchObject({ code: 1, text: '', stderr: 'Error: target image/png not available\n' })
  })

  test('exit 69 falls back to the real tool on PATH, with the arguments and stdin, and no reason printed', async () => {
    writeShims(fakeDaemon(`echo 'No computer (computer_offline): offline.' >&2; exit 69`), dir)
    realTool('xclip')
    realTool('notify-send')
    const out = await run('xclip', ['-selection', 'clipboard', '-o'], { path: `${dir}:${realBin}:/usr/bin:/bin` })
    expect(out).toMatchObject({ code: 0, text: 'real xclip: -selection clipboard -o\n', stderr: '' })
    const copy = await run('xclip', ['-selection', 'clipboard'], { path: `${dir}:${realBin}:/usr/bin:/bin`, stdin: 'kept for the real tool' })
    expect(copy.text).toBe('real xclip: -selection clipboard\nkept for the real tool')
    const notify = await run('notify-send', ['Build', 'done'], { path: `${realBin}:${dir}:/bin` })
    expect(notify.text).toBe('real notify-send: Build done\n')
  })

  test('a daemon binary that is gone (127) falls back too', async () => {
    writeShims([join(root, 'no-such-kortixd')], dir)
    realTool('xclip')
    const out = await run('xclip', ['-o'], { path: `${dir}:${realBin}:/bin` })
    expect(out).toMatchObject({ code: 0, text: 'real xclip: -o\n' })
  })

  test('exit 69 with no real tool prints the reason', async () => {
    writeShims(fakeDaemon(`echo 'No computer (computer_offline): offline.' >&2; exit 69`), dir)
    const out = await run('pbpaste', [], { path: `${dir}:${join(root, 'empty')}` })
    expect(out).toMatchObject({ code: 1, text: '', stderr: 'No computer (computer_offline): offline.\n' })
  })

  test('open and xdg-open send only a URL to the computer; a file path goes to the real tool at once', async () => {
    writeShims(fakeDaemon('exit 0'), dir)
    realTool('xdg-open')
    realTool('open')
    expect((await run('xdg-open', ['https://kortix.com'], { path: `${dir}:${realBin}:/bin` })).text).toBe('')
    expect((await run('open', ['MAILTO:ada@example.com'], { path: `${dir}:${realBin}:/bin` })).code).toBe(0)
    expect(daemonCalls()).toEqual(['local xdg-open -- https://kortix.com', 'local open -- MAILTO:ada@example.com'])

    const file = await run('xdg-open', ['/workspace/report.pdf'], { path: `${dir}:${realBin}:/bin` })
    expect(file.text).toBe('real xdg-open: /workspace/report.pdf\n')
    const noArgs = await run('open', [], { path: `${dir}:${realBin}:/bin` })
    // printf ' %s' with no arguments prints one space.
    expect(noArgs.text).toBe('real open: \n')
    expect(daemonCalls()).toHaveLength(2)
  })

  test('with the real daemon entry and no daemon running, the shim falls back to the real tool', async () => {
    writeShims([process.execPath, ENTRY], dir)
    realTool('wl-paste')
    const out = await run('wl-paste', ['--list-types'], { path: `${dir}:${realBin}:/usr/bin:/bin` })
    expect(out).toMatchObject({ code: 0, text: 'real wl-paste: --list-types\n', stderr: '' })
  })
})

describe('the person terminal', () => {
  async function terminalOutput(registry: ReturnType<typeof createPtyRegistry>, script: string): Promise<string> {
    const meta = registry.create({ command: '/bin/sh', args: ['-c', script] })
    for (let i = 0; i < 100; i++) {
      const entry = registry.list().find((e) => e.id === meta.id)
      if (entry?.status === 'exited') break
      await Bun.sleep(20)
    }
    let out = ''
    const handle = registry.attach(meta.id, { onData: (chunk) => (out += chunk), onExit: () => {} })
    return handle?.replay ?? out
  }

  test('every terminal the PTY registry creates has the shims first on PATH and BROWSER at xdg-open', async () => {
    writeShims(['/opt/kortix/kortixd'], dir)
    const registry = createPtyRegistry(testConfig({ workspace: '/tmp' }))
    const meta = registry.create({ command: '/bin/sh', args: ['-c', 'printf "%s|%s|" "$PATH" "$BROWSER"; command -v xclip; sleep 5'] })
    let out = ''
    for (let i = 0; i < 100 && !out.includes('xclip'); i++) {
      await Bun.sleep(20)
      out = registry.attach(meta.id, { onData: () => {}, onExit: () => {} })?.replay ?? ''
    }
    registry.remove(meta.id)
    const [path, browser, xclip] = out.trim().split('|')
    expect(path!.split(':')[0]).toBe(dir)
    expect(path!.split(':').filter((p) => p === dir)).toHaveLength(1)
    expect(browser).toBe(join(dir, 'xdg-open'))
    expect(xclip!.trim()).toBe(join(dir, 'xclip'))
  })

  test('before the shims exist, a terminal keeps PATH and has no BROWSER from Kortix', async () => {
    const registry = createPtyRegistry(testConfig({ workspace: '/tmp' }))
    const out = await terminalOutput(registry, 'printf "%s|%s|" "$PATH" "${BROWSER-unset}"')
    const [path] = out.split('|')
    expect(path!.split(':')).not.toContain(dir)
    expect(out).not.toContain(join(dir, 'xdg-open'))
  })

  describe('claude, signed in', () => {
    const names = ['KORTIX_CLAUDE_PATH', 'KORTIX_LLM_PROXY_URL', 'KORTIX_LLM_PROXY_DISABLE', 'KORTIX_LLM_BASE_URL', 'ANTHROPIC_API_KEY'] as const
    const saved: Record<string, string | undefined> = {}
    beforeEach(() => {
      for (const name of names) saved[name] = process.env[name]
    })
    afterEach(() => {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
    })

    const probe =
      'printf "%s|%s|%s|%s|%s|" "$PATH" "${ANTHROPIC_BASE_URL-unset}" "${CLAUDE_CODE_OAUTH_TOKEN-unset}" "${ANTHROPIC_API_KEY-unset}" "${CLAUDE_CONFIG_DIR-unset}"; command -v claude; sleep 5'

    async function terminal(): Promise<string[]> {
      const registry = createPtyRegistry(testConfig({ workspace: '/tmp' }))
      const meta = registry.create({ command: '/bin/sh', args: ['-c', probe] })
      let out = ''
      for (let i = 0; i < 100 && out.split('|').length < 6; i++) {
        await Bun.sleep(20)
        out = registry.attach(meta.id, { onData: () => {}, onExit: () => {} })?.replay ?? ''
      }
      registry.remove(meta.id)
      return out.trim().split('|').map((v) => v.trim())
    }

    function fakeClaude(): string {
      const bin = join(root, 'claude', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho claude\n', { mode: 0o755 })
      return join(bin, 'claude')
    }

    test('a person terminal: claude on PATH, its calls to the gateway through the proxy placeholder, no other login, no CLAUDE_CONFIG_DIR', async () => {
      writeShims(['/opt/kortix/kortixd'], dir)
      process.env.KORTIX_CLAUDE_PATH = fakeClaude()
      process.env.KORTIX_LLM_PROXY_URL = 'http://127.0.0.1:9911/'
      process.env.ANTHROPIC_API_KEY = 'sk-a-project-secret'
      const [path, base, token, apiKey, configDir, claude] = await terminal()
      expect(path!.split(':').slice(0, 2)).toEqual([dir, join(root, 'claude', 'bin')])
      expect(base).toBe('http://127.0.0.1:9911/claude-code')
      expect(token).toBe('sk-ant-oat01-kortix-gateway-placeholder')
      expect(apiKey).toBe('unset')
      expect(configDir).toBe('unset')
      expect(claude).toBe(join(root, 'claude', 'bin', 'claude'))

      // The agent's shells spread the daemon's own env (harness/pi/tools.ts): none of this is in it.
      for (const name of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']) expect(process.env[name]).toBeUndefined()
      expect(process.env.BROWSER).not.toBe(join(dir, 'xdg-open'))
      expect((process.env.PATH ?? '').split(':')).not.toContain(dir)
      const agent = Bun.spawnSync(['/bin/sh', '-c', 'printf "%s|%s" "${ANTHROPIC_BASE_URL-unset}" "${CLAUDE_CODE_OAUTH_TOKEN-unset}"'], { env: process.env })
      expect(agent.stdout.toString()).toBe('unset|unset')
    })

    test('without the proxy the gateway takes the session token; without a gateway only PATH changes', async () => {
      process.env.KORTIX_CLAUDE_PATH = fakeClaude()
      process.env.KORTIX_LLM_PROXY_DISABLE = '1'
      process.env.KORTIX_LLM_PROXY_URL = 'http://127.0.0.1:9911'
      process.env.KORTIX_LLM_BASE_URL = 'https://gateway.example/v1'
      const savedToken = process.env.KORTIX_TOKEN
      process.env.KORTIX_TOKEN = 'kortix_sb_test_token'
      try {
        const [, base, token] = await terminal()
        expect(base).toBe('https://gateway.example/v1/claude-code')
        expect(token).toBe('kortix_sb_test_token')
        delete process.env.KORTIX_LLM_BASE_URL
        const [path, base2, token2] = await terminal()
        expect(path!.split(':')[0]).toBe(join(root, 'claude', 'bin'))
        expect([base2, token2]).toEqual(['unset', 'unset'])
      } finally {
        if (savedToken === undefined) delete process.env.KORTIX_TOKEN
        else process.env.KORTIX_TOKEN = savedToken
      }
    })

    test('no claude installed: nothing is added', async () => {
      process.env.KORTIX_CLAUDE_PATH = join(root, 'no-claude')
      process.env.KORTIX_LLM_PROXY_URL = 'http://127.0.0.1:9911'
      const [, base, token] = await terminal()
      expect([base, token]).toEqual(['unset', 'unset'])
    })
  })

  test('a person attaching a terminal asks for the link without waiting', async () => {
    const posts: string[] = []
    const api = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        if (req.method !== 'POST') return new Response('not found', { status: 404 })
        posts.push(new URL(req.url).pathname)
        return Response.json({ status: 'unavailable', reason: 'no_computer', message: 'No computer is connected.' })
      },
    })
    const cfg = testConfig({ servicePort: 0, workspace: '/tmp', apiUrl: `http://127.0.0.1:${api.port}/v1` })
    const service = createComputerLinkService(cfg, { portPollUnlinkedMs: 60_000 })
    const daemon = startProxy(cfg, fakeHarness(), Date.now(), { timeline: [] }, undefined, null, service)
    try {
      const ctx = signTestUserContext({ userId: 'user_1', sandboxId: 'sandbox_1', sandboxRole: 'owner' }, TEST_SANDBOX_TOKEN)
      const query = buildTerminalConnectQuery({ cols: 80, rows: 24, client: 'w1.1' })
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/kortix/pty/connect?${query}`, {
        headers: { [KORTIX_USER_CONTEXT_HEADER]: ctx },
      } as unknown as string[])
      await new Promise<void>((resolve) => (ws.onopen = () => resolve()))
      for (let i = 0; i < 50 && posts.length === 0; i++) await Bun.sleep(20)
      expect(posts).toEqual(['/v1/computer/link'])
      expect(service.link.linked()).toBe(false)
      ws.close()
    } finally {
      service.stop()
      await daemon.stop()
      api.stop(true)
    }
  })
})
