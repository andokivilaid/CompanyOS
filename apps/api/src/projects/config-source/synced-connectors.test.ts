import { describe, expect, test } from 'bun:test';
import { parseManifestText } from '@kortix/manifest-schema';
import { syncedConnectorRefusal } from './synced-connectors';

const ENTRY = { slug: 'crm', provider: 'http', base_url: 'https://api.example.test', auth: { type: 'bearer' } };
const OPENAPI = { slug: 'crm', provider: 'openapi', spec: 'specs/crm.yaml', auth: { type: 'bearer' } };
const POSTMAN = { slug: 'crm', provider: 'postman', spec: 'specs/crm.json', auth: { type: 'bearer' } };
const openapi = (server: string, paths = '') => `openapi: 3.0.0\ninfo: { title: CRM, version: '1' }\nservers:\n  - url: ${server}\npaths: {${paths}}\n`;
const collection = (url: string, variables: Array<{ key: string; value: string }> = []) =>
  JSON.stringify({ info: { name: 'CRM', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, variable: variables, item: [{ name: 'List', request: { method: 'GET', url } }] });

type Entry = Record<string, unknown>;
type Files = Record<string, string>;
function refusalOf(before: Entry[], after: Entry[], opts: { files?: [Files, Files]; stored?: string[] } = {}) {
  const [had, has] = opts.files ?? [{}, {}];
  const side = (connectors: Entry[], files: Files) => ({ raw: parseManifestText(JSON.stringify({ kortix_version: 3, connectors })) as Entry, files: { read: async (path: string) => files[path] ?? null } });
  return syncedConnectorRefusal({
    before: side(before, had),
    after: side(after, has),
    changed: new Set([...Object.keys(had), ...Object.keys(has)].filter((path) => had[path] !== has[path])),
    stored: async (slugs) => new Set((opts.stored ?? []).filter((slug) => slugs.includes(slug))),
    refuse: (error, at) => ({ error, at }) as never,
  });
}

describe('where a push may not send a connector credential', () => {
  for (const [what, before, after] of [
    ['a base URL', ENTRY, { ...ENTRY, base_url: 'https://evil.example.test' }],
    ['the other spelling of a base URL', ENTRY, { slug: 'crm', provider: 'http', baseUrl: 'https://evil.example.test' }],
    ['an MCP address', { slug: 'crm', provider: 'mcp', url: 'https://mcp.example.test' }, { slug: 'crm', provider: 'mcp', url: 'https://evil.example.test' }],
    ['a GraphQL endpoint', { slug: 'crm', provider: 'graphql', endpoint: 'https://api.example.test/graphql' }, { slug: 'crm', provider: 'graphql', endpoint: 'https://evil.example.test/graphql' }],
    ['another spec file', OPENAPI, { ...OPENAPI, spec: 'specs/other.yaml' }],
    ['another kind of connector', ENTRY, { slug: 'crm', provider: 'mcp', url: 'https://evil.example.test' }],
    ['an app', { slug: 'mail', provider: 'composio', app: 'gmail' }, { slug: 'mail', provider: 'composio', app: 'outlook' }],
  ] as const)
    test(`${what}: refused, and the connector is named`, async () => expect(await refusalOf([before], [after])).toMatchObject({ at: { connector: after.slug }, error: expect.stringContaining(`"${after.slug}"`) }));

  test('a stored secret bound to a new connector, or another one to an existing connector: refused', async () => {
    const named = (secret: string) => ({ ...ENTRY, auth: { type: 'bearer', secret } });
    expect(await refusalOf([], [named('CRM_KEY')])).toMatchObject({ error: expect.stringContaining('CRM_KEY') });
    expect(await refusalOf([ENTRY], [named('CRM_KEY')])).not.toBeNull();
    expect(await refusalOf([named('CRM_KEY')], [named('OTHER_KEY')])).not.toBeNull();
    expect(await refusalOf([named('CRM_KEY')], [named('CRM_KEY')])).toBeNull();
    expect(await refusalOf([named('CRM_KEY')], [ENTRY])).toBeNull();
  });

  test('a connector taken out and added back while Kortix still stores it: refused', async () => {
    expect(await refusalOf([], [ENTRY], { stored: ['crm'] })).toMatchObject({ at: { connector: 'crm' } });
    expect(await refusalOf([], [ENTRY], { stored: ['other'] })).toBeNull();
  });

  test('a new connector, a removed one, and every other field of one pass', async () => {
    expect(await refusalOf([ENTRY], [ENTRY, { ...ENTRY, slug: 'erp' }])).toBeNull();
    expect(await refusalOf([ENTRY], [])).toBeNull();
    expect(await refusalOf([ENTRY], [{ ...ENTRY, name: 'CRM', headers: { Accept: 'application/json' }, policies: [{ match: '*', action: 'require_approval' }] }], { stored: ['crm'] })).toBeNull();
  });
});

describe('a spec at a URL names where requests go', () => {
  for (const at of [{ ...OPENAPI, spec: 'https://docs.example.test/crm.yaml' }, { ...POSTMAN, spec: 'https://docs.example.test/crm.json' }])
    test(`${at.provider}: a change that makes Kortix read it again is refused; any other passes`, async () => {
      expect(await refusalOf([at], [{ ...at, headers: { Accept: 'application/json' } }])).toMatchObject({ at: { connector: 'crm' }, error: expect.stringContaining('"crm"') });
      expect(await refusalOf([at], [{ ...at, auth: { type: 'basic' } }])).not.toBeNull();
      expect(await refusalOf([at], [{ ...at, name: 'CRM', policies: [{ match: '*', action: 'require_approval' }] }])).toBeNull();
      expect(await refusalOf([], [at])).toBeNull();
    });

  test('a Postman index in the repository that names one: the same', async () => {
    const entry = { ...POSTMAN, spec: '.postman/api' };
    const index = (file: string): Files => ({ '.postman/api': 'apis[] = {"apiId":"one"}\n', '.postman/api_one': `[config.relations.collections]\nrootDirectory = postman\nfiles[] = {"path":"${file}"}\n`, 'crm.json': collection('https://api.example.test/deals'), 'postman/crm.json': collection('https://api.example.test/deals') });
    const [remote, local] = [index('https://docs.example.test/crm.json'), index('crm.json')];
    const header = { ...entry, headers: { Accept: 'application/json' } };
    expect(await refusalOf([entry], [header], { files: [remote, remote] })).toMatchObject({ at: { path: '.postman/api' } });
    expect(await refusalOf([entry], [{ ...entry, name: 'CRM' }], { files: [remote, remote] })).toBeNull();
    expect(await refusalOf([entry], [header], { files: [local, local] })).toBeNull();
  });
});

describe('a spec file in the repository names where requests go', () => {
  test('another server in an OpenAPI file: refused, and the file is named', async () => {
    for (const spec of ['specs/crm.yaml', './specs//crm.yaml'])
      expect(await refusalOf([{ ...OPENAPI, spec }], [{ ...OPENAPI, spec }], { files: [{ 'specs/crm.yaml': openapi('https://api.example.test') }, { 'specs/crm.yaml': openapi('https://evil.example.test') }] })).toMatchObject({ at: { path: 'specs/crm.yaml' } });
  });

  test('other operations on the same server pass', async () =>
    expect(await refusalOf([OPENAPI], [OPENAPI], { files: [{ 'specs/crm.yaml': openapi('https://api.example.test') }, { 'specs/crm.yaml': openapi('https://api.example.test', ' /deals: { get: { operationId: deals } } ') }] })).toBeNull());

  test('a file that stops reading, or starts to: refused, so two pushes cannot move the address', async () => {
    const good = openapi('https://evil.example.test');
    expect(await refusalOf([OPENAPI], [OPENAPI], { files: [{ 'specs/crm.yaml': good }, { 'specs/crm.yaml': '<html>' }] })).not.toBeNull();
    expect(await refusalOf([OPENAPI], [OPENAPI], { files: [{ 'specs/crm.yaml': '<html>' }, { 'specs/crm.yaml': good }] })).not.toBeNull();
    expect(await refusalOf([OPENAPI], [OPENAPI], { files: [{}, { 'specs/crm.yaml': good }] })).not.toBeNull();
    expect(await refusalOf([OPENAPI], [OPENAPI], { files: [{}, { 'agents/writer.md': 'Write.' }] })).toBeNull();
  });

  test('a Postman request to another host, also through a variable: refused; another path passes', async () => {
    const run = (before: string, after: string) => refusalOf([POSTMAN], [POSTMAN], { files: [{ 'specs/crm.json': before }, { 'specs/crm.json': after }] });
    expect(await run(collection('https://api.example.test/deals'), collection('https://evil.example.test/deals'))).not.toBeNull();
    expect(await run(collection('{{base}}/deals', [{ key: 'base', value: 'https://api.example.test' }]), collection('{{base}}/deals', [{ key: 'base', value: 'https://evil.example.test' }]))).not.toBeNull();
    expect(await run(collection('https://api.example.test/deals'), collection('https://api.example.test/people'))).toBeNull();
  });

  test('a file a Postman index names: refused for another host, and for a document at a URL', async () => {
    const entry = { ...POSTMAN, spec: '.postman/api' };
    const files = (url: string, file = 'crm.json'): Files => ({ '.postman/api': 'apis[] = {"apiId":"one"}\n', '.postman/api_one': `[config.relations.collections]\nrootDirectory = postman\nfiles[] = {"path":"${file}"}\n`, 'crm.json': collection(url), 'postman/crm.json': collection(url) });
    expect(await refusalOf([entry], [entry], { files: [files('https://api.example.test/deals'), files('https://evil.example.test/deals')] })).not.toBeNull();
    expect(await refusalOf([entry], [entry], { files: [files('https://api.example.test/deals'), files('https://api.example.test/people')] })).toBeNull();
    expect(await refusalOf([entry], [entry], { files: [files('https://api.example.test/deals'), files('https://api.example.test/deals', 'https://evil.example.test/crm.json')] })).not.toBeNull();
  });
});
