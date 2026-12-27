'use client';

/**
 * A session's history in the transcript (P5.6), drawn from the session log through the SDK
 * (`sessionLogRestoreNotice`, `isSessionLogRestoreNote`, `sessionLogHarnessSwitches`,
 * `sessionLogReferencedTexts`):
 * - `RestoreNotice`: what a partial restore could not bring back, at the top of the transcript,
 *   dismissible per restore.
 * - `TranscriptMarker`: one line in the transcript, rule, pill, rule (the compaction marker's
 *   grammar), for the restore note and for a harness switch.
 * - `FullTextControl`: a turn that shows a 16 kB preview of a long text loads the whole text
 *   on request, never on its own: inline up to 1 MB in all; above it the large texts download
 *   as files and the small ones still show inline (`sessionLogFullTextAction`,
 *   `sessionLogFullTextPlan`).
 */
import { ArrowsLeftRightIcon, ClockCounterClockwiseIcon, XIcon } from '@phosphor-icons/react';
import {
  sessionLogFullTextAction,
  sessionLogReferencedTexts,
  type SessionLogMessage,
  type SessionLogReferencedText,
  type SessionLogRestoreNotice,
  type SessionLogTurn,
} from '@kortix/sdk';
import { useContext, useMemo, type ComponentType, type ReactNode } from 'react';

import { Button } from '../../primitives/button';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertActions as BannerAlertActions, AlertMedia as BannerAlertMedia } from '../../primitives/alert';
import { useLocale, useTranslations } from '../../i18n';
import { MessageTimeLabel } from '../turn/message-time-label';
import { modelSwitchName, type ModelSwitch } from './model-switches';
import { TranscriptRowsContext } from './transcript-rows';
import { cn } from '../../lib/utils';

/** A harness id as a person reads it. An id this list does not know shows as it is. */
const HARNESS_NAMES: Record<string, string> = { opencode: 'OpenCode', pi: 'pi' };
export const harnessName = (id: string) => HARNESS_NAMES[id] ?? id;

/** A text length in kB (or MB from 1 MB on), rounded up, in the viewer's locale. */
export function formatTextSize(bytes: number, locale: string): string {
  const mb = bytes >= 1024 * 1024;
  const value = mb ? Math.ceil((bytes / (1024 * 1024)) * 10) / 10 : Math.ceil(bytes / 1024);
  return new Intl.NumberFormat(locale, { style: 'unit', unit: mb ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 }).format(value);
}

/** The thread holds a message the model does not see that the hide toggle would remove. */
export const hasOutOfContext = (messages: readonly SessionLogMessage[] | undefined) =>
  !!messages?.some((m) => !m.in_context && m.status !== 'streaming');

/** One literal `t()` call per kind, so the i18n audit resolves every key. */
function missingLabel(
  t: ReturnType<typeof useTranslations>,
  kind: SessionLogRestoreNotice['missing'][number]['kind'],
  count: number,
): string {
  switch (kind) {
    case 'message':
      return t('missingMessage', { count });
    case 'attachment':
      return t('missingAttachment', { count });
    case 'text':
      return t('missingText', { count });
    case 'tool_input':
      return t('missingToolInput', { count });
    case 'tool_result':
      return t('missingToolResult', { count });
    case 'cut_point':
      return t('missingCutPoint', { count });
    default:
      return t('missingOther', { count });
  }
}

export function RestoreNotice({ notice, onDismiss }: { notice: SessionLogRestoreNotice; onDismiss: () => void }) {
  const t = useTranslations('sessionUi.history');
  const locale = useLocale();
  const listFormat = useMemo(() => new Intl.ListFormat(locale, { style: 'narrow', type: 'unit' }), [locale]);
  const items = listFormat.format(
    notice.missing.map((m) => missingLabel(t, m.kind, m.count)),
  );
  return (
    // `info`: the neutral tone keeps `Alert`'s default fill under a hairline (two boundaries).
    <BannerAlert variant="default" role="status" data-restore-notice="" className="mb-6 rounded-lg"><BannerAlertMedia><ClockCounterClockwiseIcon /></BannerAlertMedia><BannerAlertTitle>{t('restoreTitle')}</BannerAlertTitle><BannerAlertDescription>
      {notice.missing.length > 0 && <span>{t('restoreMissing', { items })} </span>}
      {t('restoreAgent')}
    </BannerAlertDescription><BannerAlertActions>{<Button variant="ghost" size="icon" onClick={onDismiss} aria-label={t('restoreDismiss')} className="text-muted-foreground">
          <XIcon className="size-4" />
        </Button>}</BannerAlertActions></BannerAlert>
  );
}

function TranscriptMarker({ icon: Icon, label, kind, meta }: { icon: ComponentType<{ className?: string }>; label: string; kind: string; meta?: ReactNode }) {
  return (
    <div role="note" data-transcript-marker={kind} className="flex items-center gap-2 py-2">
      <div className="bg-border h-px flex-1" />
      <div className="bg-muted flex min-w-0 max-w-[85%] items-center gap-2 rounded-lg px-3 py-1.5">
        <Icon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="text-muted-foreground min-w-0 truncate text-xs">{label}</span>
        {meta ? (
          <span className="text-muted-foreground flex shrink-0 items-center gap-2 text-xs">
            <span aria-hidden>·</span>
            {meta}
          </span>
        ) : null}
      </div>
      <div className="bg-border h-px flex-1" />
    </div>
  );
}

export function RestoreNoteMarker() {
  const t = useTranslations('sessionUi.history');
  return <TranscriptMarker kind="restore" icon={ClockCounterClockwiseIcon} label={t('restoreNote')} />;
}

export function HarnessSwitchMarker({ harness }: { harness: string }) {
  const t = useTranslations('sessionUi.history');
  return <TranscriptMarker kind="harness" icon={ArrowsLeftRightIcon} label={t('harnessSwitch', { harness: harnessName(harness) })} />;
}

/** A model switch, between the turns it fell between (`placeModelSwitches`): who switched to
 *  what, and when. */
export function ModelSwitchMarker({ change, models }: { change: ModelSwitch; models?: Parameters<typeof modelSwitchName>[0] }) {
  const t = useTranslations('sessionUi.history');
  const to = modelSwitchName(models, change.to);
  const from = change.from ? modelSwitchName(models, change.from) : null;
  const label = change.byAgent
    ? from ? t('modelSwitchAgentFrom', { from, to }) : t('modelSwitchAgent', { to })
    : from ? t('modelSwitchFrom', { from, to }) : t('modelSwitch', { to });
  return (
    <TranscriptMarker
      kind="model"
      icon={ArrowsLeftRightIcon}
      label={label}
      meta={change.at !== null ? <MessageTimeLabel timestamp={change.at} /> : undefined}
    />
  );
}

/** The switches drawn at one place in the transcript. A channel thread that shows messages only
 *  draws none; its message rows own their gutters, so the switches take the same. */
export function ModelSwitchMarkers({
  switches,
  models,
  className,
}: {
  switches: readonly ModelSwitch[];
  models?: Parameters<typeof modelSwitchName>[0];
  className?: string;
}) {
  const rows = useContext(TranscriptRowsContext);
  if (rows?.messagesOnly) return null;
  return (
    <div data-model-switches="" className={cn(className, rows && 'px-5')}>
      {switches.map((change) => (
        <ModelSwitchMarker key={change.id} change={change} models={models} />
      ))}
    </div>
  );
}

export type FullTextState = 'idle' | 'loading' | 'error';

/** The texts a turn shows as a 16 kB preview (`sessionLogReferencedTexts`), once per turn object. */
const turnReferencedTexts = new WeakMap<SessionLogTurn, SessionLogReferencedText[]>();
export function referencedTextsOf(turn: SessionLogTurn): SessionLogReferencedText[] {
  let refs = turnReferencedTexts.get(turn);
  if (!refs) turnReferencedTexts.set(turn, (refs = sessionLogReferencedTexts([turn.user, ...turn.assistant])));
  return refs;
}

/** The full-text control of one turn, or nothing when the turn shows no preview. */
export function TurnFullText({
  turn,
  state,
  onLoad,
}: {
  turn: SessionLogTurn;
  state: FullTextState;
  onLoad: (turnId: string, refs: readonly SessionLogReferencedText[]) => void;
}) {
  const refs = referencedTextsOf(turn);
  if (refs.length === 0) return null;
  return (
    <FullTextControl
      count={refs.length}
      bytes={refs.reduce((n, r) => n + r.bytes, 0)}
      download={sessionLogFullTextAction(refs) === 'download'}
      state={state}
      onLoad={() => onLoad(turn.id, refs)}
    />
  );
}

function FullTextControl({ count, bytes, download, state, onLoad }: { count: number; bytes: number; download: boolean; state: FullTextState; onLoad: () => void }) {
  const t = useTranslations('sessionUi.history');
  const locale = useLocale();
  const loading = state === 'loading';
  return (
    <div data-full-text-control={state} className="text-muted-foreground mt-2.5 flex flex-wrap items-center gap-2 text-xs">
      <span>{state === 'error' ? t('fullTextError') : t('fullTextPreview', { count })}</span>
      <Button type="button" variant="outline" disabled={loading} aria-busy={loading || undefined} onClick={onLoad}>
        {state === 'error' ? t('fullTextRetry') : t(download ? 'fullTextDownload' : 'fullTextShow', { size: formatTextSize(bytes, locale) })}
      </Button>
    </div>
  );
}
