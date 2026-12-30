import type { SessionAsk } from '@kortix/sdk';

/** A question this short is answered in one press; a longer one needs its page. */
const QUICK_OPTIONS = 4;

/** The options of an ask that one press answers: one question, one choice, nothing to look at first. Pure. */
export function quickOptions(ask: Pick<SessionAsk, 'question'> | undefined): string[] {
  const questions = ask?.question?.questions ?? [];
  const only = questions.length === 1 ? questions[0]! : null;
  if (!only || only.multiple || only.files?.length || only.options.length > QUICK_OPTIONS) return [];
  if (only.options.some((option) => option.preview)) return [];
  return only.options.map((option) => option.label);
}
