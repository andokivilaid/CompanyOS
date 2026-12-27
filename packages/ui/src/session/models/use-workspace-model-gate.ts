'use client';

import {
  flattenModels,
  projectLlmCatalogToProviderList,
} from '@kortix/sdk/react';

/** Every model of a `/model-picker` answer, flat. The onboarding wizard counts the runnable ones. */
export function flattenCatalog(catalog: Parameters<typeof projectLlmCatalogToProviderList>[0]) {
  return flattenModels(projectLlmCatalogToProviderList(catalog));
}
