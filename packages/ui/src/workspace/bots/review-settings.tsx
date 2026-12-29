'use client';

import type { Bot } from '@kortix/sdk';
import { useBots, useFeatureFlag, useUnifiedTriggers, useUpdateBot } from '@kortix/sdk/react';
import { ShieldCheckIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import { EditorSection, SettingRow } from '../../customize/sections/view/agent-editor-primitives';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { NEEDS_INPUT_PRIMARY_BUTTON } from '../../session/prompts/needs-input-status';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../primitives/dialog';
import { Item, ItemActions, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '../../primitives/item';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../primitives/select';
import { Textarea } from '../../primitives/textarea';

type Props = { projectId: string; bot: Bot };
type Policy = NonNullable<Bot['review_policy']>;
type Rule = NonNullable<Policy['workflows']>[string];
// Select values cannot be empty: these stand for "no workflow override" and "the built-in reviewer".
const AGENT_DEFAULT = '__agent_default__';
const BUILTIN_REVIEWER = '__kortix_reviewer__';

/** Review settings and their chat suggestion exist only while `review_outcome` is on. */
export function ReviewSettings(props: Props & { suggest?: boolean; waiting?: boolean }) {
  return useFeatureFlag(props.projectId, 'review_outcome').enabled === true ? <AgentReviewSettings {...props} /> : null;
}

function AgentReviewSettings({ projectId, bot, suggest = false, waiting = false }: Props & { suggest?: boolean; waiting?: boolean }) {
  const t = useTranslations('botPage.reviewSettings');
  const [open, setOpen] = useState(false);
  const [show, setShow] = useState(false);
  const key = 'kortix.review.suggest.' + projectId + '.' + bot.bot_id;
  useEffect(() => {
    try {
      setShow(!localStorage.getItem(key));
    } catch {
      setShow(false);
    }
  }, [key]);
  // The suggestion follows a review: never over the work that waits, only after the person answered it.
  const [reviewed, setReviewed] = useState(false);
  if (waiting && !reviewed) setReviewed(true);
  if (!bot.access.configure) return null;
  const mode = bot.review_policy?.mode ?? 'human';
  if (suggest && (!show || bot.review_policy || waiting || !reviewed) && !open) return null;
  return (
    <>
      {suggest ? (
        // Opaque: the chat scrolls behind the dock this stands in.
        <Item size="sm" variant="outline" className="bg-popover border-kortix-blue mb-2 flex-nowrap max-sm:flex-col max-sm:items-stretch">
          <ItemMedia>
            <ShieldCheckIcon weight="fill" className="text-kortix-blue size-5" />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{t('suggest')}</ItemTitle>
            <ItemDescription className="max-sm:line-clamp-none">{t('explain')}</ItemDescription>
          </ItemContent>
          <ItemActions>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setShow(false);
                try {
                  localStorage.setItem(key, '1');
                } catch {
                  /*Dismiss for this visit.*/
                }
              }}
            >
              {t('dismiss')}
            </Button>
            <Button type="button" size="sm" className={NEEDS_INPUT_PRIMARY_BUTTON} onClick={() => setOpen(true)}>
              {t('setup')}
            </Button>
          </ItemActions>
        </Item>
      ) : (
        <div data-editor-focus="review" className="scroll-mt-6">
          <EditorSection title={t('title')}>
            <SettingRow label={t('mode')} help={bot.review_policy?.mode ? t(mode) : t('defaultMode')} inline>
              <Button type="button" variant="outline" onClick={() => setOpen(true)}>
                {t('edit')}
              </Button>
            </SettingRow>
          </EditorSection>
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        {open && <ReviewForm projectId={projectId} bot={bot} close={() => setOpen(false)} />}
      </Dialog>
    </>
  );
}

function ReviewForm({ projectId, bot, close }: Props & { close: () => void }) {
  const t = useTranslations('botPage.reviewSettings');
  const bots = useBots(projectId);
  const triggers = useUnifiedTriggers(projectId);
  const update = useUpdateBot(projectId);
  const [draft, setDraft] = useState<Policy>(bot.review_policy ?? {});
  const [scope, setScope] = useState('');
  const workflows = draft.workflows ?? {};
  const override = scope && Object.hasOwn(workflows, scope) ? workflows[scope] : undefined;
  const current = override ?? draft;
  const inherited = !!scope && !override;
  const candidates = (bots.data ?? []).filter((b) => b.bot_id !== bot.bot_id && b.access.use && !b.archived_at);
  const sources = new Map(
    (triggers.data?.triggers ?? [])
      .filter((a) => a.target.kind === 'agent' && a.target.agent === bot.bot_id)
      .map((a) => [a.id, a.name]),
  );
  for (const id of Object.keys(workflows)) if (!sources.has(id)) sources.set(id, id);
  function change(rule?: Rule) {
    if (!scope) {
      setDraft({ ...rule, workflows });
      return;
    }
    const next = { ...workflows };
    if (rule) next[scope] = rule;
    else delete next[scope];
    setDraft({ ...draft, workflows: next });
  }
  const { mode, reviewer, instructions } = current;
  const missing = !!reviewer && !candidates.some((b) => b.bot_id === reviewer);
  return (
    <DialogContent className="max-h-[90dvh] overflow-y-auto overscroll-contain sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{t('title')}</DialogTitle>
        <DialogDescription>{t('future', { name: bot.name })}</DialogDescription>
      </DialogHeader>
      <form
        className="grid min-w-0 gap-4 text-sm"
        aria-busy={update.isPending}
        onSubmit={(e) => {
          e.preventDefault();
          if (!update.isPending) update.mutate({ botId: bot.bot_id, input: { review_policy: draft } }, { onSuccess: close });
        }}
      >
        {sources.size > 0 && (
          <div className="grid min-w-0 gap-2">
            <span>{t('workflow')}</span>
            <Select name="scope" value={scope || AGENT_DEFAULT} onValueChange={(v) => setScope(v === AGENT_DEFAULT ? '' : v)}>
              <SelectTrigger aria-label={t('workflow')} className="w-full min-w-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AGENT_DEFAULT}>{t('default')}</SelectItem>
                {[...sources].map(([id, label]) => (
                  <SelectItem value={id} key={id}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="grid min-w-0 gap-2">
          <span>{t('mode')}</span>
          <Select
            name="mode"
            value={inherited ? 'inherit' : (mode ?? 'default')}
            onValueChange={(value) =>
              change(value === 'inherit' || value === 'default' ? undefined : { mode: value as Rule['mode'] })
            }
          >
            <SelectTrigger aria-label={t('mode')} className="w-full min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {scope ? (
                <SelectItem value="inherit">{t('inherit', { name: draft.mode ? t(draft.mode) : t('human') })}</SelectItem>
              ) : (
                <SelectItem value="default">{t('default')}</SelectItem>
              )}
              {(['human', 'agent', 'automatic'] as const).map((m) => (
                <SelectItem key={m} value={m}>
                  {t(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {mode === 'agent' && !inherited && (
          <>
            <div className="grid min-w-0 gap-2">
              <span>{t('reviewer')}</span>
              <Select
                name="reviewer"
                value={reviewer ?? BUILTIN_REVIEWER}
                onValueChange={(v) => change({ mode, instructions, reviewer: v === BUILTIN_REVIEWER ? undefined : v })}
              >
                <SelectTrigger aria-label={t('reviewer')} className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={BUILTIN_REVIEWER}>{t('builtin')}</SelectItem>
                  {missing && reviewer && (
                    <SelectItem disabled value={reviewer}>
                      {t('unavailable')}
                    </SelectItem>
                  )}
                  {candidates.map((b) => (
                    <SelectItem key={b.bot_id} value={b.bot_id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <label className="grid gap-2">
              {t('instructions')}
              <Textarea
                name="instructions"
                maxLength={4000}
                value={instructions ?? ''}
                onChange={(e) => change({ mode, reviewer, instructions: e.target.value })}
              />
            </label>
          </>
        )}
        <p className="text-muted-foreground text-pretty">
          {!mode
            ? t('defaultMode')
            : mode === 'agent'
              ? t('explain')
              : mode === 'human'
                ? t('humanHint')
                : t('automaticHint')}
        </p>
        {update.isError && (
          <p role="alert" className="text-destructive">
            {t('failed')}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            {t('cancel')}
          </Button>
          <Button type="submit" disabled={update.isPending || missing}>
            {update.isPending ? t('saving') : t('save')}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
