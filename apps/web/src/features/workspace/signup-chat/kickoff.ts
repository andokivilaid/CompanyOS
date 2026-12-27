import type { AttachedFile } from '@kortix/ui/composer';

import { onboardingTools } from './tools';
import { draftFileName, parseDraft } from './draft-document';
import { companyAnswer, useSignupChatStore } from './signup-chat-store';

/** The keys of `signupChat.kickoff`. */
type KickoffTranslator = (key: string, values?: Record<string, string>) => string;

/**
 * The first message after the card: finish the job the chat started, then
 * connect the tools (ask which, when the person went straight to the card) and invite the team. Part one goes with it as a file, so
 * the agent continues that document. Null when this browser holds no chat with
 * a job for the workspace: the usual "Onboard me" starts it then.
 */
export function signupChatKickoff(projectId: string, t: KickoffTranslator): { text: string; files: AttachedFile[] } | null {
  const chat = useSignupChatStore.getState();
  const { job, tools } = chat.answers;
  if (chat.projectId !== projectId || !job) return null;
  const company = companyAnswer(chat);
  const draft = chat.draft?.state === 'done' ? chat.draft.text : null;
  const doc = draft ? parseDraft(draft) : null;
  const names = tools?.picked.length ? onboardingTools(tools.picked).map(({ name }) => name).join(', ') : '';
  const text = [
    t('job', { job: job.text }),
    company?.site ? t('company', { company: company.site }) : '',
    doc && doc.parts.length > 1 ? t('finish', { parts: doc.parts.slice(1).join('; ') }) : '',
    names ? t('tools', { tools: names }) : chat.toCard && !tools ? t('askTools') : '',
    company?.audience === 'personal' ? '' : t('invite'),
  ]
    .filter(Boolean)
    .join('\n');
  if (!draft || !doc) return { text, files: [] };
  const file = new File([draft], draftFileName(doc.title), { type: 'text/markdown' });
  return { text, files: [{ kind: 'local', file, localUrl: URL.createObjectURL(file), isImage: false }] };
}
