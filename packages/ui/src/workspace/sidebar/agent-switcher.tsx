'use client';

import { useBots } from '@kortix/sdk/react';
import { CaretUpDownIcon, CheckIcon, PlusIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { BotMarkTile } from '../../internal/components/bot-mark';
import { useOpenNewAgent } from '../../internal/layout/project-capability-nav';
import { useCapabilityAccess } from '../../internal/layout/project-settings-nav';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink as Link, useUiPathname } from '../../providers/ui-provider';
import { agentChatHref } from '../bots/agent-sections';
import { botIdFromPath } from '../bots/bot-sidebar-list';

/**
 * The agent switcher (`?agent_switcher=1`, `kortix_v2_ux` on, no rail): the
 * header's first control names the open Agent (the `/agent/<id>` one, else
 * "Agents") in the workspace switcher's geometry. Its menu lists the Agents the
 * Agents block lists, then New agent. The workspace switcher moves to the footer.
 */
export function AgentSwitcher({ projectId }: { projectId: string }) {
  const t = useTranslations('sidebar.agentSwitcher');
  const tBot = useTranslations('botPage');
  const tRail = useTranslations('sidebar.iconRail');
  const pathname = useUiPathname();
  const { isMobile, setOpenMobile, holdPeek } = useSidebar();
  const openNewAgent = useOpenNewAgent();
  // New agent shows to the people the rail shows it to (`agent-rail.tsx`).
  const canCreate = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE).allowed === true;
  const access = useCapabilityAccess(projectId);
  const showNewAgent = !!openNewAgent && canCreate && access.settled && access.tabs.includes('agent');
  const [open, setOpen] = useState(false);
  // The Agents block's cache entry: no request of its own.
  const bots = useBots(projectId, { archived: true });
  const all = (bots.data ?? []).filter((bot) => !bot.archived_at);
  const openBotId = botIdFromPath(projectId, pathname);
  // Off an Agent route the label is the block's own name ("Agents"), never one Agent's.
  const current = openBotId ? (all.find((bot) => bot.bot_id === openBotId) ?? null) : null;
  // Only an Agent route waits for the list to name its Agent.
  const naming = !!openBotId && bots.isLoading;

  // The menu portals outside a peeking sidebar: keep the peek open while it is up.
  useEffect(() => {
    if (!open) return;
    holdPeek(true);
    return () => holdPeek(false);
  }, [open, holdPeek]);

  const close = () => {
    setOpen(false);
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              aria-label={[current?.name ?? (naming ? null : tRail('bot')), t('switch')]
                .filter(Boolean)
                .join('. ')}
              className="group/agent hover:bg-sidebar-row relative flex cursor-pointer items-center gap-2 rounded-lg px-1 [&_[data-slot=agent-mark]>svg]:size-auto!"
            >
              {current ? (
                <>
                  <BotMarkTile bot={current} tile={24} />
                  <span
                    title={current.name}
                    className="text-foreground min-w-0 flex-1 truncate text-left text-sm font-medium tracking-tight"
                  >
                    {current.name}
                  </span>
                </>
              ) : naming ? (
                <>
                  <Skeleton className="size-6 shrink-0 rounded-md py-0" />
                  <span className="min-w-0 flex-1">
                    <Skeleton className="h-3 w-24 py-0" />
                  </span>
                </>
              ) : (
                // Off an Agent route, or no Agent to name (an empty or failed list): the block's own name.
                <span className="text-foreground min-w-0 flex-1 truncate px-1 text-left text-sm font-medium tracking-tight">
                  {tRail('bot')}
                </span>
              )}
              <CaretUpDownIcon className="text-muted-foreground group-hover/agent:text-foreground size-3.5 shrink-0" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom" sideOffset={6} className="w-[16rem] space-y-0.5">
            {all.map((bot) => {
              const href = agentChatHref(projectId, bot.bot_id);
              if (!href) return null;
              const active = bot.bot_id === openBotId;
              return (
                <DropdownMenuItem key={bot.bot_id} asChild size="sm" onSelect={close}>
                  <Link href={href} prefetch aria-current={active ? 'page' : undefined}>
                    <BotMarkTile bot={bot} />
                    <span title={bot.name} className="min-w-0 flex-1 truncate text-sm font-medium">
                      {bot.name}
                    </span>
                    {active ? <CheckIcon className="text-foreground size-4 shrink-0" aria-hidden /> : null}
                  </Link>
                </DropdownMenuItem>
              );
            })}
            {openNewAgent && showNewAgent ? (
              <>
                {all.length > 0 ? <DropdownMenuSeparator /> : null}
                {/* Opens a modal from a menu: let the menu close first. */}
                <DropdownMenuItem
                  size="sm"
                  onSelect={() => {
                    close();
                    requestAnimationFrame(openNewAgent);
                  }}
                >
                  <PlusIcon />
                  {tBot('newBot')}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
