import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPortReader, holdFor, parseListeners, parsePortRange, PortGate, reachable, DEFAULT_EPHEMERAL } from '@/services/computer-link/ports'

// The sandbox's listeners as the computer gets them: `/proc` text in, offered ports out.

const HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
const row = (local: string, state: string, inode: number, uid = 1000) =>
  `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`

const TCP =
  HEADER +
  row('0100007F:0BB8', '0A', 101) + // 127.0.0.1:3000 listening
  row('00000000:1F90', '0A', 102) + // 0.0.0.0:8080
  row('0F00000A:1388', '0A', 103) + // 10.0.0.15:5000, one interface only
  row('0100007F:0016', '0A', 104) + // 127.0.0.1:22
  row('0100007F:0BB9', '01', 105) //   127.0.0.1:3001 established, not a listener
const TCP6 =
  HEADER +
  row('00000000000000000000000001000000:1771', '0A', 201) + // [::1]:6001
  row('00000000000000000000000000000000:A8F1', '0A', 202) + // [::]:43249
  row('0000000000000000FFFF00000100007F:4E20', '0A', 203) // [::ffff:127.0.0.1]:20000

describe('parsing /proc/net/tcp and tcp6', () => {
  test('LISTEN rows only, with the address decoded', () => {
    expect(parseListeners(TCP).map((l) => [l.address, l.port, l.inode])).toEqual([
      ['127.0.0.1', 3000, 101],
      ['0.0.0.0', 8080, 102],
      ['10.0.0.15', 5000, 103],
      ['127.0.0.1', 22, 104],
    ])
    expect(parseListeners(TCP6).map((l) => [l.address, l.port])).toEqual([
      ['::1', 6001],
      ['::', 43249],
      ['127.0.0.1', 20000],
    ])
  })

  test('loopback and all-address listeners are reachable; one bound to an interface is not', () => {
    expect(['127.0.0.1', '127.0.1.1', '0.0.0.0', '::', '::1'].every(reachable)).toBe(true)
    expect(reachable('10.0.0.15')).toBe(false)
    expect(reachable('fe80:0:0:0:0:0:0:1')).toBe(false)
  })

  test('the ephemeral range', () => {
    expect(parsePortRange('32768\t60999\n')).toEqual([32768, 60999])
    expect(parsePortRange('nonsense')).toBeNull()
  })
})

describe('the gate', () => {
  const eph: [number, number] = [...DEFAULT_EPHEMERAL]

  test('dev ports at once, others after 1 s, ephemeral ports after 3 s', () => {
    expect([holdFor(3000, eph), holdFor(9999, eph), holdFor(20241, eph), holdFor(43225, eph)]).toEqual([0, 0, 1000, 3000])
    const gate = new PortGate()
    const listening = new Set([3000, 9999, 20241, 43225])
    expect(gate.step(0, listening, eph)).toEqual({ offer: [3000, 9999], drop: [] })
    expect(gate.step(999, listening, eph).offer).toEqual([])
    expect(gate.step(1000, listening, eph).offer).toEqual([20241])
    expect(gate.step(2999, listening, eph).offer).toEqual([])
    expect(gate.step(3000, listening, eph).offer).toEqual([43225])
    expect([...gate.offered].sort((a, b) => a - b)).toEqual([3000, 9999, 20241, 43225])
  })

  test('a short-lived ephemeral listener is never offered; its 3 s start again when it comes back', () => {
    const gate = new PortGate()
    for (const [at, ports] of [[0, [34641]], [500, [34641, 37407]], [1500, [37407]], [2900, []], [3500, [34641]]] as const) {
      expect(gate.step(at, new Set(ports), eph).offer).toEqual([])
    }
    expect(gate.step(6400, new Set([34641]), eph).offer).toEqual([])
    expect(gate.step(6500, new Set([34641]), eph).offer).toEqual([34641])
  })

  test('an offered port that stops listening is dropped after 2 s; one back within 2 s stays', () => {
    const gate = new PortGate()
    gate.step(0, new Set([3000, 4000]), eph)
    expect(gate.step(100, new Set([4000]), eph).drop).toEqual([])
    expect(gate.step(1500, new Set([3000, 4000]), eph)).toEqual({ offer: [], drop: [] })
    expect(gate.step(1600, new Set([3000]), eph).drop).toEqual([])
    expect(gate.step(3599, new Set([3000]), eph).drop).toEqual([])
    expect(gate.step(3600, new Set([3000]), eph).drop).toEqual([4000])
    expect([...gate.offered]).toEqual([3000])
  })
})

describe('the port reader', () => {
  let proc: string

  beforeEach(() => {
    proc = mkdtempSync(join(tmpdir(), 'kortixd-proc-'))
    mkdirSync(join(proc, 'net'))
    mkdirSync(join(proc, 'sys/net/ipv4'), { recursive: true })
    writeFileSync(join(proc, 'sys/net/ipv4/ip_local_port_range'), '40000\t50000\n')
  })
  afterEach(() => rmSync(proc, { recursive: true, force: true }))

  function processWith(pid: number, comm: string, cmdline: string[], inodes: number[]): void {
    mkdirSync(join(proc, String(pid), 'fd'), { recursive: true })
    writeFileSync(join(proc, String(pid), 'comm'), `${comm}\n`)
    writeFileSync(join(proc, String(pid), 'cmdline'), `${cmdline.join('\0')}\0`)
    inodes.forEach((inode, i) => symlinkSync(`socket:[${inode}]`, join(proc, String(pid), 'fd', String(10 + i))))
  }

  test('offers reachable ports at or above 1024 with their program; never the daemon, the excluded or the browser', () => {
    writeFileSync(
      join(proc, 'net/tcp'),
      HEADER +
        row('0100007F:0BB8', '0A', 101) + // 3000: a dev server
        row('00000000:1F40', '0A', 102) + // 8000: the daemon's own port, by config
        row('00000000:1AF5', '0A', 103) + // 6901: excluded (the desktop)
        row('0100007F:1F41', '0A', 104) + // 8001: owned by the daemon's pid
        row('0100007F:9C41', '0A', 105) + // 40001: the browser's CDP port
        row('0F00000A:1388', '0A', 106) + // 5000 on one interface only
        row('0100007F:0016', '0A', 107) + //  22: below 1024
        row('0100007F:1F42', '0A', 108), //  8002: owner not readable (another user)
    )
    writeFileSync(join(proc, 'net/tcp6'), HEADER + row('00000000000000000000000001000000:0BB8', '0A', 201))
    processWith(4242, 'node', ['/usr/bin/node', '/workspace/app/server.js', '--port', '3000'], [101, 201])
    processWith(99, 'kortixd', ['/usr/local/bin/kortix-agent'], [104])
    processWith(777, 'chrome', ['/opt/chrome/chrome', '--headless', '--remote-debugging-port=40001'], [105])
    const read = createPortReader({ procRoot: proc, daemonPid: 99, excluded: () => [8000, 6901] })
    const snapshot = read()
    expect(snapshot.ephemeral).toEqual([40000, 50000])
    expect([...snapshot.ports.values()]).toEqual([
      { port: 3000, name: 'node', cmd: 'node /workspace/app/server.js --port 3000' },
      { port: 8002 },
    ])
  })
})
