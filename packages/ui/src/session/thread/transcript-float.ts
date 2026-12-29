'use client';

import { createContext, type ReactNode } from 'react';

/** What a host floats over the end of a session's transcript, right above its message box. Null: nothing, and no room for it. */
export const TranscriptFloatContext = createContext<ReactNode>(null);
