import { parseArgs } from 'node:util';
import {
  deleteMemoryStorePage, getMemoryStorePage, migrateMemoryStore, listMemoryStore, listMemoryStorePageHistory, saveMemoryStorePage, searchMemoryStore,
  MEMORY_STORE_TYPES, type MemoryStorePageInput, type MemoryStorePageType, type MemoryStoreSource,
} from '@kortix/sdk';
import { withKortixScope } from '../api/sdk.ts';
import { emitJson, fail, resolveProjectContext, surfaceApiError } from '../command-helpers.ts';

const HELP = `Usage: kortix memory <ls|get|set|rm|search|history|migrate> [<name>|<query>] [options]

  --store workspace|agent|me   Defaults to workspace. Search also accepts all.
  --agent <name>               Agent store; defaults to this session's agent.
  --json                       Output structured results.

set: --description <line> --type <type> --body <Markdown|-> [--title <title>]
     [--pin|--no-pin] [--source session:<id>|<url>] [--folder <folder>]
     [--status current|superseded] [--superseded-by <name>] [--etag <etag>]
rm:  [--etag <etag>]
migrate [--apply]: preview or copy your legacy personal pages; no originals are removed.

People can browse these Markdown files in Files → Memory.
Use --body - to read the page from stdin. See the kortix-memory skill for store types.`;

function sourceOf(value: string): MemoryStoreSource {
  return value.startsWith('session:') ? { session: value.slice('session:'.length) } : { url: value };
}

const pageTypes: readonly MemoryStorePageType[] = Object.values(MEMORY_STORE_TYPES).flat();

export async function runMemory(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      store: { type: 'string', default: 'workspace' }, agent: { type: 'string' },
      workspace: { type: 'string' }, project: { type: 'string' }, host: { type: 'string' }, json: { type: 'boolean' },
      body: { type: 'string' }, description: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' },
      pin: { type: 'boolean' }, 'no-pin': { type: 'boolean' }, source: { type: 'string', multiple: true },
      apply: { type: 'boolean' }, status: { type: 'string' }, 'superseded-by': { type: 'string' }, folder: { type: 'string' }, etag: { type: 'string' },
    } });
    const [verb, name] = positionals;
    const { store, agent } = values;
    if (!verb || !['ls', 'get', 'set', 'rm', 'search', 'history', 'migrate'].includes(verb)) return fail('Choose ls, get, set, rm, search, history or migrate.');
    if (store !== 'workspace' && store !== 'agent' && store !== 'me' && !(verb === 'search' && store === 'all')) return fail('Choose --store workspace, agent, or me; search also accepts all.');
    if (verb !== 'ls' && verb !== 'migrate' && !name) return fail('Name a memory page, or enter a search query.');
    if (positionals.length > (verb === 'ls' || verb === 'migrate' ? 1 : 2)) return fail('Pass one page name or quote the whole search query.');
    if (values.pin && values['no-pin']) return fail('Use --pin or --no-pin, not both.');
    const context = await resolveProjectContext({ projectArg: values.workspace ?? values.project, hostArg: values.host });
    if (!context) return 1;
    const { projectId, auth } = context;
    const print = (payload: unknown, text: string) => values.json ? emitJson(payload) : process.stdout.write(`${text}\n`);
    return await withKortixScope(auth, async () => {
      if (verb === 'migrate') {
        const report = await migrateMemoryStore(projectId, values.apply === true);
        print(report, `${report.dry_run ? 'Dry run' : 'Applied'}: ${report.scanned} legacy pages\n${report.pages.map(({ source, destination, outcome }) => `${outcome} ${source}${destination ? ` → ${destination}` : ''}`).join('\n')}`);
        return 0;
      }
      if (verb === 'search' && name) {
        const data = await searchMemoryStore(projectId, store, name, agent);
        print(data, data.hits.map((hit) => `${hit.store}${hit.agent ? `/${hit.agent}` : ''}\t${hit.name}\t${hit.description}`).join('\n'));
        return 0;
      }
      if (store === 'all') return 1;
      if (verb === 'ls') {
        const data = await listMemoryStore(projectId, store, agent);
        print(data, data.entries.map((entry) => `${entry.name} — ${entry.description}`).join('\n'));
        return 0;
      }
      if (!name) return 1;
      if (verb === 'get') {
        const data = await getMemoryStorePage(projectId, store, name, agent);
        print(data, `# ${data.title}\n\n${data.body}`);
      } else if (verb === 'history') {
        const data = await listMemoryStorePageHistory(projectId, store, name, agent);
        print(data, data.versions.map((version) => `${version.created_at}\t${version.op}\t${version.version_id}`).join('\n'));
      } else if (verb === 'rm') {
        const data = await deleteMemoryStorePage(projectId, store, name, agent, values.etag);
        print(data, `Deleted ${data.name}`);
      } else {
        const type = pageTypes.find((type) => type === values.type);
        if (!type || !values.description || values.body === undefined) return fail('Pass --description, a valid --type, and --body.');
        if (values.status && values.status !== 'current' && values.status !== 'superseded') return fail('Choose --status current or superseded.');
        const input: MemoryStorePageInput = {
          description: values.description, type, body: values.body === '-' ? await new Response(Bun.stdin.stream()).text() : values.body,
          title: values.title, status: values.status === 'current' || values.status === 'superseded' ? values.status : undefined,
          pin: values['no-pin'] ? false : values.pin, sources: values.source?.map(sourceOf), etag: values.etag,
          superseded_by: values['superseded-by'], folder: values.folder,
        };
        const page = await saveMemoryStorePage(projectId, store, name, input, agent);
        print(page, `Saved ${page.name}`);
      }
      return 0;
    });
  } catch (error) {
    return surfaceApiError(error);
  }
}
