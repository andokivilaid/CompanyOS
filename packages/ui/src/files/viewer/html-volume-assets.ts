'use client';

import { toSandboxAbsolutePath } from '@kortix/sdk';
import { useEffect, useState } from 'react';
import { ownerVolumeForRead, readVolumeBlob, type SessionWorkspaceVolume } from '../../internal/files/session-workspace-volume';

/**
 * A page read from a session's Workspace Volume, framed while its computer does
 * not run. No server stands behind the frame (a blob document with an opaque
 * origin), so the page's relative references cannot resolve by themselves.
 * Its stylesheets and icons (`<link>`), scripts, images and the `url()`
 * references of its CSS are read from the same volume, from the session that
 * was given (never the active one at read time), and written into the page as
 * `data:` URLs, which an opaque-origin frame loads. Video and audio stay as
 * written (inlined whole they would hold the file in memory twice), as does a
 * reference that is a URL, an anchor, outside /workspace or unreadable, and
 * every reference of a session without a volume.
 */
export interface HtmlVolumeAssets {
  owner: SessionWorkspaceVolume;
  /** The page's own /workspace path: references resolve against it. */
  path: string;
}

const MOUNT = '/workspace';
const CSS_URL = /url\(\s*(['"]?)([^'")]*)\1\s*\)/g;
const ASSETS = 'link[rel~="stylesheet" i][href], link[rel~="icon" i][href], script[src], img[src]';
/** The volume serves bytes untyped; a browser runs a stylesheet or script only with its own type. */
const CODE_TYPES: Record<string, string> = { css: 'text/css', js: 'text/javascript', mjs: 'text/javascript' };

/** The /workspace file `ref` names from the file at `from`, or null. */
function assetPath(ref: string, from: string): string | null {
  if (!ref || ref.startsWith('#') || ref.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(ref)) return null;
  try {
    const base = `https://volume.invalid${from.split('/').map(encodeURIComponent).join('/')}`;
    const path = decodeURIComponent(new URL(ref, base).pathname);
    return path === MOUNT || path.startsWith(`${MOUNT}/`) ? path : null;
  } catch {
    return null;
  }
}

async function toDataUrl(blob: Blob, path: string): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const untyped = !blob.type || blob.type === 'application/octet-stream';
  const type = (untyped && CODE_TYPES[path.split('.').pop()?.toLowerCase() ?? '']) || blob.type || 'application/octet-stream';
  return `data:${type};base64,${btoa(binary)}`;
}

/** `css` (the file at `from`) with its `url()` references replaced by what `resolve` answers. */
async function rewriteCss(css: string, from: string, resolve: (path: string) => Promise<string | null>): Promise<string> {
  const urls = new Map<string, string | null>();
  for (const match of css.matchAll(CSS_URL)) {
    const path = assetPath(match[2], from);
    if (path && !urls.has(path)) urls.set(path, await resolve(path));
  }
  return css.replace(CSS_URL, (whole, _quote: string, ref: string) => {
    const path = assetPath(ref, from);
    const url = path ? urls.get(path) : null;
    return url ? `url("${url}")` : whole;
  });
}

/** `html` with every relative asset it references read from `page`'s volume and inlined. */
export async function inlineVolumeAssets(html: string, page: HtmlVolumeAssets): Promise<string> {
  if (!(await ownerVolumeForRead(page.owner, page.path))) return html;
  const from = toSandboxAbsolutePath(page.path);
  const read = new Map<string, Promise<string | null>>();
  // A stylesheet's own url() references are inlined too; those files are inlined as they are.
  const resolve = (path: string, stylesheet: boolean): Promise<string | null> => {
    const key = `${stylesheet}:${path}`;
    let url = read.get(key);
    if (!url) {
      url = readVolumeBlob(page.owner, path)
        .then(async (blob) =>
          stylesheet
            ? toDataUrl(new Blob([await rewriteCss(await blob.text(), path, (p) => resolve(p, false))], { type: 'text/css' }), path)
            : toDataUrl(blob, path),
        )
        .catch(() => null);
      read.set(key, url);
    }
    return url;
  };

  const doc = new DOMParser().parseFromString(html, 'text/html');
  let changed = false;
  const elements = [...doc.querySelectorAll(ASSETS)];
  await Promise.all(
    elements.map(async (element) => {
      const attribute = element.hasAttribute('src') ? 'src' : 'href';
      const path = assetPath(element.getAttribute(attribute) ?? '', from);
      const stylesheet = element.localName === 'link' && /(^|\s)stylesheet(\s|$)/i.test(element.getAttribute('rel') ?? '');
      const url = path ? await resolve(path, stylesheet) : null;
      if (!url) return;
      element.setAttribute(attribute, url);
      changed = true;
    }),
  );
  for (const style of doc.querySelectorAll('style')) {
    const css = style.textContent ?? '';
    const rewritten = await rewriteCss(css, from, (p) => resolve(p, false));
    if (rewritten === css) continue;
    style.textContent = rewritten;
    changed = true;
  }
  if (!changed) return html;
  return `${doc.doctype ? '<!DOCTYPE html>\n' : ''}${doc.documentElement.outerHTML}`;
}

/**
 * `html` ready to frame: as given without `assets`, else with its relative
 * assets inlined from that volume (null while they are read).
 */
export function useHtmlWithVolumeAssets(html: string, assets?: HtmlVolumeAssets): string | null {
  const projectId = assets?.owner.projectId;
  const sessionId = assets?.owner.sessionId;
  const path = assets?.path;
  const [done, setDone] = useState<{ html: string; key: string; result: string } | null>(null);
  const key = `${projectId}\n${sessionId}\n${path}`;
  useEffect(() => {
    if (!projectId || !sessionId || !path) return;
    let live = true;
    void inlineVolumeAssets(html, { owner: { projectId, sessionId }, path })
      .catch(() => html)
      .then((result) => {
        if (live) setDone({ html, key, result });
      });
    return () => {
      live = false;
    };
  }, [html, key, projectId, sessionId, path]);
  if (!projectId || !sessionId || !path) return html;
  return done && done.html === html && done.key === key ? done.result : null;
}
