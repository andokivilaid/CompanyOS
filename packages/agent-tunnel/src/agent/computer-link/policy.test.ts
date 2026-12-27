import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ComputerPolicy, tempRoots, type PolicyOptions } from './policy';

let base = '';
let home = '';
let tmp = '';
let other = '';

function touch(path: string, text = 'x') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'computer-policy-')));
  home = join(base, 'home', 'ada');
  tmp = join(base, 'tmp');
  other = join(base, 'other');
  for (const file of [
    'Desktop/shot.png',
    '.ssh/id_ed25519',
    '.agent-tunnel/config.json',
    '.config/kortix/auth.json',
    '.aws/credentials',
    '.kube/config',
    'proj/.env.keys',
    'proj/.env.production.local',
    'proj/.env',
    'proj/.envrc',
    'proj/package.json',
    'proj/Makefile',
    'proj/src/a.ts',
    'proj/.git/config',
    'proj/node_modules/.bin/tsc',
    'proj/node_modules/left-pad/index.js',
    '.zshrc',
    '.local/bin/tool',
    'Library/LaunchAgents/x.plist',
    'Library/Keychains/login.keychain-db',
    'Library/Application Support/Google/Chrome/Default/Cookies',
    'Library/Application Support/Kortix/session.json',
    'Library/Application Support/SomeBrowser/Profile 1/Login Data',
    '.mozilla/firefox/p/cookies.sqlite',
    'private/notes.txt',
    'Documents/report.pdf',
  ]) touch(join(home, file));
  touch(join(tmp, 'TemporaryItems', 'drag.png'));
  touch(join(other, 'secret.txt'));
  symlinkSync(other, join(home, 'escape'));
  symlinkSync(join(home, '.ssh'), join(home, 'sshlink'));
  symlinkSync(join(other, 'new.txt'), join(home, 'dangle'));
  symlinkSync(join(home, 'Desktop'), join(home, 'desk'));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

function policy(extra: Partial<PolicyOptions> = {}): ComputerPolicy {
  return new ComputerPolicy({
    os: 'linux',
    home,
    tmpDirs: [tmp],
    agentHome: join(home, '.agent-tunnel'),
    blockedPaths: [join(home, 'private')],
    ...extra,
  });
}

type Kind = 'read' | 'write' | 'lstat' | 'entry-write' | 'move';
type Expect = 'ok' | 'above' | 'refused';

function run(p: ComputerPolicy, kind: Kind, path: string): Expect {
  const result =
    kind === 'move'
      ? p.move(path)
      : p.check(path, { access: kind === 'write' || kind === 'entry-write' ? 'write' : 'read', follow: kind === 'read' || kind === 'write' });
  if (!result.ok) return 'refused';
  return result.above ? 'above' : 'ok';
}

// [label, kind, path (relative to home unless absolute, `@tmp/…`, `@base/…`), expected, policy variant]
type Row = [string, Kind, string, Expect, ('mac' | 'readonly' | 'narrow')?];
const rows: Row[] = [
  // allowed
  ['a file in the home folder', 'read', 'Desktop/shot.png', 'ok'],
  ['writing a new file in the home folder', 'write', 'Desktop/new.txt', 'ok'],
  ['the home folder itself', 'read', '', 'ok'],
  ['an ordinary source file', 'write', 'proj/src/a.ts', 'ok'],
  ['a plain .env file reads', 'read', 'proj/.env', 'ok'],
  ['a plain .env file writes', 'write', 'proj/.env', 'ok'],
  ['package.json reads', 'read', 'proj/package.json', 'ok'],
  ['a dependency file reads', 'read', 'proj/node_modules/left-pad/index.js', 'ok'],
  ['a shell rc file reads', 'read', '.zshrc', 'ok'],
  ['a git config reads', 'read', 'proj/.git/config', 'ok'],
  ['a temp file reads', 'read', '@tmp/TemporaryItems/drag.png', 'ok'],
  ['a symlink inside home, followed', 'read', 'desk/shot.png', 'ok'],
  ['lstat of a symlink that points outside', 'lstat', 'escape', 'ok'],
  ['lstat of a symlink to the ssh folder', 'lstat', 'sshlink', 'ok'],
  ['`..` that stays inside', 'read', 'proj/../Desktop/shot.png', 'ok'],
  ['moving an ordinary file', 'move', 'Desktop/shot.png', 'ok'],
  ['moving a project that holds a .git folder', 'move', 'proj', 'ok'],
  // ancestors: the way down
  ['the root folder is above a root', 'read', '/', 'above'],
  ['the folder above home', 'read', '@base/home', 'above'],
  ['lstat of the folder above home', 'lstat', '@base/home', 'above'],
  ['writing in the folder above home', 'write', '@base/home/new.txt', 'refused'],
  ['a sibling of home is not on the way down', 'read', '@base/other/secret.txt', 'refused'],
  ['a folder off the way down', 'read', '@base/other', 'refused'],
  // never read
  ['an ssh key', 'read', '.ssh/id_ed25519', 'refused'],
  ['the ssh folder', 'read', '.ssh', 'refused'],
  ['lstat of an ssh key', 'lstat', '.ssh/id_ed25519', 'refused'],
  ["this agent's home", 'read', '.agent-tunnel/config.json', 'refused'],
  ['the Kortix CLI config', 'read', '.config/kortix/auth.json', 'refused'],
  ['the Kortix desktop app data', 'read', 'Library/Application Support/Kortix/session.json', 'refused'],
  ['the macOS keychains', 'read', 'Library/Keychains/login.keychain-db', 'refused'],
  ['cloud credentials', 'read', '.aws/credentials', 'refused'],
  ['a kube config', 'read', '.kube/config', 'refused'],
  ['a dotenvx key file', 'read', 'proj/.env.keys', 'refused'],
  ['a production env file', 'read', 'proj/.env.production.local', 'refused'],
  ['a Chrome profile', 'read', 'Library/Application Support/Google/Chrome/Default/Cookies', 'refused'],
  ["another browser's login database", 'read', 'Library/Application Support/SomeBrowser/Profile 1/Login Data', 'refused'],
  ['a Firefox cookie database', 'read', '.mozilla/firefox/p/cookies.sqlite', 'refused'],
  ['a blocked path from the config', 'read', 'private/notes.txt', 'refused'],
  ['writing a secret is refused too', 'write', '.aws/credentials', 'refused'],
  // never write
  ['a shell rc file', 'write', '.zshrc', 'refused'],
  ['a new file in ~/.local/bin', 'write', '.local/bin/evil', 'refused'],
  ['~/bin', 'write', 'bin/evil', 'refused'],
  ['a login item', 'write', 'Library/LaunchAgents/evil.plist', 'refused'],
  ['the git config', 'write', '.gitconfig', 'refused'],
  ["a coding agent's config", 'write', '.claude/settings.json', 'refused'],
  ['a git hook', 'write', 'proj/.git/hooks/pre-commit', 'refused'],
  ['a husky hook', 'write', 'proj/.husky/pre-commit', 'refused'],
  ['an editor task file', 'write', 'proj/.vscode/tasks.json', 'refused'],
  ['a .cursor folder in a project', 'write', 'proj/.cursor/rules', 'refused'],
  ['node_modules/.bin', 'write', 'proj/node_modules/.bin/tsc', 'refused'],
  ['package.json', 'write', 'proj/package.json', 'refused'],
  ['a Makefile (any case)', 'write', 'proj/Makefile', 'refused'],
  ['an .envrc', 'write', 'proj/.envrc', 'refused'],
  ['a .pth file', 'write', 'proj/site.pth', 'refused'],
  ['a .command file', 'write', 'Desktop/run.command', 'refused'],
  ['mkdir of a .git folder', 'entry-write', 'Documents/.git', 'refused'],
  ['a temp folder is read only', 'write', '@tmp/new.png', 'refused'],
  // symlink escapes
  ['reading through a symlink that leaves home', 'read', 'escape/secret.txt', 'refused'],
  ['writing through a symlink that leaves home', 'write', 'escape/new.txt', 'refused'],
  ['writing through a dangling symlink that leaves home', 'write', 'dangle', 'refused'],
  ['reading ssh keys through a symlink', 'read', 'sshlink/id_ed25519', 'refused'],
  // `..`
  ['`..` into the ssh folder', 'read', 'Desktop/../.ssh/id_ed25519', 'refused'],
  ['`..` out of home', 'read', '../../other/secret.txt', 'refused'],
  ['`..` above the root folder', 'read', '/../../etc/passwd', 'refused'],
  // bad input
  ['a NUL byte', 'read', 'Desktop/shot.png\0.txt', 'refused'],
  ['a relative path', 'read', '@rel', 'refused'],
  // moves
  ['moving ~/.config away', 'move', '.config', 'refused'],
  ['moving ~/Library away', 'move', 'Library', 'refused'],
  ['moving the home folder itself', 'move', '', 'refused'],
  ['moving a shell rc file', 'move', '.zshrc', 'refused'],
  // read only
  ['read only: writing a new file', 'write', 'Desktop/new.txt', 'refused', 'readonly'],
  ['read only: reading still works', 'read', 'Desktop/shot.png', 'ok', 'readonly'],
  ['read only: moving', 'move', 'Desktop/shot.png', 'refused', 'readonly'],
  // narrowed to ~/proj
  ['narrowed: outside the narrowed folder', 'read', 'Desktop/shot.png', 'refused', 'narrow'],
  ['narrowed: inside it', 'read', 'proj/src/a.ts', 'ok', 'narrow'],
  ['narrowed: home is now on the way down', 'read', '', 'above', 'narrow'],
  // macOS folds case
  ['macOS: .SSH is the ssh folder', 'read', '.SSH/id_ed25519', 'refused', 'mac'],
  ['macOS: .ZSHRC is the rc file', 'write', '.ZSHRC', 'refused', 'mac'],
  ['macOS: a .GIT folder', 'write', 'proj/.GIT/hooks/post-merge', 'refused', 'mac'],
  ['macOS: an ordinary file still writes', 'write', 'Desktop/Notes.txt', 'ok', 'mac'],
  ['Linux: .ZSHRC is another file', 'write', '.ZSHRC', 'ok'],
];

function resolveRowPath(path: string): string {
  if (path === '@rel') return 'Desktop/shot.png';
  if (path.startsWith('@tmp/')) return join(tmp, path.slice(5));
  if (path.startsWith('@base/')) return join(base, path.slice(6));
  if (path.startsWith('/')) return path;
  if (path.startsWith('..')) return `${home}/${path}`;
  return path ? `${home}/${path}` : home;
}

describe('the computer policy', () => {
  test(`has at least 40 rows (${rows.length})`, () => {
    expect(rows.length).toBeGreaterThanOrEqual(40);
  });

  for (const [label, kind, path, expected, variant] of rows) {
    test(`${label}: ${kind} → ${expected}`, () => {
      const p =
        variant === 'mac'
          ? policy({ os: 'macos' })
          : variant === 'readonly'
            ? policy({ readOnly: true })
            : variant === 'narrow'
              ? policy({ narrow: [[join(home, 'proj')]] })
              : policy();
      expect(run(p, kind, resolveRowPath(path))).toBe(expected);
    });
  }

  test('a refusal names the access it refused', () => {
    const result = policy().check(join(home, '.ssh/id_ed25519'), { access: 'read', follow: true });
    expect(result).toMatchObject({ ok: false, access: 'read' });
  });

  test('the way down from an ancestor names only the next folder toward each root', () => {
    const p = policy();
    expect([...(p.wayDown(join(base, 'home')) ?? [])]).toEqual(['ada']);
    expect([...(p.wayDown(base) ?? [])].sort()).toEqual(['home', 'tmp']);
    expect(p.wayDown(home)).toBeNull();
    expect(p.wayDown(other)).toBeNull();
  });

  test('a protected entry is hidden; an ordinary one is not', () => {
    const p = policy();
    expect(p.hidden(join(home, '.ssh'))).toBe(true);
    expect(p.hidden(join(home, 'proj/.env.keys'))).toBe(true);
    expect(p.hidden(join(home, 'Desktop'))).toBe(false);
    expect(p.hidden(join(home, '.zshrc'))).toBe(false);
  });

  test('macOS temp roots include the /private and /var spellings', () => {
    expect(tempRoots('macos', '/var/folders/ab/cd/T/')).toEqual([
      '/var/folders/ab/cd/T',
      '/private/var/folders/ab/cd/T',
    ]);
    expect(tempRoots('macos', '/private/var/folders/ab/cd/T')).toEqual([
      '/private/var/folders/ab/cd/T',
      '/var/folders/ab/cd/T',
    ]);
    expect(tempRoots('linux', '/tmp/')).toEqual(['/tmp']);
  });
});
