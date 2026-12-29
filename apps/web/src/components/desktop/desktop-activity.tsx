'use client';

import { useBots, useNeedsYou } from '@kortix/sdk/react';
import type { Bot } from '@kortix/sdk';
import { newSessionHref, uiRoutes } from '@kortix/ui';
import { needsYouHref } from '@kortix/ui/workspace/bots/bot-needs-you-section';
import { setDesktopActivity, type DesktopActivity } from '@kortix/ui/internal/lib/desktop';
import { useEffect, useMemo } from 'react';

type Row = { label: string; path: string };

/** The agents by their last message, newest first. Pure. */
export function desktopActivity(
  projectId: string,
  bots: readonly Pick<Bot, 'bot_id' | 'name' | 'status' | 'last_message'>[],
  needsYou: readonly { title: string; href: string }[],
): DesktopActivity {
  const row = (bot: Pick<Bot, 'bot_id' | 'name'>): Row[] => {
    const path = uiRoutes().bots?.(projectId, bot.bot_id);
    return path ? [{ label: bot.name, path }] : [];
  };
  const recent = [...bots].sort((a, b) => Date.parse(b.last_message?.at ?? '') - Date.parse(a.last_message?.at ?? '') || 0);
  return {
    newSession: newSessionHref(projectId),
    agents: recent.filter((bot) => bot.last_message).flatMap(row),
    working: bots.filter((bot) => bot.status === 'working').flatMap(row),
    needsYou: needsYou.flatMap((item) => {
      const path = needsYouHref(projectId, item);
      return path ? [{ label: item.title, path }] : [];
    }),
  };
}

/** Tells the desktop app what its Dock menu, jump list and tray show. The sidebar's own reads: no extra request. */
export function DesktopActivityFeed({ projectId }: { projectId: string }) {
  const bots = useBots(projectId);
  const needsYou = useNeedsYou(projectId);
  const activity = useMemo(
    () => JSON.stringify(desktopActivity(projectId, bots.data ?? [], needsYou.data?.items ?? [])),
    [projectId, bots.data, needsYou.data],
  );
  useEffect(() => {
    void setDesktopActivity(JSON.parse(activity) as DesktopActivity);
  }, [activity]);
  // Signed out, or no workspace open: the menus go back to the plain ones.
  useEffect(() => () => void setDesktopActivity(null), []);
  return null;
}
