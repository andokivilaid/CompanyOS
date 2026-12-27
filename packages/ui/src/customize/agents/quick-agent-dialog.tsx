'use client';

import { ApiError, type BotAvatar } from '@kortix/sdk';
import { flattenModels, modelKeyToWire, modelProviderMode, qk, useCreateBot, useProjectAccountId, useProjectName, useRuntimeProviders } from '@kortix/sdk/react';
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ComponentProps, type ReactNode } from 'react';

import { assignAgent } from '../../access/access/access-writers';
import { useTranslations } from '../../i18n';
import { PixelBotAvatar, PixelBotPicker } from '../../internal/components/pixel-bot';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { StatusDot } from '../../primitives/status';
import { errorToast } from '../../primitives/toast';
import { useUiRouter } from '../../providers/ui-provider';
import { ModelSelector } from '../../session/models/model-selector';
import { NewAgentPeople, type NewAgentPerson } from './new-agent-people';

/** `BOT_LIMITS.name` in `@kortix/api-contract` bots.ts. */
const NAME_MAX = 80;

type Access = 'private' | 'workspace';

/** One setting: its name at the left, its control at the right edge. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center justify-between gap-4">
      <span className="text-foreground shrink-0 text-sm">{label}</span>
      {/* The control's own padding stands outside, so its caret ends on the dialog's text edge. */}
      <div className="-me-2.5 flex min-w-0 justify-end">{children}</div>
    </div>
  );
}

/**
 * "New agent" with `kortix_v2_ux` on. The agent's face and its name stand in
 * the middle; under them the two choices that are hard to miss later: its
 * model and who may use it. Each has a default, so a name alone is enough.
 *
 * Create makes the Agent at once (`POST /bots` writes its block, with every
 * tool and the default instructions, and grants it to the creator or to the
 * workspace), grants the people picked, and opens its chat. No session of My
 * Kortix and no change request stand between the form and the Agent.
 *
 * A name another agent holds (`409 bot_exists`) shows under the name; any
 * other refusal is a toast. The dialog stays open either way, and it cannot
 * be closed while the create runs. An agent that exists always opens, also
 * when a person could not be added: a toast names them.
 */
export function QuickAgentDialog({
  projectId,
  open,
  onOpenChange,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('botPage.create');
  const tAgent = useTranslations('agentEditor.tabs');
  const tSharing = useTranslations('accessSharing');
  const id = useId();
  const create = useCreateBot(projectId);
  const router = useUiRouter();
  const accountId = useProjectAccountId(projectId);
  // A Team agent needs `project.agent.write`; giving a person the agent needs `project.members.manage`.
  const mayShareWithAll = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  const mayAddPeople = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE, { accountId }).allowed === true && !!accountId;
  const projectName = useProjectName(projectId) ?? tSharing('thisWorkspace');
  const queryClient = useQueryClient();
  const { data: providers, isLoading: modelsLoading } = useRuntimeProviders();
  const models = flattenModels(providers, { providerMode: modelProviderMode(providers) });
  const [model, setModel] = useState<ComponentProps<typeof ModelSelector>['selectedModel']>(null);
  const [access, setAccess] = useState<Access>('private');
  const [people, setPeople] = useState<NewAgentPerson[]>([]);
  const [granting, setGranting] = useState(false);
  const pending = create.isPending || granting;
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState<BotAvatar | undefined>(undefined);
  const [taken, setTaken] = useState(false);

  // Each time the dialog opens: an empty form.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName('');
      setAvatar(undefined);
      setTaken(false);
      setModel(null);
      setAccess('private');
      setPeople([]);
    }
  }

  const trimmed = name.trim();
  const previewSlug = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'new-agent';

  /** Give the new agent to the people picked. Resolves the ones that failed. */
  const grant = async (agentId: string) => {
    if (!accountId || access !== 'private' || people.length === 0) return [];
    setGranting(true);
    const results = await Promise.allSettled(people.map((person) => assignAgent(accountId, person.type, person.id, projectId, agentId, undefined)));
    setGranting(false);
    void queryClient.invalidateQueries({ queryKey: qk.project.resourceGrants(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.project.access(projectId) });
    return people.filter((_, index) => results[index]?.status === 'rejected');
  };

  // With people added it is no longer only the creator's.
  const accessPrivate = people.length > 0 ? tSharing('specificPeopleOnly') : tSharing('onlyYou');

  const submit = () => {
    if (pending || !trimmed) return;
    create.mutate(
      {
        name: trimmed,
        ...(avatar ? { avatar, ...(avatar.color ? { color: avatar.color } : {}) } : {}),
        ...(model ? { model: modelKeyToWire(model) } : {}),
        ...(access === 'workspace' ? { visibility: access } : {}),
      },
      {
        onSuccess: async (bot) => {
          const missed = await grant(bot.bot_id);
          if (missed.length > 0) errorToast(t('addPeopleFailed', { names: missed.map((person) => person.label).join(', ') }));
          onOpenChange(false);
          const chat = uiRoutes().bots?.(projectId, bot.bot_id);
          if (chat) router.push(chat);
        },
        onError: (error) => {
          if (error instanceof ApiError && error.status === 409) setTaken(true);
          else errorToast(t('failed'));
        },
      },
    );
  };

  return (
    <Modal open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <ModalContent className="lg:max-w-md" showCloseButton={!pending}>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <ModalHeader>
            <ModalTitle>{t('title')}</ModalTitle>
            <ModalDescription className="sr-only">{t('description')}</ModalDescription>
          </ModalHeader>
          <ModalBody className="space-y-6">
            <div className="flex flex-col items-center gap-3 pt-2">
              <PixelBotPicker
                slug={previewSlug}
                color={avatar?.color}
                avatar={avatar}
                onChange={setAvatar}
                onReset={() => setAvatar(undefined)}
                align="center"
              >
                <button
                  type="button"
                  aria-label={t('customizeAvatar')}
                  disabled={pending}
                  className="bg-secondary hover:bg-hover focus-visible:ring-ring inline-flex size-22 shrink-0 cursor-pointer items-center justify-center rounded-2xl transition-[background-color,scale] duration-fast focus-visible:outline-none focus-visible:ring-2 motion-safe:active:scale-[0.97]"
                >
                  <PixelBotAvatar slug={previewSlug} color={avatar?.color} avatar={avatar} size={64} interactive />
                </button>
              </PixelBotPicker>
              {/* The name is the dialog's heading, typed in place: no box around it. */}
              <input
                id={`${id}-name`}
                autoFocus
                autoComplete="off"
                aria-label={t('nameLabel')}
                value={name}
                maxLength={NAME_MAX}
                placeholder={t('nameYourAgent')}
                disabled={pending}
                aria-invalid={taken || undefined}
                aria-describedby={taken ? `${id}-name-error` : undefined}
                onChange={(event) => {
                  setName(event.target.value);
                  if (taken) setTaken(false);
                }}
                className="text-foreground placeholder:text-muted-foreground w-full bg-transparent text-center text-2xl font-medium tracking-tight text-ellipsis outline-none"
              />
              {taken ? (
                <p id={`${id}-name-error`} role="alert" className="text-foreground flex items-center gap-1.5 text-xs">
                  <StatusDot tone="destructive" />
                  {tAgent('nameTaken')}
                </p>
              ) : null}
            </div>
            <div>
              <div className="divide-border divide-y">
                <Row label={t('modelLabel')}>
                  <ModelSelector
                    models={models}
                    providers={providers}
                    modelsLoading={modelsLoading}
                    selectedModel={model}
                    unsetLabel={t('modelDefault')}
                    onSelect={setModel}
                    disabled={pending}
                    projectId={projectId}
                    triggerClassName="text-muted-foreground font-normal"
                    triggerLabelClassName="max-w-56"
                  />
                </Row>
                <Row label={t('accessLabel')}>
                  {mayShareWithAll ? (
                    <Select value={access} onValueChange={(next) => setAccess(next as Access)} disabled={pending}>
                      <SelectTrigger variant="transparent" aria-label={t('accessLabel')} className="text-muted-foreground min-w-0 shrink px-2.5">
                        <SelectValue>{access === 'workspace' ? tSharing('everyone', { project: projectName }) : accessPrivate}</SelectValue>
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectItem value="private">{accessPrivate}</SelectItem>
                        <SelectItem value="workspace">{tSharing('everyone', { project: projectName })}</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : (
                    <span className="text-muted-foreground px-2.5 text-sm">{accessPrivate}</span>
                  )}
                </Row>
              </div>
              {access === 'private' && mayAddPeople ? <NewAgentPeople projectId={projectId} value={people} onChange={setPeople} disabled={pending} /> : null}
            </div>
          </ModalBody>
          <ModalFooter>
            <Button type="submit" className="w-full sm:w-auto" disabled={pending || !trimmed} aria-busy={pending || undefined}>
              {pending ? <SessionDotMatrix size={14} /> : null}
              {t('submit')}
            </Button>
          </ModalFooter>
        </form>
      </ModalContent>
    </Modal>
  );
}
