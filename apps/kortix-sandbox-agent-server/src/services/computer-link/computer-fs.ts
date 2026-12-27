/**
 * The person's computer, as the file operations the `/computer` mount needs.
 *
 * Two halves meet here. The FUSE server (`fuse/`) turns kernel requests into
 * these calls and their errors into errno replies. The link (`link.ts`)
 * implements them as requests to the computer agent. Neither imports the other.
 *
 * Paths are the computer's absolute paths (`/Users/ada/a.png`): the FUSE
 * server strips the mount point before it calls.
 */
import type { ComputerDirEntry, ComputerErrorCode, ComputerHello, ComputerStat } from '@kortix/api-contract/computer-link'

/** A failure the FUSE server answers with the matching errno. */
export class ComputerFsError extends Error {
  constructor(
    readonly code: ComputerErrorCode,
    message: string,
    /** The computer's settings refused the path or the action. */
    readonly refused = false,
  ) {
    super(message)
    this.name = 'ComputerFsError'
  }
}

export interface ComputerFs {
  /**
   * Resolves `true` once a computer is linked, starting a link when none is
   * up. Resolves `false` when none links within `waitMs` or the session may
   * not have one. The FUSE server calls it before every request that needs
   * the computer.
   */
  ready(waitMs: number): Promise<boolean>
  /** The linked computer's hello, or null before the first link. */
  hello(): ComputerHello | null
  lstat(path: string): Promise<ComputerStat>
  readdir(path: string): Promise<ComputerDirEntry[]>
  readlink(path: string): Promise<string>
  /** At most `COMPUTER_LINK_MAX_IO` bytes. Fewer at the end of the file. */
  pread(path: string, offset: number, length: number): Promise<{ bytes: Uint8Array; size: number; mtimeMs: number }>
  /** At most `COMPUTER_LINK_MAX_IO` bytes. Returns the count written. */
  pwrite(path: string, offset: number, bytes: Uint8Array): Promise<number>
  create(path: string, mode: number, exclusive: boolean): Promise<ComputerStat>
  truncate(path: string, size: number): Promise<ComputerStat>
  utimes(path: string, atimeMs: number, mtimeMs: number): Promise<ComputerStat>
  mkdir(path: string, mode: number): Promise<ComputerStat>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  /** Called with each new hello: the mount maps the computer's paths then. */
  onHello(listener: (hello: ComputerHello) => void): () => void
}
