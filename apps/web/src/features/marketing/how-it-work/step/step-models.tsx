'use client';

import { Claude } from '@kortix/ui/internal/icons/claude';
import { Gemini } from '@/features/icon/icons/gemini';
import { OpenAI } from '@kortix/ui/internal/icons/open-ai';
import { GlobeIcon } from '@phosphor-icons/react';
import { useLocalizedUiCatalog } from '@kortix/ui/i18n';
import { useReducedMotion } from '@kortix/ui/internal/hooks/use-reduced-motion';
import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '@kortix/ui';
import { usePanelActivity } from '../use-step-showcase';
import { SandGlobe } from './sand-globe';

/**
 * Layer 03 — the model is a SLOT, and the slot is yours.
 *
 * THE FORM, AND WHY IT IS THIS ONE
 *
 * Every panel in this section had to find a shape native to its own claim, and
 * no two may share one — the section reads as a single argument, and an
 * argument made six times in the same diagram is a template. Taken already:
 * `source-of-truth` is a schematic, `connectors` is a wall of tiles, `computer`
 * is a chat transcript, `control-plane` is a review queue. So this is none of
 * those. It is a CONTROL.
 *
 * That is not a stylistic dodge, it is the honest reading of the layer. The
 * claim here is not "we integrate with these vendors" — every tool says that,
 * and a list is how every tool says it. The claim is that the model is one
 * field with a value in it, that the value is swappable per agent, per session,
 * per message, and that swapping it costs you nothing because the key was never
 * ours to begin with. A field with a value in it is a control. So the panel is
 * the control, at rest, changing its own value while you watch.
 *
 * The motion carries the whole argument and there is very little of it: the
 * indicator slides, the value swaps. Two moving things. A reader who looks away
 * and back has lost nothing, which is the test an ambient loop has to pass.
 *
 * ACCURACY GATE — checked against shipped code, not the manifesto:
 *   - The custom-provider form takes any base URL and drives it through
 *     `@ai-sdk/openai-compatible`, which is why vLLM / LiteLLM / Ollama are ONE
 *     entry and not three logos we do not integrate with.
 *   - The ChatGPT row is the Codex device-grant OAuth
 *     (`apps/api/src/projects/codex-device-auth.ts`) and is real. Cursor is NOT
 *     — there is no Cursor auth path anywhere in the codebase, however often a
 *     README says otherwise. Never add it.
 *   - Model FAMILIES only, never version numbers. This panel has no build step
 *     that would catch a stale one, and a marketing page naming `opus-4.7` is
 *     wrong within the month.
 *   - The value only ever settles on a CONNECTED provider. Showing a session
 *     resolved to an endpoint nobody has wired up animates a claim the demo has
 *     not earned.
 */

type Glyph = (props: { className?: string }) => ReactNode;

/**
 * A provider mark from `public/provider-icons`, drawn as a mask in the
 * current text colour so every logo reads at one weight, like the works-with
 * strip's marks.
 */
function iconGlyph(slug: string): Glyph {
  function ProviderMark({ className }: { className?: string }) {
    return (
      <span
        aria-hidden
        className={cn('inline-block bg-current', className)}
        style={{
          maskImage: `url(/provider-icons/${slug}.svg)`,
          maskSize: 'contain',
          maskRepeat: 'no-repeat',
          maskPosition: 'center',
        }}
      />
    );
  }
  return ProviderMark;
}

/*
 * Every provider below is a BYOK target the LLM gateway routes today: a
 * models.dev catalog provider whose package maps to a transport
 * (`providerKindForNpm`, packages/llm-gateway/src/catalog/compatibility.ts),
 * with its base URL in `apps/api/src/llm-gateway/models/provider-registry.ts`
 * or the catalog. Kimi, DeepSeek and GLM are also Kortix managed models.
 * Families only, never version numbers (see the gate above). Names are
 * short ("Bedrock", "Vercel") so they fit the Provider cell untruncated.
 */
const PROVIDERS: {
  id: string;
  glyph: Glyph;
  name: string;
  models: string;
  /** Values the slot may settle on. An unwired provider gets no traffic. */
  connected: boolean;
}[] = [
  { id: 'anthropic', glyph: Claude as Glyph, name: 'Anthropic', models: 'Opus · Sonnet · Haiku', connected: true },
  { id: 'openai', glyph: OpenAI as Glyph, name: 'OpenAI', models: 'GPT · Codex', connected: true },
  { id: 'google', glyph: Gemini as Glyph, name: 'Google', models: 'Gemini Pro · Flash', connected: true },
  { id: 'deepseek', glyph: iconGlyph('deepseek'), name: 'DeepSeek', models: 'Chat · Reasoner', connected: true },
  { id: 'mistral', glyph: iconGlyph('mistral'), name: 'Mistral', models: 'Large · Codestral', connected: true },
  { id: 'xai', glyph: iconGlyph('xai'), name: 'xAI', models: 'Grok', connected: true },
  { id: 'moonshotai', glyph: iconGlyph('moonshotai'), name: 'Moonshot', models: 'Kimi', connected: true },
  { id: 'vercel', glyph: iconGlyph('vercel'), name: 'Vercel', models: 'AI Gateway', connected: true },
  { id: 'openrouter', glyph: iconGlyph('openrouter'), name: 'OpenRouter', models: 'Every model', connected: true },
  { id: 'amazon-bedrock', glyph: iconGlyph('amazon-bedrock'), name: 'Bedrock', models: 'Claude · Llama', connected: true },
  { id: 'groq', glyph: iconGlyph('groq'), name: 'Groq', models: 'Llama · Qwen', connected: true },
  { id: 'cerebras', glyph: iconGlyph('cerebras'), name: 'Cerebras', models: 'Llama · Qwen', connected: true },
  { id: 'togetherai', glyph: iconGlyph('togetherai'), name: 'Together', models: 'Open models', connected: true },
  { id: 'perplexity', glyph: iconGlyph('perplexity'), name: 'Perplexity', models: 'Sonar', connected: true },
  { id: 'deepinfra', glyph: iconGlyph('deepinfra'), name: 'DeepInfra', models: 'Open models', connected: true },
  {
    id: 'custom',
    glyph: GlobeIcon as Glyph,
    name: 'Your endpoint',
    models: 'anything OpenAI-compatible',
    connected: false,
  },
];

/** How long the slot rests on each provider. Slow on purpose: this is a value
 *  settling, not a spinner. Anything under ~1.5s reads as loading. */
const DWELL_MS = 2200;

/**
 * The swap, at the values the design system specifies for a contextual icon
 * change: scale 0.25 → 1, opacity 0 → 1, blur 4px → 0. Blur is what bridges
 * two overlapping states into one perceived transformation rather than two
 * objects trading places.
 *
 * `from` is where a new value starts, `to` where the old one goes. Text at
 * 20px does not survive being scaled from a quarter, so it rises instead.
 */
const SWAP_MARK = {
  from: 'starting:scale-25',
  to: 'scale-25',
};
const SWAP_TEXT = {
  from: 'starting:translate-y-2.5',
  to: '-translate-y-2.5',
};

/** The current provider's value over the previous one, which is on its way out. */
function Swap<T extends { id: string }>({
  pair,
  motion,
  className,
  children,
}: {
  pair: readonly [previous: T, current: T];
  motion: typeof SWAP_MARK;
  className?: string;
  children: (item: T) => ReactNode;
}) {
  return pair.map((item, i) => {
    const leaving = i === 0;
    return (
      <span
        key={item.id}
        aria-hidden={leaving || undefined}
        className={cn(
          'text-foreground absolute inset-0 transition-[opacity,scale,translate,filter] duration-slow ease-out motion-reduce:transition-none',
          className,
          leaving ? ['opacity-0 blur-xs', motion.to] : ['starting:opacity-0 starting:blur-xs', motion.from],
        )}
      >
        {children(item)}
      </span>
    );
  });
}

/** One cell of the spec strip: a mono label over its value. */
function SpecCell({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        'border-border flex min-w-0 flex-col justify-center gap-0.5 border-r px-4 py-3',
        className,
      )}
    >
      <span className="text-muted-foreground font-mono text-xs tracking-wide uppercase">
        {label}
      </span>
      <span className="relative block h-6 min-w-0 overflow-hidden">{children}</span>
    </span>
  );
}

export function StepModels(): ReactNode {
  const providers = useLocalizedUiCatalog(PROVIDERS);
  const routable = providers.filter((provider) => provider.connected);
  const reduced = useReducedMotion();
  const { ref, visible, drawn } = usePanelActivity();
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (!visible || reduced) return;
    const id = setInterval(() => setIndex((i) => (i + 1) % routable.length), DWELL_MS);
    return () => clearInterval(id);
  }, [visible, reduced, routable.length]);

  const active = routable[index] ?? routable[0];
  const previous = routable[(index - 1 + routable.length) % routable.length];
  const pair = [previous, active] as const;

  /** The panel's own entrance: the globe, then the card 70ms later. Opacity
   *  only under reduced motion. */
  const band = cn(
    'transition-[opacity,translate] duration-slow ease-[cubic-bezier(0.23,1,0.32,1)]',
    !drawn && 'opacity-0 motion-safe:translate-y-2',
  );

  return (
    <div ref={ref} className="relative h-full min-h-0 w-full">
      {/* The sand globe (fourier-series studio), unframed: it runs past the
          frame's padding at the sides and top, and stops where the slot card
          starts, so the globe sits above the card and never under it. The
          bottom edge is the card's top (the card sits on the bottom edge, ~65px tall);
          the top edge moves up by the same amount, so the layer keeps its
          original height and the globe its original size.
          Each model gets its own spherical harmonic: when the slot moves to
          the next provider, the grains flow into a new pattern. */}
      <div
        className={cn(
          'pointer-events-none absolute -inset-x-4 -top-34 bottom-18 sm:-inset-x-8 sm:-top-38 lg:-inset-x-12 lg:-top-50',
          band,
        )}
      >
        <SandGlobe mode={index} reduced={reduced} radius={0.46} />
      </div>

      {/* THE SLOT, as a spec strip: the mark in its own cell, then Provider,
          Models and Mode, each a mono label over its value, split by
          hairlines. Provider and Models move with the slot; Mode is `auto`
          and never moves. */}
      <div
        className={cn(
          'border-border bg-background absolute inset-x-4 bottom-0 flex items-stretch rounded-xl border motion-safe:delay-70 sm:inset-x-8',
          band,
        )}
      >
        {/* Fixed-size boxes with their contents stacked inside, so the
            outgoing and incoming values overlap and blur into each other
            instead of reflowing the row. */}
        <span className="border-border relative flex w-14 shrink-0 items-center justify-center border-r">
          <Swap pair={pair} motion={SWAP_MARK} className="flex items-center justify-center">
            {({ glyph: Glyph }) => <Glyph className="size-5" />}
          </Swap>
        </span>

        <SpecCell label="Provider" className="flex-1">
          <Swap pair={pair} motion={SWAP_TEXT} className="truncate text-base font-medium">
            {(provider) => provider.name}
          </Swap>
        </SpecCell>

        <SpecCell label="Models" className="hidden flex-[1.5] sm:flex">
          <Swap pair={pair} motion={SWAP_TEXT} className="truncate text-base">
            {(provider) => provider.models}
          </Swap>
        </SpecCell>

        {/* `auto` is the real default and it never changes: the value beside
            it moved and the session was never reconfigured once. */}
        <SpecCell label="Mode" className="w-24 shrink-0 border-r-0 sm:w-28">
          <span className="text-foreground block font-mono text-sm">auto</span>
        </SpecCell>
      </div>
    </div>
  );
}
