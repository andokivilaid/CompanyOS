'use client';

/**
 * In-session "My Kortix asks to give a colleague access" card, docked above
 * the composer beside `SessionApprovalPrompt`.
 *
 * My Kortix starts a colleague (a child session) with extra connectors and
 * project secrets only after a person allows that exact list. The API parks
 * the request as a session ask of kind `access`; this card shows it and
 * decides it with `{ decision: 'allow' | 'deny' }`. The decision reaches My
 * Kortix as a message, and on Allow My Kortix starts the colleague itself.
 *
 * What the card shows, so the question can be answered: who asks (My Kortix),
 * the colleague's task, each connector and each secret on its own row with
 * its kind, and the limit (only these, for this one task). Two choices: Deny
 * and Allow. One ask at a time with a `1 / 2` pager, the same chrome as
 * `SessionApprovalNotice`. Review's ask deck renders the same notice.
 *
 * Standing access an agent or a person asked for (kind `grant`) is decided
 * here too, with Review's own card (`SessionGrantNotice`), after any
 * colleague ask.
 */

import type { SessionAsk } from '@kortix/sdk';
import { listConnectors, listDiscoverConnectors } from '@kortix/sdk';
import { contract, qk, useAnswerSessionAsk } from '@kortix/sdk/react';
import { useQueries, useQuery } from '@tanstack/react-query';
import {
  CaretLeftIcon,
  CaretRightIcon,
  KeyIcon,
} from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ConnectorLogo } from '../../internal/connector-logo/connector-logo';
import {
  discoverLogoSource,
  installedConnectorLogoSource,
  resolveConnectorLogo,
  type ConnectorLogoSource,
} from '../../internal/connector-logo/connector-logo-source';
import { NEEDS_INPUT_PRIMARY_BUTTON, NeedsInputStatus } from './needs-input-status';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';

export type AccessDecision = 'allow' | 'deny';

/** The ask being decided and how: its buttons are off while the request runs. */
export interface AccessDeciding {
  askId: string;
  decision: AccessDecision;
}

/**
 * The asks on screen: the open `access` and `grant` asks, plus the one being decided.
 * `useAnswerSessionAsk` drops a decided ask from the cached list at once; the
 * card keeps it in place until the request settles, so its disabled buttons
 * stay in view. Oldest first. Pure; exported for tests.
 */
export function accessAsksOnScreen(asks: readonly SessionAsk[], deciding: SessionAsk | null): SessionAsk[] {
  const open = asks.filter((ask) => (ask.kind === 'access' && ask.access) || (ask.kind === 'grant' && ask.grant));
  if (!deciding || open.some((ask) => ask.id === deciding.id)) return open;
  return [...open, deciding].sort((a, b) => (a.asked_at < b.asked_at ? -1 : a.asked_at > b.asked_at ? 1 : 0));
}

/**
 * The connected card for one session: decides through the asks API and
 * reports the result in a toast. On a refusal the toast shows the API's own
 * text (a member who allows a connector or secret no workspace agent holds
 * gets "Only a workspace manager can allow it").
 */
export function SessionAccessPrompt({
  projectId,
  asks,
  onDockedChange,
}: {
  projectId: string;
  /** The session's open asks (`useSessionNeedsYou`); only `access` and `grant` asks render. */
  asks: readonly SessionAsk[];
  /** True while an access ask is on screen: the composer docks onto the card. */
  onDockedChange?: (docked: boolean) => void;
}) {
  const t = useTranslations('hardcodedUi.colleagueAccess');
  const tDeck = useTranslations('hardcodedUi.askDeck');
  const answer = useAnswerSessionAsk(projectId);
  const [current, setCurrent] = useState<string | null>(null);
  const [deciding, setDeciding] = useState<{ ask: SessionAsk; decision: AccessDecision } | null>(null);
  // A second click before the first settles is ignored, not sent twice.
  const decidingRef = useRef(false);

  const shown = accessAsksOnScreen(asks, deciding?.ask ?? null);
  const docked = shown.length > 0;
  useEffect(() => {
    onDockedChange?.(docked);
  }, [docked, onDockedChange]);
  useEffect(() => () => onDockedChange?.(false), [onDockedChange]);

  const decide = (ask: SessionAsk, decision: AccessDecision) => {
    if (decidingRef.current) return;
    decidingRef.current = true;
    setDeciding({ ask, decision });
    answer.mutate(
      { askId: ask.id, answer: { decision } },
      {
        onSuccess: () =>
          ask.kind === 'grant'
            ? successToast(decision === 'allow' ? tDeck('approved') : tDeck('denied'))
            : successToast(decision === 'allow' ? t('allowed') : t('denied'), {
                description: decision === 'allow' ? t('allowedDescription') : t('deniedDescription'),
              }),
        onError: (cause: unknown) =>
          errorToast(cause instanceof Error && cause.message ? cause.message : t('failed')),
        onSettled: () => {
          decidingRef.current = false;
          setDeciding(null);
        },
      },
    );
  };

  // The project's installed connectors give each requested one its own logo.
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    enabled: docked && projectId.length > 0,
    ...contract('config'),
  });
  const installedLogos = useMemo(
    () =>
      Object.fromEntries(
        (connectorsQuery.data?.connectors ?? []).map((connector) => [
          connector.slug,
          installedConnectorLogoSource(connector),
        ]),
      ),
    [connectorsQuery.data],
  );
  // A requested connector the project has no logo for (not installed yet, or
  // installed without an icon) takes the app's logo from the catalogue.
  const requested = [...new Set(shown.flatMap((ask) => ask.access?.connectors ?? []))];
  const unresolved = connectorsQuery.isSuccess
    ? requested.filter(
        (name) => resolveConnectorLogo(installedLogos[name] ?? { slug: name, nativeApp: name }).kind === 'none',
      )
    : [];
  const catalogueLogos = useQueries({
    queries: unresolved.map((name) => ({
      queryKey: ['discover-connectors', projectId, name, 'access-logo'],
      queryFn: () => listDiscoverConnectors(projectId, { q: name, limit: 5 }),
      staleTime: 5 * 60_000,
      select: (page: Awaited<ReturnType<typeof listDiscoverConnectors>>) => catalogueMatch(page.items, name),
    })),
  });
  const connectorLogos: Record<string, ConnectorLogoSource> = { ...installedLogos };
  unresolved.forEach((name, i) => {
    const found = catalogueLogos[i]?.data;
    if (found) connectorLogos[name] = found;
  });

  if (!docked) return null;
  // One card at a time: the one being decided, else colleague access, else standing access.
  const grant = deciding ? (deciding.ask.kind === 'grant' ? deciding.ask : null) : shown.some((ask) => ask.kind === 'access') ? null : shown[0]!;
  if (grant) {
    return (
      <>
        <NeedsInputStatus ask="grant" />
        <SessionGrantNotice key={grant.id} ask={grant} deciding={deciding?.decision ?? null} onDecide={(decision) => decide(grant, decision)} />
      </>
    );
  }
  return (
    <>
      <NeedsInputStatus ask="access" />
      <div className="bg-background w-full overflow-hidden rounded-xl border">
        <SessionAccessNotice
          asks={shown}
          current={deciding?.ask.id ?? current}
          deciding={deciding ? { askId: deciding.ask.id, decision: deciding.decision } : null}
          connectorLogos={connectorLogos}
          onSelect={setCurrent}
          onDecide={decide}
        />
      </div>
    </>
  );
}

/** The catalogue entry a requested connector names: its slug, or the id after the source prefix. */
function catalogueMatch(
  items: readonly { id: string; slug: string; icon: string | null; domain: string; kortix?: { app?: string | null } | null }[],
  name: string,
): ConnectorLogoSource | null {
  const key = name.toLowerCase();
  const hit = items.find((item) => item.slug.toLowerCase() === key || item.id.toLowerCase().endsWith(`:${key}`));
  return hit ? discoverLogoSource(hit) : null;
}

const ICON_BUTTON_CLASS =
  'text-muted-foreground hover:text-foreground hover:bg-muted hit-area-2 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors disabled:pointer-events-none disabled:opacity-30';

interface SessionAccessNoticeProps {
  /** Open `access` asks, oldest first. Empty: nothing renders. */
  asks: readonly SessionAsk[];
  /** The ask on screen. Null, or one no longer listed, shows the first. */
  current: string | null;
  /** The ask whose decision is in flight: every button is off. */
  deciding: AccessDeciding | null;
  /** Logo sources by connector slug; a slug not listed gets a logo from its name. */
  connectorLogos?: Readonly<Record<string, ConnectorLogoSource>>;
  onSelect: (askId: string) => void;
  onDecide: (ask: SessionAsk, decision: AccessDecision) => void;
}

/**
 * The card itself: no data fetching, no mutation, so every state renders in a
 * test. The headline and the task, each connector and secret on a row, then
 * the limit beside Deny and Allow.
 */
export function SessionAccessNotice({
  asks,
  current,
  deciding,
  connectorLogos,
  onSelect,
  onDecide,
}: SessionAccessNoticeProps) {
  const t = useTranslations('hardcodedUi.colleagueAccess');
  const tCommon = useTranslations('common');
  const open = asks.filter((ask) => ask.kind === 'access' && ask.access);
  if (open.length === 0) return null;

  const index = Math.max(
    0,
    open.findIndex((ask) => ask.id === current),
  );
  const ask = open[index];
  const access = ask.access!;
  const total = open.length;
  const busy = deciding !== null;
  const items = [
    ...access.connectors.map((name) => ({ name, kind: 'connector' as const })),
    ...access.secrets.map((name) => ({ name, kind: 'secret' as const })),
  ];

  return (
    // `w-full`: a host's flex column would otherwise size the card to its content.
    <div className="w-full wrap-anywhere">
      <div className="bg-muted/50 flex items-start gap-3 py-2.5 pr-2 pl-4">
        <div className="min-w-0 flex-1">
          <p className="text-foreground text-sm font-medium">{t('headline')}</p>
          <p className="text-muted-foreground text-xs">
            {t('task')} <span className="text-foreground">{access.colleague}</span>
          </p>
        </div>
        {total > 1 && (
          <div className="text-muted-foreground flex shrink-0 items-center text-xs tabular-nums">
            <button
              type="button"
              onClick={() => onSelect(open[index - 1].id)}
              disabled={index === 0 || busy}
              aria-label={tCommon('back')}
              className={ICON_BUTTON_CLASS}
            >
              <CaretLeftIcon className="size-3.5" />
            </button>
            <span className="px-0.5">
              {index + 1} / {total}
            </span>
            <button
              type="button"
              onClick={() => onSelect(open[index + 1].id)}
              disabled={index === total - 1 || busy}
              aria-label={tCommon('next')}
              className={ICON_BUTTON_CLASS}
            >
              <CaretRightIcon className="size-3.5" />
            </button>
          </div>
        )}
      </div>

      {items.length > 0 ? (
        <ul key={ask.id} className="divide-border border-border max-h-[min(50vh,22rem)] divide-y overflow-y-auto border-t">
          {items.map((item) => (
            <li key={`${item.kind}:${item.name}`} className="flex min-w-0 items-center gap-3 px-4 py-2 text-sm">
              {item.kind === 'connector' ? (
                <ConnectorLogo
                  source={connectorLogos?.[item.name] ?? { slug: item.name, nativeApp: item.name }}
                  size="xs"
                  bare
                  className="size-4"
                />
              ) : (
                <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
                  <KeyIcon className="text-muted-foreground size-4" />
                </span>
              )}
              <code className="text-foreground min-w-0 flex-1 truncate font-mono text-xs" title={item.name}>
                {item.name}
              </code>
              <span className="text-muted-foreground shrink-0 text-xs">
                {item.kind === 'connector' ? t('connector') : t('secret')}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="border-border flex flex-wrap items-center gap-2 border-t py-2 pr-2 pl-4">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs text-pretty">{t('onlyThis')}</p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onDecide(ask, 'deny')}>
            {deciding?.askId === ask.id && deciding.decision === 'deny' ? (
              <Loading className="size-4 shrink-0" />
            ) : null}
            {t('deny')}
          </Button>
          <Button
            type="button"
            className={NEEDS_INPUT_PRIMARY_BUTTON}
            disabled={busy}
            onClick={() => onDecide(ask, 'allow')}
          >
            {deciding?.askId === ask.id && deciding.decision === 'allow' ? (
              <Loading className="size-4 shrink-0" />
            ) : null}
            {t('allow')}
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Standing access an agent or a person asked for: what it opens, why, and
 * Deny or Approve. Approve grants it with your own authority. Review's ask
 * deck, the session and the Agent's chat draw this one card. No data
 * fetching, no mutation.
 */
export function SessionGrantNotice({
  ask,
  deciding = null,
  shortcuts = false,
  onDecide,
}: {
  ask: SessionAsk;
  /** The decision in flight: both buttons are off. */
  deciding?: AccessDecision | null;
  /** The host answers the N and Y keys (Review's deck). */
  shortcuts?: boolean;
  onDecide: (decision: AccessDecision) => void;
}) {
  const t = useTranslations('hardcodedUi.askDeck');
  return (
    <div className="bg-background border-border flex w-full flex-col gap-3 rounded-xl border p-4 wrap-anywhere">
      <div className="flex items-start gap-2">
        <KeyIcon className="text-muted-foreground mt-0.5 size-4 shrink-0" />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-foreground text-sm font-medium">{ask.title}</p>
          {ask.grant?.reason ? <p className="text-muted-foreground text-sm">{ask.grant.reason}</p> : null}
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={deciding !== null} onClick={() => onDecide('deny')}>
          {deciding === 'deny' ? <Loading className="size-4 shrink-0" /> : null}
          {t('deny')}
          {shortcuts ? <Kbd className="ml-1">N</Kbd> : null}
        </Button>
        <Button type="button" className={NEEDS_INPUT_PRIMARY_BUTTON} disabled={deciding !== null} onClick={() => onDecide('allow')}>
          {deciding === 'allow' ? <Loading className="size-4 shrink-0" /> : null}
          {t('approve')}
          {shortcuts ? <Kbd className="ml-1">Y</Kbd> : null}
        </Button>
      </div>
    </div>
  );
}
