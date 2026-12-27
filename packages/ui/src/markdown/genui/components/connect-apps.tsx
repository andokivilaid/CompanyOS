'use client';

/**
 * The connect cards of a reply (`ConnectApps`): one row per app, with its own
 * logo, its live status and one action. The agent names the apps; status and
 * action come from the workspace (`resolveConnectApp`), so a card never holds a
 * link and never keeps a stale status.
 *
 * It works wherever a reply renders: the session page, and an Agent's chat,
 * where the post's own session (`PostedFileOwnerContext`) is the one to tell.
 * Without a workspace around it (a shared page, another host) the rows show the
 * apps with no action.
 */

import {
  connectorConnect,
  connectorFinalize,
  listConnectors,
  resolveConnectApp,
  type AdminConnector,
} from '@kortix/sdk';
import { contract, FRESHNESS, qk, useWorkspaceModels } from '@kortix/sdk/react';
import { CheckIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useContext, useState, type ReactNode } from 'react';

import {
  connectorHref,
  connectorsHref,
  withConnectorSearch,
} from '../../../customize/connectors/connector-routes';
import { useTranslations } from '../../../i18n';
import { ConnectorLogo } from '../../../internal/connector-logo/connector-logo';
import { installedConnectorLogoSource } from '../../../internal/connector-logo/connector-logo-source';
import { runConnectLinkFlow } from '../../../internal/hooks/connectors/use-connect-link';
import { ClaudeCode } from '../../../internal/icons/claude-code';
import { ProviderLogo } from '../../../internal/lib/provider-branding';
import { PostedFileOwnerContext } from '../../../internal/stores/file-preview-store';
import { Button } from '../../../primitives/button';
import Loading from '../../../primitives/loading';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast } from '../../../primitives/toast';
import { useSessionIds } from '../../../providers/session-ids';
import { UiLink as Link, useUiRouter } from '../../../providers/ui-provider';
import { isRunnableModel } from '../../../session/models/model-availability';
import { useModelConnectionGate } from '../../../session/models/use-model-connection-gate';
import type { GenuiComponentProps, GenuiNode } from '../sdk';

interface App {
  app: string;
  name: string;
  note?: string;
  owner: 'me' | 'project';
}

const appOf = (node: GenuiNode): App => ({
  app: String(node.props.app ?? ''),
  name: String(node.props.name ?? ''),
  note: node.props.note ? String(node.props.note) : undefined,
  owner: node.props.owner === 'workspace' ? 'project' : 'me',
});

export function GenuiConnectApps({ props, streaming }: GenuiComponentProps) {
  const { projectId, sessionId } = useSessionIds();
  const posted = useContext(PostedFileOwnerContext);
  const workspace = posted?.projectId ?? projectId;
  const nodes = (Array.isArray(props.apps) ? (props.apps as GenuiNode[]) : []).filter((node) => !node.partial);
  return (
    <ul className="border-border divide-border flex flex-col divide-y overflow-hidden rounded-2xl border" data-testid="connect-apps">
      {nodes.map((node) =>
        workspace && !streaming ? (
          <LiveRow key={node.id} app={appOf(node)} projectId={workspace} sessionId={posted?.sessionId ?? sessionId} />
        ) : (
          <Row key={node.id} app={appOf(node)} mark={<AppMark app={appOf(node).app} connector={null} />} />
        ),
      )}
    </ul>
  );
}

/** The app's own logo, bare: the workspace's connector icon, else the catalogue's, else the AI plan's mark. */
function AppMark({ app, connector }: { app: string; connector: AdminConnector | null }) {
  const target = resolveConnectApp(app, connector ? [connector] : null);
  if (target.kind === 'model') {
    return target.provider === 'anthropic' ? (
      <ClaudeCode className="size-8 shrink-0" />
    ) : (
      <ProviderLogo providerID="openai" size="xs" className="size-8 [&_img]:size-8" />
    );
  }
  const source = connector ? installedConnectorLogoSource(connector) : { slug: target.slug };
  return (
    <ConnectorLogo
      source={{ ...source, icon: source.icon ?? `https://logos.composio.dev/api/${encodeURIComponent(target.slug.replace(/-/g, ''))}` }}
      size="md"
      bare
    />
  );
}

function Row({ app, mark, detail, connected, children }: { app: App; mark: ReactNode; detail?: string; connected?: boolean; children?: ReactNode }) {
  const t = useTranslations('connectSignIn');
  const line = detail ?? app.note;
  return (
    <li className="flex min-h-14 min-w-0 items-center gap-3 px-4 py-2.5" data-testid="connect-app" data-connected={connected || undefined}>
      {mark}
      <div className="min-w-0 flex-1">
        <p className="text-foreground truncate text-sm font-medium">{app.name}</p>
        {line ? <p className="text-muted-foreground text-xs text-pretty">{line}</p> : null}
      </div>
      {connected ? (
        <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          <CheckIcon weight="bold" className="text-kortix-green size-4" aria-hidden />
          {t('connected')}
        </span>
      ) : (
        children
      )}
    </li>
  );
}

function LiveRow({ app, projectId, sessionId }: { app: App; projectId: string; sessionId?: string }) {
  // The Connectors page's own cache entry, so an account added anywhere shows here. A member who
  // may not read the list gets an error: the row then offers the sign-in, which every member may start.
  const query = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
    retry: false,
  });
  const target = resolveConnectApp(app.app, query.data?.connectors);
  if (query.isPending) {
    return (
      <Row app={app} mark={<AppMark app={app.app} connector={null} />}>
        <Skeleton className="h-8 w-20 shrink-0 rounded-lg" />
      </Row>
    );
  }
  if (target.kind === 'model') return <PlanRow app={app} projectId={projectId} provider={target.provider} />;
  return <ConnectorRow app={app} projectId={projectId} sessionId={sessionId} target={target} />;
}

/** Providers a person's own plan runs under (`SUBSCRIPTION_ROW` maps the same ids to their rows). */
const PLAN_PROVIDER = { anthropic: 'claude-agent', openai: 'codex' } as const;

function PlanRow({ app, projectId, provider }: { app: App; projectId: string; provider: 'anthropic' | 'openai' }) {
  const t = useTranslations('connectSignIn');
  const { canConnectProvider, openConnectProvider, modal } = useModelConnectionGate(undefined, { projectId });
  const plan = PLAN_PROVIDER[provider];
  const connected = useWorkspaceModels(projectId).some(
    (model) => (model.providerID === plan || model.provider === plan) && isRunnableModel(model),
  );
  return (
    <>
      <Row app={app} mark={<AppMark app={provider} connector={null} />} connected={connected}>
        {canConnectProvider ? (
          <Button type="button" variant="outline" className="shrink-0" aria-label={t('cardTitle', { app: app.name })} onClick={() => openConnectProvider('providers', provider)}>
            {t('connect')}
          </Button>
        ) : null}
      </Row>
      {modal}
    </>
  );
}

/** The connector takes a key: its own page asks for it, and no window opens. */
class NeedsKey extends Error {}

function ConnectorRow({
  app,
  projectId,
  sessionId,
  target,
}: {
  app: App;
  projectId: string;
  sessionId?: string;
  target: Extract<ReturnType<typeof resolveConnectApp>, { kind: 'connector' }>;
}) {
  const t = useTranslations('connectSignIn');
  const router = useUiRouter();
  const queryClient = useQueryClient();
  const [waiting, setWaiting] = useState(false);
  // A member who may not read the connector list still sees that their own sign-in worked.
  const [signedIn, setSignedIn] = useState(false);
  const { slug, state, connector } = target;
  const setupHref = connectorHref(projectId, slug, { addAccount: true });

  const connect = async () => {
    setWaiting(true);
    let connectionId: string | undefined;
    try {
      await runConnectLinkFlow(
        async () => {
          const started = await connectorConnect(projectId, slug, { owner: app.owner, sessionId });
          if (started.needsCredential) throw new NeedsKey();
          connectionId = started.connectionId;
          return started;
        },
        () => connectorFinalize(projectId, slug, { owner: app.owner, connectionId }),
      );
      setSignedIn(true);
    } catch (error) {
      if (error instanceof NeedsKey) router.push(setupHref);
      else errorToast(error instanceof Error && error.message ? error.message : t('cardFailed', { app: app.name }));
    } finally {
      setWaiting(false);
      void queryClient.invalidateQueries({ queryKey: qk.project.connectors(projectId) });
    }
  };

  const link = (href: string, label: string, name: string) => (
    <Button asChild variant="outline" className="shrink-0">
      <Link href={href} aria-label={name}>
        {label}
      </Link>
    </Button>
  );
  const action =
    state === 'missing' ? (
      link(browseHref(projectId, app.name), t('add'), t('addApp', { app: app.name }))
    ) : state === 'setup' ? (
      link(setupHref, t('setUp'), t('setUpApp', { app: app.name }))
    ) : state === 'error' ? (
      link(connectorHref(projectId, slug), t('fix'), t('fixApp', { app: app.name }))
    ) : (
      <Button type="button" variant="outline" className="shrink-0" disabled={waiting} aria-label={t('cardTitle', { app: app.name })} onClick={() => void connect()}>
        {waiting ? <Loading className="size-4 shrink-0" /> : null}
        {t('connect')}
      </Button>
    );

  return (
    <Row
      app={app}
      mark={<AppMark app={slug} connector={connector} />}
      connected={state === 'connected' || signedIn}
      detail={waiting ? t('signingIn', { app: app.name }) : state === 'error' ? t('needsFix') : undefined}
    >
      {action}
    </Row>
  );
}

/** The catalogue, searching for the app the workspace does not have yet. */
function browseHref(projectId: string, name: string): string {
  return `${connectorsHref(projectId)}?${withConnectorSearch(new URLSearchParams({ scope: 'all' }), name)}`;
}
