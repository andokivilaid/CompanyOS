/**
 * Files on the computer the TUI runs on, for a prompt.
 *
 * A session runs in a cloud sandbox, so a path the person pastes, drags or
 * types (`/var/folders/…/Screenshot.png`, `~/Downloads/x.pdf`) names a file the
 * agent cannot open. The TUI can: it finds those paths in the draft, reads the
 * files here and uploads them with the prompt (`use-local-attachments.ts`).
 *
 * A path counts only when it names a regular file in the person's own
 * folders (home, temp, external volumes) that is not a key, a login or an env
 * file. `/etc/hosts is broken`, an API route and a relative path stay text.
 */

import { closeSync, fstatSync, openSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, extname } from 'node:path';

import { MAX_PROMPT_ATTACHMENT_BYTES } from '@kortix/sdk';

export interface LocalPathMatch {
  /** The text as it stands in the draft: escapes, quotes and `file://` included. */
  raw: string;
  /** The absolute path on this computer. */
  path: string;
  start: number;
  end: number;
}

/** Unescaped paths with spaces (Finder's Copy as Pathname) span at most this many more words. */
const MAX_EXTRA_WORDS = 8;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>]+$/;
const OPENERS = new Set(['(', '[', '<', '{']);

/** Where a person's own files live: home, temp folders, external volumes. Not `/etc`, not `/usr`. */
function attachableRoots(home: string): string[] {
  return [home, '/var/folders', '/private/var/folders', '/tmp', '/private/tmp', '/Volumes', '/media', '/mnt', tmpdir()];
}

/**
 * Keys, logins and env files never leave this computer, even when the person
 * names one ("why is ~/.ssh/id_rsa refused?"). The same classes the computer
 * link never reads (`@kortix/agent-tunnel`).
 */
const SECRET_SEGMENTS = new Set([
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.agent-tunnel', '.kortix', '.password-store', 'Keychains',
]);
const SECRET_FILES = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.json)?|id_[a-z0-9]+(\.pub)?|.*\.(pem|key|p12|pfx|kdbx))$/i;

export function isAttachablePath(path: string, home: string = homedir()): boolean {
  if (!attachableRoots(home).some((root) => path === root || path.startsWith(`${root.replace(/\/+$/, '')}/`))) return false;
  const segments = path.split('/');
  if (segments.some((segment) => SECRET_SEGMENTS.has(segment))) return false;
  if (path.startsWith(`${home}/.config/`) && /\/(gcloud|gh|kortix|op)\//.test(path.slice(home.length))) return false;
  return !SECRET_FILES.test(basename(path));
}

export function isLocalFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function expandHome(path: string, home: string): string {
  if (path === '~') return home;
  return path.startsWith('~/') ? `${home}${path.slice(1)}` : path;
}

function startsPath(text: string, index: number): boolean {
  const char = text[index];
  return char === '/' || (char === '~' && text[index + 1] === '/');
}

/** A token up to the next unescaped space; `\ ` and `\(` are part of it. */
function readEscapedToken(text: string, from: number): { end: number; value: string; escaped: boolean } {
  let value = '';
  let escaped = false;
  let index = from;
  while (index < text.length && !/\s/.test(text[index]!)) {
    if (text[index] === '\\' && index + 1 < text.length) {
      value += text[index + 1];
      escaped = true;
      index += 2;
      continue;
    }
    value += text[index];
    index += 1;
  }
  return { end: index, value, escaped };
}

/** The file `value` names, or the file it names without its trailing punctuation. */
function fileOf(value: string, isFile: (path: string) => boolean, home: string): { path: string; cut: number } | null {
  const full = expandHome(value, home);
  if (isFile(full)) return { path: full, cut: 0 };
  const trimmed = value.replace(TRAILING_PUNCTUATION, '');
  if (trimmed !== value && trimmed) {
    const path = expandHome(trimmed, home);
    if (isFile(path)) return { path, cut: value.length - trimmed.length };
  }
  return null;
}

export function findLocalPaths(
  text: string,
  isFile: (path: string) => boolean = isLocalFile,
  home: string = homedir(),
): LocalPathMatch[] {
  const fileHere = (path: string) => isAttachablePath(path, home) && isFile(path);
  return scanPaths(text, fileHere, home);
}

function scanPaths(text: string, isFile: (path: string) => boolean, home: string): LocalPathMatch[] {
  const matches: LocalPathMatch[] = [];
  let index = 0;
  while (index < text.length) {
    const before = index === 0 ? ' ' : text[index - 1]!;
    const boundary = /\s/.test(before) || OPENERS.has(before);
    const char = text[index]!;

    // '…' and "…": the path is everything inside the quotes.
    if (boundary && (char === "'" || char === '"') && startsPath(text, index + 1)) {
      const close = text.indexOf(char, index + 1);
      if (close > index) {
        const path = expandHome(text.slice(index + 1, close), home);
        if (isFile(path)) {
          matches.push({ raw: text.slice(index, close + 1), path, start: index, end: close + 1 });
          index = close + 1;
          continue;
        }
      }
    }

    // file:///Users/ada/My%20Docs/x.txt
    if (boundary && text.startsWith('file://', index)) {
      const token = readEscapedToken(text, index);
      const raw = text.slice(index, token.end).replace(TRAILING_PUNCTUATION, '');
      try {
        const path = decodeURIComponent(new URL(raw).pathname);
        if (isFile(path)) {
          matches.push({ raw, path, start: index, end: index + raw.length });
          index += raw.length;
          continue;
        }
      } catch {
        // Not a URL after all.
      }
    }

    if (boundary && startsPath(text, index)) {
      const token = readEscapedToken(text, index);
      let best: { path: string; end: number } | null = null;
      const found = fileOf(token.value, isFile, home);
      if (found) best = { path: found.path, end: token.end - found.cut };
      // No escapes: the path may go on past a space. The longest file wins.
      if (!token.escaped) {
        let end = token.end;
        for (let words = 0; words < MAX_EXTRA_WORDS; words += 1) {
          const next = /^(\s)(\S+)/.exec(text.slice(end));
          if (!next || next[1] === '\n') break;
          end += next[0].length;
          const longer = fileOf(text.slice(index, end), isFile, home);
          if (longer) best = { path: longer.path, end: end - longer.cut };
        }
      }
      if (best) {
        matches.push({ raw: text.slice(index, best.end), path: best.path, start: index, end: best.end });
        index = best.end;
        continue;
      }
      index = token.end;
      continue;
    }
    index += 1;
  }
  return matches;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeForPath(path: string): string {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** The file's bytes now, as a `File` to upload. Throws a sentence a toast can show. */
export function readLocalFile(path: string): File {
  const name = basename(path);
  // One descriptor for the size check and the read: a file swapped between
  // the two can not slip past the size limit.
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) throw new Error(`${name} is empty`);
    if (size > MAX_PROMPT_ATTACHMENT_BYTES) throw new Error(`${name} is over 50 MiB`);
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_PROMPT_ATTACHMENT_BYTES) throw new Error(`${name} is over 50 MiB`);
    return new File([bytes], name, { type: mimeForPath(path) });
  } finally {
    closeSync(fd);
  }
}

/** The clipboard's image as PNG (a screenshot taken to the clipboard), or null. */
const JXA_PNG =
  "ObjC.import('AppKit');function run(){var pb=$.NSPasteboard.generalPasteboard;var d=pb.dataForType('public.png');if(d.isNil()){var t=pb.dataForType('public.tiff');if(t.isNil())return '';var r=$.NSBitmapImageRep.imageRepWithData(t);if(r.isNil())return '';d=r.representationUsingTypeProperties(4,$({}));if(d.isNil())return '';}return ObjC.unwrap(d.base64EncodedStringWithOptions(0));}";

export async function readClipboardImage(platform: NodeJS.Platform = process.platform): Promise<Uint8Array<ArrayBuffer> | null> {
  const run = async (argv: string[]): Promise<Uint8Array<ArrayBuffer> | null> => {
    try {
      const child = Bun.spawn(argv, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
      const [bytes, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited]);
      return code === 0 && bytes.length > 0 ? bytes : null;
    } catch {
      return null;
    }
  };
  if (platform === 'darwin') {
    const out = await run(['osascript', '-l', 'JavaScript', '-e', JXA_PNG]);
    const base64 = out ? new TextDecoder().decode(out).trim() : '';
    return base64 ? new Uint8Array(Buffer.from(base64, 'base64')) : null;
  }
  if (platform === 'linux') {
    return process.env.WAYLAND_DISPLAY
      ? await run(['wl-paste', '--no-newline', '--type', 'image/png'])
      : await run(['xclip', '-selection', 'clipboard', '-t', 'image/png', '-o']);
  }
  return null;
}
