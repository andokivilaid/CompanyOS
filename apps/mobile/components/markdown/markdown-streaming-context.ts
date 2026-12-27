import { createContext } from 'react';

/**
 * The fence at the end of the current block has no closing marker yet. Code,
 * math, mermaid, and genui blocks read it to hold highlighting/rendering until
 * the fence closes.
 */
export const OpenFenceContext = createContext(false);

/**
 * True for the tail block of a message while the message is still streaming.
 * Tables and display math blocks read it to avoid layout/MathJax thrashing on
 * every streaming tick until the block settles.
 */
export const StreamingBlockContext = createContext(false);
