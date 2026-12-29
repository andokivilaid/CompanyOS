/** Where a session mounts the sender's own Drive folder. */
export const ME_MOUNT = '/drives/me';
/** Where a session mounts the Agent's own Drive folder (`Bot.drive_path`). */
export const AGENT_MOUNT = '/drives/agent';

/** The part of `path` under `folder`, or null when `path` is not inside it. */
function under(path: string, folder: string | null | undefined): string | null {
  if (!folder) return null;
  const base = folder.replace(/\/+$/, '');
  if (!base || !path.startsWith(`${base}/`)) return null;
  const rest = path.slice(base.length + 1);
  return rest && !rest.split('/').includes('..') ? rest : null;
}

/**
 * The path an Agent session reads a Drive file at. The sender's folder is
 * `/drives/me`, the Agent's folder is `/drives/agent`. Any other Drive path
 * is not mounted in the session: null. Pure.
 */
export function boxPathOf(
  drivePath: string,
  folders: { personalFolder?: string | null; agentFolder?: string | null },
): string | null {
  const mine = under(drivePath, folders.personalFolder);
  if (mine) return `${ME_MOUNT}/${mine}`;
  const agent = under(drivePath, folders.agentFolder);
  if (agent) return `${AGENT_MOUNT}/${agent}`;
  return null;
}

/** A picture of the chat that already lies in the sender's or the Agent's folder is sent from there, with no second copy. Pure. */
export function sentWhereItIs(path: string | undefined): path is string {
  return !!path && [ME_MOUNT, AGENT_MOUNT].some((mount) => under(path, mount) !== null);
}

/** The folder of one send's device uploads: `<personalFolder>/Uploads/<stamp>`. Pure. */
export function uploadFolderOf(personalFolder: string, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${personalFolder.replace(/\/+$/, '')}/Uploads/${stamp}`;
}
