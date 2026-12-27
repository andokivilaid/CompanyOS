'use client';

import { stopProjectSession } from '@kortix/sdk';
import { qk, useProjectSession } from '@kortix/sdk/react';
import {
  ArchiveIcon,
  DotsThreeIcon,
  LinkSimpleIcon,
  PencilSimpleIcon,
  PushPinIcon,
  PushPinSlashIcon,
  SquareIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { useTranslations } from '../../i18n';
import { Copy } from '../../icons/copy';
import { copyToClipboard } from '../../internal/lib/utils/clipboard';
import { uiRoutes } from '../../lib/routes';
import { Button } from '../../primitives/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { SessionTitleInput } from '../header/session-title-input';
import { getSessionDisplayTitle } from './project-session-list-helpers';
import { SessionDeleteModal } from './session-delete-modal';
import { sessionCanBeStopped } from './session-label';
import { useRenameSession } from './use-rename-session';
import { useSessionListActions } from './use-session-list-actions';

/**
 * A session's ⋯ menu for a surface that shows the chat outside its own page (the chat beside an
 * artifact): rename, copy its link and id, pin, archive, stop and delete, with the session
 * header's copy, hooks and delete dialog. `top` is the host's first row, above a separator
 * (a new chat); `leading` adds the host's rows after Rename (open the session). Rename asks the host to show `SessionRenameField` in place of the name.
 */
export function SessionActionsMenu({
  projectId,
  sessionId,
  label,
  top,
  leading,
  onRename,
  onDeleted,
}: {
  projectId: string;
  sessionId: string;
  /** The trigger's accessible name and hint, in the host's words. */
  label: string;
  /** The host's first row (a new chat), above a separator. */
  top?: ReactNode;
  leading?: ReactNode;
  onRename: () => void;
  onDeleted?: () => void;
}) {
  const tHardcoded = useTranslations('hardcodedUi');
  const tPalette = useTranslations('commandPalette');
  const tPinArchive = useTranslations('sidebar.pinArchive');
  const queryClient = useQueryClient();
  const { data: session = null } = useProjectSession(projectId, sessionId);
  const listActions = useSessionListActions(projectId);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const canManageLifecycle = !!session && session.can_manage_lifecycle !== false;
  const canStop = !!session && canManageLifecycle && sessionCanBeStopped(session);
  const listState =
    session && session.pinned_at !== undefined
      ? { pinned: !!session.pinned_at, archived: !!session.archived_at }
      : null;

  const stop = useMutation({
    mutationFn: () => stopProjectSession(projectId, sessionId),
    onSuccess: () => {
      successToast(tHardcoded.raw('i18nComplete.texte68e737da34d'));
      void queryClient.invalidateQueries({ queryKey: qk.project.sessionsScope(projectId) });
    },
    onError: (err) =>
      errorToast(err instanceof Error ? err.message : tHardcoded.raw('i18nComplete.texte0e30badc30c')),
  });

  const copyValue = async (label: string, value: string) => {
    if (await copyToClipboard(value)) successToast(tPalette('copied', { label }));
    else errorToast(tPalette('copyFailed'));
  };

  return (
    <>
      <DropdownMenu modal={false}>
        <Hint label={label} side="bottom">
          <DropdownMenuTrigger asChild>
            <Button size="icon" variant="ghost" aria-label={label}>
              <DotsThreeIcon weight="bold" />
            </Button>
          </DropdownMenuTrigger>
        </Hint>
        <DropdownMenuContent align="end">
          {top ? (
            <>
              {top}
              <DropdownMenuSeparator />
            </>
          ) : null}
          {session ? (
            <DropdownMenuItem className="cursor-pointer" onSelect={onRename}>
              <PencilSimpleIcon />
              {tHardcoded.raw('autoFeaturesSessionHeaderSessionSiteHeaderJsxTextRename41731a53')}
            </DropdownMenuItem>
          ) : null}
          {leading}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="cursor-pointer"
            onSelect={() =>
              void copyValue(
                tPalette('copySessionLink'),
                new URL(uiRoutes().session(projectId, sessionId), window.location.origin).href,
              )
            }
          >
            <LinkSimpleIcon />
            {tPalette('copyAction', { label: tPalette('copySessionLink') })}
          </DropdownMenuItem>
          <DropdownMenuItem
            className="cursor-pointer"
            onSelect={() => void copyValue(tPalette('copySessionId'), sessionId)}
          >
            <Copy />
            {tPalette('copyAction', { label: tPalette('copySessionId') })}
          </DropdownMenuItem>
          {listState ? (
            <>
              <DropdownMenuItem
                className="cursor-pointer"
                onSelect={() => void listActions.setPinned(sessionId, !listState.pinned)}
              >
                {listState.pinned ? <PushPinSlashIcon /> : <PushPinIcon />}
                {tPinArchive(listState.pinned ? 'unpin' : 'pin')}
              </DropdownMenuItem>
              <DropdownMenuItem
                className="cursor-pointer"
                onSelect={() => void listActions.setArchived(sessionId, !listState.archived)}
              >
                <ArchiveIcon />
                {tPinArchive(listState.archived ? 'unarchive' : 'archive')}
              </DropdownMenuItem>
            </>
          ) : null}
          {canStop ? (
            <DropdownMenuItem className="cursor-pointer" disabled={stop.isPending} onSelect={() => stop.mutate()}>
              {stop.isPending ? <Loading /> : <SquareIcon />}
              {tHardcoded.raw('i18nComplete.textcae7d57bc067')}
            </DropdownMenuItem>
          ) : null}
          {canManageLifecycle ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="cursor-pointer" onSelect={() => setDeleteOpen(true)}>
                <TrashIcon />
                {tHardcoded.raw('i18nComplete.texte2d0a54968ea')}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <SessionDeleteModal
        projectId={projectId}
        sessionId={sessionId}
        sessionLabel={session ? getSessionDisplayTitle(session) : ''}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onDeleted={onDeleted}
      />
    </>
  );
}

/**
 * The session's name as an inline field, as the session header renames it: Enter or leaving it
 * saves through the shared rename mutation, Escape discards. `onDone` runs either way.
 */
export function SessionRenameField({
  projectId,
  sessionId,
  onDone,
}: {
  projectId: string;
  sessionId: string;
  onDone: () => void;
}) {
  const tHardcoded = useTranslations('hardcodedUi');
  const { data: session } = useProjectSession(projectId, sessionId);
  const rename = useRenameSession(projectId, sessionId);
  return (
    <SessionTitleInput
      initialValue={session ? getSessionDisplayTitle(session) : ''}
      ariaLabel={tHardcoded.raw('autoFeaturesSessionHeaderSessionSiteHeaderJsxTextRename41731a53')}
      onCommit={(name) => {
        rename.mutate(name);
        onDone();
      }}
      onCancel={onDone}
    />
  );
}
