import { MY_KORTIX_MEMORY_LAYER_KEY, type MemoryStoreEntry, type MemoryStorePageInput, type MyKortixMemoryEntry, type MyKortixMemorySaveInput } from '@kortix/api-contract';
import { pageIdOf, typeOf } from './files';
import { storeIndexText } from './store-turn';
import type { StoreLayer } from './stores';

export function legacyEntry(layer: StoreLayer, entry: MemoryStoreEntry): MyKortixMemoryEntry {
  const rel = entry.path.slice(layer.root.length + 1);
  return {
    name: entry.name, title: entry.title, description: entry.description,
    type: entry.type === 'profile' ? 'user' : entry.type === 'preferences' ? 'feedback' : entry.type === 'work' ? 'project' : typeOf(entry.type, rel, 'mykortix'),
    page_id: pageIdOf(MY_KORTIX_MEMORY_LAYER_KEY, rel), path: entry.path, updated_at: entry.updated_at,
  };
}

export function legacyInput(input: MyKortixMemorySaveInput): MemoryStorePageInput {
  const type = input.type === 'user' ? 'profile' : input.type === 'project' ? 'work' : input.type === 'reference' ? 'note' : input.type;
  return { ...input, type };
}

export const legacyIndexText = (index: Parameters<typeof storeIndexText>[2]) =>
  storeIndexText('Your personal memory', 'kortix memory ls --store me', index, 8_000);
