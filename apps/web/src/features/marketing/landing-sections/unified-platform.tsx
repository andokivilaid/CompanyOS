import Link from '@/components/site-link';
import { Band, Heading } from '@/features/marketing/kit/page-frame';
import {
  ArrowRightIcon,
  FlowArrowIcon,
  PlugsIcon,
  ShieldCheckIcon,
} from '@phosphor-icons/react/dist/ssr';

const LAYERS = [
  {
    title: 'Workspace and agents',
    description: 'Give teams one place to work with agents, share skills and keep what they learn.',
    Icon: FlowArrowIcon,
    role: 'The interface',
    links: [
      { label: 'Shared workspace', href: '/multiplayer' },
      { label: 'Agents and skills', href: '/docs/guide#agents' },
      { label: 'Automations', href: '/docs/guide#automations' },
    ],
  },
  {
    title: 'Runtime and connections',
    description:
      'Run each session on its own computer. Connect the tools you use and choose your models.',
    Icon: PlugsIcon,
    role: 'The execution layer',
    links: [
      { label: 'Computers', href: '/docs/guide#computers' },
      { label: 'Connectors', href: '/docs/guide#connectors' },
      { label: 'Models', href: '/docs/guide#models' },
    ],
  },
  {
    title: 'Ownership and control',
    description: 'Keep your agent setup in Git, set approval rules, and run in our cloud or yours.',
    Icon: ShieldCheckIcon,
    role: 'The control layer',
    links: [
      { label: 'Company as code', href: '/framework' },
      { label: 'Security', href: '/security' },
      { label: 'Self-hosting', href: '/self-hosted' },
    ],
  },
] as const;

/** A legible stack: interface → execution → control, with real product doors. */
export function UnifiedPlatform() {
  return (
    <section id="platform" className="scroll-mt-24 py-14 lg:py-20">
      <div className="flex flex-col gap-7">
        <Heading
          title="One platform for your AI agents."
          sub="CompanyOS brings the workspace your team uses, the runtime agents work on, and the controls you set into one system."
        />
        <Band>
          <ol className="bg-card divide-y">
            {LAYERS.map(({ title, description, Icon, links, role }) => (
              <li
                key={title}
                className="grid items-center gap-4 px-5 py-5 sm:px-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-8 lg:px-11 lg:py-7"
              >
                <div className="flex items-start gap-4">
                  <span
                    className="text-muted-foreground border-border grid size-11 shrink-0 place-items-center rounded-lg border"
                    aria-hidden
                  >
                    <Icon className="size-5" />
                  </span>
                  <div className="flex flex-col gap-1">
                    <p className="text-muted-foreground text-xs">{role}</p>
                    <h3 className="font-medium">{title}</h3>
                    <p className="text-muted-foreground text-sm text-pretty">{description}</p>
                  </div>
                </div>
                <ul className="flex flex-wrap gap-2 lg:justify-end">
                  {links.map(({ label, href }) => (
                    <li key={href}>
                      <Link
                        href={href}
                        className="bg-background hover:bg-muted outline-ring inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2"
                      >
                        {label}
                        <ArrowRightIcon className="text-muted-foreground size-3.5" aria-hidden />
                      </Link>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </Band>
      </div>
    </section>
  );
}
