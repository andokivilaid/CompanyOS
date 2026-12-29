'use client';

import { imagePathProps } from '../lib/image-path';
import { CopyableTable } from './copyable-table';
import { appLink } from './app-links';
import { AppLinkHoverCard } from './app-link-hover-card';
import { ArtifactLink, isArtifactLink } from './artifact-link';
import { ChangeRequestLink, isChangeRequestLink } from './change-request-link';
import { REQUEST_LINK_CLASS, SESSION_LINK_CLASS, SessionLink, WorkLinks, isSessionLink } from './session-link';
import { Github } from '../internal/icons/github';
import { GitPullRequestIcon, SlackLogoIcon } from '@phosphor-icons/react';
import { LinearMark, FigmaMark, NotionMark, GoogleDocsMark, GoogleSheetsMark, GoogleSlidesMark } from './app-link-icons';

import { isProxiableLocalhostUrl, toSandboxAbsolutePath } from '@kortix/sdk';

import { useTranslations } from '../i18n';

import { ClickablePath, wrapChildrenWithPaths } from '../internal/components/clickable-path';
import { MarkdownCode } from './code';
import { closeOpenGenuiFence, openGenuiFence, separateGenuiClosers, type OpenGenuiFence } from './code/genui-fence';
import { parseFileLinkHref, remarkWorkspaceFileLinks } from './file-links';
import { InsideLinkContext } from './code/inside-link-context';
import {
  isKatexClassName,
  katexRehypePlugins,
  katexRehypePluginsNoRaw,
  katexRemarkPlugins,
  normalizeClassName,
} from './katex-markdown';
import {
  markdownPolicy,
  type MarkdownPolicy,
  type MarkdownTrust,
  type MarkdownVariant,
} from './markdown-policy';
import { MarkdownOrderedList } from './ordered-list';
import type { PluggableList } from 'unified';
import {
  extractLinkReferenceDefinitions,
  findSettledStreamingSplit,
  hasFootnoteDefinition,
  hasLinkReferenceDefinition,
  isInternalUrl,
  isStreamingLinkPlaceholder,
  prepareMarkdownSource,
  remoteImageHost,
  sameOriginAppPath,
  shouldUseNextLink,
} from './unified-markdown-utils';
import { remarkSetupLinkBlocks } from './setup-link-blocks';
import { remarkSoftBreaks } from './soft-breaks';
import {
  rehypeStreamWords,
  STREAM_WORD_CLASS,
  StreamFadeGateContext,
  StreamWord,
  createStreamFadeGate,
} from './stream-words';
import { SetupLinkButton, SetupLinkInlineContext } from './setup-links/setup-link-button';
import { parsePendingSetupLinkHref, parseSetupLinkHref } from './setup-links/util';
import { Button } from '../primitives/button';
import { Checkbox } from '../primitives/checkbox';
import { useSandboxProxy } from '../internal/hooks/use-sandbox-proxy';
import { useOpenPreviewLink } from '../internal/hooks/use-open-preview-link';
import { cn } from '../lib/utils';
import { ImageIcon } from '@phosphor-icons/react';
import { useUiLink, useUiRouter } from '../providers/ui-provider';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Block, parseMarkdownIntoBlocks, Streamdown, type StreamdownProps } from 'streamdown';

function SlackMark({ className }: { className?: string }) {
  return <SlackLogoIcon weight="fill" className={className} />;
}

// Every link in prose reads as a link at rest: a hairline underline in the
// link's own ink, full strength on hover. `text-decoration` reaches inline
// descendants only, so a label that wraps keeps its underline on every line,
// and an app link's mark (inline-block) stays clear of it.
const LINK_UNDERLINE =
  'underline decoration-current/40 decoration-[1px] underline-offset-[3px] transition-colors hover:decoration-current';

const LINK_CLASS = cn(
  'font-medium text-kortix-blue',
  LINK_UNDERLINE,
  '[overflow-wrap:anywhere]',
);

// The app mark is inline-block, so the underline skips it, and its color stays
// fixed. Hover or focus opens the app link card (`AppLinkHoverCard`).
const APP_LINK_CLASS = cn(
  'font-medium text-kortix-blue',
  LINK_UNDERLINE,
  '[overflow-wrap:anywhere]',
);

const TEXT_WRAPPER_TAGS = new Set(['strong', 'em', 'b', 'i', 'del', 's']);

/** The first user-perceived character: a flag or a vowel sign stays whole. */
function firstGrapheme(text: string): string | undefined {
  if (typeof Intl.Segmenter === 'function') {
    return new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      .segment(text)[Symbol.iterator]().next().value?.segment;
  }
  return Array.from(text)[0];
}

/**
 * Splits a link label after its first character: `"PR #123"` → `["P", "R #123"]`.
 * A text wrapper (a stream-word span, `**bold**`) is copied around each half,
 * so the label renders the same while it streams and after. Any other element
 * (inline code) stays whole and keeps its own wrapping. There is no break
 * opportunity between the halves: whole words still wrap together, and the
 * rest still breaks anywhere. Returns null when the label opens with no text.
 */
function splitLeadingChar(label: React.ReactNode): [React.ReactNode, React.ReactNode] | null {
  const [first, ...others] = React.Children.toArray(label);
  let lead: React.ReactNode;
  let tail: React.ReactNode;
  if (typeof first === 'string' || typeof first === 'number') {
    const text = String(first);
    const char = firstGrapheme(text);
    if (!char) return null;
    lead = char;
    tail = text.slice(char.length);
  } else if (React.isValidElement<{ children?: React.ReactNode; className?: string; node?: { tagName?: string } }>(first)) {
    const tag = typeof first.type === 'string' ? first.type : first.props.node?.tagName;
    if (first.props.className === STREAM_WORD_CLASS || (tag && TEXT_WRAPPER_TAGS.has(tag))) {
      const inner = splitLeadingChar(first.props.children);
      if (!inner) return null;
      lead = React.cloneElement(first, { key: 'lead' }, inner[0]);
      tail = React.cloneElement(first, { key: 'tail' }, inner[1]);
    } else {
      lead = <span key="lead" className="whitespace-normal">{first}</span>;
      tail = null;
    }
  } else {
    return null;
  }
  return [lead, <>{tail}{others}</>];
}

function handleHashClick(e: React.MouseEvent<HTMLAnchorElement>, href: string) {
  if (!href.startsWith('#')) return;
  e.preventDefault();
  document.getElementById(href.slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/**
 * What a renderer needs from the message it sits in. It arrives by context,
 * not by closure, so `MARKDOWN_COMPONENTS` can be module-level.
 */
interface MarkdownRenderContextValue {
  isStreaming: boolean;
  proxy: (url: string | undefined) => string | undefined;
  policy: Readonly<MarkdownPolicy>;
  trust: MarkdownTrust;
  variant: MarkdownVariant;
  /** ```openui fences render as generative UI (see `UnifiedMarkdownProps.genui`). */
  genui: boolean;
}

const MarkdownRenderContext = React.createContext<MarkdownRenderContextValue>({
  isStreaming: false,
  proxy: (url) => url,
  policy: markdownPolicy('untrusted'),
  trust: 'untrusted',
  variant: 'message',
  genui: false,
});

/** Only streaming word wrappers are transparent; formatting remains custom content. */
function bareLinkText(children: React.ReactNode): string | null {
  let text = '';
  for (const child of React.Children.toArray(children)) {
    if (typeof child === 'string') { text += child; continue; }
    if (!React.isValidElement<{ className?: string; children?: React.ReactNode }>(child) ||
        child.props.className !== STREAM_WORD_CLASS) return null;
    const word = bareLinkText(child.props.children);
    if (word === null) return null;
    text += word;
  }
  return text;
}

export function MarkdownLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  const { variant } = useContext(MarkdownRenderContext);
  if (variant !== 'document' && href && isArtifactLink(href)) {
    return <ArtifactLink href={href} raw={bareLinkText(children) === href}>
      {(label, lead) => (
        <PlainMarkdownLink href={href} lead={lead}>
          {label ?? children}
        </PlainMarkdownLink>
      )}
    </ArtifactLink>;
  }
  // Before the session link: a change request's link is its session's address with the request on it.
  if (variant !== 'document' && href && isChangeRequestLink(href)) {
    return <ChangeRequestLink href={href} raw={bareLinkText(children) === href}>
      {(label, lead) => (
        <PlainMarkdownLink href={href} lead={lead} linkClass={lead === undefined ? undefined : REQUEST_LINK_CLASS}>
          {label ?? children}
        </PlainMarkdownLink>
      )}
    </ChangeRequestLink>;
  }
  if (variant !== 'document' && href && isSessionLink(href)) {
    return <SessionLink href={href} raw={bareLinkText(children) === href} text={bareLinkText(children)}>
      {(label, lead) => (
        <PlainMarkdownLink href={href} lead={lead} linkClass={lead === undefined ? undefined : SESSION_LINK_CLASS}>
          {label ?? children}
        </PlainMarkdownLink>
      )}
    </SessionLink>;
  }
  if (variant !== 'document' && href && appLink(href)?.kind === 'pullRequest') {
    return <WorkLinks>
      {(on) => <PlainMarkdownLink href={href} request={on} linkClass={on ? REQUEST_LINK_CLASS : undefined}>{children}</PlainMarkdownLink>}
    </WorkLinks>;
  }
  return <PlainMarkdownLink href={href}>{children}</PlainMarkdownLink>;
}

function PlainMarkdownLink({
  href,
  children,
  lead,
  linkClass,
  request = false,
  ...anchorProps
}: {
  href?: string;
  children?: React.ReactNode;
  /** A Kortix mark before the label (an artifact's kind glyph): an app link's shape. `null` keeps its slot empty. */
  lead?: React.ReactNode;
  /** The anchor's class in place of the link ink (a session link). */
  linkClass?: string;
  /** A pull request wears the request glyph, not its host's mark: the one shape for a request in a reply. */
  request?: boolean;
} & React.ComponentPropsWithRef<'a'>) {
  const tAppLink = useTranslations('markdownAppLinks');
  const Link = useUiLink();
  const router = useUiRouter();
  const { proxy, policy, variant } = useContext(MarkdownRenderContext);
  const openPreview = useOpenPreviewLink();
  // Only agent content may turn a setup link into the in-app card. From any
  // other writer it stays a plain link to the same page.
  const setupLink = policy.setupLinks ? parseSetupLinkHref(href) : null;
  if (setupLink) {
    return (
      <SetupLinkButton kind={setupLink.kind} token={setupLink.token}>
        {children}
      </SetupLinkButton>
    );
  }

  // A setup link whose URL is still streaming: the card it will
  // become, with nothing to click yet (see `holdPendingSetupLink`).
  const pendingSetupLink = policy.setupLinks
    ? parsePendingSetupLinkHref(href)
    : null;
  if (pendingSetupLink) {
    return (
      <SetupLinkButton kind={pendingSetupLink} token={null}>
        {children}
      </SetupLinkButton>
    );
  }

  // A file in the session's workspace opens the file preview, the same
  // as a path in prose (see `remarkWorkspaceFileLinks`).
  const decodedFilePath = policy.fileLinks ? parseFileLinkHref(href) : null;
  const filePath = policy.fileLinks
    ? parseFileLinkHref(href, variant === 'document')
    : null;
  if (decodedFilePath && !filePath) {
    return <span className={cn(LINK_CLASS, 'group')}>{children}</span>;
  }
  if (filePath) {
    return (
      <ClickablePath filePath={filePath} className={cn(LINK_CLASS, 'group')}>
        {children}
      </ClickablePath>
    );
  }

  // The URL is still streaming: show the label in link style, with
  // nothing to click until the real href arrives.
  if (isStreamingLinkPlaceholder(href)) {
    return <span className={cn(LINK_CLASS, 'group')}>{children}</span>;
  }

  const proxiedHref = proxy(href);
  if (!proxiedHref && href && isProxiableLocalhostUrl(href)) return <span className={linkClass ?? LINK_CLASS}>{children}</span>;
  const resolvedHref = proxiedHref ?? href ?? '#';
  const presentation = href === resolvedHref ? appLink(resolvedHref) : null;
  const Mark = presentation
    ? request ? GitPullRequestIcon : {
        github: Github,
        slack: SlackMark,
        linear: LinearMark,
        figma: FigmaMark,
        notion: NotionMark,
        google: presentation.kind === 'googleDoc' ? GoogleDocsMark : presentation.kind === 'googleSheet' ? GoogleSheetsMark : GoogleSlidesMark,
      }[presentation.app]
    : null;
  const plainText = bareLinkText(children);
  const compactLabel = presentation?.name ?? (presentation &&
    presentation.kind !== 'commit' && presentation.kind !== 'linearIssue'
      ? tAppLink(presentation.kind, { number: presentation.number ?? '' }) : '');
  const appName = presentation ? {
    github: 'GitHub', linear: 'Linear', slack: 'Slack', figma: 'Figma', notion: 'Notion', google: 'Google',
  }[presentation.app] : '';
  const labelNamesApp = plainText === href && !presentation?.name && presentation && ['slack', 'notion', 'figma', 'google'].includes(presentation.app);
  // A compact app link is the app mark plus a short label, never underlined.
  // The mark is 1em and sits at -0.15em: Roobert cap height is 0.7em, so the
  // mark centers on the cap height at every text size. A label built from an
  // identifier ("PR #123", "ENG-42", a commit) is short and never breaks. A title or
  // custom label (Notion and Figma allow 48 characters, CJK has no spaces) is
  // glued to the mark by its first character only, so the mark never ends a
  // line alone and the title still wraps inside the column.
  const label = plainText === href ? compactLabel : children;
  // Figma, Notion and GitHub account labels are titles; every other compact label is an
  // identifier, even when `appLink` stores it as `name` (ENG-42, a commit).
  // GitHub account and repo names (up to 39 and 140 characters) wrap like titles.
  const isTitle = presentation?.app === 'figma' || presentation?.app === 'notion' ||
    presentation?.kind === 'githubUser' || presentation?.kind === 'githubRepo';
  const split = plainText === href && !isTitle
    ? [label, null] as const
    : splitLeadingChar(label);
  const leadSplit = lead !== undefined && !(presentation && Mark) ? splitLeadingChar(children) : null;
  const linkContent = lead !== undefined && !(presentation && Mark) ? (
    // The mark is glued to the label's first character. A kind glyph's sheet is 14 of its 16
    // units: at 0.9em it is a touch taller than Roobert's 0.7em capitals, and at -0.1em its
    // centre sits on the capitals' centre, so it overhangs them by the same 0.04em at both ends.
    <>
      <span className="whitespace-nowrap">
        <span aria-hidden="true" className={cn('pointer-events-none', linkClass ? 'mr-[0.25em] inline-block size-[1.1em] align-[-0.2em]' : 'mr-[0.3em] inline-block size-[0.9em] align-[-0.1em]')}>
          {lead}
        </span>
        {leadSplit ? leadSplit[0] : null}
      </span>
      {leadSplit ? leadSplit[1] : children}
    </>
  ) : presentation && Mark ? (
    <>
      <span className="whitespace-nowrap">
        <span aria-hidden="true" className={cn('text-muted-foreground pointer-events-none', request ? 'mr-[0.25em] inline-block size-[1.1em] align-[-0.2em]' : 'mr-1 inline-block size-[1em] align-[-0.15em]')}>
          <Mark className="block size-full" />
        </span>
        {!labelNamesApp && <span className="sr-only">{appName}: </span>}
        {split ? split[0] : null}
      </span>
      {split ? split[1] : label}
    </>
  ) : children;
  const anchorClass = linkClass ?? ((presentation && Mark) || lead !== undefined ? APP_LINK_CLASS : LINK_CLASS);
  const isHash = resolvedHref.startsWith('#');
  const isExternal = !isInternalUrl(resolvedHref);
  // A sandbox address under a host preview resolver: the proxied href would
  // land on the host's own origin, so the click opens the host's URL.
  // An app link opens its card on hover and focus. The card's trigger merges
  // into the anchor below, so href, target, rel and onClick stay as they are.
  const withCard = (anchor: React.ReactElement) =>
    presentation && Mark ? (
      <AppLinkHoverCard href={resolvedHref} link={presentation} Mark={Mark}>
        {anchor}
      </AppLinkHoverCard>
    ) : (
      anchor
    );
  if (openPreview && href && resolvedHref !== href) {
    return withCard(
      <a
        {...anchorProps}
        href={resolvedHref}
        className={anchorClass}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => openPreview(e, href, resolvedHref)}
      >
        <InsideLinkContext.Provider value={true}>
          {linkContent}
        </InsideLinkContext.Provider>
      </a>
    );
  }

  // Markdown can contain arbitrary same-origin absolute URLs. Next.js
  // treats those as app routes and prefetches them, including typos such
  // as `/legal/terms.`. Only trusted root-relative/hash paths belong in
  // the app router; every other href stays a plain anchor.
  // An absolute URL on this app's own origin (an agent writes
  // `https://kortix.com/workspaces/…`) navigates in place through the app
  // router on a plain click. Decided at click time, so the server markup and
  // the prefetcher never see it; a modified click keeps the native new tab.
  if (!shouldUseNextLink(resolvedHref)) {
    return withCard(
      <a
        {...anchorProps}
        href={resolvedHref}
        className={anchorClass}
        {...(isExternal && !isHash ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        onClick={(e) => {
          if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          const appPath = sameOriginAppPath(resolvedHref);
          if (!appPath) return;
          e.preventDefault();
          router.push(appPath);
        }}
      >
        <InsideLinkContext.Provider value={true}>
          {linkContent}
        </InsideLinkContext.Provider>
      </a>
    );
  }

  return withCard(
    <Link
      {...anchorProps}
      href={resolvedHref}
      onClick={isHash ? (e) => handleHashClick(e, resolvedHref) : undefined}
      className={anchorClass}
      {...(isExternal && !isHash ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
    >
      <InsideLinkContext.Provider value={true}>
        {linkContent}
      </InsideLinkContext.Provider>
    </Link>
  );
}

/**
 * Resolves an image address the way `MarkdownImage` does: through the sandbox proxy, and `blocked` while the
 * policy holds a remote image back until a click.
 */
export function useMarkdownImage(): (src: string) => { src: string | null; blocked: boolean } {
  const { proxy, policy } = useContext(MarkdownRenderContext);
  return (src) => {
    const proxied = proxy(src);
    if (!proxied && isProxiableLocalhostUrl(src)) return { src: null, blocked: true };
    const resolved = proxied ?? src;
    return { src: resolved, blocked: policy.remoteImages === 'click-to-load' && Boolean(remoteImageHost(src, resolved)) };
  };
}

/**
 * `flush`: no vertical margin, for an image inside a generative UI block that spaces its own children.
 * `compact`: the click-to-load placeholder is an icon-only button that fills its box, for a small thumbnail
 * whose box would clip the labelled button.
 */
export function MarkdownImage({
  src,
  alt,
  flush = false,
  compact = false,
  onError,
}: {
  src?: string;
  alt?: string;
  flush?: boolean;
  compact?: boolean;
  /** The image failed to load: a host can drop its frame or show a fallback. */
  onError?: () => void;
}) {
  const { proxy, policy } = useContext(MarkdownRenderContext);
  const tHardcodedUi = useTranslations('hardcodedUi');
  const [loadRequested, setLoadRequested] = useState(false);
  if (!src) return null;
  const proxiedSrc = proxy(src);
  if (!proxiedSrc && isProxiableLocalhostUrl(src)) return null;
  const resolvedSrc = proxiedSrc ?? src;
  const remoteHost = remoteImageHost(src, resolvedSrc);
  if (policy.remoteImages === 'click-to-load' && remoteHost && !loadRequested) {
    const label = tHardcodedUi('componentsMarkdownUnifiedMarkdown.loadRemoteImage', { host: remoteHost });
    if (compact) {
      return (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          title={label}
          aria-label={label}
          onClick={() => setLoadRequested(true)}
          className="text-muted-foreground size-full"
        >
          <ImageIcon className="size-4" />
        </Button>
      );
    }
    return (
      <Button
        type="button"
        variant="outline"
        title={alt || undefined}
        onClick={() => setLoadRequested(true)}
        className="text-muted-foreground max-w-full"
      >
        <ImageIcon className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
      </Button>
    );
  }
  return (
    <span {...imagePathProps(src)} className={cn('block', !flush && 'my-5')}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={resolvedSrc}
        alt={alt || ''}
        loading="lazy"
        onError={onError}
        className="h-auto max-w-full rounded-xl outline outline-1 -outline-offset-1 outline-border"
      />
    </span>
  );
}

/**
 * Every renderer the markdown uses, defined once for the module.
 *
 * The identities never change, and that is load-bearing. Each function here is
 * an element TYPE to React. This map used to be rebuilt whenever `isStreaming`
 * or the sandbox proxy changed, which changed every type in the message at
 * once, so React remounted all of it: at the end of every turn an open
 * setup-link modal closed and its connect poll stopped, and code blocks and
 * diagrams rendered again. Values that change arrive through
 * `MarkdownRenderContext` instead. The stable map also lets Streamdown's
 * per-block memo skip every block the new text did not touch.
 */
const MarkdownParagraph = ({ children }: { children?: React.ReactNode }) => (
  <div className="text-foreground my-4 leading-relaxed font-medium [overflow-wrap:anywhere] first:mt-0 last:mb-0 [&:has(img)]:my-0">
    {wrapChildrenWithPaths(children)}
  </div>
);

/**
 * Wrap children of `li` / `blockquote` with clickable paths while skipping
 * nested `p` / `ul` / `ol` elements that already run path detection themselves.
 * Prevents double-traversing loose list items and blockquotes.
 */
function wrapContainerChildrenWithPaths(children: React.ReactNode): React.ReactNode {
  if (children == null || typeof children === 'boolean' || typeof children === 'number') {
    return children;
  }
  if (typeof children === 'string') {
    return wrapChildrenWithPaths(children);
  }
  if (React.isValidElement(children)) {
    const el = children as React.ReactElement<{ node?: { tagName?: string } }>;
    const tag = typeof el.type === 'string' ? el.type : el.props?.node?.tagName;
    if (el.type === MarkdownParagraph || tag === 'p' || tag === 'ul' || tag === 'ol') {
      return children;
    }
    return wrapChildrenWithPaths(children);
  }
  if (Array.isArray(children)) {
    let out: React.ReactNode[] | null = null;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const next = wrapContainerChildrenWithPaths(child);
      if (next !== child) {
        if (!out) out = children.slice(0, i);
        out.push(next);
      } else if (out) {
        out.push(child);
      }
    }
    return out ?? children;
  }
  return wrapChildrenWithPaths(children);
}

const MARKDOWN_COMPONENTS = {
  // Headings — graduated hierarchy bounded by text-base (h6) → text-xl (h1).
  // Only 3 named sizes live in that range, so deeper levels step down via
  // weight, colour, and top-margin instead.
  h1: ({ children }: { children?: React.ReactNode }) => (
    <h1 className="text-foreground mt-10 mb-4 text-xl font-semibold first:mt-0">{children}</h1>
  ),
  h2: ({ children }: { children?: React.ReactNode }) => (
    <h2 className="text-foreground mt-8 mb-3 text-xl font-semibold first:mt-0">{children}</h2>
  ),
  h3: ({ children }: { children?: React.ReactNode }) => (
    <h3 className="text-foreground mt-6 mb-2 text-lg font-semibold first:mt-0">{children}</h3>
  ),
  h4: ({ children }: { children?: React.ReactNode }) => (
    <h4 className="text-foreground mt-6 mb-2 text-lg font-semibold first:mt-0">{children}</h4>
  ),
  h5: ({ children }: { children?: React.ReactNode }) => (
    <h5 className="text-foreground mt-4 mb-1 text-base font-semibold first:mt-0">{children}</h5>
  ),
  h6: ({ children }: { children?: React.ReactNode }) => (
    <h6 className="text-foreground mt-4 mb-1 text-base font-semibold tracking-wide first:mt-0">
      {children}
    </h6>
  ),

  p: MarkdownParagraph,

  ul: ({ children }: { children?: React.ReactNode }) => (
    <ul className="marker:text-muted-foreground my-4 list-outside list-disc space-y-1 pl-6 first:mt-0 last:mb-0 [&_p]:mb-2 [&_p]:last:mb-0">
      {children}
    </ul>
  ),
  ol: MarkdownOrderedList,
  // A setup link still inside a list or table is part of a sentence or a row of
  // data (`liftSetupLinkBlocks` lifted the ones that were not), so it renders
  // as an inline chip rather than a full-width card.
  li: ({ children }: { children?: React.ReactNode }) => (
    <li className="text-foreground leading-relaxed font-medium [overflow-wrap:anywhere]">
      <SetupLinkInlineContext.Provider value={true}>
        {wrapContainerChildrenWithPaths(children)}
      </SetupLinkInlineContext.Provider>
    </li>
  ),

  // Links — brand-blue, routed through next/link. Setup links open an in-app modal.
  a: MarkdownLink,

  // Every fence kind and inline code resolve in one shared place; see
  // packages/ui/src/markdown/code.
  code: function MarkdownCodeRenderer(props: { children?: React.ReactNode; className?: string }) {
    const { isStreaming, policy, trust, variant, genui } = useContext(MarkdownRenderContext);
    return (
      <MarkdownCode
        {...props}
        isStreaming={isStreaming}
        setupLinks={policy.setupLinks}
        trust={trust}
        variant={variant}
        genui={genui}
      />
    );
  },
  // `code` returns the fully-styled block; collapse the default `<pre>` wrapper.
  pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,

  blockquote: ({ children }: { children?: React.ReactNode }) => (
    <blockquote className="border-border text-muted-foreground my-5 border-l-2 pl-6 italic [&>p]:my-2">
      {wrapContainerChildrenWithPaths(children)}
    </blockquote>
  ),

  hr: () => <hr className="border-border my-6 h-px border-0 border-t" />,

  table: ({ children }: { children?: React.ReactNode }) => (
    <CopyableTable>
      <div className="kx-md-table border-border overflow-x-auto rounded-lg border">
        <table className="!m-0 w-full text-sm">{children}</table>
      </div>
    </CopyableTable>
  ),
  thead: ({ children }: { children?: React.ReactNode }) => (
    <thead className="border-border bg-muted border-b">{children}</thead>
  ),
  tbody: ({ children }: { children?: React.ReactNode }) => (
    <tbody className="divide-border divide-y">{children}</tbody>
  ),
  tr: ({ children }: { children?: React.ReactNode }) => <tr>{children}</tr>,
  // cn() is twMerge: the last same-group class wins. Static classes go
  // last here so an incoming className can't strip whitespace-nowrap/break-normal.
  th: ({
    children,
    className: thClassName,
    node: _node,
    ...props
  }: React.ThHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
    <th
      className={cn(
        thClassName,
        'text-foreground px-4 py-2 text-left font-semibold break-normal whitespace-nowrap',
      )}
      {...props}
    >
      {children}
    </th>
  ),
  td: ({
    children,
    className: tdClassName,
    node: _node,
    ...props
  }: React.TdHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
    <td
      className={cn(tdClassName, 'text-foreground px-4 py-2 text-left font-normal break-normal')}
      {...props}
    >
      <SetupLinkInlineContext.Provider value={true}>
        {wrapChildrenWithPaths(children)}
      </SetupLinkInlineContext.Provider>
    </td>
  ),

  img: MarkdownImage,

  strong: ({ children }: { children?: React.ReactNode }) => (
    <strong className="text-foreground font-semibold">{children}</strong>
  ),
  em: ({ children }: { children?: React.ReactNode }) => (
    <em className="text-foreground italic">{children}</em>
  ),
  del: ({ children }: { children?: React.ReactNode }) => (
    <del className="text-muted-foreground decoration-muted-foreground/50 line-through">
      {children}
    </del>
  ),

  // GFM task-list checkbox.
  // Read-only: the control is shown, never toggled.
  input: ({ checked }: React.InputHTMLAttributes<HTMLInputElement> & { node?: unknown }) => (
    <Checkbox
      checked={!!checked}
      tabIndex={-1}
      aria-readonly
      className="pointer-events-none relative -top-px mr-1.5 inline-flex size-[14px] rounded-sm align-middle [&_svg]:size-[10px]"
    />
  ),

  // Raw HTML passthrough (GFM) — leave KaTeX-owned nodes untouched.
  div: ({
    children,
    style,
    className: divClassName,
    node: _node,
    ...props
  }: React.HTMLAttributes<HTMLDivElement> & { node?: unknown }) => {
    if (isKatexClassName(divClassName)) {
      return (
        <div
          className={normalizeClassName(divClassName)}
          style={style as React.CSSProperties}
          {...props}
        >
          {children}
        </div>
      );
    }
    return (
      <div
        className={cn('text-foreground text-sm', divClassName)}
        style={style as React.CSSProperties}
        {...props}
      >
        {children}
      </div>
    );
  },
  span: ({
    children,
    style,
    className: spanClassName,
    node: _node,
    ...props
  }: React.HTMLAttributes<HTMLSpanElement> & { node?: unknown }) => {
    // A streamed word (see `rehypeStreamWords`): it inherits its parent's
    // colour, so it must not take the `text-foreground` below.
    if (spanClassName === STREAM_WORD_CLASS) {
      return <StreamWord>{children}</StreamWord>;
    }
    if (isKatexClassName(spanClassName)) {
      return (
        <span
          className={normalizeClassName(spanClassName)}
          style={style as React.CSSProperties}
          {...props}
        >
          {children}
        </span>
      );
    }
    return (
      <span
        className={cn('text-foreground', spanClassName)}
        style={style as React.CSSProperties}
        {...props}
      >
        {children}
      </span>
    );
  },
};

const NON_FOOTNOTE_DEF_BLOCK_RE = /^(?: {0,3}\[(?!\^)[^\]\n]{1,999}\]:[ \t]*\S.*(?:\n|$))+$/;

/**
 * Streamdown's block split, preserving block-level memoization even when a
 * message defines reference-style links (`[1]: https://…`): definitions are
 * extracted once and appended only to blocks that contain `[` (so reference
 * links still resolve without collapsing the whole message into one block).
 * GFM footnotes (`[^1]: …`) stay one block so footnotes share one footer list.
 */
function parseMarkdownBlocks(markdown: string): string[] {
  if (hasFootnoteDefinition(markdown)) return [markdown];
  const blocks = parseMarkdownIntoBlocks(markdown);
  if (blocks.length <= 1 || !hasLinkReferenceDefinition(markdown)) return blocks;
  const defs = extractLinkReferenceDefinitions(markdown);
  if (!defs) return blocks;
  return blocks.map((block) => {
    if (!block.includes('[')) return block;
    if (NON_FOOTNOTE_DEF_BLOCK_RE.test(block.trim())) return block;
    return `${block}\n\n${defs}`;
  });
}

type StreamdownBlockProps = React.ComponentProps<typeof Block> & {
  activeBlockIndex?: number;
  streamingRehypePlugins?: PluggableList;
};

/**
 * Per-block wrapper that applies `STREAMING_REHYPE_PLUGINS` (`rehypeStreamWords`)
 * and `shouldParseIncompleteMarkdown` ONLY to the active trailing streaming block.
 * Every earlier settled block keeps settled `rehypePlugins` for its whole life,
 * so flipping `isStreaming: true -> false` transitions only the single final
 * block instead of tearing down and re-rendering the entire reply.
 */
const StreamingAwareBlock = React.memo<StreamdownBlockProps>(
  function StreamingAwareBlock({
    activeBlockIndex = -1,
    streamingRehypePlugins,
    rehypePlugins,
    shouldParseIncompleteMarkdown: _ignored,
    index,
    ...rest
  }) {
    const isActive = index === activeBlockIndex;
    return (
      <Block
        {...rest}
        index={index}
        rehypePlugins={isActive && streamingRehypePlugins ? streamingRehypePlugins : rehypePlugins}
        shouldParseIncompleteMarkdown={isActive}
      />
    );
  },
  (prev, next) => {
    const prevActive = prev.index === prev.activeBlockIndex;
    const nextActive = next.index === next.activeBlockIndex;
    if (
      prevActive !== nextActive ||
      prev.content !== next.content ||
      prev.index !== next.index ||
      prev.rehypePlugins !== next.rehypePlugins ||
      prev.remarkPlugins !== next.remarkPlugins ||
      prev.components !== next.components ||
      (nextActive && prev.streamingRehypePlugins !== next.streamingRehypePlugins)
    ) {
      return false;
    }
    return true;
  },
);
StreamingAwareBlock.displayName = 'StreamingAwareBlock';

interface StreamPrefixCache {
  rawPrefix: string;
  preparedPrefix: string;
  settledBlocks: string[];
}

export interface UnifiedMarkdownProps {
  content: string;
  /**
   * Who wrote `content`. Decides whether embedded HTML is parsed, whether
   * remote images load, and whether setup links become in-app cards. See
   * `MarkdownTrust`.
   */
  trust: MarkdownTrust;
  /** `document` for a markdown file: embedded HTML is not parsed. Defaults to `message`. */
  variant?: MarkdownVariant;
  /**
   * `variant="document"` only: the path of the file being rendered. A
   * document's relative links are relative to its directory, so with a known
   * location agent documents resolve and open them (see
   * `remarkWorkspaceFileLinks`); without one they stay blocked. Untrusted
   * content never gets file links.
   */
  documentPath?: string;
  className?: string;
  isStreaming?: boolean;
  /**
   * Render ```openui fences as generative UI. Only session transcript assistant text sets it
   * (the transcript and the share view); everywhere else such a fence is an ordinary code block.
   */
  genui?: boolean;
  /**
   * Optional precomputed open generative UI fence from `ThrottledMarkdown` so
   * streaming ticks never scan the full reply for `openui` fences twice.
   */
  precomputedGenuiOpen?: OpenGenuiFence | null;
  /**
   * `chat`: every single newline is a line break, as chat text is written
   * (one item per line stays one per line). Only chat transcript text sets it
   * (assistant replies, peer messages). The default, `commonmark`, joins
   * wrapped lines, as a README or a scraped page expects. Ignored for
   * `variant="document"`.
   */
  lineBreaks?: 'commonmark' | 'chat';
}

/**
 * Agent content only: the setup-link lift depends on `policy.setupLinks`, the
 * same gate that turns a setup link into a card. Module-level so the array is
 * stable across renders (see the `rehypePlugins` note below).
 */
const REMARK_PLUGINS_WITH_SETUP_LINKS = [...katexRemarkPlugins, remarkSetupLinkBlocks];
const REMARK_PLUGINS_WITH_FILE_LINKS = [...REMARK_PLUGINS_WITH_SETUP_LINKS, remarkWorkspaceFileLinks];
// Chat text keeps every line the author wrote (one `\n` = one line break,
// `lineBreaks="chat"`). Everything else stays strict CommonMark. Module-level
// so no render builds a new array.
const MESSAGE_REMARK_PLUGINS = [...katexRemarkPlugins, remarkSoftBreaks];
const MESSAGE_REMARK_PLUGINS_WITH_SETUP_LINKS = [...REMARK_PLUGINS_WITH_SETUP_LINKS, remarkSoftBreaks];
const MESSAGE_REMARK_PLUGINS_WITH_FILE_LINKS = [...REMARK_PLUGINS_WITH_FILE_LINKS, remarkSoftBreaks];
// Last, so the words it wraps are the final, sanitized text.
const STREAMING_REHYPE_PLUGINS = [...katexRehypePlugins, rehypeStreamWords];
const STREAMING_REHYPE_PLUGINS_NO_RAW = [...katexRehypePluginsNoRaw, rehypeStreamWords];

// Single source of truth for markdown rendering across the app — clean, minimal,
// readable in both themes.
export const UnifiedMarkdown = React.memo<UnifiedMarkdownProps>(
  ({
    content,
    trust,
    variant = 'message',
    className,
    isStreaming = false,
    documentPath,
    genui = false,
    precomputedGenuiOpen,
    lineBreaks = 'commonmark',
  }) => {
    const tHardcodedUi = useTranslations('hardcodedUi');
    const { proxyUrl } = useSandboxProxy();
    const proxy = useCallback((url: string | undefined) => proxyUrl(url), [proxyUrl]);
    const policy = markdownPolicy(trust, variant);
    // A document's file links turn on once its location is known, under the
    // same trust gate as messages (`markdownPolicy(trust, 'message')`), so
    // untrusted documents never link files. `workspaceFileLinkPath` resolves
    // relative links against the document's directory and keeps traversal
    // inside the sandbox roots.
    const effectivePolicy = useMemo(() => {
      if (variant !== 'document' || !documentPath) return policy;
      if (!markdownPolicy(trust, 'message').fileLinks) return policy;
      return { ...policy, fileLinks: true };
    }, [policy, trust, variant, documentPath]);
    const documentBaseDir = useMemo(() => {
      if (variant !== 'document' || !documentPath || !effectivePolicy.fileLinks) return undefined;
      const file = toSandboxAbsolutePath(documentPath);
      const cut = file.lastIndexOf('/');
      return cut > 0 ? file.slice(0, cut) : undefined;
    }, [variant, documentPath, effectivePolicy.fileLinks]);
    const remarkPlugins = useMemo<PluggableList>(() => {
      if (documentBaseDir) {
        return [...REMARK_PLUGINS_WITH_SETUP_LINKS, [remarkWorkspaceFileLinks, { baseDir: documentBaseDir }]];
      }
      if (variant === 'document' || lineBreaks !== 'chat') {
        return effectivePolicy.fileLinks
          ? REMARK_PLUGINS_WITH_FILE_LINKS
          : policy.setupLinks
            ? REMARK_PLUGINS_WITH_SETUP_LINKS
            : katexRemarkPlugins;
      }
      return effectivePolicy.fileLinks
        ? MESSAGE_REMARK_PLUGINS_WITH_FILE_LINKS
        : policy.setupLinks
          ? MESSAGE_REMARK_PLUGINS_WITH_SETUP_LINKS
          : MESSAGE_REMARK_PLUGINS;
    }, [documentBaseDir, effectivePolicy, policy.setupLinks, variant, lineBreaks]);

    // Streamdown renders streaming text block by block and settled text as one
    // document: two different React trees. Switching trees when the turn ends
    // remounts the whole message, the same loss as unstable renderer types
    // above. A message that mounts streaming keeps the block renderer for good;
    // one that mounts settled (history) is parsed as one document.
    const [streamedAtMount] = useState(isStreaming);
    // Text present at mount shows without the per-word fade (see `StreamFadeGate`).
    const [fadeGate] = useState(() => createStreamFadeGate(!isStreaming));

    const safeContent = typeof content === 'string' ? content : content ? String(content) : '';

    // A generative UI fence still open at the end streams (the model is writing it) or was cut
    // off. It is closed here, so nothing after it, such as Streamdown's completion of unfinished
    // markdown, lands inside the block, and its last line tells the block which of the two it is.
    // Fast-path skip when `openui` does not appear or `ThrottledMarkdown` already computed it.
    const source = useMemo(() => {
      if (!genui || precomputedGenuiOpen !== undefined || !/openui/i.test(safeContent)) {
        return safeContent;
      }
      return separateGenuiClosers(safeContent);
    }, [genui, precomputedGenuiOpen, safeContent]);
    const genuiOpen = useMemo(() => {
      if (!genui) return null;
      if (precomputedGenuiOpen !== undefined) return precomputedGenuiOpen;
      if (!/openui/i.test(source)) return null;
      return openGenuiFence(source);
    }, [genui, precomputedGenuiOpen, source]);
    const renderContext = useMemo(
      () => ({ isStreaming, proxy, policy: effectivePolicy, trust, variant, genui }),
      [isStreaming, proxy, effectivePolicy, trust, variant, genui],
    );

    // Incremental settled-block prefix cache for streaming messages: completed
    // blocks before the last safe `\n\n` boundary are prepared and lexed ONCE
    // so every 32ms tick only processes the small active tail (O(tail) instead
    // of O(L^2)).
    const streamCacheRef = useRef<StreamPrefixCache | null>(null);
    const { finalContent, precomputedBlocks } = useMemo(() => {
      if (!source) {
        streamCacheRef.current = null;
        return { finalContent: '', precomputedBlocks: null as string[] | null };
      }
      const useBlockMode = streamedAtMount || isStreaming;
      if (!useBlockMode) {
        streamCacheRef.current = null;
        const closed =
          genuiOpen && (genuiOpen.code !== null || isStreaming)
            ? closeOpenGenuiFence(source, genuiOpen, isStreaming ? 'streaming' : 'cut-off')
            : source;
        return {
          finalContent: prepareMarkdownSource(closed, isStreaming),
          precomputedBlocks: null as string[] | null,
        };
      }

      const prev = streamCacheRef.current;
      const canExtend =
        prev !== null &&
        source.startsWith(prev.rawPrefix) &&
        !hasLinkReferenceDefinition(source.slice(prev.rawPrefix.length)) &&
        !hasFootnoteDefinition(source.slice(prev.rawPrefix.length));

      if (canExtend && prev) {
        const newCut = findSettledStreamingSplit(source, prev.rawPrefix.length);
        let rawPrefix = prev.rawPrefix;
        let preparedPrefix = prev.preparedPrefix;
        let settledBlocks = prev.settledBlocks;
        if (newCut > rawPrefix.length) {
          const delta = source.slice(rawPrefix.length, newCut);
          const preparedDelta = prepareMarkdownSource(delta, false);
          const deltaBlocks = parseMarkdownIntoBlocks(preparedDelta);
          rawPrefix = source.slice(0, newCut);
          preparedPrefix = preparedPrefix + preparedDelta;
          settledBlocks = [...settledBlocks, ...deltaBlocks];
        }
        const tailRaw = source.slice(rawPrefix.length);
        const closedTail =
          genuiOpen && (genuiOpen.code !== null || isStreaming)
            ? closeOpenGenuiFence(tailRaw, genuiOpen, isStreaming ? 'streaming' : 'cut-off')
            : tailRaw;
        const preparedTail = prepareMarkdownSource(closedTail, isStreaming);
        const tailBlocks = preparedTail ? parseMarkdownIntoBlocks(preparedTail) : [];
        streamCacheRef.current = { rawPrefix, preparedPrefix, settledBlocks };
        return {
          finalContent: preparedPrefix + preparedTail,
          precomputedBlocks: [...settledBlocks, ...tailBlocks],
        };
      }

      // Fresh computation (first streaming tick, non-append edit, or message
      // with reference link/footnote definitions).
      if (!hasLinkReferenceDefinition(source) && !hasFootnoteDefinition(source)) {
        const cut = findSettledStreamingSplit(source, 0);
        if (cut > 0) {
          const rawPrefix = source.slice(0, cut);
          const preparedPrefix = prepareMarkdownSource(rawPrefix, false);
          const settledBlocks = parseMarkdownIntoBlocks(preparedPrefix);
          const tailRaw = source.slice(cut);
          const closedTail =
            genuiOpen && (genuiOpen.code !== null || isStreaming)
              ? closeOpenGenuiFence(tailRaw, genuiOpen, isStreaming ? 'streaming' : 'cut-off')
              : tailRaw;
          const preparedTail = prepareMarkdownSource(closedTail, isStreaming);
          const tailBlocks = preparedTail ? parseMarkdownIntoBlocks(preparedTail) : [];
          streamCacheRef.current = { rawPrefix, preparedPrefix, settledBlocks };
          return {
            finalContent: preparedPrefix + preparedTail,
            precomputedBlocks: [...settledBlocks, ...tailBlocks],
          };
        }
      }

      streamCacheRef.current = null;
      const closed =
        genuiOpen && (genuiOpen.code !== null || isStreaming)
          ? closeOpenGenuiFence(source, genuiOpen, isStreaming ? 'streaming' : 'cut-off')
          : source;
      const prepared = prepareMarkdownSource(closed, isStreaming);
      return {
        finalContent: prepared,
        precomputedBlocks: parseMarkdownBlocks(prepared),
      };
    }, [source, genuiOpen, isStreaming, streamedAtMount]);

    const precomputedBlocksRef = useRef<{ content: string; blocks: string[] | null }>({
      content: finalContent,
      blocks: precomputedBlocks,
    });
    precomputedBlocksRef.current = { content: finalContent, blocks: precomputedBlocks };
    const resolveBlocks = useCallback((markdown: string): string[] => {
      const current = precomputedBlocksRef.current;
      if (current.blocks && current.content === markdown) return current.blocks;
      return parseMarkdownBlocks(markdown);
    }, []);

    const settledRehypePlugins = policy.rawHtml ? katexRehypePlugins : katexRehypePluginsNoRaw;
    const streamingRehypePlugins = policy.rawHtml
      ? STREAMING_REHYPE_PLUGINS
      : STREAMING_REHYPE_PLUGINS_NO_RAW;
    const activeBlockIndex =
      isStreaming && precomputedBlocks && precomputedBlocks.length > 0
        ? precomputedBlocks.length - 1
        : -1;

    if (!safeContent) {
      return (
        <div className={cn('text-muted-foreground text-sm', className)}>
          {tHardcodedUi.raw('componentsMarkdownUnifiedMarkdown.line1115JsxTextNoContent')}
        </div>
      );
    }

    return (
      <div
        className={cn(
          'kortix-markdown max-w-full min-w-0 text-[15px] [overflow-wrap:anywhere]',
          isStreaming && 'streaming-active',
          className,
        )}
        data-streaming={isStreaming ? 'true' : 'false'}
      >
        <MarkdownRenderContext.Provider value={renderContext}>
          <StreamFadeGateContext.Provider value={fadeGate}>
            <Streamdown
              isAnimating={isStreaming}
              mode={streamedAtMount || isStreaming ? 'streaming' : 'static'}
              // Settled blocks never re-run `remend` or `rehypeStreamWords`;
              // `StreamingAwareBlock` enables them only on `activeBlockIndex`.
              parseIncompleteMarkdown={false}
              parseMarkdownIntoBlocksFn={resolveBlocks}
              BlockComponent={StreamingAwareBlock as StreamdownProps['BlockComponent']}
              components={MARKDOWN_COMPONENTS as any}
              remarkPlugins={remarkPlugins}
              rehypePlugins={settledRehypePlugins}
              {...({
                activeBlockIndex,
                streamingRehypePlugins,
              } as Record<string, unknown>)}
            >
              {finalContent}
            </Streamdown>
          </StreamFadeGateContext.Provider>
        </MarkdownRenderContext.Provider>
      </div>
    );
  },
);

UnifiedMarkdown.displayName = 'UnifiedMarkdown';
