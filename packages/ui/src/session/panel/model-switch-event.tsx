import { useTranslations } from '../../i18n';
/** The canonical audit timeline keeps this record even after inbox delivery. */
export function ModelSwitchEvent({
  summary,
}: {
  summary: Record<string, unknown> | null | undefined;
}) {
  const t = useTranslations('sessionModelSwitch');
  if (typeof summary?.to !== 'string') return null;
  return (
    <div className="text-muted-foreground mt-1 min-w-0 space-y-1 text-xs">
      <p className="break-all font-mono text-foreground">
        {typeof summary.from === 'string' ? summary.from : '—'} → {summary.to}
      </p>
      <p className="break-all">
        {typeof summary.actor_session_id === 'string'
          ? t('agentSession', { id: summary.actor_session_id })
          : t('human')}
      </p>
      {typeof summary.prompt === 'string' ? (
        <p className="whitespace-pre-wrap break-words">{summary.prompt}</p>
      ) : null}
    </div>
  );
}
