import * as React from 'react';

/**
 * Space the host keeps clear at the bottom of a preview, for controls that float
 * over it (the session file sheet's pinned bar, the project drawer's approach).
 * Each renderer ends its content that far above the edge, so the last line of a
 * document rests above the controls. 0 (the default) changes nothing.
 */
export const FilePreviewBottomInsetContext = React.createContext(0);
