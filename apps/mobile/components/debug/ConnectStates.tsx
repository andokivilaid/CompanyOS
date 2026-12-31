/**
 * Every state of the three connect cards a chat can show, drawn by the cards
 * themselves over synthetic data. Connect opens the real hand-off sheet.
 */
import { useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import type { SheetRef } from '@/components/kortix/sheet';
import { GenuiConnectApps } from '@/components/genui/components/connect-apps';
import { ConnectorAuthSheet } from '@/components/session/ConnectorAuthSheet';
import {
  ConnectorHandoffContext,
  type ConnectorHandoffRequest,
} from '@/components/session/tool/shared/connector-handoff-context';
import { ConnectorConnectRow } from '@/components/session/tool/tools/connector-connect-row';
import { SetupLinkCard } from '@/components/session/turn/setup-link-card';
import { projectKeys } from '@/lib/projects/hooks';

const PROJECT = 'demo-project';
const LINK = 'https://kortix.example.test/connect';
const logo = (slug: string) => `https://logos.composio.dev/api/${slug}`;

const CONNECTORS = [
  { slug: 'gmail', name: 'Gmail', provider: 'composio', state: 'needs_account', status: 'needs_auth', secretSet: false, iconUrl: logo('gmail') },
  { slug: 'notion', name: 'Notion', provider: 'composio', state: 'connected', status: 'active', secretSet: true, iconUrl: logo('notion') },
  { slug: 'weather', name: 'Weather API', provider: 'openapi', state: 'needs_account', status: 'needs_auth', secretSet: false, iconUrl: null },
  { slug: 'linear', name: 'Linear', provider: 'composio', state: 'error', status: 'error', secretSet: true, iconUrl: logo('linear') },
];

const link = (slug: string, name: string, connected: boolean) => ({
  project_id: PROJECT,
  project_name: 'Demo Workspace',
  slug,
  app: slug,
  name,
  icon_url: logo(slug),
  connected,
});

const app = (slug: string, name: string, note?: string) => ({
  id: slug,
  type: 'ConnectApp',
  partial: false,
  props: { app: slug, name, note },
});
const APPS = [
  app('gmail', 'Gmail', 'Read the invoices you were sent'),
  app('notion', 'Notion'),
  app('weather', 'Weather API'),
  app('linear', 'Linear'),
  app('canva', 'Canva', 'Not in this workspace yet'),
];
type AppsProps = React.ComponentProps<typeof GenuiConnectApps>;

/** Seeded answers only: nothing here is asked of the server. */
function demoClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client.setQueryData(projectKeys.connectors(PROJECT), { connectors: CONNECTORS });
  client.setQueryData(['setup-link', 'connector', 'demo-waiting'], link('gmail', 'Gmail', false));
  client.setQueryData(['setup-link', 'connector', 'demo-done'], link('googlecalendar', 'Google Calendar', true));
  return client;
}

export function ConnectStates({
  state: State,
}: {
  state: (props: { name: string; children: React.ReactNode }) => React.ReactNode;
}) {
  const [client] = useState(demoClient);
  const sheet = useRef<SheetRef>(null);
  const [request, setRequest] = useState<ConnectorHandoffRequest | null>(null);
  const handoff = useMemo(
    () => ({
      projectId: PROJECT,
      sessionId: null,
      requestConnect: (next: ConnectorHandoffRequest) => {
        setRequest(next);
        sheet.current?.open();
      },
    }),
    [],
  );
  return (
    <QueryClientProvider client={client}>
      <ConnectorHandoffContext.Provider value={handoff}>
        <State name="Apps the agent asks for">
          <GenuiConnectApps {...({ props: { apps: APPS }, streaming: false } as unknown as AppsProps)} />
        </State>
        <State name="A connect link: writing, waiting, connected">
          <View style={{ gap: 10 }}>
            <SetupLinkCard kind="connector" token={null} href={null} label="Gmail" />
            <SetupLinkCard kind="connector" token="demo-waiting" href={`${LINK}/demo-waiting`} label="Gmail" />
            <SetupLinkCard kind="connector" token="demo-done" href={`${LINK}/demo-done`} label="Google Calendar" />
          </View>
        </State>
        <State name="A secret the agent needs">
          <SetupLinkCard kind="secret" token="demo-secret" href={`${LINK}/demo-secret`} label="Weather API key" />
        </State>
        <State name="A tool that needs an app: not connected, connected">
          <View style={{ gap: 10 }}>
            <ConnectorConnectRow slug="gmail" label="Gmail" fallbackConnectUrl={`${LINK}/demo-waiting`} />
            <ConnectorConnectRow slug="notion" label="Notion" fallbackConnectUrl={`${LINK}/demo-done`} />
          </View>
        </State>
        <ConnectorAuthSheet ref={sheet} request={request} />
      </ConnectorHandoffContext.Provider>
    </QueryClientProvider>
  );
}
