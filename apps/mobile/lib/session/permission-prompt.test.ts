import { describe, expect, test } from 'bun:test';
import type { PermissionRequest, SessionAsk } from '@kortix/sdk';

import {
  accessAsksFrom,
  accessAsksOnScreen,
  mergePendingPermissions,
  parkedAskIdMap,
  permissionCapabilityLabel,
  permissionPromptDetail,
  permissionPromptTitle,
  pinnedPermission,
} from './permission-prompt';

function makePermission(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: 'perm_live_1',
    sessionID: 'ses_1',
    permission: 'bash',
    patterns: ['ls -la'],
    metadata: {},
    always: ['*'],
    ...overrides,
  };
}

function makeAsk(overrides: Partial<SessionAsk> = {}): SessionAsk {
  return {
    id: 'permission:ask_1',
    kind: 'permission',
    session_id: 'ses_1',
    surface_session_id: 'ses_1',
    session_title: 'Test session',
    request_id: 'req_1',
    title: 'Run command',
    asked_at: '2026-10-01T10:00:00.000Z',
    expires_at: null,
    permission: {
      tool: 'bash',
      permission: 'bash',
      patterns: ['git status'],
      args: { command: 'git status' },
    },
    ...overrides,
  };
}

describe('mergePendingPermissions', () => {
  test('returns livePermissions by reference when no parked permissions are added', () => {
    const live = [makePermission({ id: 'req_live' })];

    expect(mergePendingPermissions(live, [], 'ses_1')).toBe(live);
    expect(
      mergePendingPermissions(
        live,
        [
          makeAsk({
            id: 'question:q1',
            kind: 'question',
            request_id: 'req_q1',
            permission: undefined,
            question: { questions: [] },
          }),
          makeAsk({
            id: 'access:a1',
            kind: 'access',
            request_id: 'req_a1',
            permission: undefined,
            access: { colleague: 'Review release', connectors: ['github'], secrets: [] },
          }),
          makeAsk({
            id: 'permission:dup',
            kind: 'permission',
            request_id: 'req_live',
          }),
          makeAsk({
            id: 'permission:no-payload',
            kind: 'permission',
            request_id: 'req_empty',
            permission: undefined,
          }),
        ],
        'ses_1',
      ),
    ).toBe(live);
  });

  test('deduplicates by request_id with live winning over parked', () => {
    const live = [
      makePermission({
        id: 'req_shared',
        permission: 'edit',
        patterns: ['src/app.ts'],
        metadata: { source: 'live' },
      }),
    ];
    const parked = [
      makeAsk({
        id: 'permission:p_shared',
        request_id: 'req_shared',
        permission: {
          tool: 'edit',
          permission: 'edit',
          patterns: ['stale.ts'],
          args: { source: 'parked' },
        },
      }),
      makeAsk({
        id: 'permission:p_new',
        request_id: 'req_parked_only',
        permission: {
          tool: 'write',
          permission: 'write',
          patterns: ['README.md'],
          args: { filePath: 'README.md' },
        },
      }),
    ];

    const merged = mergePendingPermissions(live, parked, 'ses_runtime');
    expect(merged).toHaveLength(2);
    expect(merged[0]).toBe(live[0]);
    expect(merged[1]).toEqual({
      id: 'req_parked_only',
      sessionID: 'ses_runtime',
      permission: 'write',
      patterns: ['README.md'],
      metadata: { filePath: 'README.md' },
      always: ['*'],
    });
  });

  test('maps 5 batched parked-only permissions with normalized metadata and patterns', () => {
    const parked: SessionAsk[] = [
      makeAsk({
        id: 'permission:1',
        request_id: 'req_1',
        permission: { tool: 'bash', permission: 'bash', patterns: ['pnpm typecheck'], args: { cwd: '/repo' } },
      }),
      makeAsk({
        id: 'permission:2',
        request_id: 'req_2',
        permission: { tool: 'edit', permission: 'edit', patterns: ['src/a.ts'], args: null },
      }),
      makeAsk({
        id: 'permission:3',
        request_id: 'req_3',
        permission: { tool: 'write', permission: 'write', patterns: undefined as unknown as string[], args: 'raw-string' },
      }),
      makeAsk({
        id: 'permission:4',
        request_id: 'req_4',
        permission: { tool: 'webfetch', permission: 'webfetch', patterns: ['https://example.com'], args: undefined },
      }),
      makeAsk({
        id: 'permission:5',
        request_id: 'req_5',
        permission: { tool: 'mcp', permission: 'mcp', patterns: ['linear/list_issues'], args: { limit: 10 } },
      }),
    ];

    const merged = mergePendingPermissions([], parked, 'ses_batch');
    expect(merged).toHaveLength(5);
    expect(merged.map((p) => p.id)).toEqual(['req_1', 'req_2', 'req_3', 'req_4', 'req_5']);
    expect(merged.every((p) => p.sessionID === 'ses_batch')).toBe(true);
    expect(merged.every((p) => p.always.length === 1 && p.always[0] === '*')).toBe(true);
    expect(merged[0]!.metadata).toEqual({ cwd: '/repo' });
    expect(merged[1]!.metadata).toEqual({});
    expect(merged[2]!.patterns).toEqual([]);
    expect(merged[2]!.metadata).toEqual({});
    expect(merged[3]!.metadata).toEqual({});
    expect(merged[4]!.metadata).toEqual({ limit: 10 });
  });

  test('deduplicates duplicate parked request_ids', () => {
    const parked = [
      makeAsk({ id: 'permission:first', request_id: 'req_dup' }),
      makeAsk({
        id: 'permission:second',
        request_id: 'req_dup',
        permission: { tool: 'read', permission: 'read', patterns: ['other.txt'], args: {} },
      }),
    ];
    const merged = mergePendingPermissions([], parked, 'ses_1');
    expect(merged).toHaveLength(1);
    expect(merged[0]!.permission).toBe('bash');
  });
});

describe('parkedAskIdMap', () => {
  test('maps request_id to ask.id for question and permission asks only', () => {
    const map = parkedAskIdMap([
      makeAsk({ id: 'permission:p1', kind: 'permission', request_id: 'req_p1' }),
      makeAsk({
        id: 'question:q1',
        kind: 'question',
        request_id: 'req_q1',
        permission: undefined,
        question: { questions: [] },
      }),
      makeAsk({
        id: 'approval:ap1',
        kind: 'approval',
        request_id: 'req_ap1',
        permission: undefined,
        approval: { action: 'send_email' },
      }),
      makeAsk({
        id: 'access:ac1',
        kind: 'access',
        request_id: 'req_ac1',
        permission: undefined,
        access: { colleague: 'Audit docs', connectors: ['notion'], secrets: [] },
      }),
      makeAsk({
        id: 'grant:g1',
        kind: 'grant',
        request_id: 'req_g1',
        permission: undefined,
        grant: {
          requester_type: 'agent',
          agent_name: 'builder',
          resource_type: 'connector',
          resource_id: 'github',
          level: 'read',
          reason: 'Read pull requests',
        },
      }),
    ]);

    expect(map.size).toBe(2);
    expect(map.get('req_p1')).toBe('permission:p1');
    expect(map.get('req_q1')).toBe('question:q1');
    expect(map.has('req_ap1')).toBe(false);
    expect(map.has('req_ac1')).toBe(false);
    expect(map.has('req_g1')).toBe(false);
  });

  test('empty list returns empty map', () => {
    expect(parkedAskIdMap([]).size).toBe(0);
  });
});

describe('accessAsksFrom', () => {
  test('returns access and grant asks that include payloads and filters out others', () => {
    const accessAsk = makeAsk({
      id: 'access:1',
      kind: 'access',
      request_id: 'req_access',
      permission: undefined,
      access: { colleague: 'Summarize repo', connectors: ['github'], secrets: ['API_TOKEN'] },
    });
    const grantAsk = makeAsk({
      id: 'grant:1',
      kind: 'grant',
      request_id: 'req_grant',
      permission: undefined,
      grant: {
        requester_type: 'agent',
        agent_name: 'helper',
        resource_type: 'secret',
        resource_id: 'BUILD_KEY',
        level: 'use',
        reason: 'Run release verification',
      },
    });
    const accessWithoutPayload = makeAsk({
      id: 'access:missing',
      kind: 'access',
      request_id: 'req_missing_access',
      permission: undefined,
      access: undefined,
    });
    const grantWithoutPayload = makeAsk({
      id: 'grant:missing',
      kind: 'grant',
      request_id: 'req_missing_grant',
      permission: undefined,
      grant: undefined,
    });
    const permissionAsk = makeAsk({ id: 'permission:1', kind: 'permission', request_id: 'req_p1' });

    expect(
      accessAsksFrom([
        permissionAsk,
        accessAsk,
        accessWithoutPayload,
        grantAsk,
        grantWithoutPayload,
      ]),
    ).toEqual([accessAsk, grantAsk]);
  });
});

describe('accessAsksOnScreen', () => {
  test('keeps a deciding ask in chronological order even after optimistic removal', () => {
    const older = makeAsk({
      id: 'access:older',
      kind: 'access',
      request_id: 'req_older',
      asked_at: '2026-10-01T10:00:00.000Z',
      permission: undefined,
      access: { colleague: 'First task', connectors: ['github'], secrets: [] },
    });
    const newer = makeAsk({
      id: 'access:newer',
      kind: 'access',
      request_id: 'req_newer',
      asked_at: '2026-10-01T10:05:00.000Z',
      permission: undefined,
      access: { colleague: 'Second task', connectors: [], secrets: ['TOKEN'] },
    });

    expect(accessAsksOnScreen([newer], older)).toEqual([older, newer]);
    expect(accessAsksOnScreen([older, newer], older)).toEqual([older, newer]);
    expect(accessAsksOnScreen([newer], null)).toEqual([newer]);
  });
});

describe('permissionCapabilityLabel', () => {
  test('maps known permission capabilities to clean action-noun labels', () => {
    expect(permissionCapabilityLabel('edit')).toBe('Edit file');
    expect(permissionCapabilityLabel('write')).toBe('Write file');
    expect(permissionCapabilityLabel('read')).toBe('Read file');
    expect(permissionCapabilityLabel('bash')).toBe('Run command');
    expect(permissionCapabilityLabel('webfetch')).toBe('Fetch URL');
    expect(permissionCapabilityLabel('mcp')).toBe('Use MCP tool');
    expect(permissionCapabilityLabel('doom_loop')).toBe('Repeat tool call');
  });

  test('known permission wins over metadata.title', () => {
    expect(permissionCapabilityLabel('bash', { title: 'Custom title' })).toBe('Run command');
  });

  test('unknown permission falls back to metadata.title then permissionLabel', () => {
    expect(permissionCapabilityLabel('custom_tool', { title: '  Run migration  ' })).toBe(
      'Run migration',
    );
    expect(permissionCapabilityLabel('custom_tool')).toBe('custom_tool');
    expect(permissionCapabilityLabel('custom_tool', { title: '   ' })).toBe('custom_tool');
    expect(permissionCapabilityLabel('custom_tool', { title: 123 })).toBe('custom_tool');
  });
});

describe('pinnedPermission', () => {
  test('undefined for an empty list', () => {
    expect(pinnedPermission([])).toBeUndefined();
  });

  test('the oldest (first) pending permission', () => {
    const permissions = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
    expect(pinnedPermission(permissions)).toEqual({ id: 'p1' });
  });
});

describe('permissionPromptTitle', () => {
  test('known permission types get their question-style title', () => {
    expect(permissionPromptTitle('bash')).toBe('Run this command?');
    expect(permissionPromptTitle('edit')).toBe('Edit a file?');
    expect(permissionPromptTitle('write')).toBe('Write a file?');
    expect(permissionPromptTitle('read')).toBe('Read a file?');
    expect(permissionPromptTitle('webfetch')).toBe('Fetch a URL?');
    expect(permissionPromptTitle('mcp')).toBe('Use an MCP tool?');
    expect(permissionPromptTitle('doom_loop')).toBe('Repeat this tool call?');
  });

  test('an unknown type falls back to metadata.title when present', () => {
    expect(permissionPromptTitle('custom_thing', { title: 'Deploy to production?' })).toBe(
      'Deploy to production?',
    );
  });

  test('an unknown type with no usable metadata falls back to the label as a question', () => {
    expect(permissionPromptTitle('custom_thing')).toBe('custom_thing?');
    expect(permissionPromptTitle('custom_thing', { title: '   ' })).toBe('custom_thing?');
    expect(permissionPromptTitle('custom_thing', { title: 42 })).toBe('custom_thing?');
  });

  test('a known type wins over metadata.title', () => {
    expect(permissionPromptTitle('bash', { title: 'Something else' })).toBe(
      'Run this command?',
    );
  });
});

describe('permissionPromptDetail', () => {
  test('joins patterns with two spaces, mirroring web', () => {
    expect(permissionPromptDetail(['rm -rf /tmp/x', 'ls'])).toBe('rm -rf /tmp/x  ls');
  });

  test('a single pattern', () => {
    expect(permissionPromptDetail(['npm install'])).toBe('npm install');
  });

  test('falls back to metadata.title when there are no patterns', () => {
    expect(permissionPromptDetail(undefined, { title: 'curl https://example.com' })).toBe(
      'curl https://example.com',
    );
    expect(permissionPromptDetail([], { title: 'curl https://example.com' })).toBe(
      'curl https://example.com',
    );
  });

  test('null when neither patterns nor a usable metadata title exist', () => {
    expect(permissionPromptDetail(undefined)).toBeNull();
    expect(permissionPromptDetail([])).toBeNull();
    expect(permissionPromptDetail(undefined, {})).toBeNull();
    expect(permissionPromptDetail(undefined, { title: '  ' })).toBeNull();
    expect(permissionPromptDetail(undefined, { title: 7 })).toBeNull();
  });
});
