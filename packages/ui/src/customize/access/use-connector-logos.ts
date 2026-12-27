'use client';

import { listConnectors } from '@kortix/sdk';
import { contract, qk } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { installedConnectorLogoSource } from '../../internal/connector-logo/connector-logo-source';

/** A connector's logo by slug, from the workspace's connector list. */
export function useConnectorLogos(projectId: string) {
  const connectors = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract('config'),
  });
  const bySlug = useMemo(() => new Map((connectors.data?.connectors ?? []).map((c) => [c.slug, c])), [connectors.data]);
  return (slug: string) => {
    const connector = bySlug.get(slug);
    return connector ? installedConnectorLogoSource(connector) : { slug };
  };
}
