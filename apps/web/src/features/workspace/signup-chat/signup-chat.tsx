'use client';

import { listWorkspaces, setWorkspaceOnboardingProfile, streamOnboardingDraft, suggestOnboardingJobs, type OnboardingUseCase } from '@kortix/sdk';
import type { HeardFrom } from '@kortix/shared/heard-from';
import { cn } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { useAccountState } from '@kortix/ui/internal/billing/index';
import { ConnectorLogo } from '@kortix/ui/internal/connector-logo/connector-logo';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import { QuestionPrompt } from '@kortix/ui/session/prompts/question-prompt';
import { Skeleton } from '@kortix/ui/skeleton';
import { USE_CASE_ICONS } from '@kortix/ui/workspace/home/onboarding-options';
import { useCases } from '@kortix/ui/workspace/home/workspace-onboarding-steps';
import { CaretRightIcon, FileTextIcon } from '@phosphor-icons/react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

import { workspaceSeedPending } from '@/features/billing/signup-trial';
import { type SignupTrialTerms, useSignupTrialCopyValues } from '@/features/billing/signup-trial-offer';
import { useAuth } from '@/features/providers/auth-provider';
import { useLocale, useTranslations } from '@/i18n/use-translations';
import { track } from '@/lib/track';

import { rememberSignupAnswers } from '../new/signup-answers';
import { Activity, Answer, ChatInput, Options, rememberPressed, Say, SkipLink, useFollowEnd } from './chat-parts';
import { parseDraft } from './draft-document';
import { DraftPanel, useDraftStatus } from './draft-panel';
import { saveHeardFrom, useHeardFromOptions } from './heard-from-question';
import { CHAT_STEPS, companyAnswer, currentStep, type SignupChatAnswers, useSignupChatStore } from './signup-chat-store';
import { onboardingTools, toolsFor } from './tools';
import { TrialCard, useTrialEnd } from './trial-card';
import { loadTrialStripe } from './trial-payment';

/** Longer than this is the job itself, not the name of a kind of work. */
const isJob = (text: string) => text.split(/\s+/).length > 3 || text.length > 24;
const NOTE_MAX = 120;
const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** One question: Kortix says it, then the answers show. An answered one is drawn at once. */
function Turn({
  heading,
  lines,
  answered,
  children,
}: {
  heading?: string;
  lines: readonly string[];
  answered: boolean;
  children?: ReactNode;
}) {
  const [said, setSaid] = useState(answered);
  return (
    <>
      <Say heading={heading} lines={lines} instant={answered} onDone={() => setSaid(true)} />
      {said || answered ? children : null}
    </>
  );
}

/**
 * The setup as a chat (experiment `signup-chat`): the questions the setup
 * steps ask, and a first job Kortix starts on while the person answers. It
 * ends on the trial's card form; the job goes on in the workspace after it
 * (`signupChatKickoff`). The screen is drawn from the store alone.
 */
export function SignupChat({ onStarted }: { onStarted: (projectId: string, accountId: string) => void }) {
  const t = useTranslations('signupChat');
  const tFirstChat = useTranslations('firstChat');
  const tSetup = useTranslations('workspaceOnboarding');
  const locale = useLocale();
  const { user, signOut } = useAuth();
  const chat = useSignupChatStore();
  const { answers, projectId, accountId, suggestion, draft, createProblem, toCard } = chat;
  const step = currentStep(chat);
  const company = companyAnswer(chat);
  const personal = company?.audience === 'personal';
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const followAgain = useFollowEnd(scroller, content);
  const [docOpen, setDocOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  // "Something else": the person writes the job.
  const [describing, setDescribing] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);

  const fullName = String(user?.user_metadata?.full_name ?? user?.user_metadata?.name ?? '').trim();
  const firstName = fullName.split(/\s+/)[0] ?? '';

  const event = (action: string, name: string, extra: Record<string, unknown> = {}) =>
    track('signup_chat_step', {
      step: name,
      action,
      work_email: Boolean(chat.emailDomain),
      ...(company?.audience ? { audience: company.audience } : {}),
      ...extra,
    });

  // Each question once per page load. `pay` counts when the card form is up.
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (step === 'pay' || seen.current.has(step)) return;
    seen.current.add(step);
    event('shown', step);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const answer = <S extends keyof SignupChatAnswers>(name: S, value: NonNullable<SignupChatAnswers[S]>, skipped = false) => {
    chat.answer(name, value);
    event(skipped ? 'skipped' : 'answered', name);
    followAgain();
  };
  const change = (name: keyof SignupChatAnswers) => {
    event('changed', name);
    setNaming(false);
    setDescribing(false);
    setPicked([]);
    setDocOpen(false);
    chat.rewind(name);
    followAgain();
  };

  // --- What Kortix does while the person answers -------------------------

  // A reload while the workspace was being created: the create page is gone
  // once the workspace exists, so the chat finds it in the person's list.
  const [reloaded] = useState(Boolean(answers.work && !projectId));
  useEffect(() => {
    if (!reloaded || projectId) return;
    const timer = setInterval(() => {
      void listWorkspaces()
        .then((rows) => rows.find((row) => row.state === 'active' && !workspaceSeedPending(row.metadata)))
        .then((row) => {
          if (row && !useSignupChatStore.getState().projectId) chat.setWorkspace(row.project_id, row.account_id);
        })
        .catch(() => null);
    }, 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloaded, projectId]);

  const workText = answers.work
    ? (answers.work.job ?? (answers.work.useCase === 'skipped' ? undefined : answers.work.label))
    : undefined;
  const audience = personal ? ('personal' as const) : ('company' as const);
  const site = company?.site ?? '';
  const ownJob = answers.work?.job;
  const settled = Boolean(answers.work && company);

  useEffect(() => {
    if (!settled || !projectId || useSignupChatStore.getState().suggestion) return;
    // The person named the job, and there is no website to read.
    if (ownJob && !site) {
      chat.setSuggestion({ company: null, jobs: [] });
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void suggestOnboardingJobs(projectId, { audience, work: workText, locale, ...(site ? { website: site } : {}) })
        .catch((error: { code?: string }) => (error.code === 'onboarding_chat_daily_limit' ? null : { company: null, jobs: [] as string[] }))
        .then((found) => {
          if (!live) return;
          // The chat is closed for the day: the usual setup takes over in the workspace.
          if (!found) {
            event('closed', 'job');
            chat.stop();
            return;
          }
          const jobs = found.jobs.length > 0 ? found.jobs : ['first', 'second', 'third'].map((key) => t(`job.fallback.${audience}.${key}`));
          chat.setSuggestion({ company: found.company, jobs });
        });
    }, 0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // Asked again only when what it depends on changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settled, projectId, site, audience, workText]);

  // The job they already wrote needs no second question.
  useEffect(() => {
    if (step === 'job' && suggestion && ownJob) chat.answer('job', { text: ownJob, suggested: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, suggestion, ownJob]);

  const jobText = answers.job?.text;
  useEffect(() => {
    if (!jobText || !projectId || useSignupChatStore.getState().draft) return;
    const abort = new AbortController();
    const set = (next: Parameters<typeof chat.setDraft>[0]) => {
      if (!abort.signal.aborted) chat.setDraft(next);
    };
    const timer = setTimeout(() => {
      set({ state: 'writing', text: '' });
      void streamOnboardingDraft(
        projectId,
        { job: jobText, audience, work: workText, company: useSignupChatStore.getState().suggestion?.company, locale },
        ({ text }) => set({ state: 'writing', text }),
        { signal: abort.signal },
      ).then(
        (text) => set({ state: 'done', text }),
        () => set({ state: 'failed', text: '' }),
      );
    }, 0);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
    // One draft for one job.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobText, projectId]);

  // The profile the setup steps save, for the first chat and the agents.
  const useCase = answers.work?.useCase;
  const note = useCase === 'other' ? answers.work?.label.slice(0, NOTE_MAX) : undefined;
  const domain = suggestion?.company?.website;
  useEffect(() => {
    if (!projectId || !suggestion || !useCase) return;
    const profile = {
      ...(useCase === 'skipped' ? {} : { use_case: useCase }),
      ...(note ? { use_case_note: note } : {}),
      ...(domain ? { company_domain: domain } : {}),
    };
    if (Object.keys(profile).length > 0) void setWorkspaceOnboardingProfile(projectId, profile).catch(() => null);
  }, [projectId, suggestion, useCase, note, domain]);

  // Stripe.js is in before the card form needs it.
  const nearPay = step === 'heard_from' || step === 'pay';
  useEffect(() => {
    if (nearPay) void loadTrialStripe().catch(() => null);
  }, [nearPay]);

  // --- Answers -----------------------------------------------------------

  const pickWork = (id: OnboardingUseCase | 'skipped', label: string, job?: string) => {
    rememberSignupAnswers({ use_case: id });
    track('signup_question_answered', { question: 'use_case', answer: id });
    answer('work', { useCase: id, label, ...(job ? { job } : {}) }, id === 'skipped');
  };
  const pickHeard = (id: HeardFrom | 'skipped', label: string) => {
    saveHeardFrom(id, label);
    event(id === 'skipped' ? 'skipped' : 'answered', 'heard_from');
    followAgain();
  };
  const pickTools = (slugs: string[], label: string) => answer('tools', { picked: slugs, label }, slugs.length === 0 && label === t('skip'));

  const workOptions = useCases.map((id) => {
    const Mark = USE_CASE_ICONS[id];
    return { id, label: tSetup(`useCases.${id}`), mark: <Mark className="text-muted-foreground size-4 shrink-0" /> };
  });
  const heardOptions = useHeardFromOptions();
  // "Finish this document": straight to the card. The first chat asks for the
  // tools, and the setup screen after the card where they heard about Kortix.
  const finishDocument = () => {
    event('finish_document', step);
    setDocOpen(false);
    chat.goToCard();
    followAgain();
  };
  const tools = toolsFor(useCase === 'skipped' ? undefined : useCase, personal);

  const send = (text: string) => {
    if (step === 'work') {
      const known = workOptions.find((option) => sameText(option.label, text));
      if (known) pickWork(known.id, known.label);
      else pickWork('other', text, isJob(text) ? text : undefined);
    } else if (step === 'job') answer('job', { text, suggested: false });
  };
  // The message box shows only where an answer can need typing: the buttons keep the focus.
  const typed = step === 'work' && describing ? 'work' : step === 'job' && suggestion && !ownJob ? 'job' : null;

  // The box takes the keyboard. On touch only when the person asked to write: it raises the on-screen one.
  useEffect(() => {
    if (typed === 'work' || (typed && window.matchMedia('(pointer: fine)').matches)) input.current?.focus({ preventScroll: true });
  }, [typed]);

  // --- What the person sees ----------------------------------------------

  const doc = useMemo(() => parseDraft(draft?.text ?? ''), [draft?.text]);
  const showDoc = Boolean(answers.job && draft && draft.state !== 'failed');
  const about = suggestion?.company;
  const reached = (name: (typeof CHAT_STEPS)[number]) => CHAT_STEPS.indexOf(step) >= CHAT_STEPS.indexOf(name);
  const fromEmail = Boolean(chat.emailDomain && !chat.notMine);
  const askWhich = naming || chat.notMine;
  const companyLine = fromEmail
    ? t(ownJob ? 'company.fromEmailWithJob' : 'company.fromEmail', { domain: chat.emailDomain ?? '' })
    : chat.notMine
      ? t('company.askName')
      : t(ownJob ? 'company.askWithJob' : 'company.ask');

  const skipCompany = () =>
    answer('company', { audience: askWhich ? 'company' : null, site: '', label: askWhich ? t('company.later') : t('skip') }, true);

  return (
    <div className="bg-background text-foreground fixed inset-0 z-40 flex" data-testid="signup-chat" data-step={step}>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between px-5">
          <KortixLogo size={20} variant="icon" />
          <Button type="button" variant="ghost" className="text-muted-foreground hover:text-foreground" onClick={() => void signOut()}>
            {tSetup('signOut')}
          </Button>
        </header>
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
          <main ref={content} className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 pt-6 pb-10" aria-label={t('label')}>
            <Turn
              heading={firstName ? tFirstChat('greeting', { name: firstName }) : tFirstChat('greetingNoName')}
              lines={[t('work.ask')]}
              answered={Boolean(answers.work)}
            >
              {answers.work ? (
                <Answer text={answers.work.label} onChange={() => change('work')} />
              ) : (
                <div className="flex flex-col gap-3">
                  <Options
                    label={t('work.ask')}
                    columns={3}
                    picked={describing ? ['other'] : undefined}
                    options={workOptions}
                    onPick={({ id, label }) => (id === 'other' ? setDescribing(!describing) : pickWork(id, label))}
                  />
                  <SkipLink label={t('skip')} onSkip={() => pickWork('skipped', t('skip'))} />
                </div>
              )}
            </Turn>

            {answers.work ? (
              <Turn key={`company-${chat.notMine}`} lines={[companyLine]} answered={Boolean(answers.company) || reached('tools')}>
                {fromEmail && step === 'job' ? (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="text-muted-foreground hover:text-foreground -mt-3 -ml-2 self-start"
                    onClick={() => {
                      event('changed', 'company');
                      chat.rejectEmailCompany();
                      followAgain();
                    }}
                  >
                    {t('company.notMine')}
                  </Button>
                ) : null}
                {answers.company ? <Answer text={answers.company.label} onChange={() => change('company')} /> : null}
              </Turn>
            ) : null}

            {settled ? (
              <>
                {createProblem ? (
                  <div className="flex flex-col items-start gap-2">
                    <Activity state="failed">{createProblem.message}</Activity>
                    {createProblem.retry ? (
                      <Button type="button" variant="outline" onClick={createProblem.retry}>
                        {tSetup('tryAgain')}
                      </Button>
                    ) : null}
                  </div>
                ) : !projectId ? (
                  <Activity state="running">{t('activity.workspace')}</Activity>
                ) : !suggestion ? (
                  <Activity state="running">{site ? t('activity.reading', { site }) : t('activity.jobs')}</Activity>
                ) : site ? (
                  <Activity state={about ? 'done' : 'failed'}>{t(about ? 'activity.read' : 'activity.unread', { site })}</Activity>
                ) : null}
                {about ? (
                  <Turn lines={[t('company.understood', { company: about.name })]} answered={reached('tools')}>
                    <dl className="animate-in fade-in-0 flex flex-col divide-y border-y text-sm">
                      {(['sells', 'buyers', 'stands_out'] as const).map((key) =>
                        about[key] ? (
                          <div key={key} className="grid grid-cols-[8rem_1fr] gap-3 py-2.5">
                            <dt className="text-muted-foreground">{t(`company.${key}`)}</dt>
                            <dd className="min-w-0 wrap-break-word">{about[key]}</dd>
                          </div>
                        ) : null,
                      )}
                    </dl>
                  </Turn>
                ) : null}
              </>
            ) : null}

            {suggestion && !ownJob ? (
              <Turn key={`job-${audience}`} lines={[t(personal ? 'job.askPersonal' : 'job.ask')]} answered={Boolean(answers.job)}>
                {answers.job ? (
                  <Answer text={answers.job.text} onChange={() => change('job')} />
                ) : (
                  <Options
                    label={t('job.ask')}
                    options={suggestion.jobs.map((job) => ({ id: job, label: job }))}
                    onPick={({ label }) => answer('job', { text: label, suggested: true })}
                  />
                )}
              </Turn>
            ) : null}

            {answers.job ? (
              <Turn key={`started-${answers.job.text}`} lines={[t('draft.started')]} answered={reached('heard_from')}>
                {draft?.state === 'failed' ? <Activity state="failed">{t('draft.failed')}</Activity> : null}
                {showDoc && draft ? <DraftRow draft={draft} title={doc.title || t('draft.untitled')} doc={doc} onOpen={() => setDocOpen(true)} /> : null}
                {toCard && !answers.tools ? null : (
                  <Turn lines={[t(personal ? 'tools.askPersonal' : 'tools.ask')]} answered={Boolean(answers.tools)}>
                    {answers.tools ? (
                      <Answer text={answers.tools.label} onChange={() => change('tools')} />
                    ) : (
                      <div className="flex flex-col gap-3">
                        <Options
                          label={t('tools.ask')}
                          columns={3}
                          picked={picked}
                          options={tools.map(({ slug, name, icon }) => ({
                            id: slug,
                            label: name,
                            mark: <ConnectorLogo source={{ slug, icon }} size="sm" bare />,
                          }))}
                          onPick={({ id }) => setPicked((all) => (all.includes(id) ? all.filter((slug) => slug !== id) : [...all, id]))}
                        />
                        <div className="flex items-center gap-2">
                          {picked.length > 0 ? (
                            <Button
                              type="button"
                              onClick={(e) => {
                                rememberPressed(e.currentTarget);
                                pickTools(picked, onboardingTools(picked).map(({ name }) => name).join(', '));
                              }}
                            >
                              {t('tools.continue', { count: picked.length })}
                            </Button>
                          ) : (
                            <SkipLink label={t('skip')} onSkip={() => pickTools([], t('skip'))} />
                          )}
                        </div>
                      </div>
                    )}
                  </Turn>
                )}
              </Turn>
            ) : null}

            {answers.tools && (answers.heard_from || !toCard) ? (
              <Turn lines={[t('heard.ask')]} answered={Boolean(answers.heard_from)}>
                {answers.heard_from ? (
                  <Answer text={answers.heard_from.label} onChange={() => change('heard_from')} />
                ) : (
                  <div className="flex flex-col gap-3">
                    <Options label={t('heard.ask')} columns={3} options={heardOptions} onPick={({ id, label }) => pickHeard(id, label)} />
                    <SkipLink label={t('skip')} onSkip={() => pickHeard('skipped', t('skip'))} />
                  </div>
                )}
              </Turn>
            ) : null}

            {toCard ? <Answer text={t('draft.finish')} /> : null}

            {step === 'pay' ? (
              !projectId || !accountId || !draft || draft.state === 'writing' ? (
                createProblem ? null : <Activity state="running">{t('pay.almost')}</Activity>
              ) : (
                <Pay
                  projectId={projectId}
                  accountId={accountId}
                  job={jobText ?? ''}
                  parts={draft.state === 'done' ? doc.parts : []}
                  onEvent={(action, extra) => event(action, 'pay', { draft: draft.state === 'done' ? 'ok' : 'failed', via: toCard ? 'document' : 'questions', ...extra })}
                  onStarted={() => onStarted(projectId, accountId)}
                  onUnavailable={chat.stop}
                />
              )
            ) : null}
          </main>
        </div>
        {step === 'company' || typed ? (
          <div className="mx-auto w-full max-w-3xl shrink-0 px-5 pb-5">
            {step === 'company' ? (
              <QuestionPrompt
                key={askWhich ? 'which' : 'who'}
                request={{
                  id: askWhich ? 'which' : 'who',
                  sessionID: 'signup-chat',
                  questions: [
                    askWhich
                      ? { question: t('company.which'), header: t('company.which'), options: [], custom: true }
                      : {
                          question: t('company.who'),
                          header: t('company.who'),
                          custom: false,
                          options: [
                            { label: t('company.mine'), description: t('company.mineHint') },
                            { label: t('company.personal'), description: t('company.personalHint') },
                          ],
                        },
                  ],
                }}
                onReply={(_, replies) => {
                  const reply = replies[0]?.[0]?.trim() ?? '';
                  // The prompt's Skip is an empty reply; its × is a reject.
                  if (!reply) skipCompany();
                  else if (askWhich) answer('company', { audience: 'company', site: reply, label: reply });
                  else if (reply === t('company.personal')) answer('company', { audience: 'personal', site: '', label: reply });
                  else setNaming(true);
                }}
                onReject={skipCompany}
              />
            ) : typed ? (
              <ChatInput key={typed} placeholder={t(`placeholder.${typed}`)} onSend={send} inputRef={input} />
            ) : null}
          </div>
        ) : null}
      </div>
      {showDoc && draft ? (
        <aside
          aria-label={t('draft.label')}
          className={cn(
            'bg-background animate-in fade-in-0 fixed inset-0 z-10 lg:static lg:block lg:w-1/2 lg:shrink-0 lg:border-l',
            !docOpen && 'hidden',
          )}
        >
          <DraftPanel
            draft={draft}
            doc={doc}
            preparedFor={about?.name ?? fullName}
            onClose={() => setDocOpen(false)}
            finish={accountId && step !== 'pay' ? { accountId, onFinish: finishDocument } : null}
          />
        </aside>
      ) : null}
    </div>
  );
}

/** The document in the chat. On a phone it opens over the chat; beside it on a wide screen. */
function DraftRow({
  draft,
  doc,
  title,
  onOpen,
}: {
  draft: Parameters<typeof useDraftStatus>[0];
  doc: Parameters<typeof useDraftStatus>[1];
  title: string;
  onOpen: () => void;
}) {
  const status = useDraftStatus(draft, doc);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="hover:bg-accent focus-visible:ring-ring animate-in fade-in-0 flex w-full cursor-pointer items-center gap-3 rounded-lg border px-3.5 py-2.5 text-left text-sm transition-colors duration-fast focus-visible:ring-2 focus-visible:outline-none lg:hidden"
    >
      <FileTextIcon className="text-muted-foreground size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
      <span className="text-muted-foreground shrink-0 text-xs">{status}</span>
      <CaretRightIcon className="text-muted-foreground size-4 shrink-0" />
    </button>
  );
}

const FAQ = ['card', 'after', 'credits', 'later'] as const;

function Pay(props: Omit<Parameters<typeof PayTerms>[0], 'terms'>) {
  const { data: account } = useAccountState({ accountId: props.accountId });
  const terms = account?.signup_trial;
  const { onUnavailable } = props;
  // The account can start no trial: the usual setup takes over.
  const none = Boolean(account && !terms);
  useEffect(() => {
    if (none) onUnavailable();
  }, [none, onUnavailable]);
  return terms ? <PayTerms {...props} terms={terms} /> : <Skeleton className="h-64 w-full rounded-2xl" />;
}

function PayTerms({
  terms,
  projectId,
  accountId,
  job,
  parts,
  onEvent,
  onStarted,
  onUnavailable,
}: {
  terms: SignupTrialTerms;
  projectId: string;
  accountId: string;
  job: string;
  /** The document's parts; empty when there is no draft. */
  parts: string[];
  onEvent: (action: string, extra?: Record<string, unknown>) => void;
  onStarted: () => void;
  onUnavailable: () => void;
}) {
  const t = useTranslations('signupChat.pay');
  const values = { ...useSignupTrialCopyValues(terms), date: useTrialEnd(terms.days) };
  const [asked, setAsked] = useState<(typeof FAQ)[number][]>([]);
  const shown = useRef(false);
  const lines =
    parts.length > 1
      ? [t('ready', { first: parts[0]!, count: parts.length - 1, last: parts.at(-1)! }), t('finish')]
      : [t('noDraft', { job }), t('finishNoDraft')];
  return (
    <Turn lines={lines} answered={false}>
      <TrialCard
        terms={terms}
        projectId={projectId}
        accountId={accountId}
        onShown={() => {
          if (shown.current) return;
          shown.current = true;
          onEvent('shown');
        }}
        onStarted={onStarted}
        onUnavailable={onUnavailable}
        onFailed={(reason) => onEvent('card_failed', { reason })}
      />
      {asked.map((key) => (
        <div key={key} className="flex flex-col gap-5">
          <Answer text={t(`faq.${key}.question`, values)} />
          <Say lines={[t(`faq.${key}.answer`, values)]} />
        </div>
      ))}
      {asked.length < FAQ.length ? (
        <div className="flex flex-wrap gap-2" role="group" aria-label={t('questions')}>
          {FAQ.filter((key) => !asked.includes(key)).map((key) => (
            <Button
              key={key}
              type="button"
              variant="outline"
              onClick={(event) => {
                rememberPressed(event.currentTarget);
                onEvent('faq', { question: key });
                setAsked((all) => [...all, key]);
              }}
            >
              {t(`faq.${key}.question`, values)}
            </Button>
          ))}
        </div>
      ) : null}
    </Turn>
  );
}
