/**
 * The diagnosis of a machine that failed readiness: the /proc parsers and the
 * summary a user reads in the release log, from synthetic guest files.
 */
import { describe, expect, test } from 'bun:test';
import { diagnoseAppRuntime, listeningPorts, mountedFsType, processIds } from './runtime-diagnosis';

const TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 00000000:1CA3 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0',
  '   1: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0 100 0 0 10 0',
  '   2: 0100007F:1435 0100007F:A1B2 01 00000000:00000000 00:00000000 00000000     0        0 3 1 0 100 0 0 10 0',
].join('\n');
const TCP6 = [
  '  sl  local_address                         remote_address                        st',
  '   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000',
].join('\n');
const MOUNTINFO = [
  '22 1 253:0 / / rw,relatime shared:1 - ext4 /dev/vda rw',
  '40 22 253:16 / /data rw,relatime shared:9 - ext4 /dev/vdb rw',
  '41 22 0:5 / /my\\040files rw - tmpfs tmpfs rw',
].join('\n');

describe('guest /proc parsing', () => {
  test('listening ports come from LISTEN rows only, v4 and v6', () => {
    expect(listeningPorts(TCP)).toEqual([5173, 7331]);
    expect(listeningPorts(TCP6)).toEqual([8080]);
    expect(listeningPorts('')).toEqual([]);
  });

  test('a mount is found by its decoded mount point', () => {
    expect(mountedFsType(MOUNTINFO, '/data')).toBe('ext4');
    expect(mountedFsType(MOUNTINFO, '/my files')).toBe('tmpfs');
    expect(mountedFsType(MOUNTINFO, '/pgdata')).toBeNull();
  });

  test('uid and gid come from the real-id column', () => {
    expect(processIds('Name:\tkortix-appd\nUid:\t0\t0\t0\t0\nGid:\t1000\t1000\t1000\t1000\n')).toEqual({ uid: 0, gid: 1000 });
  });
});

describe('diagnoseAppRuntime', () => {
  const unreachable = async (): Promise<never> => {
    throw new Error('kortix-appd status returned 502: upstream unreachable: Failed to connect');
  };

  test('a supervisor that exited: its last words, uid, ports and mounts reach the summary', async () => {
    const files: Record<string, string> = {
      '/tmp/kortix-appd-bootstrap.log': [
        '2026/11/30 10:00:00 [app] FATAL: data directory "/data/pg" has wrong ownership',
        '2026/11/30 10:00:00 [caddy] {"level":"error","logger":"http.log.error.log0","msg":"dial tcp 127.0.0.1:5173: connect: connection refused"}',
        '2026/11/30 10:00:01 app restart budget exhausted after 3 restarts: app exited: exit status 1',
      ].join('\n'),
      '/tmp/kortix-appd.pid': '41\n',
      '/proc/net/tcp': TCP.split('\n').slice(0, 1).join('\n'),
      '/proc/net/tcp6': '',
      '/proc/1/mountinfo': MOUNTINFO,
    };
    const diagnosis = await diagnoseAppRuntime(
      { status: unreachable, logLines: unreachable, readFile: async (path) => files[path] ?? null },
      { targetPort: 5173, mounts: ['/data'], command: ['/start.sh'] },
    );
    expect(diagnosis.data.appd).toMatchObject({ answered: false, pid: 41, running: false });
    expect(diagnosis.data.ports).toEqual([
      { port: 7331, role: 'kortix-appd control', listening: false },
      { port: 8080, role: 'Caddy ingress', listening: false },
      { port: 5173, role: 'app', listening: false },
    ]);
    expect(diagnosis.data.mounts).toEqual([{ path: '/data', mounted: true, fsType: 'ext4' }]);
    expect(diagnosis.lines).toHaveLength(2);
    expect(diagnosis.summary).toContain('kortix-appd is not running (pid 41 exited)');
    expect(diagnosis.summary).toContain('app restart budget exhausted after 3 restarts');
    expect(diagnosis.summary).toContain('port 5173 (app) is not listening; listening: none');
    expect(diagnosis.summary).toContain('/data mounted (ext4)');
  });

  test('a supervisor that answers: its status and log ring, the running uid', async () => {
    const diagnosis = await diagnoseAppRuntime(
      {
        status: async () => ({ status: 'restarting', ready: false, restarts: 2, last_exit: 'exit status 1' }),
        // The app's line sits before a long run of Caddy per-request lines.
        logLines: async () => [
          '[app] Error: listen EADDRINUSE :::8080',
          ...Array.from({ length: 200 }, () => '[caddy] {"level":"info","logger":"http.log.access.log0","status":502}'),
        ],
        readFile: async (path) => ({
          '/tmp/kortix-appd.pid': '7',
          '/proc/7/status': 'State:\tS (sleeping)\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n',
          '/proc/net/tcp': TCP,
        } as Record<string, string>)[path] ?? null,
      },
      { targetPort: 5173, mounts: [], command: null },
    );
    expect(diagnosis.lines).toEqual(['[app] Error: listen EADDRINUSE :::8080']);
    expect(diagnosis.summary).toContain('kortix-appd answered: status=restarting ready=false restarts=2 last exit: exit status 1');
    expect(diagnosis.summary).toContain('it runs as uid 0 gid 0');
    expect(diagnosis.summary).toContain('port 5173 (app) is listening');
  });

  test.each(['pid', 'process'])('a failed %s read leaves process state unknown and continues probes', async (failed) => {
    const diagnosis = await diagnoseAppRuntime({
      status: unreachable,
      logLines: unreachable,
      readFile: async (path) => {
        if (path === (failed === 'pid' ? '/tmp/kortix-appd.pid' : '/proc/41/status')) {
          throw new Error('provider unavailable');
        }
        if (path === '/tmp/kortix-appd.pid') return '41';
        if (path === '/proc/net/tcp') return TCP;
        if (path === '/proc/1/mountinfo') return MOUNTINFO;
        return null;
      },
    }, { targetPort: 5173, mounts: ['/data'], command: null });
    expect(diagnosis.data.appd.running).toBeNull();
    expect(diagnosis.summary).toContain('kortix-appd does not answer');
    expect(diagnosis.summary).not.toContain('never started');
    expect(diagnosis.summary).not.toContain('exited');
    expect(diagnosis.data.errors).toContain(`appd ${failed}: provider unavailable`);
    expect(diagnosis.data.listening).toEqual([5173, 7331]);
    expect(diagnosis.data.mounts).toEqual([{ path: '/data', mounted: true, fsType: 'ext4' }]);
  });

  test.each([
    [null, null, false, 'never started'],
    ['41', null, false, 'pid 41 exited'],
    ['41', 'State:\tZ (zombie)', false, 'pid 41 exited'],
    ['41', 'State:\tS (sleeping)', true, 'does not answer'],
  ])('successful process observations: pid=%s status=%s', async (pid, status, running, summary) => {
    const diagnosis = await diagnoseAppRuntime({
      status: unreachable,
      logLines: unreachable,
      readFile: async (path) => path === '/tmp/kortix-appd.pid' ? pid : path === '/proc/41/status' ? status : null,
    }, { targetPort: 3000, mounts: [], command: null });
    expect(diagnosis.data.appd.running).toBe(running);
    expect(diagnosis.summary).toContain(summary);
  });

  test('a provider without a file channel still reports, and a failing probe never throws', async () => {
    const diagnosis = await diagnoseAppRuntime(
      { status: unreachable, logLines: unreachable },
      { targetPort: 3000, mounts: ['/data'], command: null },
    );
    expect(diagnosis.summary).toContain('kortix-appd does not answer on port 7331');
    expect(diagnosis.data.mounts).toEqual([{ path: '/data', mounted: null, fsType: null }]);

    const broken = await diagnoseAppRuntime(
      { status: unreachable, logLines: unreachable, readFile: async () => { throw new Error('Platinum read returned 409'); } },
      { targetPort: 3000, mounts: [], command: null },
    );
    expect(broken.data.errors.some((entry) => entry.includes('409'))).toBe(true);
    expect(broken.data.appd.running).toBeNull();
    expect(broken.summary).toContain('kortix-appd does not answer');
    expect(broken.summary).not.toContain('never started');
  });
});
