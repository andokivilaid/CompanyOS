'use client';

import { HoverPrefetchLink } from '../components/hover-prefetch-link';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '../../primitives/sidebar';
import { useIsMobile } from '../hooks';
import { cn } from '../lib/utils';
import type { ComponentProps, ReactNode } from 'react';

/**
 * The row action's place and reveal: at the right edge, centred on the row, shown on hover, on
 * focus and while its menu is open (`data-state=open`). The Customize row's "+" uses the same.
 */
export const NAV_ROW_ACTION_CLASS =
  'absolute top-1/2 right-1 -translate-y-1/2 opacity-100 transition-opacity group-focus-within/nav-row:opacity-100 group-hover/nav-row:opacity-100 data-[state=open]:opacity-100 md:opacity-0';

/** Keep the anchor's intent handlers and the caller's active-route semantics. */
export function ProjectNavRow({
  active,
  label,
  className,
  itemClassName,
  action,
  onIntent,
  children,
  ...link
}: ComponentProps<typeof HoverPrefetchLink> & {
  active: boolean;
  label: string;
  /** Added to the row button's classes. */
  className?: string;
  /** Added to the list item's classes (spacing around the row). */
  itemClassName?: string;
  /**
   * A control at the row's right edge (a "+" that creates), shown while the row is hovered or
   * focused, and always on a phone. Give it `NAV_ROW_ACTION_CLASS`.
   */
  action?: ReactNode;
  /** Called on hover, pointerdown, or focus to warm data ahead of navigation. */
  onIntent?: () => void;
  children: ReactNode;
}) {
  const isMobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem className={cn(action ? 'group/nav-row' : undefined, itemClassName)}>
      <SidebarMenuButton
        asChild
        isActive={active}
        tooltip={label}
        className={cn('group/menu-button text-sidebar-foreground relative', action ? 'pr-8' : undefined, className)}
      >
        <HoverPrefetchLink
          {...link}
          onClick={(event) => {
            link.onClick?.(event);
            if (isMobile) setOpenMobile(false);
          }}
          onPointerEnter={
            onIntent || link.onPointerEnter
              ? (event) => {
                  link.onPointerEnter?.(event);
                  onIntent?.();
                }
              : undefined
          }
          onPointerDown={
            onIntent || link.onPointerDown
              ? (event) => {
                  link.onPointerDown?.(event);
                  onIntent?.();
                }
              : undefined
          }
          onFocus={
            onIntent || link.onFocus
              ? (event) => {
                  link.onFocus?.(event);
                  onIntent?.();
                }
              : undefined
          }
        >
          {children}
        </HoverPrefetchLink>
      </SidebarMenuButton>
      {action}
    </SidebarMenuItem>
  );
}
