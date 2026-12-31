import { createContext } from 'react';

import type { MediaItem } from './media-items';

/** Every image and video of the reply around a card: what the full view swipes through. */
export const ReplyMediaContext = createContext<readonly MediaItem[]>([]);
