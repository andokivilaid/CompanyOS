import { describe, expect, test } from 'bun:test';
import type { DriveMountsFileBody } from '@kortix/api-contract/sandbox-layout';
import { driveMountsFile, type RecordedDriveMount } from './service';

const mount = (mountPath: string, subdir: string, readOnly: boolean): RecordedDriveMount => ({ driveId: 'drive-1', kind: 'project', mountPath, subdir, readOnly });

describe('driveMountsFile', () => {
  test('lists every folder with its Files path and access, and the config names a /Project file never shadows', () => {
    const body = JSON.parse(
      driveMountsFile([mount('/drives/project', '/Project', true), mount('/drives/memory', '/Project/Memory', false), mount('/drives/me', '/Users/ana', false)], 'config/kortix.yaml'),
    ) as DriveMountsFileBody;
    expect(body.version).toBe(1);
    expect(body.mounts).toEqual([
      { mount_path: '/drives/project', folder: '/Project', read_only: true },
      { mount_path: '/drives/memory', folder: '/Project/Memory', read_only: false },
      { mount_path: '/drives/me', folder: '/Users/ana', read_only: false },
    ]);
    expect(body.hide).toEqual(
      expect.arrayContaining(['config/kortix.yaml', 'config/kortix.yml', 'kortix.yaml', 'AGENTS.md', 'CLAUDE.md', 'agents', 'skills', 'tools', 'triggers', 'harnesses/opencode']),
    );
    expect(body.hide).not.toContain('scripts');
    expect(body.hide).not.toContain('memory');
  });
});
