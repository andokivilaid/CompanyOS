import { modelKeyToWire, type ModelKey } from '@kortix/sdk/react';

/**
 * A session's model switches in its transcript. The API records each one in the session
 * row's `metadata.model_switches` ({ id, from, to, actor_session_id, prompt, at }); the
 * transcript draws each switch between the turns it fell between, by time.
 */
export interface ModelSwitch {
  id: string;
  /** The model before the switch (`provider/model`), or null when the session had none. */
  from: string | null;
  to: string;
  /** Epoch ms, or null when the record carries no readable time. */
  at: number | null;
  /** An agent switched the model (`actor_session_id`), not a person. */
  byAgent: boolean;
}

const NO_SWITCHES: ModelSwitch[] = [];

/** The well-formed switches of `metadata.model_switches`, oldest first. A switch to the model
 *  the session already had changes nothing and is left out. */
export function parseModelSwitches(history: unknown): ModelSwitch[] {
  if (!Array.isArray(history)) return NO_SWITCHES;
  const out: ModelSwitch[] = [];
  for (const item of history) {
    if (item === null || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || typeof entry.to !== 'string') continue;
    const from = typeof entry.from === 'string' ? entry.from : null;
    if (from === entry.to) continue;
    const at = typeof entry.at === 'string' ? Date.parse(entry.at) : NaN;
    out.push({
      id: entry.id,
      from,
      to: entry.to,
      at: Number.isFinite(at) ? at : null,
      byAgent: typeof entry.actor_session_id === 'string',
    });
  }
  // A stable sort: switches with the same time keep the order they were recorded in.
  return out.length === 0 ? NO_SWITCHES : out.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}

export interface PlacedModelSwitches {
  /** The switches drawn before each turn, by turn id. */
  beforeTurn: ReadonlyMap<string, ModelSwitch[]>;
  /** The switches after the last turn's prompt, drawn at the end of the transcript. */
  atEnd: ModelSwitch[];
}

/**
 * Where each switch goes: before the first turn whose prompt was sent after it, else at the
 * end. A switch with no time goes at the end. A turn with no readable prompt time takes no
 * switch before it.
 */
export function placeModelSwitches(
  switches: readonly ModelSwitch[],
  turns: ReadonlyArray<{ id: string; user: { created_at?: string | null } }>,
): PlacedModelSwitches {
  const beforeTurn = new Map<string, ModelSwitch[]>();
  const atEnd: ModelSwitch[] = [];
  if (switches.length === 0) return { beforeTurn, atEnd };
  const sent = turns.map((turn) => {
    const ms = turn.user.created_at ? Date.parse(turn.user.created_at) : NaN;
    return Number.isFinite(ms) ? ms : null;
  });
  for (const change of switches) {
    const index = change.at === null ? -1 : sent.findIndex((ms) => ms !== null && ms > change.at!);
    if (index < 0) {
      atEnd.push(change);
      continue;
    }
    const id = turns[index]!.id;
    beforeTurn.set(id, [...(beforeTurn.get(id) ?? []), change]);
  }
  return { beforeTurn, atEnd };
}

interface NamedModel extends ModelKey {
  modelName: string;
}

/** A model id (`provider/model`) as the model picker names it. A model the picker does not
 *  list shows its id, without the `kortix/` prefix every managed model carries. */
export function modelSwitchName(models: readonly NamedModel[] | undefined, id: string): string {
  const model = models?.find((m) => `${m.providerID}/${m.modelID}` === id || modelKeyToWire(m) === id);
  return model?.modelName?.trim() || id.replace(/^kortix\//, '');
}
