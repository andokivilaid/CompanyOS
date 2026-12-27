'use client';

import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { TrustBadges } from '@/features/marketing/kit/trust-badges';
import {
  CpuIcon,
  HandPalmIcon,
  KeyIcon,
  ListChecksIcon,
  PlugsIcon,
  UsersThreeIcon,
} from '@phosphor-icons/react/dist/ssr';
import Link from 'next/link';

// Each cell is a claims.md row: Permissions,
// Approval gates, Audit, One sandbox per session, Secrets, Connector
// credentials, SSO, Models, Hosting.
const CELLS = [
  {
    icon: UsersThreeIcon,
    k: 'Access control',
    v: 'Per-resource permissions for people and agents, with roles and groups.',
  },
  {
    icon: HandPalmIcon,
    k: 'Guardrails',
    v: 'Allow, Ask or Block per tool. Agents wait for a person where you say so.',
  },
  {
    icon: ListChecksIcon,
    k: 'Full audit trail',
    v: 'Every action an agent or a person takes is recorded.',
  },
  {
    icon: CpuIcon,
    k: 'Isolated machines',
    v: 'Each session on its own machine. Secrets encrypted per project; connector credentials stay on the server.',
  },
  { icon: KeyIcon, k: 'Single sign-on', v: 'SAML 2.0 single sign-on and SCIM 2.0 directory sync.' },
  {
    icon: PlugsIcon,
    k: 'No lock-in',
    v: 'Any model with your own keys, on Kortix Cloud, your VPC or on-prem.',
  },
];

/**
 * Trust as one dark band in both themes (the `dark` class scopes the dark
 * tokens onto it), in the landing page's band style: square, filling the
 * column from rail to rail, its top and bottom hairlines crossing the page and
 * fading out past the rails (`kx-rail-fade`). Inside: the heading, six cells
 * of what a security review asks on one hairline grid, then the SOC 2 row and
 * the way into /security.
 */
export function TrustBand() {
  return (
    <section id="trust" className="scroll-mt-16 py-14 lg:py-20">
      <div className="kx-rail-fade border-y px-4 lg:px-17">
        <div className="dark bg-muted text-foreground px-6 py-10 lg:px-11 lg:py-16">
          <h2 className="text-xl font-medium tracking-tight text-balance md:text-2xl lg:text-3xl">
            Everything IT needs to say yes.
            <span className="text-muted-foreground block">
              Agents for the whole team, without giving up control.
            </span>
          </h2>

          <ul className="bg-border mt-10 grid grid-cols-1 gap-px border sm:grid-cols-2 lg:mt-12 lg:grid-cols-3">
            {CELLS.map(({ icon: Icon, k, v }) => (
              <li key={k} className="bg-muted flex flex-col gap-3 p-5 lg:p-6">
                <Icon className="size-7" aria-hidden />
                <h3 className="mt-1 text-base font-medium">{k}</h3>
                <p className="text-muted-foreground text-sm text-pretty">{v}</p>
              </li>
            ))}
            <li className="bg-muted flex flex-col items-start justify-between gap-6 p-5 sm:col-span-2 sm:flex-row sm:items-center lg:col-span-3 lg:p-6">
              <TrustBadges />
              <MarketingButton size="md" className="hit-area-y-1 shrink-0" asChild>
                <Link href="/security">Security at Kortix</Link>
              </MarketingButton>
            </li>
          </ul>
        </div>
      </div>
    </section>
  );
}
