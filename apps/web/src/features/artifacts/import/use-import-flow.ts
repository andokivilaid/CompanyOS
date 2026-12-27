'use client';

import { useArtifactMutations } from '@kortix/sdk/react';
import { infoToast } from '@kortix/ui/toast';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { artifactHref } from '../artifact-meta';
import { googleDriveReader } from './google-drive';
import { ImportError, prepareImport, type ImportStep } from './import-artifact';
import {
  KIND_OF_FORMAT,
  formatOfFile,
  isLegacy,
  kindOfGoogleLink,
  parseGoogleLink,
  type ImportKind,
} from './import-source';

export type ImportFailure = { code: ImportError['code'] | 'save'; detail?: string };
/** What the import opens as: an artifact kind, or a file kept as it is (an old .ppt). */
export type ImportResult = ImportKind | 'file';

/**
 * The state and actions of one import, shared by every layout of the dialog: the link or the
 * file, what it becomes, the running step, the failure, and submit / cancel / drop.
 */
export function useImportFlow({
  projectId,
  folderId,
  initialFile,
  onBusy,
  onClose,
}: {
  projectId: string;
  folderId: string | null;
  initialFile: File | null;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts.import');
  const router = useRouter();
  const { create } = useArtifactMutations(projectId);
  // The hidden file input, held in state (not a ref) so the flow stays plain data in render.
  const [fileInput, bindFileInput] = useState<HTMLInputElement | null>(null);
  const [link, setLinkState] = useState('');
  const [file, setFile] = useState<File | null>(initialFile);
  const [dragging, setDragging] = useState(false);
  const [step, setStepState] = useState<ImportStep | null>(null);
  const [failure, setFailure] = useState<ImportFailure | null>(() =>
    initialFile && !formatOfFile(initialFile.name, initialFile.type)
      ? { code: 'unsupported' }
      : null,
  );
  // Each import's number: a later one, Cancel or closing makes an earlier one's result go nowhere.
  const run = useRef(0);
  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );
  const setStep = (next: ImportStep | null) => {
    setStepState(next);
    onBusy(next !== null);
  };

  const parsed = parseGoogleLink(link);
  const linkKind = parsed ? kindOfGoogleLink(parsed) : null;
  const fileFormat = file ? formatOfFile(file.name, file.type) : null;
  const fileKind: ImportKind | null = fileFormat ? KIND_OF_FORMAT[fileFormat] : null;
  const fileResult: ImportResult | null =
    fileFormat === 'ppt' ? 'file' : fileFormat && !isLegacy(fileFormat) ? fileKind : null;
  const result: ImportResult | null = file ? fileResult : linkKind;
  const linkInvalid = link.trim() !== '' && !parsed;
  const pending = step !== null;
  const ready = !pending && (file ? !!fileFormat : !!parsed);

  const setLink = (value: string) => {
    setLinkState(value);
    setFailure(null);
    if (value) setFile(null);
  };

  const choose = (next: File | null) => {
    setFailure(null);
    setFile(next);
    if (next) setLinkState('');
    if (next && !formatOfFile(next.name, next.type)) setFailure({ code: 'unsupported' });
  };

  const openPicker = () => fileInput?.click();

  const cancel = () => {
    run.current++;
    setStep(null);
    onClose();
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    const id = ++run.current;
    setFailure(null);
    try {
      const prepared = await prepareImport(
        file ? { type: 'file', file } : { type: 'google', url: link },
        {
          connector: googleDriveReader(projectId),
          onStep: (next) => run.current === id && setStep(next),
        },
      );
      if (run.current !== id) return;
      setStep('save');
      let created;
      try {
        created = await create.mutateAsync({ ...prepared.input, folder_id: folderId });
      } catch {
        if (run.current === id) setFailure({ code: 'save' });
        return;
      }
      if (run.current !== id) return;
      const left = Object.values(prepared.skipped).reduce((sum, n) => sum + n, 0);
      if (left > 0) infoToast(t('partial', { count: left }));
      setStep(null);
      onClose();
      router.push(artifactHref(projectId, created.artifact_id));
    } catch (error) {
      if (run.current !== id) return;
      setFailure(
        error instanceof ImportError
          ? { code: error.code, detail: error.detail }
          : { code: 'invalid' },
      );
    } finally {
      if (run.current === id) setStep(null);
    }
  };

  /** Drop handlers for any element that takes a file or a dragged link. */
  const dropTarget = {
    // Each handler stops the event: the library page under the dialog has its own drop target.
    onDragOver: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!pending) setDragging(true);
    },
    onDragLeave: (e: DragEvent) => {
      e.stopPropagation();
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      if (pending) return;
      const dropped = e.dataTransfer.files?.[0];
      if (dropped) return choose(dropped);
      const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
      if (text) setLink(text.trim());
    },
  };

  return {
    t,
    bindFileInput,
    link,
    setLink,
    file,
    choose,
    openPicker,
    dragging,
    step,
    pending,
    ready,
    failure,
    linkKind,
    linkInvalid,
    fileFormat,
    fileKind,
    result,
    submit,
    cancel,
    dropTarget,
  };
}

export type ImportFlow = ReturnType<typeof useImportFlow>;
