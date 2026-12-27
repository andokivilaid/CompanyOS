import { useMediaQuery } from './use-media-query';

export const MOBILE_BREAKPOINT = 768;

const MOBILE_MEDIA_QUERY = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`;

export function useIsMobile() {
  return useMediaQuery(MOBILE_MEDIA_QUERY);
}

/**
 * Below Tailwind's `sm` (640px): a phone. The composer's attach / agent row
 * moves under the card only here; a 720px desktop window keeps it inside.
 * The query is the one `max-sm:` compiles to, so a fractional width (zoom)
 * flips layout and CSS together.
 */
export function useIsPhone() {
  return useMediaQuery('not all and (min-width: 40rem)');
}
