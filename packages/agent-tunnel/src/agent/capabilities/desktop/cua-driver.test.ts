import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { bundledCuaDriverPath, CuaDriver, findCuaDriverBinary } from './cua-driver';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cua-driver-test-'));
  dirs.push(dir);
  return dir;
}

/** A stand-in driver: logs each invocation, and `serve` creates its socket. */
function fakeDriver(dir: string, callOutput = '{"ok":true}'): { binary: string; log: string } {
  const binary = join(dir, 'cua-driver');
  const log = join(dir, 'calls.log');
  writeFileSync(
    binary,
    `#!/bin/sh
echo "$* | embedded=$CUA_DRIVER_EMBEDDED telemetry=$CUA_DRIVER_RS_TELEMETRY_ENABLED host=$CUA_DRIVER_HOST_BUNDLE_ID" >> "${log}"
case "$1" in
  serve)
    # Like the real driver (0.31.0): refuses to start over an existing endpoint.
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "--socket" ]; then
        if [ -e "$2" ]; then echo "embedded daemon endpoint already exists at $2" >&2; exit 1; fi
        touch "$2"
      fi
      shift
    done
    sleep 30 ;;
  status)
    # Like the real driver: running only while a daemon listens on the socket.
    if [ "$2" = "--socket" ] && [ ! -e "$3" ]; then echo "not running"; else echo "running"; fi ;;
  call) echo '${callOutput}' ;;
esac
`,
  );
  chmodSync(binary, 0o755);
  return { binary, log };
}

describe('bundledCuaDriverPath', () => {
  test('finds the driver the desktop app ships beside the agent bundle', () => {
    const resources = join(tempDir(), 'Kortix.app', 'Contents', 'Resources');
    mkdirSync(join(resources, 'agent-tunnel'), { recursive: true });
    mkdirSync(join(resources, 'cua-driver'), { recursive: true });
    const agent = join(resources, 'agent-tunnel', 'agent-cli.js');
    writeFileSync(agent, '');
    expect(bundledCuaDriverPath(agent)).toBeNull();
    writeFileSync(join(resources, 'cua-driver', 'cua-driver'), '');
    expect(bundledCuaDriverPath(agent)).toBe(join(resources, 'cua-driver', 'cua-driver'));
  });

  test('an npm install has no bundled driver', () => {
    expect(bundledCuaDriverPath('/usr/local/lib/node_modules/@kortix/agent-tunnel/dist/agent-cli.js')).toBeNull();
    expect(bundledCuaDriverPath(undefined)).toBeNull();
  });
});

describe('findCuaDriverBinary', () => {
  test('an npm install never runs a driver installed elsewhere, nor one CUA_DRIVER_BIN names', () => {
    const home = tempDir();
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    const elsewhere = join(home, '.local', 'bin', 'cua-driver');
    writeFileSync(elsewhere, '#!/bin/sh\n');
    chmodSync(elsewhere, 0o755);
    const previous = { HOME: process.env.HOME, CUA_DRIVER_BIN: process.env.CUA_DRIVER_BIN };
    process.env.HOME = home;
    process.env.CUA_DRIVER_BIN = elsewhere;
    try {
      expect(findCuaDriverBinary('/usr/local/lib/node_modules/@kortix/agent-tunnel/dist/agent-cli.js')).toBeNull();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('the desktop app bundle returns its own driver at the bundle path', () => {
    const resources = join(tempDir(), 'Kortix.app', 'Contents', 'Resources');
    mkdirSync(join(resources, 'agent-tunnel'), { recursive: true });
    mkdirSync(join(resources, 'cua-driver'), { recursive: true });
    const driver = join(resources, 'cua-driver', 'cua-driver');
    writeFileSync(driver, '#!/bin/sh\n');
    chmodSync(driver, 0o755);
    expect(findCuaDriverBinary(join(resources, 'agent-tunnel', 'agent-cli.js'))).toBe(driver);
    chmodSync(driver, 0o777);
    expect(() => findCuaDriverBinary(join(resources, 'agent-tunnel', 'agent-cli.js'))).toThrow('must not be writable');
  });
});

describe('embedded driver', () => {
  test('starts its own private daemon as a child, never through LaunchServices, and calls through it', async () => {
    const dir = tempDir();
    const { binary, log } = fakeDriver(dir);
    const socketPath = join(dir, 'cua.sock');
    const driver = new CuaDriver({ binary, socketPath, hostBundleId: 'com.kortix.desktop' });
    try {
      expect(await driver.call('click', { pid: 1 })).toEqual({ ok: true });
      const calls = readFileSync(log, 'utf8').trim().split('\n');
      const serve = calls.find((line) => line.startsWith('serve '));
      expect(serve).toBe(
        `serve --embedded --no-permissions-gate --socket ${socketPath} | embedded=1 telemetry=0 host=com.kortix.desktop`,
      );
      expect(calls.at(-1)).toBe(
        `call click {"pid":1} --socket ${socketPath} | embedded=1 telemetry=0 host=com.kortix.desktop`,
      );
    } finally {
      driver.stop();
    }
  });

  test('a socket left by a previous agent is stopped and removed, and its own daemon starts', async () => {
    const dir = tempDir();
    const { binary, log } = fakeDriver(dir);
    const socketPath = join(dir, 'cua.sock');
    writeFileSync(socketPath, '');
    const driver = new CuaDriver({ binary, socketPath });
    try {
      expect(await driver.call('health_report', {})).toEqual({ ok: true });
      const commands = readFileSync(log, 'utf8').trim().split('\n').map((line) => line.split(' ')[0]);
      expect(commands).toEqual(['stop', 'serve', 'call']);
    } finally {
      driver.stop();
    }
  });

  test('a daemon that does not start fails the call, and the next call tries again', async () => {
    const dir = tempDir();
    const binary = join(dir, 'cua-driver');
    const log = join(dir, 'calls.log');
    writeFileSync(binary, `#!/bin/sh\necho "$1" >> "${log}"\n[ "$1" = serve ] && exit 1\necho '{"ok":true}'\n`);
    chmodSync(binary, 0o755);
    const driver = new CuaDriver({ binary, socketPath: join(dir, 'cua.sock') });
    await expect(driver.call('get_screen_size', {})).rejects.toThrow('cua-driver did not start');
    await expect(driver.call('get_screen_size', {})).rejects.toThrow('cua-driver did not start');
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['serve', 'serve']);
  });

  test('missingPermissions names the macOS grants the driver reports missing', async () => {
    const dir = tempDir();
    const { binary } = fakeDriver(dir, '{"accessibility":false,"screen_recording":true}');
    const driver = new CuaDriver({ binary, socketPath: join(dir, 'cua.sock') });
    try {
      expect(await driver.missingPermissions()).toEqual(['Accessibility']);
    } finally {
      driver.stop();
    }
  });
});
