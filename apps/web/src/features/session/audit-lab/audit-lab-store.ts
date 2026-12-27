/**
 * What the session audit lab forces. Development only: the session page mounts
 * the lab and reads `page` only when `NODE_ENV !== 'production'`.
 */
import { create } from 'zustand';

export type LabTurn = 'saved' | 'working' | 'retry' | 'idle';
export type LabQueue = 'none' | 'queued' | 'held' | 'failed';
export type LabPage = 'none' | 'connecting' | 'image' | 'notice-stopped' | 'notice-failed';

export interface LabConfig {
  /** `saved`: the page decides. Otherwise the session reads this turn state. */
  turn: LabTurn;
  /** The working turn's open reply: streaming text, every tool pending and running. */
  streaming: boolean;
  /** A turn whose `workflow` run is still going: agents starting, running, quiet and done. */
  workflow: boolean;
  question: boolean;
  permission: boolean;
  approval: boolean;
  access: boolean;
  queue: LabQueue;
  /** A last turn that failed with this error key (`LAB_ERRORS`), or none. */
  failure: string | null;
  page: LabPage;
}

export const LAB_DEFAULTS: LabConfig = {
  turn: 'saved',
  streaming: false,
  workflow: false,
  question: false,
  permission: false,
  approval: false,
  access: false,
  queue: 'none',
  failure: null,
  page: 'none',
};

interface LabState {
  open: boolean;
  config: LabConfig;
  setOpen: (open: boolean) => void;
  set: (patch: Partial<LabConfig>) => void;
  reset: () => void;
}

export const useAuditLabStore = create<LabState>()((set) => ({
  open: false,
  config: LAB_DEFAULTS,
  setOpen: (open) => set({ open }),
  set: (patch) => set((s) => ({ config: { ...s.config, ...patch } })),
  reset: () => set({ config: LAB_DEFAULTS }),
}));
