'use client';

/**
 * An item the caller sees by name only ("Can list", decision AD82): a lock
 * after its name, and the dialog that asks for access to it. Opening the
 * item shows the dialog instead of the file; the request goes to the people
 * who may grant it, through the grant request flow (`RequestAccess`).
 */

import type { RequestAccessInput } from '@kortix/sdk';
import { LockSimpleIcon } from '@phosphor-icons/react';

import { RequestAccess } from '../../../access/grant-requests/request-access';
import { useTranslations } from '../../../i18n';
import type { FileNode } from '../../../internal/files/types';
import { Button } from '../../../primitives/button';
import Hint from '../../../primitives/hint';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../../primitives/modal';

/** The lock after the name of an item at "Can list". Nothing for any other item. */
export function ListedMark({ node }: { node: FileNode }) {
  const t = useTranslations('drives.listed');
  if (!node.listOnly) return null;
  return (
    <Hint label={t('hint')} side="top">
      <span role="img" aria-label={t('mark')} data-slot="listed-mark" className="inline-flex shrink-0">
        <LockSimpleIcon className="text-muted-foreground size-3.5" />
      </span>
    </Hint>
  );
}

/** "Request access" for one item at "Can list": open while `node` is set. */
export function ListedItemDialog({
  node,
  workspaceId,
  request,
  onClose,
}: {
  node: FileNode | null;
  workspaceId: string;
  /** The access request to send for `node`. */
  request: RequestAccessInput | null;
  onClose: () => void;
}) {
  const t = useTranslations('drives.listed');
  return (
    <Modal open={!!node} onOpenChange={(open) => (open ? undefined : onClose())}>
      <ModalContent data-testid="listed-item-dialog">
        <ModalHeader>
          <ModalTitle>{t('title', { name: node?.name ?? '' })}</ModalTitle>
          <ModalDescription>{t(node?.type === 'directory' ? 'folderDescription' : 'fileDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          {/* A fresh form per item: a request sent for one never reads as sent for the next. */}
          <RequestAccess key={node?.path ?? ''} workspaceId={workspaceId} request={request} className="max-w-none" />
        </ModalBody>
        <ModalFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('close')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
