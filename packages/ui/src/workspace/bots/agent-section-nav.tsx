"use client";

/**
 * The open Agent's sections, under its row in the sidebar (`kortix_v2_ux`):
 * Triggers, Folders, Connections. Each opens that row of the agent settings
 * dialog over the chat, with the dialog's own name and icon. Only the rows the
 * viewer may open (`useAgentSections`). The Agent's row itself is its chat.
 */

import type { Bot } from "@kortix/sdk";
import {
  HardDriveIcon,
  PlugsConnectedIcon,
  TimerIcon,
  type Icon,
} from "@phosphor-icons/react";

import { useTranslations } from "../../i18n";
import { HoverPrefetchLink } from "../../internal/components/hover-prefetch-link";
import {
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useOptionalSidebar,
} from "../../primitives/sidebar";
import { useFeatureFlag, useProjectAccountId } from "@kortix/sdk/react";
import { useMemo } from "react";
import { agentEditorMode, agentEditorRows } from "../../customize/agents/agent-tabs";
import { agentConfigCanWrite, useAgentConfig } from "../../internal/hooks/projects/use-agent-config";
import { PROJECT_ACTIONS } from "../../internal/lib/project-actions";
import { useProjectCan } from "../../internal/lib/use-project-can";
import {
  AGENT_SECTION_ROW,
  type AgentSection,
  agentSectionsFor,
  agentSettingsHref,
} from "./agent-sections";

/**
 * The sections a viewer gets for one Agent, for the sidebar: the editor rows
 * the viewer may open. A manifest that cannot be written (`editable` false)
 * lists no Connections, so the sidebar never offers a row that opens empty.
 */
function useAgentSections(projectId: string, bot: Bot | null): AgentSection[] {
  const accountId = useProjectAccountId(projectId);
  const agentWriteCan = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId });
  const agentWrite = agentWriteCan.allowed === true;
  // The agent page's rule (`agent-page.tsx`): with `path_access` on, a level on the agent's file decides.
  // The read shares the settings dialog's cache entry.
  const configQuery = useAgentConfig(projectId, bot?.bot_id);
  const canWrite = agentConfigCanWrite(configQuery.data, agentWrite);
  const editable = configQuery.data?.editable === true;
  const drives = useFeatureFlag(projectId, "drives");
  const drivesOn = drives.enabled === true;
  // No rows until every answer is in: the list never grows from two rows to three.
  const pending = configQuery.isPending || agentWriteCan.isLoading || drives.isLoading;
  return useMemo(() => {
    // The rows open the settings dialog, which only a person who may configure the Agent opens (`BotView`).
    if (!bot || pending || !bot.access.configure) return [];
    const rows = agentEditorRows({
      mode: agentEditorMode({ canWriteConfig: canWrite && editable, bot }),
      isBot: true,
      builtin: !!bot.builtin,
      drivesOn,
      capabilities: true,
      simple: true,
    });
    return agentSectionsFor(rows);
  }, [bot, pending, canWrite, editable, drivesOn]);
}

/** The settings dialog's icon for each row (`ROW_ICON` in `agent-editor.tsx`). */
const SECTION_ICON: Record<AgentSection, Icon> = {
  automations: TimerIcon,
  knowledge: HardDriveIcon,
  connections: PlugsConnectedIcon,
};

export function AgentSectionRows({
  projectId,
  bot,
}: {
  projectId: string;
  bot: Bot;
}) {
  const t = useTranslations("botPage.sections");
  const tRow = useTranslations("agentSettings.nav.rows");
  const sidebar = useOptionalSidebar();
  const sections = useAgentSections(projectId, bot);
  if (sections.length === 0) return null;
  // A list item of the Agents list, holding the sub-list: a `ul` cannot sit beside the rows' `li`s.
  return (
    <SidebarMenuItem>
      <SidebarMenuSub aria-label={t("label", { name: bot.name })}>
        {sections.map((section) => {
          const row = AGENT_SECTION_ROW[section];
          const href = agentSettingsHref(projectId, bot.bot_id, row);
          if (!href) return null;
          const Glyph = SECTION_ICON[section];
          return (
            <SidebarMenuSubItem key={section}>
              <SidebarMenuSubButton asChild className="select-none">
                <HoverPrefetchLink
                  href={href}
                  prefetch
                  onClick={() => {
                    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
                  }}
                >
                  <Glyph aria-hidden />
                  <span>{tRow(row)}</span>
                </HoverPrefetchLink>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          );
        })}
      </SidebarMenuSub>
    </SidebarMenuItem>
  );
}
