// The audit archive's buckets (AUDIT_ARCHIVE_*, and AUDIT_ARCHIVE_NEXT_* for the weeks a second one
// holds). Shared by the archive job and the export.
import { config } from '../../config';
import { ObjectStore } from '../../object-store/s3';
import { archiveOver } from './stores';

const first = new ObjectStore(() => ({
  name: 'audit archive',
  bucket: config.AUDIT_ARCHIVE_BUCKET,
  region: config.AUDIT_ARCHIVE_REGION,
  endpoint: config.AUDIT_ARCHIVE_ENDPOINT,
  forcePathStyle: config.AUDIT_ARCHIVE_FORCE_PATH_STYLE,
  accessKeyId: config.AUDIT_ARCHIVE_ACCESS_KEY_ID,
  secretAccessKey: config.AUDIT_ARCHIVE_SECRET_ACCESS_KEY,
}));

const next = new ObjectStore(() => ({
  name: 'audit archive (second bucket)',
  bucket: config.AUDIT_ARCHIVE_NEXT_BUCKET,
  region: config.AUDIT_ARCHIVE_NEXT_REGION,
  endpoint: config.AUDIT_ARCHIVE_NEXT_ENDPOINT,
  forcePathStyle: true,
  checksumsWhenRequired: true,
  accessKeyId: config.AUDIT_ARCHIVE_NEXT_ACCESS_KEY_ID,
  secretAccessKey: config.AUDIT_ARCHIVE_NEXT_SECRET_ACCESS_KEY,
}));

const archive = archiveOver(
  first,
  next.configured
    ? { bucket: next, fromWeek: config.AUDIT_ARCHIVE_NEXT_FROM_WEEK.trim(), untilWeek: config.AUDIT_ARCHIVE_NEXT_UNTIL_WEEK.trim() || null }
    : null,
);

/** The archive, or null when no bucket is configured. */
export function auditArchiveStore(): typeof archive | null {
  return first.configured ? archive : null;
}
