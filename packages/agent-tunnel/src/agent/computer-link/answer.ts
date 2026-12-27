/**
 * This computer's answers to a session's requests over the computer link:
 * file operations through `ComputerPolicy`, the clipboard, opening a URL and
 * a notification. Every command runs without a shell; text a session sends
 * reaches a command only as an argument, stdin or an environment variable,
 * never inside a script.
 */
import { spawn, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readlink, rename, rmdir, stat, truncate, unlink, utimes } from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import { posix } from 'node:path';

import {
  COMPUTER_ERROR_CODES,
  COMPUTER_LINK_MAX_CLIPBOARD_IMAGE,
  COMPUTER_LINK_MAX_IO,
  type ComputerDirEntry,
  type ComputerErrorCode,
  type ComputerFileType,
  type ComputerRequest,
  type ComputerResponse,
  type ComputerStat,
} from '../../shared/computer-link';
import type { ComputerPolicy, PolicyAccess, PolicyOs, PolicyResult } from './policy';
import { rewriteLocalUrl } from './ports';

// ── Commands ────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** Written to stdin. */
  input?: string;
  timeoutMs?: number;
  /** Larger output fails the run. */
  maxBytes?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface RunResult {
  code: number | null;
  stdout: Uint8Array;
}

/** The commands an answer runs. Tests inject one; nothing touches the real clipboard. */
export interface ComputerSystem {
  /** Runs `command` with `args` (no shell) and waits. Rejects when it cannot start. */
  run(command: string, args: string[], options?: RunOptions): Promise<RunResult>;
  /** Starts `command` and does not wait (a notification). */
  launch(command: string, args: string[], options?: { env?: Record<string, string> }): void;
  /** `command` is on PATH. */
  has(command: string): boolean;
  env: Record<string, string | undefined>;
}

const onPath = new Map<string, boolean>();

export function nodeSystem(): ComputerSystem {
  return {
    env: process.env,
    has(command) {
      let found = onPath.get(command);
      if (found === undefined) {
        const probe = process.platform === 'win32' ? spawnSync('where', [command]) : spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', command]);
        found = probe.status === 0;
        onPath.set(command, found);
      }
      return found;
    },
    run(command, args, options = {}) {
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
          ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        const chunks: Buffer[] = [];
        let size = 0;
        let failed: Error | null = null;
        const timer = setTimeout(() => {
          failed = Object.assign(new Error(`${command} did not answer in time`), { code: 'ETIMEDOUT' });
          child.kill('SIGKILL');
        }, options.timeoutMs ?? 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (options.maxBytes !== undefined && size > options.maxBytes) {
            failed = Object.assign(new Error(`${command} answered more than ${options.maxBytes} bytes`), { code: 'EFBIG' });
            child.kill('SIGKILL');
            return;
          }
          chunks.push(chunk);
        });
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (failed) reject(failed);
          else resolve({ code, stdout: new Uint8Array(Buffer.concat(chunks)) });
        });
        child.stdin.on('error', () => {});
        child.stdin.end(options.input ?? '');
      });
    },
    launch(command, args, options = {}) {
      try {
        const child = spawn(command, args, {
          stdio: 'ignore',
          windowsHide: true,
          detached: process.platform !== 'win32',
          ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
        });
        child.on('error', () => {});
        child.unref();
      } catch {
        // A notification never fails an answer.
      }
    },
  };
}

/**
 * A notification a session asks for, with title and body as data: argv on
 * Linux, environment variables read by a fixed script on Windows. None on
 * macOS: only `osascript` could post it, and macOS shows that as Script Editor.
 */
export function notifyCommand(
  os: Exclude<PolicyOs, 'macos'>,
  title: string,
  body: string,
): { command: string; args: string[]; env?: Record<string, string> } {
  if (os === 'linux') return { command: 'notify-send', args: ['--', title, body] };
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '$x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
    '$t = $x.GetElementsByTagName("text")',
    '$t.Item(0).AppendChild($x.CreateTextNode($env:KORTIX_NOTIFY_TITLE)) | Out-Null',
    '$t.Item(1).AppendChild($x.CreateTextNode($env:KORTIX_NOTIFY_BODY)) | Out-Null',
    '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("Kortix").Show([Windows.UI.Notifications.ToastNotification]::new($x))',
  ].join('; ');
  return {
    command: 'powershell',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    env: { KORTIX_NOTIFY_TITLE: title, KORTIX_NOTIFY_BODY: body },
  };
}

// ── Answers ─────────────────────────────────────────────────────────────────

export interface ComputerAnswer {
  response: ComputerResponse;
  /** `fs.pread` data, a clipboard image. */
  bytes?: Uint8Array;
}

export interface ComputerAnswersOptions {
  policy: ComputerPolicy;
  os: PolicyOs;
  /** The desktop capability is on here: the clipboard, open and notify answer. */
  desktop: boolean;
  system: ComputerSystem;
  sessionTitle?: string;
  /** The owner's log (`logs`): a clipboard read is written there. */
  log?: (line: string) => void;
  /** Grant scope: unlink and rmdir need `delete` when the scope lists operations. */
  allowDelete?: boolean;
  /** This computer's local port for a sandbox port, when it is forwarded. */
  localPort?: (port: number) => number | undefined;
  now?: () => number;
}

const CLIPBOARD_LOG_EVERY_MS = 10 * 60_000;
const CLIPBOARD_TIMEOUT_MS = 10_000;
const TEXT_TARGETS = ['UTF8_STRING', 'STRING', 'TEXT', 'text/plain', 'text/plain;charset=utf-8'];
const KNOWN_CODES = new Set<string>(COMPUTER_ERROR_CODES);

const ok = (result: Record<string, unknown> = {}, bytes?: Uint8Array): ComputerAnswer => ({
  response: { ok: true, result },
  ...(bytes ? { bytes } : {}),
});
const fail = (code: ComputerErrorCode, message: string, refused = false): ComputerAnswer => ({
  response: { ok: false, error: { code, message, ...(refused ? { refused: true } : {}) } },
});
const refusedPath = (access: PolicyAccess) => fail('EACCES', `your computer's settings do not allow ${access} of this path`, true);

class AnswerError extends Error {
  constructor(readonly code: ComputerErrorCode, message: string) {
    super(message);
  }
}

function errorCode(error: unknown): ComputerErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'EOPNOTSUPP') return 'ENOTSUP';
  return typeof code === 'string' && KNOWN_CODES.has(code) ? (code as ComputerErrorCode) : 'EIO';
}

function fileType(stats: Stats | Dirent): ComputerFileType {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'dir';
  if (stats.isFile()) return 'file';
  return 'other';
}

function toStat(stats: Stats): ComputerStat {
  return {
    type: fileType(stats),
    size: stats.size,
    mode: stats.mode & 0o7777,
    mtimeMs: Math.floor(stats.mtimeMs),
    atimeMs: Math.floor(stats.atimeMs),
    ctimeMs: Math.floor(stats.ctimeMs),
    ino: stats.ino,
    nlink: stats.nlink,
  };
}

export class ComputerAnswers {
  private readonly options: ComputerAnswersOptions;
  private readonly now: () => number;
  private clipboardLoggedAt = -Infinity;

  constructor(options: ComputerAnswersOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  async answer(request: ComputerRequest, bytes: Uint8Array, signal?: AbortSignal): Promise<ComputerAnswer> {
    try {
      if (request.op.startsWith('fs.')) return await this.file(request, bytes);
      if (!this.options.desktop) {
        const what = request.op.startsWith('clipboard.') ? 'the clipboard' : request.op === 'open' ? 'opening links' : 'notifications';
        return fail('EACCES', `your computer's settings do not allow ${what}`, true);
      }
      return await this.desktop(request, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(error instanceof AnswerError ? error.code : errorCode(error), message);
    }
  }

  // ── Files ──

  private async file(request: ComputerRequest, bytes: Uint8Array): Promise<ComputerAnswer> {
    const { policy } = this.options;
    const check = (path: string, access: PolicyAccess, follow: boolean): PolicyResult => policy.check(path, { access, follow });
    const fsError = (path: string, error: unknown) => fail(errorCode(error), `${path}: ${errorCode(error)}`);

    switch (request.op) {
      case 'fs.lstat': {
        const allowed = check(request.path, 'read', false);
        if (!allowed.ok) return refusedPath('read');
        try {
          return ok({ ...toStat(await lstat(allowed.real)) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.readdir': {
        const allowed = check(request.path, 'read', true);
        if (!allowed.ok) return refusedPath('read');
        try {
          return ok({ entries: await this.list(allowed.real, allowed.above) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.readlink': {
        const allowed = check(request.path, 'read', false);
        if (!allowed.ok) return refusedPath('read');
        try {
          return ok({ target: await readlink(allowed.real) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.pread': {
        const allowed = check(request.path, 'read', true);
        if (!allowed.ok || allowed.above) return refusedPath('read');
        try {
          const handle = await open(allowed.real, 'r');
          try {
            const stats = await handle.stat();
            if (stats.isDirectory()) return fail('EISDIR', `${request.path} is a directory`);
            const length = Math.max(0, Math.min(request.length, COMPUTER_LINK_MAX_IO, stats.size - request.offset));
            const buffer = Buffer.alloc(length);
            let got = 0;
            while (got < length) {
              const { bytesRead } = await handle.read(buffer, got, length - got, request.offset + got);
              if (bytesRead === 0) break;
              got += bytesRead;
            }
            return ok({ size: stats.size, mtimeMs: Math.floor(stats.mtimeMs) }, new Uint8Array(buffer.subarray(0, got)));
          } finally {
            await handle.close();
          }
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.pwrite': {
        if (bytes.byteLength > COMPUTER_LINK_MAX_IO) return fail('EFBIG', `at most ${COMPUTER_LINK_MAX_IO} bytes per write`);
        const allowed = check(request.path, 'write', true);
        if (!allowed.ok) return refusedPath('write');
        try {
          const handle = await open(allowed.real, 'r+');
          try {
            let written = 0;
            while (written < bytes.byteLength) {
              const out = await handle.write(bytes, written, bytes.byteLength - written, request.offset + written);
              written += out.bytesWritten;
            }
            return ok({ written });
          } finally {
            await handle.close();
          }
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.create': {
        // O_EXCL never follows a final symlink; a plain create writes where it points.
        const allowed = check(request.path, 'write', !request.exclusive);
        if (!allowed.ok) return refusedPath('write');
        try {
          const flags = constants.O_CREAT | constants.O_WRONLY | (request.exclusive ? constants.O_EXCL : 0);
          const handle = await open(allowed.real, flags, request.mode & 0o7777);
          await handle.close();
          return ok({ ...toStat(await lstat(allowed.real)) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.truncate': {
        const allowed = check(request.path, 'write', true);
        if (!allowed.ok) return refusedPath('write');
        try {
          await truncate(allowed.real, request.size);
          return ok({ ...toStat(await stat(allowed.real)) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.utimes': {
        const allowed = check(request.path, 'write', true);
        if (!allowed.ok) return refusedPath('write');
        try {
          await utimes(allowed.real, request.atimeMs / 1000, request.mtimeMs / 1000);
          return ok({ ...toStat(await stat(allowed.real)) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.mkdir': {
        const allowed = check(request.path, 'write', false);
        if (!allowed.ok) return refusedPath('write');
        try {
          await mkdir(allowed.real, { mode: request.mode & 0o7777 });
          return ok({ ...toStat(await lstat(allowed.real)) });
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.unlink':
      case 'fs.rmdir': {
        if (this.options.allowDelete === false) return refusedPath('write');
        const allowed = policy.move(request.path);
        if (!allowed.ok) return refusedPath('write');
        try {
          await (request.op === 'fs.unlink' ? unlink(allowed.real) : rmdir(allowed.real));
          return ok();
        } catch (error) {
          return fsError(request.path, error);
        }
      }
      case 'fs.rename': {
        const from = policy.move(request.from);
        const to = policy.move(request.to);
        if (!from.ok || !to.ok) return refusedPath('write');
        try {
          await rename(from.real, to.real);
          return ok();
        } catch (error) {
          return fsError(request.from, error);
        }
      }
      default:
        return fail('EINVAL', `unknown operation ${request.op}`);
    }
  }

  /**
   * A folder's entries. A folder above a root lists only the way down; a
   * protected entry is listed by name with `mode: 0`; an entry that cannot
   * be read is left out.
   */
  private async list(real: string, above: boolean): Promise<ComputerDirEntry[]> {
    const { policy } = this.options;
    const wayDown = above ? policy.wayDown(real) : null;
    const fold = policy.os === 'macos' ? (name: string) => name.toLowerCase() : (name: string) => name;
    const out: ComputerDirEntry[] = [];
    for (const dirent of await readdir(real, { withFileTypes: true })) {
      const name = dirent.name;
      if (above && !wayDown?.has(fold(name))) continue;
      const child = posix.join(real, name);
      if (policy.hidden(child)) {
        out.push({ name, type: fileType(dirent), size: 0, mode: 0, mtimeMs: 0, atimeMs: 0, ctimeMs: 0, ino: 0, nlink: 1 });
        continue;
      }
      try {
        out.push({ name, ...toStat(await lstat(child)) });
      } catch {
        // Gone or unreadable since the listing: left out.
      }
    }
    return out;
  }

  // ── Clipboard, open, notify ──

  private async desktop(request: ComputerRequest, signal?: AbortSignal): Promise<ComputerAnswer> {
    const { system, os } = this.options;
    switch (request.op) {
      case 'clipboard.targets': {
        const kinds = await this.clipboardKinds(signal);
        return ok({ targets: [...(kinds.image ? ['image/png'] : []), ...(kinds.text ? TEXT_TARGETS : [])] });
      }
      case 'clipboard.read': {
        if (request.type === 'text') {
          const text = new TextDecoder().decode(await this.clipboardRun(this.pasteTextCommand(), { signal }));
          this.logClipboardRead();
          return ok({ text });
        }
        const png = await this.clipboardImage(signal);
        if (!png || png.byteLength === 0) return fail('ENOENT', "no image on this computer's clipboard");
        if (png.byteLength > COMPUTER_LINK_MAX_CLIPBOARD_IMAGE) {
          return fail('EFBIG', `the clipboard image is larger than ${COMPUTER_LINK_MAX_CLIPBOARD_IMAGE} bytes`);
        }
        this.logClipboardRead();
        return ok({}, png);
      }
      case 'clipboard.write': {
        await this.clipboardRun(this.copyCommand(), { input: request.text, signal });
        return ok();
      }
      case 'open': {
        if (!/^(https?:\/\/|mailto:)/i.test(request.url)) return fail('EINVAL', 'only http, https and mailto links open');
        try {
          const protocol = new URL(request.url).protocol;
          if (!['http:', 'https:', 'mailto:'].includes(protocol)) return fail('EINVAL', 'only http, https and mailto links open');
        } catch {
          return fail('EINVAL', 'not a valid link');
        }
        const url = this.options.localPort ? rewriteLocalUrl(request.url, this.options.localPort) : request.url;
        const [command, ...args] =
          os === 'macos' ? ['open', url] : os === 'linux' ? ['xdg-open', url] : ['rundll32.exe', 'url.dll,FileProtocolHandler', url];
        const result = await system.run(command!, args, { timeoutMs: 10_000, ...(signal ? { signal } : {}) });
        if (result.code !== 0) return fail('EIO', `${command} exited ${result.code}`);
        return ok();
      }
      case 'notify': {
        if (os === 'macos') return fail('ENOTSUP', 'a Mac shows no notifications from sessions');
        const { command, args, env } = notifyCommand(os, request.title, request.body);
        system.launch(command, args, env ? { env } : {});
        return ok();
      }
      default:
        return fail('EINVAL', `unknown operation ${request.op}`);
    }
  }

  private logClipboardRead(): void {
    const now = this.now();
    if (now - this.clipboardLoggedAt < CLIPBOARD_LOG_EVERY_MS) return;
    this.clipboardLoggedAt = now;
    this.options.log?.(`${this.options.sessionTitle ? `"${this.options.sessionTitle}"` : 'a session'} read your clipboard`);
  }

  /** Wayland when `WAYLAND_DISPLAY` is set, else X11. */
  private wayland(): boolean {
    return Boolean(this.options.system.env.WAYLAND_DISPLAY);
  }

  private pasteTextCommand(): string[] {
    const { os } = this.options;
    if (os === 'macos') return ['pbpaste'];
    if (os === 'windows') return ['powershell', '-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'];
    return this.wayland() ? ['wl-paste', '--no-newline'] : ['xclip', '-selection', 'clipboard', '-o'];
  }

  private copyCommand(): string[] {
    const { os } = this.options;
    if (os === 'macos') return ['pbcopy'];
    if (os === 'windows') return ['clip.exe'];
    return this.wayland() ? ['wl-copy'] : ['xclip', '-selection', 'clipboard'];
  }

  private async clipboardRun(argv: string[], options: { input?: string; signal?: AbortSignal; maxBytes?: number } = {}): Promise<Uint8Array> {
    const [command, ...args] = argv;
    const { system, os } = this.options;
    if (os === 'linux' && !system.has(command!)) {
      throw new AnswerError('ENOTSUP', `no clipboard tool on this computer (install ${this.wayland() ? 'wl-clipboard' : 'xclip'})`);
    }
    const result = await system.run(command!, args, {
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      maxBytes: options.maxBytes ?? 64 * 1024 * 1024,
      ...(options.input !== undefined ? { input: options.input } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (result.code !== 0) throw new AnswerError('EIO', `clipboard: ${command} exited ${result.code}`);
    return result.stdout;
  }

  /** What kinds of data the clipboard holds now. */
  private async clipboardKinds(signal?: AbortSignal): Promise<{ image: boolean; text: boolean }> {
    const { os } = this.options;
    if (os === 'windows') {
      const text = await this.clipboardRun(this.pasteTextCommand(), { signal }).catch(() => new Uint8Array());
      return { image: false, text: text.byteLength > 0 };
    }
    const argv =
      os === 'macos'
        ? ['osascript', '-l', 'JavaScript', '-e', JXA_TYPES]
        : this.wayland()
          ? ['wl-paste', '--list-types']
          : ['xclip', '-selection', 'clipboard', '-t', 'TARGETS', '-o'];
    const out = new TextDecoder().decode(await this.clipboardRun(argv, { signal, maxBytes: 1024 * 1024 })).trim();
    let types: string[] = [];
    if (os === 'macos') {
      try {
        const parsed = JSON.parse(out || '[]');
        types = Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {}
    } else {
      types = out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
    return clipboardKinds(types);
  }

  private async clipboardImage(signal?: AbortSignal): Promise<Uint8Array | null> {
    const { os } = this.options;
    if (os === 'windows') return null;
    const max = Math.ceil(((COMPUTER_LINK_MAX_CLIPBOARD_IMAGE + 1) * 4) / 3) + 1024;
    if (os === 'macos') {
      const out = await this.clipboardRun(['osascript', '-l', 'JavaScript', '-e', JXA_PNG], { signal, maxBytes: max + 16 });
      const text = new TextDecoder().decode(out).trim();
      return text ? new Uint8Array(Buffer.from(text, 'base64')) : null;
    }
    const argv = this.wayland() ? ['wl-paste', '--type', 'image/png'] : ['xclip', '-selection', 'clipboard', '-t', 'image/png', '-o'];
    try {
      return await this.clipboardRun(argv, { signal, maxBytes: COMPUTER_LINK_MAX_CLIPBOARD_IMAGE + 1 });
    } catch (error) {
      // No PNG on the clipboard: both tools exit non-zero.
      if (error instanceof AnswerError && error.code === 'EIO') return null;
      throw error;
    }
  }
}

/** Uniform type identifiers (macOS) or MIME types / X11 targets → what kinds are there. */
export function clipboardKinds(types: string[]): { image: boolean; text: boolean } {
  const kinds = { image: false, text: false };
  for (const raw of types) {
    const type = raw.toLowerCase();
    if (type === 'public.png' || type === 'public.tiff' || type === 'public.jpeg' || type.startsWith('image/')) kinds.image = true;
    if (type.includes('plain-text') || type.includes('utf8') || type === 'nsstringpboardtype' || type.startsWith('text/') || type === 'string') {
      kinds.text = true;
    }
  }
  return kinds;
}

/** The general pasteboard's types, as JSON. */
const JXA_TYPES =
  "ObjC.import('AppKit');function run(){var t=$.NSPasteboard.generalPasteboard.types;var o=[];if(!t.isNil())for(var i=0;i<t.count;i++)o.push(ObjC.unwrap(t.objectAtIndex(i)));return JSON.stringify(o);}";
/** The PNG on the general pasteboard as base64; a TIFF-only clipboard is converted. */
const JXA_PNG =
  "ObjC.import('AppKit');function run(){var pb=$.NSPasteboard.generalPasteboard;var d=pb.dataForType('public.png');if(d.isNil()){var t=pb.dataForType('public.tiff');if(t.isNil())return '';var r=$.NSBitmapImageRep.imageRepWithData(t);if(r.isNil())return '';d=r.representationUsingTypeProperties(4,$({}));if(d.isNil())return '';}return ObjC.unwrap(d.base64EncodedStringWithOptions(0));}";
