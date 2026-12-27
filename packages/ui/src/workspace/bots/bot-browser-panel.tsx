'use client';

import { useFeatureFlag } from '@kortix/sdk/react';

import { useTranslations } from '../../i18n';
import { useTurnOnFeature } from '../../internal/hooks/use-turn-on-feature';
import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { CloudBrowserEmpty, SessionCloudBrowser } from '../../session/panel/session-cloud-browser';

/**
 * The Agent page's Browser panel: the live browser of the chat's session. With
 * no session yet it says when a browser starts; with the workspace's browser
 * off (`platinum_browser`) it says so, and who may change the workspace's
 * settings turns it on here.
 */
export function BotBrowserPanel({ projectId, sessionId, onClose }: { projectId: string; sessionId: string | null; /** Absent: a tab of the Agent's panel, which has its own close. */ onClose?: () => void }) {
  const t = useTranslations('sessionCloudBrowser');
  const flag = useFeatureFlag(projectId, 'platinum_browser');
  if (!flag.enabled && !flag.isLoading)
    return (
      <CloudBrowserEmpty title={t('off')} hint={t('offHint')} onClose={onClose}>
        <TurnOnBrowser projectId={projectId} />
      </CloudBrowserEmpty>
    );
  if (!sessionId || flag.isLoading) return <CloudBrowserEmpty title={t('none')} hint={t('noneHint')} onClose={onClose} />;
  return <SessionCloudBrowser key={sessionId} projectId={projectId} projectSessionId={sessionId} onClose={onClose} />;
}

/** Turns the browser on for the whole workspace. Nothing for a viewer who may not, or on a server without cloud browsers. */
function TurnOnBrowser({ projectId }: { projectId: string }) {
  const t = useTranslations('sessionCloudBrowser');
  const { allowed, turnOn, pending } = useTurnOnFeature(projectId, 'platinum_browser');
  if (!allowed) return null;
  return (
    <Button disabled={pending} onClick={() => turnOn()}>
      {pending ? <Loading className="size-3.5 shrink-0" /> : null}
      {t('turnOn')}
    </Button>
  );
}
