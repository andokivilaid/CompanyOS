'use client';

import dynamic from 'next/dynamic';

export const SpaceFileView = dynamic(() => import('./space-file-view').then((m) => m.SpaceFileView), { ssr: false });
export const SpaceFolderView = dynamic(() => import('./space-folder-view').then((m) => m.SpaceFolderView), { ssr: false });
