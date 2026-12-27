import { describe, expect, test } from 'bun:test';
import {
  AGENT_MOUNT_PATH,
  type FolderGrant,
  NO_PRIVATE_CHANNEL_FOLDERS,
  agentFolder,
  agentFolderEligible,
  agentFolderGrants,
  agentFolderOwner,
  isAgentFolder,
  planFolderMounts,
  sessionMountCandidates,
} from './folders';
import { renderDriveNotes, type SessionDriveView } from './service';

// Synthetic agent keys: `sales` and `research` are primary, `viewer` is a helper.
const PRIMARY = new Set(['sales', 'research', 'mykortix']);
const NONE: ReadonlySet<string> = new Set();

describe('agentFolderOwner: which agent folder a session mounts (kortix_v2_ux on)', () => {
  test('a session of a primary agent mounts that agent’s folder', () => {
    expect(agentFolderOwner({ lineAgents: ['sales'], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBe('sales');
  });

  test('a session of a non-primary agent with no primary agent above it mounts none', () => {
    expect(agentFolderOwner({ lineAgents: ['viewer'], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBeNull();
    expect(agentFolderOwner({ lineAgents: [], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBeNull();
  });

  test('a helper a primary agent started mounts its primary agent’s folder', () => {
    expect(agentFolderOwner({ lineAgents: ['viewer', 'viewer', 'research'], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBe('research');
  });

  test('the session’s own primary agent comes before one higher on the chain', () => {
    expect(agentFolderOwner({ lineAgents: ['research', 'sales'], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBe('research');
  });

  test('a Bot chat and the non-primary children it starts mount the CHAT’s agent folder', () => {
    expect(agentFolderOwner({ lineAgents: ['sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: NONE })).toBe('sales');
    expect(agentFolderOwner({ lineAgents: ['viewer', 'sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: NONE })).toBe('sales');
  });

  test('a primary Bot started as a child from a chat mounts its OWN folder, and so do its helpers', () => {
    // From another Bot's chat.
    expect(agentFolderOwner({ lineAgents: ['research', 'sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: NONE })).toBe('research');
    expect(agentFolderOwner({ lineAgents: ['viewer', 'research', 'sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: NONE })).toBe('research');
    // From a My Kortix chat, which mounts no folder of its own.
    expect(agentFolderOwner({ lineAgents: ['research', 'mykortix'], chatAgent: 'mykortix', primary: PRIMARY, driveOff: NONE })).toBe('research');
    expect(agentFolderOwner({ lineAgents: ['viewer', 'mykortix'], chatAgent: 'mykortix', primary: PRIMARY, driveOff: NONE })).toBeNull();
  });

  test('drive_enabled false: no folder, and a chat never falls back to another agent’s folder', () => {
    expect(agentFolderOwner({ lineAgents: ['sales'], chatAgent: null, primary: PRIMARY, driveOff: new Set(['sales']) })).toBeNull();
    expect(agentFolderOwner({ lineAgents: ['viewer', 'sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: new Set(['sales']) })).toBeNull();
    // A primary child keeps its own folder when the chat's agent has its switch off.
    expect(agentFolderOwner({ lineAgents: ['research', 'sales'], chatAgent: 'sales', primary: PRIMARY, driveOff: new Set(['sales']) })).toBe('research');
    // Another agent's switch changes nothing here.
    expect(agentFolderOwner({ lineAgents: ['sales'], chatAgent: null, primary: PRIMARY, driveOff: new Set(['research']) })).toBe('sales');
  });

  test('a chat whose agent is no longer primary mounts none', () => {
    expect(agentFolderOwner({ lineAgents: ['viewer'], chatAgent: 'viewer', primary: PRIMARY, driveOff: NONE })).toBeNull();
  });

  test('My Kortix never gets a folder shared by every person who uses it', () => {
    expect(agentFolderEligible('mykortix', PRIMARY)).toBe(false);
    expect(agentFolderEligible('meta', new Set(['meta']))).toBe(false);
    expect(agentFolderOwner({ lineAgents: ['mykortix'], chatAgent: null, primary: PRIMARY, driveOff: NONE })).toBeNull();
    expect(agentFolderOwner({ lineAgents: ['viewer'], chatAgent: 'mykortix', primary: PRIMARY, driveOff: NONE })).toBeNull();
  });
});

describe('the agent folder in the mount plan', () => {
  // The person's own folder grant is a platform grant (`source: 'system'`): only that one reaches their sessions.
  const own: FolderGrant = { path: '/Users/ana', level: 'manage', principalType: 'user', principalId: 'ana', source: 'system' };
  const plan = (agentFolderPath: string | null, extra: FolderGrant[] = [], opts: { channelFolder?: string | null; slots?: number } = {}) =>
    planFolderMounts(
      sessionMountCandidates([own, ...extra], {
        agentId: 'sa',
        owner: 'ana',
        groupIds: new Set(),
        own: '/Users/ana',
        channelFolder: opts.channelFolder ?? null,
        privateChannelFolders: opts.channelFolder ? new Set([opts.channelFolder]) : NO_PRIVATE_CHANNEL_FOLDERS,
        projectFolderMade: false,
        agentFolder: agentFolderPath,
      }),
      opts.slots ?? 16,
      opts.channelFolder ? new Set([opts.channelFolder]) : NO_PRIVATE_CHANNEL_FOLDERS,
    ).mounts.map((m) => [m.path, m.mountPath, m.readOnly]);

  test('flag on: the agent folder mounts read-write at /drives/agent beside the person’s folder', () => {
    expect(plan(agentFolder('sales'))).toEqual([
      ['/Users/ana', '/drives/me', false],
      ['/Agents/sales', AGENT_MOUNT_PATH, false],
    ]);
  });

  test('flag off (no agent folder): the plan is today’s, and a legacy /Agents/<x> shared Drive keeps its name', () => {
    const legacy: FolderGrant = { path: '/Agents/sales', level: 'write', principalType: 'agent', principalId: 'sa', source: 'manual' };
    const named: FolderGrant = { path: '/Shared/agent', level: 'read', principalType: 'agent', principalId: 'sa' };
    expect(plan(null, [legacy, named])).toEqual([
      ['/Users/ana', '/drives/me', false],
      ['/Agents/sales', '/drives/sales', false],
      ['/Shared/agent', '/drives/agent', true],
    ]);
  });

  test('a legacy grant on the same folder mounts it once, at /drives/agent', () => {
    const legacy: FolderGrant = { path: '/Agents/sales', level: 'write', principalType: 'agent', principalId: 'sa', source: 'manual' };
    expect(plan(agentFolder('sales'), [legacy])).toEqual([
      ['/Users/ana', '/drives/me', false],
      ['/Agents/sales', AGENT_MOUNT_PATH, false],
    ]);
  });

  test('another folder named "agent" never takes /drives/agent', () => {
    const named: FolderGrant = { path: '/Shared/agent', level: 'read', principalType: 'agent', principalId: 'sa' };
    const mounts = plan(agentFolder('sales'), [named]);
    expect(mounts).toContainEqual(['/Agents/sales', AGENT_MOUNT_PATH, false]);
    expect(mounts).toContainEqual(['/Shared/agent', '/drives/agent-2', true]);
  });

  test('a shared Drive above it does not hide it: the agent folder keeps its fixed path', () => {
    const above: FolderGrant = { path: '/Agents', level: 'write', principalType: 'agent', principalId: 'sa' };
    expect(plan(agentFolder('sales'), [above])).toContainEqual(['/Agents/sales', AGENT_MOUNT_PATH, false]);
  });

  test('in a private channel’s thread it is read-only, like every folder but the channel’s', () => {
    const channel = '/Channels/c-1';
    expect(plan(agentFolder('sales'), [], { channelFolder: channel })).toContainEqual(['/Agents/sales', AGENT_MOUNT_PATH, true]);
  });
});

describe('agentFolderGrants: a person’s computed reach (kortix_v2_ux on)', () => {
  const base = { userId: 'ana', primary: new Set(['sales', 'research', 'mykortix']), usable: new Set<string>(), writable: new Set<string>(), owners: new Map<string, string | null>() };

  test('read for each primary agent the person may run, nothing for the others', () => {
    expect(agentFolderGrants({ ...base, usable: new Set(['sales', 'viewer']) })).toEqual([{ path: '/Agents/sales', level: 'read' }]);
    expect(agentFolderGrants(base)).toEqual([]);
  });

  test('write on a Personal Bot the person owns, even before an IAM grant names them', () => {
    expect(agentFolderGrants({ ...base, owners: new Map([['research', 'ana'], ['sales', 'ben']]) })).toEqual([{ path: '/Agents/research', level: 'write' }]);
  });

  test('write on each primary agent the person may write, nothing on the others; never My Kortix', () => {
    expect(agentFolderGrants({ ...base, writable: new Set(['sales']) })).toEqual([{ path: '/Agents/sales', level: 'write' }]);
    expect(agentFolderGrants({ ...base, writable: new Set(['sales', 'research', 'mykortix']) })).toEqual([
      { path: '/Agents/research', level: 'write' },
      { path: '/Agents/sales', level: 'write' },
    ]);
  });

  test('isAgentFolder names only /Agents/<agent> itself', () => {
    expect(isAgentFolder('/Agents/sales')).toBe(true);
    expect(isAgentFolder('/Agents/sales/Files')).toBe(false);
    expect(isAgentFolder('/Agents')).toBe(false);
    expect(isAgentFolder('/Shared/Agents/sales')).toBe(false);
  });
});

describe('renderDriveNotes: the agent folder has its own line', () => {
  const me = { mountPath: '/drives/me', subdir: '/Users/ana', role: 'me', readOnly: false } as SessionDriveView;
  const agent = { mountPath: AGENT_MOUNT_PATH, subdir: '/Agents/sales', role: 'drive', readOnly: false } as SessionDriveView;

  test('the table names it as the agent’s own folder, not a shared Drive', () => {
    const text = renderDriveNotes([me, agent], []);
    expect(text).toContain('| /drives/agent | /Agents/sales (this agent’s own folder, shared by all its sessions');
    expect(text).toContain('/drives/agent is this agent’s own folder (/Agents/sales)');
    expect(text).not.toContain('A shared Drive is seen by everyone');
    expect(text).toContain('/drives/agent is read by everyone who may use this agent: never copy the user’s own files there');
  });

  test('a session without it is told nothing about it', () => {
    expect(renderDriveNotes([me], [])).not.toContain('/drives/agent');
  });

  test('read-only, the line says read', () => {
    const text = renderDriveNotes([{ ...agent, readOnly: true }], []);
    expect(text).toContain('read the same files');
    expect(text).not.toContain('read and write the same files');
  });
});
