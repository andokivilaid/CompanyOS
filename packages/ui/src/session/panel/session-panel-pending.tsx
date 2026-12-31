import { useTranslations } from '../../i18n';
import { CloseButton } from '../../files/viewer/viewer-chrome';
import { SESSION_BAR_CLASS } from '../../internal/layout/panel-chrome';
import Loading from '../../primitives/loading';

/** The side panel while the code of the panel or of Preview downloads: never blank, always closable. */
export function SessionPanelPending({ preview, onClose }: { preview?: boolean; onClose?: () => void }) {
  const t = useTranslations('hardcodedUi.i18nComplete');
  return (
    <div className="flex h-full flex-col">
      {onClose && (
        <div className={`${SESSION_BAR_CLASS} justify-end px-2`}>
          <CloseButton onClose={onClose} />
        </div>
      )}
      <div role="status" className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-4 text-sm">
        <Loading />
        {preview ? t.raw('textc4cf2b2ccb5d') : t.raw('textba3bbbe10d8b')}
      </div>
    </div>
  );
}
