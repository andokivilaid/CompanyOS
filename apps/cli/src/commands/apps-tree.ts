/**
 * App source in a session's workspace files (One Tree Plan P4, flag
 * `config_one_tree`). An App is the folder `apps/<slug>` of those files: it is
 * edited, built and deployed there, and the project folder of Files holds no
 * App source any more. A deploy records `tree:<path>@<version>`: the deployed
 * folder and the workspace version the session's files stand on.
 */
import { realpathSync } from 'node:fs';
import { relative, sep } from 'node:path';
import type { AppDeployment, KortixProject } from '@kortix/sdk';
import { readSessionTreeEdits, readSessionTreeState } from '@kortix/shared/workspace-tree-fs';
import { terminalSafe } from '../token-denial.ts';
import { nearestTree } from './config-tree.ts';

const REF = /^tree:(.+)@(vc_[0-9A-Za-z]{26})$/;

/** The workspace keeps its files as one tree: the flag, as the API answers it. */
export const oneTreeOn = (project: Pick<KortixProject, 'experimental'>): boolean => project.experimental?.config_one_tree === true;

export interface TreeSource {
  root: string;
  /** The deployed folder, from the root of the files; `.` for the root itself. */
  path: string;
  version: string;
  ref: string;
}

/**
 * Where `folder` is in this session's workspace files, or null. The flag comes
 * from the API, and the files must be laid out for this session of this
 * workspace: a state file that came with a clone or an archive proves nothing.
 */
export async function treeSource(project: Pick<KortixProject, 'experimental' | 'project_id'>, folder: string): Promise<TreeSource | null> {
  if (!oneTreeOn(project)) return null;
  const real = realpathSync(folder);
  const root = nearestTree(real);
  const state = root ? await readSessionTreeState(root) : null;
  if (!root || !state || state.workspace_id !== project.project_id || state.session_id !== process.env.KORTIX_SESSION_ID?.trim()) return null;
  const path = relative(root, real).split(sep).join('/') || '.';
  const ref = `tree:${path}@${state.version}`;
  // The API takes at most 1,024 printable characters.
  return REF.test(ref) && ref.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(ref) ? { root, path, version: state.version, ref } : null;
}

/** Throws when `live` was deployed from a newer version than these files; warns when git made it, which these files cannot answer for. */
export function checkTreeContains(live: AppDeployment, source: TreeSource): void {
  const from = REF.exec(live.source_ref ?? '');
  // A version id sorts by the time it was made.
  if (from && from[2]! > source.version) {
    throw new Error(terminalSafe(`Live v${live.version} was deployed from version ${from[2]} of the workspace's files; these files are at version ${source.version} and can lack its changes. Bring them up to date with \`kortix config pull\`, or pass --force`));
  }
  if (live.source_commit) {
    process.stderr.write(`${terminalSafe(`Warning: live v${live.version} was deployed from git commit ${live.source_commit}; could not check that these files contain it.`)}\n`);
  }
}

/** Say which edits of the App are deployed and not saved: another session does not have them. */
export async function warnUnsaved(source: TreeSource): Promise<void> {
  // A build folder is often ignored; the edits are in the App's own folder above it.
  const app = /^apps\/[^/]+/.exec(source.path)?.[0] ?? source.path;
  const state = await readSessionTreeState(source.root);
  if (!state) return;
  const { added, changed, removed } = await readSessionTreeEdits(source.root, state);
  const unsaved = [...added, ...changed, ...removed].filter((path) => app === '.' || path === app || path.startsWith(`${app}/`)).length;
  if (unsaved) {
    process.stderr.write(`${terminalSafe(`Warning: ${unsaved} file(s) of ${app === '.' ? 'these files' : app} are not saved in the workspace. The deployment has your copy; save it with \`kortix config push -m "..."\`.`)}\n`);
  }
}
