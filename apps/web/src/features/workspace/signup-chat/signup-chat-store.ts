import type { OnboardingCompany, OnboardingUseCase } from '@kortix/sdk';
import type { HeardFrom } from '@kortix/shared/heard-from';
import { createSafeJSONStorage } from '@kortix/ui/internal/lib/storage/managed-storage';
import { registerPersistedStore, resetPersistedStore } from '@kortix/ui/internal/stores/persisted-store-registry';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

/**
 * The onboarding chat of the `signup-chat` experiment: what the person
 * answered and what Kortix found. The transcript is drawn from this state
 * alone, so a reload shows the same chat, and "Change" is "forget this answer
 * and all that followed". It lives in this browser; the workspace keeps only
 * the profile answers.
 */

/** The questions, in order. */
export const CHAT_STEPS = ['work', 'company', 'job', 'tools', 'heard_from', 'pay'] as const;
export type ChatStep = (typeof CHAT_STEPS)[number];

export interface SignupChatAnswers {
  /** `job`: the person wrote the job itself, not only the kind of work. `label` is the bubble. */
  work?: { useCase: OnboardingUseCase | 'skipped'; label: string; job?: string };
  /** `site`: a domain, or a name when the person typed one. `label` is empty when the work email answered. */
  company?: { audience: 'company' | 'personal' | null; site: string; label: string };
  job?: { text: string; suggested: boolean };
  /** App slugs, and the bubble's text (typed names Kortix does not know stay in it). */
  tools?: { picked: string[]; label: string };
  heard_from?: { id: HeardFrom | 'skipped'; label: string };
}

export interface Suggestion {
  company: OnboardingCompany | null;
  jobs: string[];
}
export interface Draft {
  state: 'writing' | 'done' | 'failed';
  text: string;
}

interface SignupChatData {
  /** The person chatting; null when no chat runs. */
  userId: string | null;
  projectId: string | null;
  accountId: string | null;
  /** The work email's domain; null for a personal address. */
  emailDomain: string | null;
  /** The person said the email's domain is not their company. */
  notMine: boolean;
  answers: SignupChatAnswers;
  /** "Finish this document": the card is next, the questions left are not asked here. */
  toCard: boolean;
  /** Null: not asked yet. */
  suggestion: Suggestion | null;
  draft: Draft | null;
}

interface SignupChatState extends SignupChatData {
  /** The create behind the chat failed; `retry` null: trying again cannot help. Not kept over a reload. */
  createProblem: { message: string; retry: (() => void) | null } | null;
  setCreateProblem: (problem: SignupChatState['createProblem']) => void;
  start: (userId: string, emailDomain: string | null) => void;
  setWorkspace: (projectId: string, accountId: string) => void;
  answer: <S extends keyof SignupChatAnswers>(step: S, value: NonNullable<SignupChatAnswers[S]>) => void;
  /** Forget this step's answer and every later one. */
  rewind: (step: keyof SignupChatAnswers) => void;
  rejectEmailCompany: () => void;
  goToCard: () => void;
  setSuggestion: (suggestion: Suggestion) => void;
  setDraft: (draft: Draft | null) => void;
  stop: () => void;
}

const IDLE: SignupChatData = {
  userId: null,
  projectId: null,
  accountId: null,
  emailDomain: null,
  notMine: false,
  answers: {},
  toCard: false,
  suggestion: null,
  draft: null,
};

/** `answers` without `step` and the steps after it. */
export function answersBefore(answers: SignupChatAnswers, step: ChatStep): SignupChatAnswers {
  const keep = new Set<string>(CHAT_STEPS.slice(0, CHAT_STEPS.indexOf(step)));
  return Object.fromEntries(Object.entries(answers).filter(([key]) => keep.has(key)));
}

/** The company question's answer: the person's own, else the work email's. */
export function companyAnswer(chat: Pick<SignupChatData, 'answers' | 'emailDomain' | 'notMine'>): SignupChatAnswers['company'] {
  if (!chat.answers.work) return undefined;
  if (chat.answers.company) return chat.answers.company;
  return chat.emailDomain && !chat.notMine ? { audience: 'company', site: chat.emailDomain, label: '' } : undefined;
}

/** The first question without an answer. */
export function currentStep(chat: Pick<SignupChatData, 'answers' | 'emailDomain' | 'notMine' | 'toCard'>): ChatStep {
  if (!chat.answers.work) return 'work';
  if (!companyAnswer(chat)) return 'company';
  if (chat.toCard) return 'pay';
  return CHAT_STEPS.slice(2).find((step) => step === 'pay' || !chat.answers[step as keyof SignupChatAnswers])!;
}

const STORAGE_KEY = 'kortix:signup-chat';

export const useSignupChatStore = create<SignupChatState>()(
  persist(
    (set) => ({
      ...IDLE,
      createProblem: null,
      setCreateProblem: (createProblem) => set({ createProblem }),
      start: (userId, emailDomain) => set({ ...IDLE, createProblem: null, userId, emailDomain }),
      setWorkspace: (projectId, accountId) => set({ projectId, accountId }),
      answer: (step, value) => set((state) => ({ answers: { ...state.answers, [step]: value } })),
      rewind: (step) =>
        set((state) => ({
          answers: answersBefore(state.answers, step),
          toCard: false,
          // A tool or a source changes nothing in the document.
          ...(step === 'work' || step === 'company' ? { suggestion: null, draft: null } : {}),
          ...(step === 'job' ? { draft: null } : {}),
          ...(step === 'work' ? { notMine: false } : {}),
        })),
      rejectEmailCompany: () =>
        set((state) => ({ notMine: true, toCard: false, answers: answersBefore(state.answers, 'company'), suggestion: null, draft: null })),
      goToCard: () => set({ toCard: true }),
      setSuggestion: (suggestion) => set({ suggestion }),
      setDraft: (draft) => set({ draft }),
      stop: () => set({ ...IDLE, createProblem: null }),
    }),
    {
      name: STORAGE_KEY,
      storage: createSafeJSONStorage(),
      version: 1,
      partialize: ({ userId, projectId, accountId, emailDomain, notMine, answers, toCard, suggestion, draft }) => ({
        userId,
        projectId,
        accountId,
        emailDomain,
        notMine,
        answers,
        toCard,
        suggestion,
        // A reload ends the stream: a draft half written starts again.
        draft: draft?.state === 'writing' ? null : draft,
      }),
    },
  ),
);

registerPersistedStore(STORAGE_KEY, () => resetPersistedStore(useSignupChatStore));

/** The person went to the card before they said where they heard about Kortix. */
export function heardFromLeft(projectId: string): boolean {
  const chat = useSignupChatStore.getState();
  return chat.projectId === projectId && chat.toCard && !chat.answers.heard_from;
}

/** Whether the chat owns this workspace's setup in this browser: the setup wizard stays away then. */
export function useSignupChatActive(projectId: string | undefined, userId: string | undefined): boolean {
  return useSignupChatStore((state) => Boolean(projectId && userId && state.projectId === projectId && state.userId === userId));
}
