'use client';

import { CaretRightIcon, GlobeIcon } from '@phosphor-icons/react';
import {
  useAddBrowserAccount,
  useBrowserAccounts,
  useCancelBrowserAccountSignIn,
  useCompleteBrowserAccountSignIn,
  useSignInBrowserAccount,
  useUpdateBrowserAccountSettings,
} from '@kortix/sdk/react';
import type { BrowserAccount, BrowserAccountSignIn, BrowserRegion, BrowserSettings, BrowserSettingsInput } from '@kortix/sdk';
import { useEffect, useMemo, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { focusWithoutScroll, keepFrameFocus } from '../../internal/lib/utils/focus-without-scroll';
import { Alert, AlertDescription } from '../../primitives/alert';
import { Button } from '../../primitives/button';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '../../primitives/field';
import { Input } from '../../primitives/input';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { successToast } from '../../primitives/toast';

/** Operating system names are product names: the same in every language. */
const OS_NAMES = [
  ['windows', 'Windows'],
  ['mac', 'macOS'],
  ['linux', 'Linux'],
] as const;

/** The Browser connector's slug, in either spelling. */
export const isKortixBrowser = (slug: string) => /^kortix[_-]browser$/.test(slug);

/** The settings a new account starts from when the API has not answered yet (the API's defaults). */
const FALLBACK_SETTINGS: BrowserSettings = {
  country: 'US',
  proxy: 'managed',
  custom_proxy: null,
  display: 'headful',
  os: 'auto',
  locale: null,
  timezone: null,
  region: null,
  idle_minutes: 0,
  max_minutes: 60,
};

/** The Browser accounts of a workspace, by connection id. Loads only when `enabled`. */
export function useBrowserAccountsByConnection(projectId: string, enabled: boolean) {
  const query = useBrowserAccounts(projectId, { enabled });
  const byId = useMemo(() => new Map((query.data?.accounts ?? []).map((a) => [a.connection_id, a])), [query.data]);
  return {
    byId,
    countries: query.data?.countries ?? ['US'],
    regions: query.data?.regions ?? [],
    defaults: query.data?.default_settings ?? FALLBACK_SETTINGS,
    query,
  };
}

/** The settings form's state: text fields as typed, so a person can clear one. */
export interface SettingsDraft {
  country: string;
  proxy: BrowserSettings['proxy'];
  server: string;
  username: string;
  password: string;
  display: BrowserSettings['display'];
  os: BrowserSettings['os'];
  locale: string;
  timezone: string;
  region: string;
  idle: string;
  max: string;
}

const DEFAULT_REGION = '__default__';

export function draftFrom(s: BrowserSettings): SettingsDraft {
  return {
    country: s.country,
    proxy: s.proxy,
    server: '',
    username: '',
    password: '',
    display: s.display,
    os: s.os,
    locale: s.locale ?? '',
    timezone: s.timezone ?? '',
    region: s.region ?? DEFAULT_REGION,
    idle: String(s.idle_minutes),
    max: String(s.max_minutes),
  };
}

/** The draft as the API takes it. The server checks every value; a stored custom proxy is kept unless a server is typed. */
export function draftToInput(d: SettingsDraft): BrowserSettingsInput {
  const minutes = (text: string) => (text.trim() === '' ? undefined : Number(text));
  return {
    country: d.country,
    proxy: d.proxy,
    ...(d.proxy === 'custom' && d.server.trim()
      ? { custom_proxy: { server: d.server.trim(), ...(d.username ? { username: d.username } : {}), ...(d.password ? { password: d.password } : {}) } }
      : {}),
    display: d.display,
    os: d.os,
    locale: d.locale.trim() || null,
    timezone: d.timezone.trim() || null,
    region: d.region === DEFAULT_REGION ? null : d.region,
    idle_minutes: minutes(d.idle),
    max_minutes: minutes(d.max),
  };
}

/** A change the site sees as another address or machine. */
function identityChanged(before: BrowserSettings, d: SettingsDraft): boolean {
  return (
    before.country !== d.country ||
    before.os !== d.os ||
    before.proxy !== d.proxy ||
    (d.proxy === 'custom' && d.server.trim() !== '' && d.server.trim() !== before.custom_proxy?.server)
  );
}

/**
 * The browser settings every open of an account applies: network, display, OS,
 * language, time zone, region (only when two or more are offered) and timeouts.
 * Also the workspace's session browser defaults (./browser-defaults.tsx).
 */
export function BrowserSettingsFields({
  draft,
  onChange,
  regions,
  stored,
  countries,
  withCountry,
  customProxy = true,
  autoNetwork = false,
}: {
  draft: SettingsDraft;
  onChange: (next: SettingsDraft) => void;
  regions: readonly BrowserRegion[];
  /** The account's settings now, when editing one: its stored custom proxy. */
  stored: BrowserSettings | null;
  countries: readonly string[];
  withCountry: boolean;
  /** Offer a custom proxy: a Browser account only (its credentials live on the account). */
  customProxy?: boolean;
  /** Offer `auto` (the network picked per site): a session's own browser only. An account keeps one address. */
  autoNetwork?: boolean;
}) {
  const t = useTranslations('connectorPages');
  const set = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => onChange({ ...draft, [key]: value });
  const storedProxy = stored?.proxy === 'custom' ? stored.custom_proxy : null;
  return (
    <FieldGroup>
      <div className="grid grid-cols-2 gap-3">
        {withCountry ? (
          <Field>
            <FieldLabel>{t('browserAccountsCountry')}</FieldLabel>
            <Select value={draft.country} onValueChange={(v) => set('country', v)}>
              <SelectTrigger aria-label={t('browserAccountsCountry')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {countries.map((code) => (
                  <SelectItem key={code} value={code}>
                    {code}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        <Field className={withCountry ? undefined : 'col-span-2'}>
          <FieldLabel>{t('browserAccountsNetwork')}</FieldLabel>
          <Select value={draft.proxy} onValueChange={(v) => set('proxy', v as SettingsDraft['proxy'])}>
            <SelectTrigger aria-label={t('browserAccountsNetwork')} data-testid="browser-account-network">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {autoNetwork ? <SelectItem value="auto">{t('browserAccountsNetworkAuto')}</SelectItem> : null}
              <SelectItem value="managed">{t('browserAccountsNetworkManaged')}</SelectItem>
              <SelectItem value="none">{t('browserAccountsNetworkNone')}</SelectItem>
              {customProxy ? <SelectItem value="custom">{t('browserAccountsNetworkCustom')}</SelectItem> : null}
            </SelectContent>
          </Select>
        </Field>
      </div>
      {customProxy && draft.proxy === 'custom' ? (
        <>
          <Field>
            <FieldLabel htmlFor="browser-account-proxy-server">{t('browserAccountsProxyServer')}</FieldLabel>
            <Input
              id="browser-account-proxy-server"
              value={draft.server}
              placeholder={storedProxy?.server ?? 'socks5://proxy.example.com:1080'}
              onChange={(e) => set('server', e.target.value)}
              autoComplete="off"
            />
            <FieldDescription>
              {storedProxy ? t('browserAccountsProxyStored') : t('browserAccountsProxyHint')}
            </FieldDescription>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field>
              <FieldLabel htmlFor="browser-account-proxy-username">{t('browserAccountsProxyUsername')}</FieldLabel>
              <Input id="browser-account-proxy-username" value={draft.username} onChange={(e) => set('username', e.target.value)} autoComplete="off" />
            </Field>
            <Field>
              <FieldLabel htmlFor="browser-account-proxy-password">{t('browserAccountsProxyPassword')}</FieldLabel>
              <Input id="browser-account-proxy-password" type="password" value={draft.password} onChange={(e) => set('password', e.target.value)} autoComplete="new-password" />
            </Field>
          </div>
        </>
      ) : null}
      <div className="grid grid-cols-2 gap-3">
        <Field>
          <FieldLabel>{t('browserAccountsDisplay')}</FieldLabel>
          <Select value={draft.display} onValueChange={(v) => set('display', v as SettingsDraft['display'])}>
            <SelectTrigger aria-label={t('browserAccountsDisplay')} data-testid="browser-account-display">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="headful">{t('browserAccountsDisplayHeadful')}</SelectItem>
              <SelectItem value="headless">{t('browserAccountsDisplayHeadless')}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel>{t('browserAccountsOs')}</FieldLabel>
          <Select value={draft.os} onValueChange={(v) => set('os', v as SettingsDraft['os'])}>
            <SelectTrigger aria-label={t('browserAccountsOs')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t('browserAccountsOsAuto')}</SelectItem>
              {OS_NAMES.map(([value, name]) => (
                <SelectItem key={value} value={value}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="browser-account-locale">{t('browserAccountsLocale')}</FieldLabel>
          <Input id="browser-account-locale" value={draft.locale} placeholder={t('browserAccountsFollowCountry')} onChange={(e) => set('locale', e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="browser-account-timezone">{t('browserAccountsTimezone')}</FieldLabel>
          <Input id="browser-account-timezone" value={draft.timezone} placeholder={t('browserAccountsFollowCountry')} onChange={(e) => set('timezone', e.target.value)} />
        </Field>
        {regions.length >= 2 ? (
          <Field className="col-span-2">
            <FieldLabel>{t('browserAccountsRegion')}</FieldLabel>
            <Select value={draft.region} onValueChange={(v) => set('region', v)}>
              <SelectTrigger aria-label={t('browserAccountsRegion')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_REGION}>{t('browserAccountsRegionDefault')}</SelectItem>
                {regions.map((r) => (
                  <SelectItem key={r.region} value={r.region}>
                    {r.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : null}
        <Field>
          <FieldLabel htmlFor="browser-account-idle">{t('browserAccountsIdle')}</FieldLabel>
          <Input id="browser-account-idle" inputMode="numeric" value={draft.idle} onChange={(e) => set('idle', e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="browser-account-max">{t('browserAccountsMax')}</FieldLabel>
          <Input id="browser-account-max" inputMode="numeric" value={draft.max} onChange={(e) => set('max', e.target.value)} />
        </Field>
      </div>
      <FieldDescription>{t('browserAccountsIdleHint')}</FieldDescription>
    </FieldGroup>
  );
}

/**
 * An account's browser settings. They apply when its next browser opens. A new
 * country, OS or network on an account with a saved sign-in warns first: the
 * site sees another address or machine and may ask to sign in again.
 */
export function BrowserAccountSettingsDialog({
  projectId,
  account,
  countries,
  regions,
  onClose,
}: {
  projectId: string;
  account: BrowserAccount;
  countries: readonly string[];
  regions: readonly BrowserRegion[];
  onClose: () => void;
}) {
  const t = useTranslations('connectorPages');
  const update = useUpdateBrowserAccountSettings(projectId);
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFrom(account.settings));
  const [error, setError] = useState<string | null>(null);
  const warn = !!account.last_saved_at && identityChanged(account.settings, draft);
  const save = () => {
    setError(null);
    update.mutate(
      { connectionId: account.connection_id, settings: draftToInput(draft) },
      {
        onSuccess: () => {
          successToast(t('browserAccountsSettingsSaved'));
          onClose();
        },
        onError: (e: Error) => setError(e.message),
      },
    );
  };
  return (
    <Modal open onOpenChange={(next) => !next && !update.isPending && onClose()}>
      <ModalContent className="lg:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('browserAccountsSettingsTitle', { label: account.label })}</ModalTitle>
          <ModalDescription>{t('browserAccountsSettingsDescription')}</ModalDescription>
        </ModalHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!update.isPending) save();
          }}
        >
          <ModalBody className="space-y-3 pt-1">
            <BrowserSettingsFields draft={draft} onChange={setDraft} regions={regions} stored={account.settings} countries={countries} withCountry />
            {warn ? (
              <Alert data-testid="browser-account-identity-warning">
                <AlertDescription>{t('browserAccountsIdentityWarning', { site: account.site.host })}</AlertDescription>
              </Alert>
            ) : null}
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </ModalBody>
          <ModalFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={update.isPending}>
              {t('browserAccountsCancel')}
            </Button>
            <Button type="submit" disabled={update.isPending} data-testid="browser-account-settings-save">
              {update.isPending ? t('browserAccountsSaving') : t('browserAccountsSave')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}

/** Minutes and megabytes, for the row: a browser's time and its residential traffic. */
function usageText(account: BrowserAccount, t: ReturnType<typeof useTranslations>): string | null {
  const { seconds, proxy_bytes } = account.usage;
  if (seconds <= 0 && proxy_bytes <= 0) return null;
  return t('browserAccountsUsage', {
    minutes: Math.max(1, Math.round(seconds / 60)),
    megabytes: (proxy_bytes / 1_048_576).toFixed(proxy_bytes >= 10 * 1_048_576 ? 0 : 1),
  });
}

/** The account's site, state and usage on its row's meta line. */
export function BrowserAccountMeta({ account }: { account: BrowserAccount | undefined }) {
  const t = useTranslations('connectorPages');
  if (!account) return null;
  const parts: string[] = [account.site.host, account.country];
  if (account.in_use?.by === 'agent') parts.push(t('browserAccountsInUse'));
  else if (account.in_use?.by === 'connect') parts.push(t('browserAccountsSigningIn'));
  const usage = usageText(account, t);
  if (usage) parts.push(usage);
  return (
    <span className="inline-flex items-center gap-1.5" data-testid="browser-account-meta">
      <GlobeIcon className="size-3.5 shrink-0" aria-hidden />
      {parts.join(' · ')}
      {account.state === 'signed_out' ? <span className="text-destructive">{t('browserAccountsNeedsSignIn')}</span> : null}
      {account.state === 'connecting' ? <span>{t('browserAccountsNotConnected')}</span> : null}
    </span>
  );
}

/** A Browser account needs its person: never signed in, or an agent found the sign-in page. */
export const browserAccountNeedsSignIn = (account: BrowserAccount | undefined) =>
  !!account && (account.state === 'connecting' || account.state === 'signed_out');

/** Only an https link from the API is framed; anything else shows nothing. */
function safeLiveUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * The remote browser, framed. The link is this person's alone: it is never
 * stored, and the frame cannot navigate the Kortix tab (no top navigation).
 * Platinum's live page posts `{type: "platinum.live", event}` to its parent.
 */
type ReadySignIn = Extract<BrowserAccountSignIn, { status: 'ready' }>;

function LiveFrame({ view, title, onEvent }: { view: ReadySignIn; title: string; onEvent: (event: string) => void }) {
  const src = safeLiveUrl(view.live_url);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The person opened this browser to sign in: typing and native shortcuts go to it, not to the dialog's buttons.
  useEffect(() => focusWithoutScroll(frameRef.current), [src]);
  useEffect(() => {
    if (!src) return;
    const origin = new URL(src).origin;
    const listener = (message: MessageEvent) => {
      if (message.origin !== origin) return;
      const data = message.data as { type?: unknown; event?: unknown } | null;
      if (data && data.type === 'platinum.live' && typeof data.event === 'string') onEvent(data.event);
    };
    window.addEventListener('message', listener);
    return () => window.removeEventListener('message', listener);
  }, [src, onEvent]);
  if (!src) return null;
  return (
    <iframe
      ref={frameRef}
      onLoad={keepFrameFocus}
      src={src}
      title={title}
      className="bg-muted aspect-[16/10] w-full rounded-lg border-0"
      allow="clipboard-read; clipboard-write"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
      referrerPolicy="no-referrer"
      data-testid="browser-account-live-view"
    />
  );
}

export type BrowserAccountDialogTarget = { kind: 'add' } | { kind: 'reconnect'; account: BrowserAccount };

/**
 * Add a Browser account, or reconnect one. Add asks the sign-in page, a name,
 * who may use it and its country, then opens the sign-in browser; reconnect
 * opens it at once on the same profile. Done saves the sign-in; closing the
 * dialog any other way saves nothing.
 */
export function BrowserAccountDialog({
  projectId,
  target,
  countries,
  regions = [],
  defaults = FALLBACK_SETTINGS,
  canShare,
  onConnected,
  onClose,
}: {
  projectId: string;
  target: BrowserAccountDialogTarget;
  countries: readonly string[];
  regions?: readonly BrowserRegion[];
  /** The settings a new account starts from. */
  defaults?: BrowserSettings;
  /** The person may add an account for the whole workspace. */
  canShare: boolean;
  /** The sign-in saved: the account is ready to use. */
  onConnected?: (account: BrowserAccount) => void;
  onClose: () => void;
}) {
  const t = useTranslations('connectorPages');
  const add = useAddBrowserAccount(projectId);
  const reconnect = useSignInBrowserAccount(projectId);
  const complete = useCompleteBrowserAccountSignIn(projectId);
  const cancel = useCancelBrowserAccountSignIn(projectId);

  const [site, setSite] = useState('');
  const [label, setLabel] = useState('');
  const [owner, setOwner] = useState<'me' | 'workspace'>('me');
  const [draft, setDraft] = useState<SettingsDraft>(() => draftFrom(defaults));
  const country = draft.country;
  const setCountry = (code: string) => setDraft((d) => ({ ...d, country: code }));
  const [account, setAccount] = useState<BrowserAccount | null>(target.kind === 'add' ? null : target.account);
  const [signIn, setSignIn] = useState<BrowserAccountSignIn | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<string | null>(null);
  const view = signIn?.status === 'ready' ? signIn : null;

  // Reconnect opens the browser as the dialog opens, once (a development double mount asks only once too).
  const reconnectAsked = useRef(false);
  useEffect(() => {
    if (target.kind !== 'reconnect' || reconnectAsked.current) return;
    reconnectAsked.current = true;
    reconnect.mutate(target.account.connection_id, {
      onSuccess: (next) => setSignIn(next),
      onError: (e: Error) => setError(e.message),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per dialog
  }, []);

  // A cold start answers `starting`: ask again for the same browser until it runs.
  const connectionId = account?.connection_id ?? null;
  useEffect(() => {
    if (signIn?.status !== 'starting' || !connectionId) return;
    const timer = setTimeout(() => {
      reconnect.mutate(connectionId, {
        onSuccess: (next) => setSignIn(next),
        onError: (e: Error) => setError(e.message),
      });
    }, signIn.retry_after_ms);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-armed by each answer
  }, [signIn, connectionId]);

  const submitAdd = () => {
    setError(null);
    add.mutate(
      { siteUrl: site.trim(), label: label.trim() || undefined, owner, settings: draftToInput(draft) },
      {
        onSuccess: (created) => {
          setAccount(created.account);
          setSignIn(created.connect);
        },
        onError: (e: Error) => setError(e.message),
      },
    );
  };

  const done = () => {
    if (!account) return;
    setError(null);
    complete.mutate(account.connection_id, {
      onSuccess: () => {
        successToast(t('browserAccountsConnected', { label: account.label }));
        onConnected?.(account);
        onClose();
      },
      onError: (e: Error) => setError(e.message),
    });
  };

  const close = () => {
    if (!account || !signIn) return onClose();
    // Closing a sign-in saves nothing; a first one that never finished removes the account.
    cancel.mutate(account.connection_id, { onSettled: () => onClose() });
  };

  const pending = add.isPending || complete.isPending || cancel.isPending;
  // One refusal at a time, shown where the person is: the form or the sign-in window.
  const errorNote = error ? (
    <Alert variant="destructive">
      <AlertDescription>{error}</AlertDescription>
    </Alert>
  ) : null;
  const host = account?.site.host ?? '';
  const asking = target.kind === 'add' && !signIn;

  return (
    <Modal open onOpenChange={(next) => !next && !pending && close()}>
      <ModalContent className={asking ? 'lg:max-w-lg' : 'lg:max-w-5xl'}>
        <ModalHeader>
          <ModalTitle>{asking ? t('browserAccountsAddTitle') : t('browserAccountsSignInTitle', { site: host })}</ModalTitle>
          <ModalDescription>{asking ? t('browserAccountsAddDescription') : t('browserAccountsSignInDescription', { site: host })}</ModalDescription>
        </ModalHeader>
        {asking ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (site.trim() && !pending) submitAdd();
            }}
          >
            <ModalBody className="pt-1">
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="browser-account-site">{t('browserAccountsSite')}</FieldLabel>
                  <Input id="browser-account-site" value={site} placeholder="https://www.example.com/login" onChange={(e) => setSite(e.target.value)} autoFocus />
                  <FieldDescription>{t('browserAccountsSiteHint')}</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="browser-account-label">{t('browserAccountsLabel')}</FieldLabel>
                  <Input id="browser-account-label" value={label} placeholder={t('browserAccountsLabelPlaceholder')} onChange={(e) => setLabel(e.target.value)} />
                  <FieldDescription>{t('browserAccountsLabelHint')}</FieldDescription>
                </Field>
                <div className="grid grid-cols-2 gap-3">
                  <Field>
                    <FieldLabel>{t('browserAccountsOwner')}</FieldLabel>
                    <Select value={owner} onValueChange={(v) => setOwner(v as 'me' | 'workspace')} disabled={!canShare}>
                      <SelectTrigger aria-label={t('browserAccountsOwner')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="me">{t('browserAccountsOwnerMe')}</SelectItem>
                        <SelectItem value="workspace">{t('browserAccountsOwnerWorkspace')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field>
                    <FieldLabel>{t('browserAccountsCountry')}</FieldLabel>
                    <Select value={country} onValueChange={setCountry}>
                      <SelectTrigger aria-label={t('browserAccountsCountry')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {countries.map((code) => (
                          <SelectItem key={code} value={code}>
                            {code}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
                <FieldDescription>{t('browserAccountsCountryHint')}</FieldDescription>
              </FieldGroup>
              <Disclosure className="group/advanced mt-4 space-y-3">
                <DisclosureTrigger>
                  <button
                    type="button"
                    className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex items-center gap-1.5 rounded-md text-sm focus-visible:ring-2 focus-visible:outline-none"
                    data-testid="browser-account-advanced"
                  >
                    <CaretRightIcon aria-hidden className="size-3.5 shrink-0 group-data-[state=open]/advanced:rotate-90" />
                    {t('browserAccountsAdvanced')}
                  </button>
                </DisclosureTrigger>
                <DisclosureContent>
                  <BrowserSettingsFields draft={draft} onChange={setDraft} regions={regions} stored={null} countries={countries} withCountry={false} />
                </DisclosureContent>
              </Disclosure>
              {errorNote ? <div className="mt-3">{errorNote}</div> : null}
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="ghost" onClick={onClose} disabled={pending}>
                {t('browserAccountsCancel')}
              </Button>
              <Button type="submit" disabled={!site.trim() || pending}>
                {add.isPending ? t('browserAccountsOpening') : t('browserAccountsContinue')}
              </Button>
            </ModalFooter>
          </form>
        ) : (
          <>
            <ModalBody className="space-y-3 pt-1">
              {view ? (
                <LiveFrame view={view} title={t('browserAccountsFrameTitle', { site: host })} onEvent={setLive} />
              ) : !error ? (
                <div className="bg-muted text-muted-foreground flex aspect-[16/10] w-full items-center justify-center rounded-lg text-sm">
                  {signIn?.status === 'starting'
                    ? t(signIn.preparing_region ? 'browserAccountsPreparingRegion' : 'browserAccountsStarting')
                    : t('browserAccountsOpening')}
                </div>
              ) : null}
              {live === 'disconnected' ? <p className="text-muted-foreground text-xs">{t('browserAccountsDisconnected')}</p> : null}
              {errorNote}
              {view ? <p className="text-muted-foreground text-xs">{t('browserAccountsPrivacy')}</p> : null}
            </ModalBody>
            <ModalFooter>
              <Button type="button" variant="ghost" onClick={close} disabled={pending}>
                {t('browserAccountsCancel')}
              </Button>
              <Button type="button" onClick={done} disabled={!view || pending} data-testid="browser-account-done">
                {complete.isPending ? t('browserAccountsSaving') : t('browserAccountsDone')}
              </Button>
            </ModalFooter>
          </>
        )}
      </ModalContent>
    </Modal>
  );
}
