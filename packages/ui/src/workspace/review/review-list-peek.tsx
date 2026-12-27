'use client';

import { MagnifyingGlassIcon as Search, ListIcon as PanelIcon, XIcon } from '@phosphor-icons/react';
import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { FadedScrollArea } from '../../primitives/faded-scroll-area';
import { Hint } from '../../primitives/hint';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '../../primitives/input-group';

export const REVIEW_PEEK_SEARCH_ID = 'review-peek-search';

/**
 * The Review page's list toggle. It always shows, just below the bar at the
 * top left: it opens and closes the list pane beside the open change.
 */
export function ReviewListToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const t = useTranslations('hardcodedUi.reviewPage.peek');
  const label = open ? t('hide') : t('show');
  return (
    <Hint label={label}>
      <Button
        variant={open ? 'ghost' : 'outline'}
        size="icon-sm"
        data-testid="review-peek-open"
        aria-label={label}
        aria-pressed={open}
        aria-keyshortcuts="/"
        onClick={onToggle}
        className="text-muted-foreground hover:text-foreground hit-area-2 shrink-0"
      >
        <PanelIcon className="size-4" />
      </Button>
    </Hint>
  );
}

function ReviewSearchInput({ query, onQueryChange, onLeave }: { query: string; onQueryChange: (query: string) => void; onLeave?: () => void }) {
  const label = useTranslations('hardcodedUi.reviewPage.filter')('search');
  return (
    <InputGroupSearch className="w-full">
      <InputGroupSearchIcon>
        <Search />
      </InputGroupSearchIcon>
      <InputGroupSearchInput
        id={REVIEW_PEEK_SEARCH_ID}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          // Esc in the field clears the search first, then leaves the field.
          if (e.key !== 'Escape') return;
          e.preventDefault();
          if (query) onQueryChange('');
          else {
            e.currentTarget.blur();
            onLeave?.();
          }
        }}
        placeholder={label}
        aria-label={label}
        variant="popover"
        size={onLeave ? 'sm' : 'md'}
      />
    </InputGroupSearch>
  );
}

/**
 * The Review label's right side, in the sidebar: the search, the list's filter
 * and what acts on many rows. Search takes the whole row while it is open.
 */
export function ReviewSidebarTools({ view, query, onQueryChange, searching, onSearchingChange, children }: {
  /** The view on screen, named only when it is not Needs you. */
  view: string | null;
  query: string;
  onQueryChange: (query: string) => void;
  searching: boolean;
  onSearchingChange: (next: boolean) => void;
  children: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage');
  const close = () => {
    onQueryChange('');
    onSearchingChange(false);
  };
  return (
    <>
      <span className="text-muted-foreground min-w-0 flex-1 truncate text-sm">{view}</span>
      <div className="flex shrink-0 items-center gap-0.5">
        <Hint label={t('filter.search')} side="bottom">
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="review-search-open"
            aria-label={t('filter.search')}
            aria-keyshortcuts="/"
            onClick={() => {
              onSearchingChange(true);
              requestAnimationFrame(() => document.getElementById(REVIEW_PEEK_SEARCH_ID)?.focus());
            }}
            className="text-muted-foreground hover:text-foreground"
          >
            <Search />
          </Button>
        </Hint>
        {children}
      </div>
      {searching ? (
        <div className="bg-sidebar absolute inset-0 z-10 flex items-center gap-1">
          <ReviewSearchInput query={query} onQueryChange={onQueryChange} onLeave={() => onSearchingChange(false)} />
          <Button variant="ghost" size="icon-sm" aria-label={t('peek.closeSearch')} onClick={close} className="text-muted-foreground hover:text-foreground shrink-0">
            <XIcon />
          </Button>
        </div>
      ) : null}
    </>
  );
}

/**
 * The Review list. In the sidebar it is the rows alone (`ReviewSidebarTools`
 * holds the search); on the page it sits left of the open change in a
 * resizable split, with its search on top.
 */
export function ReviewListPane({
  sidebar,
  query,
  onQueryChange,
  children,
}: {
  sidebar?: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  children: React.ReactNode;
}) {
  const t = useTranslations('hardcodedUi.reviewPage.peek');
  return (
    <section aria-label={t('title')} data-testid="review-peek" className="flex h-full min-h-0 flex-col">
      {sidebar ? null : (
        <div className="border-border flex h-11 shrink-0 items-center border-b pr-2 pl-11">
          <ReviewSearchInput query={query} onQueryChange={onQueryChange} />
        </div>
      )}
      <FadedScrollArea rootClassName="min-h-0 flex-1" fadeSize="8" fadeMode="mask" className={sidebar ? 'px-2 pb-3' : 'px-1.5 pt-1'}>
        {children}
      </FadedScrollArea>
    </section>
  );
}
