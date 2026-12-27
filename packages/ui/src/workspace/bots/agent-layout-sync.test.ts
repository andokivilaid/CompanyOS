import { describe, expect, test } from 'bun:test';
import type { BotLayout, BotLayoutResponse } from '@kortix/sdk';

import type { LayoutMark } from './agent-layout-local';
import { createLayoutSync } from './agent-layout-sync';

const EMPTY: BotLayout = { sections: [], pins: { top: [], rail: [] } };
const section = (id: string, agents: string[] = []) => ({ id, name: id, agents });
const layout = (...sections: BotLayout['sections']): BotLayout => ({ sections, pins: { top: [], rail: [] } });
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const refusal = (status: number) => Object.assign(new Error('refused'), { status });

/** The server's one row, a device's storage, and a clock that only moves when told. */
function setup(input: { server?: BotLayoutResponse; local?: BotLayout; mark?: LayoutMark; user?: string }) {
  const server = { row: input.server ?? { layout: null, updated_at: null }, fail: null as unknown, puts: 0, minute: 100, gate: null as Promise<void> | null };
  const device = { layout: input.local ?? EMPTY, mark: input.mark ?? {}, writes: 0 };
  let timers: { fn: () => void; ms: number }[] = [];
  let now = Date.parse(at(50));
  const sync = createLayoutSync({
    userId: input.user ?? 'ana',
    local: {
      read: () => device.layout,
      write: (next) => {
        device.layout = next;
        device.writes += 1;
      },
      mark: () => device.mark,
      setMark: (next) => {
        device.mark = next;
      },
    },
    remote: {
      get: async () => {
        const row = structuredClone(server.row);
        await server.gate;
        if (server.fail) throw server.fail;
        return row;
      },
      set: async (next) => {
        if (server.fail) throw server.fail;
        server.puts += 1;
        server.row = { layout: structuredClone(next), updated_at: at(server.minute++) };
        return server.row;
      },
    },
    wait: (fn, ms) => {
      const timer = { fn, ms };
      timers.push(timer);
      return () => {
        timers = timers.filter((entry) => entry !== timer);
      };
    },
  });
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  };
  /** Run what waits, as if its time came. */
  const pass = async () => {
    const due = timers;
    timers = [];
    due.forEach((timer) => timer.fn());
    await settle();
  };
  /** A person's change, as `agent-groups.ts` and `bot-pins.ts` make one. */
  const edit = (change: (layout: BotLayout) => BotLayout) => {
    now += 1000;
    const apply = () => {
      device.layout = change(device.layout);
    };
    apply();
    device.mark = { ...device.mark, dirtyAt: now };
    sync.edited(apply);
  };
  return { server, device, sync, settle, pass, edit, waits: () => timers.map((timer) => timer.ms) };
}

const add = (id: string) => (now: BotLayout) => ({ ...now, sections: [...now.sections, section(id)] });
const names = (value: BotLayout | null) => value?.sections.map((entry) => entry.id);

describe('agent layout sync', () => {
  test('sections made before sync existed upload once', async () => {
    const t = setup({ local: layout(section('work', ['a'])) });
    await t.sync.start();
    expect(t.server.row.layout).toEqual(layout(section('work', ['a'])));
    expect(t.server.puts).toBe(1);
    await t.sync.refresh();
    expect(t.server.puts).toBe(1);
  });

  test('nothing on the device and nothing on the server writes nothing', async () => {
    const t = setup({});
    await t.sync.start();
    expect([t.server.puts, t.device.writes]).toEqual([0, 0]);
    expect(t.sync.settled()).toBe(true);
  });

  test('a new device takes the server copy', async () => {
    const t = setup({ server: { layout: layout(section('work')), updated_at: at(1) } });
    await t.sync.start();
    expect(names(t.device.layout)).toEqual(['work']);
    expect(t.device.mark).toEqual({ owner: 'ana', base: at(1) });
    expect(t.server.puts).toBe(0);
  });

  test('a first sync never empties sections: the server knows only pins', async () => {
    const pinned: BotLayout = { sections: [], pins: { top: ['a'], rail: [] } };
    const t = setup({ server: { layout: pinned, updated_at: at(1) }, local: layout(section('work')) });
    await t.sync.start();
    expect(t.device.layout).toEqual({ sections: [section('work')], pins: { top: ['a'], rail: [] } });
    expect(t.server.row.layout).toEqual(t.device.layout);
  });

  test('sections deleted on another device are deleted here', async () => {
    const t = setup({ server: { layout: EMPTY, updated_at: at(9) }, local: layout(section('work')), mark: { owner: 'ana', base: at(1) } });
    await t.sync.start();
    expect(t.device.layout).toEqual(EMPTY);
    expect(t.server.puts).toBe(0);
  });

  test('an unchanged copy is not written again: no second render', async () => {
    const same = layout(section('work'));
    const t = setup({ server: { layout: same, updated_at: at(1) }, local: same, mark: { owner: 'ana', base: at(1) } });
    await t.sync.start();
    expect([t.device.writes, t.server.puts]).toEqual([0, 0]);
  });

  test('changes wait for each other, then go in one write', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(1) } });
    await t.sync.start();
    t.edit(add('b'));
    t.edit(add('c'));
    expect(t.server.puts).toBe(0);
    expect(t.waits()).toHaveLength(1);
    await t.pass();
    expect(t.server.puts).toBe(1);
    expect(names(t.server.row.layout)).toEqual(['a', 'b', 'c']);
    expect(t.device.mark.dirtyAt).toBeUndefined();
  });

  test('a change made before the server answered is put on the server copy, not over it', async () => {
    const t = setup({ server: { layout: layout(section('a'), section('b')), updated_at: at(1) } });
    let open = () => {};
    t.server.gate = new Promise((resolve) => (open = resolve));
    const started = t.sync.start();
    t.edit(add('c'));
    open();
    await started;
    await t.pass();
    expect(names(t.device.layout)).toEqual(['a', 'b', 'c']);
    expect(names(t.server.row.layout)).toEqual(['a', 'b', 'c']);
  });

  test('a change beside a newer one of another device keeps both', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(1) } });
    await t.sync.start();
    t.server.row = { layout: layout(section('a'), section('phone')), updated_at: at(2) };
    t.edit(add('laptop'));
    await t.pass();
    expect(names(t.server.row.layout)).toEqual(['a', 'phone', 'laptop']);
    expect(names(t.device.layout)).toEqual(['a', 'phone', 'laptop']);
  });

  test('a change a closed page never saved: the later one wins', async () => {
    const local = layout(section('late'));
    const older = setup({ server: { layout: layout(section('a')), updated_at: at(2) }, local, mark: { owner: 'ana', base: at(1), dirtyAt: Date.parse(at(3)) } });
    await older.sync.start();
    expect(names(older.server.row.layout)).toEqual(['late']);
    const newer = setup({ server: { layout: layout(section('a')), updated_at: at(4) }, local, mark: { owner: 'ana', base: at(1), dirtyAt: Date.parse(at(3)) } });
    await newer.sync.start();
    expect(names(newer.device.layout)).toEqual(['a']);
    expect(newer.server.puts).toBe(0);
  });

  test('a clock that runs behind never drops an unsaved change when the server did not move', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(5) }, local: layout(section('b')), mark: { owner: 'ana', base: at(5), dirtyAt: Date.parse(at(1)) } });
    await t.sync.start();
    expect(names(t.server.row.layout)).toEqual(['b']);
  });

  test('a failed save keeps the local copy and tries again, later each time', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(1) } });
    await t.sync.start();
    t.server.fail = refusal(503);
    t.edit(add('b'));
    await t.pass();
    expect(names(t.device.layout)).toEqual(['a', 'b']);
    expect(t.device.mark.dirtyAt).toBeDefined();
    const [first] = t.waits();
    await t.pass();
    const [second] = t.waits();
    expect(second!).toBeGreaterThan(first!);
    t.server.fail = null;
    await t.pass();
    expect(names(t.server.row.layout)).toEqual(['a', 'b']);
    expect(t.waits()).toEqual([]);
  });

  test('an API without the route: local only, no retry, and the change uploads once the route is there', async () => {
    const t = setup({ local: layout(section('work')) });
    t.server.fail = refusal(404);
    await t.sync.start();
    expect(t.sync.settled()).toBe(true);
    t.edit(add('more'));
    await t.pass();
    expect(t.waits()).toEqual([]);
    expect(names(t.device.layout)).toEqual(['work', 'more']);
    const later = setup({ local: t.device.layout, mark: t.device.mark });
    await later.sync.start();
    expect(names(later.server.row.layout)).toEqual(['work', 'more']);
  });

  test('leaving saves at once; before the first answer it saves nothing', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(1) } });
    t.edit(add('early'));
    t.sync.leave();
    expect(t.server.puts).toBe(0);
    await t.sync.start();
    t.edit(add('b'));
    t.sync.leave();
    await t.settle();
    expect(names(t.server.row.layout)).toEqual(['a', 'early', 'b']);
  });

  test('another person on this browser never sees or uploads the first one\'s sections', async () => {
    const t = setup({ user: 'ben', local: layout(section('ana-private')), mark: { owner: 'ana', base: at(1) } });
    await t.sync.start();
    expect(t.device.layout).toEqual(EMPTY);
    expect(t.server.puts).toBe(0);
  });

  test('a stopped sync writes nothing more', async () => {
    const t = setup({ server: { layout: layout(section('a')), updated_at: at(1) } });
    let open = () => {};
    t.server.gate = new Promise((resolve) => (open = resolve));
    const started = t.sync.start();
    t.sync.stop();
    open();
    await started;
    expect(t.device.writes).toBe(0);
  });
});
