import { beforeEach, describe, expect, test } from 'bun:test';
import { acquire, release } from './pool';
import { DIALOG_GRACE_MS, Shim, type ShimHost, type TabInfo } from './shim';

type Out = Record<string, any>;
function fake() {
  const tabs = new Map<number, TabInfo>();
  const sends: { tabId: number; child?: string; method: string; params: any }[] = [];
  const log = { attached: [] as number[], detached: [] as number[], pointer: [] as any[], activated: [] as number[], closed: [] as number[], active: [] as (number | undefined)[] };
  let next = 1;
  let scope: 'own' | 'all' = 'own';
  const hang = new Set<string>();
  /** Tabs Chrome refuses to debug, with Chrome's own message. */
  const deny = new Map<number, string>();
  /** When set, attach waits for this promise (Stop or a detach can land meanwhile). */
  let attachGate: Promise<void> | undefined;
  let paused = false;
  let onPointer: ((p: { type?: string }) => void) | undefined;
  const add =(url: string, groupId = 7): TabInfo => {
    const t = { id: next++, windowId: 1, url, title: `t${next}`, groupId };
    tabs.set(t.id, t);
    return t;
  };
  const host: ShimHost = {
    version: () => ({ product: 'Chrome/130.0.0.0', userAgent: 'UA' }),
    listTabs: async () => [...tabs.values()],
    getTab: async (id) => tabs.get(id),
    inScope: (t) => /^(https?:|about:blank)/.test(t.url) && (scope === 'all' || t.groupId === 7),
    owns: (t) => t.groupId === 7,
    createTab: async (url) => add(url),
    closeTab: async (id) => { log.closed.push(id); },
    activateTab: async (id) => { log.activated.push(id); },
    getWindow: async (windowId) => ({ windowId, bounds: { width: 800 } }),
    targets: async () => [...tabs.values()].map((t) => ({ id: `T${t.id}`, tabId: t.id, type: 'page', url: t.url, title: t.title })),
    attach: async (id) => {
      await attachGate;
      if (deny.has(id)) throw new Error(deny.get(id));
      log.attached.push(id);
    },
    detach: async (id) => { log.detached.push(id); },
    send: async (tabId, child, method, params) => {
      sends.push({ tabId, child, method, params });
      if (hang.has(method)) return new Promise(() => {}); // a command the frozen page never answers
      if (method === 'Runtime.evaluate' && (params as any)?.expression === 'boom') throw new Error('Cannot find context');
      if (method === 'DOM.resolveNode' && (params as any)?.backendNodeId === 9) return { object: { objectId: 'node-1' } };
      return { ok: method };
    },
    paused: () => paused,
    pointer: async (_t, p) => { log.pointer.push(p); onPointer?.(p); },
    touched: () => {},
    interaction: (id) => { log.active.push(id); },
  };
  const out: Record<string, Out[]> = {};
  const shim = new Shim(host, (c, m) => (out[c] ??= []).push(m));
  const call = async (c: string, method: string, params?: any, sessionId?: string) => {
    const id = Math.floor(Math.random() * 1e9);
    await shim.handle(c, { id, method, params, sessionId });
    return out[c]!.find((m) => m.id === id)!;
  };
  return {
    shim, add, tabs, sends, log, out, call, hang, deny,
    setScope: (s: 'own' | 'all') => (scope = s), setPaused: (p: boolean) => (paused = p),
    onPointer: (fn: (p: { type?: string }) => void) => (onPointer = fn),
    gateAttach: (g: Promise<void> | undefined) => {
      attachGate = g;
    },
    useHost: (h: Partial<ShimHost>) => Object.assign(host, h),
  };
}

let f: ReturnType<typeof fake>;
beforeEach(() => { f = fake(); f.shim.openClient('1'); });

describe('browser-level methods', () => {
  test('Browser.getVersion', async () => {
    const r = await f.call('1', 'Browser.getVersion');
    expect(r.result).toEqual({ protocolVersion: '1.3', product: 'Chrome/130.0.0.0', revision: '', userAgent: 'UA', jsVersion: '' });
  });
  test('Target.getTargets lists only in-scope tabs', async () => {
    f.add('https://a.test');
    f.add('https://other.test', -1);
    f.add('chrome://settings');
    const r = await f.call('1', 'Target.getTargets');
    expect(r.result.targetInfos.map((t: any) => t.url)).toEqual(['https://a.test']);
    expect(r.result.targetInfos[0]).toMatchObject({ type: 'page', targetId: 'T1', attached: false });
  });
  test('Target.getTargets with no in-scope tab creates about:blank', async () => {
    const r = await f.call('1', 'Target.getTargets');
    expect(r.result.targetInfos).toHaveLength(1);
    expect(r.result.targetInfos[0].url).toBe('about:blank');
  });
  test('scope all: the session tab comes first, so a client never starts in a tab the user is reading', async () => {
    f.setScope('all');
    f.add('https://inbox.test', -1);
    f.add('https://docs.test', -1);
    const r = await f.call('1', 'Target.getTargets');
    const urls = r.result.targetInfos.map((t: any) => t.url);
    expect(urls[0]).toBe('about:blank'); // created for the session
    expect(urls.slice(1).sort()).toEqual(['https://docs.test', 'https://inbox.test']);
  });
  test('scope all includes tabs outside the group, never chrome://', async () => {
    f.add('https://other.test', -1);
    f.add('chrome://settings', -1);
    f.setScope('all');
    const r = await f.call('1', 'Target.getTargets');
    // The session's own tab first (created on demand), then the user's tab; chrome:// never.
    expect(r.result.targetInfos.map((t: any) => t.url)).toEqual(['about:blank', 'https://other.test']);
  });
  test('Target.createTarget returns the new targetId', async () => {
    const r = await f.call('1', 'Target.createTarget', { url: 'https://new.test' });
    expect(r.result.targetId).toBe('T1');
    expect(f.tabs.get(1)!.url).toBe('https://new.test');
  });
  test('Target.closeTarget / activateTarget', async () => {
    f.add('https://a.test');
    expect((await f.call('1', 'Target.closeTarget', { targetId: 'T1' })).result).toEqual({ success: true });
    expect((await f.call('1', 'Target.activateTarget', { targetId: 'T1' })).result).toEqual({});
    expect(f.log.closed).toEqual([1]);
    expect(f.log.activated).toEqual([1]);
  });
  test('closeTarget refuses an out-of-scope target', async () => {
    f.add('https://x.test', -1);
    const r = await f.call('1', 'Target.closeTarget', { targetId: 'T1' });
    expect(r.error.code).toBe(-32602);
    expect(f.log.closed).toEqual([]);
  });
  test('Browser.getWindowForTarget', async () => {
    f.add('https://a.test');
    const r = await f.call('1', 'Browser.getWindowForTarget', { targetId: 'T1' });
    expect(r.result).toEqual({ windowId: 1, bounds: { width: 800 } });
  });
  test('no-op methods never touch the browser', async () => {
    for (const m of ['Browser.setContentsSize', 'Browser.setDownloadBehavior', 'Browser.close']) {
      expect((await f.call('1', m, {})).result).toEqual({});
    }
    expect(f.sends).toHaveLength(0);
  });
  test('Target.getTargetInfo without targetId is the browser target', async () => {
    const r = await f.call('1', 'Target.getTargetInfo');
    expect(r.result.targetInfo.type).toBe('browser');
  });
  test('unknown method -> -32601', async () => {
    const r = await f.call('1', 'Fetch.enable');
    expect(r.error).toEqual({ code: -32601, message: 'Fetch.enable is not available in Kortix in Chrome' });
  });
});

describe('discovery events', () => {
  test('setDiscoverTargets emits targetCreated now, then for new tabs, info changes and destroy', async () => {
    const t = f.add('https://a.test');
    await f.call('1', 'Target.setDiscoverTargets', { discover: true });
    await Bun.sleep(10);
    expect(f.out['1']!.filter((m) => m.method === 'Target.targetCreated').map((m) => m.params.targetInfo.url)).toEqual(['https://a.test']);
    const b = f.add('https://b.test');
    f.shim.onTabCreated(b);
    await Bun.sleep(10);
    t.url = 'https://a.test/2';
    f.shim.onTabUpdated(t);
    await Bun.sleep(10);
    f.tabs.delete(b.id);
    f.shim.onTabRemoved(b.id);
    const ms = f.out['1']!.map((m) => m.method).filter(Boolean);
    expect(ms).toEqual(['Target.targetCreated', 'Target.targetCreated', 'Target.targetInfoChanged', 'Target.targetDestroyed']);
    expect(f.out['1']!.at(-1)!.params.targetId).toBe('T2');
  });
  test('no events without discover', async () => {
    f.shim.onTabCreated(f.add('https://a.test'));
    await Bun.sleep(10);
    expect(f.out['1']).toBeUndefined();
  });
  test('a tab leaving scope is destroyed', async () => {
    const t = f.add('https://a.test');
    await f.call('1', 'Target.setDiscoverTargets', { discover: true });
    await Bun.sleep(10);
    t.groupId = -1;
    f.shim.onTabUpdated(t);
    expect(f.out['1']!.at(-1)!.method).toBe('Target.targetDestroyed');
  });
});

describe('sessions', () => {
  async function attach(c = '1', targetId = 'T1') {
    const r = await f.call(c, 'Target.attachToTarget', { targetId, flatten: true });
    return r.result.sessionId as string;
  }
  test('attachToTarget attaches once per tab, mints a session, emits attachedToTarget', async () => {
    f.add('https://a.test');
    const sid = await attach();
    expect(f.log.attached).toEqual([1]);
    const ev = f.out['1']!.find((m) => m.method === 'Target.attachedToTarget')!;
    expect(ev.params.sessionId).toBe(sid);
    expect(ev.params.targetInfo).toMatchObject({ targetId: 'T1', attached: true });
  });
  test('two clients share one debugger attach; detached when the last leaves', async () => {
    f.add('https://a.test');
    f.shim.openClient('2');
    const s1 = await attach('1');
    const s2 = await attach('2');
    expect(s1).not.toBe(s2);
    expect(f.log.attached).toEqual([1]);
    f.shim.closeClient('1');
    expect(f.log.detached).toEqual([]);
    f.shim.closeClient('2');
    expect(f.log.detached).toEqual([1]);
  });
  test('session commands go to the tab, the reply carries the sessionId', async () => {
    f.add('https://a.test');
    const sid = await attach();
    const r = await f.call('1', 'Runtime.evaluate', { expression: '1+1' }, sid);
    expect(r.result).toEqual({ ok: 'Runtime.evaluate' });
    expect(r.sessionId).toBe(sid);
    expect(f.sends.at(-1)).toMatchObject({ tabId: 1, child: undefined, method: 'Runtime.evaluate' });
  });
  test('a chrome error becomes a CDP error', async () => {
    f.add('https://a.test');
    const sid = await attach();
    const r = await f.call('1', 'Runtime.evaluate', { expression: 'boom' }, sid);
    expect(r.error).toEqual({ code: -32000, message: 'Cannot find context' });
  });
  test('unknown session -> -32001', async () => {
    const r = await f.call('1', 'Runtime.enable', {}, 'nope');
    expect(r.error.code).toBe(-32001);
  });
  test('every agent-browser session method passes through', async () => {
    f.add('https://a.test');
    const sid = await attach();
    const methods = ['Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger', 'Runtime.enable', 'Runtime.callFunctionOn', 'Page.enable',
      'Page.navigate', 'Network.enable', 'DOM.enable', 'DOM.resolveNode', 'DOM.getBoxModel', 'DOM.scrollIntoViewIfNeeded',
      'Accessibility.enable', 'Accessibility.getFullAXTree', 'Input.dispatchKeyEvent', 'Input.insertText', 'Emulation.setDeviceMetricsOverride'];
    for (const m of methods) expect((await f.call('1', m, {}, sid)).result).toEqual({ ok: m });
  });
  test('child sessions: learned from attachedToTarget, commands routed with sessionId, events keep their id', async () => {
    f.add('https://a.test');
    const sid = await attach();
    f.shim.onDebuggerEvent(1, undefined, 'Target.attachedToTarget', { sessionId: 'CHILD', targetInfo: {} });
    expect(f.out['1']!.at(-1)).toMatchObject({ method: 'Target.attachedToTarget', sessionId: sid });
    const r = await f.call('1', 'Runtime.runIfWaitingForDebugger', {}, 'CHILD');
    expect(r.sessionId).toBe('CHILD');
    expect(f.sends.at(-1)).toMatchObject({ tabId: 1, child: 'CHILD' });
    f.shim.onDebuggerEvent(1, 'CHILD', 'Runtime.executionContextCreated', { context: {} });
    expect(f.out['1']!.at(-1)).toMatchObject({ method: 'Runtime.executionContextCreated', sessionId: 'CHILD' });
    f.shim.onDebuggerEvent(1, undefined, 'Target.detachedFromTarget', { sessionId: 'CHILD' });
    expect((await f.call('1', 'Runtime.enable', {}, 'CHILD')).error.code).toBe(-32001);
  });
  test('event fan-out: every client session on the tab gets the event, others do not', async () => {
    f.add('https://a.test');
    f.add('https://b.test');
    f.shim.openClient('2');
    const s1 = await attach('1', 'T1');
    const s2 = await attach('2', 'T1');
    const s3 = await attach('2', 'T2');
    f.shim.onDebuggerEvent(1, undefined, 'Page.loadEventFired', { timestamp: 1 });
    const got = (c: string) => f.out[c]!.filter((m) => m.method === 'Page.loadEventFired').map((m) => m.sessionId);
    expect(got('1')).toEqual([s1]);
    expect(got('2')).toEqual([s2]);
    expect(got('2')).not.toContain(s3);
  });
  test('detachFromTarget drops the session', async () => {
    f.add('https://a.test');
    const sid = await attach();
    expect((await f.call('1', 'Target.detachFromTarget', { sessionId: sid })).result).toEqual({});
    expect(f.log.detached).toEqual([1]);
    expect((await f.call('1', 'Runtime.enable', {}, sid)).error.code).toBe(-32001);
  });
  test('tab removed: detachedFromTarget + targetDestroyed, sessions gone', async () => {
    f.add('https://a.test');
    await f.call('1', 'Target.setDiscoverTargets', { discover: true });
    await Bun.sleep(10);
    const sid = await attach();
    f.tabs.delete(1);
    f.shim.onTabRemoved(1);
    const ms = f.out['1']!.map((m) => m.method);
    expect(ms).toContain('Target.detachedFromTarget');
    expect(ms.at(-1)).toBe('Target.targetDestroyed');
    expect((await f.call('1', 'Runtime.enable', {}, sid)).error.code).toBe(-32001);
  });
  test('debugger detach (DevTools opened) drops sessions only', async () => {
    f.add('https://a.test');
    const sid = await attach();
    f.shim.onDebuggerDetach(1);
    expect(f.out['1']!.at(-1)).toMatchObject({ method: 'Target.detachedFromTarget', params: { sessionId: sid } });
  });
  test('attachToTarget refuses a tab outside the scope', async () => {
    f.add('https://x.test', -1);
    expect((await f.call('1', 'Target.attachToTarget', { targetId: 'T1' })).error.code).toBe(-32602);
    expect(f.log.attached).toEqual([]);
  });
});

describe('visible state hooks', () => {
  test('mouse events reach the overlay and the page', async () => {
    f.add('https://a.test');
    const sid = (await f.call('1', 'Target.attachToTarget', { targetId: 'T1' })).result.sessionId;
    await f.call('1', 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20 }, sid);
    expect(f.log.pointer).toEqual([{ type: 'mousePressed', x: 10, y: 20 }]);
    expect(f.sends.at(-1)!.method).toBe('Input.dispatchMouseEvent');
  });
  test('typing reaches the overlay before the page, so the cursor gets to the field first', async () => {
    f.add('https://a.test');
    const sid = (await f.call('1', 'Target.attachToTarget', { targetId: 'T1' })).result.sessionId;
    const order: string[] = [];
    const sent = f.sends.push.bind(f.sends);
    f.sends.push = (...s) => { order.push(`send ${s[0]!.method}`); return sent(...s); };
    f.onPointer((p) => order.push(`cursor ${p.type}`));
    await f.call('1', 'Input.insertText', { text: 'Kortix' }, sid);
    await f.call('1', 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' }, sid);
    await f.call('1', 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter' }, sid);
    expect(order).toEqual(['cursor key', 'send Input.insertText', 'cursor key', 'send Input.dispatchKeyEvent', 'send Input.dispatchKeyEvent']);
  });
  test('screenshot activates the tab first', async () => {
    f.add('https://a.test');
    const sid = (await f.call('1', 'Target.attachToTarget', { targetId: 'T1' })).result.sessionId;
    await f.call('1', 'Page.captureScreenshot', {}, sid);
    expect(f.log.activated).toEqual([1]);
  });
  test('pause rejects Input.* but not other commands', async () => {
    f.add('https://a.test');
    const sid = (await f.call('1', 'Target.attachToTarget', { targetId: 'T1' })).result.sessionId;
    f.setPaused(true);
    for (const m of ['Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText']) {
      const r = await f.call('1', m, {}, sid);
      expect(r.error).toEqual({ code: -32000, message: 'The user took over this tab. Wait for them, then retry.' });
    }
    expect((await f.call('1', 'Runtime.evaluate', {}, sid)).result).toEqual({ ok: 'Runtime.evaluate' });
    expect(f.sends.some((s) => s.method.startsWith('Input.'))).toBe(false);
    f.setPaused(false);
    expect((await f.call('1', 'Input.insertText', {}, sid)).result).toEqual({ ok: 'Input.insertText' });
  });
  test('closeAll releases every tab', async () => {
    f.add('https://a.test');
    await f.call('1', 'Target.attachToTarget', { targetId: 'T1' });
    f.shim.closeAll();
    expect(f.log.detached).toEqual([1]);
  });
});

describe('page dialogs', () => {
  test('a confirm that blocks an in-flight command gets OK after the grace period', async () => {
    f.add('https://a.test');
    const t = await f.call('1', 'Target.getTargets');
    const a = await f.call('1', 'Target.attachToTarget', { targetId: t.result.targetInfos[0].targetId, flatten: true });
    const tabId = Number(String(t.result.targetInfos[0].targetId).slice(1)); // fake target ids are T<tabId>
    f.hang.add('Input.dispatchMouseEvent'); // the click waits on the frozen page (agent-browser 0.27 deadlock)
    void f.call('1', 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 1, y: 1 }, a.result.sessionId);
    f.shim.onDebuggerEvent(tabId, undefined, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
    await new Promise((r) => setTimeout(r, DIALOG_GRACE_MS + 150));
    const h = f.sends.find((s) => s.method === 'Page.handleJavaScriptDialog');
    expect(h?.tabId).toBe(tabId);
    expect(h?.params).toEqual({ accept: true });
  });
  test('a dialog nothing is stuck on is left to the client', async () => {
    f.shim.onDebuggerEvent(2, undefined, 'Page.javascriptDialogOpening', { type: 'prompt', defaultPrompt: 'abc' });
    await new Promise((r) => setTimeout(r, DIALOG_GRACE_MS + 150));
    expect(f.sends.some((s) => s.method === 'Page.handleJavaScriptDialog')).toBe(false);
  });
});

describe('uploads', () => {
  test('Kortix.setFileInputFiles resolves the input and sets the files in the page', async () => {
    f.add('https://a.test');
    const t = await f.call('1', 'Target.getTargets');
    const targetId = t.result.targetInfos[0].targetId;
    const a = await f.call('1', 'Target.attachToTarget', { targetId, flatten: true });
    const sid = a.result.sessionId;
    f.sends.length = 0;
    const files = [{ name: 'a.txt', type: 'text/plain', data: 'aGk=' }];
    const r = await f.call('1', 'Kortix.setFileInputFiles', { backendNodeId: 9, files }, sid);
    expect(r.error).toBeUndefined();
    expect(f.sends[0].method).toBe('DOM.resolveNode');
    expect(f.sends[1].method).toBe('Runtime.callFunctionOn');
    expect((f.sends[1].params as any).arguments).toEqual([{ value: files }]);
  });
});

// CDP clients attach to every discovered page; attachment is not interaction.
describe('interaction target', () => {
  const attach = async (c = '1', targetId = 'T1') => (await f.call(c, 'Target.attachToTarget', { targetId })).result.sessionId;
  test('discovery and debugger attachment do not highlight tabs; commands switch the target', async () => {
    f.add('https://a.test');
    f.add('https://b.test');
    const a = await attach('1', 'T1');
    const b = await attach('1', 'T2');
    await f.call('1', 'Runtime.enable', {}, b);
    await f.call('1', 'Page.enable', {}, b);
    expect(f.log.active).toEqual([]);
    await f.call('1', 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 }, a);
    expect(f.log.active.at(-1)).toBe(1);
    await f.call('1', 'Runtime.evaluate', { expression: 'document.title' }, b);
    expect(f.log.active.at(-1)).toBe(2);
    await f.call('1', 'Target.detachFromTarget', { sessionId: a });
    expect(f.log.active.at(-1)).toBe(2);
    f.shim.closeAll();
    expect(f.log.active.at(-1)).toBeUndefined();
  });
  test('activation selects a target and debugger loss clears it', async () => {
    f.add('https://a.test');
    await attach();
    await f.call('1', 'Target.activateTarget', { targetId: 'T1' });
    expect(f.log.active.at(-1)).toBe(1);
    f.shim.onDebuggerDetach(1);
    expect(f.log.active.at(-1)).toBeUndefined();
  });
});

describe('unattached activation cleanup', () => {
  test('last client disconnect clears a target activated without a debugger session', async () => {
    f.add('https://a.test');
    await f.call('1', 'Target.activateTarget', { targetId: 'T1' });
    expect(f.log.active).toEqual([1]);
    f.shim.closeClient('1');
    expect(f.log.active).toHaveLength(2);
    expect(f.log.active.at(-1)).toBeUndefined();
  });
  test('closeAll clears an unattached target with multiple clients', async () => {
    f.add('https://a.test');
    f.shim.openClient('2');
    await f.call('1', 'Target.activateTarget', { targetId: 'T1' });
    f.shim.closeClient('1');
    expect(f.log.active).toEqual([1]);
    f.shim.closeAll();
    expect(f.log.active).toHaveLength(2);
    expect(f.log.active.at(-1)).toBeUndefined();
    f.shim.closeAll();
    expect(f.log.active).toHaveLength(2);
    expect(f.log.active.at(-1)).toBeUndefined();
  });
});

describe('a tab Chrome refuses to debug', () => {
  const FOREIGN = 'Cannot access a chrome-extension:// URL of different extension';
  const attach = async (targetId: string): Promise<string> => (await f.call('1', 'Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
  const listed = async (): Promise<string[]> => (await f.call('1', 'Target.getTargets')).result.targetInfos.map((t: { url: string }) => t.url);

  test.each([true, false])('denied tab first=%p: every tab gets a session, the denied one answers with the reason, the others work', async (deniedFirst) => {
    f.setScope('all');
    const [a, b] = [f.add('https://one.test', -1), f.add('https://two.test', -1)];
    const [bad, ok] = deniedFirst ? [a, b] : [b, a];
    f.deny.set(bad.id, FOREIGN);
    const sids: Record<number, string> = {};
    for (const t of [a, b]) sids[t.id] = await attach(`T${t.id}`); // agent-browser attaches every page, in order
    expect(sids[bad.id]).toBeString();
    expect(sids[ok.id]).toBeString();
    expect(f.log.attached).toEqual([ok.id]);

    const denied = await f.call('1', 'Runtime.evaluate', { expression: '1' }, sids[bad.id]);
    expect(denied.error.code).toBe(-32000);
    expect(denied.error.message).toMatch(/another extension/);
    expect(denied.error.message).not.toContain('chrome-extension://');
    expect(f.sends.some((s) => s.tabId === bad.id)).toBe(false);

    const works = await f.call('1', 'Accessibility.getFullAXTree', {}, sids[ok.id]);
    expect(works.result).toEqual({ ok: 'Accessibility.getFullAXTree' });
  });

  test('the session works once Chrome allows the tab again', async () => {
    const t = f.add('https://a.test');
    f.deny.set(t.id, FOREIGN);
    const sid = await attach('T1');
    expect((await f.call('1', 'Page.enable', {}, sid)).error.message).toMatch(/another extension/);
    f.deny.delete(t.id); // the frame is gone
    expect((await f.call('1', 'Page.enable', {}, sid)).result).toEqual({ ok: 'Page.enable' });
    expect(f.log.attached).toEqual([1]);
    await f.call('1', 'Target.detachFromTarget', { sessionId: sid });
    expect(f.log.detached).toEqual([1]);
  });

  test('with the real pool: racing commands on a refused session release the Chrome debugger after the last session', async () => {
    const chromeCalls: string[] = [];
    const g = globalThis as { chrome?: unknown };
    const old = g.chrome;
    g.chrome = {
      debugger: {
        attach: async ({ tabId }: { tabId: number }) => void chromeCalls.push(`attach ${tabId}`),
        detach: async ({ tabId }: { tabId: number }) => void chromeCalls.push(`detach ${tabId}`),
      },
    };
    try {
      const t = f.add('https://a.test');
      f.deny.set(t.id, FOREIGN);
      const sid = await attach('T1');
      f.deny.delete(t.id);
      f.useHost({ attach: acquire, detach: release }); // what attachment.ts wires in
      await Promise.all([f.call('1', 'Page.enable', {}, sid), f.call('1', 'Runtime.enable', {}, sid)]);
      await f.call('1', 'Target.detachFromTarget', { sessionId: sid });
      await Bun.sleep(0);
      expect(chromeCalls).toEqual(['attach 1', 'detach 1']);
    } finally {
      g.chrome = old;
    }
  });

  test.each(['Stop', 'detach'])('%s while a refused session re-attaches: the command never reaches the tab and the debugger is released', async (how) => {
    const t = f.add('https://a.test');
    f.deny.set(t.id, FOREIGN);
    const sid = await attach('T1');
    f.deny.delete(t.id);
    let open!: () => void;
    f.gateAttach(
      new Promise<void>((r) => {
        open = r;
      }),
    );
    const cmd = f.call('1', 'Runtime.evaluate', { expression: '1' }, sid);
    if (how === 'Stop') f.shim.closeAll();
    else await f.call('1', 'Target.detachFromTarget', { sessionId: sid });
    open();
    expect((await cmd).error?.code).toBe(-32001);
    expect(f.sends).toEqual([]);
    expect(f.log.attached).toEqual([1]);
    expect(f.log.detached).toEqual([1]);
  });

  test('a denied session never detaches a debugger it does not hold', async () => {
    const t = f.add('https://a.test');
    f.deny.set(t.id, FOREIGN);
    const sid = await attach('T1');
    await f.call('1', 'Target.detachFromTarget', { sessionId: sid });
    f.shim.closeAll();
    expect(f.log.detached).toEqual([]);
  });

  test('a refused tab is not listed again until its page changes; a refused own tab gets a fresh own tab', async () => {
    f.setScope('all');
    const own = f.add('https://mine.test');
    const user = f.add('https://user.test', -1);
    f.deny.set(own.id, FOREIGN);
    expect(await listed()).toEqual([own.url, user.url]);
    await attach(`T${own.id}`);
    // agent-browser restores its last tab by targetId: a listed refused tab would fail every command.
    expect(await listed()).toEqual(['about:blank', user.url]);
    f.tabs.set(own.id, { ...own, url: 'https://mine.test/next' });
    expect((await listed())[0]).toBe('https://mine.test/next');
  });

  test('every tab denied: each command fails at once with the reason', async () => {
    const t = f.add('https://a.test');
    f.deny.set(t.id, 'Cannot access contents of url "https://a.test/private". Extension manifest must request permission to access this host.');
    const sid = await attach('T1');
    for (const m of ['Page.enable', 'Runtime.evaluate', 'Page.captureScreenshot']) {
      const r = await f.call('1', m, {}, sid);
      expect(r.error.code).toBe(-32000);
      expect(r.error.message).toMatch(/Chrome does not let Kortix control this tab/);
      expect(r.error.message).not.toContain('a.test');
    }
    expect(f.sends).toEqual([]);
  });

  test('an attach error that is not a permission refusal still fails the attach', async () => {
    f.add('https://a.test');
    f.deny.set(1, 'No tab with given id 1.');
    const r = await f.call('1', 'Target.attachToTarget', { targetId: 'T1' });
    expect(r.error.message).toBe('No tab with given id 1.');
    expect(f.out['1']?.some((m) => m.method === 'Target.attachedToTarget')).toBe(false);
  });
});
