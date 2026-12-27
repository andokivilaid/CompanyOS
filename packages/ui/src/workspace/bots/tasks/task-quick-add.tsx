'use client';

import { ApiError, generateSessionId } from '@kortix/sdk';
import { useCreateBotTask } from '@kortix/sdk/react';
import { useId, useState } from 'react';

import { useTranslations } from '../../../i18n';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../../primitives/input-group';
import { errorToast } from '../../../primitives/toast';
import { quickAddTitle, TASK_TITLE_MAX } from './task-model';
import { useTaskWhen } from './task-status';

/**
 * "Add a task": a labelled box, Enter starts the task at once
 * (optimistic, `useCreateBotTask`), the row is the feedback, and the field
 * clears for the next one. A refusal takes the row back out and says why, with
 * a Retry that sends the same task (the same `task_id`, so a create that did
 * land is not made twice).
 */
export function TaskQuickAdd({ projectId, botId, botName }: { projectId: string; botId: string; botName: string }) {
  const t = useTranslations('botTasks');
  const when = useTaskWhen();
  const inputId = useId();
  const [text, setText] = useState('');
  const create = useCreateBotTask(projectId, botId);

  const send = (draft: { title: string; task_id: string }) =>
    create.mutate(draft, {
      onError: (error) => {
        const retryAt = error instanceof ApiError ? retryAtOf(error) : null;
        errorToast(retryAt ? t('toast.limit', { time: when(retryAt) }) : t('toast.addFailed'), {
          description: draft.title,
          actions: [{ label: t('toast.retry'), onClick: () => send(draft) }],
        });
      },
    });

  return (
    <InputGroup>
      <InputGroupAddon align="block-start" className="px-3">
        <label htmlFor={inputId}>{t('add.label')}</label>
      </InputGroupAddon>
      <InputGroupInput
        id={inputId}
        value={text}
        maxLength={TASK_TITLE_MAX}
        placeholder={t('add.placeholder', { bot: botName })}
        enterKeyHint="send"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey) {
            event.preventDefault();
            const title = quickAddTitle(text, TASK_TITLE_MAX);
            if (!title) return;
            setText('');
            send({ title, task_id: generateSessionId() });
          }
        }}
      />
    </InputGroup>
  );
}

/** `retry_at` of a 409 `bot_task_limit`, when the server sent one. */
export function retryAtOf(error: ApiError): string | null {
  for (const source of [error.details, error.data, error.detail]) {
    const value = source && typeof source === 'object' ? (source as { retry_at?: unknown }).retry_at : undefined;
    if (typeof value === 'string') return value;
  }
  return null;
}
