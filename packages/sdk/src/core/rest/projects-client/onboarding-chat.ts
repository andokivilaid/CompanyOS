/**
 * The onboarding chat before the signup trial: Kortix reads the new person's
 * company website, suggests three first jobs, and writes part one of the job
 * they pick. Only a workspace that may still start the trial can call it, a
 * fixed number of times (`429 onboarding_chat_limit`), and all workspaces
 * together have a daily total (`429 onboarding_chat_daily_limit`).
 */
import { ApiError, backendApi } from '../../http/api-client';
import { unwrap } from './shared';

export type OnboardingAudience = 'company' | 'personal';

/** What the company's website says, each value a short phrase. */
export interface OnboardingCompany {
  /** The domain. Empty when the person gave only a name. */
  website: string;
  name: string;
  sells: string;
  buyers: string;
  stands_out: string;
}

export interface SuggestOnboardingJobsInput {
  /** The company website, its domain, or the company name. */
  website?: string;
  /** Who Kortix is for. Default `company`. */
  audience?: OnboardingAudience;
  /** The area of work, in words. */
  work?: string;
  /** Language of the answer. Default `en`. */
  locale?: string;
}

export interface OnboardingSuggestion {
  /** Null without a website, or when nothing could be read from it. */
  company: OnboardingCompany | null;
  /** Up to three first jobs. */
  jobs: string[];
}

/** Read the company website and suggest first jobs: `POST /workspaces/:id/onboarding/suggest`. */
export async function suggestOnboardingJobs(
  workspaceId: string,
  input: SuggestOnboardingJobsInput,
): Promise<OnboardingSuggestion> {
  return unwrap(
    await backendApi.post<OnboardingSuggestion>(
      `/workspaces/${workspaceId}/onboarding/suggest`,
      input,
      // The caller goes on without suggestions: a message would only stop the person.
      { showErrors: false },
    ),
    'Failed to suggest first jobs',
  );
}

export interface OnboardingDraftInput {
  /** What to write, in the words of the person. */
  job: string;
  audience?: OnboardingAudience;
  work?: string;
  /** The `company` that {@link suggestOnboardingJobs} returned. */
  company?: OnboardingCompany | null;
  locale?: string;
}

export interface OnboardingDraftProgress {
  phase: 'searching' | 'writing';
  /** The Markdown so far. */
  text: string;
}

/**
 * Write part one of the first document: `POST /workspaces/:id/onboarding/draft`,
 * streamed. Resolves with the whole Markdown. Rejects when the draft fails or
 * the stream ends early.
 */
export async function streamOnboardingDraft(
  workspaceId: string,
  input: OnboardingDraftInput,
  onProgress: (progress: OnboardingDraftProgress) => void,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const response = await backendApi.postStream(`/workspaces/${workspaceId}/onboarding/draft`, input);
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
    throw new ApiError(body?.error || `Draft failed: HTTP ${response.status}`, { status: response.status, code: body?.code });
  }
  const reader = response.body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  if (options.signal?.aborted) stop();
  options.signal?.addEventListener('abort', stop, { once: true });

  const decoder = new TextDecoder();
  const progress: OnboardingDraftProgress = { phase: 'writing', text: '' };
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop()!;
      for (const frame of frames) {
        if (!frame.startsWith('data:')) continue;
        const event = JSON.parse(frame.slice(5)) as
          | { type: 'phase'; phase: OnboardingDraftProgress['phase'] }
          | { type: 'text'; text: string }
          | { type: 'done' }
          | { type: 'error'; error: string };
        if (event.type === 'done') return progress.text;
        if (event.type === 'error') throw new ApiError(event.error);
        if (event.type === 'phase') progress.phase = event.phase;
        else progress.text += event.text;
        onProgress({ ...progress });
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', stop);
    stop();
  }
  throw new ApiError('The draft ended early');
}
