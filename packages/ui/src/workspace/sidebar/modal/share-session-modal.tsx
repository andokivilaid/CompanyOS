'use client';

import { Button } from '../../../primitives/button';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '../../../primitives/alert';
import Loading from '../../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';
import { successToast } from '../../../primitives/toast';
import {
  SharingPicker,
  intentToSelection,
  isSharingComplete,
  selectionToIntent,
  type SharingCopy,
  type SharingSelection,
} from '../../../access/sharing-picker';
import { TriggerReadersNote } from '../../../access/trigger-readers-note';
import type { UiTranslator } from '../../../i18n';
import { useTranslations } from '../../../i18n';
import { useUiHostConfig } from '../../../providers/ui-provider';
import { ApiError, getSessionOversight, setProjectSessionSharing, type ProjectSession } from '@kortix/sdk';
import { sessionOversightQueryKey } from '../../../access/iam/session-oversight-card';
import { ShieldCheckIcon } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { sessionAccessSummary, sessionAccessView } from '@kortix/shared/session-access';
import { refreshAfterShare } from './share-session-cache';

type SharingTranslator = ReturnType<typeof useTranslations<'accessSharing'>>;

/**
 * The three options, worded from the EDITOR's seat.
 *
 * "Only you" is the trap this copy exists to avoid repeating: the stored value
 * is `visibility: 'private'`, which means "the session's OWNER only". Rendered
 * to somebody who is not the owner it promised the opposite of what saving it
 * did — they lost the session. A non-owner therefore gets the honest label
 * below, disabled, instead of a second-person one that lies.
 */
function ownerCopy(tSharing: SharingTranslator): SharingCopy {
  return {
    heading: tSharing('whoCanOpenSession'),
    private: { label: tSharing('onlyYou'), desc: tSharing('onlyYouOpenDescription') },
    project: { label: tSharing('visibilityEveryone'), desc: tSharing('everyoneMeta') },
    members: { label: tSharing('specificPeopleGroups'), desc: tSharing('specificPeopleGroupsDescription') },
  };
}

function delegateCopy(ownerLabel: string, tI18nComplete: UiTranslator, tSharing: SharingTranslator): SharingCopy {
  return {
    ...ownerCopy(tSharing),
    private: {
      label: tI18nComplete('text0df9df285277', { value0: ownerLabel }),
      desc: tI18nComplete.raw('text38b08d83da73'),
    },
  };
}

export function ShareSessionModal({
  projectId,
  session,
  open,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  session: ProjectSession | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tOversight = useTranslations('sessionOversight');
  const tSharing = useTranslations('accessSharing');
  const [sharing, setSharing] = useState<SharingSelection>({
    mode: 'private',
    memberIds: [],
    groupIds: [],
  });

  useEffect(() => {
    if (!open || !session) return;
    setSharing(intentToSelection(session.sharing ?? { mode: 'private', ownerId: '' }));
  }, [open, session]);

  // Disclose the account's session-oversight policy: while it is on, account
  // owners and admins can open this session whatever is picked below. Read only
  // while the dialog is open (a user action), and silently absent on any error
  // — the IAM read never toasts (`showErrors: false`).
  const accountId = session?.account_id ?? null;
  const { accountApiEnabled } = useUiHostConfig();
  const oversightQuery = useQuery({
    queryKey: sessionOversightQueryKey(accountId ?? ''),
    queryFn: () => getSessionOversight(accountId!),
    enabled: open && !!accountId && accountApiEnabled,
    staleTime: 30_000,
    retry: false,
  });
  const oversightOn = oversightQuery.data?.enabled === true;

  const queryClient = useQueryClient();
  const save = useMutation({
    // Never queue an access change for reconnect or replay an unconfirmed write.
    networkMode: 'always',
    retry: false,
    // The dialog renders the error beside Save instead of the host's default toast.
    onError: () => {},
    mutationFn: () => {
      if (!isSharingComplete(sharing)) {
        throw new Error('Pick at least one member, or choose another option.');
      }
      return setProjectSessionSharing(projectId, session!.session_id, selectionToIntent(sharing));
    },
    onSuccess: () => {
      successToast(tI18nHardcoded.raw('i18nComplete.textd8b630796604'));
      // A share can switch the session's provider keys (share-session-cache.ts).
      void refreshAfterShare(queryClient, projectId, session!.session_id);
      onSaved?.();
      onOpenChange(false);
    },
  });
  const { reset: resetSave } = save;
  useEffect(() => {
    if (!open) resetSave();
  }, [open, resetSave]);

  // A lost response or a gateway timeout doesn't tell us if the write landed.
  const unconfirmed =
    save.error instanceof ApiError &&
    (save.error.code === 'TIMEOUT' || save.error.status === undefined || save.error.status >= 500);

  const view = session
    ? sessionAccessView(session)
    : { role: 'owner' as const, canEdit: true, disabledModes: [], ownerLabel: 'You' };
  // Never let the editor save a mode they are not allowed to pick. A
  // machine-owned session opens on `private`, and that is exactly the one a
  // delegate must not keep — saving it would revoke their own access.
  const blockedSelection = view.disabledModes.includes(sharing.mode);

  return (
    <Modal
      open={open}
      onOpenChange={(o) => {
        if (!save.isPending) onOpenChange(o);
      }}
    >
      <ModalContent className="lg:max-w-md">
        <ModalHeader>
          <ModalTitle>
            {tSharing('whoCanOpenSession')}
          </ModalTitle>
          <ModalDescription>
            {view.role === 'owner'
              ? tI18nHardcoded(
                  'autoFeaturesCoWorkerProjectSidebarModalShareSessionModalJsxb29062b4',
                )
              : view.role === 'delegate'
                ? tI18nHardcoded(
                    'autoFeaturesWorkspaceProjectSidebarModalShareSessionModalDelegateDescription',
                    { owner: view.ownerLabel },
                  )
                : tI18nHardcoded(
                    'autoFeaturesWorkspaceProjectSidebarModalShareSessionModalViewerDescription',
                    { owner: view.ownerLabel },
                  )}
          </ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[60vh] space-y-5 overflow-y-auto">
          {view.canEdit ? <TriggerReadersNote readers={session?.trigger_readers} saveReplaces /> : null}
          {view.canEdit ? (
            <fieldset disabled={save.isPending || unconfirmed} className="min-w-0">
              <SharingPicker
                projectId={projectId}
                value={sharing}
                onChange={setSharing}
                copy={
                  view.role === 'owner'
                    ? ownerCopy(tSharing)
                    : delegateCopy(view.ownerLabel, tI18nComplete, tSharing)
                }
                showHeading={false}
                disabledModes={view.disabledModes}
                // The owner always has it: never offered, never removed.
                excludeUserIds={session?.created_by ? [session.created_by] : undefined}
              />
            </fieldset>
          ) : (
            // Read-only, not hidden: a person a session was shared with should
            // still be able to see who else is in it. Withholding that is what
            // sent people to the editable dialog in the first place.
            <p className="text-foreground text-sm" data-testid="session-access-summary">
              {session ? sessionAccessSummary(session) : null}
            </p>
          )}
          {oversightOn ? (
            <BannerAlert variant="default" data-testid="session-oversight-disclosure"><BannerAlertMedia><ShieldCheckIcon /></BannerAlertMedia><BannerAlertDescription>
              {tOversight.raw('shareDisclosure')}
            </BannerAlertDescription></BannerAlert>
          ) : null}
          {save.error && (
            <BannerAlert variant="destructive">
              <BannerAlertDescription>
                {unconfirmed
                  ? tOversight.raw('shareSaveUnconfirmed')
                  : save.error.message || tI18nHardcoded.raw('i18nComplete.text68d66e06fd0f')}
              </BannerAlertDescription>
            </BannerAlert>
          )}
        </ModalBody>
        <ModalFooter>
          <Button
            variant="outline"
            className="w-full sm:w-auto"
            onClick={() => onOpenChange(false)}
            disabled={save.isPending}
          >
            {view.canEdit ? 'Cancel' : 'Close'}
          </Button>
          {view.canEdit && (
            <Button
              onClick={() => save.mutate()}
              disabled={!session || save.isPending || unconfirmed || !isSharingComplete(sharing) || blockedSelection}
              className="w-full sm:w-auto"
            >
              {save.isPending && <Loading />}
              {tI18nHardcoded.raw(save.isPending ? 'i18nComplete.text23e39291d613' : 'i18nComplete.text1509f561f241')}
            </Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
