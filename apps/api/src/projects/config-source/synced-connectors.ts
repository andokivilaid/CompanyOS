/**
 * What a push to the repository may not bring into a connector while GitHub
 * sync is on: another destination for a credential Kortix holds.
 *
 * A connector's credential is stored in Kortix and never enters a sandbox, so
 * whoever pushes does not hold it. Kortix sends it to the address the config
 * names. A push that moves the address, or binds a stored secret to a
 * connector, would hand the credential to whoever runs the new address. It is
 * changed in Kortix, and the sync then finds both sides equal.
 *
 * Refused: another address of a connector both versions declare (its fields,
 * or the server a spec file in the repository names), a change that makes
 * Kortix read a spec at a URL again (whoever serves it names the server), a
 * secret a connector did not name before, and a connector added back while
 * Kortix still stores it. A new connector without a stored credential passes, and so does a
 * removed one: its credential goes with it.
 */
import type { ConfigChangeRefused } from '@kortix/api-contract';
import { connectors } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { normalizePostmanCollection } from '../../connectors/postman-normalize';
import { resolvePostmanSource } from '../../connectors/postman-source';
import { parseSpecDocument } from '../../connectors/spec-doc';
import { configRelativePath, openedPath } from '../../shared/config-folders';
import { db } from '../../shared/db';
import { type ConnectorSpec, extractConnectors, manifestHashForConnector } from '../connectors';
import type { NestedFiles } from './nested-references';

/** The manifest of one version, merged, and the files that version holds. */
export interface ConnectorSide {
  raw: Record<string, unknown> | null;
  files: Pick<NestedFiles, 'read'>;
}

export interface SyncedConnectorChange {
  before: ConnectorSide;
  after: ConnectorSide;
  /** The paths the change writes or removes. */
  changed: ReadonlySet<string>;
  /** Which of `slugs` Kortix still stores a connector for. Asked only for connectors the change adds. */
  stored(slugs: string[]): Promise<ReadonlySet<string>>;
  refuse(what: string, at: { connector: string } | { path: string }): ConfigChangeRefused;
}

/** Which of `slugs` the workspace still stores a connector for: one removed from the config stays while a session is bound to it, or until the next connector sync. */
export async function storedConnectors(projectId: string, slugs: string[]): Promise<ReadonlySet<string>> {
  const rows = await db
    .select({ slug: connectors.slug })
    .from(connectors)
    .where(and(eq(connectors.projectId, projectId), inArray(connectors.slug, slugs)));
  return new Set(rows.map((row) => row.slug));
}

const ADDRESS = ['provider', 'app', 'url', 'transport', 'endpoint', 'baseUrl', 'platform', 'spec'] as const satisfies ReadonlyArray<keyof ConnectorSpec>;

function connectorsOf({ raw }: ConnectorSide): Map<string, ConnectorSpec> {
  return new Map(raw ? extractConnectors({ raw, path: '' }).specs.map((spec) => [spec.slug, spec]) : []);
}

/** Why the change may not come from a push; null when it may. */
export async function syncedConnectorRefusal(change: SyncedConnectorChange): Promise<ConfigChangeRefused | null> {
  const [was, now] = [connectorsOf(change.before), connectorsOf(change.after)];
  for (const [slug, spec] of now) {
    const old = was.get(slug);
    const secret = spec.auth.secret;
    if (secret && secret !== old?.auth.secret) return change.refuse(`This change binds the stored secret ${secret} to connector "${slug}".`, { connector: slug });
    if (!old) continue;
    if (ADDRESS.some((field) => old[field] !== spec[field])) return change.refuse(`This change moves connector "${slug}" to another address, and its stored credential would follow.`, { connector: slug });
    const rereads = manifestHashForConnector(old) !== manifestHashForConnector(spec);
    if (rereads && readsSpec(spec) && isUrl(spec.spec)) return change.refuse(`This change makes Kortix read the spec of connector "${slug}" at its URL again, and its stored credential goes to the server the spec names.`, { connector: slug });
    const file = await movedBySpecFile(spec, rereads, change);
    if (file) return change.refuse(`This change sends the requests of connector "${slug}" to another address, and its stored credential would follow.`, { path: file });
  }
  // A channel connector takes its address and its credential from the platform's install, never from the config.
  const added = [...now.values()].filter((spec) => !was.has(spec.slug) && spec.provider !== 'channel').map((spec) => spec.slug);
  const stored = added.length ? await change.stored(added) : null;
  const back = added.find((slug) => stored!.has(slug));
  return back ? change.refuse(`This change adds connector "${back}", which Kortix still stores, with any credential it holds.`, { connector: back }) : null;
}

const readsSpec = (spec: ConnectorSpec): boolean => spec.provider === 'openapi' || spec.provider === 'postman';
const isUrl = (source: string | null): boolean => !!source && /^https?:\/\//i.test(source.trim());

/** The file of the repository a spec source names, as its reader opens it; null for a URL. */
const repoFile = (source: string | null): string | null => (source && !isUrl(source) ? (openedPath(source) ?? configRelativePath(source.trim())) : null);

/**
 * The spec file in the repository that gives the connector a destination it
 * did not have; null when none does. With `rereads`, Kortix reads it again
 * although no file changed.
 */
async function movedBySpecFile(spec: ConnectorSpec, rereads: boolean, { before, after, changed }: SyncedConnectorChange): Promise<string | null> {
  const file = readsSpec(spec) ? repoFile(spec.spec) : null;
  if (!file) return null;
  const asked = new Set([file]);
  const had = await destinationsOf(spec.provider, file, before.files, asked);
  if (![...asked].some((path) => changed.has(path)) && !(rereads && had === null)) return null;
  const has = await destinationsOf(spec.provider, file, after.files, new Set());
  // A file that does not read on one side proves nothing about the address: fail closed.
  return had && has && [...has].every((to) => had.has(to)) ? null : file;
}

/** Where the requests a spec file describes go; null when it does not read. `asked` gains every file the reader opens. */
async function destinationsOf(provider: ConnectorSpec['provider'], file: string, files: ConnectorSide['files'], asked: Set<string>): Promise<Set<string> | null> {
  const to = new Set<string>();
  const load = async (source: string): Promise<string> => {
    const path = repoFile(source);
    if (!path) {
      // A document at a URL: who serves it decides where its requests go.
      to.add(source);
      throw new Error(`${source} is not in the repository`);
    }
    asked.add(path);
    const text = await files.read(path);
    if (text === null) throw new Error(`${path} is not in the version`);
    return text;
  };
  try {
    if (provider === 'openapi') return to.add(serverOf(parseSpecDocument(await load(file), file)));
    for (const { kind, doc } of await resolvePostmanSource(file, load)) {
      if (kind === 'openapi') to.add(serverOf(doc));
      else for (const { binding } of normalizePostmanCollection(doc).actions) if (binding.kind === 'postman') to.add(originOf(binding.url));
    }
    return to;
  } catch {
    return null;
  }
}

/** The server every request of an OpenAPI document goes to (connectors/sync.ts `resolveCatalog`). */
const serverOf = (doc: { servers?: unknown }): string => String((Array.isArray(doc.servers) ? (doc.servers[0] as { url?: unknown } | null)?.url : null) ?? '');

/** The scheme and host of a request as written, its variables included. */
const originOf = (url: string): string => url.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*/i)![0];
