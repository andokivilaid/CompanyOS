'use client';

import { createContext } from 'react';

/**
 * True inside a transcript turn (`TurnViewport`): content opens in place, with no height
 * animation. A transcript is one long scroll area. Each frame of an animated height laid the
 * whole thing out again and moved every line under the row, and Motion's measurement of
 * `height: auto` made the browser clamp the scroll position for a frame (KRTX-6049).
 *
 * Its own file, so a component that only asks (`accordion.tsx`) does not pull in Motion.
 */
export const DisclosureInPlaceContext = createContext(false);
