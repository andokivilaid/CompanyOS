/**
 * `task` / `agent` — a sub-agent call as one agent row. Port of apps/web
 * `tool/tools/task-tool.tsx`:
 *
 *   [face] Researcher  Read the market report             ◠ Working
 *          │ the brief · why it did not finish · Open ↗
 *
 * The state is the child session's (fallback: the call's), as a glyph and a muted word.
 */

import { useContext, useMemo } from 'react';
import { getChildSessionId } from '@kortix/sdk';
import { useSessionAsks } from '@kortix/sdk/react';
import { Text } from '@/components/ui/text';
import { useProjectSession } from '@/lib/projects/hooks';
import { agentDisplayName } from '@/lib/session/composer-config';
import { useSessionStatus } from '@/lib/session/session-store';
import { firstMeaningfulLine } from '@/lib/session/tool-part-accessors';
import { AGENT_CALL_GLYPH, AGENT_CALL_LABEL, agentCallState, agentSessionDisplay } from '@/lib/session/tools/agents-task';
import { AgentFailure, AgentRow, AgentRowBody, OpenAgentAction } from '../shared/message-row';
import { ConnectorHandoffContext } from '../shared/connector-handoff-context';
import { partError, partInput, partMetadata, partStatus, useToolNavigation } from '../shared/infrastructure';
import { ToolRegistry } from '../shared/registry';
import { TURN_TYPE, useTurnPalette } from '../shared/styles';
import type { ToolProps } from '../shared/types';
import { SubAgentStatusBanner, useChildSession } from './sub-agent';

/** The agent name an inline agent spec's child runs under (pi `INLINE_AGENT`). */
const INLINE_AGENT = 'inline';

export function TaskTool({ call }: ToolProps) {
  const palette = useTurnPalette();
  const input = partInput(call);
  const status = partStatus(call);
  const errorText = partError(call);
  const metadata = partMetadata(call);
  const childSessionId = useMemo(() => getChildSessionId(call), [call]);
  const { childThread } = useChildSession(childSessionId);
  const { enabled: navigationEnabled, openSession } = useToolNavigation();
  const handoff = useContext(ConnectorHandoffContext);
  const childRow = useProjectSession(handoff?.projectId ?? null, childSessionId ?? null).data;
  const childLive = useSessionStatus(childSessionId);

  // Tool input is the model's JSON: every field is `unknown` at runtime. Read
  // each field by type so a truthy non-string never crashes rendering, and
  // support pi's object `agent` spec (`{ description?, ... }`) and Codex's
  // `message` field (web parity with packages/ui `task-tool.tsx`).
  const subagentType =
    (typeof input.subagent_type === 'string' && input.subagent_type.trim()) ||
    (typeof input.agent === 'string' && input.agent.trim()) ||
    (typeof input.agent === 'object' && input.agent !== null ? INLINE_AGENT : '') ||
    'general';
  const inlineRole =
    typeof input.agent === 'object' &&
    input.agent !== null &&
    typeof (input.agent as { description?: unknown }).description === 'string'
      ? (input.agent as { description: string }).description.trim()
      : '';
  const name = typeof input.name === 'string' ? input.name.trim().replace(/^@/, '') : '';
  const description = useMemo(
    () =>
      (typeof input.description === 'string' && input.description.trim()) ||
      firstMeaningfulLine(input.prompt) ||
      // Codex `spawn_agent`.
      firstMeaningfulLine(input.message) ||
      firstMeaningfulLine(input.title, 80),
    [input],
  );
  const prompt =
    typeof input.prompt === 'string'
      ? input.prompt.trim()
      : typeof input.message === 'string'
        ? input.message.trim()
        : '';

  // A colleague waiting on human approval (`awaitingApproval`): no child
  // session exists yet. Show "Needs you" while the ask stays open.
  const askId =
    !childSessionId && metadata.awaitingApproval === true && typeof metadata.askId === 'string'
      ? metadata.askId
      : undefined;
  const openAsks = useSessionAsks(handoff?.projectId ?? '', {
    enabled: !!handoff?.projectId && typeof askId === 'string',
  });
  const awaitingApproval =
    !childSessionId &&
    !errorText &&
    metadata.awaitingApproval === true &&
    (typeof askId === 'string'
      ? openAsks.data
        ? openAsks.data.asks.some((ask) => ask.id === askId)
        : status !== 'completed'
      : status !== 'completed');

  const lastReply = childThread?.messages.findLast((message) => message.role === 'assistant');
  const state = awaitingApproval
    ? 'needs_input'
    : agentCallState({
        status,
        hasError: !!errorText,
        background: metadata.background === true,
        childDisplay: childRow ? agentSessionDisplay(childRow) : null,
        childLiveType: childLive?.type ?? null,
        childReplied: !!lastReply && lastReply.completed_at !== null,
      });
  const failedBeforeStart = !!errorText && !childSessionId;
  const stateLabel = failedBeforeStart ? 'Didn’t start' : AGENT_CALL_LABEL[state];
  const agentName = agentDisplayName(subagentType);
  const handle = name || inlineRole || subagentType;
  const title = name || inlineRole || agentName;
  const canOpen = navigationEnabled && !!childSessionId;
  const hasBody = (!!prompt && prompt !== description) || !!errorText || canOpen;

  // One agent row (web `TaskTool`): face · who · what it was asked · state. Open, the brief,
  // why it did not finish, and Open for the agent's own session.
  return (
    <>
      <AgentRow
        testID="agent-call-row"
        handle={handle}
        title={title}
        subtitle={description || null}
        state={stateLabel}
        glyph={AGENT_CALL_GLYPH[state]}
        body={
          hasBody ? (
            <AgentRowBody>
              {prompt && prompt !== description ? (
                <Text numberOfLines={4} style={[TURN_TYPE.sm, { color: palette.mutedForeground }]}>
                  {prompt}
                </Text>
              ) : null}
              {errorText ? (
                <AgentFailure
                  sentence={failedBeforeStart ? 'The agent could not be started.' : 'The agent stopped before it finished.'}
                  raw={errorText}
                  toolName={call.name}
                />
              ) : null}
              {canOpen ? <OpenAgentAction label={`Open ${title}`} onPress={() => openSession(childSessionId!)} /> : null}
            </AgentRowBody>
          ) : undefined
        }
      />
      <SubAgentStatusBanner childSessionId={childSessionId} childThread={childThread} />
    </>
  );
}
ToolRegistry.register('task', TaskTool);
