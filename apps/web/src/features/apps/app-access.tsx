'use client';

import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { Badge } from '@kortix/ui/badge';
import { Button } from '@kortix/ui/button';

import { Input } from '@kortix/ui/input';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, ModalTitle } from '@kortix/ui/modal';

import { Skeleton } from '@kortix/ui/skeleton';
import { successToast } from '@kortix/ui/toast';

import { ErrorState } from '@kortix/ui/error-state';

import { AudienceChoice, PrincipalPicker } from '@kortix/ui/access';

import { useTranslations } from '@/i18n/use-translations';

import { listAppAgents, type App, type AppAccessConfig, type AppAccessMode, type AppViewerTokenScope } from '@kortix/sdk';
import { useAppAccess } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';

import { useState } from 'react';

import { localizedAppCopy, ANONYMOUS_MODES } from '@kortix/ui/apps';

export function AppAccessModal({
  projectId,
  app,
  access,
  open,
  onOpenChange,
}: {
  projectId: string;
  app: App;
  access: ReturnType<typeof useAppAccess>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSharing = useTranslations('accessSharing');
  return (
    <Modal open={open} onOpenChange={(value) => !access.update.isPending && onOpenChange(value)}>
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>{tSharing('whoCanOpenName', { name: app.name })}</ModalTitle>
        </ModalHeader>
        {access.policy.isLoading ? (
          <ModalBody>
            <Skeleton className="h-48 w-full rounded-lg" />
          </ModalBody>
        ) : access.policy.isError ? (
          <>
            <ModalBody>
              <ErrorState
                size="sm"
                title={tI18nComplete.raw('textac7f89823c42')}
                description={(access.policy.error as Error).message}
                action={
                  <Button variant="outline" onClick={() => access.policy.refetch()}>
                    {tI18nComplete.raw('text942087cc2d41')}
                  </Button>
                }
              />
            </ModalBody>
            <ModalFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                {tI18nComplete.raw('text7d9eb7acb13e')}
              </Button>
            </ModalFooter>
          </>
        ) : access.policy.data ? (
          <AppAccessForm
            key={access.policy.data.revision}
            projectId={projectId}
            appId={app.app_id}
            policy={access.policy.data}
            update={access.update}
            onSaved={() => onOpenChange(false)}
          />
        ) : null}
      </ModalContent>
    </Modal>
  );
}

function AppAccessForm({
  projectId,
  appId,
  policy,
  update,
  onSaved,
}: {
  projectId: string;
  appId: string;
  policy: AppAccessConfig;
  update: ReturnType<typeof useAppAccess>['update'];
  onSaved: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tSharing = useTranslations('accessSharing');
  const appCopy = localizedAppCopy(tI18nComplete);
  const [mode, setMode] = useState<AppAccessMode>(policy.mode);
  const [memberIds, setMemberIds] = useState<string[]>(policy.member_ids);
  const [groupIds, setGroupIds] = useState<string[]>(policy.group_ids);
  const [password, setPassword] = useState('');
  const [viewerScope, setViewerScope] = useState<AppViewerTokenScope>(policy.viewer_token_scope);
  const incomplete = mode === 'restricted' && memberIds.length + groupIds.length === 0;
  const passwordMissing = mode === 'password' && !password && !policy.password_configured;
  // Public and password Apps are opened without signing in to Kortix, so there
  // is no viewer identity to share — the control goes away and the field stays
  // as it is on the server rather than being written to a meaningless value.
  const hasSignedInViewer = !ANONYMOUS_MODES.includes(mode);

  const save = async () => {
    try {
      await update.mutateAsync({
        mode,
        ...(mode === 'restricted' ? { member_ids: memberIds, group_ids: groupIds } : {}),
        ...(mode === 'password' && password ? { password } : {}),
        ...(hasSignedInViewer ? { viewer_token_scope: viewerScope } : {}),
      });
      successToast(tI18nComplete.raw('text0e76da589934'));
      onSaved();
    } catch {
      // The query client's global `mutations.onError` already toasts the failure.
      // A second toast here rendered the heading twice. The modal stays open.
    }
  };

  return (
    <>
      <ModalBody className="max-h-[65vh] space-y-4 overflow-y-auto">
        <AudienceChoice<AppAccessMode>
          label={tSharing('whoCanOpen')}
          labelHidden
          value={mode}
          onChange={setMode}
          disabled={update.isPending}
          options={(Object.keys(appCopy.access) as AppAccessMode[]).map((value) => ({
            value,
            label: appCopy.access[value].label,
            description: appCopy.access[value].desc,
          }))}
        >
          {mode === 'restricted' ? (
            <PrincipalPicker
              scope={{ kind: 'project', projectId }}
              selection="multi"
              kinds={['member', 'group']}
              value={{ memberIds, groupIds, inviteEmails: [] }}
              onChange={(next) => {
                setMemberIds(next.memberIds);
                setGroupIds(next.groupIds);
              }}
              disabled={update.isPending}
              autoFocus={false}
            />
          ) : null}
        </AudienceChoice>
        {mode === 'restricted' || mode === 'private' ? (
          <AppAgentsWithAccess projectId={projectId} appId={appId} />
        ) : null}
        {mode === 'password' ? (
          <div className="space-y-2">
            <Label htmlFor="app-access-password">
              {policy.password_configured
                ? tI18nComplete.raw('textd96a37fc02f0')
                : appCopy.access.password.label}
            </Label>
            <Input
              id="app-access-password"
              type="password"
              minLength={8}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              placeholder={
                policy.password_configured
                  ? tI18nComplete.raw('text985a580ee200')
                  : tI18nComplete.raw('text977f3b2676a9')
              }
            />
          </div>
        ) : null}
        {hasSignedInViewer ? (
          <AudienceChoice<AppViewerTokenScope>
            label={tI18nComplete.raw('text5562d6d4c826')}
            value={viewerScope}
            onChange={setViewerScope}
            disabled={update.isPending}
            options={(Object.keys(appCopy.viewerScope) as AppViewerTokenScope[]).map((value) => ({
              value,
              label: appCopy.viewerScope[value].label,
              description: appCopy.viewerScope[value].desc,
            }))}
          />
        ) : (
          <div className="space-y-2">
            <Label>{tI18nComplete.raw('text5562d6d4c826')}</Label>
            <p className="text-muted-foreground text-xs">
              {mode === 'public'
                ? tI18nComplete.raw('textd3e9c765c2a3')
                : tI18nComplete.raw('text44332adbd9d2')}
            </p>
          </div>
        )}
      </ModalBody>
      <ModalFooter>
        <Button variant="outline" onClick={onSaved} disabled={update.isPending}>
          {tI18nComplete.raw('text19766ed6ccb2')}
        </Button>
        <Button
          onClick={save}
          disabled={update.isPending || incomplete || passwordMissing}
        >
          {update.isPending ? <Loading /> : null}
          {tI18nComplete.raw('text1509f561f241')}
        </Button>
      </ModalFooter>
    </>
  );
}

/**
 * The agents a restricted or private App admits besides the people above: every
 * agent whose `kortix.yaml` grant `agents.<name>.apps` names this App, or is
 * `all`. Read-only here — the manifest is the source of truth, so the list
 * changes through a change request, never through this dialog. The App gate
 * also requires `project.app.read` in the agent's effective permissions
 * (spec 2026-09-22 agents as principals §2.5).
 */
function AppAgentsWithAccess({ projectId, appId }: { projectId: string; appId: string }) {
  const t = useTranslations('agentPrincipals');
  const agentsQuery = useQuery({
    queryKey: ['app-agents', projectId, appId],
    queryFn: () => listAppAgents(projectId, appId),
    staleTime: 30_000,
    retry: false,
  });
  return (
    <div className="space-y-2" data-testid="app-agents-with-access">
      <Label>{t('appAgentsTitle')}</Label>
      {agentsQuery.isLoading ? (
        <Skeleton className="h-10 w-full rounded-lg" />
      ) : agentsQuery.isError ? (
        <p className="text-muted-foreground text-xs">{(agentsQuery.error as Error).message}</p>
      ) : (agentsQuery.data ?? []).length === 0 ? (
        <p className="text-muted-foreground text-xs text-pretty">{t('appAgentsEmpty')}</p>
      ) : (
        <ul className="space-y-2">
          {(agentsQuery.data ?? []).map((agent) => (
            <li
              key={agent.agent_name}
              className="bg-popover flex items-center gap-2.5 rounded-lg border px-3 py-2"
            >
              <AgentMark slug={agent.agent_name} />
              <div className="min-w-0 flex-1">
                <p className="text-foreground truncate text-sm font-medium">{agent.agent_name}</p>
                <p className="text-muted-foreground truncate text-xs">
                  {t('appAgentsDeclared', {
                    file: agent.path.split('#')[0] ?? 'kortix.yaml',
                    agent: agent.agent_name,
                  })}
                </p>
              </div>
              <Badge variant="outline" size="sm">
                {agent.grant === 'all' ? t('appAgentsGrantAll') : t('agentBadge')}
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
