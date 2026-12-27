/**
 * The standard tools in a person's terminal, answered by their computer:
 * `xclip`, `wl-paste`, `wl-copy`, `pbcopy`, `pbpaste`, `xdg-open`, `open`,
 * `notify-send`. A paste in Claude Code reads the person's clipboard, `open
 * https://…` opens their browser.
 *
 * The daemon writes one script per tool into `<runtime state>/local-bin` at
 * every start. Each runs `kortixd local <tool> -- "$@"`. When that exits 69
 * (no computer linked, or none available), or the daemon binary cannot run
 * (126, 127), the script runs the real tool found
 * on PATH outside the shim directory (`/usr/bin/xdg-open` opens the sandbox's
 * own browser), or prints the reason when there is none. `open` and
 * `xdg-open` send only a URL to the computer; anything else (a file path)
 * goes to the real tool at once.
 *
 * Only the terminals the PTY registry creates get the directory on PATH and
 * `BROWSER` (`personTerminalEnv` in `terminal-env.ts`). The agent's own tools never do.
 */
import { chmodSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveKortixRuntimeStateDirectory } from '@/lib/config/runtime-state-dir'

export const SHIM_TOOLS = ['xclip', 'wl-paste', 'wl-copy', 'pbcopy', 'pbpaste', 'xdg-open', 'open', 'notify-send'] as const
export type ShimTool = (typeof SHIM_TOOLS)[number]

/** `kortixd local` exits with this when no computer is linked or none is available (sysexits `EX_UNAVAILABLE`). */
export const LOCAL_UNAVAILABLE_EXIT = 69

export function shimDir(env: Record<string, string | undefined> = process.env): string {
  return join(resolveKortixRuntimeStateDirectory(env), 'local-bin')
}

/**
 * The command that runs this daemon: the binary itself when it is a
 * `bun --compile` standalone (its entry is a `/$bunfs/` path), else the Bun
 * runtime and the entry file (`bun src/main.ts`).
 */
export function daemonCommand(): string[] {
  const entry = process.argv[1]
  if (typeof entry === 'string' && entry.startsWith('/$bunfs/')) return [process.execPath]
  return [process.execPath, Bun.main]
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function shimScript(tool: ShimTool, dir: string, command: string[]): string {
  const urlOnly = tool === 'open' || tool === 'xdg-open'
  return `#!/bin/sh
# Kortix: ${tool} on the computer of the person in this terminal.
# The sandbox's own ${tool} answers when no computer is linked.
# Written by kortixd at every start; edits are lost.
tool=${quote(tool)}
shim_dir=${quote(dir)}
real() {
  _ifs=$IFS
  IFS=:
  for _d in $PATH; do
    if [ -n "$_d" ] && [ "$_d" != "$shim_dir" ] && [ -f "$_d/$tool" ] && [ -x "$_d/$tool" ] && ! [ "$_d/$tool" -ef "$0" ]; then
      IFS=$_ifs
      printf '%s\\n' "$_d/$tool"
      return 0
    fi
  done
  IFS=$_ifs
  return 1
}
fall_back() {
  if _real=$(real); then exec "$_real" "$@"; fi
  if [ -n "$why" ]; then printf '%s\\n' "$why" >&2; else printf '%s: no computer is linked, and this sandbox has no %s\\n' "$tool" "$tool" >&2; fi
  exit 1
}
why=
${
  urlOnly
    ? `case "\${1-}" in
  [hH][tT][tT][pP]://*|[hH][tT][tT][pP][sS]://*|[mM][aA][iI][lL][tT][oO]:*) ;;
  *) fall_back "$@" ;;
esac
`
    : ''
}exec 3>&1
why=$(${command.map(quote).join(' ')} local "$tool" -- "$@" 2>&1 1>&3 3>&-)
code=$?
exec 3>&-
# 69: no computer. 126/127: the daemon binary is gone (an update moved it).
case "$code" in ${LOCAL_UNAVAILABLE_EXIT}|126|127) fall_back "$@" ;; esac
if [ -n "$why" ]; then printf '%s\\n' "$why" >&2; fi
exit "$code"
`
}

/** Write every shim (mode 0755), replacing what an earlier start wrote. Returns the directory. */
export function writeShims(command: string[] = daemonCommand(), dir: string = shimDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  for (const tool of SHIM_TOOLS) {
    const path = join(dir, tool)
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, shimScript(tool, dir, command), { mode: 0o755 })
    chmodSync(tmp, 0o755)
    renameSync(tmp, path)
  }
  return dir
}

/**
 * `kortixd` on every shell's PATH: the agent's skill (`kortix-computer`) checks
 * the link with `kortixd local status`, and the image installs the daemon as
 * `kortix-agent`, so that command was not found. A symlink to this binary in
 * `/usr/local/bin` (the daemon owns the folder; it converges the CLI there).
 * Only a compiled daemon: a source run has no one binary to point at.
 * Returns the path written, or null.
 */
export function ensureKortixdCommand(command: string[] = daemonCommand(), dir = '/usr/local/bin'): string | null {
  if (command.length !== 1) return null
  const target = command[0]!
  const path = join(dir, 'kortixd')
  try {
    if (readlinkSync(path) === target) return path
  } catch {
    // Missing, or not a symlink: write it.
  }
  const tmp = `${path}.${process.pid}.tmp`
  rmSync(tmp, { force: true })
  symlinkSync(target, tmp)
  renameSync(tmp, path)
  return path
}
