'use client';

import { useTranslations } from '../../i18n';
import { Badge } from '../../primitives/badge';
import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import Loading from '../../primitives/loading';
import { StatusDot } from '../../primitives/status';
import {
  WarningIcon as AlertTriangle,
  CheckIcon as Check,
  WarningCircleIcon as CircleAlert,
  ArrowCounterClockwiseIcon as RotateCcw,
  FloppyDiskIcon as Save,
  PaperPlaneTiltIcon,
} from '@phosphor-icons/react';
import type { ComponentType, ReactNode, Dispatch, SetStateAction, MutableRefObject } from 'react';
import { createPortal } from 'react-dom';
import type { FileContent } from './file-source';
import { ViewSwitch } from './view-switch';
import { DownloadIcon } from '../../icons/download';

interface FileHeaderProps {
  showHeader: boolean;
  /** A host toolbar to render into (`FilePreviewModal`). The host owns the
   *  name, path, Download and the Preview / Code switch, so only the edit state
   *  and the JSON switch go there. */
  headerSlot?: HTMLElement | null;
  Breadcrumbs: ComponentType<{ filePath: string }> | undefined;
  filePath: string;
  readOnly: boolean;
  hasUnsavedChanges: boolean;
  saveFlash: boolean;
  fileDiagErrorCount: number;
  fileDiagWarningCount: number;
  fileContent: FileContent | undefined;
  isSaving: boolean;
  /** A save sends a suggestion (`FileSource.suggests`): the action reads "Suggest". */
  suggests?: boolean;
  handleSave: (content: string) => Promise<void>;
  latestContentRef: MutableRefObject<string>;
  discardLabel: string;
  handleDiscard: () => void;
  isHtmlFile: boolean;
  isHtmlPreview: boolean;
  setIsHtmlPreview: (next: boolean) => void;
  isJsonFile: boolean;
  isJsonTreeView: boolean;
  setIsJsonTreeView: Dispatch<SetStateAction<boolean>>;
  hasPreviewToggle: boolean;
  isMarkdownPreview: boolean;
  setIsMarkdownPreview: (next: boolean | ((prev: boolean) => boolean)) => void;
  headerActions: ReactNode;
  handleDownload: () => Promise<void>;
  blobUrl: string | null;
  rawBlob: Blob | null;
  tI18nHardcoded: ReturnType<typeof import('../../i18n').useTranslations>;
  tHardcodedUi: ReturnType<typeof import('../../i18n').useTranslations>;
}

export function FileHeader({
  showHeader,
  headerSlot,
  Breadcrumbs,
  filePath,
  readOnly,
  hasUnsavedChanges,
  saveFlash,
  fileDiagErrorCount,
  fileDiagWarningCount,
  fileContent,
  isSaving,
  suggests = false,
  handleSave,
  latestContentRef,
  discardLabel,
  handleDiscard,
  isHtmlFile,
  isHtmlPreview,
  setIsHtmlPreview,
  isJsonFile,
  isJsonTreeView,
  setIsJsonTreeView,
  hasPreviewToggle,
  isMarkdownPreview,
  setIsMarkdownPreview,
  headerActions,
  handleDownload,
  blobUrl,
  rawBlob,
  tI18nHardcoded,
  tHardcodedUi,
}: FileHeaderProps) {
  const tWhy = useTranslations('fileActions.why');
  const status = (
    <>
      {/* Edit state indicator */}
      {!readOnly && hasUnsavedChanges && (
        <Badge variant="warning">
          <StatusDot tone="warning" pulse />
          {tI18nHardcoded.raw('i18nComplete.text7117f0807129')}
        </Badge>
      )}
      {!readOnly && saveFlash && !hasUnsavedChanges && (
        <Badge variant="success">
          <Check className="h-3 w-3" />
          {tI18nHardcoded.raw('i18nComplete.textb5c120b316c2')}
        </Badge>
      )}
      {readOnly && (
        <Badge variant="muted">
          {tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.line554JsxTextViewOnly')}
        </Badge>
      )}
      {/* Inline diagnostic counts */}
      {(fileDiagErrorCount > 0 || fileDiagWarningCount > 0) && (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {fileDiagErrorCount > 0 && (
            <span className="text-destructive inline-flex items-center gap-0.5 text-xs font-medium tabular-nums">
              <CircleAlert className="h-3 w-3" />
              {fileDiagErrorCount}
            </span>
          )}
          {fileDiagWarningCount > 0 && (
            <span className="text-kortix-orange inline-flex items-center gap-0.5 text-xs font-medium tabular-nums">
              <AlertTriangle className="h-3 w-3" />
              {fileDiagWarningCount}
            </span>
          )}
        </span>
      )}
    </>
  );
  const editActions = (
    <>
      {/* Explicit Save button — only when editing and has changes */}
      {!readOnly && hasUnsavedChanges && fileContent?.type === 'text' && (
        <>
          <Button
            variant="default"
            onClick={() => {
              void handleSave(latestContentRef.current).catch(() => undefined);
            }}
            disabled={isSaving}
            title={
              suggests
                ? tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.suggestTitle')
                : tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.line586JsxAttrTitleSaveS')
            }
          >
            {isSaving ? (
              <Loading />
            ) : suggests ? (
              <PaperPlaneTiltIcon className="h-3.5 w-3.5" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            {suggests
              ? tHardcodedUi.raw('featuresFilesComponentsFileContentRenderer.suggest')
              : tI18nHardcoded.raw('i18nComplete.text1509f561f241')}
          </Button>
          <Hint label={discardLabel} side="bottom">
            <Button
              variant="ghost"
              size="icon"
              aria-label={discardLabel}
              className="text-muted-foreground hover:text-foreground active:scale-[0.96]"
              onClick={handleDiscard}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </Button>
          </Hint>
        </>
      )}
    </>
  );

  // One switch for every file with two forms. A host toolbar draws it for HTML and Markdown itself.
  const text = fileContent?.type === 'text';
  let viewSwitch: ReactNode = null;
  if (isJsonFile && text) {
    viewSwitch = (
      <ViewSwitch
        fileName={filePath}
        rendered={isJsonTreeView}
        onRenderedChange={setIsJsonTreeView}
        renderedLabel={tI18nHardcoded.raw('i18nComplete.text4f50bda41e87')}
      />
    );
  } else if (headerSlot === undefined && isHtmlFile) {
    viewSwitch = <ViewSwitch fileName={filePath} rendered={isHtmlPreview} onRenderedChange={setIsHtmlPreview} />;
  } else if (headerSlot === undefined && hasPreviewToggle && text) {
    viewSwitch = <ViewSwitch fileName={filePath} rendered={isMarkdownPreview} onRenderedChange={setIsMarkdownPreview} />;
  }

  // `null` while the host toolbar mounts: render nothing rather than a row.
  if (headerSlot !== undefined) {
    return showHeader && headerSlot
      ? createPortal(
          <div className="flex shrink-0 items-center gap-1">
            {status}
            {viewSwitch}
            {editActions}
          </div>,
          headerSlot,
        )
      : null;
  }
  if (!showHeader) return null;

  return (
    <div className="border-border flex h-10 shrink-0 items-center gap-2 border-b px-3 py-1.5">
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {viewSwitch}
        {Breadcrumbs && <Breadcrumbs filePath={filePath} />}
        {status}
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        {editActions}

        {/* Additional header actions from parent */}
        {headerActions}

        <Hint
          side="bottom"
          label={tI18nHardcoded.raw('i18nComplete.textd6eafe823591')}
          disabledReason={!fileContent && !blobUrl && !rawBlob ? tWhy('nothingToDownload') : null}
        >
        <Button
          variant="outline"
          onClick={handleDownload}
          disabled={!fileContent && !blobUrl && !rawBlob}
          aria-label={tI18nHardcoded.raw('i18nComplete.textd6eafe823591')}
        >
          <DownloadIcon />
          {tI18nHardcoded.raw('i18nComplete.textd6eafe823591')}
        </Button>
        </Hint>
      </div>
    </div>
  );
}
