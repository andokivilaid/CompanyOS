/**
 * ToolPartRenderer — one tool call as a row.
 *
 * Mirrors apps/web `tool/tool-part-renderer.tsx`:
 * - `todoread` renders nothing;
 * - a thrown call (`status === 'error'`) is a `BasicTool` titled with the
 *   humanised tool name, subtitle "failed", the MCP server as its arg, and a
 *   `ToolError` body;
 * - every other call supplies the ambient row state (`ToolRunningContext`,
 *   `ToolOutcomeContext`, `StalePendingContext`, `ToolDurationContext`) and
 *   renders its row; a pending permission forces the row open, locks it, and
 *   shows the inline Deny / Allow always / Allow once prompt under it.
 *
 * Mobile rows use the registered tool renderer, or a raw-output fallback.
 */

import React, { memo, useEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { getChildSessionId, getToolInfo, kortixPlatformTool, parseKortixToolResult, parseWorkflowRun, partOutcome, sessionLogOpenCall, pausedScheduledTriggers, stripAnsi, toolCallScheduledTriggers, toolKind, type ToolCallBlock } from '@kortix/sdk';
import { Text } from '@/components/ui/text';
import { hasPlatformCardBody, PlatformCardBody } from './tools/platform-card-body';
import type { PermissionRequest } from '@/lib/session/types';
import { usePendingPermissions } from '@/lib/session/session-store';
import { getDiffStats } from '@/lib/session/diff-utils';
import {
  isStalePending,
  isToolRunning,
  failedCallName,
  toolDurationMs,
} from '@/lib/session/activity';
import { disclosureKey } from '@/lib/session/disclosure-store';
import { webSpace } from '@/lib/session/user-message';
import {
  BasicTool,
  RawOutputBlock,
  StalePendingContext,
  ToolDurationContext,
  ToolMotionContext,
  ToolOutcomeContext,
  ToolRunningContext,
  TurnLiveContext,
} from './shared/infrastructure';
import { TURN_SPACE, TURN_TYPE, useTurnPalette } from './shared/styles';
import { getToolIconByName } from './shared/tool-icons';
import { partError, partInput, partMetadata, partRawOutput, partStatus } from '@/lib/session/tool-part-accessors';
import { ToolError } from './tool-error';
import { ToolRegistry } from './shared/registry';
import { ConnectorHandoffContext } from './shared/connector-handoff-context';
import { SchedulingPauseRow } from './tools/scheduling-pause-row';
export type PermissionReply = 'once' | 'always' | 'reject';

// ─── Permission prompt ───────────────────────────────────────────────────────

/**
 * The blocked tool row's marker for a pending permission. Deny / Allow
 * always / Allow once now live on `PermissionPromptCard`, pinned above the
 * composer (COR-137 Task 7) so the ask is never missed off-screen; this row
 * keeps only a quiet line so the reader can see which call is waiting.
 * Appears 50ms after mount, matching the previous inline prompt's timing.
 */
function PermissionPromptInline({ permission }: { permission: PermissionRequest }) {
  const palette = useTurnPalette();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 50);
    return () => clearTimeout(timer);
  }, []);

  if (!visible) return null;

  return (
    <View
      style={{
        paddingHorizontal: webSpace(2.5),
        paddingVertical: TURN_SPACE.gap2,
      }}
    >
      <Text style={[TURN_TYPE.xs, { color: palette.mutedForeground }]}>Waiting for your permission</Text>
    </View>
  );
}

// ─── ToolPartRenderer ────────────────────────────────────────────────────────

export interface ToolPartRendererProps {
  /**
   * The session-log tool call. A closure-rule (interrupted) call is read open
   * (`sessionLogOpenCall`), so a dead call renders the same on v1 and v2.
   */
  call: ToolCallBlock;
  /** Reads the call's pending permission from the sync store when `permission` is not passed. */
  sessionId?: string;
  /** The owning turn is still working. Defaults to `TurnLiveContext`. */
  turnLive?: boolean;
  permission?: PermissionRequest;
  onPermissionReply?: (requestId: string, reply: PermissionReply) => void;
  defaultOpen?: boolean;
}

function usePendingPermission(call: ToolCallBlock, sessionId?: string, permissionProp?: PermissionRequest) {
  const sessionPermissions = usePendingPermissions(permissionProp ? undefined : sessionId);
  return permissionProp ?? sessionPermissions.find((p) => p.tool?.callID === call.call_id);
}

function RowAmbient({ running, stale, turnLive, outcome, durationMs, permission, onPermissionReply, children }: {
  running: boolean;
  stale: boolean;
  /** The owning turn is still working. */
  turnLive: boolean;
  outcome: ReturnType<typeof partOutcome>;
  durationMs: number | undefined;
  permission?: PermissionRequest;
  onPermissionReply?: ToolPartRendererProps['onPermissionReply'];
  children: React.ReactNode;
}) {
  // A call still `running` / `pending` after its turn ended (Stop, an interrupt, a
  // crash) never finishes. `running` stays true for the row's wording; motion goes off.
  const motion = turnLive || !running;
  return (
    <ToolRunningContext.Provider value={running}>
      <ToolMotionContext.Provider value={motion}>
        <TurnLiveContext.Provider value={turnLive}>
          <ToolOutcomeContext.Provider value={outcome}>
            <ToolDurationContext.Provider value={durationMs}>
              <StalePendingContext.Provider value={stale}>
                <View style={{ position: 'relative' }}>
                  {children}
                  {permission && onPermissionReply ? (
                    <View style={{ marginTop: TURN_SPACE.gap1_5 }}>
                      <PermissionPromptInline permission={permission} />
                    </View>
                  ) : null}
                </View>
              </StalePendingContext.Provider>
            </ToolDurationContext.Provider>
          </ToolOutcomeContext.Provider>
        </TurnLiveContext.Provider>
      </ToolMotionContext.Provider>
    </ToolRunningContext.Provider>
  );
}

function ToolPartRendererImpl({
  call: given,
  sessionId,
  turnLive: turnLiveProp,
  permission: permissionProp,
  onPermissionReply,
  defaultOpen,
}: ToolPartRendererProps) {
  const ambientTurnLive = React.useContext(TurnLiveContext);
  const turnLive = turnLiveProp ?? ambientTurnLive;
  // One open block per call object (`sessionLogOpenCall` caches it), so the
  // memos below and the renderers' own memos hold while the call is unchanged.
  const call = sessionLogOpenCall(given);

  const permission = usePendingPermission(call, sessionId, permissionProp);

  const outcome = useMemo(() => partOutcome(call), [call]);
  const durationMs = useMemo(() => toolDurationMs(call), [call]);
  const stale = isStalePending(call, turnLive);
  const running = isToolRunning(call, turnLive);
  const forceOpen = Boolean(permission);
  const rowKey = disclosureKey('tool', call.id);

  const input = partInput(call);
  const info = getToolInfo(call.name, input);

  const stat = useMemo(() => {
    if (call.name !== 'edit' && call.name !== 'morph_edit') return undefined;
    if (typeof input.oldString !== 'string' || typeof input.newString !== 'string') return undefined;
    return getDiffStats(input.oldString, input.newString);
  }, [call.name, input.oldString, input.newString]);

  // A My Kortix platform tool answers with one JSON card. The person reads its title and
  // subtitle; the JSON and the error message are the model's and never render (as on web).
  const platformCard = useMemo(() => {
    if (!kortixPlatformTool(call.name)) return null;
    const status = partStatus(call);
    if (status !== 'completed' && status !== 'error') return null;
    return parseKortixToolResult(status === 'error' ? (partError(call) ?? '') : partRawOutput(call), call.name)?.card ?? null;
  }, [call]);

  if (call.name === 'todoread') return null;

  if (platformCard) {
    const body = hasPlatformCardBody(platformCard);
    // A sign-in or save link is the card's action: the row opens itself, as on web.
    const attention = platformCard.links.some((link) => link.external);
    return (
      <RowAmbient running={false} stale={false} turnLive={turnLive} outcome={outcome} durationMs={durationMs} permission={permission} onPermissionReply={onPermissionReply}>
        <BasicTool
          disclosureId={rowKey}
          icon={getToolIconByName(info.icon)}
          trigger={{ title: platformCard.title, subtitle: platformCard.subtitle }}
          defaultOpen={defaultOpen || attention}
          forceOpen={forceOpen}
          locked={forceOpen}
        >
          {body ? <PlatformCardBody card={platformCard} /> : null}
        </BasicTool>
      </RowAmbient>
    );
  }

  // The image card draws its own failure and a stop in place of the image. As on web
  // (`drawsOwnError`), an agent call with a child session keeps its row (Open, why it did not
  // finish), and a failed workflow keeps its agents' rows.
  const drawsOwnError =
    call.name === 'image_gen' ||
    (toolKind(call.name) === 'task' && Boolean(getChildSessionId(call))) ||
    (call.name === 'workflow' && parseWorkflowRun(partMetadata(call)) !== null);
  if (partStatus(call) === 'error' && !drawsOwnError) {
    const { display, server } = failedCallName(call.name, partInput(call));
    return (
      <RowAmbient running={false} stale={false} turnLive={turnLive} outcome={outcome} durationMs={durationMs}>
          <BasicTool
            disclosureId={rowKey}
            trigger={{ title: display, subtitle: 'failed', args: server ? [server] : undefined }}
            defaultOpen={defaultOpen}
            forceOpen={forceOpen}
            locked={forceOpen}
          >
            <ToolError error={partError(call) ?? ''} toolName={call.name} partId={call.id} />
          </BasicTool>
      </RowAmbient>
    );
  }

  // A registered renderer owns its whole row, as on web (`tool/tools/*`).
  const Registered = ToolRegistry.get(call.name);
  if (Registered) {
    return (
      <RowAmbient running={running} stale={stale} turnLive={turnLive} outcome={outcome} durationMs={durationMs} permission={permission} onPermissionReply={onPermissionReply}>
        <Registered
          call={call}
          sessionId={sessionId}
          defaultOpen={defaultOpen}
          forceOpen={forceOpen}
          locked={forceOpen}
          onPermissionReply={onPermissionReply}
        />
      </RowAmbient>
    );
  }

  const rawOutput = partRawOutput(call);
  const body = call.status === 'complete' && rawOutput.trim()
    ? <RawOutputBlock output={stripAnsi(rawOutput).trim()} />
    : null;

  return (
    <RowAmbient running={running} stale={stale} turnLive={turnLive} outcome={outcome} durationMs={durationMs} permission={permission} onPermissionReply={onPermissionReply}>
      <BasicTool
        disclosureId={rowKey}
        icon={getToolIconByName(info.icon)}
        trigger={{ title: info.title, subtitle: info.subtitle, stat }}
        defaultOpen={defaultOpen}
        forceOpen={forceOpen}
        locked={forceOpen}
      >
        {body}
      </BasicTool>
    </RowAmbient>
  );
}

/**
 * The paused-scheduling notice under a call that armed a schedule while the
 * workspace pauses its triggers (`SchedulingPauseRow`). It sits under every
 * row shape: the platform card (`kortix_schedules`), a registered renderer and
 * the bash row (`kortix loop`, `kortix triggers add`). Detection reads the
 * call's result, never the prompt.
 */
function SchedulingPauseNotices({ call }: { call: ToolCallBlock }) {
  const projectId = React.useContext(ConnectorHandoffContext)?.projectId ?? null;
  const triggers = useMemo(() => toolCallScheduledTriggers(call), [call]);
  // Only a call that reported a row held by a pause mounts the row (and reads anything).
  if (!projectId || pausedScheduledTriggers(triggers).length === 0) return null;
  return (
    <View style={{ marginTop: webSpace(2) }}>
      <SchedulingPauseRow projectId={projectId} triggers={triggers} />
    </View>
  );
}

/** A block that is not a tool call (a harness block a host mistyped) renders nothing: the row must never throw. */
function ToolPartRendererGuard(props: ToolPartRendererProps) {
  if (props.call?.type !== 'tool_call') return null;
  return (
    <>
      <ToolPartRendererImpl {...props} />
      <SchedulingPauseNotices call={props.call} />
    </>
  );
}

/** Default shallow compare: calls are replaced, not mutated, when they change. */
export const ToolPartRenderer = memo(ToolPartRendererGuard);
ToolPartRenderer.displayName = 'ToolPartRenderer';
