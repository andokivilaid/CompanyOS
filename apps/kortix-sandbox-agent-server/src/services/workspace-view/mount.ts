/**
 * Mounting a {@link ViewPlan}: one root shell script per change, run through
 * `sudo -n` (the daemon's user has passwordless sudo in the box). The view is
 * replaced whole: the old one is detached lazily, so a process that still
 * runs from it keeps its files, and the new one is mounted in its place.
 */
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { shellQuote as quote } from '@/lib/drive-mounts'
import type { ViewPlan } from './plan'

export { mountPointsUnder, runRootScript as applyViewScript } from '@/lib/drive-mounts'


/** The map layer's folder: named by its content, so a layer an old view still holds is never changed. */
export function mapLayerDir(view: string, map: ViewPlan['map']): string {
  const id = createHash('sha256').update(JSON.stringify(map)).digest('hex').slice(0, 16)
  return join(dirname(view), '.workspace-map', id)
}

/** The script that replaces the view at `view` with `plan`, or takes it down when `plan` is null. */
export function viewScript(view: string, plan: ViewPlan | null): string {
  const v = quote(view)
  const lines = ['set -u', `if mountpoint -q ${v}; then umount -R -l ${v} || exit 10; fi`]
  if (!plan) return lines.join('\n')
  const map = mapLayerDir(view, plan.map)
  const m = quote(map)
  const tmp = quote(`${map}.tmp`)
  const layer = [
    `rm -rf ${tmp}`,
    `mkdir -p ${tmp}`,
    ...plan.map.dirs.map((dir) => `mkdir -p ${quote(`${map}.tmp/${dir}`)}`),
    // An overlay whiteout: a character device 0/0 hides the name in every lower layer.
    ...plan.map.whiteouts.map((name) => `mknod ${quote(`${map}.tmp/${name}`)} c 0 0`),
    `mv ${tmp} ${m}`,
  ]
  lines.push(`if [ ! -d ${m} ]; then { ${layer.join(' && ')}; } || exit 11; fi`)
  const lowers = [plan.release, map, ...(plan.project ? [plan.project] : [])].join(':')
  lines.push(`mkdir -p ${v}`, `mount -t overlay overlay -o ${quote(`ro,lowerdir=${lowers}`)} ${v} || exit 12`)
  for (const b of plan.binds) {
    const target = quote(join(view, b.target))
    const source = quote(b.source)
    const ro = b.readOnly ? ` && mount -o remount,bind,ro ${target}` : ''
    lines.push(
      `if [ -d ${target} ] && [ -d ${source} ]; then mount --bind ${source} ${target}${ro} || echo ${quote(`skipped ${b.target}: the bind failed`)}; ` +
        `else echo ${quote(`skipped ${b.target}: no folder there`)}; fi`,
    )
  }
  return lines.join('\n')
}
