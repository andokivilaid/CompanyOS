/**
 * The connect cards of a reply (`ConnectApps`): one row per app, with its logo,
 * its live status and one action. The agent names the apps; status and action
 * come from the workspace (`resolveConnectApp`, the rules web uses), so a card
 * never holds a link. A chat with no hand-off mounted shows the apps alone.
 */
import { useContext, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { resolveConnectApp, type AdminConnector } from '@kortix/sdk';
import { qk, useWorkspaceModels } from '@kortix/sdk/react';
import type { GenuiComponentProps } from '@kortix/sdk/genui/react';

import { AiPlanIcon } from '@/components/icons/ai-plan-icon';
import { ConnectorAppMark } from '@/components/session/connector-handshake';
import {
  ConnectorHandoffContext,
  type ConnectorHandoffApi,
} from '@/components/session/tool/shared/connector-handoff-context';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { CheckIcon } from '@/lib/icons';
import { KORTIX_WEB_URL } from '@/lib/kortix-web';
import { projectKeys, useConnectors } from '@/lib/projects/hooks';
import { projectConnectorSearchWebUrl, projectConnectorWebUrl } from '@/lib/projects/web-project-links';
import { projectModelsWebUrl } from '@/lib/session/connect-model';
import { openBrowserUntilClosed } from '@/lib/utils/open-browser';
import { BUTTON_LABEL_MAX_FONT_SCALE } from '@/lib/ui/font-scale';

import { kids } from './layout';

const MARK = 36;
/** The provider a person's own plan runs under. */
const PLAN_PROVIDER = { anthropic: 'claude-agent', openai: 'codex' } as const;

interface App {
  app: string;
  name: string;
  note?: string;
  owner: 'me' | 'project';
}
type Handoff = ConnectorHandoffApi & { projectId: string };

export function GenuiConnectApps({ props, streaming }: GenuiComponentProps) {
  const handoff = useContext(ConnectorHandoffContext);
  const live = !streaming && handoff?.projectId ? (handoff as Handoff) : null;
  return (
    <View className="rounded-2xl bg-card px-4 py-1.5">
      {kids(props.apps).filter((node) => !node.partial).map((node) => {
        const app: App = {
          app: String(node.props.app ?? ''),
          name: String(node.props.name ?? ''),
          note: node.props.note ? String(node.props.note) : undefined,
          owner: node.props.owner === 'workspace' ? 'project' : 'me',
        };
        return live ? (
          <LiveRow key={node.id} app={app} handoff={live} />
        ) : (
          <Row key={node.id} app={app} connector={null} />
        );
      })}
    </View>
  );
}

function AppMark({ app, connector }: { app: App; connector: AdminConnector | null }) {
  const target = resolveConnectApp(app.app, connector ? [connector] : null);
  if (target.kind === 'model') return <AiPlanIcon provider={target.provider} size={MARK} />;
  const iconUrl = connector?.iconUrl ?? `https://logos.composio.dev/api/${encodeURIComponent(target.slug.replace(/-/g, ''))}`;
  return <ConnectorAppMark name={app.name} iconUrl={iconUrl} size={MARK} radius={8} />;
}

function Row({ app, connector, detail, connected, children }: { app: App; connector: AdminConnector | null; detail?: string; connected?: boolean; children?: ReactNode }) {
  const { t } = useTranslation();
  const line = detail ?? app.note;
  return (
    <View className="min-h-14 flex-row items-center gap-3 py-2">
      <AppMark app={app} connector={connector} />
      <View className="min-w-0 flex-1">
        <Text numberOfLines={2} className="font-medium">{app.name}</Text>
        {line ? <Text variant="muted">{line}</Text> : null}
      </View>
      {connected ? (
        <View className="flex-row items-center gap-1.5">
          <Icon as={CheckIcon} size={16} className="text-kortix-green" />
          {/* Sized like the button it stands in for, so it never pushes the app's name out. */}
          <Text variant="muted" maxFontSizeMultiplier={BUTTON_LABEL_MAX_FONT_SCALE.sm}>{t('genui.connected', { defaultValue: 'Connected' })}</Text>
        </View>
      ) : (
        children
      )}
    </View>
  );
}

function LiveRow({ app, handoff }: { app: App; handoff: Handoff }) {
  const { data, isPending } = useConnectors(handoff.projectId);
  const target = resolveConnectApp(app.app, data?.connectors);
  if (isPending) return <Row app={app} connector={null} />;
  if (target.kind === 'model') return <PlanRow app={app} projectId={handoff.projectId} provider={target.provider} />;
  return <ConnectorRow app={app} handoff={handoff} target={target} />;
}

/** The plan is signed in on the web Models page; the list refreshes on the way back. */
function PlanRow({ app, projectId, provider }: { app: App; projectId: string; provider: 'anthropic' | 'openai' }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const plan = PLAN_PROVIDER[provider];
  const connected = useWorkspaceModels(projectId).some(
    (model) => (model.providerID === plan || model.provider === plan) && model.enabled !== false && model.available !== false,
  );
  const open = async () => {
    // No return link: that page goes straight back once ANY model works, before this plan is signed in.
    await openBrowserUntilClosed(projectModelsWebUrl(KORTIX_WEB_URL, projectId)).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: qk.project.modelPicker(projectId) });
  };
  return (
    <Row app={app} connector={null} connected={connected}>
      <Action app={app} label={t('genui.connect', { defaultValue: 'Connect' })} onPress={() => void open()} />
    </Row>
  );
}

function ConnectorRow({ app, handoff, target }: { app: App; handoff: Handoff; target: Extract<ReturnType<typeof resolveConnectApp>, { kind: 'connector' }> }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { projectId, sessionId } = handoff;
  const { slug, state, connector } = target;
  const openPage = async (url: string) => {
    await openBrowserUntilClosed(url).catch(() => {});
    void queryClient.invalidateQueries({ queryKey: projectKeys.connectors(projectId) });
  };
  const connect = () =>
    handoff.requestConnect({ projectId, slug, label: app.name, logoUri: connector?.iconUrl, owner: app.owner, sessionId });
  const action =
    state === 'missing' ? (
      <Action app={app} label={t('genui.connectAdd', { defaultValue: 'Add' })} onPress={() => void openPage(projectConnectorSearchWebUrl(KORTIX_WEB_URL, projectId, app.name))} />
    ) : state === 'setup' ? (
      <Action app={app} label={t('genui.connectSetUp', { defaultValue: 'Set up' })} onPress={() => void openPage(projectConnectorWebUrl(KORTIX_WEB_URL, projectId, slug, { add: true }))} />
    ) : state === 'error' ? (
      <Action app={app} label={t('genui.connectFix', { defaultValue: 'Fix' })} onPress={() => void openPage(projectConnectorWebUrl(KORTIX_WEB_URL, projectId, slug))} />
    ) : (
      <Action app={app} label={t('genui.connect', { defaultValue: 'Connect' })} onPress={connect} />
    );
  return (
    <Row
      app={app}
      connector={connector}
      connected={state === 'connected'}
      detail={state === 'error' ? t('genui.connectNeedsFix', { defaultValue: 'Something is wrong with this connector.' }) : undefined}>
      {action}
    </Row>
  );
}

function Action({ app, label, onPress }: { app: App; label: string; onPress: () => void }) {
  return (
    <Button size="sm" variant="secondary" hitSlop={4} accessibilityLabel={`${label} ${app.name}`} onPress={onPress}>
      <Text>{label}</Text>
    </Button>
  );
}
