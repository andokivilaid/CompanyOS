import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import {
  cliPlatformAsset,
  isDevChannelVersion,
  parseDevVersion,
  runDevUpdate,
  sumsDigest,
  takeDevUpdateNotice,
} from './dev-update.ts';
import { managedTuiPath, tuiPlatformAsset } from './tui-bin.ts';

const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');

/** A stand-in `kortix` that answers `--version` like the real one. */
const newCli = (version: string) => `#!/bin/sh\necho "  Kortix CLI  v${version}"\n`;
const TUI = 'synthetic kortix-tui bytes\n';

let dir: string;
let server: ReturnType<typeof Bun.serve> | null = null;
let env: NodeJS.ProcessEnv;
const saved = { ...process.env };

/** Serve a `dev-latest` release whose CLI is `body`, listed with `listed` in SHA256SUMS. */
function release(body: string, listed = sha(body)) {
  const cli = cliPlatformAsset();
  const tui = tuiPlatformAsset();
  const files: Record<string, string> = {
    [`/dev-latest/SHA256SUMS`]: `${listed}  ${cli}\n${sha(TUI)}  ${tui}\n`,
    [`/dev-latest/${cli}`]: body,
    [`/dev-latest/${tui}`]: TUI,
    [`/dev-latest/${tui}.sha256`]: `${sha(TUI)}  ${tui}\n`,
  };
  server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const body = files[new URL(request.url).pathname];
      return body === undefined ? new Response('missing', { status: 404 }) : new Response(body);
    },
  });
  env = { ...process.env, KORTIX_TUI_RELEASE_BASE: `http://localhost:${server.port}` };
}

function installedCli(text: string): string {
  const path = join(dir, 'kortix');
  writeFileSync(path, text);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kortix-dev-update-'));
  process.env.KORTIX_CONFIG_FILE = join(dir, 'config.json');
  process.env.KORTIX_TUI_DIR = join(dir, 'tui');
});

afterEach(() => {
  server?.stop(true);
  server = null;
  process.env = { ...saved };
  rmSync(dir, { recursive: true, force: true });
});

describe('the dev channel', () => {
  test('only a dev build follows it', () => {
    expect(isDevChannelVersion('0.17.1-dev.e7fd1460')).toBe(true);
    expect(isDevChannelVersion('0.17.1')).toBe(false);
    expect(isDevChannelVersion('dev')).toBe(false);
  });

  test('SHA256SUMS and --version are read exactly', () => {
    const digest = 'a'.repeat(64);
    expect(sumsDigest(`${digest}  kortix-linux-x64\n${'b'.repeat(64)}  kortix-tui-linux-x64\n`, 'kortix-linux-x64')).toBe(digest);
    expect(sumsDigest(`${digest}  kortix-linux-x64-old\n`, 'kortix-linux-x64')).toBeNull();
    expect(parseDevVersion('  Kortix CLI  v0.17.1-dev.e7fd1460\n')).toBe('0.17.1-dev.e7fd1460');
    expect(parseDevVersion('Kortix CLI 0.17.1-dev.e7fd1460\n')).toBe('0.17.1-dev.e7fd1460');
    expect(parseDevVersion('Kortix CLI 0.17.1\n')).toBeNull();
  });
});

describe('runDevUpdate', () => {
  test('a newer dev-latest replaces the binary, installs its TUI first, and leaves one notice', async () => {
    const next = newCli('0.17.2-dev.abcdef12');
    release(next);
    const bin = installedCli(newCli('0.17.1-dev.11111111'));

    const result = await runDevUpdate({ version: '0.17.1-dev.11111111', binPath: bin, env });

    expect(result).toEqual({ kind: 'updated', from: '0.17.1-dev.11111111', to: '0.17.2-dev.abcdef12' });
    expect(readFileSync(bin, 'utf8')).toBe(next);
    expect(readFileSync(managedTuiPath('0.17.2-dev.abcdef12', env), 'utf8')).toBe(TUI);
    expect(takeDevUpdateNotice()).toBe('kortix updated to 0.17.2-dev.abcdef12 (was 0.17.1-dev.11111111).');
    expect(takeDevUpdateNotice()).toBeNull();
  });

  test('the same build as dev-latest stays as it is', async () => {
    const current = newCli('0.17.1-dev.11111111');
    release(current);
    const bin = installedCli(current);
    expect(await runDevUpdate({ version: '0.17.1-dev.11111111', binPath: bin, env })).toEqual({
      kind: 'current',
      version: '0.17.1-dev.11111111',
    });
    expect(existsSync(managedTuiPath('0.17.1-dev.11111111', env))).toBe(false);
  });

  test('a download that does not match SHA256SUMS changes nothing', async () => {
    release(newCli('0.17.2-dev.abcdef12'), 'c'.repeat(64));
    const old = newCli('0.17.1-dev.11111111');
    const bin = installedCli(old);
    await expect(runDevUpdate({ version: '0.17.1-dev.11111111', binPath: bin, env })).rejects.toThrow('checksum mismatch');
    expect(readFileSync(bin, 'utf8')).toBe(old);
    expect(takeDevUpdateNotice()).toBeNull();
  });

  test('a download that does not run as kortix changes nothing', async () => {
    release('#!/bin/sh\nexit 3\n');
    const old = newCli('0.17.1-dev.11111111');
    const bin = installedCli(old);
    await expect(runDevUpdate({ version: '0.17.1-dev.11111111', binPath: bin, env })).rejects.toThrow('did not run');
    expect(readFileSync(bin, 'utf8')).toBe(old);
  });
});
