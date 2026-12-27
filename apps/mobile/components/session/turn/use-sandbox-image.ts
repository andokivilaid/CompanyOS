import { useMemo } from 'react';
import { isSessionAttachmentRef, sessionAttachmentDownloadRequest } from '@kortix/sdk';
import { useSandboxContext } from '@/contexts/SandboxContext';
import { useSessionFileSource } from '@/components/session/SessionFileScope';
import { useSandboxImage as useSdkSandboxImage } from '@kortix/sdk/react';

export function useSandboxImage(filePath: string, enabled: boolean) {
  const { sandboxUrl } = useSandboxContext();
  const source = useSessionFileSource();
  const request = useMemo(() => isSessionAttachmentRef(filePath)
    ? () => sessionAttachmentDownloadRequest(filePath)
    : source ? (signal: AbortSignal) => source.files.downloadRequest(filePath, signal) : undefined, [source, filePath]);
  return useSdkSandboxImage({ sandboxUrl, filePath, enabled, request });
}

/** Legacy cache scope. Volume-backed images must revalidate before a read. */
export function useSandboxUrl(): string | undefined {
  const { sandboxUrl } = useSandboxContext();
  const source = useSessionFileSource();
  return source?.key ?? sandboxUrl;
}
