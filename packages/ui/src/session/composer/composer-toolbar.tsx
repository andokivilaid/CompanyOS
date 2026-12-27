'use client';

import { useTranslations } from '../../i18n';
import { useUiHostConfig } from '../../providers/ui-provider';
import type { FlatModel, ProviderListResponse } from '@kortix/sdk/react';
import { ArrowCounterClockwiseIcon } from '@phosphor-icons/react';

import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../primitives/hover-card';
import Loading from '../../primitives/loading';
import type { ModelDefaultControls } from '../models/model-selector';
import { ModelSelector } from '../models/model-selector';
import { ReasoningEffortSelector } from './reasoning-effort-selector';
import type { ComposerCall } from '../voice/composer-call';
import { SendStopControl } from './send-stop-control';

/**
 * The composer's bottom toolbar — the familiar one, scoped to the one control
 * that describes WHAT will answer.
 *
 *  - LEFT: model + thinking effort, ONE pill ("Opus 5.5 Medium") that opens
 *    ONE popover: the model list on the left, the selected model's effort
 *    levels on the right (`ModelSelector`'s `reasoning` prop). Thinking effort
 *    IS the model variant (`local.model.variant`): one knob, per session.
 *    Effort depends on the model, so it is chosen beside the model it belongs
 *    to. When no model pill renders, effort falls back to its own dropdown.
 *  - RIGHT: send/stop.
 *
 * Attach, agent, and token progress used to sit here. They now live in the
 * row BELOW the card (`composer.tsx`, directly after the card element) so the
 * card holds the message and the controls that shape the reply, while the
 * under-row holds what you bring to it (files, agent) and what it costs
 * (context ring, hard right). Do not re-add them here — they would render
 * twice.
 *
 * Effort placement history: a "Thinking mode" footer row in the model
 * popover (off-gateway) plus a project-level routing chip (on-gateway, #6872);
 * then a separate effort pill beside the model pill. Now a pane of the model
 * popover, glanceable at rest in the pill's label. The `/` palette's "Switch
 * model" and "Set reasoning effort" rows both open that popover.
 *
 * Two earlier passes are recorded here so they are not re-attempted:
 *
 *  1. A second 'advanced' mode behind a "Show all controls in toolbar" switch.
 *     Removed: it was a ONE-WAY DOOR — advanced mode did not render the menu
 *     holding the switch, so turning it on hid its own off-switch.
 *  2. Hiding agent/model/variant/effort behind a "…" overflow popover.
 *     Removed: it traded a glanceable row for a click and a guess, and the two
 *     most-changed controls stopped showing which agent and model were active
 *     without opening a menu. Simplifying the TRANSCRIPT was the goal; the
 *     composer was already fine. Task 10's popover-fold keeps agent and model
 *     glanceable at rest — only variant/effort, which are secondary to the
 *     model choice, moved behind a click.
 */
export interface ComposerToolbarProps {
  /** One-row `inline` composer: the two halves become the row's outer columns. */
  collapsed?: boolean;
  models: FlatModel[];
  /** Threaded through to ModelSelector so it can show its loading state —
   *  added on main while this toolbar was being extracted. */
  modelsLoading?: boolean;
  onRetryModels?: () => void;
  selectedModel: { providerID: string; modelID: string } | null;
  onModelChange?: (model: { providerID: string; modelID: string } | null) => void;
  modelDefaultControls?: ModelDefaultControls;
  providers?: ProviderListResponse;
  modelRequired: boolean;
  /**
   * Lets the composer open the model popover from outside the toolbar — the
   * `/` palette's "Switch model" and "Set reasoning effort" rows. Both land on
   * this one control: reasoning effort is the right-hand pane of the model
   * popover (see `model-selector.tsx`).
   *
   * Optional, so a toolbar rendered without them behaves exactly as before,
   * with `ModelSelector` owning its own open state.
   */
  modelMenuOpen?: boolean;
  onModelMenuOpenChange?: (open: boolean) => void;
  /** The `/` palette's "Set reasoning effort" row. Opens the same merged
   *  popover; it drives the standalone effort dropdown only when no model
   *  pill renders. */
  reasoningMenuOpen?: boolean;
  onReasoningMenuOpenChange?: (open: boolean) => void;

  variants: string[];
  selectedVariant: string | null;
  onVariantChange?: (variant: string | null) => void;

  projectId: string | undefined;

  /** Rendered in the right cluster, ahead of send/stop. The composer passes
   *  this only for the `'inline'` underbar placement — with the `'row'`
   *  placement the slot lives on `ComposerUnderbar` instead, and handing it to
   *  both would render it twice. */
  toolbarSlot?: React.ReactNode;
  /**
   * The session sits on a rewound path. A compact Restore control renders
   * beside send/stop because send is the action that commits the path — the
   * warning lives at the moment it matters, not in a banner above the card.
   */
  rewind?: { pending?: boolean; disabled?: boolean; onRestore: () => void };
  /** Rendered FIRST in the left cluster, before the model selector. */
  leading?: React.ReactNode;
  /** The `chat_input` control holds model and effort: this toolbar draws neither. */
  pickersInChatInput?: boolean;
  /** The agent runs a program (`run`), not a model: this toolbar draws neither model nor effort. */
  noModel?: boolean;

  isSending: boolean;
  /** See `SendStopControl`. */
  onCancelSend?: () => void;
  isBusy: boolean;
  onStop?: () => void;
  stopDisabled: boolean;
  /** See `SendStopControl`. */
  canStop?: boolean;
  escCount: number;
  lockForQuestion: boolean;
  questionButtonLabel?: string | null;
  /** See `SendStopControl`. */
  submitLabel?: string | null;
  questionCanAct: boolean;
  hasText: boolean;
  canSubmit: boolean;
  submitDisabled: boolean;
  disabled: boolean;
  modelUnavailable: boolean;
  /** No agent is available to this user — the send is refused. See composer.tsx. */
  agentUnavailable?: boolean;
  /** A selected upload failed. See `SendStopControl`. */
  attachmentFailed?: boolean;
  /** Why the selected model cannot take the attachments, or null. See `SendStopControl`. */
  attachmentUnsupported?: string | null;
  /** The host's voice call, offered in Send's place on an empty composer. See `SendStopControl`. */
  call?: ComposerCall;
  /** The microphone (`DictationControl`), drawn right before Send. */
  dictation?: React.ReactNode;
  /**
   * A dictation take in progress (`DictationBar`). It replaces the whole row:
   * attach, pickers, the host slot and Send all step aside, and the take
   * spans the full width. Stop stays while a turn runs.
   */
  recordingBar?: React.ReactNode;
  onSubmit: () => void;
}

export function ComposerToolbar({
  collapsed = false,
  models,
  modelsLoading,
  onRetryModels,
  selectedModel,
  onModelChange,
  modelDefaultControls,
  providers,
  modelRequired,
  modelMenuOpen,
  onModelMenuOpenChange,
  reasoningMenuOpen,
  onReasoningMenuOpenChange,
  variants,
  selectedVariant,
  onVariantChange,
  projectId,
  toolbarSlot,
  rewind,
  leading,
  pickersInChatInput = false,
  noModel = false,
  isSending,
  onCancelSend,
  isBusy,
  onStop,
  stopDisabled,
  canStop,
  escCount,
  lockForQuestion,
  questionButtonLabel,
  submitLabel,
  questionCanAct,
  hasText,
  canSubmit,
  submitDisabled,
  disabled,
  modelUnavailable,
  agentUnavailable = false,
  attachmentFailed = false,
  attachmentUnsupported = null,
  call,
  dictation,
  recordingBar,
  onSubmit,
}: ComposerToolbarProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const { modelPickerEnabled } = useUiHostConfig();
  const showModel =
    !noModel && !pickersInChatInput && modelPickerEnabled && (models.length > 0 || modelRequired) && !!onModelChange;
  // Either `/` palette row opens the one merged popover.
  const pickerOpen =
    modelMenuOpen === undefined && reasoningMenuOpen === undefined
      ? undefined
      : !!(modelMenuOpen || reasoningMenuOpen);
  const onPickerOpenChange = (next: boolean) => {
    onModelMenuOpenChange?.(next);
    if (!next) onReasoningMenuOpenChange?.(false);
  };

  const sendStop = (
    <SendStopControl
      isSending={isSending}
      onCancelSend={onCancelSend}
      isBusy={isBusy}
      onStop={onStop}
      stopDisabled={stopDisabled}
      canStop={canStop}
      escCount={escCount}
      lockForQuestion={lockForQuestion}
      questionButtonLabel={questionButtonLabel}
      submitLabel={submitLabel}
      questionCanAct={questionCanAct}
      hasText={hasText}
      canSubmit={canSubmit}
      submitDisabled={submitDisabled}
      disabled={disabled}
      modelUnavailable={modelUnavailable}
      agentUnavailable={agentUnavailable}
      attachmentFailed={attachmentFailed}
      attachmentUnsupported={attachmentUnsupported}
      call={call}
      onSubmit={onSubmit}
    />
  );

  if (recordingBar) {
    return (
      <div className="kortix-composer-toolbar flex items-center gap-1.5 overflow-visible">
        {recordingBar}
        {/* Stop or nothing: Send, Submit and the question action step aside. */}
        <SendStopControl
          isSending={isSending}
          isBusy={isBusy}
          onStop={onStop}
          stopDisabled={stopDisabled}
          canStop={canStop}
          stopOnly
          escCount={escCount}
          lockForQuestion={lockForQuestion}
          questionCanAct={false}
          hasText={false}
          canSubmit={false}
          submitDisabled
          disabled={disabled}
          modelUnavailable={false}
          onSubmit={onSubmit}
        />
      </div>
    );
  }

  return (
    // Collapsed (`inline` composer, one row): the toolbar dissolves (`contents`) and its two halves
    // become the row's first and last columns, either side of the editor.
    <div className={cn('kortix-composer-toolbar overflow-visible [&_button]:rounded-full', collapsed ? 'contents' : 'flex items-center justify-between gap-1')}>
      <div className={cn('flex min-w-0 items-center gap-1 overflow-visible', collapsed && 'col-start-1 row-start-1')}>
        {leading}

        {showModel && (
          <ModelSelector
            models={models}
            modelsLoading={modelsLoading}
            onRetryModels={onRetryModels}
            selectedModel={selectedModel}
            onSelect={onModelChange!}
            providers={providers}
            defaultControls={modelDefaultControls}
            triggerLabelClassName="max-w-[7rem]"
            projectId={projectId}
            offerProviderAccounts
            open={pickerOpen}
            onOpenChange={onPickerOpenChange}
            reasoning={{ variants, selectedVariant, onVariantChange }}
          />
        )}

        {!showModel && !noModel && modelPickerEnabled && !pickersInChatInput && <ReasoningEffortSelector
          variants={variants}
          selectedVariant={selectedVariant}
          onVariantChange={onVariantChange}
          open={reasoningMenuOpen}
          onOpenChange={onReasoningMenuOpenChange}
        />}
      </div>

      <div className={cn('flex shrink-0 items-center gap-1.5', collapsed && 'col-start-3 row-start-1')}>
        {rewind && (
          <HoverCard openDelay={0} closeDelay={0}>
            <HoverCardTrigger asChild>
              {/* The span, not the button, carries the hover: the Button base
                  sets `disabled:pointer-events-none`, so a disabled trigger
                  would never open the card that explains WHY it is disabled. */}
              <span className="inline-flex">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={rewind.pending || rewind.disabled}
                  onClick={rewind.onRestore}
                  className="text-muted-foreground hover:text-foreground gap-1.5"
                >
                  {rewind.pending ? (
                    <Loading className="size-3.5 shrink-0" />
                  ) : (
                    <ArrowCounterClockwiseIcon className="size-3.5 shrink-0" />
                  )}
                  {tI18nComplete.raw('texta76e13b98392')}
                </Button>
              </span>
            </HoverCardTrigger>
            <HoverCardContent className="px-3 py-2 text-sm text-balance">
              {rewind.disabled && !rewind.pending
                ? tI18nComplete.raw('text98433e61649a')
                : tI18nComplete.raw('text4c25090df9ea')}
            </HoverCardContent>
          </HoverCard>
        )}

        {toolbarSlot}

        {dictation}

        {sendStop}
      </div>
    </div>
  );
}
