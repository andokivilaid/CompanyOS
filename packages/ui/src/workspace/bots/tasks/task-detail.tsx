'use client';

import { ApiError, type BotTask, type BotTaskDetail, type BotTaskOutput } from '@kortix/sdk';
import { useBotTask, useBotTaskReply, useUpdateBotTask } from '@kortix/sdk/react';
import { ArchiveIcon, ArrowCounterClockwiseIcon, ArrowUpRightIcon, CaretLeftIcon, CheckIcon, DotsThreeIcon, PencilSimpleIcon } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useLocale, useTranslations } from '../../../i18n';
import { useFilePreviewStore } from '../../../internal/stores/file-preview-store';
import { uiRoutes } from '../../../lib/routes';
import { cn } from '../../../lib/utils';
import { appendMentionRefs } from '../../../internal/lib/project-preamble';
import { Button } from '../../../primitives/button';
import { ButtonGroup } from '../../../primitives/button-group';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../primitives/dropdown-menu';
import { ErrorState } from '../../../primitives/error-state';
import Hint from '../../../primitives/hint';
import { Input } from '../../../primitives/input';
import { InlineMeta, InlineMetaTime } from '../../../primitives/inline-meta';
import { Skeleton } from '../../../primitives/skeleton';
import { errorToast } from '../../../primitives/toast';
import { UiLink as Link } from '../../../providers/ui-provider';
import { useSteerSession } from '../../../session/agents/steer-session';
import type { AttachmentSubmission } from '../../../session/composer/attachment-submission';
import { SessionChatInput, type AttachedFile, type TrackedMention } from '../../../session/composer/session-chat-input';
import { promptFileParts } from '../../../session/composer/uploaded-file-refs';
import { showFileTypeIcon } from '../../../session/tool/shared/show-helpers';
import { BOT_CARD_CLASS } from '../bot-composer';
import { BotTaskSteps, shownSteps } from '../bot-task-steps';
import { useAgentMentions } from '../use-agent-mentions';
import { HIT_STOP_MS } from './task-row';
import { differentFrom, TASK_TITLE_MAX } from './task-model';
import { TaskStatusGlyph, useTaskStatusWord, useTaskWhen } from './task-status';
import { TaskAsks, TaskThread } from './task-thread';

export interface TaskDetailProps {
  projectId: string;
  taskId: string;
  /** Back to the list. */
  onBack: () => void;
  /** The panel's close button, at the end of the header. */
  close: ReactNode;
  /** Mark as done, with its toast and its Undo. */
  onDone: (task: BotTask) => void;
  onArchive: (task: BotTask) => void;
  /** Start a suggestion: its plan shows here first. */
  onStart: (task: BotTask) => void;
}

/**
 * One task in the list's place: the header (back, then Mark as done or
 * Reopen grouped with ⋯, close), the title, a one-line summary while there is no
 * result yet, its status, what it waits on the person for, its files, its
 * steps, its result and replies, and "Reply to task" at the bottom. Paints at
 * once from the list row (`useBotTask` placeholder), then the full read fills
 * the report and the files.
 */
export function TaskDetail({ projectId, taskId, onBack, close, onDone, onArchive, onStart }: TaskDetailProps) {
  const t = useTranslations('botTasks');
  const query = useBotTask(projectId, taskId);
  const task = query.data;
  if (task) return <LoadedDetail projectId={projectId} task={task} onBack={onBack} close={close} onDone={onDone} onArchive={onArchive} onStart={onStart} />;
  const missing = query.error instanceof ApiError && query.error.status === 404;
  return (
    <DetailFrame header={<DetailHeader onBack={onBack}>{close}</DetailHeader>}>
      {query.isError ? (
        <ErrorState
          size="sm"
          className="py-16"
          title={missing ? t('detail.notFound') : t('detail.loadFailed')}
          description={missing ? t('detail.notFoundDescription') : t('loadFailedDescription')}
          action={
            missing ? undefined : (
              <Button variant="outline" onClick={() => void query.refetch()}>
                {t('tryAgain')}
              </Button>
            )
          }
        />
      ) : (
        <div aria-busy className="flex flex-col gap-2.5">
          <Skeleton className="h-4 w-3/5 rounded-full py-0" />
          <Skeleton className="h-3 w-4/5 rounded-full py-0" />
          <Skeleton className="h-2.5 w-2/5 rounded-full py-0" />
        </div>
      )}
    </DetailFrame>
  );
}

function LoadedDetail({ projectId, task, onBack, close, onDone, onArchive, onStart }: Omit<TaskDetailProps, 'taskId'> & { task: BotTaskDetail }) {
  const t = useTranslations('botTasks');
  const statusWord = useTaskStatusWord();
  const update = useUpdateBotTask(projectId);
  const [renaming, setRenaming] = useState(false);
  const [checking, setChecking] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const closed = task.state === 'done' || task.state === 'archived';
  // A suggestion has not started: the detail shows its plan and Start task, not Mark as done or a reply.
  const suggestion = task.state === 'suggested';
  const live = task.status === 'working' || task.status === 'needs_you';
  const runStatus = live ? 'running' : task.status === 'failed' ? 'failed' : 'done';
  const steps = shownSteps({ status: runStatus, steps: task.steps });
  // Said once: the result below opens with the same sentence, and a brief often repeats the title.
  // A suggestion says its whole why: it is all the person reads before Start.
  const summary = task.report ? null : differentFrom(task.title, suggestion ? (task.brief || task.summary) : (task.summary ?? firstSentence(task.brief)));

  const markDone = () => {
    if (closed || checking) return;
    setChecking(true);
    timer.current = setTimeout(() => {
      setChecking(false);
      onDone(task);
    }, HIT_STOP_MS);
  };
  const reopen = () =>
    update.mutate(
      { taskId: task.task_id, input: { state: 'started' } },
      { onError: () => errorToast(t('toast.reopenFailed'), { actions: [{ label: t('toast.retry'), onClick: reopen }] }) },
    );
  const rename = (title: string) => {
    setRenaming(false);
    const next = title.replace(/\s+/g, ' ').trim().slice(0, TASK_TITLE_MAX);
    if (!next || next === task.title) return;
    update.mutate(
      { taskId: task.task_id, input: { title: next } },
      { onError: () => errorToast(t('toast.renameFailed'), { actions: [{ label: t('toast.retry'), onClick: () => rename(next) }] }) },
    );
  };

  const header = (
    <DetailHeader onBack={onBack}>
      {/* Mark as done while the task is open, Re-open once it is closed; a suggestion has neither. */}
      <ButtonGroup>
        {suggestion ? null : closed ? (
          <Button variant="outline" onClick={reopen}>
            <ArrowCounterClockwiseIcon />
            {t('detail.reopen')}
          </Button>
        ) : (
          <Button variant="outline" onClick={markDone}>
            <CheckIcon weight={checking ? 'bold' : 'regular'} className={cn(checking && 'text-kortix-green')} />
            {t('detail.markDone')}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon" aria-label={t('detail.more')}>
              <DotsThreeIcon weight="bold" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {task.session_id ? (
              <DropdownMenuItem asChild>
                <Link href={uiRoutes().session(projectId, task.session_id)}>
                  <ArrowUpRightIcon />
                  {t('detail.openSession')}
                </Link>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => setRenaming(true)}>
              <PencilSimpleIcon />
              {t('detail.rename')}
            </DropdownMenuItem>
            {task.state !== 'archived' ? (
              <DropdownMenuItem onSelect={() => onArchive(task)}>
                <ArchiveIcon />
                {t('detail.archive')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
      {close}
    </DetailHeader>
  );

  return (
    // A done task keeps "Reply to task": a reply re-opens it. An archived one takes none.
    <DetailFrame header={header} footer={task.state === 'archived' || suggestion ? null : <TaskReply projectId={projectId} task={task} />}>
      <div className="flex flex-col gap-2">
        {renaming ? (
          <Input
            autoFocus
            defaultValue={task.title}
            maxLength={TASK_TITLE_MAX}
            aria-label={t('detail.renameLabel')}
            onBlur={(event) => rename(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') rename(event.currentTarget.value);
              if (event.key === 'Escape') {
                event.stopPropagation();
                setRenaming(false);
              }
            }}
          />
        ) : (
          <h2 className="text-foreground text-base font-medium text-balance">{task.title}</h2>
        )}
        {summary ? <p className="text-foreground text-sm text-pretty">{summary}</p> : null}
        <InlineMeta>
          <span className="flex items-center gap-1.5">
            <TaskStatusGlyph task={task} className="size-3.5 [&_svg]:size-3.5" />
            <span className="text-foreground">{task.status === 'scheduled' && task.next_at ? <ScheduledWord task={task} /> : statusWord(task.status)}</span>
          </span>
          <InlineMetaTime date={task.updated_at}>
            <UpdatedAgo at={task.updated_at} />
          </InlineMetaTime>
        </InlineMeta>
      </div>
      {task.session_id && (task.status === 'needs_you' || task.open_ask_ids.length > 0) ? <TaskAsks projectId={projectId} sessionId={task.session_id} /> : null}
      {task.outputs.length > 0 && task.session_id ? <TaskOutputs projectId={projectId} sessionId={task.session_id} outputs={task.outputs} /> : null}
      <BotTaskSteps steps={steps} fold times planning={task.status === 'working'} />
      <TaskThread projectId={projectId} task={task} live={live} />
      {suggestion ? (
        <div>
          <Button onClick={() => onStart(task)}>{t('detail.startTask')}</Button>
        </div>
      ) : null}
    </DetailFrame>
  );
}

/** "Scheduled • 4:06 PM": the absolute time, so a wrong time is caught at a glance. */
function ScheduledWord({ task }: { task: Pick<BotTask, 'next_at' | 'status'> }) {
  const statusWord = useTaskStatusWord();
  const when = useTaskWhen();
  return (
    <span className="tabular-nums">
      {statusWord(task.status)} <span aria-hidden>•</span> {when(task.next_at)}
    </span>
  );
}

const updatedRtfFormatters = new Map<string, Intl.RelativeTimeFormat>();
function getUpdatedRtf(locale: string): Intl.RelativeTimeFormat {
  let formatter = updatedRtfFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    updatedRtfFormatters.set(locale, formatter);
  }
  return formatter;
}

/** "Updated 9m ago", in the locale's words, moving once a minute. */
function UpdatedAgo({ at }: { at: string }) {
  const t = useTranslations('botTasks.detail');
  const locale = useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const minutes = Math.round((Date.parse(at) - now) / 60_000);
  const rtf = getUpdatedRtf(locale);
  const ago =
    Math.abs(minutes) < 60
      ? rtf.format(Math.min(0, minutes), 'minute')
      : Math.abs(minutes) < 1440
        ? rtf.format(Math.round(minutes / 60), 'hour')
        : rtf.format(Math.round(minutes / 1440), 'day');
  return <span className="tabular-nums">{t('updated', { time: ago })}</span>;
}

/** The files the task delivered: a card each, the type's glyph, the name and the file; a click opens the preview. */
function TaskOutputs({ projectId, sessionId, outputs }: { projectId: string; sessionId: string; outputs: readonly BotTaskOutput[] }) {
  const t = useTranslations('botTasks.detail');
  const open = (path: string) => useFilePreviewStore.getState().openPreview(path, undefined, undefined, { projectId, sessionId });
  return (
    <ul aria-label={t('outputs')} className="flex flex-wrap gap-2">
      {outputs.map((output) => {
        const name = output.path.replace(/\/+$/, '').split('/').pop() || output.path;
        return (
          <li key={output.path} className="max-w-60 min-w-0">
            <button
              type="button"
              onClick={() => open(output.path)}
              title={output.path}
              className="border-border hover:bg-hover focus-visible:ring-ring flex w-full min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
            >
              <span className="text-muted-foreground flex size-4 shrink-0 items-center justify-center">{showFileTypeIcon(output.kind, output.path, 'size-4')}</span>
              <span className="text-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * "Reply to task": the chat's own composer (`SessionChatInput`, the Bot chat's
 * one-row card), with the session-only chrome off. Text goes through the task
 * route: the bubble shows at once and the task turns Working, and a reply
 * re-opens a finished task. Files go to the task's session the way the Bot
 * chat sends them. Enter sends, Shift+Enter starts a new line.
 */
function TaskReply({ projectId, task }: { projectId: string; task: BotTaskDetail }) {
  const t = useTranslations('botTasks');
  const reply = useBotTaskReply(projectId, task.task_id);
  const steer = useSteerSession(projectId);
  const sessionId = task.session_id;
  const mentionSources = useAgentMentions(projectId, task.bot_id);
  const draftScope = useMemo(() => (sessionId ? { kind: 'session' as const, sessionId } : null), [sessionId]);
  const send = async (text: string, files?: AttachedFile[], mentions?: TrackedMention[], attachments?: AttachmentSubmission) => {
    const message = appendMentionRefs(text.trim(), mentions);
    if (!sessionId || (!message && !files?.length)) return;
    try {
      if (files?.length) {
        const parts = promptFileParts(files, attachments ? await attachments.whenReady() : []);
        await steer.mutateAsync({ sessionId, text: message, files: parts });
      } else {
        await reply.mutateAsync({ text: message });
      }
      attachments?.release();
    } catch (error) {
      errorToast(t('toast.replyFailed'));
      // The composer gives the draft back.
      throw error;
    }
  };
  return (
    <SessionChatInput
      inline
      cardClassName={BOT_CARD_CLASS}
      {...mentionSources}
      projectId={projectId}
      sessionId={sessionId ?? undefined}
      draftScope={draftScope}
      hideAgentPicker
      hideModelPicker
      hideContextMeter
      disabled={!sessionId}
      underbarPlacement="inline"
      slashMenuPlacement="above"
      parentClassName="max-w-none px-0"
      placeholder={sessionId ? t('detail.reply') : t('detail.starting')}
      hint={sessionId ? t('detail.reply') : t('detail.starting')}
      isSending={reply.isPending || steer.isPending}
      onSend={send}
    />
  );
}

/** The detail's header row: back to the list on the left, the controls and the panel's close on the right. */
function DetailHeader({ onBack, children }: { onBack: () => void; children?: ReactNode }) {
  const t = useTranslations('botTasks.detail');
  return (
    <div className="kx-titlebar-row flex h-11 shrink-0 items-center gap-1 px-2">
      <Hint side="bottom" label={t('back')}>
        <Button variant="ghost" size="icon" aria-label={t('back')} onClick={onBack}>
          <CaretLeftIcon />
        </Button>
      </Hint>
      <div className="flex-1" />
      {children}
    </div>
  );
}

/** The detail's column: the header, one scroller with the content, and the composer under it. */
function DetailFrame({ header, children, footer }: { header: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 pt-2 pb-10">{children}</div>
      </div>
      {footer ? <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4">{footer}</div> : null}
    </section>
  );
}

/** The brief's first sentence: the summary of a task that has no report yet. Pure. */
function firstSentence(text: string | null | undefined): string | null {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const end = flat.search(/[.!?](\s|$)/);
  return end > 0 ? flat.slice(0, end + 1) : flat;
}
