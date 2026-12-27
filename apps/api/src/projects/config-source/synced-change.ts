/**
 * A change GitHub sync brings into the config volume (projects/repo-sync):
 * the checks a saved version must pass whoever writes it, then the save.
 *
 * It is `applyConfigChange` without what depends on a person: no path rights,
 * no section rights, no hold. Who may change the config through the
 * repository is decided on GitHub while the sync is on, and the setting says
 * so. What still refuses a change: the manifest does not validate, the change
 * gives an agent a right over who has access (`synced-rights.ts`) or sends a
 * connector's credential elsewhere (`synced-connectors.ts`), or, with
 * `path_access` on, an agent or resource is declared outside its own file, a
 * key names workspace content as config, or an agent gets a private account,
 * which only its owner may give.
 *
 * The bounds of one hand-made change (500 paths) do not apply: a push may
 * hold more. Its caller bounds the files it reads.
 */
import type { ConfigAuthor, ConfigChangeRefused } from '@kortix/api-contract';
import { createHash } from 'node:crypto';
import { boundedIssues } from '../../openapi';
import type { ConfigFileMode, ConfigVolume } from '../config-volume';
import { CONFIG_LIST_MAX_PAGES, saveConfigVersionBytes } from '../config-volume';
import { recordVersionPaths } from '../config-volume/paths';
import { compileFromReader } from '../config-volume/record';
import { notifyConfigVersionSaved } from '../lib/config-convergence-triggers';
import { systemConfigWriter } from '../lib/config-save';
import type { ProjectRow } from '../lib/serializers';
import { loadConfigPrincipal } from '../../iam/path-access';
import { ungivablePrivateAccounts } from './account-owner';
import {
  accountOwnerRefusal,
  afterSave,
  agentFileRefusal,
  boundedFilesOf,
  changedPaths,
  contentDeclarationRefusal,
  invalidIssues,
  keepGrantsAfterSave,
  misplacedRefusalSeen,
  overlay,
  parsedManifest,
  pathAccessState,
  refused,
  rootOf,
  statesAt,
  volumeVersionView,
  type ConfigPrincipalLoader,
  type PlannedChange,
} from './apply-change';
import { storedConnectors, syncedConnectorRefusal } from './synced-connectors';
import { IN_KORTIX, SYNCED_ACCESS_CHANGE_CODE, syncedRightsRefusal } from './synced-rights';

export interface SyncedConfigChange {
  files: Array<{ path: string; bytes: Uint8Array; mode: ConfigFileMode }>;
  removes: string[];
}

/** Who wrote a part of the change, and why: what file history shows for those paths. */
export interface SyncedAttribution {
  author: ConfigAuthor;
  message: string;
  paths: string[];
}

export interface SyncedConfigVersion extends Pick<SyncedAttribution, 'author' | 'message'> {
  /** Paths whose author or message differs from the version's. */
  parts: SyncedAttribution[];
}

/** The change passed every check: `save` writes it as one version, only while the head is still the checked one. */
export interface CheckedSyncedChange {
  refusal: null;
  save(version: SyncedConfigVersion): Promise<{ status: 'saved'; versionId: string } | { status: 'head_moved' }>;
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Check `change` against version `base` of the volume `cv` of `project`. Nothing is written. */
export async function checkSyncedConfig(project: ProjectRow, cv: ConfigVolume, base: string, change: SyncedConfigChange): Promise<CheckedSyncedChange | { refusal: ConfigChangeRefused }> {
  const manifestPath = project.manifestPath ?? null;
  const planned: PlannedChange = {
    files: change.files.map(({ path, bytes }) => ({ path, bytes, content: decoder.decode(bytes), sha: createHash('sha256').update(bytes).digest('hex') })),
    removes: change.removes,
  };
  const on = await volumeVersionView(cv, base, { maxListPages: CONFIG_LIST_MAX_PAGES });
  const atBase = await statesAt(on, changedPaths(planned));
  const before = await compileFromReader(on.reader, on.id, manifestPath);
  const after = overlay(on.reader, on.record, planned);
  const compiled = await compileFromReader(after.reader, on.id, manifestPath);
  const access = await pathAccessState(project);

  const issues = invalidIssues(compiled, before);
  if (issues) return { refusal: refused(422, 'MANIFEST_INVALID', 'The workspace configuration would not validate with this change.', boundedIssues(issues)) };
  const fileOf = (slug: string) => compiled.manifest?.imports?.origins.connectors[slug] ?? compiled.manifest?.path;
  const rights =
    (await syncedRightsRefusal(before, compiled)) ??
    (await syncedConnectorRefusal({
      before: { raw: parsedManifest(before), files: boundedFilesOf(on.reader) },
      // Through its own overlay: the reads stay out of the record the save stores.
      after: { raw: parsedManifest(compiled), files: boundedFilesOf(overlay(on.reader, on.record, planned).reader) },
      changed: new Set(changedPaths(planned)),
      stored: (slugs) => storedConnectors(project.projectId, slugs),
      refuse: (what, at) => {
        const file = 'path' in at ? at.path : fileOf(at.connector);
        return refused(403, SYNCED_ACCESS_CHANGE_CODE, `${what} ${IN_KORTIX}`, file ? { paths: [file] } : {});
      },
    }));
  if (rights) return { refusal: rights };
  if (access?.on) {
    const root = rootOf(before, compiled, manifestPath);
    const refusal =
      agentFileRefusal(planned, atBase, root) ?? (await contentDeclarationRefusal(before, compiled, planned, on)) ?? (await misplacedRefusalSeen(before, compiled, root, null));
    if (refusal) return { refusal };
    const ungivable = ungivablePrivateAccounts(parsedManifest(before), parsedManifest(compiled), null, null);
    if (ungivable.length) return { refusal: accountOwnerRefusal(ungivable) };
  }

  return {
    refusal: null,
    async save({ author, message, parts }) {
      const result = await saveConfigVersionBytes(cv, { files: change.files, removes: change.removes, base, author, message });
      if (result.status === 'head_moved') return { status: 'head_moved' };
      const version = result.version;
      if (version.id === base) return { status: 'saved', versionId: base };
      const opts = { system: true, author } as const;
      await afterSave(cv, result, after.record, planned, manifestPath, opts, atBase);
      for (const part of parts) {
        await recordVersionPaths(project.projectId, version.id, part.paths, part.author, part.message, new Date(version.created_at), { replaceAttribution: true });
      }
      const writer = access ? await systemConfigWriter(project.accountId)() : null;
      if (access && writer) {
        const loadPrincipal: NonNullable<ConfigPrincipalLoader> = async () => ({
          ...(await loadConfigPrincipal(writer.actor, project.projectId, access.general ? { general: true } : {})),
          seeded: access.seeded,
        });
        await keepGrantsAfterSave(cv, version.id, project, writer.actor, opts, loadPrincipal, access, { planned, atBase, before, compiled, manifestPath, keepsShares: true });
      }
      // After the grants (trap T36), as every other save sends it.
      notifyConfigVersionSaved(project.projectId, version.id, 'config-change');
      return { status: 'saved', versionId: version.id };
    },
  };
}
