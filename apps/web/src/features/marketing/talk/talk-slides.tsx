'use client';
/* eslint-disable @next/next/no-img-element -- fixed local slide images on a fixed canvas; next/image adds nothing here */

/**
 * "The AI-native company": Marko's 20-minute talk, for any event (/talk).
 * Who is talking, the factory's number and how it works, a recipe the room
 * can use, then Kortix CompanyOS in the order of its launch video, and
 * one slide for all three customers.
 *
 * Built for a room, from first principles:
 * - One canvas 1920 wide, 1080 to 1200 high (the deck matches the window's shape).
 *   Nothing is scaled in from elsewhere; every part is drawn at slide size.
 * - Five layouts, nothing else: Statement, Title + graph, Number, Rows, Product.
 *   A chapter opens on a dark slide with the homepage's blue dither.
 * - One type scale: display 128, title 72, lead 48, body 36/30, label 24.
 * - Kortix only: semantic tokens (a dark slide is the `dark` class, so every
 *   token flips), Roobert, the homepage's two hairline rails, fills without
 *   borders, blue as the one signal (icons, the loop line, a chart's bar), the
 *   live `WorkspaceFramework` demo, app logos as the homepage's monochrome glyphs.
 *
 * Story: who is talking → loopmaxxing → Kortix CompanyOS (in the order of its
 * launch video) → how to automate a company → Kortix on Kortix → three anonymous
 * case studies → close. No customer is named.
 */

import { cn } from '@kortix/ui';
import {
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  ArrowUpIcon,
  BookOpenIcon,
  ChartLineUpIcon,
  ChatsCircleIcon,
  CheckCircleIcon,
  CodeIcon,
  GithubLogoIcon,
  GitMergeIcon,
  HandshakeIcon,
  LightbulbIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  MapTrifoldIcon,
  PlugsConnectedIcon,
  RocketLaunchIcon,
  ShieldCheckIcon,
  StarIcon,
  TicketIcon,
  TreeStructureIcon,
  UserIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react';
import type { ComponentType, ReactNode } from 'react';

import { KortixLogo } from '@/components/sidebar/kortix-logo';
import { useGitHubStars } from '@/hooks/use-github-stars';
import { DitherField } from '@/features/marketing/kit/dither-field';
import { WorkspaceFramework } from '@/features/marketing/landing-hero/workspace-framework';

import { QR } from './qr';
import { AgentIcon } from '@kortix/ui/icons';

const A = '/talk';
export const CANVAS = { w: 1920, minH: 1080, maxH: 1200 } as const;

type Icon = ComponentType<{ className?: string; weight?: 'regular' | 'bold' | 'fill' }>;

/* ═══════════════════════════════ frame ═══════════════════════════════ */

const CH = {
  intro: 'Intro',
  loop: '01 · Loopmaxxing',
  os: '02 · Kortix CompanyOS',
  how: '03 · How to automate a company',
  kk: '03 · Kortix on Kortix',
  cs: '04 · Customers',
  end: 'Thank you',
};

/** Every slide: the page ground, the homepage's two rails, the bar, the content. */
function Frame({ chapter, dark, art, children, className }: { chapter: ReactNode; dark?: boolean; art?: boolean; children: ReactNode; className?: string }) {
  return (
    <div className={cn('bg-background text-foreground relative flex size-full flex-col overflow-hidden', dark && 'dark')}>
      {art ? (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-3/5 opacity-70 [mask-image:linear-gradient(to_bottom,transparent,#000_85%)]">
          <DitherField className="text-kortix-base" />
        </div>
      ) : null}
      <div aria-hidden className="bg-border absolute inset-y-0 left-20 w-px" />
      <div aria-hidden className="bg-border absolute inset-y-0 right-20 w-px" />
      <header className="border-border relative mx-32 flex h-32 shrink-0 items-center justify-between border-b">
        <KortixLogo variant="logomark" size={34} />
        <span className="text-muted-foreground font-mono text-xl tracking-widest uppercase">{chapter}</span>
      </header>
      <main className={cn('relative flex min-h-0 flex-1 flex-col justify-center px-32 pb-20', className)}>{children}</main>
    </div>
  );
}

/* ═══════════════════════════════ type ═══════════════════════════════ */

/** The homepage two-tone line: the claim in ink, the turn in muted ink. One weight. */
function Title({ ink, muted, size = 'title', className }: { ink: ReactNode; muted?: ReactNode; size?: 'display' | 'title'; className?: string }) {
  return (
    <h2 className={cn('font-medium tracking-tight text-balance', size === 'display' ? 'text-9xl leading-none' : 'text-7xl leading-none', className)}>
      <span className="text-foreground block">{ink}</span>
      {muted ? <span className="text-muted-foreground mt-2 block">{muted}</span> : null}
    </h2>
  );
}

function Lead({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('text-muted-foreground text-5xl leading-tight text-pretty', className)}>{children}</p>;
}

/* ═══════════════════════════════ layout 1 · statement ═══════════════════════════════ */

function Statement({ chapter, ink, muted, sub, dark, art }: { chapter: ReactNode; ink: ReactNode; muted?: ReactNode; sub?: ReactNode; dark?: boolean; art?: boolean }) {
  return (
    <Frame chapter={chapter} dark={dark} art={art}>
      <Title ink={ink} muted={muted} size="display" className="max-w-[1500px]" />
      {sub ? <Lead className="mt-14 max-w-[1300px]">{sub}</Lead> : null}
    </Frame>
  );
}

/* ═══════════════════════════════ layout 2 · graph ═══════════════════════════════ */

const GLYPH = new Set(['slack', 'github', 'gmail', 'hubspot', 'stripe', 'snowflake', 'claude', 'openai', 'linear', 'linkedin', 'x', 'youtube', 'supabase', 'notion', 'googledrive', 'salesforce']);
const APP: Record<string, string> = {
  arcgis: 'ArcGIS', attio: 'Attio', bloomberg: 'Bloomberg', claude: 'Claude', github: 'GitHub', gmail: 'Gmail', googledrive: 'Google Drive',
  heyreach: 'HeyReach', hubspot: 'HubSpot', linear: 'Linear', linkedin: 'LinkedIn', notion: 'Notion', openai: 'OpenAI', plain: 'Plain', sageintacct: 'Sage Intacct',
  salesforce: 'Salesforce', slack: 'Slack', snowflake: 'Snowflake', stripe: 'Stripe', supabase: 'Supabase', teams: 'Microsoft Teams', x: 'X', youtube: 'YouTube',
};

function Glyph({ app, className }: { app: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('bg-foreground shrink-0', className)}
      style={{ maskImage: `url(/media/landing/logos/${app}.svg)`, maskSize: 'contain', maskRepeat: 'no-repeat', maskPosition: 'center' }}
    />
  );
}

/** Apps with a full-colour logo in public/talk/logos. */
const LOGO = new Set(['arcgis', 'attio', 'claude', 'github', 'gmail', 'googledrive', 'googlesheets', 'heyreach', 'hubspot', 'intercom', 'linear', 'linkedin', 'notion', 'openai', 'plain', 'postgresql', 'posthog', 'sageintacct', 'salesforce', 'sentry', 'slack', 'snowflake', 'stripe', 'supabase', 'teams', 'x', 'youtube', 'zendesk']);

function AppMark({ app, className }: { app: string; className?: string }) {
  if (LOGO.has(app)) return <img src={`${A}/logos/${app}.png`} alt="" className={cn('shrink-0 rounded-md object-contain', className)} />;
  return GLYPH.has(app) ? <Glyph app={app} className={className} /> : null;
}

/** An app as the original deck showed it: a hairline pill with the app's own logo. */
function Chip({ app }: { app: string }) {
  return (
    <span className="border-border text-foreground inline-flex items-center gap-3 rounded-full border px-4 py-1.5 text-2xl">
      <AppMark app={app} className="size-7" />
      {APP[app]}
    </span>
  );
}

function Apps({ apps }: { apps: readonly string[] }) {
  return (
    <div className="mt-auto flex flex-wrap items-center gap-3 pt-4">
      {apps.map((a) => (
        <Chip key={a} app={a} />
      ))}
    </div>
  );
}

/** One event source: a label, with the app's glyph when it has one. */
type Source = { label: string; app?: string };
type Node = { icon: Icon; title: string; label?: string; person?: boolean; body?: string; apps?: readonly string[]; sources?: readonly Source[]; logos?: readonly string[] };

/** The event sources of a first step: one hairline row each, so the room sees how many things start the work. */
function Sources({ sources }: { sources: readonly Source[] }) {
  return (
    <div className="flex flex-col">
      {sources.map(({ label, app }) => (
        <span key={label} className="border-border text-foreground flex items-center gap-3 border-t py-2.5 text-2xl">
          {app && (LOGO.has(app) || GLYPH.has(app)) ? <AppMark app={app} className="size-6" /> : <LightningIcon className="text-kortix-base size-6 shrink-0" />}
          {label}
        </span>
      ))}
    </div>
  );
}

/** The loop line runs from the middle of the last cell to the middle of the first (a cell with sources is 1.35 wide, one with a logo wall 1.6). */
function loopInset(nodes: readonly Node[]) {
  const grow = nodes.map((n) => (n.logos ? 1.6 : n.sources ? 1.35 : 1));
  const total = grow.reduce((a, b) => a + b, 0);
  return { marginLeft: `${(grow[0] / 2 / total) * 100}%`, marginRight: `${(grow[grow.length - 1] / 2 / total) * 100}%` };
}

/** A wall of the apps a step connects: their own logos on quiet tiles, then the count that is allowed to be said. */
function LogoWall({ apps }: { apps: readonly string[] }) {
  return (
    <div className="mt-2">
      <div className="grid grid-cols-5 gap-2.5">
        {apps.map((a) => (
          <span key={a} className="bg-background flex aspect-square items-center justify-center rounded-md" title={a}>
            <AppMark app={a} className="size-9" />
          </span>
        ))}
      </div>
      <p className="text-foreground mt-4 text-2xl font-medium">3,000+ apps</p>
      <p className="text-muted-foreground mt-1 text-xl">plus MCP, OpenAPI and raw HTTP</p>
    </div>
  );
}

/** Steps as filled cells joined by arrows, and the loop line from the last step back into the first. */
function Graph({ nodes, loop }: { nodes: readonly Node[]; loop?: string }) {
  return (
    <div className="mt-12">
      <div className="flex items-stretch">
        {nodes.map(({ icon: Ico, title, label, person, body, apps, sources, logos }, i) => (
          <div key={title} className="contents">
            {i > 0 ? (
              <div className="text-muted-foreground flex w-12 shrink-0 items-center justify-center">
                <ArrowRightIcon className="size-9" />
              </div>
            ) : null}
            {/* A step is a filled cell; the step a person owns is outlined in blue instead (a fill or a line, never both). */}
            <div
              className={cn(
                'flex min-w-0 flex-col gap-4 rounded-md p-8',
                person ? 'border-kortix-base border-2' : 'bg-card',
                logos ? 'flex-[1.6]' : sources ? 'flex-[1.35]' : 'flex-1',
              )}
            >
              <span className="flex items-center gap-3">
                <Ico className="text-kortix-base size-10" />
                {label ? (
                  <span className={cn('font-mono text-xl tracking-wider uppercase', person ? 'text-kortix-base' : 'text-muted-foreground')}>{label}</span>
                ) : null}
              </span>
              <p className="text-foreground text-4xl leading-tight font-medium tracking-tight text-balance">{title}</p>
              {body ? <p className="text-muted-foreground text-3xl leading-snug text-pretty">{body}</p> : null}
              {sources ? <Sources sources={sources} /> : null}
              {logos ? <LogoWall apps={logos} /> : null}
              {apps ? <Apps apps={apps} /> : null}
            </div>
          </div>
        ))}
      </div>
      {loop ? (
        <div className="relative mt-4 h-20" style={loopInset(nodes)}>
          <div className="border-kortix-base absolute inset-0 rounded-b-5xl border-x-2 border-b-2" />
          <ArrowUpIcon weight="bold" className="text-kortix-base absolute -top-4 left-0 size-9 -translate-x-1/2" />
          <p className="bg-background text-foreground absolute bottom-0 left-1/2 -translate-x-1/2 translate-y-1/2 px-8 text-3xl font-medium whitespace-nowrap">{loop}</p>
        </div>
      ) : null}
    </div>
  );
}

function GraphSlide({ chapter, ink, muted, nodes, loop }: { chapter: ReactNode; ink: ReactNode; muted?: ReactNode; nodes: readonly Node[]; loop?: string }) {
  return (
    <Frame chapter={chapter}>
      <Title ink={ink} muted={muted} />
      <Graph nodes={nodes} loop={loop} />
    </Frame>
  );
}

/* ═══════════════════════════════ layout 3 · number ═══════════════════════════════ */

/** One bar split at a share; the brand blue is the chart's one fill. Figures sit under their part. */
function NumberSlide({ chapter, ink, muted, share, left, right }: {
  chapter: ReactNode; ink: ReactNode; muted?: ReactNode; share: number; left: [string, string]; right: [string, string];
}) {
  return (
    <Frame chapter={chapter}>
      <Title ink={ink} muted={muted} />
      <div className="mt-20 flex h-36 overflow-hidden rounded-md">
        <div className="bg-kortix-base h-full" style={{ width: `${share}%` }} />
        <div className="bg-muted h-full flex-1" />
      </div>
      <div className="mt-10 flex">
        {[left, right].map(([n, label], i) => (
          <div key={n} style={i === 0 ? { width: `${share}%` } : undefined} className={cn(i === 1 && 'flex-1 pl-10')}>
            <p className="text-foreground font-medium tracking-tight tabular-nums" style={{ fontSize: 160, lineHeight: 1 }}>{n}</p>
            <p className="text-muted-foreground mt-4 text-3xl">{label}</p>
          </div>
        ))}
      </div>
    </Frame>
  );
}

/* ═══════════════════════════════ layout 4 · rows ═══════════════════════════════ */

/** A table you can read aloud: hairline rows, one claim per row, the blue arrow as the turn. */
function Rows({ head, rows }: { head?: readonly [string, string, string]; rows: readonly (readonly [string, string, string])[] }) {
  return (
    <div className="mt-14">
      {head ? (
        <div className="text-muted-foreground grid grid-cols-[320px_1fr_96px_1.3fr] pb-4 text-2xl">
          <span>{head[0]}</span>
          <span>{head[1]}</span>
          <span />
          <span>{head[2]}</span>
        </div>
      ) : null}
      {rows.map(([a, b, c]) => (
        <div key={a} className="border-border grid grid-cols-[320px_1fr_96px_1.3fr] items-center border-t py-5 last:border-b">
          <span className="text-muted-foreground text-3xl">{a}</span>
          <span className="text-foreground text-4xl font-medium tracking-tight">{b}</span>
          <ArrowRightIcon className="text-kortix-base size-9" />
          <span className="text-foreground text-4xl tracking-tight">{c}</span>
        </div>
      ))}
    </div>
  );
}

/* ═══════════════════════════════ layout 5 · product ═══════════════════════════════ */

/** The words on the left, the homepage's live demo on the card at the right, the blue dither behind it. */
function StepList({ steps }: { steps: readonly string[] }) {
  return (
    <div className="mt-12">
      {steps.map((t, i) => (
        <div key={t} className="border-border flex items-baseline gap-6 border-t py-5 text-4xl last:border-b">
          <span className="text-muted-foreground tabular-nums">{i + 1}</span>
          <span className="text-foreground">{t}</span>
        </div>
      ))}
    </div>
  );
}

/** `mode` pins the demo to Workspace (0) or Framework (1), so the next slide is the switch. */
function ProductSlide({ chapter, mode, children }: { chapter: ReactNode; mode: 0 | 1; children: ReactNode }) {
  return (
    <Frame chapter={chapter} className="pb-20">
      <div className="grid grid-cols-[1fr_1000px] items-center gap-16">
        <div>{children}</div>
        <div className="bg-card relative flex items-center justify-center overflow-hidden rounded-md px-10 py-12">
          <div aria-hidden className="pointer-events-none absolute inset-x-0 top-1/3 bottom-0 opacity-60 [mask-image:linear-gradient(to_bottom,transparent,#000_70%)]">
            <DitherField className="text-kortix-base" />
          </div>
          <div className="relative w-[920px]">
            <WorkspaceFramework mode={mode} />
          </div>
        </div>
      </div>
    </Frame>
  );
}

/* ═══════════════════════════════ shared bits ═══════════════════════════════ */

/** The original deck's bullets: a blue check, the claim in ink, the detail muted. */
function Checks({ items, className }: { items: readonly (readonly [string, string])[]; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-7', className)}>
      {items.map(([claim, detail]) => (
        <p key={claim} className="flex gap-5 text-3xl leading-snug">
          <CheckCircleIcon weight="fill" className="text-kortix-base mt-0.5 size-9 shrink-0" />
          <span>
            <span className="text-foreground font-medium">{claim}</span> <span className="text-muted-foreground">{detail}</span>
          </span>
        </p>
      ))}
    </div>
  );
}

/** A product screenshot in a quiet frame. */
function Screen({ src, alt }: { src: string; alt: string }) {
  return (
    <div className="bg-card rounded-md p-3">
      <img src={src} alt={alt} className="border-border block w-full rounded-md border" />
    </div>
  );
}

function Stars({ className }: { className?: string }) {
  const { stars } = useGitHubStars();
  return (
    <span className={cn('inline-flex items-center gap-3 tabular-nums', className)}>
      <StarIcon weight="fill" className="size-[0.8em]" />
      {stars ? stars.toLocaleString('en-US') : '—'}
    </span>
  );
}

function RepoCard() {
  return (
    <div className="bg-card inline-flex items-center gap-10 rounded-md px-12 py-9">
      <GithubLogoIcon className="text-foreground size-16" />
      <div>
        <p className="text-foreground text-4xl font-medium tracking-tight">kortix-ai / CompanyOS</p>
        <p className="text-muted-foreground mt-1 text-2xl">Open source. Self-hostable. Any model.</p>
      </div>
      <Stars className="text-foreground ml-6 text-6xl font-medium tracking-tight" />
    </div>
  );
}

/** A scannable code: dark modules on a light tile in either theme (the tile is the foreground ink). */
function QrCard({ qr, title, sub }: { qr: { size: number; d: string }; title: ReactNode; sub: ReactNode }) {
  return (
    <div className="bg-card flex flex-1 items-center gap-10 rounded-md p-6 pr-12">
      <div className="bg-foreground shrink-0 rounded-md p-3">
        <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} shapeRendering="crispEdges" className="text-background block size-[240px]" aria-hidden>
          <path d={qr.d} fill="currentColor" />
        </svg>
      </div>
      <div className="min-w-0">
        <p className="text-foreground text-5xl font-medium tracking-tight">{title}</p>
        <p className="text-muted-foreground mt-4 text-3xl">{sub}</p>
      </div>
    </div>
  );
}

type Tone = 'green' | 'orange' | 'red';
const TINT: Record<Tone, string> = { green: 'bg-kortix-green/15', orange: 'bg-kortix-orange/15', red: 'bg-kortix-red/15' };
const DOT: Record<Tone, string> = { green: 'bg-kortix-green', orange: 'bg-kortix-orange', red: 'bg-kortix-red' };

/* The sales agent's slice of the homepage's sample kortix.yaml (framework/content.ts, which `kortix validate` passes). */
const EXCERPT = [
  'agents:',
  '  sales-inbound:',
  '    prompt_file: agents/sales/inbound.md',
  '    connectors: [hubspot, linkedin]',
  '    skills: [qualify-lead]',
  '',
  '# Credentials live in Kortix, never here.',
  'connectors:',
  '  - slug: linkedin',
  '    provider: composio',
  '    app: linkedin',
  '    policies:',
  '      - match: "linkedin.create_*"',
  '        action: require_approval',
  '',
  'triggers:',
  '  - slug: inbound-lead',
  '    on: { webhook: { secret: LEADS_WEBHOOK_SECRET } }',
  '    run:',
  '      agent: sales-inbound',
] as const;

/** A file card: the manifest excerpt, keys in ink, values and comments muted. */
function Manifest() {
  return (
    <div className="bg-card rounded-md px-10 py-8">
      <p className="text-muted-foreground font-mono text-xl">kortix.yaml</p>
      <div className="mt-4 font-mono text-xl leading-normal whitespace-pre">
        {EXCERPT.map((line, i) => {
          const m = /^(\s*(?:- )?)([\w-]+:)(.*)$/.exec(line);
          return (
            <div key={i} className="min-h-[1.5em]">
              {line.startsWith('#') ? (
                <span className="text-muted-foreground">{line}</span>
              ) : m ? (
                <>
                  <span className="text-muted-foreground">{m[1]}</span>
                  <span className="text-foreground">{m[2]}</span>
                  <span className="text-muted-foreground">{m[3]}</span>
                </>
              ) : (
                <span className="text-muted-foreground">{line}</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

type Verdict = 'allow' | 'ask' | 'block';
const VERDICTS: readonly (readonly [Verdict, string, Tone])[] = [
  ['allow', 'Allow', 'green'],
  ['ask', 'Ask', 'orange'],
  ['block', 'Block', 'red'],
];

/** One tool of one agent with the product's Allow | Ask | Block switch; the set verdict is tinted. */
function Policy({ app, action, verdict }: { app: string; action: string; verdict: Verdict }) {
  return (
    <div className="border-border flex items-center justify-between gap-6 border-t py-4">
      <span className="text-foreground flex min-w-0 items-center gap-4 font-mono text-2xl">
        <Glyph app={app} className="size-7" />
        {app}.{action}
      </span>
      <span className="bg-background flex shrink-0 rounded-lg p-1">
        {VERDICTS.map(([v, label, tone]) => (
          <span
            key={v}
            className={cn('flex items-center gap-2 rounded-md px-4 py-1.5 text-xl', v === verdict ? cn('text-foreground', TINT[tone]) : 'text-muted-foreground')}
          >
            {v === verdict ? <span className={cn('size-2.5 rounded-full', DOT[tone])} /> : null}
            {label}
          </span>
        ))}
      </span>
    </div>
  );
}

type Stage = { name: string; now: string; team?: string; person?: boolean };

/** A lifecycle that fills the slide: one filled cell per stage, the stage on top, how it runs now under it. */
function LifecycleSlide({ chapter, ink, muted, stages }: { chapter: ReactNode; ink: ReactNode; muted: ReactNode; stages: readonly Stage[] }) {
  const cols = stages.length > 10 ? 6 : 5;
  return (
    <Frame chapter={chapter} className="justify-start pt-12 pb-20">
      <Title ink={ink} muted={muted} />
      <div className="mt-14 grid min-h-0 flex-1 auto-rows-fr gap-4" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {stages.map((s, i) => (
          <div key={s.name} className="bg-card flex min-w-0 flex-col rounded-md p-6">
            <span className="text-muted-foreground flex items-center justify-between gap-3 text-2xl tabular-nums">
              {String(i + 1).padStart(2, '0')}
              {s.team ? <span className="font-mono text-lg tracking-wider uppercase">{s.team}</span> : null}
              {s.person ? (
                <span className="text-foreground inline-flex items-center gap-2">
                  <UserIcon className="text-kortix-base size-6" />A person
                </span>
              ) : null}
            </span>
            <span className="text-foreground mt-auto text-3xl font-medium tracking-tight">{s.name}</span>
            <span className="text-muted-foreground mt-2 text-2xl leading-snug text-pretty">{s.now}</span>
          </div>
        ))}
      </div>
    </Frame>
  );
}

/* ═══════════════════════════════ content ═══════════════════════════════ */

const FIBER_LC: readonly Stage[] = [
  { name: 'Opportunity', team: 'Sales', now: 'Scored on live capacity and cost.' },
  { name: 'Qualify', team: 'Sales', now: 'Margin and risk from one model.' },
  { name: 'Bid', team: 'Estimating', now: 'A projection of the design.' },
  { name: 'Contract', team: 'PM', now: 'Obligations tracked, not remembered.' },
  { name: 'Design', team: 'Engineering', now: 'Validated as it is drawn.' },
  { name: 'Permit', team: 'Permitting', now: 'Generated, escalated on stall.' },
  { name: 'Procure', team: 'Procurement', now: 'Reconciled the day it drifts.' },
  { name: 'Mobilise', team: 'Construction', now: 'A computed readiness gate.' },
  { name: 'Build', team: 'Construction', now: 'Variance flagged the same day.' },
  { name: 'Test', team: 'Engineering', now: 'Validated on arrival.' },
  { name: 'Closeout', team: 'PM', now: 'The record is the as-built.' },
  { name: 'Bill, learn', team: 'Finance', now: 'Production bills itself.' },
];

const FUND_LC: readonly Stage[] = [
  { name: 'Offer', now: 'Every offer opens a deal.' },
  { name: 'Deal desk', now: 'One data format.' },
  { name: 'Extract', now: 'Page and quote for every figure.' },
  { name: 'Audit', now: 'A blind second read.' },
  { name: 'Research', now: 'The gaps, researched.' },
  { name: 'Lenses', now: 'Six lenses argue.' },
  { name: 'Verdict', now: 'A call per tranche.' },
  { name: 'Decide', now: 'Buy or pass.', person: true },
  { name: 'Execute', now: 'Memo, checks, order.' },
  { name: 'Report', now: 'NAV, investors, compliance.' },
];

export type TalkSlide = { id: string; notes: string; node: ReactNode };

export const SLIDES: readonly TalkSlide[] = [
  {
    id: 'cover',
    notes: 'Hi everyone, and thank you for having me. Today is about the AI-native company: a company where agents do most of the work around the clock, and people make the calls. And the one word for how we get there: loopmaxxing.',
    node: (
      <Frame chapter="kortix.com" art>
        <Title ink="The AI-native company." muted="Loopmaxxing with Kortix CompanyOS." size="display" />
        <p className="text-foreground mt-20 text-4xl">
          Marko O. Kraemer <span className="text-muted-foreground">· Founder and CEO, Kortix</span>
        </p>
      </Frame>
    ),
  },
  {
    id: 'me',
    notes: 'Quickly, who’s talking. Minecraft at eight got me into programming. As a teenager I sold websites, and because you can’t run a company in Germany under eighteen, I went to court for it, and won. At fourteen I co-founded Plutus and Golixxo. At nineteen I built SoftGen, an AI app builder, and it was acquired. Now I run Kortix, between Belgrade and San Francisco.',
    node: (
      <Frame chapter={CH.intro}>
        <div className="grid grid-cols-[560px_1fr] items-center gap-24">
          <img src={`${A}/marko.jpg`} alt="Marko O. Kraemer" className="size-[560px] rounded-md object-cover" />
          <div>
            <Title ink="Marko O. Kraemer" muted="Founder and CEO, Kortix." />
            <div className="mt-14">
              {[
                ['8', 'Minecraft. My own servers.'],
                ['Teen', 'Went to court to run a company. Won.'],
                ['14', 'Co-founded Plutus and Golixxo.'],
                ['19', 'Built SoftGen. Acquired.'],
                ['Now', 'Kortix. Belgrade and San Francisco.'],
              ].map(([k, v]) => (
                <div key={k} className="border-border grid grid-cols-[140px_1fr] border-t py-5 text-4xl last:border-b">
                  <span className="text-muted-foreground tabular-nums">{k}</span>
                  <span className="text-foreground">{v}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Frame>
    ),
  },
  {
    id: 'about',
    notes: 'And Kortix, in one slide. We have raised more than four million dollars. We are a team of six, between Belgrade, Serbia and San Francisco. We launched in April 2025. And the CompanyOS is open source: more than twenty thousand developers have starred it on GitHub.',
    node: (
      <Frame chapter={CH.intro}>
        <Title ink="About Kortix." muted="Belgrade, Serbia ↔ SF, USA." />
        <div className="mt-16 grid grid-cols-4 gap-6">
          {(
            [
              [ChartLineUpIcon, '$4M+', 'Raised'],
              [UsersThreeIcon, '6', 'People on the team'],
              [RocketLaunchIcon, '2025', 'Launched in April'],
              [GithubLogoIcon, null, 'Stars on GitHub'],
            ] as const
          ).map(([I, figure, label]) => (
            <div key={label} className="bg-card flex flex-col rounded-md p-10">
              <I className="text-kortix-base size-12" />
              <p className="text-foreground mt-12 text-7xl font-medium tracking-tight tabular-nums">{figure ?? <Stars />}</p>
              <p className="text-muted-foreground mt-4 text-3xl">{label}</p>
            </div>
          ))}
        </div>
      </Frame>
    ),
  },
  {
    id: 'hands',
    notes: 'Quick question first. Who here has heard of the software factory? Raise your hand. … Okay. Here’s why I ask.',
    node: <Statement chapter={CH.loop} ink="Who here has heard of the Software Factory?" muted="Raise your hand." />,
  },
  {
    id: 'stat',
    notes: 'Up to about forty percent of our merged pull requests are opened and merged by our own agent. In November it was thirty-eight percent. Over two thousand two hundred merged pull requests so far, with no human click on those. Let me show you how that works.',
    node: (
      <NumberSlide
        chapter={CH.loop}
        ink="Our agent merges ~40% of our PRs."
        muted="Nobody clicks merge."
        share={40}
        left={['~40%', 'Opened and merged by the agent']}
        right={['2,228', 'Merged so far · November: 38%']}
      />
    ),
  },
  {
    id: 'factory',
    notes: 'This is our software factory. Events come in around the clock: error logs, database health, every message in our triage channel, decisions from meetings, and an agent whose only job is to attack our own product. Every event becomes a ticket. For each ticket an agent spins up its own computer, reproduces the problem, fixes it and proves the fix. Then the gate: tests, review, the merge rules. When every check is green, it merges, with no human click. And anything that fails is a new event: the loop runs again.',
    node: (
      <GraphSlide
        chapter={CH.loop}
        ink="The Software Factory."
        muted="Events in. Merged code out."
        loop="A failed check or a new error is a new event"
        nodes={[
          { icon: LightningIcon, label: 'Trigger', title: 'An event', sources: [{ label: 'Error logs' }, { label: 'Database health' }, { label: 'Slack triage', app: 'slack' }, { label: 'Meetings' }, { label: 'Red-team agent' }] },
          { icon: TicketIcon, label: 'Intake', title: 'A ticket', body: 'One per event.', apps: ['linear'] },
          { icon: AgentIcon, label: 'Worker', title: 'An agent', body: 'Reproduces, fixes, proves it.' },
          { icon: ShieldCheckIcon, label: 'Gate', title: 'Checks', body: 'Tests and review.', apps: ['github'] },
          { icon: GitMergeIcon, label: 'Merge', title: 'Merged', body: 'No human click.' },
        ]}
      />
    ),
  },
  {
    id: 'code',
    notes: 'Why does this work? Because it’s code. Code is versioned, testable, reviewable: every change is a diff you can check, and roll back. That is what lets you hand it to an agent. … Now. What if your entire company was code? Every process, every document, every rule, as files an agent can read and change, with the same history and review as code.',
    node: <Statement chapter={CH.loop} ink="This works because it’s code." muted="Now, what if your entire company was code?" dark art />,
  },
  {
    id: 'everything',
    notes: 'And here is the thing: coding agents are knowledge-work agents. Billions went into training them to code, and what they actually learned is to use a computer. A computer is general purpose. So don’t loopmaxx only engineering. Loopmaxx everything. Every function has an event that starts the work and a result that comes out. Engineering: an error in, a merged fix out. Marketing: a merged PR in, a post and a video out. Sales: a signup in, a researched lead out. Support, recruiting, operations: the same shape.',
    node: (
      <Frame chapter={CH.loop}>
        <Title ink="Coding agents are knowledge-work agents." muted="So loopmaxx everything." />
        <Rows
          head={['', 'An event in', 'A result out']}
          rows={[
            ['Engineering', 'An error', 'A merged fix'],
            ['Marketing', 'A merged PR', 'A post and a video'],
            ['Sales', 'A signup', 'A researched lead'],
            ['Support', 'A ticket', 'An answer'],
            ['Recruiting', 'An applicant', 'A scored shortlist'],
            ['Operations', 'A back-office task', 'Done, after asking'],
          ]}
        />
      </Frame>
    ),
  },
  {
    id: 'autonomous',
    notes: 'In other words, we want to build, step by step, the autonomous company. The AI-native company, where eighty percent of the work is done by agents, and twenty percent by people: judgement, verification, orchestration. And you can start with your own repo today.',
    node: (
      <NumberSlide
        chapter={CH.loop}
        ink="The autonomous company."
        muted="Agents do the work. People make the calls."
        share={80}
        left={['80%', 'Agents · around the clock']}
        right={['20%', 'People']}
      />
    ),
  },
  {
    id: 'steal',
    notes: 'Loopmaxxing 101: five steps you can set up on any repo. Pick one class of event: an error alert, a new issue, a failed CI run, or simply every night at two. Each one opens a ticket. Any coding agent runs headless in CI, on its own branch. Branch protection with required checks is the gate. An auto-merge label merges it when every check is green. A red check is just a new event. Start with one boring class of bug, prove it, then widen. … And doing this for the whole company, sales, support, finance, operations, is why we built Kortix.',
    node: (
      <GraphSlide
        chapter={CH.loop}
        ink="Loopmaxxing 101."
        loop="A red check is a new event"
        nodes={[
          { icon: LightningIcon, label: 'Trigger', title: 'An event', sources: [{ label: 'An error alert' }, { label: 'A new issue', app: 'github' }, { label: 'A failed CI run', app: 'github' }, { label: 'Every night' }] },
          { icon: TicketIcon, label: 'Intake', title: 'A ticket', body: 'One per event.' },
          { icon: AgentIcon, label: 'Worker', title: 'An agent', body: 'Any coding agent, headless in CI.' },
          { icon: ShieldCheckIcon, label: 'Gate', title: 'Checks', body: 'Required, on the branch.', apps: ['github'] },
          { icon: GitMergeIcon, label: 'Merge', title: 'Merged', body: 'Auto-merge on green.' },
        ]}
      />
    ),
  },
  {
    id: 'introducing',
    notes: 'A company like that needs an operating system. Your laptop has one: files, permissions, processes, a scheduler, one screen. Your company has none of that for AI. So today I want to show you the CompanyOS. Kortix treats your entire company like code: every agent, skill, connector, rule and piece of context, in one repo you own. A workspace for your team, a framework for your agents. A workspace for your team, a framework for your agents. More than twenty thousand developers have starred it.',
    node: (
      <Frame chapter={CH.os} dark art>
        <p className="text-muted-foreground text-4xl">Your computer has an operating system. Now your company does too.</p>
        <h1 className="text-foreground mt-8 font-medium tracking-tight" style={{ fontSize: 200, lineHeight: 1 }}>The CompanyOS</h1>
        <Lead className="mt-10 max-w-[1300px]">Your entire company as code: every agent, skill, connector, rule and piece of context, in one repo you own.</Lead>
        <div className="mt-16">
          <RepoCard />
        </div>
      </Frame>
    ),
  },
  {
    id: 'company-as-code',
    notes: 'What does that mean? Kortix treats your entire company like code. Every agent, every skill, every connector and rule, every trigger and every piece of context is a file in one repo you own. An agent is a block in kortix.yaml with its prompt in a markdown file. A skill is a folder that teaches it how you work. A connector is one entry, and its credentials live in Kortix, never in this file. The rules sit right on the connector. Triggers say what starts the work. And memory is plain files your whole company shares. Versioned, reviewable, like code. That’s the loopmaxxing idea, for the whole company.',
    node: (
      <Frame chapter={CH.os}>
        <div className="grid grid-cols-[1fr_780px] items-center gap-20">
          <div>
            <Title ink="Your company, as code." muted="In one repo you own." />
            <div className="mt-12">
              {(
                [
                  [AgentIcon, 'Agents', 'agents/sales/inbound.md'],
                  [LightbulbIcon, 'Skills', 'skills/qualify-lead/SKILL.md'],
                  [PlugsConnectedIcon, 'Connectors', 'connectors: in kortix.yaml'],
                  [ShieldCheckIcon, 'Rules', 'policies: Allow, Ask, Block'],
                  [LightningIcon, 'Triggers', 'triggers: webhook, cron'],
                  [BookOpenIcon, 'Context', 'memory/customers.md'],
                ] as const
              ).map(([I, k, path]) => (
                <div key={k} className="border-border grid grid-cols-[48px_220px_1fr] items-center border-t py-4 last:border-b">
                  <I className="text-kortix-base size-9" />
                  <span className="text-foreground text-3xl font-medium tracking-tight">{k}</span>
                  <span className="text-muted-foreground font-mono text-xl">{path}</span>
                </div>
              ))}
            </div>
          </div>
          <Manifest />
        </div>
      </Frame>
    ),
  },
  {
    id: 'boundary',
    notes: 'Agents. Every agent is a boundary. This is our Engineer agent, the software factory, in the product. It has its own identity and its own computer: every run gets its own cloud machine. Its own access: only the tools, data and secrets you grant it. Its own rules: allow, ask or block, per tool. And it’s a team: it can spawn agents and talk to other agents.',
    node: (
      <Frame chapter={CH.os}>
        <div className="grid grid-cols-[1fr_960px] items-center gap-16">
          <div>
            <Title ink="Every agent" muted="is a boundary." />
            <Checks
              className="mt-12"
              items={[
                ['Its own identity and computer.', 'Every run gets its own cloud machine.'],
                ['Its own access.', 'Only the tools, data and secrets you grant.'],
                ['Its own rules.', 'Allow, ask or block, per tool.'],
                ['A team.', 'It spawns agents and talks to other agents.'],
              ]}
            />
          </div>
          <Screen src={`${A}/engineer.png`} alt="The Engineer agent in Kortix: overview, access, runtime and its instructions" />
        </div>
      </Frame>
    ),
  },
  {
    id: 'access',
    notes: 'And the rules, up close. This sales agent has HubSpot and LinkedIn. Stripe isn’t granted, so it doesn’t exist for this agent. And for every tool, you decide: allow, ask or block. Reading contacts: allow. Posting on LinkedIn or sending an email: ask, so the call is held and the agent’s turn pauses until a person approves. Deleting a contact: block. You set these, per agent, down to each action, and every call is recorded.',
    node: (
      <Frame chapter={CH.os}>
        <div className="grid grid-cols-[1fr_960px] items-center gap-16">
          <div>
            <Title ink="Allow, ask or block." muted="For every tool, per agent." />
            <Checks
              className="mt-12"
              items={[
                ['You set it.', 'Per agent, down to each action.'],
                ['Ask holds the call.', 'The agent waits until a person approves.'],
                ['Not granted, not there.', 'The agent never sees it.'],
              ]}
            />
          </div>
          <div className="bg-card rounded-md p-10">
            <div className="flex items-center gap-4">
              <AgentIcon className="text-kortix-base size-10" />
              <span className="text-foreground font-mono text-3xl">sales-inbound</span>
            </div>
            <div className="mt-6">
              <Policy app="hubspot" action="read_contacts" verdict="allow" />
              <Policy app="hubspot" action="update_deal" verdict="allow" />
              <Policy app="linkedin" action="create_post" verdict="ask" />
              <Policy app="gmail" action="send_email" verdict="ask" />
              <Policy app="hubspot" action="delete_contact" verdict="block" />
              <div className="border-border flex items-center justify-between border-t pt-5">
                <span className="text-muted-foreground flex items-center gap-4 font-mono text-2xl">
                  <Glyph app="stripe" className="bg-muted-foreground size-7" />
                  stripe
                </span>
                <span className="text-muted-foreground text-2xl">Not granted</span>
              </div>
            </div>
          </div>
        </div>
      </Frame>
    ),
  },
  {
    id: 'aggregate',
    notes: 'Under the hood, the whole system is four steps. One: aggregate all your data sources in one place. Two: an event in any of them, a new email, a deal update, a failed payment, or simply eight in the morning, is a trigger that starts the work. Three: an agent does it, with its own identity, access, rules, skills and sandboxed computer, on any model with any key. Four: it improves, from its past sessions and your feedback, and with your permission it updates its own skills, so the next run is better. Every run, every correction, every decision lands in one shared context: your company’s knowledge compounds, and the agents get better every single day.',
    node: (
      <Frame chapter={CH.os}>
        <Title ink="Connect everything." muted="Let agents act on every event." />
        <Graph
          loop="Every run, correction and decision lands in one shared context"
          nodes={[
            { icon: PlugsConnectedIcon, label: 'Data', title: 'Your whole stack', logos: ['slack', 'gmail', 'hubspot', 'salesforce', 'notion', 'github', 'linear', 'stripe', 'googledrive', 'snowflake', 'teams', 'zendesk', 'intercom', 'postgresql', 'sentry'] },
            { icon: LightningIcon, label: 'Trigger', title: 'An event', sources: [{ label: 'A new email', app: 'gmail' }, { label: 'A deal update', app: 'hubspot' }, { label: 'A failed payment', app: 'stripe' }, { label: 'Every day at 8:00' }] },
            { icon: AgentIcon, label: 'Agent', title: 'Does the work', body: 'Any model. Its own identity and computer.' },
            { icon: ArrowsClockwiseIcon, label: 'Improve', title: 'Gets better', body: 'From sessions and feedback, with your OK.' },
          ]}
        />
      </Frame>
    ),
  },
  {
    id: 'product',
    notes: 'Two layers. On top, a workspace your whole team uses: web, desktop, mobile, Slack, Microsoft Teams, any channel. You describe your goal in plain words: find the HubSpot deals that went quiet and draft a follow-up for each owner. It connects your tools with permission and does the work. Then you say: do this every weekday at eight, and it becomes a trigger that runs on its own. And you share it with your team: everyone works with the same agent, the same skills, the same context.',
    node: (
      <ProductSlide chapter={CH.os} mode={0}>
        <Title ink="On top," muted="a workspace." />
        <p className="text-muted-foreground mt-6 text-3xl">Web, desktop, mobile, Slack, Teams.</p>
        <StepList steps={['Describe your goal', 'Connect your tools', 'Automate it 24/7', 'Share with your team']} />
      </ProductSlide>
    ),
  },
  {
    id: 'product-framework',
    notes: 'And underneath, a backend framework, all code. Skills teach agents how you work, triggers run them around the clock, and you approve what ships. The agent is a block in kortix.yaml. The HubSpot connector and its policies, what it may read, what needs a person, are a block too. The weekday trigger is a block. And every change, yours or an agent’s, ships with kortix ship and is reviewed like code.',
    node: (
      <ProductSlide chapter={CH.os} mode={1}>
        <Title ink="Underneath," muted="a framework." />
        <p className="text-muted-foreground mt-6 text-3xl">All code, in your repo.</p>
        <StepList steps={['Agents as code', 'Connectors and policies', 'Triggers run 24/7', 'Ship and review']} />
      </ProductSlide>
    ),
  },
  {
    id: 'three-things',
    notes: 'So a CompanyOS has to be precisely three things. One: multiplayer. People and agents on the same context. Two: hardcore extensible. It’s all code, so you can change any part of it any time, and vibe-code any internal app right inside it. Three: sovereign. Open source, any model and any key from any provider, and every piece of it can run on your own infrastructure, so you own your intelligence from A to Z. And that is precisely what Kortix CompanyOS is.',
    node: (
      <Frame chapter={CH.os}>
        <Title ink="A CompanyOS has to be" muted="three things." />
        <div className="mt-14 grid grid-cols-3 gap-6">
          {(
            [
              [UsersThreeIcon, 'Multiplayer', 'People and agents on the same context.'],
              [CodeIcon, 'Extensible', 'All code. Change any part. Vibe-code any internal app.'],
              [ShieldCheckIcon, 'Sovereign', 'Open source. Any model, any key. Your infrastructure.'],
            ] as const
          ).map(([I, n, d]) => (
            <div key={n} className="bg-card flex flex-col rounded-md p-12">
              <I className="text-kortix-base size-14" />
              <p className="text-foreground mt-10 text-6xl font-medium tracking-tight">{n}</p>
              <p className="text-muted-foreground mt-5 text-3xl leading-snug">{d}</p>
            </div>
          ))}
        </div>
      </Frame>
    ),
  },
  {
    id: 'lifecycle',
    notes: 'So how do you automate a company? The data and the agents are the easy part. The core thing to understand is your lifecycle. Map every stage of the work, from the first event to the last. Go really deep: break each stage into steps, the inputs, the decisions, the handoffs, who approves. Then build the flows: for each step a trigger, an agent, and a person where it matters. And let them improve, which sends you back to the map. Here is how we do that at Kortix.',
    node: (
      <GraphSlide
        chapter={CH.how}
        ink="How to automate a company."
        muted="The core thing is your lifecycle."
        loop="What you learn goes back into the map"
        nodes={[
          { icon: MapTrifoldIcon, title: 'Map it', body: 'Every stage.' },
          { icon: TreeStructureIcon, title: 'Go deep', body: 'Inputs, decisions, handoffs.' },
          { icon: LightningIcon, title: 'Build flows', body: 'Trigger, agent, person.' },
          { icon: ChartLineUpIcon, title: 'Improve', body: 'Sessions and feedback.' },
        ]}
      />
    ),
  },
  {
    id: 'sales',
    notes: 'Sales at Kortix. A new lead: a signup, a demo request, or simply seven in the morning. The agent first checks for reasons not to reach out: an open support ticket, a teammate already in touch. Then it researches the CRM, past calls, LinkedIn and the web, and drafts the message. A second agent checks every fact. The draft lands in Slack, and a person sends, edits or cancels it. Every edit teaches the next draft.',
    node: (
      <GraphSlide
        chapter={CH.kk}
        ink="Sales at Kortix."
        muted="Every lead, researched by morning."
        loop="Every edit teaches the next draft"
        nodes={[
          { icon: LightningIcon, label: 'Trigger', title: 'A new lead', sources: [{ label: 'A signup', app: 'stripe' }, { label: 'A demo request', app: 'gmail' }, { label: 'Every day at 7:00' }] },
          { icon: MagnifyingGlassIcon, label: 'Check', title: 'Reasons not to reach out', body: 'An open ticket? A teammate in touch?', apps: ['plain'] },
          { icon: AgentIcon, label: 'Research', title: 'CRM, calls, the web', body: 'A second agent checks every fact.', apps: ['linkedin'] },
          { icon: UserIcon, label: 'Person', person: true, title: 'Send, edit or cancel', body: 'In Slack.', apps: ['slack'] },
        ]}
      />
    ),
  },
  {
    id: 'support',
    notes: 'Support. Every conversation that lands in Plain, our support desk, starts an agent: an email, an in-app message, a Slack thread. It has what a senior support engineer has: the support wiki, the docs, the code, the account and billing. It answers on its own and fixes what it is allowed to fix, like a refund within limits. It escalates only beyond its scope, and a bug goes straight to the Software Factory. Every day it reports in Slack.',
    node: (
      <GraphSlide
        chapter={CH.kk}
        ink="Support at Kortix."
        muted="People see only the exceptions."
        loop="Every escalation improves the wiki"
        nodes={[
          { icon: ChatsCircleIcon, label: 'Trigger', title: 'A conversation', sources: [{ label: 'An email', app: 'gmail' }, { label: 'An in-app message' }, { label: 'A Slack thread', app: 'slack' }, { label: 'A failed payment', app: 'stripe' }] },
          { icon: AgentIcon, label: 'Agent', title: 'Answers it', body: 'Wiki, docs, code, account, billing.', apps: ['github', 'stripe'] },
          { icon: ShieldCheckIcon, label: 'Agent', title: 'Fixes what it may', body: 'A refund within limits. Bugs go to the factory.', apps: ['linear'] },
          { icon: UserIcon, label: 'Person', person: true, title: 'Only the exceptions', body: 'Escalations, and a daily report.', apps: ['slack'] },
        ]}
      />
    ),
  },
  {
    id: 'content',
    notes: 'Content and design. These are real posts our agents made. Everything comes from one skill library: our brand, our voice and our design rules, written once. Every release becomes posts, posters and videos for X, LinkedIn and YouTube. The owner of each account approves, then it posts on schedule and measures how it did.',
    node: (
      <Frame chapter={CH.kk}>
        <div className="grid grid-cols-[1fr_880px] items-center gap-16">
          <div>
            <Title ink="Posts and videos," muted="made by agents." />
            <Checks
              className="mt-12"
              items={[
                ['One skill library.', 'Brand, voice and design rules, written once.'],
                ['Every release becomes content.', 'Posts, posters and videos.'],
                ['The owner approves.', 'Then it posts on schedule and measures.'],
              ]}
            />
            <div className="mt-10 flex flex-wrap gap-3">
              {['x', 'linkedin', 'youtube'].map((a) => (
                <Chip key={a} app={a} />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            {['post1', 'post2', 'post4', 'post5'].map((p) => (
              <div key={p} className="bg-card aspect-[16/10] overflow-hidden rounded-md">
                <img src={`${A}/${p}.png`} alt="A Kortix social post made by an agent" className="block size-full object-cover" />
              </div>
            ))}
          </div>
        </div>
      </Frame>
    ),
  },
  {
    id: 'cases',
    notes: 'Customers. Three very different industries, and one pattern: an event starts the work, agents do it, and a person makes the call. A fiber network builder: a design change or a field report goes to nine agents, one per function, on one shared record, and people work one queue of exceptions in Microsoft Teams. A structured-credit fund: an offer arrives on Bloomberg or SEC EDGAR, six lenses argue the deal, and a person decides buy or pass. A recruiting firm: a client call becomes a brief, agents source and screen overnight, and the recruiter makes the calls.',
    node: (
      <Frame chapter={CH.cs}>
        <Title ink="Three industries." muted="One pattern." />
        <div className="mt-14 grid grid-cols-3 gap-6">
          {(
            [
              [TreeStructureIcon, 'A fiber network builder', 'A design change', 'Nine, one per function', 'Works the exceptions'],
              [ChartLineUpIcon, 'A credit fund', 'An offer on Bloomberg', 'Six lenses argue', 'Buy or pass'],
              [HandshakeIcon, 'A recruiting firm', 'A client call', 'Source and screen', 'Makes the calls'],
            ] as const
          ).map(([I, n, e, a, p]) => (
            <div key={n} className="bg-card flex flex-col rounded-md p-10">
              <I className="text-kortix-base size-12" />
              <p className="text-foreground mt-6 text-4xl font-medium tracking-tight">{n}</p>
              <div className="mt-8 flex flex-col">
                {(
                  [
                    ['Event', e],
                    ['Agents', a],
                    ['A person', p],
                  ] as const
                ).map(([k, v]) => (
                  <div key={k} className="border-border border-t py-4">
                    <p className="text-muted-foreground text-2xl">{k}</p>
                    <p className="text-foreground mt-1 text-3xl tracking-tight">{v}</p>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Frame>
    ),
  },
  {
    id: 'fiber',
    notes: 'Let’s go deep on one. A fiber network builder: they design, permit, procure and build fiber networks, nine functions in one company. Our thesis for them: they don’t have nine bodies of knowledge. They have one body of knowledge about the network and the project, seen from nine angles. So we make that one record the system of record, with their rules written so they execute on it. Agents run the handoffs between the functions, design to permit, field to invoice, bid to actual. And people work one queue of exceptions, in Microsoft Teams, instead of nine departments’ worth of handoffs.',
    node: (
      <Frame chapter={CH.cs}>
        <Title ink="A fiber network builder." muted="AI-native, end to end." />
        <Checks
          className="mt-12"
          items={[
            ['One record.', 'Not nine bodies of knowledge, one seen from nine angles.'],
            ['Rules that execute.', 'Attached to the record, not held by people.'],
            ['Agents run the handoffs.', 'Design to permit, field to invoice, bid to actual.'],
            ['People work one queue.', 'Only the exceptions, in Microsoft Teams.'],
          ]}
        />
      </Frame>
    ),
  },
  {
    id: 'fiber-lifecycle',
    notes: 'And this is their lifecycle, twelve stages from a lead to the lesson. Each stage used to be done by hand: researched from scratch, a bid built three times, a permit chased by email, margin found at month end. On Kortix, every stage runs on the one record: agents do the work, the team named on each stage takes the exceptions, and the outcome writes back into the next bid.',
    node: <LifecycleSlide chapter={CH.cs} ink="12 stages, from lead to lesson." muted="Each one runs on the record." stages={FIBER_LC} />,
  },
  {
    id: 'close',
    notes: 'So here is the takeaway. Every company is going to run on agents: agents doing the work around the clock, people making the calls. You don’t start with the whole company. You map the lifecycle of one piece of work, go deep, and build it. Then the next. Scan the code on the left: sign up for our cloud, self-host it on your own infrastructure, or book a call with us, or the one on the right to star the CompanyOS on GitHub. If you try the recipe from today on your own repo, tell me how it goes. Thank you, happy to take questions.',
    node: (
      <Frame chapter={CH.end} dark art className="pb-24">
        <Title ink="Loopmaxx everything." muted="Start with one lifecycle." size="display" />
        <div className="mt-16 flex gap-6">
          <QrCard qr={QR.kortix} title="kortix.com" sub="Our cloud, or self-host it today." />
          <QrCard
            qr={QR.github}
            title={<Stars />}
            sub={<span className="inline-flex items-center gap-3"><GithubLogoIcon className="size-8" />Star us on GitHub</span>}
          />
        </div>
      </Frame>
    ),
  },
];
