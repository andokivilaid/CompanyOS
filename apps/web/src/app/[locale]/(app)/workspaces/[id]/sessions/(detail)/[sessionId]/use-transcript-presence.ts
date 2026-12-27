'use client';

import { useState } from 'react';
import type { UseSessionResult } from '@kortix/sdk/react';

/** Keep a readable conversation visible across transient history refreshes. */
export function useTranscriptPresence(savedTranscript: UseSessionResult['savedTranscript']) {
  // Seeded, so a conversation shown on the first render needs no second render.
  const [sawTranscript, setSawTranscript] = useState(savedTranscript === 'shown');
  if (savedTranscript === 'shown' && !sawTranscript) setSawTranscript(true);
  return savedTranscript === 'shown' || sawTranscript;
}
