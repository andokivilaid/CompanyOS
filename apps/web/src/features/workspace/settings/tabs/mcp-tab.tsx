'use client';

/**
 * Settings › MCP: the page form of `ConnectMcpModal` (KRTX-1997). The modal is
 * reachable only from a dismissible sidebar promo; this page always is.
 *
 * Same facts as the modal, from the same source: the one MCP URL per person
 * (`mcpUrl`), and one row per client with its own one-click action (`CLIENTS`,
 * `ClientAction`). Below them, the MCP clients this person already approved —
 * the same `ConnectedApps` list the Personal access keys pane shows, where it
 * answers "did it work?".
 */

import { useState, type ReactNode } from 'react';

import { SettingsRow, SettingsRowGroup } from '@kortix/ui/settings-row';
import { SettingsSubsectionHeader } from '@kortix/ui/settings-subsection-header';
import { Button } from '@kortix/ui/button';
import { Copy } from '@kortix/ui/icons';
import { SolidCheckIcon } from '@kortix/ui/internal/icons/solid-check-icon';
import { CLIENTS, ClientAction, mcpUrl, type Client } from '@kortix/ui/internal/layout/connect-mcp-modal';
import { useCopy } from '@kortix/ui/internal/hooks/use-copy';
import { useLocale, useTranslations } from '@/i18n/use-translations';
import { getEnv } from '@/lib/env-config';

import { SettingsTabHeader } from '@kortix/ui/customize/settings/settings-tab-header';
import { ConnectedApps } from '@kortix/ui/customize/settings/tabs/connected-apps';
import { localizedRelativeTime } from '@kortix/ui/customize/settings/tabs/tokens-tab';

export function McpTab() {
  const t = useTranslations('settings.mcp');
  const tConnect = useTranslations('connectMcp');
  const locale = useLocale();
  const [renderedAt] = useState(() => Date.now());
  // The button itself confirms the copy; no toast.
  const { copy, copied } = useCopy({ toast: false });
  const url = mcpUrl(getEnv().BACKEND_URL);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-8">
      <SettingsTabHeader tab="mcp" hideDescription actionInTabs />

      {/* Two ways in: apps that take the address, then coding tools that Kortix sets up with one action. */}
      <section className="space-y-3">
        <SettingsSubsectionHeader title={t('pasteTitle')} />
        <SettingsRowGroup>
          <SettingsRow label={t('urlLabel')} description={<span className="font-mono break-all">{url}</span>}>
            <Button type="button" className="gap-1.5" onClick={() => copy(url)}>
              {copied ? <SolidCheckIcon /> : <Copy />}
              {copied ? tConnect('copied') : tConnect('copyUrl')}
            </Button>
          </SettingsRow>
          {CLIENTS.filter((client) => client.action.kind === 'url').map((client) => (
            <ClientRow key={client.id} client={client} hint={t(`paste.${client.id}` as never)} />
          ))}
        </SettingsRowGroup>
      </section>

      <section className="space-y-3">
        <SettingsSubsectionHeader title={t('toolsTitle')} />
        <SettingsRowGroup>
          {CLIENTS.filter((client) => client.action.kind !== 'url').map((client) => (
            <ClientRow
              key={client.id}
              client={client}
              hint={tConnect(`via.${client.id}`)}
              action={<ClientAction client={client} url={url} />}
            />
          ))}
        </SettingsRowGroup>
      </section>

      <ConnectedApps hideEmpty relativeTime={(iso) => localizedRelativeTime(iso, locale, renderedAt)} />
    </div>
  );
}

/** One client: its mark, its name and where the address goes or what one click does. */
function ClientRow({ client, hint, action }: { client: Client; hint: string; action?: ReactNode }) {
  const t = useTranslations('connectMcp');
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className="bg-muted flex size-9 shrink-0 items-center justify-center rounded-md">
        <client.Logo className="size-5" />
      </span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium">{client.name ?? t('anyClient')}</p>
        <p className="text-muted-foreground text-xs text-pretty">{hint}</p>
      </div>
      {action}
    </div>
  );
}
