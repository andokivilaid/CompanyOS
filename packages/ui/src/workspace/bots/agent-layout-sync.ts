'use client';

import { getBotLayout, setBotLayout, type BotLayout, type BotLayoutResponse } from '@kortix/sdk';
import { useFeatureFlag, useImpersonation } from '@kortix/sdk/react';
import { useEffect, useSyncExternalStore } from 'react';

import { useUiViewerId } from '../../providers/ui-provider';
import { readAgentGroups, writeAgentGroups } from './agent-groups';
import {
  notifyLayout,
  onLayoutEdit,
  readLayoutMark,
  subscribeLayout,
  writeLayoutMark,
  type LayoutMark,
} from './agent-layout-local';
import { readBotPins, writeBotPins } from './bot-pins';

/**
 * A person's sections and pins of the Agents list follow them to every device
 * (`/workspaces/:id/bot-layout`). localStorage stays the first paint and the
 * copy that survives a failed save; the server copy is the one devices share.
 * Folds, hidden Agents, Sort and row size stay on the device.
 *
 * Every sync reads the server first, then saves what the server lacks:
 * - No server copy: this browser's arrangement uploads.
 * - A server copy this browser did not know: it wins, and the changes made in
 *   this tab since are made again on top of it.
 * - A change that an earlier page could not save: the later one wins.
 * An API that refuses (no such route, the feature off) leaves the arrangement
 * on this device, without a word.
 */

/** Changes wait this long for the next one (ms). */
const SAVE_AFTER = 800;
const RETRY_FIRST = 5_000;
const RETRY_MOST = 300_000;
/** A new device holds the list this long at most for its sections (ms). */
const HOLD = 1_500;
/** Coming back to the page reads the server at most this often (ms). */
const REFRESH_EVERY = 10_000;

const NO_LAYOUT: BotLayout = { sections: [], pins: { top: [], rail: [] } };

/** Two arrangements, whatever the order of their JSON keys. */
const same = (a: BotLayout, b: BotLayout) => textOf(a) === textOf(b);
const textOf = ({ sections, pins }: BotLayout) =>
  JSON.stringify([sections.map(({ id, name, agents }) => [id, name, agents]), pins.top, pins.rail]);

/** The first sync of a browser: a part the server copy leaves empty keeps what this browser had, so no section is lost. */
const filled = (server: BotLayout, local: BotLayout): BotLayout => ({
  sections: server.sections.length > 0 ? server.sections : local.sections,
  pins: {
    top: server.pins.top.length > 0 ? server.pins.top : local.pins.top,
    rail: server.pins.rail.length > 0 ? server.pins.rail : local.pins.rail,
  },
});

/** A 4xx answers the same next time; a sign-in that lapsed, a timeout and a rate limit do not. */
function isRefusal(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
}

export function createLayoutSync({
  userId,
  local,
  remote,
  wait,
  onSettled,
}: {
  userId: string;
  local: {
    read: () => BotLayout;
    write: (layout: BotLayout) => void;
    mark: () => LayoutMark;
    setMark: (mark: LayoutMark) => void;
  };
  remote: {
    get: () => Promise<BotLayoutResponse>;
    set: (layout: BotLayout, options?: { keepalive?: boolean }) => Promise<BotLayoutResponse>;
  };
  /** `setTimeout`; returns its cancel. */
  wait: (fn: () => void, ms: number) => () => void;
  onSettled?: () => void;
}) {
  /** This tab's changes the server does not have. */
  let edits: (() => void)[] = [];
  /** An earlier page left a change unsaved: `edits` alone does not hold it. */
  let carried = false;
  let loaded = false;
  let settled = false;
  /** The API refused: this device only, until the next page load. */
  let off = false;
  let stopped = false;
  let failures = 0;
  let saves = 0;
  let running: Promise<void> | null = null;
  let cancel = () => {};

  const schedule = (ms: number) => {
    cancel();
    cancel = wait(() => void run(), ms);
  };

  async function save(options?: { keepalive?: boolean }) {
    const sent = local.read();
    const included = edits;
    saves += 1;
    const answer = await remote.set(sent, options);
    if (stopped) return;
    edits = edits.filter((edit) => !included.includes(edit));
    carried = false;
    const { dirtyAt } = local.mark();
    const more = !same(local.read(), sent);
    local.setMark({ owner: userId, base: answer.updated_at ?? undefined, ...(more ? { dirtyAt } : {}) });
    if (more) schedule(SAVE_AFTER);
  }

  /** Make this browser agree with `answer`. True when the server lacks something. */
  function reconcile({ layout, updated_at }: BotLayoutResponse): boolean {
    const mine = local.read();
    const mark = local.mark();
    const known = { owner: userId, base: updated_at ?? undefined };
    if (!layout) return mark.base !== undefined || !same(mine, NO_LAYOUT);
    if (same(mine, layout)) {
      edits = [];
      carried = false;
      local.setMark(known);
      return false;
    }
    if (mark.dirtyAt !== undefined && mark.base !== undefined) {
      // Nobody else saved since: the difference is this browser's change.
      if (mark.base === updated_at) return true;
      if ((carried || edits.length === 0) && mark.dirtyAt > Date.parse(updated_at ?? '')) return true;
    }
    const next = mark.base === undefined ? filled(layout, mine) : layout;
    if (!same(mine, next)) local.write(next);
    for (const again of edits) again();
    const more = !same(local.read(), layout);
    local.setMark({ ...known, ...(more ? { dirtyAt: mark.dirtyAt ?? Date.now() } : {}) });
    return more;
  }

  async function once() {
    cancel();
    try {
      const before = saves;
      const answer = await remote.get();
      if (stopped) return;
      // A save went out meanwhile (`leave`): this answer may be older than it.
      if (saves !== before) return schedule(SAVE_AFTER);
      loaded = true;
      if (reconcile(answer)) await save();
      failures = 0;
    } catch (error) {
      failed(error);
    }
  }

  function failed(error: unknown) {
    if (stopped) return;
    if (isRefusal(error)) {
      off = true;
      edits = [];
      return;
    }
    if (loaded && local.mark().dirtyAt === undefined) return;
    schedule(Math.min(RETRY_FIRST * 2 ** failures, RETRY_MOST));
    failures += 1;
  }

  function run(): Promise<void> {
    if (stopped || off) return Promise.resolve();
    running ??= once().finally(() => {
      running = null;
      if (settled || stopped) return;
      settled = true;
      onSettled?.();
    });
    return running;
  }

  return {
    /** The first sync. Another person's arrangement leaves this browser first. */
    start(): Promise<void> {
      const mark = local.mark();
      if (mark.owner !== undefined && mark.owner !== userId) {
        local.write(NO_LAYOUT);
        local.setMark({ owner: userId });
      } else {
        carried = mark.dirtyAt !== undefined && edits.length === 0;
        if (mark.owner === undefined) local.setMark({ ...mark, owner: userId });
      }
      return run();
    },
    refresh: run,
    /** The person changed something; this browser has it already (`layoutEdited`). */
    edited(apply: () => void) {
      if (off || stopped) return;
      edits.push(apply);
      schedule(SAVE_AFTER);
    },
    /** The page goes away: save now. Not before the first answer, or an empty browser would replace the server copy. */
    leave() {
      if (!loaded || off || stopped || local.mark().dirtyAt === undefined || (edits.length === 0 && !carried)) return;
      cancel();
      save({ keepalive: true }).catch(failed);
    },
    stop() {
      stopped = true;
      cancel();
    },
    settled: () => settled,
  };
}

/** What the API takes (`BOT_LAYOUT_LIMITS` of @kortix/api-contract). */
const MAX = { sections: 100, name: 100, id: 128, agents: 500 };
const storable = (text: string) => text.replace(/[\u0000\p{Cs}]/gu, '');
const idsOf = (ids: readonly string[]) => ids.filter((id) => id.length > 0 && id.length <= MAX.id && storable(id) === id).slice(0, MAX.agents);

const localLayout = (projectId: string) => ({
  read: (): BotLayout => {
    const pins = readBotPins(projectId);
    return {
      sections: readAgentGroups(projectId)
        .slice(0, MAX.sections)
        .map(({ id, name, agents }) => ({ id, name: storable(name.slice(0, MAX.name)), agents: idsOf(agents) })),
      pins: { top: idsOf(pins.top), rail: idsOf(pins.rail) },
    };
  },
  write: ({ sections, pins }: BotLayout) => {
    const folded = new Set(readAgentGroups(projectId).flatMap((group) => (group.folded ? [group.id] : [])));
    writeAgentGroups(projectId, sections.map((section) => ({ ...section, folded: folded.has(section.id) })));
    writeBotPins(projectId, pins);
  },
  mark: () => readLayoutMark(projectId),
  setMark: (mark: LayoutMark) => writeLayoutMark(projectId, mark),
});

interface OpenSync {
  userId: string;
  users: number;
  close: () => void;
}
// replica-local: one sync per workspace open in this tab, shared by the sidebar and the rail.
const open = new Map<string, OpenSync>();
/** Workspaces whose first sync is over, or took too long. */
const answered = new Set<string>();

function answer(projectId: string) {
  if (answered.has(projectId)) return;
  answered.add(projectId);
  notifyLayout();
}

function openSync(projectId: string, userId: string): OpenSync {
  const sync = createLayoutSync({
    userId,
    local: localLayout(projectId),
    remote: {
      get: () => getBotLayout(projectId),
      set: (layout, options) => setBotLayout(projectId, layout, options),
    },
    wait: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    },
    onSettled: () => answer(projectId),
  });
  let read = Date.now();
  const back = () => {
    if (document.visibilityState === 'hidden' || Date.now() - read < REFRESH_EVERY) return;
    read = Date.now();
    void sync.refresh();
  };
  const seen = () => (document.visibilityState === 'hidden' ? sync.leave() : back());
  const online = () => void sync.refresh();
  const hold = setTimeout(() => answer(projectId), HOLD);
  const unlisten = onLayoutEdit((id, apply) => {
    if (id === projectId) sync.edited(apply);
  });
  document.addEventListener('visibilitychange', seen);
  window.addEventListener('pagehide', sync.leave);
  window.addEventListener('focus', back);
  window.addEventListener('online', online);
  void sync.start();
  return {
    userId,
    users: 0,
    close: () => {
      sync.leave();
      sync.stop();
      clearTimeout(hold);
      unlisten();
      document.removeEventListener('visibilitychange', seen);
      window.removeEventListener('pagehide', sync.leave);
      window.removeEventListener('focus', back);
      window.removeEventListener('online', online);
    },
  };
}

function attach(projectId: string, userId: string): () => void {
  let sync = open.get(projectId);
  if (!sync || sync.userId !== userId) {
    sync?.close();
    sync = openSync(projectId, userId);
    open.set(projectId, sync);
  }
  sync.users += 1;
  const mine = sync;
  return () => {
    mine.users -= 1;
    if (mine.users > 0 || open.get(projectId) !== mine) return;
    open.delete(projectId);
    mine.close();
  };
}

/** This browser never held an arrangement here: what it shows may change with the first answer. */
function isNew(projectId: string): boolean {
  return readLayoutMark(projectId).base === undefined && same(localLayout(projectId).read(), NO_LAYOUT);
}

/**
 * Keep the viewer's sections and pins equal to their copy on the server while
 * mounted. True while a new device waits for them, so the list does not draw
 * flat and then regroup. Someone acting as an account keeps their own.
 */
export function useAgentLayoutSync(projectId: string): boolean {
  const viewerId = useUiViewerId();
  const flag = useFeatureFlag(projectId, 'kortix_v2_ux');
  const acting = useImpersonation() !== null;
  const userId = flag.enabled && !acting ? viewerId : undefined;
  useEffect(() => (userId ? attach(projectId, userId) : undefined), [projectId, userId]);
  const waiting = useSyncExternalStore(
    subscribeLayout,
    () => !answered.has(projectId) && isNew(projectId),
    () => false,
  );
  return !!userId && waiting;
}
