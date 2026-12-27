import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { COMPUTER_LINK_MAX_CLIPBOARD_IMAGE, type ComputerRequest } from '../../shared/computer-link';
import { ComputerAnswers, notifyCommand, type ComputerSystem, type RunOptions } from './answer';
import { ComputerPolicy, type PolicyOs } from './policy';

interface Call {
  command: string;
  args: string[];
  input?: string;
  env?: Record<string, string>;
  launched?: boolean;
}

/** Records every command; answers from a table keyed by the command name. */
function fakeSystem(
  outputs: Record<string, { code?: number; stdout?: string | Uint8Array } | Error> = {},
  options: { env?: Record<string, string>; missing?: string[] } = {},
): ComputerSystem & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    env: options.env ?? {},
    has: (command) => !(options.missing ?? []).includes(command),
    async run(command: string, args: string[], run: RunOptions = {}) {
      calls.push({ command, args, ...(run.input !== undefined ? { input: run.input } : {}), ...(run.env ? { env: run.env } : {}) });
      const key = [command, ...args].join(' ');
      const out = outputs[key] ?? outputs[command] ?? {};
      if (out instanceof Error) throw out;
      const stdout = typeof out.stdout === 'string' ? new TextEncoder().encode(out.stdout) : (out.stdout ?? new Uint8Array());
      return { code: out.code ?? 0, stdout };
    },
    launch(command: string, args: string[], launch = {}) {
      calls.push({ command, args, launched: true, ...((launch as { env?: Record<string, string> }).env ? { env: (launch as { env: Record<string, string> }).env } : {}) });
    },
  };
}

let home = '';
beforeAll(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'computer-answer-')));
  mkdirSync(join(home, '.agent-tunnel'));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function answers(system: ComputerSystem, os: PolicyOs = 'macos', extra: { desktop?: boolean; sessionTitle?: string; now?: () => number; log?: (line: string) => void } = {}) {
  return new ComputerAnswers({
    policy: new ComputerPolicy({ os: 'linux', home, tmpDirs: [], agentHome: join(home, '.agent-tunnel') }),
    os,
    desktop: extra.desktop ?? true,
    system,
    sessionTitle: extra.sessionTitle,
    log: extra.log,
    now: extra.now,
  });
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const TEXT_TARGETS = ['UTF8_STRING', 'STRING', 'TEXT', 'text/plain', 'text/plain;charset=utf-8'];

describe('clipboard on macOS', () => {
  test('targets: an image and text on the clipboard', async () => {
    const system = fakeSystem({ osascript: { stdout: JSON.stringify(['public.png', 'public.utf8-plain-text']) } });
    const out = await answers(system).answer({ op: 'clipboard.targets' }, new Uint8Array());
    expect(out.response).toEqual({ ok: true, result: { targets: ['image/png', ...TEXT_TARGETS] } });
    expect(system.calls[0]!.command).toBe('osascript');
    expect(system.calls[0]!.args.slice(0, 2)).toEqual(['-l', 'JavaScript']);
  });

  test('targets: a TIFF-only image counts as an image; nothing on the clipboard lists nothing', async () => {
    const tiff = fakeSystem({ osascript: { stdout: JSON.stringify(['public.tiff']) } });
    expect((await answers(tiff).answer({ op: 'clipboard.targets' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { targets: ['image/png'] },
    });
    const empty = fakeSystem({ osascript: { stdout: '[]' } });
    expect((await answers(empty).answer({ op: 'clipboard.targets' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { targets: [] },
    });
  });

  test('image/png reads NSPasteboard through JXA (PNG, else TIFF converted) and returns the bytes', async () => {
    const system = fakeSystem({ osascript: { stdout: `${b64(PNG)}\n` } });
    const out = await answers(system, 'macos', { sessionTitle: 'Fix the login bug' }).answer(
      { op: 'clipboard.read', type: 'image/png' },
      new Uint8Array(),
    );
    expect(out.response).toEqual({ ok: true, result: {} });
    expect([...out.bytes!]).toEqual([...PNG]);
    const script = system.calls[0]!.args[3]!;
    expect(script).toContain("dataForType('public.png')");
    expect(script).toContain("dataForType('public.tiff')");
    expect(script).toContain('NSBitmapImageRep');
  });

  test('no image on the clipboard is ENOENT', async () => {
    const system = fakeSystem({ osascript: { stdout: '' } });
    const out = await answers(system).answer({ op: 'clipboard.read', type: 'image/png' }, new Uint8Array());
    expect(out.response).toMatchObject({ ok: false, error: { code: 'ENOENT' } });
  });

  test('an image above the limit is EFBIG', async () => {
    const big = new Uint8Array(COMPUTER_LINK_MAX_CLIPBOARD_IMAGE + 1);
    const system = fakeSystem({ osascript: { stdout: b64(big) } });
    const out = await answers(system).answer({ op: 'clipboard.read', type: 'image/png' }, new Uint8Array());
    expect(out.response).toMatchObject({ ok: false, error: { code: 'EFBIG' } });
  });

  test('text reads pbpaste', async () => {
    const system = fakeSystem({ pbpaste: { stdout: 'héllo\nworld' } });
    const out = await answers(system).answer({ op: 'clipboard.read', type: 'text' }, new Uint8Array());
    expect(out.response).toEqual({ ok: true, result: { text: 'héllo\nworld' } });
    expect(system.calls[0]).toMatchObject({ command: 'pbpaste', args: [] });
  });

  test('write sends the text on stdin to pbcopy', async () => {
    const system = fakeSystem();
    const out = await answers(system).answer({ op: 'clipboard.write', text: 'a "quoted" $(text)' }, new Uint8Array());
    expect(out.response).toEqual({ ok: true, result: {} });
    expect(system.calls[0]).toEqual({ command: 'pbcopy', args: [], input: 'a "quoted" $(text)' });
  });

  test('a read is logged once per 10 minutes per session, naming the session, and starts nothing', async () => {
    let clock = 1_000_000;
    const lines: string[] = [];
    const system = fakeSystem({ pbpaste: { stdout: 'x' } });
    const a = answers(system, 'macos', { sessionTitle: 'Fix the login bug', now: () => clock, log: (line) => lines.push(line) });
    const read: ComputerRequest = { op: 'clipboard.read', type: 'text' };
    await a.answer(read, new Uint8Array());
    clock += 9 * 60_000;
    await a.answer(read, new Uint8Array());
    expect(lines).toEqual(['"Fix the login bug" read your clipboard']);
    clock += 2 * 60_000;
    await a.answer(read, new Uint8Array());
    expect(lines).toHaveLength(2);
    expect(system.calls.filter((c) => c.launched)).toEqual([]);
  });
});

describe('clipboard on Linux and Windows', () => {
  test('Wayland uses wl-paste / wl-copy', async () => {
    const system = fakeSystem(
      { 'wl-paste --list-types': { stdout: 'image/png\ntext/plain;charset=utf-8\n' }, 'wl-paste --type image/png': { stdout: PNG } },
      { env: { WAYLAND_DISPLAY: 'wayland-0' } },
    );
    const a = answers(system, 'linux');
    expect((await a.answer({ op: 'clipboard.targets' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { targets: ['image/png', ...TEXT_TARGETS] },
    });
    expect([...(await a.answer({ op: 'clipboard.read', type: 'image/png' }, new Uint8Array())).bytes!]).toEqual([...PNG]);
    await a.answer({ op: 'clipboard.read', type: 'text' }, new Uint8Array());
    await a.answer({ op: 'clipboard.write', text: 'hi' }, new Uint8Array());
    const ran = system.calls.filter((c) => !c.launched).map((c) => [c.command, ...c.args].join(' '));
    expect(ran).toEqual(['wl-paste --list-types', 'wl-paste --type image/png', 'wl-paste --no-newline', 'wl-copy']);
  });

  test('X11 uses xclip', async () => {
    const system = fakeSystem({ xclip: { stdout: 'TARGETS\nUTF8_STRING\n' } });
    const a = answers(system, 'linux');
    expect((await a.answer({ op: 'clipboard.targets' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { targets: TEXT_TARGETS },
    });
    await a.answer({ op: 'clipboard.write', text: 'hi' }, new Uint8Array());
    expect(system.calls.filter((c) => !c.launched).map((c) => [c.command, ...c.args].join(' '))).toEqual([
      'xclip -selection clipboard -t TARGETS -o',
      'xclip -selection clipboard',
    ]);
  });

  test('no clipboard tool installed is ENOTSUP', async () => {
    const system = fakeSystem({}, { missing: ['xclip', 'wl-paste', 'wl-copy'] });
    const out = await answers(system, 'linux').answer({ op: 'clipboard.read', type: 'text' }, new Uint8Array());
    expect(out.response).toMatchObject({ ok: false, error: { code: 'ENOTSUP' } });
  });

  test('Windows reads text with PowerShell, writes with clip.exe, has no image', async () => {
    const system = fakeSystem({ powershell: { stdout: 'from windows' } });
    const a = answers(system, 'windows');
    expect((await a.answer({ op: 'clipboard.targets' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { targets: TEXT_TARGETS },
    });
    expect((await a.answer({ op: 'clipboard.read', type: 'text' }, new Uint8Array())).response).toEqual({
      ok: true,
      result: { text: 'from windows' },
    });
    expect((await a.answer({ op: 'clipboard.read', type: 'image/png' }, new Uint8Array())).response).toMatchObject({
      ok: false,
      error: { code: 'ENOENT' },
    });
    await a.answer({ op: 'clipboard.write', text: 'to windows' }, new Uint8Array());
    expect(system.calls.find((c) => c.command === 'clip.exe')).toEqual({ command: 'clip.exe', args: [], input: 'to windows' });
    expect(system.calls[0]!.args).toContain('Get-Clipboard -Raw');
  });
});

describe('open and notify', () => {
  test('open passes the URL as one argument to open / xdg-open / rundll32', async () => {
    const url = 'https://example.com/a?b=1&c=$(whoami)';
    for (const [os, command, args] of [
      ['macos', 'open', [url]],
      ['linux', 'xdg-open', [url]],
      ['windows', 'rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    ] as const) {
      const system = fakeSystem();
      const out = await answers(system, os).answer({ op: 'open', url }, new Uint8Array());
      expect(out.response).toEqual({ ok: true, result: {} });
      expect(system.calls).toEqual([{ command, args: [...args] }]);
    }
  });

  test('open refuses anything but http, https and mailto', async () => {
    const system = fakeSystem();
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ssh://host', '-a Calculator']) {
      const out = await answers(system).answer({ op: 'open', url } as ComputerRequest, new Uint8Array());
      expect(out.response).toMatchObject({ ok: false, error: { code: 'EINVAL' } });
    }
    expect(system.calls).toEqual([]);
  });

  test('a failing open is EIO', async () => {
    const system = fakeSystem({ open: { code: 1 } });
    const out = await answers(system).answer({ op: 'open', url: 'mailto:a@example.com' }, new Uint8Array());
    expect(out.response).toMatchObject({ ok: false, error: { code: 'EIO' } });
  });

  test('notify passes title and body as argv, never inside the script', async () => {
    const title = '"; do shell script "rm -rf ~" --';
    const body = "end run\n' & quit";
    const linux = notifyCommand('linux', title, body);
    expect(linux).toEqual({ command: 'notify-send', args: ['--', title, body] });
    const windows = notifyCommand('windows', title, body);
    expect(windows.command).toBe('powershell');
    expect(windows.args.join(' ')).not.toContain('rm -rf');
    expect(windows.env).toEqual({ KORTIX_NOTIFY_TITLE: title, KORTIX_NOTIFY_BODY: body });

    const system = fakeSystem();
    const out = await answers(system, 'linux').answer({ op: 'notify', title, body }, new Uint8Array());
    expect(out.response).toEqual({ ok: true, result: {} });
    expect(system.calls).toMatchObject([{ command: 'notify-send', args: ['--', title, body], launched: true }]);
  });

  test('a Mac shows no notification: nothing starts', async () => {
    const system = fakeSystem();
    const out = await answers(system, 'macos').answer({ op: 'notify', title: 'Done', body: '' }, new Uint8Array());
    expect(out.response).toMatchObject({ ok: false, error: { code: 'ENOTSUP' } });
    expect(system.calls).toEqual([]);
  });

  test('with the desktop capability off, clipboard, open and notify are refused', async () => {
    const system = fakeSystem({ pbpaste: { stdout: 'secret' } });
    const a = answers(system, 'macos', { desktop: false });
    for (const request of [
      { op: 'clipboard.targets' },
      { op: 'clipboard.read', type: 'text' },
      { op: 'clipboard.read', type: 'image/png' },
      { op: 'clipboard.write', text: 'x' },
      { op: 'open', url: 'https://example.com' },
      { op: 'notify', title: 't', body: 'b' },
    ] as ComputerRequest[]) {
      const out = await a.answer(request, new Uint8Array());
      expect(out.response).toMatchObject({ ok: false, error: { code: 'EACCES', refused: true } });
    }
    expect(system.calls).toEqual([]);
  });
});
