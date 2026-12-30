'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { Close } from '../../icons/close';
import { Button } from '../../primitives/button';
import { STATUS_RING } from '../../primitives/status-ring';
import { STATUS_TEXT } from '../../primitives/status';
import { XCircleIcon } from '@phosphor-icons/react';

/** One file of a send on its way to the Drive. */
export interface SendUpload {
  id: number;
  name: string;
  /** 0 to 1. */
  progress: number;
  /** It failed and waits for one of these. */
  failed?: { retry: () => void; cancel: () => void };
}

export interface UploadJob {
  name: string;
  send: (onProgress: (sent: number, total: number) => void) => Promise<unknown>;
}

/**
 * The uploads of one send. `upload` resolves once every file is up. A file
 * that fails stays in the list with Retry; Cancel rejects, and the send gives
 * its draft back.
 */
export function useSendUploads(): { uploads: readonly SendUpload[]; upload: (jobs: readonly UploadJob[]) => Promise<void> } {
  const [uploads, setUploads] = useState<readonly SendUpload[]>([]);
  const nextId = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const upload = useCallback(async (jobs: readonly UploadJob[]) => {
    if (jobs.length === 0) return;
    const entries = jobs.map((job) => ({ job, id: (nextId.current += 1) }));
    const patch = (id: number, next: Partial<SendUpload>) => mounted.current && setUploads((list) => list.map((entry) => (entry.id === id ? { ...entry, ...next } : entry)));
    setUploads((list) => [...list, ...entries.map(({ job, id }) => ({ id, name: job.name, progress: 0 }))]);
    try {
      await Promise.all(
        entries.map(async ({ job, id }) => {
          for (;;) {
            try {
              await job.send((sent, total) => patch(id, { progress: total > 0 ? sent / total : 0 }));
              patch(id, { progress: 1 });
              return;
            } catch (error) {
              // The chat is gone: nobody can press Retry.
              if (!mounted.current) throw error;
              await new Promise<void>((resolve, reject) => patch(id, { failed: { retry: resolve, cancel: () => reject(error) } }));
              patch(id, { failed: undefined, progress: 0 });
            }
          }
        }),
      );
    } finally {
      const ids = new Set(entries.map((entry) => entry.id));
      if (mounted.current) setUploads((list) => list.filter((entry) => !ids.has(entry.id)));
    }
  }, []);
  return { uploads, upload };
}

/** A thin ring that fills with the upload. */
function UploadRing({ progress }: { progress: number }) {
  const length = 2 * Math.PI * STATUS_RING.RADIUS;
  return (
    <svg aria-hidden viewBox={`0 0 ${STATUS_RING.BOX} ${STATUS_RING.BOX}`} className="text-muted-foreground size-4 shrink-0 -rotate-90" fill="none" stroke="currentColor" strokeWidth={STATUS_RING.STROKE}>
      <circle cx={STATUS_RING.CENTER} cy={STATUS_RING.CENTER} r={STATUS_RING.RADIUS} opacity={0.25} />
      <circle cx={STATUS_RING.CENTER} cy={STATUS_RING.CENTER} r={STATUS_RING.RADIUS} strokeDasharray={length} strokeDashoffset={length * (1 - Math.min(1, progress))} strokeLinecap="round" />
    </svg>
  );
}

/** Over the message box while a send uploads its files: "Uploading 2 files, then it sends", and each file's own ring. */
export function UploadStatus({ uploads }: { uploads: readonly SendUpload[] }) {
  const t = useTranslations('botPage.chat.uploads');
  const tChat = useTranslations('botPage.chat');
  if (uploads.length === 0) return null;
  return (
    <div role="status" data-testid="send-uploads" className="bg-muted mb-1.5 flex flex-col gap-1 rounded-2xl px-4 py-2">
      <p className="text-muted-foreground text-xs">{t('sending', { count: uploads.length })}</p>
      <ul className="flex flex-col gap-0.5">
        {uploads.map((upload) => (
          <li key={upload.id} className="flex h-6 min-w-0 items-center gap-2 text-sm">
            {upload.failed ? <XCircleIcon aria-hidden className={`size-4 shrink-0 ${STATUS_TEXT.destructive}`} /> : <UploadRing progress={upload.progress} />}
            <span className="min-w-0 truncate">{upload.name}</span>
            {upload.failed ? (
              <>
                <Button variant="ghost" size="xs" onClick={upload.failed.retry}>
                  {tChat('retry')}
                </Button>
                <Button variant="ghost" size="icon-xs" aria-label={t('cancel')} onClick={upload.failed.cancel}>
                  <Close />
                </Button>
              </>
            ) : (
              <span className="text-muted-foreground text-xs tabular-nums">{`${Math.round(upload.progress * 100)}%`}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
