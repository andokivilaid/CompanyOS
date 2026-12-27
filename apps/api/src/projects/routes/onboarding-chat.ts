/** The onboarding chat before the trial card: read the company and suggest jobs, then write part one of a document. */
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';

import { PROJECT_ACTIONS } from '../../iam';
import { logger } from '../../lib/logger';
import { auth, errors, json, lenientBody } from '../../openapi';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { assertProjectCapability, loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import {
  type DraftEvent,
  draftOnboardingDocument,
  type OnboardingCaller,
  type OnboardingRefusal,
  readDraftInput,
  suggestOnboardingJobs,
  takeOnboardingCall,
} from '../lib/onboarding-chat/service';

const CompanySchema = z.object({
  website: z.string(),
  name: z.string(),
  sells: z.string(),
  buyers: z.string(),
  stands_out: z.string(),
});

const refusalBody = ({ error, code }: OnboardingRefusal) => ({ error, code });

/** The person setting up the workspace, or null when they cannot see it. Throws for one who may not. */
async function onboardingCaller(c: Context<AppEnv>): Promise<OnboardingCaller | null> {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return null;
  await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE);
  return { userId: loaded.userId, accountId: loaded.row.accountId, projectId };
}

/** `data: <json>` frames, then one terminal `done` or `error`. */
function draftStream(run: (emit: (event: DraftEvent) => void, signal: AbortSignal) => Promise<void>): Response {
  const stopped = new AbortController();
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      async start(controller) {
        const write = (frame: unknown) => {
          if (!stopped.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`));
        };
        try {
          await run(write, stopped.signal);
          write({ type: 'done' });
        } catch (error) {
          if (!stopped.signal.aborted) logger.warn('[onboarding-chat] draft failed', { error: String(error) });
          write({ type: 'error', error: 'The draft could not be written.' });
        } finally {
          if (!stopped.signal.aborted) controller.close();
        }
      },
      // The person left: stop paying for the text.
      cancel: () => stopped.abort(),
    }),
    { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } },
  );
}

export function registerOnboardingChatRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/onboarding/suggest',
      operationId: 'onboarding.suggest',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['projects'],
      summary: 'Read the company website and suggest three first jobs',
      description:
        'For a workspace that may still start the signup trial. Kortix pays; a workspace has a fixed number of these calls in its life (429 `onboarding_chat_limit`).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
          website: z.string().optional().openapi({ description: 'The company website, its domain, or the company name.' }),
          audience: z.enum(['company', 'personal']).optional().openapi({ description: 'Who Kortix is for. Default company.' }),
          work: z.string().optional().openapi({ description: 'The area of work, in words.' }),
          locale: z.string().optional().openapi({ description: 'Language of the answer. Default en.' }),
        }) } } },
      },
      responses: {
        200: json(
          z.object({
            company: CompanySchema.nullable().openapi({ description: 'What the website says. Null without a website, or when nothing could be read.' }),
            jobs: z.array(z.string()).openapi({ description: 'Up to three first jobs.' }),
          }),
          'What was read, and the jobs',
        ),
        ...errors(403, 404, 429, 502),
      },
    }),
    async (c) => {
      const caller = await onboardingCaller(c as never);
      if (!caller) return c.json({ error: 'Not found' }, 404);
      const refused = await takeOnboardingCall(caller);
      if (refused) return c.json(refusalBody(refused), refused.status);
      try {
        return c.json(await suggestOnboardingJobs(caller, await readJsonObject(c)), 200);
      } catch (error) {
        logger.warn('[onboarding-chat] suggest failed', { error: String(error) });
        return c.json({ error: 'No suggestions right now.' }, 502);
      }
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/onboarding/draft',
      operationId: 'onboarding.draft',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
      'x-kortix-exposure': 'human',
      tags: ['projects'],
      summary: 'Write part one of the first document (streamed)',
      description:
        'Server-Sent Events: `data: <json>` frames of type `phase` (`searching`, `writing`) and `text` (Markdown), then one `done` or `error`. Same callers and limit as `onboarding.suggest`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { content: { 'application/json': { schema: lenientBody({
          job: z.string().openapi({ description: 'What to write, in the words of the person. At most 500 characters.' }),
          audience: z.enum(['company', 'personal']).optional().openapi({ description: 'Who Kortix is for. Default company.' }),
          work: z.string().optional().openapi({ description: 'The area of work, in words.' }),
          company: z.unknown().optional().openapi({ description: 'The `company` that `onboarding.suggest` returned.' }),
          locale: z.string().optional().openapi({ description: 'Language of the document. Default en.' }),
        }) } } },
      },
      responses: {
        200: { content: { 'text/event-stream': { schema: z.string() } }, description: 'The draft, streamed' },
        ...errors(400, 403, 404, 429),
      },
    }),
    async (c) => {
      const caller = await onboardingCaller(c as never);
      if (!caller) return c.json({ error: 'Not found' }, 404);
      const input = readDraftInput(await readJsonObject(c));
      if (!input) return c.json({ error: 'job is required' }, 400);
      const refused = await takeOnboardingCall(caller);
      if (refused) return c.json(refusalBody(refused), refused.status);
      return draftStream((emit, signal) => draftOnboardingDocument(caller, input, emit, signal)) as never;
    },
  );
}
