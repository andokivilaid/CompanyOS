'use client';

/**
 * One burst — a maximal run of non-text blocks.
 *
 * Renders as a chain of thought: a muted summary line ("Completed 7 steps")
 * that expands into a connected vertical chain. The chain has two levels — a
 * run of consecutive same-family calls is ONE step that opens to its members,
 * so the expansion groups the work the same way the summary line counts it.
 *
 * A burst holding exactly ONE call has no summary line at all. It renders as
 * that call and nothing else: no title, no chain rail, no closing step, and no
 * leading glyph on the row (see `bare` below). "Completed 1 step" over a single
 * row is a door in front of a door.
 *
 * The trailing burst stays open for the whole working turn (so SSE gaps between
 * tool calls do not blink it shut); earlier bursts auto-collapse once later
 * text/standalone closes them. Manual after the user's first click. Collapsed
 * height is always one row.
 */

import { ChainOfThought, ChainOfThoughtStep } from '../../primitives/chain-of-thought';
import { Disclosure, DisclosureContent } from '../../primitives/disclosure';
import { ToolActivateContext } from '../tool/shared/infrastructure';
import type { ConversationDensity } from '../../internal/stores/user-preferences-store';
import {
  sessionLogBurstRunning,
  sessionLogBurstSteps,
  sessionLogBurstSummary,
  sessionLogBurstWorkLabel,
  type SessionLogBlock,
  type SessionLogBurstStep,
} from '@kortix/sdk';
import { createContext, memo, useContext, useMemo, useState } from 'react';
import { getChildSessionId } from '../../internal/session-types';
import { StepBody } from './burst-step-body';
import { burstSummaryLabel } from '@kortix/sdk';
import { BurstSummaryTrigger } from './burst-summary-trigger';
import { samePartsList } from './same-parts';
import { ThoughtChainStep } from './thought-chain-step';
import { WorkFoldContext } from './turn-work-accordion';
export { ActivityGroupStep, sameActivityGroupStepProps } from './activity-group-step';

/**
 * What the working turn does right now, for its live run of steps: the step's words ("Searching
 * the web", "Thinking" only while a thought is open, empty between two steps) and when it started.
 * While a run of steps is the turn's last segment and the agent works, that run's row is the turn's
 * one live line, the way Claude.ai shows it: the dots, the current step and its time, over the
 * steps it opens to (KRTX-5238).
 */
export const LiveStepsContext = createContext<{ sessionId: string; label: string; startedAt?: number | null } | null>(null);

/** The agents that still work, by session id (the agents list): a run that started them says so. */
export const AgentsWorkingContext = createContext<ReadonlySet<string>>(new Set());

/** The burst draws a row at all: a run made only of plumbing merges to no steps (`ActivityBurst`). */
export function burstDrawsRow(blocks: SessionLogBlock[]): boolean {
  return sessionLogBurstSteps(blocks).length > 0;
}

/** The turn's last burst already says that work goes on: a live line, or an open thought. A closed thought alone does not. */
export function burstShowsProgress(blocks: SessionLogBlock[], working: boolean): boolean {
  const steps = sessionLogBurstSteps(blocks);
  if (steps.length === 1 && steps[0]?.kind === 'thought') return steps[0].running;
  if (steps.length > 0 && blocks.some((block) => block.type === 'tool_call')) return true;
  // A thought after a compaction, or one before its first word (no step yet, but it draws a row).
  const newest = blocks.at(-1);
  return newest?.type === 'reasoning' && sessionLogBurstRunning([newest], { working });
}

/**
 * A burst of ONE call has nothing to summarise, so it drops the summary line
 * and IS its row.
 *
 * "Completed 1 step" is a door in front of a door: the reader clicks a line
 * that names no tool, no file and no command, to reveal the one row that names
 * all three — and that row already opens on its own. Two clicks and a
 * content-free label to reach what a single row was always going to say.
 *
 * `summary.total === 1` is what makes this safe, not `steps.length === 1`
 * alone: a group row is ONE row over N calls, and "Completed 3 steps" is
 * information the bare row does not carry.
 *
 * A lone thought qualifies too, now that `ThoughtChainStep` gives reasoning a
 * label and a caret of its own. It did not while the thought was unlabelled
 * prose: unwrapping THAT would have pinned the model's reasoning open with
 * nothing left to close it. It is its row even while the model still thinks,
 * from the frame before it has words: one element says "Thinking" and then
 * "Thought", and nothing moves or blinks between the two (KRTX-6060).
 *
 * `bare` drops the summary line, and with it the row's leading glyph. It
 * does not, on its own, decide that a row has no thread — a lone sub-agent is
 * one row here and a whole nested list of steps one level down, so
 * `ActivityStep` keeps a delegate row's icon even when bare, and keeps a
 * failed row's outcome mark. See the `hideIcon` note there.
 *
 * No rows, no burst. `mergeBurstSteps` drops plumbing outright (memory writes,
 * context compaction) and skips blank reasoning fragments, so a run made only
 * of those merges to nothing — and the burst used to draw a summary line
 * ("Housekeeping", or "Worked" with no plumbing) over an empty chain. A
 * disclosure the reader can open onto nothing is worse than silence: it
 * advertises work it cannot show, and the caret promises a body that is not
 * there.
 *
 * The test is `steps`, not `blocks`: `blocks.length > 0` is exactly the case
 * that produced the empty row, because every one of those blocks was filtered
 * out downstream. `steps` IS the list the chain below maps over, so this
 * cannot drift from what renders.
 */
function ActivityBurstImpl({
  blocks,
  sessionId,
  working,
  isTrailing = false,
  disableNavigation,
  density = 'normal',
  defaultOpen = false,
}: {
  /** The burst segment's blocks (`sessionLogTurnSegments`). The rows are
   *  `sessionLogBurstSteps`; whether the burst is still in progress is
   *  `sessionLogBurstRunning` (the trailing burst stays open for the whole
   *  working turn, so a gap between two calls does not blink it shut). */
  blocks: SessionLogBlock[];
  sessionId: string;
  working: boolean;
  /** Last segment in the turn — stay open across SSE gaps between tool calls. */
  isTrailing?: boolean;
  disableNavigation?: boolean;
  /**
   * User preference (`conversationDensity` in the user-preferences store),
   * passed in by the chat surface rather than read here so this component
   * stays pure and testable under `renderToStaticMarkup`.
   *
   * 'normal' opens the run that is working, so its steps show as they happen, and folds it to
   * its summary line when it settles; 'minimal' keeps it one line, and keeps closed the thought
   * rows a bare burst pins open. A reader's click overrides both for good (KRTX-5238).
   */
  density?: ConversationDensity;
  /** The burst's state when it mounts. Read once: nothing re-applies it later. */
  defaultOpen?: boolean;
}) {
  const running = sessionLogBurstRunning(blocks, { working, trailing: isTrailing });
  const autoExpand = density !== 'minimal';
  // The reader's choice, once they click: it stands for good. Until then the run that is working
  // opens on its own in 'normal' density, so its steps show as they happen, and folds back to its
  // summary line when it settles (KRTX-5238: a closed "Thinking" line read as nothing happening).
  // 'minimal' keeps it one line.
  const [chosen, setChosen] = useState<boolean | null>(defaultOpen ? true : null);

  const steps = useMemo((): SessionLogBurstStep[] => {
    const rows = sessionLogBurstSteps(blocks);
    const newest = blocks.at(-1);
    const wordless = rows.length === 0 && newest?.type === 'reasoning' && sessionLogBurstRunning([newest], { working });
    return wordless ? [{ kind: 'thought', key: `thought-${newest.id}`, texts: [], running: true }] : rows;
  }, [blocks, working]);
  const loneThought = steps.length === 1 && steps[0]?.kind === 'thought';
  const summary = useMemo(() => sessionLogBurstSummary(blocks), [blocks]);
  // Under an opened "Worked for" row the burst sits between two sentences of
  // the agent's narration, so its closed line names the work ("Ran 9 commands,
  // updated 2 files · 1 failed") instead of counting steps. Thoughts and the
  // per-call rows stay one click down. Elsewhere the summary goes through
  // unchanged: `burstSummaryLabel` already ignores failures while running.
  const inFold = useContext(WorkFoldContext);
  // A run that started agents says while they still work: "Worked with 3 helper agents · 2 working".
  const agentsWorking = useContext(AgentsWorkingContext);
  const agentsOut = useMemo(
    () =>
      blocks.filter((block) => {
        if (block.type !== 'tool_call') return false;
        const child = getChildSessionId(block);
        return !!child && agentsWorking.has(child);
      }).length,
    [blocks, agentsWorking],
  );
  const title = useMemo(() => {
    const label = inFold ? sessionLogBurstWorkLabel(blocks) : burstSummaryLabel(summary, running);
    return agentsOut ? `${label} · ${agentsOut} working` : label;
  }, [inFold, blocks, summary, running, agentsOut]);

  // The live run is the turn's live line, one call or many: its summary line stands, with the
  // dots, the current step and its time. It settles into the bare row of its one step, the same
  // one line high.
  const liveSteps = useContext(LiveStepsContext);
  // The live line names the work so far, then the current step ("Ran 2 commands, searched 15
  // sources · Thinking"): the step alone read "Thinking" over a long run of work. Between two
  // steps it names only the work.
  const live = useMemo(() => {
    if (!(running && isTrailing && liveSteps) || loneThought) return undefined;
    const now = liveSteps.label;
    // No call yet (a compaction alone): the run's one row says what it is.
    if (!now && !blocks.some((block) => block.type === 'tool_call')) return undefined;
    const done = sessionLogBurstWorkLabel(blocks);
    const afterWork = summary.total > 1 || blocks.at(-1)?.type === 'reasoning';
    const label = now && afterWork && done !== now ? `${done} · ${now}` : now || done;
    return { ...liveSteps, label };
  }, [running, isTrailing, liveSteps, loneThought, summary, blocks]);
  // A run whose agents still work keeps its summary line: it is how the person sees them working.
  const bare = loneThought || (!live && !agentsOut && steps.length === 1 && summary.total === 1);
  if (steps.length === 0) return null;

  return (
    <Disclosure
      // Bare is permanently open — there is no trigger to close it with.
      open={bare || (chosen ?? (autoExpand && running && isTrailing))}
      onOpenChange={setChosen}
      className="group/burst flex-row"
    >
      <BurstSummaryTrigger bare={bare} running={running || agentsOut > 0} title={title} live={live} />

      <DisclosureContent>
        {/*
				  A step in a burst is a sub-step of the turn, not a doorway to the
				  side panel. `ToolActivateContext` is bound ambient-wide by the chat
				  surface so a tool row can jump straight to the Advanced panel — the
				  right behaviour for that panel's own list, wrong here: it silently
				  swapped every row's "click to expand inline" for "click to leave the
				  conversation", and painted a panel-shortcut icon on hover that meant
				  nothing to a reader who never asked to go anywhere. Null it out for
				  everything under this chain so a click always expands in place.
				*/}
        <ToolActivateContext.Provider value={null}>
          {/* `mt-3` is the gap under the summary line. Bare has no summary
					    line, so it has no gap to open. */}
          <div className={bare ? undefined : 'mt-3'}>
            <ChainOfThought>
              {/* A thought row IS a `ChainOfThoughtStep` — it owns the step's
							    open state so it can open itself while the model thinks. */}
              {steps.map((step) =>
                step.kind === 'thought' ? (
                  /* `step.running`, not the burst's — a trailing burst reports
                     running for the whole turn by design, so passing that flag
                     down made every thought the turn ever emitted shimmer and
                     force its paragraph open. Still gated on the burst: once
                     the turn stops working, nothing in it is live, whatever a
                     part's timestamps say. */
                  <ThoughtChainStep
                    key={step.key}
                    texts={step.texts}
                    running={running && step.running}
                    durationMs={step.durationMs}
                    bare={bare}
                    autoOpen={autoExpand}
                  />
                ) : (
                  <ChainOfThoughtStep key={step.key}>
                    <StepBody
                      step={step}
                      bareRow={bare}
                      running={running}
                      sessionId={sessionId}
                      disableNavigation={disableNavigation}
                    />
                  </ChainOfThoughtStep>
                ),
              )}
            </ChainOfThought>
          </div>
        </ToolActivateContext.Provider>
      </DisclosureContent>
    </Disclosure>
  );
}

export const ActivityBurst = memo(
  ActivityBurstImpl,
  (a, b) =>
    a.sessionId === b.sessionId &&
    a.working === b.working &&
    a.isTrailing === b.isTrailing &&
    a.disableNavigation === b.disableNavigation &&
    a.density === b.density &&
    samePartsList(a.blocks, b.blocks),
);
ActivityBurst.displayName = 'ActivityBurst';
