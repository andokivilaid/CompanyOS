/**
 * What a file adds to the repository that must not go there: the secret check
 * of GitHub sync and of the one-way export, for a file no config save checked
 * (a `/Project` file; with one tree, any file that is not runtime config).
 */
import { addedLines } from '../config-source/apply-change';
import { bytesAddSecret, scanFilePatches } from '../secret-scan';
import { mergeableText } from './git';

/** Time one file's secret scan may spend comparing its lines. */
const SCAN_MS = 250;

/** Whether `bytes` hold what looks like a secret that `before` (the branch's copy) does not. */
export async function addsSecret(path: string, before: Uint8Array<ArrayBuffer> | null, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const text = mergeableText(bytes);
  if (text === null) return bytesAddSecret(before, bytes);
  return scanFilePatches([{ path, lines: addedLines((before && mergeableText(before)) ?? '', text, SCAN_MS) }]).total > 0;
}
