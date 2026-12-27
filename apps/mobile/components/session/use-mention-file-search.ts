import { useCallback, useEffect, useState } from 'react';
import { useSessionFileSource } from './SessionFileScope';
import { searchFiles } from '@/lib/utils/file-search';

export function useMentionFileSearch(mentionQuery: { query: string } | null, sandboxUrl?: string) {
  const source = useSessionFileSource();
  const query = mentionQuery?.query.trim();
  const owner = source?.key ?? sandboxUrl;
  const key = query === undefined || !owner ? null : JSON.stringify([owner, query]);
  const [result, setResult] = useState<{ key: string; results: string[] } | null>(null);

  useEffect(() => {
    if (!key || query === undefined) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const results = source
          ? query
            ? await source.files.findFiles(query, { limit: 20 })
            : (await source.files.list('/workspace')).filter((item) => !item.name.startsWith('.')).slice(0, 20)
                .map((item) => `${item.path.replace(/^\/workspace\//, '')}${item.type === 'directory' ? '/' : ''}`)
          : sandboxUrl ? await searchFiles(sandboxUrl, query) : [];
        if (!cancelled) setResult({ key, results });
      } catch {
        if (!cancelled) setResult({ key, results: [] });
      }
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [key, query, sandboxUrl, source]);

  const clear = useCallback(() => setResult(null), []);
  return { results: result && result.key === key ? result.results : [], loading: !!key && result?.key !== key, clear };
}
