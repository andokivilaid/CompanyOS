'use client';

import { useFeatureFlag } from '@kortix/sdk/react';
import { useRef, useState, type DragEvent } from 'react';

import { uiRoutes } from '../../lib/routes';
import { useUiRouter } from '../../providers/ui-provider';
import { useSessionComposerPrefillStore } from '../../session/composer/stores/session-composer-prefill-store';
import { agentComposerKey } from './agent-composer-key';

const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');

/**
 * Files dropped on an Agent's row open its chat with the files in the
 * composer. Nothing is sent. Off while Drive is off: the chat takes no files then.
 */
export function useAgentFileDrop(projectId: string, botId: string) {
  const router = useUiRouter();
  const drivesOn = useFeatureFlag(projectId, 'drives').enabled;
  const [over, setOver] = useState(false);
  // Moving between the row's children fires a leave for every enter.
  const depth = useRef(0);
  const reset = () => {
    depth.current = 0;
    setOver(false);
  };
  if (!drivesOn) return { over: false, props: {} };
  return {
    over,
    props: {
      onDragEnter: (event: DragEvent) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (event: DragEvent) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: (event: DragEvent) => {
        if (!hasFiles(event)) return;
        depth.current -= 1;
        if (depth.current <= 0) reset();
      },
      onDrop: (event: DragEvent) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        reset();
        const files = [...event.dataTransfer.files];
        const href = uiRoutes().bots?.(projectId, botId);
        if (files.length === 0 || !href) return;
        useSessionComposerPrefillStore.getState().setPrefill(
          agentComposerKey(projectId, botId),
          '',
          files.map((file) => ({ kind: 'local' as const, file, localUrl: '', isImage: file.type.startsWith('image/'), attachedAt: Date.now() })),
        );
        router.push(href);
      },
    },
  };
}
