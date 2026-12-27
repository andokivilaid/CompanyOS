'use client';

/**
 * The /debug/stream harness body. Loaded with `ssr: false` by `page.tsx`: its
 * first state comes from the URL and its setup links carry this page's origin,
 * and neither exists on the server.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';

import { Button } from '@kortix/ui/button';
import { SESSION_TRANSCRIPT_CLASS } from '@kortix/ui/session/thread/session-body';
import { SessionBusyIndicator, ThrottledMarkdown } from '@kortix/ui/session';

/** Tokens are several hundred URL-safe characters; the length is what matters. */
const FAKE_TOKEN = `ksl_${'eyJwIjoiZGVidWciLCJrIjoic3RyZWFtIn0'.repeat(9)}`;

interface Scenario {
  id: string;
  label: string;
  text: (origin: string) => string;
}

/**
 * Synthetic artifacts for the "Artifact links" scenario, one per kind. They are seeded into this
 * page's query cache under the key `ArtifactLink` reads (`packages/ui/src/markdown/artifact-link.tsx`),
 * so each link shows its kind glyph with no backend. The last id is never seeded: it is the link
 * the viewer cannot open, which stays a plain link.
 */
const DEBUG_PROJECT = '00000000-0000-4000-8000-000000000000';
const DEBUG_ARTIFACTS = [
  { id: '00000000-0000-4000-8000-0000000000d1', title: 'Launch plan', type: 'doc', kind: 'doc', entry: 'launch-plan.md' },
  { id: '00000000-0000-4000-8000-0000000000d2', title: 'Monthly budget', type: 'html', kind: 'sheet', entry: 'index.html' },
  { id: '00000000-0000-4000-8000-0000000000d3', title: 'Product launch deck', type: 'html', kind: 'slides', entry: 'index.html' },
  { id: '00000000-0000-4000-8000-0000000000d4', title: 'Portfolio', type: 'html', kind: 'page', entry: 'index.html' },
  { id: '00000000-0000-4000-8000-0000000000d5', title: 'Signed contract', type: 'file', kind: 'pdf', entry: 'contract.pdf' },
] as const;
const DEBUG_MISSING_ARTIFACT = '00000000-0000-4000-8000-0000000000d6';
const debugArtifactHref = (id: string) => `/workspaces/${DEBUG_PROJECT}/artifacts/${id}`;

function seedDebugArtifacts(client: QueryClient) {
  for (const a of DEBUG_ARTIFACTS) {
    client.setQueryData(['artifact-link-project', DEBUG_PROJECT, a.id], {
      artifact_id: a.id,
      project_id: DEBUG_PROJECT,
      title: a.title,
      description: null,
      type: a.type,
      kind: a.kind,
      entry: a.entry,
      updated_at: '2026-12-01T10:00:00.000Z',
    });
  }
}

const SCENARIOS: Scenario[] = [
  {
    id: 'setup-link',
    label: 'Setup link',
    text: (origin) =>
      [
        'Here’s a fresh Outlook authorization link:',
        '',
        `[Connect Outlook](${origin}/connect/${FAKE_TOKEN})`,
        '',
        'It expires in about 30 minutes. Sign in with your Microsoft account, then reply **done**.',
      ].join('\n'),
  },
  {
    // The link shares a paragraph with the bold line above it (one newline,
    // not a blank line), so the card is a block inside inline content.
    id: 'setup-links-under-headings',
    label: 'Setup links under headings',
    text: (origin) =>
      [
        'Both links are ready — **24h TTL, yours alone**:',
        '',
        '📅 **Google Calendar (member level — you@example.com):**',
        `[Authorize my private Calendar](${origin}/connect/${FAKE_TOKEN})`,
        '',
        '📄 **Google Docs (member level — you@example.com):**',
        `[Authorize my private Docs](${origin}/connect/${FAKE_TOKEN}2)`,
        '',
        'Two notes:',
        '',
        '1. Open them while signed into Google as you@example.com.',
        '2. Once both are authorized, I will verify the identities and clean up.',
      ].join('\n'),
  },
  {
    id: 'secret-link',
    label: 'Secret link',
    text: (origin) =>
      [
        'I need an API key to call the service.',
        '',
        `[Add the API key](${origin}/secret-intake/${FAKE_TOKEN})`,
        '',
        'The value stays encrypted; I only see that it exists.',
      ].join('\n'),
  },
  {
    id: 'bare-setup-url',
    label: 'Bare setup URL',
    text: (origin) =>
      `Open this to connect Gmail: ${origin}/connect/${FAKE_TOKEN}\n\nReply **done** when it says connected.`,
  },
  {
    id: 'reference-links',
    label: 'Reference links',
    text: () =>
      [
        'Two sources, cited by reference: [the docs][1] and [the changelog][2].',
        '',
        'A second paragraph, so the definitions land in a later block.',
        '',
        '[1]: https://kortix.com/docs',
        '[2]: https://kortix.com/changelog',
      ].join('\n'),
  },
  {
    id: 'links-and-list',
    label: 'Links and a list',
    text: () =>
      [
        'A list, then links. See [the changelog](https://kortix.com/changelog) for context:',
        '',
        '- The first item',
        '- The second item, with `inline code`',
        '- The last item, which is the last child while it streams',
        '',
        'A bare URL: https://kortix.com/docs',
      ].join('\n'),
  },
  {
    // A link to an artifact shows its kind glyph before the label: one per kind, a bare URL
    // (the title replaces it), a bold label, and one the viewer cannot open (a plain link).
    id: 'artifact-links',
    label: 'Artifact links',
    text: (origin) => {
      const [doc, sheet, slides, page, pdf] = DEBUG_ARTIFACTS.map((a) => debugArtifactHref(a.id));
      return [
        `Created **[Launch plan](${doc})** in your Library.`,
        '',
        `- The numbers are in [Monthly budget](${sheet}), the story in [Product launch deck](${slides}).`,
        `- The site: [Portfolio](${page}). The contract: [Signed contract](${pdf}).`,
        `- A bare link: ${origin}${doc}`,
        `- [A doc you cannot open](${debugArtifactHref(DEBUG_MISSING_ARTIFACT)}) stays a plain link.`,
      ].join('\n');
    },
  },
  {
    // GFM task list: the read-only checkbox beside body text.
    id: 'task-list',
    label: 'Task list',
    text: () =>
      [
        'Cleanup done:',
        '',
        '- [x] Redis client removed',
        '- [x] Queue workers moved to the job table',
        '- [ ] Old cache keys deleted after the next deploy',
      ].join('\n'),
  },
  {
    // The app has no `/drives` route: each drive link opens the file preview.
    id: 'drive-file-links',
    label: 'Drive file links',
    text: (origin) =>
      [
        'The photo is in your Drive:',
        '',
        '- [Download](/drives/me/Team%20photos/avatar.jpg)',
        `- [Download (absolute link)](${origin}/drives/me/Team%20photos/avatar.jpg)`,
        '- [Another site](https://example.com/drives/me/avatar.jpg) stays a web link',
      ].join('\n'),
  },
  {
    // An agent writes full URLs to this app. A click navigates in place, with
    // no page load; a Cmd/Ctrl click still opens a new tab.
    id: 'app-links',
    label: 'App links',
    text: (origin) =>
      [
        'Open these in place:',
        '',
        `- [Review](${origin}/debug/stream?scenario=app-links&at=end&working=0&from=absolute)`,
        `- [Settings](${origin}/settings)`,
        '- [Another site](https://example.com/settings) opens a new tab',
      ].join('\n'),
  },
];

/** ~100 characters a second, about what a model streams. */
const TICK_MS = 40;
const CHARS_PER_TICK = 4;

/**
 * The first state, from `?scenario=…&at=…&working=…`. `until=<text>` stops just
 * after the first occurrence of that text, so a check can name a phase without
 * counting characters. With neither `at` nor `until`, the replay plays from 0.
 */
function replayFromUrl() {
  const params = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '');
  const scenario = SCENARIOS.find((s) => s.id === params.get('scenario')) ?? SCENARIOS[0];
  const text = scenario.text(typeof window !== 'undefined' ? window.location.origin : '');
  const atParam = params.get('at');
  const until = params.get('until');
  const untilIndex = until ? text.indexOf(until) : -1;
  const at =
    untilIndex !== -1
      ? untilIndex + (until?.length ?? 0)
      : atParam === 'end'
        ? text.length
        : Math.min(text.length, Math.max(0, Number(atParam) || 0));
  return {
    scenarioId: scenario.id,
    at,
    working: params.get('working') !== '0',
    play: atParam === null && until === null,
  };
}

export function DebugStreamHarness() {
  const [queryClient] = useState(() => {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
    seedDebugArtifacts(client);
    return client;
  });
  const [initial] = useState(replayFromUrl);
  const [scenarioId, setScenarioId] = useState(initial.scenarioId);
  const [at, setAt] = useState(initial.at);
  const [working, setWorking] = useState(initial.working);
  const [play, setPlay] = useState(initial.play);

  const scenario = SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0];
  // Setup links are recognised by origin, so the text carries the real one.
  const text = useMemo(
    () => scenario.text(typeof window !== 'undefined' ? window.location.origin : ''),
    [scenario],
  );
  const playing = play && at < text.length;

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(
      () => setAt((current) => Math.min(text.length, current + CHARS_PER_TICK)),
      TICK_MS,
    );
    return () => clearInterval(timer);
  }, [playing, text]);

  const restart = (id: string) => {
    setScenarioId(id);
    setAt(0);
    setWorking(true);
    setPlay(true);
  };

  const shown = text.slice(0, at);

  return (
    <QueryClientProvider client={queryClient}>
      <div className="bg-background min-h-dvh">
        <header className="border-border bg-background sticky top-0 z-10 border-b">
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-7 py-4">
            <div className="space-y-0.5">
              <h1 className="text-foreground text-sm font-medium">Streaming markdown</h1>
              <p className="text-muted-foreground text-xs">
                One assistant message, replayed through the transcript renderer.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {SCENARIOS.map((s) => (
                <Button
                  key={s.id}
                  variant={s.id === scenario.id ? 'secondary' : 'ghost'}
                  aria-pressed={s.id === scenario.id}
                  onClick={() => restart(s.id)}
                >
                  {s.label}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => {
                  if (at >= text.length) setAt(0);
                  setWorking(true);
                  setPlay(!playing);
                }}
              >
                {playing ? 'Pause' : 'Play'}
              </Button>
              <Button
                onClick={() => {
                  setPlay(false);
                  setAt((a) => Math.min(text.length, a + 8));
                }}
              >
                Step +8
              </Button>
              <Button
                onClick={() => {
                  setPlay(false);
                  setAt(text.length);
                }}
              >
                To end
              </Button>
              <Button
                variant={!working ? 'secondary' : 'ghost'}
                aria-pressed={!working}
                onClick={() => setWorking((w) => !w)}
              >
                {working ? 'Turn: working' : 'Turn: ended'}
              </Button>
              <span
                data-testid="stream-position"
                className="text-muted-foreground font-mono text-xs tabular-nums"
              >
                {at}/{text.length}
              </span>
            </div>
          </div>
        </header>

        <div role="log" className={SESSION_TRANSCRIPT_CLASS}>
          {/* The same wrapper session-chat.tsx puts around a turn's text. */}
          <div data-testid="stream-replay" className="min-w-0 text-sm">
            {shown ? <ThrottledMarkdown content={shown} isStreaming={working} /> : null}
          </div>
          {working ? <SessionBusyIndicator className="mt-3" /> : null}
        </div>
      </div>
    </QueryClientProvider>
  );
}
