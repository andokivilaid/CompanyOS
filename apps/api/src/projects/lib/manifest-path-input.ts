/**
 * The `manifest_path` a request body writes (`manifest_path`, or the legacy
 * `manifestPath`), for every route that writes it: the create routes and the
 * settings update. It is checked by `manifestPathRefusal`
 * (shared/config-folders.ts).
 */
import { configRelativePath, manifestPathRefusal } from '../../shared/config-folders';
import { normalizeString } from './serializers';

/** The code of the 400 for a `manifest_path` the routes refuse. */
export const MANIFEST_PATH_INVALID = 'manifest_path_invalid';

/**
 * `path`: the manifest path to store (a leading `./` removed), or null when
 * the body names none (absent, or blank). Else the 400 body: the one-line
 * reason and {@link MANIFEST_PATH_INVALID}.
 */
export function manifestPathInput(body: Record<string, unknown>): { path: string | null } | { error: string; code: typeof MANIFEST_PATH_INVALID } {
  const value = normalizeString(body.manifest_path ?? body.manifestPath);
  if (value === null) return { path: null };
  const reason = manifestPathRefusal(value);
  return reason ? { error: reason, code: MANIFEST_PATH_INVALID } : { path: configRelativePath(value) ?? value };
}

/**
 * Decision AD81: with `path_access` on, Files shows the config at `/Config`
 * path for path, and the agents and skills folders are `/Config/agents` and
 * `/Config/skills`. A root manifest in a folder keeps its agents and skills
 * beside it, under another tree path, so the settings route refuses it there,
 * as the switch of `path_access` does (`path_access_root_in_folder`).
 */
export function manifestPathOutsideTopRefusal(path: string, pathAccessOn: boolean): { error: string; code: typeof MANIFEST_PATH_INVALID } | null {
  if (!pathAccessOn || !path.includes('/')) return null;
  return {
    error: `With path_access on, the root manifest stays at the top of the repository (Files shows it at /Config/${path.split('/').pop()}); ${path} is in a folder.`,
    code: MANIFEST_PATH_INVALID,
  };
}
