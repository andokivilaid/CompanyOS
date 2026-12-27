'use client';

import { Button } from '../../primitives/button';
import { Checkbox, CHECKBOX_LIST_ROW } from '../../primitives/checkbox';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription} from '../../primitives/alert';
import Loading from '../../primitives/loading';
import { type ReactNode, useState } from 'react';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { cn } from '../../lib/utils';
import { ArrowCounterClockwiseIcon as ArrowCounterClockwise, CaretRightIcon } from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';

import { type SessionScopeDraft, type SessionScopeSelectionCatalog } from './session-scope-model';

export interface SessionScopeEditorProps {
  draft: SessionScopeDraft;
  catalog: SessionScopeSelectionCatalog;
  disabled?: boolean;
  /** The catalog has not answered yet; nothing is known to be unavailable. */
  loading?: boolean;
  onChange: (draft: SessionScopeDraft) => void;
}

/**
 * Flag `kortix_v2_ux`: the secrets list splits into what the Agent reaches on
 * its own and what the person adds for this chat. `myKortix` adds one line
 * while the secrets are not narrowed: My Kortix already works as them.
 */
export interface SessionSecretsLayers {
  myKortix: boolean;
}

export function setAllSessionSecrets(
  draft: SessionScopeDraft,
  allowAll: boolean,
): SessionScopeDraft {
  return {
    ...draft,
    secrets: allowAll ? null : [],
  };
}

export function toggleSessionSecret(
  draft: SessionScopeDraft,
  catalog: SessionScopeSelectionCatalog,
  identifier: string,
  allowed: boolean,
): SessionScopeDraft {
  if (catalog.secrets.status !== 'ready') return draft;

  if (draft.secrets === null) {
    // The default is the agent's grant: every granted secret, none of the
    // viewer's own (AD97). Ticking an own secret lists the grant plus it.
    const own = catalog.secrets.items.some((secret) => secret.identifier === identifier && secret.own);
    if (allowed && !own) return draft;
    const secrets: string[] = [];
    for (const secret of catalog.secrets.items) {
      if (!secret.own && secret.identifier !== identifier) secrets.push(secret.identifier);
    }
    if (allowed) secrets.push(identifier);
    return {
      ...draft,
      secrets,
    };
  }

  const current = draft.secrets ?? [];
  const next = allowed
    ? Array.from(new Set([...current, identifier]))
    : current.filter((candidate) => candidate !== identifier);

  return {
    ...draft,
    secrets: next,
  };
}

export function setSessionConnectorConnection(
  draft: SessionScopeDraft,
  connectorConnection: string,
  connectionId: string | null,
): SessionScopeDraft {
  const connectorBindings = { ...(draft.connector_bindings ?? {}) };

  if (connectionId === null) {
    delete connectorBindings[connectorConnection];
  } else {
    connectorBindings[connectorConnection] = { connection_id: connectionId };
  }

  return {
    ...draft,
    connector_bindings: connectorBindings,
    connector_bindings_inherited: false,
  };
}

/**
 * The way OUT of an override. An override you cannot switch off is a trap: the
 * session keeps a frozen selection while the project's own defaults move on.
 *
 * Rendered by the overrides panel BESIDE an axis editor, never inside it: an
 * empty catalog must not be able to hide the only way back to the default.
 */
export function ResetAxisButton({
  disabled = false,
  onReset,
  label,
}: {
  disabled?: boolean;
  onReset: () => void;
  /** Names where the default comes from — "Reset to agent default" etc. */
  label?: string;
}) {
  const t = useTranslations('sessionScope');
  return (
    <Button
      type="button"
      variant="ghost"
      disabled={disabled}
      className="text-muted-foreground -ml-1"
      onClick={onReset}
    >
      <ArrowCounterClockwise className="size-3.5 shrink-0" />
      {label ?? t('resetDefault')}
    </Button>
  );
}

/**
 * The secrets checklist. `null` (every box checked) is the INHERITED state, not
 * "all selected by hand" — unchecking one converts the axis into an explicit
 * allowlist, which is the only way an override is ever created here.
 */
export function SessionSecretsEditor({
  draft,
  catalog,
  disabled = false,
  loading = false,
  onChange,
  layers,
}: SessionScopeEditorProps & { layers?: SessionSecretsLayers }) {
  const t = useTranslations('sessionScope');
  if (loading) {
    return (
      <div role="status" className="text-muted-foreground flex min-h-10 items-center gap-2 text-xs">
        <Loading variant="spokes" className="size-3.5 shrink-0" />
        {t('secrets.loading')}
      </div>
    );
  }
  if (catalog.secrets.status === 'unavailable') {
    return (
      <BannerAlert variant="default" ><BannerAlertTitle>{t('secrets.unavailableTitle')}</BannerAlertTitle><BannerAlertDescription>
        {t('secrets.unavailableDescription')}
      </BannerAlertDescription></BannerAlert>
    );
  }

  const selectedSecrets = new Set(draft.secrets ?? []);
  const secretRow = (secret: (typeof catalog.secrets.items)[number], showYours: boolean) => {
    // The default sends the agent's grant, never the viewer's own (AD97).
    const checked = draft.secrets === null ? !secret.own : selectedSecrets.has(secret.identifier);
    return (
      <Checkbox
        key={secret.identifier}
        checked={checked}
        disabled={disabled}
        className={CHECKBOX_LIST_ROW}
        label={
          <span className="flex min-w-0 items-center gap-3">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-foreground truncate">{secret.name}</span>
              {secret.name !== secret.identifier ? (
                <code className="text-muted-foreground truncate text-xs">{secret.identifier}</code>
              ) : null}
            </span>
            {showYours && secret.own ? (
              <span className="text-muted-foreground shrink-0 text-xs">{t('secrets.yours')}</span>
            ) : null}
          </span>
        }
        onCheckedChange={(nextChecked) =>
          onChange(toggleSessionSecret(draft, catalog, secret.identifier, nextChecked === true))
        }
      />
    );
  };
  const useDefault = (
    <Checkbox
      checked={draft.secrets === null}
      disabled={disabled}
      className={CHECKBOX_LIST_ROW}
      label={t('secrets.useProjectDefault')}
      onCheckedChange={(checked) => onChange(setAllSessionSecrets(draft, checked === true))}
    />
  );

  if (layers) {
    const agentItems = catalog.secrets.items.filter((secret) => !secret.own);
    // My Kortix keeps its own items: a named grant can still list them.
    const ownItems = catalog.secrets.items.filter((secret) => secret.own);
    // "It can reach everything you can" is true only while the secrets are not narrowed.
    const myKortixNote = layers.myKortix && (draft.secrets === null || draft.secrets === undefined);
    return (
      <div className="space-y-4">
        {/* No Agent group to hold it: the default stays on top, also with an empty
            catalog, so an explicit empty list stays possible. */}
        {agentItems.length === 0 ? useDefault : null}
        {agentItems.length > 0 ? (
          <section className="space-y-px">
            <h4 className="text-muted-foreground px-1 pb-1 text-xs">{t('layers.fromAgent')}</h4>
            {useDefault}
            <div className="border-border mt-1 space-y-px border-t pt-1">
              {agentItems.map((secret) => secretRow(secret, false))}
            </div>
          </section>
        ) : null}
        {myKortixNote ? (
          <p className="text-muted-foreground px-1 text-xs text-pretty">{t('layers.myKortix')}</p>
        ) : null}
        {ownItems.length > 0 ? (
          <FromYouGroup
            defaultOpen={ownItems.some((secret) => selectedSecrets.has(secret.identifier))}
          >
            {ownItems.map((secret) => secretRow(secret, false))}
          </FromYouGroup>
        ) : null}
        {agentItems.length === 0 && ownItems.length === 0 && !myKortixNote ? (
          <p className="text-muted-foreground px-1 py-3 text-xs text-pretty">{t('secrets.empty')}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-px">
      {useDefault}
      {catalog.secrets.items.length > 0 ? (
        <div className="border-border mt-1 space-y-px border-t pt-1">
          {catalog.secrets.items.map((secret) => secretRow(secret, true))}
        </div>
      ) : (
        <p className="text-muted-foreground border-border border-t px-1 py-3 text-xs text-pretty">
          {t('secrets.empty')}
        </p>
      )}
    </div>
  );
}

/**
 * "From you": the person's own access, folded and off until they open it.
 * A ticked row adds to this chat only, from the next message.
 */
export function FromYouGroup({ defaultOpen, children }: { defaultOpen: boolean; children: ReactNode }) {
  const t = useTranslations('sessionScope');
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Disclosure open={open} onOpenChange={setOpen}>
      <DisclosureTrigger>
        <button
          type="button"
          className="hover:bg-hover focus-visible:ring-ring flex min-h-8 w-full items-center gap-1.5 rounded-lg px-1 text-left text-xs outline-none focus-visible:ring-2"
        >
          <CaretRightIcon
            aria-hidden
            className={cn(
              'text-muted-foreground shrink-0 transition-transform duration-(--duration-fast) ease-out motion-reduce:transition-none',
              open && 'rotate-90',
            )}
          />
          <span className="text-foreground">{t('layers.fromYou')}</span>
          <span className="text-muted-foreground">· {t('layers.addYourAccess')}</span>
        </button>
      </DisclosureTrigger>
      <DisclosureContent>
        <div className="space-y-px pt-1">
          {children}
          <p className="text-muted-foreground px-1 pt-1 text-xs text-pretty">{t('layers.fromYouHint')}</p>
        </div>
      </DisclosureContent>
    </Disclosure>
  );
}

// The connector checklist (`SessionConnectorsEditor`) that used to live here
// is gone — the overrides panel no longer has a Connectors axis at all (see
// `session-overrides-toolbar.tsx`). Credentials are not a session-minting
// decision: the agent may use every account it is entitled to and names one
// at call time (`kortix connectors call --account`, `accounts` to see them).
// `setSessionConnectorConnection` above stays — `connector_bindings` is still
// a real, programmatic-API concept (Kortix as a Backend).
