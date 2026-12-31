/**
 * SessionStatesScreen: every state the session page can be in, one under the
 * other, drawn by the components the page itself uses. For reading the words
 * and the look side by side. Dev builds only: `kortix://session-states`.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { colorScheme as nativewindColorScheme, useColorScheme } from 'nativewind';
import { SESSION_FIXTURE } from '@kortix/shared/session-fixture';
import type { SessionPrompt } from '@kortix/sdk';

import { ConnectStates } from '@/components/debug/ConnectStates';
import { Composer } from '@/components/kortix/composer';
import { PermissionPromptCard } from '@/components/session/PermissionPromptCard';
import { SessionAccessPrompt } from '@/components/session/SessionAccessPrompt';
import { QuestionPrompt } from '@/components/session/QuestionPrompt';
import { QueuePanel } from '@/components/session/QueuePanel';
import { SessionBusyIndicator } from '@/components/session/session-busy-indicator';
import { ImageStatus } from '@/components/session/SessionConnecting';
import { TurnErrorDisplay } from '@/components/session/SessionErrorBanner';
import { SessionIssueCard } from '@/components/session/SessionIssueCard';
import { SessionRetryDisplay } from '@/components/session/session-retry-display';
import { TranscriptPlaceholder } from '@/components/session/TranscriptPlaceholder';
import { CompactionFailedRow, CompactionMarker } from '@/components/session/turn/compaction-divider';
import { MessageBody, UserMessageBubble } from '@/components/session/turn/user-message';
import { TurnStoppedBy } from '@/components/session/turn/turn-stopped-by';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import type { SessionImageStep } from '@/lib/session/connect-step';
import type { PermissionRequest, QuestionRequest } from '@/lib/session/types';
import type { SessionIssue } from '@/lib/session/session-issue';
import { useThemeStore } from '@/stores/theme-store';

const noop = () => {};
const settled = async () => {};
const NO_SESSIONS: { id: string; title: string }[] = [];

/** The issues that stop a session before it opens, and those that stop an open one. */
const OPENING: readonly SessionIssue[] = ['offline', 'start', 'slow', 'repository', 'missing'];
const OPEN: readonly SessionIssue[] = ['stopped', 'lost', 'signedOut', 'dropped', 'missing'];
const WHEN: Record<SessionIssue, string> = {
  offline: 'No connection',
  start: 'Could not open',
  slow: 'Too slow to open',
  stopped: 'Paused',
  lost: 'Needs a fresh start',
  repository: 'Project files not reachable',
  missing: 'Deleted or no longer shared',
  signedOut: 'Signed out',
  dropped: 'Stopped answering',
};

const TURN_ERRORS: readonly [string, string][] = [
  ['Model busy', '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}} 529'],
  ['Model not connected', 'AI_APICallError: 401 invalid x-api-key'],
  ['Session too long', 'prompt is too long: 214000 tokens > 200000 maximum'],
  ['Connection dropped', 'TypeError: getaddrinfo ENOTFOUND gateway.example'],
  ['Model not available', 'ModelNotFoundError: model example/some-model not found'],
  ['Anything else', 'Error: unexpected_state at step.run(…)'],
  ['Out of credits', 'Payment Required: Insufficient credits. Balance: 0 credits'],
  ['Plan limit', 'subscription_required'],
];

const BATCHED_PERMISSIONS: readonly PermissionRequest[] = [
  { id: 'demo-perm-1', sessionID: 'ses_demo_batch', permission: 'edit', patterns: ['src/theme/colors.ts'], metadata: {}, always: ['*'] },
  { id: 'demo-perm-2', sessionID: 'ses_demo_batch', permission: 'edit', patterns: ['src/theme/spacing.ts'], metadata: {}, always: ['*'] },
  { id: 'demo-perm-3', sessionID: 'ses_demo_batch', permission: 'edit', patterns: ['src/components/Card.tsx'], metadata: {}, always: ['*'] },
  { id: 'demo-perm-4', sessionID: 'ses_demo_batch', permission: 'edit', patterns: ['src/components/Header.tsx'], metadata: {}, always: ['*'] },
  { id: 'demo-perm-5', sessionID: 'ses_demo_batch', permission: 'edit', patterns: ['src/app/layout.tsx'], metadata: {}, always: ['*'] },
];

const DEMO_ACCESS_ASKS = [
  {
    id: 'demo-access-1',
    session_id: 'ses_demo_batch',
    request_id: 'req-access-1',
    kind: 'access',
    title: 'Colleague access requested',
    asked_at: '2026-01-01T00:00:00.000Z',
    access: {
      colleague: 'Summarize recent pull requests and draft release notes',
      connectors: ['github', 'linear'],
      secrets: ['RELEASE_SIGNING_TOKEN'],
    },
  },
] as unknown as Parameters<typeof SessionAccessPrompt>[0]['asks'];

const QUEUED = ['Then add a dark version', 'And write the release notes'].map((text, index) => ({
  prompt_id: `state-${index}`,
  client_message_id: `state-${index}`,
  message_id: `state-${index}`,
  text,
  full_text: text,
  attachments: [],
  status: 'queued',
  placement: 'composer',
  created_at: '2026-01-01T00:00:00.000Z',
})) as unknown as SessionPrompt[];

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 28 }}>
      <Text className="font-roobert-semibold text-2xl">{title}</Text>
      {children}
    </View>
  );
}

function State({ name, children }: { name: string; children: ReactNode }) {
  return (
    <View style={{ gap: 10 }}>
      <Text variant="muted">{name}</Text>
      {children}
    </View>
  );
}

/** A slice of the page, for what stands in its middle. */
function Page({ children }: { children: ReactNode }) {
  return (
    <View className="justify-center rounded-3xl border border-border bg-background px-4 py-10" style={{ minHeight: 260 }}>
      {children}
    </View>
  );
}

export function SessionStatesScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { colorScheme } = useColorScheme();
  const isDark = colorScheme === 'dark';
  const [since] = useState(() => new Date(Date.now() - 42_000).toISOString());
  const image = (state: SessionImageStep['state']) => ({ state, since }) as unknown as SessionImageStep;

  useEffect(
    () => () => {
      nativewindColorScheme.set(useThemeStore.getState().preference);
    },
    [],
  );
  const toggleTheme = useCallback(() => nativewindColorScheme.set(isDark ? 'light' : 'dark'), [isDark]);

  return (
    <View className="flex-1 bg-background">
      <View className="flex-row items-center justify-between px-4 pb-2" style={{ paddingTop: insets.top + 8 }}>
        <Button variant="ghost" size="sm" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}>
          <Text>Close</Text>
        </Button>
        <Button variant="secondary" size="sm" className="rounded-full" onPress={toggleTheme}>
          <Text>{isDark ? 'Dark' : 'Light'}</Text>
        </Button>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 120, gap: 56 }}>
        <Group title="Opening">
          <State name="Messages loading">
            <Page>
              <TranscriptPlaceholder state="loading" onRetry={noop} />
            </Page>
          </State>
          <State name="Messages slow to load">
            <Page>
              <TranscriptPlaceholder state="slow" onRetry={noop} />
            </Page>
          </State>
          <State name="Messages could not load">
            <Page>
              <TranscriptPlaceholder state="error" onRetry={noop} />
            </Page>
          </State>
          {(['resolving', 'building', 'serving_last_ready'] as const).map((state) => (
            <State key={state} name="Preparing, first time in a workspace">
              <View style={{ marginHorizontal: -16 }}>
                <ImageStatus step={image(state)} />
              </View>
            </State>
          ))}
        </Group>

        <Group title="Could not open">
          {OPENING.map((issue) => (
            <State key={issue} name={WHEN[issue]}>
              <Page>
                <SessionIssueCard issue={issue} layout="page" onRestart={noop} onBack={noop} />
              </Page>
            </State>
          ))}
          <State name="Trying again">
            <Page>
              <SessionIssueCard issue="start" layout="page" onRestart={noop} onBack={noop} busy />
            </Page>
          </State>
          <State name="Only the owner can restart it">
            <Page>
              <SessionIssueCard issue="start" layout="page" onRestart={noop} onBack={noop} canManage={false} />
            </Page>
          </State>
        </Group>

        <Group title="Stopped while open">
          {OPEN.map((issue) => (
            <State key={issue} name={WHEN[issue]}>
              <SessionIssueCard
                issue={issue}
                layout="card"
                onRetry={noop}
                onRestart={noop}
                onBack={issue === 'missing' || issue === 'lost' ? noop : undefined}
              />
            </State>
          ))}
        </Group>

        <Group title="Working">
          <State name="Message sent">
            <View className="items-end">
              <UserMessageBubble isDark={isDark}>
                <MessageBody text="Make the header smaller" sessions={NO_SESSIONS} />
              </UserMessageBubble>
            </View>
          </State>
          <State name="Thinking">
            <SessionBusyIndicator />
          </State>
          <State name="A long step">
            <SessionBusyIndicator statusText="Running a command" elapsedLabel="1m 24s" />
          </State>
          <State name="Trying again by itself">
            <SessionRetryDisplay message="overloaded_error 529" attempt={2} secondsLeft={7} />
          </State>
          <State name="Stopped by a person">
            <TurnStoppedBy name="Alex" />
          </State>
          <State name="Messages waiting">
            <QueuePanel
              messages={QUEUED}
              senderOf={() => null}
              actionsOf={() => ({ own: true, removable: true })}
              onRemove={settled}
              onSendNow={settled}
            />
          </State>
        </Group>

        <Group title="Waiting for you">
          <State name="Permission">
            <PermissionPromptCard
              sessionId="ses_demo_single"
              permission={SESSION_FIXTURE.permissions[0] as unknown as PermissionRequest}
              onReply={settled}
            />
          </State>
          <State name="Batched permissions (5)">
            <PermissionPromptCard
              sessionId="ses_demo_batch"
              permissions={BATCHED_PERMISSIONS}
              onReply={settled}
            />
          </State>
          <State name="Colleague access">
            <SessionAccessPrompt projectId="demo-project" asks={DEMO_ACCESS_ASKS} />
          </State>
          <State name="Question">
            <QuestionPrompt
              request={SESSION_FIXTURE.questions[0] as unknown as QuestionRequest}
              onReply={noop}
              onReject={noop}
            />
          </State>
        </Group>

        <Group title="Connect an app">
          <ConnectStates state={State} />
        </Group>

        <Group title="A reply that failed">
          {TURN_ERRORS.map(([name, text]) => (
            <State key={name} name={name}>
              <TurnErrorDisplay errorText={text} isAbort={false} errorDetails={{ provider: 'example', requestId: 'req_0000' }} />
            </State>
          ))}
        </Group>

        <Group title="Long sessions">
          <State name="Summarizing">
            <CompactionMarker running />
          </State>
          <State name="Summarized">
            <CompactionMarker running={false} summary="The header is smaller and the tests pass." />
          </State>
          <State name="Could not summarize">
            <CompactionFailedRow error="context_length_exceeded" />
          </State>
        </Group>

        <Group title="Chat input">
          <State name="Ready">
            <Composer value="" onChangeText={noop} onSubmit={noop} onAttach={noop} />
          </State>
          <State name="Not ready yet">
            <Composer value="" onChangeText={noop} onSubmit={noop} onAttach={noop} disabled />
          </State>
        </Group>
      </ScrollView>
    </View>
  );
}
