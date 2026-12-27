/**
 * What a session may reach on this computer over the computer link.
 *
 * Every file request goes through `ComputerPolicy` first. The rules:
 *
 * - Roots: the home folder (read and write) and the temp folders (read only).
 *   A narrowing list (this computer's `allowedPaths`, a grant's `paths`)
 *   narrows them. Folders above a root answer only the way down to it.
 * - Never read or written: this agent's own home, ssh keys, the keychains,
 *   the Kortix CLI and desktop app data, other tools' logins and keys, secret
 *   file names (`.env.keys*`, `.env.prod*`, browser cookie and login
 *   databases), and this computer's `blockedPaths`.
 * - Never written: anything that runs code on its own (shell startup files,
 *   login items, `~/.local/bin`, git config and hooks, agent and editor
 *   config, `node_modules/.bin`, `package.json`, `Makefile`, …).
 *
 * Resolution: a NUL byte is refused, `..` folds lexically, then symlinks
 * resolve through the nearest existing ancestor (a dangling symlink is
 * followed to where it points). Prefix checks compare whole components, and
 * fold case on macOS, whose default volume ignores case.
 *
 * Paths are POSIX and arrive as the computer spells them (`/Users/ada/x`).
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';

export type PolicyOs = 'macos' | 'linux' | 'windows';
export type PolicyAccess = 'read' | 'write';

export interface PolicyOptions {
  os: PolicyOs;
  /** The computer's home folder. */
  home: string;
  /** Read-only roots: the temp folders, every spelling (`tempRoots`). */
  tmpDirs: string[];
  /** This agent's home (credential, access.json). */
  agentHome: string;
  /** Extra folders never read or written: this computer's `blockedPaths`. */
  blockedPaths?: string[];
  /** Refuse every write. */
  readOnly?: boolean;
  /** Each list narrows the roots to the folders it names. */
  narrow?: string[][];
  /** Extra folders never written (the agent's own program folders). */
  neverWrite?: string[];
  env?: { XDG_CONFIG_HOME?: string; ZDOTDIR?: string };
}

export type PolicyResult =
  | { ok: true; real: string; above: boolean }
  | { ok: false; access: PolicyAccess; why: string };

/**
 * Logins, keys and secret stores under the home folder: never read. Each
 * holds a credential wider than what a session should carry.
 */
const SECRET_STORES = [
  '.aws', '.config/gh', '.netrc', '.gnupg', '.docker/config.json', '.kube', '.config/gcloud', '.azure',
  '.config/op', '.password-store', '.config/dotenvx', '.dotenvx', 'Library/Application Support/dotenvx',
  '.npmrc', '.pypirc', '.config/hub', '.git-credentials', '.config/git/credentials', '.pgpass', '.my.cnf',
  '.claude/.credentials.json', '.codex/auth.json', '.local/share/opencode/auth.json', '.config/vercel',
  'Library/Application Support/com.vercel.cli', '.wrangler', 'Library/Preferences/.wrangler', '.supabase',
  'Library/Cookies', 'Library/Containers/com.apple.Safari', 'Library/Safari', 'Library/Mail',
  'Library/Messages', 'Library/Group Containers/group.com.apple.notes',
  '.cargo/credentials', '.cargo/credentials.toml', '.config/stripe', '.fly', '.vault-token', '.terraform.d',
  '.config/configstore', '.gemini/oauth_creds.json', '.config/github-copilot', '.config/heroku', '.netlify',
  'Library/Application Support/netlify', '.config/doctl', '.oci', '.config/hcloud', '.config/scw',
  '.config/railway', '.railway', '.config/flyctl', '.config/1Password', '.gem/credentials', '.pulumi',
  '.config/sentry-cli', '.sentryclirc', '.config/ngrok', 'Library/Application Support/ngrok', '.config/tailscale',
  '.boto', '.s3cfg', '.config/rclone', '.mc', '.databrickscfg', '.snowflake', '.config/linear',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox', 'Library/Application Support/Arc', 'Library/Application Support/Microsoft Edge',
];

/** Kortix's own logins on this computer, and the ssh keys and keychains. */
const LOGIN_ROOTS = [
  '.agent-tunnel', '.ssh', 'Library/Keychains', '.config/kortix',
  // The desktop app's data (its session and the agent homes it runs).
  'Library/Application Support/Kortix', '.config/Kortix',
];

/** Run on their own: shell startup, login items, git, package managers, agents' and editors' config. */
const RUNS = [
  '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout', '.bashrc', '.bash_profile', '.bash_login',
  '.bash_logout', '.profile', '.inputrc', '.config/fish', '.config/zsh', '.oh-my-zsh', '.zsh', '.local/bin',
  'bin', 'Library/LaunchAgents', 'Library/LaunchDaemons', 'Library/Application Scripts', 'Library/Services',
  'Library/Workflows', '.config/autostart', '.gitconfig', '.config/git', '.npmrc', '.yarnrc', '.yarnrc.yml',
  '.bunfig.toml', '.config/environment.d', '.claude', '.claude.json', '.codex', '.config/opencode', '.opencode',
  '.pi', '.agents', '.cursor', '.gemini', '.config/goose', '.tmux.conf', '.config/tmux', '.vimrc', '.vim',
  '.config/nvim', '.emacs', '.emacs.d', '.cargo', '.rustup', '.config/mise', '.mise.toml', '.tool-versions',
  '.asdf', '.nvm', '.pyenv', '.direnvrc', '.config/direnv', '.hammerspoon', '.config/karabiner',
  'Library/Application Support/Code/User', 'Library/Application Support/Cursor/User', '.vscode',
  '.vscode-insiders', '.config/Code',
  '.zcompdump', '.p10k.zsh', '.zsh_plugins.txt', '.antigenrc', '.bash_aliases', '.lldbinit', '.gdbinit',
  '.hgrc', '.wezterm.lua', '.config/wezterm', '.config/kitty', '.config/alacritty', '.config/ghostty',
  'Library/Application Support/com.mitchellh.ghostty', '.config/starship.toml', '.gradle/init.d',
  '.gradle/gradle.properties', '.m2/settings.xml', 'Library/Python', '.local/lib', '.local/share/mise',
  '.local/share/pnpm', '.bun/bin', 'go/bin', '.deno/bin', '.volta', '.config/yarn', '.config/pip',
  '.pip', '.pythonrc', '.pythonstartup', '.irbrc', '.pryrc', '.config/fontconfig', '.ipython',
  '.jupyter', '.config/hammerspoon', '.config/raycast', '.config/zed', 'Library/Application Support/Zed',
  'Library/Preferences',
];

/** In any folder (a repository's): what its tools run on their own. */
const RUN_NAMES = new Set([
  '.envrc', 'package.json', 'makefile', 'gnumakefile', 'justfile', '.tool-versions', 'mise.toml', '.mise.toml',
  'mise.local.toml', '.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', 'lefthook.yml', '.pre-commit-config.yaml',
  'taskfile.yml', 'procfile', 'turbo.json', 'build.rs', '.pth',
]);
const RUN_SUFFIXES = ['.pth', '.command', '.app', '.workflow', '.terminal'];
const RUN_DIRS = ['.git', '.husky', '.vscode', '.idea', '.claude', '.codex', '.cursor', '.githooks'];

/** How long resolved spellings of the fixed roots are reused. */
const CANON_TTL_MS = 5_000;
const MAX_LINKS = 40;

/**
 * This user's temp folders, every spelling. macOS's `/var` is a symlink to
 * `/private/var`: a path dragged from Finder may use either.
 */
export function tempRoots(os: PolicyOs, tmp: string): string[] {
  const dir = lexical(tmp) ?? tmp;
  if (os !== 'macos') return [dir];
  if (dir.startsWith('/private/var/')) return [dir, dir.slice('/private'.length)];
  if (dir.startsWith('/var/')) return [dir, `/private${dir}`];
  return [dir];
}

/** `..` and `.` folded, no symlink touched. Null for a relative path. */
export function lexical(path: string): string | null {
  if (!path.startsWith('/')) return null;
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

function errorWithCode(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * `path` with every symlink resolved. A path that does not exist yet
 * resolves through its nearest existing ancestor; a dangling symlink on the
 * way is followed to where it points, else writing through it would land
 * outside.
 */
export function resolveReal(path: string): string {
  let current = path;
  for (let hop = 0; hop < MAX_LINKS; hop++) {
    try {
      return realpathSync(current);
    } catch {}
    let cursor = current;
    const rest: string[] = [];
    let next: string | null = null;
    for (;;) {
      let isLink = false;
      let exists = false;
      try {
        const stats = lstatSync(cursor);
        exists = true;
        isLink = stats.isSymbolicLink();
      } catch {}
      if (isLink) {
        const target = readlinkSync(cursor);
        const joined = posix.isAbsolute(target) ? target : posix.join(posix.dirname(cursor), target);
        next = posix.join(lexical(joined) ?? '/', ...rest.reverse());
        break;
      }
      if (exists) return posix.join(realpathSync(cursor), ...rest.reverse());
      if (cursor === '/') return current;
      rest.push(posix.basename(cursor));
      cursor = posix.dirname(cursor);
    }
    current = next;
  }
  throw errorWithCode('ELOOP', 'too many levels of symbolic links');
}

function canon(path: string): string {
  try {
    return resolveReal(path);
  } catch {
    return path;
  }
}

interface Root {
  /** Every spelling: as given and resolved. */
  forms: string[];
  /** Resolved, for the "inside" check. */
  real: string;
  write: boolean;
}

export class ComputerPolicy {
  readonly os: PolicyOs;
  readonly readOnly: boolean;
  private readonly options: PolicyOptions;
  private readonly fold: (path: string) => string;
  private cache: { at: number; roots: Root[]; neverRead: string[]; neverWrite: string[] } | null = null;

  constructor(options: PolicyOptions) {
    this.options = options;
    this.os = options.os;
    this.readOnly = options.readOnly === true;
    this.fold = options.os === 'macos' ? (path) => path.toLowerCase() : (path) => path;
  }

  /**
   * `path` checked for `access`. `follow: false` resolves the folder and
   * keeps the last component as it is (`lstat`, `readlink`, `mkdir`): the
   * entry itself, not what a symlink points to.
   */
  check(path: string, { access, follow }: { access: PolicyAccess; follow: boolean }): PolicyResult {
    const refuse = (why: string): PolicyResult => ({ ok: false, access, why });
    if (path.includes('\0')) return refuse('a path with a NUL byte');
    const lex = lexical(path);
    if (!lex) return refuse('a relative path');
    let real: string;
    try {
      real = follow || lex === '/' ? resolveReal(lex) : posix.join(resolveReal(posix.dirname(lex)), posix.basename(lex));
    } catch (error) {
      return refuse(error instanceof Error ? error.message : String(error));
    }
    const { roots } = this.state();
    const inside = roots.filter((root) => this.under(real, root.real));
    if (inside.length === 0) {
      if (access === 'read' && this.isAbove(real)) return { ok: true, real, above: true };
      return refuse('outside the folders a session may reach');
    }
    if (access === 'write' && (this.readOnly || !inside.some((root) => root.write))) return refuse('read only');
    const protectedWhy = this.protectedWhy(real, access === 'write');
    if (protectedWhy) return refuse(protectedWhy);
    return { ok: true, real, above: false };
  }

  /**
   * An unlink, rmdir or either end of a rename: a write to the entry, and
   * refused when the entry holds anything protected. Renaming `~/.config`
   * away would expose `~/.config/kortix` under another name.
   */
  move(path: string): PolicyResult {
    const result = this.check(path, { access: 'write', follow: false });
    if (!result.ok) return result;
    const { neverRead, neverWrite } = this.state();
    if ([...neverRead, ...neverWrite].some((guarded) => this.under(guarded, result.real))) {
      return { ok: false, access: 'write', why: 'it holds logins, keys or files that run code' };
    }
    return result;
  }

  /**
   * For a folder above a root: the names (folded on macOS) of its entries
   * on the way down to a root. Null when the folder is not above a root.
   */
  wayDown(realDir: string): Set<string> | null {
    const dir = this.fold(realDir);
    const names = new Set<string>();
    for (const root of this.state().roots) {
      for (const form of root.forms) {
        const folded = this.fold(form);
        if (folded === dir || !this.under(folded, dir)) continue;
        const rest = folded.slice(dir === '/' ? 1 : dir.length + 1);
        names.add(rest.split('/')[0]!);
      }
    }
    return names.size > 0 ? names : null;
  }

  /** An entry never read: a directory listing shows its name only. */
  hidden(realPath: string): boolean {
    return this.protectedWhy(realPath, false) !== null;
  }

  private isAbove(real: string): boolean {
    return this.wayDown(real) !== null;
  }

  /** `path` is `root` or inside it, by whole components (folded on macOS). */
  private under(path: string, root: string): boolean {
    const p = this.fold(path);
    const r = this.fold(root);
    return p === r || p.startsWith(r === '/' ? '/' : `${r}/`);
  }

  private protectedWhy(real: string, forWrite: boolean): string | null {
    const { neverRead, neverWrite } = this.state();
    if (neverRead.some((root) => this.under(real, root)) || this.secretName(real)) {
      return 'a login, key or secret: it stays on this computer';
    }
    if (!forWrite) return null;
    const parts = real.split('/').filter(Boolean).map(this.fold);
    const runDirs = RUN_DIRS.map(this.fold);
    const inRunTree =
      parts.some((part) => runDirs.includes(part)) ||
      parts.some((part, index) => part === 'node_modules' && parts[index + 1] === '.bin');
    const name = (parts.at(-1) ?? '').toLowerCase();
    const runName = RUN_NAMES.has(name) || RUN_SUFFIXES.some((suffix) => name.endsWith(suffix));
    if (inRunTree || runName || neverWrite.some((root) => this.under(real, root))) {
      return 'a file that runs code on this computer';
    }
    return null;
  }

  /** dotenvx key files, production env files, browser cookie and login databases. */
  private secretName(real: string): boolean {
    const name = posix.basename(real).toLowerCase();
    if (['.env.keys', '.env.prod', '.env.production', '.env.prd'].some((prefix) => name.startsWith(prefix))) return true;
    const home = this.options.home;
    const browser = ['Library/Application Support', '.mozilla', '.config/google-chrome', '.config/chromium', '.config/BraveSoftware']
      .some((dir) => this.under(real, posix.join(home, dir)) || this.under(real, posix.join(canon(home), dir)));
    return (
      browser &&
      (name.startsWith('cookies') ||
        name.startsWith('login data') ||
        ['local state', 'key4.db', 'logins.json', 'cookies.sqlite', 'web data'].includes(name))
    );
  }

  /** Roots and protected folders, every spelling, re-resolved every few seconds. */
  private state(): { roots: Root[]; neverRead: string[]; neverWrite: string[] } {
    const now = Date.now();
    if (this.cache && now - this.cache.at < CANON_TTL_MS) return this.cache;
    const { home, env = {} } = this.options;
    const homes = [...new Set([home, canon(home)])];
    const spell = (paths: string[]) => [...new Set(paths.flatMap((path) => [path, canon(path)]))];

    const loginRoots = homes.flatMap((h) => LOGIN_ROOTS.map((rel) => posix.join(h, rel)));
    if (env.XDG_CONFIG_HOME) loginRoots.push(posix.join(env.XDG_CONFIG_HOME, 'kortix'));
    loginRoots.push(this.options.agentHome, ...(this.options.blockedPaths ?? []));
    const neverRead = spell([...loginRoots, ...homes.flatMap((h) => SECRET_STORES.map((rel) => posix.join(h, rel)))]);

    const runs = homes.flatMap((h) => RUNS.map((rel) => posix.join(h, rel)));
    if (env.ZDOTDIR) runs.push(env.ZDOTDIR);
    const neverWrite = spell([...runs, ...(this.options.neverWrite ?? [])]);

    this.cache = { at: now, roots: this.roots(), neverRead, neverWrite };
    return this.cache;
  }

  /** The roots that exist here, narrowed by every narrowing list. */
  private roots(): Root[] {
    let candidates: Array<{ path: string; write: boolean }> = [
      { path: this.options.home, write: true },
      ...this.options.tmpDirs.map((path) => ({ path, write: false })),
    ];
    for (const list of this.options.narrow ?? []) {
      const allowed = list.map((path) => lexical(path)).filter((path): path is string => path !== null);
      const next: Array<{ path: string; write: boolean }> = [];
      for (const candidate of candidates) {
        for (const path of allowed) {
          const [c, p] = [canon(candidate.path), canon(path)];
          if (this.under(c, p)) next.push(candidate);
          else if (this.under(p, c)) next.push({ path, write: candidate.write });
        }
      }
      candidates = next;
    }
    const roots: Root[] = [];
    for (const candidate of candidates) {
      let real: string;
      try {
        real = realpathSync(candidate.path);
      } catch {
        continue; // A root that does not exist here reaches nothing.
      }
      const form = lexical(candidate.path) ?? candidate.path;
      const existing = roots.find((root) => this.fold(root.real) === this.fold(real));
      if (existing) {
        existing.write ||= candidate.write;
        if (!existing.forms.includes(form)) existing.forms.push(form);
        continue;
      }
      roots.push({ forms: [...new Set([form, real])], real, write: candidate.write });
    }
    return roots;
  }
}
