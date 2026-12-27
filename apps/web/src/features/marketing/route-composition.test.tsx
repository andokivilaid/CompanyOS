import { describe, expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import type { Element as HappyElement, HTMLPreElement } from 'happy-dom';
// The home route now carries the landing's signed-in gate
// (LandingAuthGate), a client component that requires the app's providers.
// SSR renders the gate's signed-out output (the landing, unchanged); supply
// the provider boundary the same way `home-auth-redirect.test.tsx` does.
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    supabase: {},
    bootstrapError: null,
    retryAuth: () => undefined,
    signOut: () => Promise.resolve(),
  }),
}));
mock.module('next/navigation', () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
// Bun does not compile MDX frontmatter. Supply the content boundary, not a page
// or section mock, so the actual shipped composition still renders end to end.
mock.module('@/lib/use-cases-source', () => ({
  useCasesSource: {
    getPages: () => [{
      slugs: ['synthetic-report'],
      url: '/use-cases/synthetic-report',
      data: { title: 'Synthetic report', description: 'A test report', date: '2026-01-01', tags: ['Finance'], author: 'kortix' },
    }],
  },
}));

// Dynamic imports, after the mocks: a static import is hoisted above
// `mock.module`, so the real MDX content source loaded first and, under
// `--isolate`, died on a circular import (`useCases` before initialization).
const { default: Footer } = await import('@/components/home/footer');
const { default: ContactPage } = await import('@/app/[locale]/(public)/(marketing)/contact/page');
const { default: DesktopPage } = await import('@/app/[locale]/(public)/(marketing)/desktop/page');
const { default: Home } = await import('@/app/[locale]/(public)/(marketing)/(home)/page');
const { default: CompliancePage } = await import('@/app/[locale]/(public)/(marketing)/compliance/page');
const { default: EnterprisePage } = await import('@/app/[locale]/(public)/(marketing)/enterprise/page');
const { default: FrameworkPage } = await import('@/app/[locale]/(public)/(marketing)/framework/page');
const { default: MultiplayerPage } = await import('@/app/[locale]/(public)/(marketing)/multiplayer/page');
const { default: SecurityPage } = await import('@/app/[locale]/(public)/(marketing)/security/page');
const { default: SelfHostedPage } = await import('@/app/[locale]/(public)/(marketing)/self-hosted/page');
const { default: SovereignPage } = await import('@/app/[locale]/(public)/(marketing)/sovereign/page');
const { TOPIC_PANELS: SelfHostedPanels } = await import('@/features/marketing/self-hosted/topic-panels');
const { TOPIC_PANELS: SovereignPanels } = await import('@/features/marketing/sovereign/topic-panels');

describe('public trust badges', () => {
  for (const [name, Page, section, diameter] of [
    ['footer', Footer, '#site-footer', 56],
    ['home', Home, '#trust', 64],
    ['security', SecurityPage, '#trust', 96],
    ['compliance', CompliancePage, '#trust', 64],
    ['enterprise', EnterprisePage, '#trust', 64],
    ['contact', ContactPage, '#hero', 64],
  ] as const) {
    test(`${name} links the official SOC 2 seal to AICPA and the GDPR badge to security`, () => {
      const document = new Window().document;
      document.body.innerHTML = renderToStaticMarkup(<Page />);
      const trustSection = document.querySelector(section);
      expect(trustSection).not.toBeNull();
      if (!trustSection) return;
      const seals = trustSection.querySelectorAll('a[href="https://www.aicpa.org/soc4so"]');
      expect(seals).toHaveLength(1);
      const seal = seals[0];
      expect(seal?.getAttribute('target')).toBe('_blank');
      expect(seal?.getAttribute('rel')).toBe('noopener noreferrer');
      const image = seal?.querySelector('img');
      expect(image?.getAttribute('src')).toBe('/marketing/trust/aicpa-soc2-seal.png');
      expect(image?.getAttribute('alt')).toBe('SOC 2 Type II verified');
      expect(image?.getAttribute('width')).toBe(String(diameter));
      expect(image?.getAttribute('height')).toBe(String(diameter));
      const securityBadges = trustSection.querySelectorAll('a[href="/security"][aria-label]');
      expect([...securityBadges].map((badge) => badge.getAttribute('aria-label'))).toEqual(['GDPR operated']);
      expect(securityBadges[0]?.querySelector('svg')?.getAttribute('width')).toBe(String(diameter));
      expect(trustSection.textContent?.match(/SOC 2 Type II verified/g) ?? []).toHaveLength(name === 'security' ? 1 : 0);
      expect(trustSection.textContent).not.toMatch(/Prescient Assurance|31 Oct 2026|Security only|out of scope/i);
    });
  }
});

describe('shipped marketing route composition', () => {
  for (const [name, Page] of [['home', Home], ['security', SecurityPage]] as const) {
    test(`${name} retains its rendered sections, links and visuals`, () => {
      const html = renderToStaticMarkup(<Page />);
      expect(html).toContain('<section');
      expect(html).toContain('href=');
      // The security page's text changes with its copy: it is checked for
      // structure only. The home page keeps its full composition snapshot.
      if (name === 'security') return;
      const document = new Window().document;
      document.body.innerHTML = html;
      expect([...document.querySelectorAll('main > section')].map((node) => node.id)).toEqual([
        'hero',
        'works-with',
        'platform',
        'case-studies',
        'use-cases',
        'pillars',
        'how-it-works',
        'framework',
        'trust',
        'faq',
      ]);
      expect({
        sections: [...document.querySelectorAll('section')].map((node) => node.id),
        securityContent: undefined,
        glyphs: [...document.querySelectorAll('[style*="mask"]')].map((node) => node.getAttribute('style')),
        headings: [...document.querySelectorAll('h1, h2, h3')].map((node) => node.textContent),
        links: [...document.querySelectorAll('a')].map((node) => [node.textContent, node.getAttribute('href')]),
        visuals: [...document.querySelectorAll('img, video, [role="img"]')].map((node) => [node.getAttribute('src'), node.getAttribute('alt'), node.getAttribute('aria-label')]),
      }).toMatchSnapshot();
    });
  }

  // The split-tab section of each page, byte for byte: its DOM ids, aria-*
  // wiring, class strings, copy and first panel.
  for (const [name, Page] of [
    ['enterprise', EnterprisePage],
    ['compliance', CompliancePage],
    ['sovereign', SovereignPage],
    ['self-hosted', SelfHostedPage],
    ['framework', FrameworkPage],
    ['multiplayer', MultiplayerPage],
    ['security', SecurityPage],
  ] as const) {
    test(`${name} renders its topic tabs section unchanged`, () => {
      const document = new Window().document;
      document.body.innerHTML = renderToStaticMarkup(<Page />);
      const sections = document.querySelectorAll('section#how-it-works');
      expect(sections.length).toBe(1);
      expect(sections[0].outerHTML).toMatchSnapshot();
    });
  }
});

// The seven solution pages and the desktop surface page pin the hero shell
// the kit owns (PageHero and the rail band): the section id, the h1, the
// sub, the CTA row, the band, the caption, and the walkthrough's ids and
// aria wiring. Projections, not raw HTML: the shell's wrapper divs are
// internals a dedupe may re-nest; everything a reader depends on is pinned.
// The framework and sovereign heroes are characterized byte for byte in
// `hero-solutions.test.tsx`; this projection does not repeat them.
const SOLUTION_HERO_PAGES = [
  ['compliance', CompliancePage],
  ['enterprise', EnterprisePage],
  ['multiplayer', MultiplayerPage],
  ['self-hosted', SelfHostedPage],
  ['desktop', DesktopPage],
] as const;

function projectHero(html: string) {
  const document = new Window().document;
  document.body.innerHTML = html;
  const hero = document.querySelector('section#hero');
  if (!hero) throw new Error('the page renders no section#hero');
  const band = hero.querySelector('.kx-rail-fade');
  const h1 = hero.querySelector('h1');
  if (!band || !h1) throw new Error('the hero renders no canonical shell');
  const inner = band.firstElementChild;
  const caption = inner?.lastElementChild;
  return {
    h1Class: h1.className,
    h1Text: h1.textContent,
    subClass: h1.nextElementSibling?.className ?? null,
    subText: h1.nextElementSibling?.textContent ?? null,
    cta: [...hero.querySelectorAll('a, button')]
      .filter((node) => !band.contains(node))
      .map((node) => [node.tagName.toLowerCase(), node.textContent, node.getAttribute('href')]),
    bandClass: band.className,
    bandInnerChildren: inner
      ? [...inner.children].map((child) => ({ tag: child.tagName.toLowerCase(), class: child.className }))
      : [],
    captionClass: caption?.tagName === 'P' ? caption.className : null,
    captionText: caption?.textContent ?? null,
    ids: [...hero.querySelectorAll('[id]')].map((node) => [
      node.id,
      node.getAttribute('role'),
      node.getAttribute('aria-labelledby'),
    ]),
    windows: [...document.querySelectorAll('span.font-mono.truncate')].map((title) => ({
      title: title.textContent,
      barClass: title.parentElement?.className ?? null,
    })),
    terminals: projectTerminals(html),
  };
}

function projectTerminals(html: string) {
  const document = new Window().document;
  document.body.innerHTML = html;
  const line = (pre: HTMLPreElement, pick: (s: HappyElement) => boolean) =>
    [...pre.querySelectorAll('span')].find(pick)?.className ?? null;
  return [...document.querySelectorAll('pre')].map((pre) => ({
    class: pre.className,
    okLineClass:
      line(pre, (s) => s.firstElementChild?.classList.contains('text-kortix-green') === true) ?? null,
    cmdLineClass: line(pre, (s) => s.firstElementChild?.textContent === '$ '),
    commentLineClass: line(pre, (s) => !s.firstElementChild && (s.textContent?.startsWith('#') ?? false)),
  }));
}

describe('shipped solution hero composition', () => {
  for (const [name, Page] of SOLUTION_HERO_PAGES) {
    test(`${name} keeps its hero shell, band, links and walkthrough wiring`, () => {
      expect(projectHero(renderToStaticMarkup(<Page />))).toMatchSnapshot();
    });
  }

  test('the topic-panel terminals keep their line rendering', () => {
    expect({
      selfHosted: projectTerminals(renderToStaticMarkup(<SelfHostedPanels.updates />)),
      sovereign: projectTerminals(renderToStaticMarkup(<SovereignPanels.install />)),
    }).toMatchSnapshot();
  });
});
