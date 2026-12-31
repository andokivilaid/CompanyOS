import { readFileSync } from 'node:fs'
import { DaemonStopSchema, type DaemonStop } from '@kortix/api-contract/runtime-relay'

const bootId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const count = (value: string | undefined, max = 2_147_483_647): number | null => {
  if (!value || !/^\d{1,10}$/.test(value)) return null
  const n = Number(value)
  return n <= max ? n : null
}

/** Shell wait conflates exit(128+n) with signals. Neither that nor a box OOM counter proves a daemon OOM. */
export function projectDaemonStop(record: string, currentBoot: string, restarts: string): DaemonStop {
  const result: DaemonStop = {
    previous_state: 'unknown', wait_status: null, exit_code: null, signal: null,
    oom_killed: null, run_age_s: null, restart_count: count(restarts),
  }
  const [boot, phase, status, age, priorRestarts, extra] = record.split('|')
  if (record.length > 256 || extra !== undefined || !boot || !bootId.test(boot) || !bootId.test(currentBoot)
    || count(priorRestarts) === null || (phase !== 'running' && phase !== 'exited')) return result
  const wait = count(status, 255)
  const runAge = count(age)
  if (phase === 'running' ? status !== 'null' || age !== 'null' : wait === null || runAge === null) return result
  if (boot !== currentBoot) return { ...result, previous_state: 'box_restarted' }
  if (phase === 'running') return { ...result, previous_state: 'supervisor_interrupted' }
  if (wait === null) return result
  return { ...result, previous_state: 'exited', wait_status: wait, exit_code: wait < 128 ? wait : null, run_age_s: runAge }
}

/** Read only the supervisor-provided bounded record; never include raw environment in a relay. */
export function previousDaemonStop(): DaemonStop {
  let boot = ''
  try { boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() } catch { /* Not a Linux guest. */ }
  return DaemonStopSchema.parse(projectDaemonStop(
    process.env.KORTIX_DAEMON_PREVIOUS_RECORD ?? '', boot,
    process.env.KORTIX_DAEMON_RESTART_COUNT ?? '',
  ))
}
