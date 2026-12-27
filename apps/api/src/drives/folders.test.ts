import { describe, expect, test } from 'bun:test';
import {
  type FolderGrant,
  type FolderPrincipalType,
  adminOnlyPersonalFolder,
  folderAccess,
  folderKnownToTree,
  folderListed,
  folderVisible,
  generalListFolder,
  grantableFolder,
  listedAccess,
  grantCounts,
  grantReachesSessions,
  grantsCovering,
  NO_PRIVATE_CHANNEL_FOLDERS,
  planFolderMounts,
  privateChannelFolderOf,
  reservedRootInUse,
  sessionMountCandidates,
} from './folders';
import { splitOwnPicks, withOwnMemory } from './own-files';

describe('folderKnownToTree', () => {
  const grants = [{ path: '/Users/ana' }, { path: '/Research/Q3' }];

  test('a person’s folder, and a shared one, before anything was written to them', () => {
    expect(folderKnownToTree('/Users/ana', grants)).toBe(true);
    expect(folderKnownToTree('/Research', grants)).toBe(true);
    expect(folderKnownToTree('/Research/Q3', grants)).toBe(true);
    expect(folderKnownToTree('/Users', [])).toBe(true);
    expect(folderKnownToTree('/Company', [])).toBe(false);
  });

  test('anything else is not found', () => {
    expect(folderKnownToTree('/Users/bob', grants)).toBe(false);
    expect(folderKnownToTree('/Research/Q3/drafts', grants)).toBe(false);
    expect(folderKnownToTree('/workspace', grants)).toBe(false);
  });
});

// Private channels: a Drive path or listing must not reach a private channel's
// folder, and another thread's sandbox must not mount it.

describe('a private channel folder is reached only by its members', () => {
  const P = '/Channels/deals';
  const CH = new Set([P]);
  const grants: FolderGrant[] = [
    { path: '/Company', level: 'write', principalType: 'agent', principalId: 'sa', source: 'system' },
    { path: P, level: 'write', principalType: 'user', principalId: 'alice', source: 'system' },
  ];
  const alice = { userId: 'alice', privateChannelFolders: CH, projectFolderMade: false };
  const bob = { userId: 'bob', privateChannelFolders: CH, projectFolderMade: false };
  const admin = { userId: 'root', admin: true, privateChannelFolders: CH, projectFolderMade: false };

  test('privateChannelFolderOf names the channel folder of any path in it, and only of a private channel of the project', () => {
    expect(privateChannelFolderOf(`${P}/Memory/a.md`, CH)).toBe(P);
    expect(privateChannelFolderOf(P, CH)).toBe(P);
    expect(privateChannelFolderOf('/Channels', CH)).toBeNull();
    expect(privateChannelFolderOf('/Company/Channels/deals', CH)).toBeNull();
    expect(privateChannelFolderOf('/Channels/notes/a.md', CH)).toBeNull();
    expect(privateChannelFolderOf(`${P}/a.md`, NO_PRIVATE_CHANNEL_FOLDERS)).toBeNull();
  });

  test('a member reads and writes it; a non-member and a project admin get nothing', () => {
    expect(folderAccess(`${P}/Memory/a.md`, grants, alice)).toBe('write');
    expect(folderAccess(`${P}/Memory/a.md`, grants, bob)).toBe('none');
    expect(folderAccess(`${P}/Memory/a.md`, grants, admin)).toBe('none');
    expect(folderAccess('/Company/x.md', grants, admin)).toBe('manage');
  });

  test('a grant above the folder never reaches into it', () => {
    const wide: FolderGrant[] = [...grants, { path: '/', level: 'manage', principalType: 'user', principalId: 'bob' }];
    expect(folderAccess(`${P}/a.md`, wide, bob)).toBe('none');
  });

  test('the listing shows /Channels and the folder only to a member', () => {
    expect(folderVisible('/Channels', grants, alice)).toBe(true);
    expect(folderVisible(P, grants, alice)).toBe(true);
    for (const who of [bob, admin]) {
      expect(folderVisible('/Channels', grants, who)).toBe(false);
      expect(folderVisible(P, grants, who)).toBe(false);
    }
  });

  test('nothing in a private channel folder, nor /Channels that holds it, can be shared', () => {
    expect(grantableFolder('/Channels', CH)).toBe(false);
    expect(grantableFolder(P, CH)).toBe(false);
    expect(grantableFolder(`${P}/Memory`, CH)).toBe(false);
    expect(grantableFolder('/Company/Channels/ops', CH)).toBe(true);
    expect(grantableFolder('/Channels/notes', CH)).toBe(true);
  });
});

// Production blocker (prod-readiness finding 1): only the folders of a
// project's private channels are reserved. A folder a person made at
// `/Channels` keeps its sharing, its admin access and its mounts.
describe('a person-made /Channels folder is an ordinary folder', () => {
  const NOTES = '/Channels/notes';
  const grants: FolderGrant[] = [
    { path: '/Company', level: 'write', principalType: 'agent', principalId: 'sa', source: 'system' },
    { path: NOTES, level: 'write', principalType: 'user', principalId: 'bob' },
    { path: '/Channels/team', level: 'read', principalType: 'agent', principalId: 'sa' },
  ];
  // Flag off and no private channel (every project today), then a project with one private channel.
  for (const [label, channels] of [
    ['no private channel', NO_PRIVATE_CHANNEL_FOLDERS],
    ['a private channel elsewhere in /Channels', new Set(['/Channels/1f0e7c9a-0000-4000-8000-000000000001'])],
  ] as const) {
    const bob = { userId: 'bob', privateChannelFolders: channels, projectFolderMade: false };
    const carol = { userId: 'carol', privateChannelFolders: channels, projectFolderMade: false };
    const admin = { userId: 'root', admin: true, privateChannelFolders: channels, projectFolderMade: false };

    test(`${label}: its grants count, admins manage it, it can be shared`, () => {
      expect(folderAccess(`${NOTES}/a.md`, grants, bob)).toBe('write');
      expect(folderAccess(`${NOTES}/a.md`, grants, carol)).toBe('none');
      // A folder granted to an agent: a person reaches it only through that agent's Drive rules, never by being in the project.
      expect(folderAccess('/Channels/team/x.md', grants, carol)).toBe('none');
      expect(folderAccess(`${NOTES}/a.md`, grants, admin)).toBe('manage');
      expect(folderVisible(NOTES, grants, carol)).toBe(false);
      expect(folderVisible(NOTES, grants, bob)).toBe(true);
      expect(folderVisible('/Channels', grants, bob)).toBe(true);
      expect(grantableFolder(NOTES, channels)).toBe(true);
      expect(grantsCovering(`${NOTES}/a.md`, grants, channels).map((g) => g.path)).toEqual([NOTES]);
    });

    test(`${label}: a session of an agent it is shared with mounts it; a share with the person never reaches their session (AD12)`, () => {
      const plan = (folderGrants: FolderGrant[]) =>
        planFolderMounts(
          sessionMountCandidates(folderGrants, { agentId: 'sa', owner: 'bob', groupIds: new Set(), own: null, channelFolder: null, privateChannelFolders: channels, projectFolderMade: false }),
          16,
          channels,
        ).mounts.map((m) => `${m.path}${m.readOnly ? ':ro' : ''}`);
      expect(plan([...grants, { path: NOTES, level: 'write', principalType: 'agent', principalId: 'sa' }])).toEqual(['/Company', NOTES, '/Channels/team:ro']);
      expect(plan(grants)).toEqual(['/Company', '/Channels/team:ro']);
    });
  }

  test('no private channel: /Channels itself is shared and mounted like any folder', () => {
    const top: FolderGrant[] = [{ path: '/Channels', level: 'read', principalType: 'agent', principalId: 'sa' }];
    expect(grantableFolder('/Channels', NO_PRIVATE_CHANNEL_FOLDERS)).toBe(true);
    expect(folderAccess('/Channels/x.md', top, { agentId: 'sa', projectFolderMade: false })).toBe('read');
    const mounts = planFolderMounts(
      sessionMountCandidates(top, { agentId: 'sa', owner: null, groupIds: new Set(), own: null, channelFolder: null, privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false }),
      16,
    ).mounts;
    expect(mounts.map((m) => m.path)).toEqual(['/Channels']);
  });

  test('with a private channel, a grant on /Channels itself never mounts (the mount would show the channel folder) and never reaches into it', () => {
    const PRIV = '/Channels/1f0e7c9a-0000-4000-8000-000000000001';
    const channels = new Set([PRIV]);
    const top: FolderGrant[] = [{ path: '/Channels', level: 'manage', principalType: 'user', principalId: 'bob' }];
    const bob = { userId: 'bob', privateChannelFolders: channels, projectFolderMade: false };
    expect(folderAccess('/Channels/notes/a.md', top, bob)).toBe('manage');
    expect(folderAccess(`${PRIV}/a.md`, top, bob)).toBe('none');
    const mounts = planFolderMounts(
      sessionMountCandidates(top, { agentId: 'sa', owner: 'bob', groupIds: new Set(), own: null, channelFolder: null, privateChannelFolders: channels, projectFolderMade: false }),
      16,
      channels,
    ).mounts;
    expect(mounts).toEqual([]);
  });
});

describe('only the channel’s own threads mount a private channel folder', () => {
  const CH = new Set(['/Channels/deals', '/Channels/legal']);
  const grants: FolderGrant[] = [
    { path: '/Company', level: 'write', principalType: 'agent', principalId: 'sa', source: 'system' },
    { path: '/Users/alice', level: 'manage', principalType: 'user', principalId: 'alice', source: 'system' },
    { path: '/Channels/deals', level: 'write', principalType: 'user', principalId: 'alice', source: 'system' },
    { path: '/Channels/legal', level: 'write', principalType: 'user', principalId: 'alice', source: 'system' },
  ];
  const paths = (channelFolder: string | null, owner: string | null) =>
    planFolderMounts(
      sessionMountCandidates(grants, { agentId: 'sa', owner, groupIds: new Set(), own: owner ? '/Users/alice' : null, channelFolder, privateChannelFolders: CH, projectFolderMade: false }),
      16,
      CH,
    ).mounts.map((m) => `${m.path}${m.readOnly ? ':ro' : ''}`);

  test('a #general thread, even alice’s own private one, mounts no /Channels folder', () => {
    expect(paths(null, null)).toEqual(['/Company']);
    expect(paths(null, 'alice')).toEqual(['/Users/alice', '/Company']);
  });

  test('a thread of #deals mounts /Channels/deals read-write and no other private channel', () => {
    expect(paths('/Channels/deals', null)).toEqual(['/Company:ro', '/Channels/deals']);
    expect(paths('/Channels/deals', 'alice')).toEqual(['/Users/alice:ro', '/Company:ro', '/Channels/deals']);
  });

  test('in a private channel thread every folder but the channel’s own is read-only, so nothing of it is copied out', () => {
    const plan = planFolderMounts(
      sessionMountCandidates(grants, { agentId: 'sa', owner: 'alice', groupIds: new Set(), own: '/Users/alice', channelFolder: '/Channels/deals', privateChannelFolders: CH, projectFolderMade: false }),
      16,
    ).mounts;
    expect(plan.filter((m) => !m.readOnly).map((m) => m.path)).toEqual(['/Channels/deals']);
  });
});

describe('with chat on, a public channel or DM thread mounts its space folder', () => {
  const grants: FolderGrant[] = [
    { path: '/Users/ana', level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Sales', level: 'read', principalType: 'agent', principalId: 'sa', source: 'admin' },
  ];
  const paths = (spaceFolder: string | null, owner: string | null) =>
    planFolderMounts(
      sessionMountCandidates(grants, { agentId: 'sa', owner, groupIds: new Set(), own: owner ? '/Users/ana' : null, channelFolder: null, privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false, spaceFolder }),
      16,
    ).mounts.map((m) => `${m.path}@${m.mountPath}${m.readOnly ? ':ro' : ''}`);

  test('a #general thread and its workers mount /Company/Channels/general read-write', () => {
    expect(paths('/Company/Channels/general', null)).toEqual(['/Sales@/drives/sales:ro', '/Company/Channels/general@/drives/general']);
    expect(paths(null, null)).toEqual(['/Sales@/drives/sales:ro']);
  });

  test('a DM folder inside the owner’s own folder is not mounted twice', () => {
    expect(paths('/Users/ana/Agents/writer', 'ana')).toEqual(['/Users/ana@/drives/me', '/Sales@/drives/sales:ro']);
    expect(paths('/Users/ana/Agents/writer', null)).toEqual(['/Sales@/drives/sales:ro', '/Users/ana/Agents/writer@/drives/writer']);
  });
});

// A person's own folder opens for its owner and the project's admins (as
// people, never through a session); each admin open is recorded for the owner.
describe("a person's own folder opens for its owner and for admins as people", () => {
  const ANA = '/Users/ana';
  const grants: FolderGrant[] = [
    { path: ANA, level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Company', level: 'write', principalType: 'agent', principalId: 'sa', source: 'system' },
  ];
  const ana = { userId: 'ana', projectFolderMade: false };
  const bob = { userId: 'bob', projectFolderMade: false };
  const adminPerson = { userId: 'root', admin: true, adminPeople: true, projectFolderMade: false };
  const adminSession = { userId: 'root', admin: true, projectFolderMade: false };

  test('an admin signed in as a person manages it and sees it listed; a session of that admin does not', () => {
    expect(folderAccess(`${ANA}/notes.md`, grants, adminPerson)).toBe('manage');
    expect(folderVisible(ANA, grants, adminPerson)).toBe(true);
    expect(folderAccess(`${ANA}/notes.md`, grants, adminSession)).toBe('none');
    expect(folderVisible(ANA, grants, adminSession)).toBe(false);
  });

  test('adminPeople without admin reaches nothing; a plain member still gets nothing', () => {
    expect(folderAccess(ANA, grants, { ...bob, adminPeople: true })).toBe('none');
    expect(folderAccess(ANA, grants, bob)).toBe('none');
  });

  test('adminOnlyPersonalFolder names the folder an admin reaches only as admin, never their own or a shared one', () => {
    expect(adminOnlyPersonalFolder(`${ANA}/notes.md`, grants, adminPerson)).toBe(ANA);
    expect(adminOnlyPersonalFolder(`${ANA}/notes.md`, grants, ana)).toBeNull();
    expect(adminOnlyPersonalFolder('/Company/x.md', grants, adminPerson)).toBeNull();
    const shared: FolderGrant[] = [...grants, { path: `${ANA}/Shared`, level: 'read', principalType: 'user', principalId: 'root' }];
    expect(adminOnlyPersonalFolder(`${ANA}/Shared/a.md`, shared, adminPerson)).toBeNull();
    expect(adminOnlyPersonalFolder(`${ANA}/notes.md`, shared, adminPerson)).toBe(ANA);
  });

  test("a session never mounts another person's folder through its admin", () => {
    const candidates = sessionMountCandidates(grants, { agentId: 'sa', owner: 'root', groupIds: new Set(), own: null, channelFolder: null, privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false });
    expect(candidates.some((c) => c.path === ANA)).toBe(false);
  });
});

// Shared Drives (2026-11-03, `shared_drives`): nothing is shared with the
// whole project; an admin adds agents to a Drive, and everyone who may use one
// of them reaches it. The flag only decides whether `agentIds` is filled.
describe('shared Drives', () => {
  const grants: FolderGrant[] = [
    { path: '/Users/ana', level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Sales', level: 'write', principalType: 'agent', principalId: 'sa-sales' },
  ];

  test('a Drive added to an agent reaches everyone who may use that agent, at the grant level, and nobody else', () => {
    expect(folderAccess('/Sales/q3.md', grants, { userId: 'ana', agentIds: new Set(['sa-sales']), projectFolderMade: false })).toBe('write');
    expect(folderAccess('/Sales/q3.md', grants, { userId: 'ana', agentIds: new Set(['sa-support']), projectFolderMade: false })).toBe('none');
    expect(folderVisible('/Sales', grants, { userId: 'ana', projectFolderMade: false })).toBe(false);
  });

  test('a person with no agent (or with the flag off: no agentIds) has only their own folder', () => {
    const ana = { userId: 'ana', projectFolderMade: false };
    expect(folderVisible('/Users/ana', grants, ana)).toBe(true);
    expect(folderAccess('/Sales/q3.md', grants, ana)).toBe('none');
    expect(folderAccess('/Company/Memory/x.md', grants, ana)).toBe('none');
    expect(folderKnownToTree('/Company', [])).toBe(false);
  });

  test("a session of the agent mounts the Drive; a session of another agent does not, whoever started it", () => {
    const mounts = (agentId: string | null) =>
      planFolderMounts(
        sessionMountCandidates(grants, { agentId, owner: 'ana', groupIds: new Set(), own: '/Users/ana', channelFolder: null, privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false }),
        16,
      ).mounts.map((m) => `${m.path}@${m.mountPath}${m.readOnly ? ':ro' : ''}`);
    expect(mounts('sa-sales')).toEqual(['/Users/ana@/drives/me', '/Sales@/drives/sales']);
    expect(mounts('sa-support')).toEqual(['/Users/ana@/drives/me']);
    // The flag off: planSessionDrives passes no agent, so only the person's own folder mounts.
    expect(mounts(null)).toEqual(['/Users/ana@/drives/me']);
  });

  test("a private channel thread mounts the agent's Drive read-only", () => {
    const CH = new Set(['/Channels/deals']);
    const plan = planFolderMounts(
      sessionMountCandidates(grants, { agentId: 'sa-sales', owner: null, groupIds: new Set(), own: null, channelFolder: '/Channels/deals', privateChannelFolders: CH, projectFolderMade: false }),
      16,
      CH,
    ).mounts.map((m) => `${m.path}${m.readOnly ? ':ro' : ''}`);
    expect(plan).toEqual(['/Sales:ro', '/Channels/deals']);
  });
});

describe('a space folder (session_groups)', () => {
  test('a session in a space mounts the space folder read-write at /drives/space, beside its person folder', () => {
    const SPACE = '/Spaces/3f2a0c1e-0000-4000-8000-000000000001';
    const grants: FolderGrant[] = [{ path: '/Users/ana', level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' }];
    const mounts = planFolderMounts(
      sessionMountCandidates(grants, {
        agentId: null,
        owner: 'ana',
        groupIds: new Set(),
        own: '/Users/ana',
        channelFolder: null,
        privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS,
        projectFolderMade: false,
        spaceFolder: SPACE,
      }),
      16,
    ).mounts;
    expect(mounts.map((m) => [m.path, m.mountPath, m.readOnly])).toEqual([
      ['/Users/ana', '/drives/me', false],
      [SPACE, '/drives/space', false],
    ]);
  });
});

describe('a Space folder is reserved like a private channel folder', () => {
  const SPACE = '/Spaces/3f2a0c1e-0000-4000-8000-000000000001';
  const reserved = new Set([SPACE]);

  test('an admin does not reach it by role; a grant on it does (the API computes one for each person who sees the space)', () => {
    expect(folderAccess(`${SPACE}/outline.md`, [], { userId: 'admin', admin: true, privateChannelFolders: reserved, projectFolderMade: false })).toBe('none');
    const grant: FolderGrant = { path: SPACE, level: 'write', principalType: 'user', principalId: 'ana', source: 'system' };
    expect(folderAccess(`${SPACE}/outline.md`, [grant], { userId: 'ana', privateChannelFolders: reserved, projectFolderMade: false })).toBe('write');
  });

  test('a grant on /Spaces itself never reaches into a reserved space folder; another folder under /Spaces is ordinary', () => {
    const top: FolderGrant = { path: '/Spaces', level: 'manage', principalType: 'user', principalId: 'bob' };
    expect(folderAccess(`${SPACE}/outline.md`, [top], { userId: 'bob', privateChannelFolders: reserved, projectFolderMade: false })).toBe('none');
    expect(privateChannelFolderOf(`${SPACE}/a/b.md`, reserved)).toBe(SPACE);
    expect(privateChannelFolderOf('/Spaces/other/b.md', reserved)).toBeNull();
  });

  test('/Spaces holds the tree together only while it holds a space folder', () => {
    expect(reservedRootInUse('/Spaces', reserved)).toBe(true);
    expect(reservedRootInUse('/Spaces', NO_PRIVATE_CHANNEL_FOLDERS)).toBe(false);
    expect(reservedRootInUse('/Company', reserved)).toBe(false);
  });
});

describe('a Bot folder (kortix_v2_ux)', () => {
  const BOT = '/Bots/3f2a0c1e-0000-4000-8000-000000000002';
  const grants: FolderGrant[] = [{ path: '/Users/ana', level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' }];
  const plan = (botFolder: string | null, extra: FolderGrant[] = []) =>
    planFolderMounts(
      sessionMountCandidates([...grants, ...extra], {
        agentId: 'sa',
        owner: 'ana',
        groupIds: new Set(),
        own: '/Users/ana',
        channelFolder: null,
        privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS,
        projectFolderMade: false,
        botFolder,
      }),
      16,
    ).mounts.map((m) => [m.path, m.mountPath, m.readOnly]);

  test('a Bot session mounts its Bot folder read-write at /drives/bot, beside its person folder', () => {
    expect(plan(BOT)).toEqual([
      ['/Users/ana', '/drives/me', false],
      [BOT, '/drives/bot', false],
    ]);
  });

  test('any other session mounts no Bot folder (unchanged)', () => {
    expect(plan(null)).toEqual([['/Users/ana', '/drives/me', false]]);
  });

  test('a shared folder named "bot" never takes /drives/bot', () => {
    const shared: FolderGrant = { path: '/Shared/bot', level: 'read', principalType: 'agent', principalId: 'sa' };
    expect(plan(BOT, [shared])).toContainEqual(['/Shared/bot', '/drives/bot-folder', true]);
    expect(plan(BOT, [shared])).toContainEqual([BOT, '/drives/bot', false]);
  });
});

// The project folder the import made (Config Volume Plan P6.1): only the grant
// Kortix makes (`source: 'system'`, computed from repository access) reaches
// it. A grant anyone made on a path in it counts for nothing, whoever it
// names; elsewhere, and before the import made the folder, it counts as before.
describe('a grant anyone made in the project folder the import made counts for nothing', () => {
  /** A grant as the share route stores it, naming an agent by default. */
  const stored = (path: string, principalType: FolderPrincipalType = 'agent', principalId = 'sa'): FolderGrant => ({
    grantId: `grant:${principalType}:${path}`,
    path,
    level: 'write',
    principalType,
    principalId,
    source: 'manual',
  });
  const computed: FolderGrant = { path: '/Project', level: 'read', principalType: 'user', principalId: 'ana', source: 'system' };
  const grants = [stored('/Project'), stored('/Project/docs'), stored('/Docs'), computed];
  const ana = (projectFolderMade: boolean) => ({ userId: 'ana', groupIds: new Set(['team']), agentIds: new Set(['sa']), projectFolderMade });

  test('the rule reads the path and the source, never whom the grant names', () => {
    for (const principalType of ['agent', 'user', 'group'] as const) {
      const grant = (source: string, path = '/Project/docs'): FolderGrant => ({ path, level: 'write', principalType, principalId: 'x', source });
      expect(grantCounts(grant('manual'), true)).toBe(false);
      expect(grantCounts(grant('system'), true)).toBe(true);
      expect(grantCounts(grant('manual', '/Docs'), true)).toBe(true);
      expect(grantCounts(grant('manual'), false)).toBe(true);
    }
  });

  test('Files: the computed level in the folder, the stored grant elsewhere and before the import', () => {
    expect(folderAccess('/Project/docs/a.md', grants, ana(true))).toBe('read');
    expect(folderAccess('/Docs/a.md', grants, ana(true))).toBe('write');
    expect(folderAccess('/Project/docs/a.md', grants, ana(false))).toBe('write');
    // Without the computed grant, a stored grant inside does not even list the folder.
    expect(folderVisible('/Project', [stored('/Project/docs')], ana(true))).toBe(false);
    expect(folderVisible('/Project', [stored('/Project/docs')], ana(false))).toBe(true);
  });

  test('mounts: the folder only at its computed level, the same grant elsewhere read-write', () => {
    const mounts = (projectFolderMade: boolean) =>
      planFolderMounts(
        sessionMountCandidates(grants, {
          agentId: 'sa',
          owner: null,
          groupIds: new Set(),
          own: null,
          channelFolder: null,
          privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS,
          projectFolderMade,
          projectFolder: projectFolderMade ? { path: '/Project', level: 'read', priority: -1 } : null,
        }),
        16,
      ).mounts.map((m) => `${m.path}${m.readOnly ? ':ro' : ''}`);
    expect(mounts(true)).toEqual(['/Project:ro', '/Docs']);
    expect(mounts(false)).toEqual(['/Docs', '/Project']);
  });

  test('a person’s or a team’s grant counts for nothing in the folder either, in Files and in their sessions', () => {
    const people = [stored('/Project', 'user', 'ana'), stored('/Project/docs', 'group', 'team'), stored('/Docs', 'user', 'ana')];
    expect(folderAccess('/Project/docs/a.md', [...people, computed], ana(true))).toBe('read');
    expect(folderAccess('/Docs/a.md', people, ana(true))).toBe('write');
    expect(folderAccess('/Project/docs/a.md', people, ana(false))).toBe('write');
    expect(folderVisible('/Project', [stored('/Project/docs', 'group', 'team')], ana(true))).toBe(false);
    // Ana's own session: a share with her or her team never reaches it (AD12); only the computed project folder mounts.
    const mounts = (projectFolderMade: boolean) =>
      planFolderMounts(
        sessionMountCandidates(people, {
          agentId: 'sa',
          owner: 'ana',
          groupIds: new Set(['team']),
          own: null,
          channelFolder: null,
          privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS,
          projectFolderMade,
          projectFolder: projectFolderMade ? { path: '/Project', level: 'read', priority: -1 } : null,
        }),
        16,
      ).mounts.map((m) => `${m.path}${m.readOnly ? ':ro' : ''}`);
    expect(mounts(true)).toEqual(['/Project:ro']);
    expect(mounts(false)).toEqual([]);
  });
});

describe('a share with a person reaches the person, never their session (AD12)', () => {
  const grant = (principalType: FolderPrincipalType, source?: string): FolderGrant => ({ path: '/Research', level: 'write', principalType, principalId: principalType === 'agent' ? 'sa' : principalType === 'group' ? 'team' : 'ana', ...(source ? { source } : {}) });

  test('a grant to an agent, or one Kortix made, may reach a session; a manual share with a person or a team never', () => {
    expect(grantReachesSessions(grant('agent'))).toBe(true);
    expect(grantReachesSessions(grant('agent', 'manual'))).toBe(true);
    expect(grantReachesSessions(grant('user', 'system'))).toBe(true);
    expect(grantReachesSessions(grant('group', 'system'))).toBe(true);
    for (const source of ['manual', 'scim', 'sso', 'invite', undefined]) {
      expect(grantReachesSessions(grant('user', source))).toBe(false);
      expect(grantReachesSessions(grant('group', source))).toBe(false);
    }
  });

  test('the share counts for Ana in Files; her own session does not mount it, for her or her team', () => {
    for (const shared of [grant('user', 'manual'), grant('group', 'manual')]) {
      expect(folderAccess('/Research/a.md', [shared], { userId: 'ana', groupIds: new Set(['team']), projectFolderMade: false })).toBe('write');
      const mounts = planFolderMounts(
        sessionMountCandidates([shared], { agentId: 'sa', owner: 'ana', groupIds: new Set(['team']), own: null, channelFolder: null, privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false }),
        16,
      ).mounts;
      expect(mounts).toEqual([]);
    }
  });
});

describe('a person-run session mounts only the folders its person picked (A5.3, A5.5, AD24)', () => {
  const own = '/Users/ana';
  const grants: FolderGrant[] = [
    { path: own, level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' },
    { path: '/Company', level: 'read', principalType: 'agent', principalId: 'sa', source: 'system' },
    // A share with the agent inside Ana's folder: the agent's own view, untouched by her picks.
    { path: `${own}/Shared`, level: 'write', principalType: 'agent', principalId: 'sa', source: 'manual' },
  ];
  const plan = (ownPicks: readonly string[] | null, slots = 8) =>
    planFolderMounts(
      sessionMountCandidates(grants, {
        agentId: 'sa', owner: 'ana', groupIds: new Set(), own, channelFolder: null,
        privateChannelFolders: NO_PRIVATE_CHANNEL_FOLDERS, projectFolderMade: false,
        ...(ownPicks ? { ownPicks } : {}),
      }),
      slots,
    );

  test('no scope: the whole folder at /drives/me (the agent’s share inside it with it)', () => {
    expect(plan(null).mounts.map((m) => `${m.path} ${m.mountPath}`)).toEqual([`${own} /drives/me`, '/Company /drives/company']);
  });

  test('picked folders mount at /drives/me/<path>, read-write at the person’s level, before every other folder', () => {
    const mounts = plan(['notes', 'projects/q3']).mounts;
    expect(mounts.map((m) => `${m.path} ${m.mountPath}${m.readOnly ? ':ro' : ''}`)).toEqual([
      `${own}/notes /drives/me/notes`,
      `${own}/projects/q3 /drives/me/projects/q3`,
      '/Company /drives/company:ro',
      `${own}/Shared /drives/shared`,
    ]);
    expect(mounts.filter((m) => m.path.startsWith(own) && m.path !== `${own}/Shared`).every((m) => m.viaPerson)).toBe(true);
  });

  test('an empty scope mounts none of the folder; the agent’s own share inside it stays', () => {
    expect(plan([]).mounts.map((m) => m.path)).toEqual(['/Company', `${own}/Shared`]);
  });

  test('past the mount limit the picks come first and the rest is listed as skipped', () => {
    const p = plan(['a', 'b'], 2);
    expect(p.mounts.map((m) => m.path)).toEqual([`${own}/a`, `${own}/b`]);
    expect(p.skipped).toEqual(['/Company', `${own}/Shared`]);
  });

  test('the memory folder mounts whatever the scope says, before its first page (AD25 clarification)', () => {
    // As planSessionDrives splits the scope: the drive holds no Memory folder yet.
    const picks = (scope: string[]) => splitOwnPicks(withOwnMemory(scope), (rel) => (rel === 'notes' ? 'dir' : null)).folders;
    expect(plan(picks([])).mounts.map((m) => `${m.path} ${m.mountPath}${m.readOnly ? ':ro' : ''}`)).toEqual([
      `${own}/Memory /drives/me/Memory`,
      '/Company /drives/company:ro',
      `${own}/Shared /drives/shared`,
    ]);
    expect(plan(picks(['notes'])).mounts.map((m) => m.mountPath)).toEqual(['/drives/me/Memory', '/drives/me/notes', '/drives/company', '/drives/shared']);
  });
});

// Decision AD82: "Can list" shows a name and opens nothing. Decision AD83: a
// folder granted to an agent reaches the people who may use it at read only.
describe('"Can list" (AD82) and read through an agent (AD83)', () => {
  const on = { userId: 'u-member', groupIds: new Set<string>(), pathAccess: true, projectFolderMade: false };
  const rows = [{ path: '/Sales' }];

  test('a "Can list" row shows the folder and what is below it by name, at list', () => {
    expect(folderListed('/Sales', rows, on)).toBe(true);
    expect(folderListed('/Sales/q1/plan.md', rows, on)).toBe(true);
    expect(listedAccess('/Sales/q1/plan.md', [], rows, on)).toBe('list');
    expect(folderListed('/Finance', rows, on)).toBe(false);
  });

  test('it never opens content: the content level stays none', () => {
    expect(folderAccess('/Sales/q1/plan.md', [], on)).toBe('none');
    expect(folderVisible('/Sales/q1/plan.md', [], on)).toBe(false);
  });

  test('a content grant wins over the list row', () => {
    const grants: FolderGrant[] = [{ path: '/Sales/q1', level: 'read', principalType: 'user', principalId: 'u-member', source: 'manual', createdAt: new Date() } as FolderGrant];
    expect(listedAccess('/Sales/q1/plan.md', grants, rows, on)).toBe('read');
    expect(listedAccess('/Sales/q2', grants, rows, on)).toBe('list');
  });

  test('flag off: no list at all', () => {
    expect(folderListed('/Sales', rows, { ...on, pathAccess: false })).toBe(false);
    expect(listedAccess('/Sales', [], rows, { ...on, pathAccess: false })).toBe('none');
  });

  test('roots that take no general access never list', () => {
    for (const path of ['/Users/ana', '/Agents/sales', '/Bots/b1', '/Config/agents', '/Spaces/s1', '/Company', '/Company/Channels/general/Memory']) {
      expect(generalListFolder(path)).toBe(false);
      expect(folderListed(path, [{ path }], on)).toBe(false);
    }
    expect(generalListFolder('/Sales')).toBe(true);
    expect(generalListFolder('/')).toBe(false);
  });

  test('AD98: the project folder takes a "Can list" row like any folder', () => {
    for (const path of ['/Project', '/Project/Apps/storefront']) {
      expect(generalListFolder(path)).toBe(true);
      expect(folderListed(path, [{ path }], on)).toBe(true);
    }
  });

  test('AD83: an agent’s write grant reaches a person who may use the agent at read only', () => {
    const grants: FolderGrant[] = [{ path: '/Ops', level: 'write', principalType: 'agent', principalId: 'sa-ops', source: 'manual', createdAt: new Date() } as FolderGrant];
    const person = { userId: 'u-member', groupIds: new Set<string>(), agentIds: new Set(['sa-ops']), pathAccess: true, projectFolderMade: false };
    expect(folderAccess('/Ops/run.md', grants, { ...person, agentsReadOnly: true })).toBe('read');
    // Without the cap (a session's own agent): the grant's level.
    expect(folderAccess('/Ops/run.md', grants, person)).toBe('write');
    expect(folderAccess('/Ops/run.md', grants, { agentId: 'sa-ops', pathAccess: true, agentsReadOnly: true, projectFolderMade: false })).toBe('write');
  });
});
