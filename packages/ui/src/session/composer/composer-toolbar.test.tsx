import { describe, expect, test } from 'bun:test';
import { IntlTestProvider } from '../../test-utils/intl';
import { renderToStaticMarkup } from 'react-dom/server';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { TooltipProvider } from '../../primitives/tooltip';
import { ComposerToolbar } from './composer-toolbar';

/**
 * `toolbarSlot` must actually RENDER.
 *
 * The prop existed, was destructured, and was never placed in the JSX — so the
 * session-overrides gear the project-home hero composer hands in through this
 * slot silently vanished on the index page (the hero's `'inline'` underbar
 * placement skips `ComposerUnderbar`, the slot's only other render site).
 * Nothing type-checked wrong and nothing failed; the control was just gone.
 *
 * Same shell as `composer-underbar.test.tsx`: `renderToStaticMarkup`, real
 * providers, assertions on the rendered markup — never on source text.
 */

const noop = () => {};

function render(
  toolbarSlot?: React.ReactNode,
  rewind?: { pending?: boolean; disabled?: boolean; onRestore: () => void },
  send?: { agentUnavailable?: boolean; canSubmit?: boolean; submitDisabled?: boolean },
): string {
  return renderToStaticMarkup(
    <IntlTestProvider locale="en" onError={noop}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TooltipProvider>
          <ComposerToolbar
            models={[]}
            selectedModel={null}
            modelRequired={false}
            variants={[]}
            selectedVariant={null}
            projectId={undefined}
            toolbarSlot={toolbarSlot}
            rewind={rewind}
            isSending={false}
            isBusy={false}
            stopDisabled={false}
            escCount={0}
            lockForQuestion={false}
            questionCanAct={false}
            hasText={false}
            canSubmit={send?.canSubmit ?? false}
            submitDisabled={send?.submitDisabled ?? false}
            disabled={false}
            modelUnavailable={false}
            agentUnavailable={send?.agentUnavailable}
            onSubmit={noop}
          />
        </TooltipProvider>
      </QueryClientProvider>
    </IntlTestProvider>,
  );
}

describe('ComposerToolbar toolbarSlot', () => {
  test('renders the slot content', () => {
    const html = render(<span data-testid="slot-sentinel">slot-sentinel-content</span>);
    expect(html).toContain('slot-sentinel-content');
  });

  test('renders nothing extra without a slot', () => {
    const html = render(undefined);
    expect(html).not.toContain('slot-sentinel-content');
  });
});

describe('ComposerToolbar rewound-path control', () => {
  // The "Session rewound" notice moved off the input strip and onto this bar,
  // beside send/stop — send is the action that commits the rewound path. These
  // pin that the control actually renders, since the strip banner it replaced
  // is gone.

  test('renders a Restore control when the session is rewound', () => {
    const html = render(undefined, { onRestore: noop });
    expect(html).toContain('Restore');
  });

  test('shows the pending spinner while the restore is in flight', () => {
    const html = render(undefined, { pending: true, onRestore: noop });
    expect(html).toContain('Restore');
    // Loading renders a <svg> spinner in place of the rewind icon; the button
    // is disabled so a second click cannot race the restore.
    expect(html).toContain('disabled');
  });

  test('renders no Restore control on a normal path', () => {
    const html = render(undefined, undefined);
    expect(html).not.toContain('Restore');
  });

  test('a busy session disables Restore', () => {
    // OpenCode's `unrevert` asserts the session is idle (`assertNotBusy` →
    // BusyError), so a click mid-run is a guaranteed silent failure — the
    // control must refuse up front. (The hover card explains why; its content
    // mounts only on open, so the copy is not assertable in static markup.)
    const html = render(undefined, { disabled: true, onRestore: noop });
    const button = /<button[^>]*>(?:(?!<\/button>)[\s\S])*Restore/.exec(html)?.[0];
    expect(button).toBeDefined();
    expect(button).toMatch(/\sdisabled=""/);
  });

  test('the disabled trigger is span-wrapped so its hover card can still open', () => {
    // Button base sets `disabled:pointer-events-none`, so the hover must sit
    // on a wrapping span or the explanation is unreachable exactly when it is
    // needed.
    const html = render(undefined, { disabled: true, onRestore: noop });
    const trigger =
      /<span[^>]*data-slot="hover-card-trigger"[^>]*>[\s\S]*?Restore<\/button><\/span>/.exec(
        html,
      )?.[0];
    expect(trigger).toBeDefined();
    expect(trigger).toContain('inline-flex');
  });

  test('an idle rewound session keeps Restore enabled', () => {
    const html = render(undefined, { disabled: false, onRestore: noop });
    const button = /<button[^>]*>(?:(?!<\/button>)[\s\S])*Restore/.exec(html)?.[0];
    expect(button).toBeDefined();
    expect(button).not.toMatch(/\sdisabled=""/);
  });
});

/**
 * The other half of the deny-by-default empty roster (see
 * `composer-agent-access.ts`): with no agent to run it, the send button must
 * refuse the prompt rather than POST one the server answers with a 403.
 */
describe('ComposerToolbar — send is refused with no accessible agent', () => {
  test('a typed draft normally leaves the send button enabled', () => {
    // Guard: without this the assertion below would pass on a button that was
    // disabled for having no text.
    const html = render(undefined, undefined, { canSubmit: true });
    const button = /<button[^>]*aria-label="Send message"[^>]*>/.exec(html)?.[0];

    expect(button).toBeDefined();
    // The attribute, not the substring: the class list carries
    // `disabled:pointer-events-none` on every Button.
    expect(button).not.toMatch(/\sdisabled=""/);
  });

  test('the send button is disabled and names the reason', () => {
    const html = render(undefined, undefined, {
      canSubmit: true,
      submitDisabled: true,
      agentUnavailable: true,
    });
    // The control's NAME stays "Send message" in every state — a screen reader
    // that hears "No agents available to you" and nothing else has lost what
    // the button DOES. The reason rides `title` (and the tooltip) instead.
    const button = /<button[^>]*aria-label="Send message"[^>]*>/.exec(html)?.[0];

    expect(button).toBeDefined();
    expect(button).toMatch(/\sdisabled=""/);
    // The exact line the agent picker's tooltip carries — one reason, one
    // wording, on both controls.
    expect(button).toContain('No agents available to you');
    expect(html).toContain('No agents available to you — ask a manager for access');
  });
});

describe('ComposerToolbar model + thinking effort', () => {
  // Effort is a pane of the model popover: one pill names both values at rest,
  // and the separate effort dropdown renders only when there is no model pill.
  const model = {
    providerID: 'anthropic',
    providerName: 'Anthropic',
    modelID: 'claude-opus-test',
    modelName: 'Opus Test',
    variants: { low: {}, medium: {}, high: {} },
  };

  function renderPickers(withModelPill: boolean): string {
    return renderToStaticMarkup(
      <IntlTestProvider locale="en" onError={noop}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <TooltipProvider>
            <ComposerToolbar
              models={withModelPill ? [model] : []}
              selectedModel={{ providerID: model.providerID, modelID: model.modelID }}
              onModelChange={withModelPill ? noop : undefined}
              modelRequired={false}
              variants={['low', 'medium', 'high']}
              selectedVariant="medium"
              onVariantChange={noop}
              projectId={undefined}
              isSending={false}
              isBusy={false}
              stopDisabled={false}
              escCount={0}
              lockForQuestion={false}
              questionCanAct={false}
              hasText={false}
              canSubmit={false}
              submitDisabled={false}
              disabled={false}
              modelUnavailable={false}
              onSubmit={noop}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  }

  test('one pill names the model and its effort; no separate effort control', () => {
    const html = renderPickers(true);
    const pill = /<button[^>]*>(?:(?!<\/button>)[\s\S])*Opus Test(?:(?!<\/button>)[\s\S])*<\/button>/.exec(html)?.[0];
    expect(pill).toBeDefined();
    expect(pill).toContain('Medium');
    expect(html).not.toContain('aria-label="Thinking effort"');
  });

  test('without a model pill, effort keeps its own dropdown', () => {
    const html = renderPickers(false);
    expect(html).toContain('aria-label="Thinking effort"');
    expect(html).toContain('Medium');
  });
});

/**
 * A dictation take replaces the whole row. While a turn runs, Stop stays
 * reachable, but a typed draft must not bring Send back beside it.
 */
describe('recording bar', () => {
  function renderRecording(isBusy: boolean, submitLabel?: string, canStop = true, lockForQuestion = false): string {
    return renderToStaticMarkup(
      <IntlTestProvider locale="en" onError={noop}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TooltipProvider>
            <ComposerToolbar
              models={[]}
              selectedModel={null}
              modelRequired={false}
              variants={[]}
              selectedVariant={null}
              projectId={undefined}
              toolbarSlot={<button type="button" aria-label="host-gear" />}
              recordingBar={<div data-testid="recording-bar" />}
              submitLabel={submitLabel}
              isSending={false}
              isBusy={isBusy}
              canStop={canStop}
              onStop={noop}
              stopDisabled={false}
              escCount={0}
              lockForQuestion={lockForQuestion}
              questionButtonLabel="Answer"
              questionCanAct={false}
              hasText
              canSubmit
              submitDisabled={false}
              disabled={false}
              modelUnavailable={false}
              onSubmit={noop}
            />
          </TooltipProvider>
        </QueryClientProvider>
      </IntlTestProvider>,
    );
  }

  test('hides the host slot and Send while recording', () => {
    const html = renderRecording(false);
    expect(html).toContain('data-testid="recording-bar"');
    expect(html).not.toContain('host-gear');
    expect(html).not.toContain('aria-label="Send message"');
  });

  test('keeps Stop, and only Stop, while a turn runs with a draft', () => {
    const html = renderRecording(true);
    expect(html).toContain('aria-label="Stop');
    expect(html).not.toContain('aria-label="Send message"');
  });

  test('keeps Stop while editing a queued message', () => {
    const html = renderRecording(true, 'Save edit');
    expect(html).toContain('aria-label="Stop');
    expect(html).not.toContain('Save edit');
  });

  test('shows no extra control when this viewer may not stop, or a question locks the composer', () => {
    for (const html of [renderRecording(true, undefined, false), renderRecording(true, undefined, true, true)]) {
      expect(html).toContain('data-testid="recording-bar"');
      expect(html).not.toContain('<button');
    }
  });
});
