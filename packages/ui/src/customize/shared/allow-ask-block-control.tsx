'use client';

import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react';

import Hint from '../../primitives/hint';
import { tabsSegmentedChipClasses, tabsSegmentedTrackClasses } from '../../primitives/tabs';
import { cn } from '../../internal/lib/utils';
import { useLocalizedUiCatalog } from '../../i18n/ui-catalog/use-localized-ui-catalog';

import type { ConnectorPolicyAction } from '@kortix/sdk';
import type { PolicyChoice } from '../connectors/tools/tool-policy';
import { POLICY_SEGMENTS } from './allow-ask-block-labels';

// Segment definitions + labels live in `./allow-ask-block-labels` so this module
// exports only components (React Fast Refresh).

export interface AllowAskBlockControlProps {
  value: PolicyChoice;
  /** Fires with the pressed decision, or `'default'` from Reset. Never for the already-chosen decision. */
  onChange: (choice: PolicyChoice) => void;
  /** Names the group for a screen reader, e.g. `Permission for send_email`. */
  label: string;
  /** What the default decides. Lit, softly, while `value` is `'default'`. */
  defaultAction?: ConnectorPolicyAction;
  /**
   * Says where a default decision comes from: "Default", "Not in role", "Always asks".
   * Omit it, with `resetLabel`, where a decision is mandatory (a pattern rule):
   * the control then has no Default and Reset slot.
   */
  defaultNote?: string;
  /** The Reset button's label, shown while `value` overrides the default. */
  resetLabel?: string;
  /** Its tooltip and accessible name, e.g. "Reset to default". */
  resetHint?: string;
  /** A write is in flight, or the caller may not write. */
  disabled?: boolean;
  /** Set when a project rule decides this tool: disables the group and says why. */
  lockedReason?: string;
  /**
   * Set when the platform decides the tool and only Block can tighten it (a
   * `kortix` operation an agent always needs a person for): Allow and Ask are
   * disabled and the control says why.
   */
  alwaysAsksReason?: string;
  /** A group of tools that do not all decide the same: no segment is lit, and any press sets them all. */
  mixed?: boolean;
  /** The decisions offered, in this order's subset; omitted: Allow, Ask and Block. A permission rule has no Ask (AD95). */
  choices?: readonly PolicyChoice[];
}

/**
 * The one Allow / Ask / Block control (AD94): a connector's tool rules, the
 * workspace's approval rules and an agent's tool permissions all use it. An
 * agent's rules store allow, ask and deny; its editor maps them to these
 * choices (`agentRuleChoice` in `./tool-rules`). The stored values differ;
 * the control does not.
 *
 * The per-tool decision: Allow, Ask or Block, with the decision in force lit.
 *
 * There is no "Inherit" segment. A tool on its default lights what the default
 * decides, in muted ink, and says "Default" beside it; pressing another
 * decision overrides it, and Reset returns it to the default. So every row
 * reads as what happens, and only overrides look set.
 *
 * It is the segmented track of `Tabs` (`tabs.tsx`): a recessed track and one
 * raised chip. It is not a tablist: each segment is a toggle button with
 * `aria-pressed` (true only for an override).
 */
export function AllowAskBlockControl({
  value,
  onChange,
  label,
  defaultAction,
  defaultNote,
  resetLabel,
  resetHint,
  disabled = false,
  lockedReason,
  alwaysAsksReason,
  mixed = false,
  choices,
}: AllowAskBlockControlProps) {
  // The three decisions; the default is a state of the row, not a fourth segment.
  const policySegments = useLocalizedUiCatalog(POLICY_SEGMENTS).filter(
    (segment) => segment.choice !== 'default' && (!choices || choices.includes(segment.choice)),
  );
  const locked = Boolean(lockedReason);
  const onDefault = value === 'default';
  const lit: PolicyChoice | null = mixed ? null : onDefault ? (defaultAction ?? null) : value;

  const group = (
    <div
      role="group"
      aria-label={label}
      className={cn(tabsSegmentedTrackClasses, 'inline-flex h-7 shrink-0 items-stretch gap-0.5')}
    >
      {policySegments.map((segment) => {
        const shown = lit === segment.choice;
        const chosen = shown && !onDefault;
        // Allow could never take effect, and Ask is what the default already does.
        const fixed = Boolean(alwaysAsksReason) && (segment.choice === 'always_run' || segment.choice === 'require_approval');
        return (
          <button
            key={segment.choice}
            type="button"
            aria-pressed={chosen}
            disabled={disabled || locked || fixed}
            // Pressing the default's own decision pins it, so a later change to
            // the default leaves this tool as it is. Re-pressing an override is
            // a no-op, not a redundant PUT.
            onClick={() => {
              if (!chosen) onChange(segment.choice);
            }}
            className={cn(
              'rounded-md px-2 text-xs font-medium whitespace-nowrap',
              'focus-visible:ring-kortix-blue focus-visible:ring-[0.6px] focus-visible:outline-none',
              'disabled:pointer-events-none disabled:opacity-50',
              'transition-[color,background-color,box-shadow,scale] duration-normal ease-default active:scale-[0.96] motion-reduce:transition-none',
              chosen
                ? cn(tabsSegmentedChipClasses, segment.tint)
                : shown
                  ? cn(tabsSegmentedChipClasses, 'text-muted-foreground')
                  : cn('text-muted-foreground', segment.hoverTint),
            )}
          >
            {segment.label}
          </button>
        );
      })}
    </div>
  );

  // One fixed slot left of the track, so the tracks line up down the list:
  // "Default" while the default decides, Reset while an override does.
  const slot = defaultNote === undefined && resetLabel === undefined ? null : (
    <span className="flex w-28 shrink-0 justify-end">
      {onDefault && !mixed ? (
        <span className="text-muted-foreground truncate text-xs" data-testid="tool-policy-default">
          {defaultNote}
        </span>
      ) : !locked && !disabled ? (
        <button
          type="button"
          aria-label={resetHint ?? resetLabel ?? ''}
          title={resetHint ?? resetLabel ?? ''}
          onClick={() => onChange('default')}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-kortix-blue inline-flex items-center gap-1 rounded-md text-xs focus-visible:ring-[0.6px] focus-visible:outline-none"
        >
          <ArrowCounterClockwiseIcon className="size-3" aria-hidden />
          {resetLabel}
        </button>
      ) : null}
    </span>
  );

  const control = (
    <div className="inline-flex shrink-0 items-center gap-2">
      {slot}
      {group}
    </div>
  );

  // A disabled control with no explanation is a dead end. The segments carry
  // `disabled:pointer-events-none`, so the pointer reaches this wrapper and the
  // tooltip still opens on a locked row.
  if (lockedReason || alwaysAsksReason) {
    return (
      <Hint label={lockedReason ?? alwaysAsksReason} side="bottom">
        <div className="shrink-0">{control}</div>
      </Hint>
    );
  }

  return control;
}
