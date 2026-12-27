'use client';

import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { Modal, ModalContent, ModalFooter } from '@kortix/ui/modal';
import { UploadSimpleIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { DropEdge, ImportView } from './import-view';
import { useImportFlow } from './use-import-flow';

/**
 * Import: a Google Docs, Sheets or Slides link, or a file, becomes a doc, a sheet or a deck in
 * this folder and opens in its editor. Everything converts in the browser; only the finished
 * artifact is sent to Kortix.
 */
export function ImportDialog({
  projectId,
  folderId,
  open,
  onOpenChange,
  initialFile,
}: {
  projectId: string;
  folderId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A file dropped on the library: the dialog opens with it chosen. */
  initialFile?: File | null;
}) {
  // While a step runs, a click outside or Escape does nothing: Cancel stops the import.
  const [busy, setBusy] = useState(false);
  return (
    <Modal open={open} onOpenChange={(next) => (next || !busy) && onOpenChange(next)}>
      <ModalContent className="lg:max-w-md">
        {/* The content mounts on each open, so every import starts empty. */}
        <ImportForm
          projectId={projectId}
          folderId={folderId}
          initialFile={initialFile ?? null}
          onBusy={setBusy}
          onClose={() => {
            setBusy(false);
            onOpenChange(false);
          }}
        />
      </ModalContent>
    </Modal>
  );
}

function ImportForm(props: {
  projectId: string;
  folderId: string | null;
  initialFile: File | null;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const flow = useImportFlow(props);
  const { t, step, pending, ready } = flow;
  const action =
    step === 'download'
      ? t('downloading')
      : step === 'convert'
        ? t('converting')
        : step === 'save'
          ? t('saving')
          : t('action');

  return (
    // The whole dialog takes a dropped file or link, not only one zone in it.
    <form
      onSubmit={flow.submit}
      className="contents"
      {...flow.dropTarget}
      data-testid="import-drop"
    >
      <ImportView flow={flow} />
      <ModalFooter
        className="flex-row gap-2 pb-5 sm:space-x-0" /* audit:allow one row at every width; the primitive stacks below sm and has no bottom inset */
      >
        <Button
          type="button"
          variant="ghost"
          // Optically aligned: the icon, not the ghost padding, lines up with the field edge.
          className="-ms-2 mr-auto"
          disabled={pending}
          onClick={flow.openPicker}
          data-testid="import-browse"
        >
          <UploadSimpleIcon />
          {t('browse')}
        </Button>
        <Button type="button" variant="outline" onClick={flow.cancel}>
          {t('cancel')}
        </Button>
        <Button
          type="submit"
          disabled={!ready && !pending}
          aria-busy={pending || undefined}
          data-testid="import-submit"
        >
          {pending ? <Loading /> : null}
          {action}
        </Button>
      </ModalFooter>
      <DropEdge active={flow.dragging} />
    </form>
  );
}
