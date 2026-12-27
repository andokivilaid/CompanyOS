import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { platformConfig, sessionFiles, type SessionHandle } from '@kortix/sdk';
import { useToolFilePreviewStore, type FileCaption } from '@/stores/tool-file-preview-store';

export interface SessionFileSource {
  key: string;
  files: SessionHandle['files'];
}

const Context = createContext<SessionFileSource | null>(null);

/** A transcript owns its files before, during and after any runtime binding. */
export function SessionFileScope({ projectId, sessionId, userId, children }: {
  projectId?: string | null;
  sessionId?: string | null;
  userId?: string | null;
  children: ReactNode;
}) {
  const source = useMemo(() => {
    if (!userId || !projectId || !sessionId) return null;
    const config = platformConfig();
    return {
      key: JSON.stringify([config.backendUrl, userId, projectId, sessionId]),
      files: sessionFiles(projectId, sessionId),
    };
  }, [projectId, sessionId, userId]);
  return <Context.Provider value={source}>{children}</Context.Provider>;
}

export function useSessionFileSource() {
  return useContext(Context);
}

export function useOpenSessionFile() {
  const source = useSessionFileSource();
  return useCallback((path: string, line?: number, caption?: FileCaption, name?: string) => {
    useToolFilePreviewStore.getState().openPreview(path, line, caption, source?.key, name);
  }, [source?.key]);
}
