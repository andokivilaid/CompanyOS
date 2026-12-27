/**
 * A Platinum box ends its folder mounts at its stop, but a resume from memory
 * keeps the mounts its guest's kernel had. A folder its record lost or
 * lowered while it was stopped can stay in the guest. The record then carries
 * this key (drives/service.ts `writeRecordedMounts`): a fresh value per
 * change, so a sweep that read one value never clears a later one
 * (`sweepStaleGuest`). A module of its own: a wake reads the mark without
 * loading the drive service.
 */
export const DRIVE_GUEST_STALE_KEY = 'driveGuestStale';

/** The box's mark of a folder that may stay in its guest after a resume, or null. */
export function guestStaleMark(metadata: unknown): string | null {
  const value = (metadata as Record<string, unknown> | null | undefined)?.[DRIVE_GUEST_STALE_KEY];
  return typeof value === 'string' && value ? value : null;
}
