/**
 * A Files folder that exists, for a flow that shares it: with `path_access`
 * on, a share names a file or folder that exists (decision AD98). OWNER saves
 * a file in it. The local profile's fake Platinum serves no drive volume until
 * a flow holds its drive's (`KE2E_FAKE_PLATINUM_URL`,
 * apps/api/src/__tests__/helpers/fake-platinum-server.ts); a deployed target
 * stores the file in its real Drive. Every fixture is synthetic.
 */
import type { FlowContext } from '../core/types';

type Client = ReturnType<FlowContext['client']['as']>;

const FILE = '/v1/drives/:driveId/files/content';

/** A drive's volume name, as apps/api/src/drives/access.ts `driveVolumeName` makes it. */
const driveVolumeName = (driveId: string) => `kd-${driveId.replace(/-/g, '').slice(0, 20)}`;

/** Hold the drive's volume in the local profile's fake Platinum; a deployed target has a real one. */
export async function holdDriveVolume(driveId: string): Promise<void> {
  const fake = process.env.KE2E_FAKE_PLATINUM_URL;
  if (!fake) return;
  const held = await fetch(`${fake}/__fake/drive-volumes/${driveVolumeName(driveId)}`, { method: 'PUT', signal: AbortSignal.timeout(10_000) });
  if (!held.ok) throw new Error(`the fake Platinum did not hold the drive volume: ${held.status}`);
}

/** OWNER saves `<folder>/notes.md`, so `folder` exists in the drive; on the local profile, after holding its volume. */
export async function makeFilesFolder(owner: Client, driveId: string, folder: string): Promise<void> {
  await holdDriveVolume(driveId);
  (await owner.put(FILE, 'synthetic\n', { params: { driveId }, query: { path: `${folder}/notes.md` }, raw: true })).status(200);
}
