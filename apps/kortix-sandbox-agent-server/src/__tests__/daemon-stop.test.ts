import { describe, expect, test } from 'bun:test'
import { projectDaemonStop } from '@/harness/shared/daemon-stop'
import { BootTimelineRelayBodySchema } from '@kortix/api-contract/runtime-relay'

const boot = '11111111-1111-1111-1111-111111111111'
const otherBoot = '22222222-2222-2222-2222-222222222222'
const project = (record: string, current = boot) => projectDaemonStop(record, current, '1')

describe('previous daemon stop projection', () => {
  test.each([0, 3, 75, 137, 143, 200])('reports wait status %i without inventing a signal or OOM', (status) => {
    expect(project(`${boot}|exited|${status}|42|0`)).toEqual({
      previous_state: 'exited', wait_status: status,
      exit_code: status < 128 ? status : null, signal: null,
      oom_killed: null, run_age_s: 42, restart_count: 1,
    })
  })
  test('a killed daemon is not attributed to OOM just because a box counter changed', () => {
    // The projected input is a shell wait, not a per-process kernel event.
    expect(project(`${boot}|exited|137|42|0`)).toMatchObject({
      previous_state: 'exited', wait_status: 137, signal: null, oom_killed: null,
    })
    expect(project('').previous_state).toBe('unknown')
  })
  test('a different boot is a box restart, not an old exit', () => {
    expect(project(`${otherBoot}|exited|3|42|0`)).toMatchObject({ previous_state: 'box_restarted', wait_status: null, run_age_s: null })
  })
  test('an unfinished record is stale supervisor state, not evidence of a daemon crash', () => {
    expect(project(`${boot}|running|null|null|0`)).toMatchObject({ previous_state: 'supervisor_interrupted', wait_status: null, run_age_s: null })
  })
  test.each(['', 'secret/path', `${boot}|exited|999|42|0`, `${boot}|exited|3|-1|0`, `${boot}|exited|3|Infinity|0`, `${boot}|exited|3|42|0|extra`, `${boot}|running|private|private|0`, `${otherBoot}|exited|private|private|0`])('invalid evidence stays unknown', (record) => {
    expect(project(record).previous_state).toBe('unknown')
  })
  test('missing boot identity cannot establish an exit from this box boot', () => {
    expect(project(`${boot}|exited|3|42|0`, '').previous_state).toBe('unknown')
  })
  test('only closed fields and bounded numbers cross the API boundary; old bodies still parse', () => {
    const old = { session_id: 'synthetic', timeline: [{ label: 'ready', atMs: 1 }] }
    expect(BootTimelineRelayBodySchema.parse(old)).toEqual(old)
    const daemon_stop = { ...project(`${boot}|exited|137|42|0`), path: '/private', content: 'private' }
    const parsed = BootTimelineRelayBodySchema.parse({ ...old, daemon_stop })
    expect(parsed.daemon_stop).toEqual(project(`${boot}|exited|137|42|0`))
    expect(JSON.stringify(parsed)).not.toContain('private')
    expect(JSON.stringify(parsed)).not.toContain(boot)
    expect(BootTimelineRelayBodySchema.safeParse({ ...old, daemon_stop: { ...daemon_stop, run_age_s: Infinity } }).success).toBe(false)
    expect(projectDaemonStop('', '', 'not-a-number').restart_count).toBeNull()
  })
})
