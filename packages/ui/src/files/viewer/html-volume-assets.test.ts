import { afterAll, beforeEach, expect, test } from 'bun:test';
import { configureKortix, platformConfig } from '@kortix/sdk';
import { Window } from 'happy-dom';
import { inlineVolumeAssets } from './html-volume-assets';

/**
 * A stopped computer's page is framed from its Workspace Volume bytes, with no
 * server behind it: every relative asset it references is read from the same
 * session's volume and written into the page as a data: URL. The volume is
 * synthetic HTTP storage behind the real SDK client.
 */
const win = new Window();
const savedParser = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
const previous = platformConfig();

const FILES: Record<string, { body: string; type: string }> = {
  // The volume API serves every file as application/octet-stream: the page's context types it.
  '/workspace/site/style.css': { body: 'h1 { color: green; background: url("img/bg.png"); } @import url(../shared/theme.css);', type: 'application/octet-stream' },
  '/workspace/site/img/bg.png': { body: 'PNG-BG', type: 'image/png' },
  '/workspace/shared/theme.css': { body: 'body { margin: 0; background: url(bg2.png); }', type: 'application/octet-stream' },
  '/workspace/site/app.js': { body: 'document.querySelector("p").textContent = "Asset loaded";', type: 'application/octet-stream' },
  '/workspace/site/img/my logo.png': { body: 'PNG-LOGO', type: 'image/png' },
  '/workspace/site/icon.png': { body: 'PNG-ICON', type: 'image/png' },
};
const reads: string[] = [];
let hasVolume = true;
configureKortix({
  backendUrl: 'https://api.example.test/v1',
  getToken: async () => 'synthetic',
  fetch: async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/workspace-volume')) {
      return hasVolume
        ? Response.json({ name: 'kws-a', region: null, mount: '/workspace', box: 'stopped', writable: true })
        : Response.json({ error: 'no volume', code: 'no_workspace_volume' }, { status: 404 });
    }
    const path = url.searchParams.get('path') ?? '';
    reads.push(`${url.pathname.split('/sessions/')[1]?.split('/')[0]} ${path}`);
    const file = FILES[path];
    return file
      ? new Response(file.body, { headers: { 'content-type': file.type } })
      : Response.json({ error: 'not found', code: 'path_not_found' }, { status: 404 });
  },
});
beforeEach(() => {
  reads.length = 0;
  hasVolume = true;
});
afterAll(async () => {
  configureKortix(previous);
  if (savedParser) Object.defineProperty(globalThis, 'DOMParser', savedParser);
  else Reflect.deleteProperty(globalThis, 'DOMParser');
  await win.happyDOM.abort();
});

const decode = (url: string | null | undefined) => {
  const match = url?.match(/^data:([^,]*);base64,(.*)$/);
  return match ? { type: match[1].split(';')[0], body: Buffer.from(match[2], 'base64').toString() } : null;
};
const PAGE = { owner: { projectId: 'p1', sessionId: 'ses_a' }, path: '/workspace/site/index.html' };

test('a volume page carries its stylesheet, script, images and the stylesheet’s own url() assets, read from that session’s volume', async () => {
  const html = `<!DOCTYPE html><html><head>
<link rel="stylesheet" href="./style.css"><link rel="icon" href="icon.png">
<style>main { background: url('img/bg.png'); }</style>
</head><body><h1>Report</h1><p>Loading asset</p><img src="img/my logo.png"><script src="app.js"></script></body></html>`;
  const out = await inlineVolumeAssets(html, PAGE);
  const doc = new win.DOMParser().parseFromString(out, 'text/html');

  const css = decode(doc.querySelector('link[rel=stylesheet]')?.getAttribute('href'));
  expect(css?.type).toBe('text/css');
  expect(decode(css?.body.match(/url\("([^"]+)"\)/)?.[1])).toEqual({ type: 'image/png', body: 'PNG-BG' });
  // An @import'd stylesheet is inlined as written: its own url() is not followed.
  expect(decode(css?.body.match(/@import url\("([^"]+)"\)/)?.[1])).toEqual({ type: 'text/css', body: FILES['/workspace/shared/theme.css'].body });
  expect(decode(doc.querySelector('script')?.getAttribute('src'))).toEqual({ type: 'text/javascript', body: FILES['/workspace/site/app.js'].body });
  expect(decode(doc.querySelector('img')?.getAttribute('src'))?.body).toBe('PNG-LOGO');
  expect(decode(doc.querySelector('link[rel=icon]')?.getAttribute('href'))?.body).toBe('PNG-ICON');
  expect(decode(doc.querySelector('style')?.textContent?.match(/url\("([^"]+)"\)/)?.[1])?.body).toBe('PNG-BG');
  expect(out.startsWith('<!DOCTYPE html>')).toBe(true);
  // Every read is the page's own session, each file once.
  expect(reads.every((line) => line.startsWith('ses_a /workspace/'))).toBe(true);
  expect(reads.filter((line) => line.endsWith('/img/bg.png'))).toHaveLength(1);
});

test('URLs, anchors, other links, video, audio, paths outside /workspace and missing files stay as written; a page with nothing else is returned unchanged', async () => {
  const html = `<html><head><link rel="canonical" href="other.html"></head><body>
<video src="clip.mp4"></video><audio src="voice.mp3"></audio>
<img src="https://cdn.example.test/a.png"><img src="data:image/png;base64,AAAA"><img src="//cdn.example.test/b.png">
<a href="#top">top</a><img src="../../../etc/passwd"><img src="missing.png"></body></html>`;
  const out = await inlineVolumeAssets(html, PAGE);
  expect(out).toBe(html);
  // Only the in-workspace reference was asked for; the one outside it never left the browser.
  expect(reads).toEqual(['ses_a /workspace/site/missing.png']);
});

test('a page given by its path under /workspace resolves the same way', async () => {
  const out = await inlineVolumeAssets('<img src="img/my logo.png">', { ...PAGE, path: 'site/index.html' });
  expect(out).toContain('data:image/png');
  expect(reads).toEqual(['ses_a /workspace/site/img/my logo.png']);
});

test('a session without a Workspace Volume keeps the page as written and reads no asset', async () => {
  hasVolume = false;
  const html = '<html><head><link rel="stylesheet" href="style.css"></head><body><script src="app.js"></script></body></html>';
  expect(await inlineVolumeAssets(html, PAGE)).toBe(html);
  expect(reads).toEqual([]);
});
