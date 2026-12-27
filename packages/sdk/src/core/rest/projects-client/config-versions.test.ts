import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { ApiError } from '../../http/api/errors';
import {
  getConfigVersion,
  listConfigVersions,
  restoreConfigVersion,
  revertConfigVersion,
  saveConfigChange,
  type ConfigRefusal,
  type ConfigChangeResult,
  type ConfigVersionDetail,
  type ConfigVersionList,
} from './config-versions';

// Config Volume P4.6: the SDK surface of the config version routes (P4.3).
// Synthetic ids only.
const WS = 'ws-1';
const V1 = 'vc_00000000000000000000000001';
const V2 = 'vc_00000000000000000000000002';

let calls: { url: string; method: string; body: unknown }[] = [];
let next: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  next = { status: 200, body: {} };
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const author = { kind: 'person' as const, id: 'user-1', label: 'Ada' };
const applied: ConfigChangeResult = {
  status: 'applied',
  version: { id: V2, author, message: 'Rename the agent', created_at: '2026-12-05T00:00:00.000Z' },
  noop: false,
};

/** The refusal a write answers, in the shape of the route's body. */
const refusal = (http_status: number, code: string, extra: Record<string, unknown> = {}) => ({
  status: 'refused',
  http_status,
  code,
  error: `refused: ${code}`,
  ...extra,
});

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('expected the call to reject');
}

describe('saveConfigChange', () => {
  test('POSTs the change to /config/changes and returns the new version', async () => {
    next = { status: 200, body: applied };
    const result = await saveConfigChange(WS, {
      files: [{ path: 'kortix.yaml', content: 'name: ws\n' }],
      removes: ['agents/old.md'],
      base: V1,
      message: 'Rename the agent',
    });
    expect(calls).toEqual([
      {
        url: `http://test.local/workspaces/${WS}/config/changes`,
        method: 'POST',
        body: { files: [{ path: 'kortix.yaml', content: 'name: ws\n' }], removes: ['agents/old.md'], base: V1, message: 'Rename the agent' },
      },
    ]);
    expect(result).toEqual(applied);
  });

  test('sends allow_secrets only when the caller sets it', async () => {
    next = { status: 200, body: applied };
    await saveConfigChange(WS, { files: [], removes: ['a.md'], base: V1, message: 'm', allow_secrets: true });
    expect((calls[0].body as Record<string, unknown>).allow_secrets).toBe(true);
  });

  test('a held change (202) carries held, change_request and message', async () => {
    // P4.4's 202 body: `status: 'held'`, no `version`, no `noop` (nothing was saved).
    const held: ConfigChangeResult = {
      status: 'held',
      held: true,
      change_request: { cr_id: 'cr-1', number: 4, url: 'http://test.local/workspaces/ws-1/review?id=cr%3Acr-1' },
      message: 'Nothing was saved yet: a person must merge change request #4 to apply this change.',
    };
    next = { status: 202, body: held };
    const result = await saveConfigChange(WS, { files: [{ path: 'kortix.yaml', content: 'x' }], removes: [], base: V1, message: 'm' });
    expect(result).toEqual(held);
    // `status` narrows the union: a held answer names its change request and has no version.
    if (result.status !== 'held') throw new Error('expected a held change');
    expect([result.change_request.number, 'version' in result]).toEqual([4, false]);
  });

  test('409 config_conflict rejects with an ApiError that names the changed files', async () => {
    next = { status: 409, body: refusal(409, 'config_conflict', { files: ['kortix.yaml'] }) };
    const err = await rejection(saveConfigChange(WS, { files: [{ path: 'kortix.yaml', content: 'x' }], removes: [], base: V1, message: 'm' }));
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('config_conflict');
    const details: ConfigRefusal = err.details;
    expect(details.files).toEqual(['kortix.yaml']);
  });

  test('422 MANIFEST_INVALID and config_secret_detected keep their issues and findings', async () => {
    next = { status: 422, body: refusal(422, 'MANIFEST_INVALID', { issues: [{ path: 'kortix.yaml', message: 'bad' }], issue_count: 1 }) };
    const invalid = await rejection(saveConfigChange(WS, { files: [], removes: ['a'], base: V1, message: 'm' }));
    expect([invalid.status, invalid.code]).toEqual([422, 'MANIFEST_INVALID']);
    expect((invalid.details as ConfigRefusal).issues?.[0]?.path).toBe('kortix.yaml');

    next = {
      status: 422,
      body: refusal(422, 'config_secret_detected', { findings: [{ file: 'kortix.yaml', line: 3, rule: 'aws', label: 'AWS key' }], findings_total: 1 }),
    };
    const secret = await rejection(saveConfigChange(WS, { files: [], removes: ['a'], base: V1, message: 'm' }));
    expect([secret.status, secret.code]).toEqual([422, 'config_secret_detected']);
    expect((secret.details as ConfigRefusal).findings?.[0]?.line).toBe(3);
  });

  test('400, 403 and 503 refusals keep their status and code', async () => {
    const cases: Array<[number, string, Record<string, unknown>]> = [
      [400, 'config_change_too_large', {}],
      [403, 'role', { action: 'project.gitops.push' }],
      [503, 'config_busy', { retryable: true }],
      [503, 'request_deadline', {}],
    ];
    for (const [status, code, extra] of cases) {
      next = { status, body: refusal(status, code, extra) };
      const err = await rejection(saveConfigChange(WS, { files: [], removes: ['a'], base: V1, message: 'm' }));
      expect([err.status, err.code]).toEqual([status, code]);
      if (status === 403) expect((err.details as ConfigRefusal).action).toBe('project.gitops.push');
    }
  });
});

describe('listConfigVersions', () => {
  const page: ConfigVersionList = {
    versions: [
      { id: V2, author, message: 'Rename the agent', created_at: '2026-12-05T00:00:00.000Z', parent_id: V1, paths: ['kortix.yaml'], paths_truncated: true },
    ],
    next_cursor: 'cursor-2',
    head: V2,
  };

  test('GETs one page without a query when no option is set', async () => {
    next = { status: 200, body: page };
    const result = await listConfigVersions(WS);
    expect(calls[0]).toMatchObject({ url: `http://test.local/workspaces/${WS}/config/versions`, method: 'GET' });
    expect(result.head).toBe(V2);
    expect(result.next_cursor).toBe('cursor-2');
    expect(result.versions[0].parent_id).toBe(V1);
    expect(result.versions[0].paths_truncated).toBe(true);
  });

  test('sends limit and cursor', async () => {
    next = { status: 200, body: page };
    await listConfigVersions(WS, { limit: 50, cursor: 'cursor-2' });
    expect(calls[0].url).toBe(`http://test.local/workspaces/${WS}/config/versions?limit=50&cursor=cursor-2`);
  });

  test('409 config_volume_off reaches no error handler: a workspace that keeps its config in git is a state the caller shows', async () => {
    const errors: unknown[] = [];
    configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok', onError: (error) => errors.push(error) });
    try {
      next = { status: 409, body: refusal(409, 'config_volume_off') };
      expect((await rejection(listConfigVersions(WS))).code).toBe('config_volume_off');
      expect((await rejection(getConfigVersion(WS, V1))).code).toBe('config_volume_off');
      expect(errors).toEqual([]);
      // Any other refusal of a read still reaches it.
      next = { status: 400, body: refusal(400, 'config_version_invalid') };
      await rejection(listConfigVersions(WS, { cursor: 'bad' }));
      expect(errors).toHaveLength(1);
    } finally {
      configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
    }
  });

  test('409 config_volume_off rejects with its code', async () => {
    next = { status: 409, body: refusal(409, 'config_volume_off') };
    const err = await rejection(listConfigVersions(WS));
    expect([err.status, err.code]).toEqual([409, 'config_volume_off']);
  });
});

describe('getConfigVersion', () => {
  test('GETs one version with its files and diff', async () => {
    const detail: ConfigVersionDetail = {
      version: { id: V2, author, message: 'm', created_at: '2026-12-05T00:00:00.000Z', parent_id: V1, paths: ['kortix.yaml', 'logo.png'] },
      files: [{ path: 'kortix.yaml', sha256: 'ab', size: 9, mode: 420 }],
      files_truncated: false,
      diff: [
        { path: 'kortix.yaml', status: 'changed', patch: '@@ -1 +1 @@\n-a\n+b\n', patch_omitted: null },
        { path: 'logo.png', status: 'added', patch: null, patch_omitted: 'binary' },
      ],
    };
    next = { status: 200, body: detail };
    const result = await getConfigVersion(WS, V2);
    expect(calls[0]).toMatchObject({ url: `http://test.local/workspaces/${WS}/config/versions/${V2}`, method: 'GET' });
    expect(result.files_truncated).toBe(false);
    expect(result.diff[1].patch_omitted).toBe('binary');
  });

  test('encodes the version id into the path', async () => {
    next = { status: 200, body: {} };
    await getConfigVersion(WS, 'a/b');
    expect(calls[0].url).toBe(`http://test.local/workspaces/${WS}/config/versions/a%2Fb`);
  });

  test('404 config_version_not_found rejects with its code', async () => {
    next = { status: 404, body: refusal(404, 'config_version_not_found', { version: V1 }) };
    const err = await rejection(getConfigVersion(WS, V1));
    expect([err.status, err.code]).toEqual([404, 'config_version_not_found']);
  });
});

describe('restoreConfigVersion', () => {
  test('POSTs the version, paths and message to /config/restore', async () => {
    next = { status: 200, body: applied };
    const result = await restoreConfigVersion(WS, { version: V1, paths: ['kortix.yaml'], message: 'Back to the old name' });
    expect(calls[0]).toEqual({
      url: `http://test.local/workspaces/${WS}/config/restore`,
      method: 'POST',
      body: { version: V1, paths: ['kortix.yaml'], message: 'Back to the old name' },
    });
    expect(result).toEqual(applied);
  });

  test('a restore that changes nothing answers noop', async () => {
    next = { status: 200, body: { ...applied, noop: true } };
    expect(await restoreConfigVersion(WS, { version: V1 })).toEqual({ ...applied, noop: true });
    expect(calls[0].body).toEqual({ version: V1 });
  });
});

describe('revertConfigVersion', () => {
  test('POSTs to /config/versions/{id}/revert with an empty body by default', async () => {
    next = { status: 200, body: applied };
    const result = await revertConfigVersion(WS, V2);
    expect(calls[0]).toEqual({ url: `http://test.local/workspaces/${WS}/config/versions/${V2}/revert`, method: 'POST', body: {} });
    expect(result.status).toBe('applied');
  });

  test('sends the message', async () => {
    next = { status: 200, body: applied };
    await revertConfigVersion(WS, V2, { message: 'Undo the rename' });
    expect(calls[0].body).toEqual({ message: 'Undo the rename' });
  });

  test('400 config_version_no_parent rejects with its code', async () => {
    next = { status: 400, body: refusal(400, 'config_version_no_parent') };
    const err = await rejection(revertConfigVersion(WS, V1));
    expect([err.status, err.code]).toEqual([400, 'config_version_no_parent']);
  });
});
