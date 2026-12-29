'use client';

import type { BotTask } from '@kortix/sdk';
import { memo, useEffect, useRef, useState } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { plainTextFromMarkdown } from '../../../markdown/inline-code-text';
import { Checkbox } from '../../../primitives/checkbox';
import { InlineMetaTime } from '../../../primitives/inline-meta';
import { Skeleton, SkeletonText } from '../../../primitives/skeleton';
import { TextShimmer } from '../../../primitives/text-shimmer';
import { shortAge } from './task-model';
import { planPlace } from '../work-progress';
import { TaskStatusGlyph, useTaskWhen } from './task-status';

/** The one leading slot of every row: all text starts on one x. The glyph and the checkbox have a `p-1` of room around them; `-my-1` keeps them level with the title's line. */
export const LEAD = '-my-1 box-content flex h-5 w-5 p-1 shrink-0 items-center justify-center';
/** One row of the panel: two lines, the lead slot and one trailing slot, all from the title's line down. As tall as the panel's other rows (`h-13`). */
export const ROW = 'group/row relative flex items-start gap-3 rounded-lg px-3 py-1.75 transition-colors duration-fast';
/** The button that opens a row: its hit area is the whole row. */
export const ROW_OPEN =
  'focus-visible:after:ring-ring flex min-w-0 flex-1 flex-col justify-center gap-0.5 text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset';
/** How long the filled check holds before the row leaves for Done: the hit registers. */
export const HIT_STOP_MS = 120;

/**
 * One task: the title and its age, then one line of what it is on now (the
 * current step, its result, or when it runs). On hover or focus the status
 * glyph turns into the Mark as done checkbox, in the same slot. A chat
 * reminder that fired (`kind: 'reminder'`) opens nothing.
 */
export const TaskRow = memo(function TaskRow({
  task,
  now,
  onOpen,
  onPrefetch,
  onDone,
}: {
  task: BotTask;
  now: number;
  onOpen: (task: BotTask) => void;
  onPrefetch: (taskId: string) => void;
  onDone: (task: BotTask) => void;
}) {
  const t = useTranslations('botTasks');
  const when = useTaskWhen();
  const locale = useLocale();
  const [checking, setChecking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const isTask = task.kind === 'task';
  const canClose = isTask && task.state === 'started';
  const complete = () => {
    if (checking) return;
    setChecking(true);
    timer.current = setTimeout(() => {
      setChecking(false);
      onDone(task);
    }, HIT_STOP_MS);
  };
  const line = rowDetail(task, t, when, now);
  // One line holds no markup: a summary's "[Report](url)" reads as its words.
  const text = plainTextFromMarkdown(line.text);
  const prefetch = () => {
    if (isTask) onPrefetch(task.task_id);
  };
  const at = task.updated_at || task.created_at;

  const lines = (
    <>
      <span className="text-foreground truncate text-sm leading-5">{task.title}</span>
      {/* The line keeps its height when it says nothing: every row is as tall. */}
      <span className="text-muted-foreground flex min-h-4 min-w-0 text-xs leading-4">
        {line.shimmer ? <TextShimmer className="min-w-0 truncate text-xs leading-4">{text}</TextShimmer> : <span className="min-w-0 truncate tabular-nums">{text}</span>}
      </span>
    </>
  );

  return (
    <li data-task-id={task.task_id} className={cn(ROW, isTask && 'hover:bg-hover')} onPointerEnter={prefetch}>
      <span className={cn(LEAD, 'z-10')}>
        <span className={cn('flex', canClose && 'group-focus-within/row:hidden group-hover/row:hidden', checking && 'hidden')}>
          <TaskStatusGlyph task={task} />
        </span>
        {canClose ? (
          <Checkbox
            variant="black"
            aria-label={t('row.markDone', { title: task.title })}
            checked={checking}
            onCheckedChange={(next) => next && complete()}
            className={cn('hidden group-focus-within/row:flex group-hover/row:flex', checking && 'flex')}
          />
        ) : null}
      </span>
      {isTask ? (
        <button type="button" onClick={() => onOpen(task)} onFocus={prefetch} className={ROW_OPEN}>
          {lines}
        </button>
      ) : (
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">{lines}</span>
      )}
      {/* A reminder's second line is its time: an age beside it would read as when it runs. */}
      {isTask ? (
        <span className="text-muted-foreground flex h-5 shrink-0 items-center text-xs whitespace-nowrap tabular-nums">
          <InlineMetaTime date={at}>{shortAge(at, now, locale)}</InlineMetaTime>
        </span>
      ) : null}
    </li>
  );
});

/** The second line of a row: the information the person scans for. */
function rowDetail(
  task: BotTask,
  t: ReturnType<typeof useTranslations<'botTasks'>>,
  when: ReturnType<typeof useTaskWhen>,
  now: number,
): { text: string; shimmer?: boolean } {
  if (task.kind === 'reminder' && task.status === 'done') return { text: when(task.done_at, now) };
  if (task.kind === 'reminder' || task.status === 'scheduled') return { text: task.next_at ? when(task.next_at, now) : (task.current_step ?? '') };
  if (task.status === 'working') {
    // The step, and where it stands in the plan.
    const place = planPlace(task.steps);
    if (task.current_step) return { text: place && place.total > 1 ? t('row.step', { title: task.current_step, number: place.number, total: place.total }) : task.current_step, shimmer: true };
    return task.steps.length === 0 ? { text: t('planning'), shimmer: true } : { text: '' };
  }
  if (task.status === 'needs_you') return { text: task.current_step ?? task.summary ?? t('row.waiting') };
  return { text: task.summary ?? task.current_step ?? '' };
}

const SKELETON_TITLES = ['w-3/5', 'w-4/5', 'w-2/5'];
const SKELETON_LINES = ['w-4/5', 'w-3/5', 'w-11/12'];

/** Loading rows in the loaded layout. */
export function TaskRowsSkeleton({ label, rows = 3 }: { label?: string; rows?: number }) {
  return (
    <ul aria-busy={label ? true : undefined} aria-label={label} aria-hidden={label ? undefined : true} className="px-1.5">
      {Array.from({ length: rows }, (_, index) => (
        <li key={index} aria-hidden className={ROW}>
          <span className={LEAD}>
            <Skeleton className="size-4 rounded-full py-0 motion-reduce:animate-none" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <SkeletonText className="h-5 text-sm" barClassName={SKELETON_TITLES[index % SKELETON_TITLES.length]} />
            <SkeletonText className="h-4 text-xs" barClassName={SKELETON_LINES[index % SKELETON_LINES.length]} />
          </span>
        </li>
      ))}
    </ul>
  );
}
