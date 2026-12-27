import type { LibraryJSONSchema } from '@openuidev/lang-core';

/**
 * Models write `Stat("Open bugs", 12)` for a text field and `Series("Visits", ["1,200"])` for a number field.
 * lang-core drops a value of the wrong basic type before any other check: the Stat had no value, so the block showed
 * nothing, and a dropped array entry moved every later value one place. So lang-core gets a schema in which text and
 * numbers accept each other (`looseSchema`), and `coerceProps` turns each value into the type its field declares.
 */
type JsonSchema = { type?: string; enum?: unknown[]; maxLength?: number; anyOf?: JsonSchema[]; items?: JsonSchema; properties?: Record<string, JsonSchema> } & Record<string, unknown>;

const isText = (schema: JsonSchema): boolean => schema.type === 'string' && !schema.enum;
const isNumber = (schema: JsonSchema): boolean => schema.type === 'number' || schema.type === 'integer';

function loosen(schema: JsonSchema): JsonSchema {
  if (isText(schema) || isNumber(schema)) return { anyOf: [{ type: 'string' }, { type: 'number' }] };
  return schema.items ? { ...schema, items: loosen(schema.items) } : schema;
}

const definitions = (library: LibraryJSONSchema) => (library.$defs ?? {}) as unknown as Record<string, JsonSchema>;

export function looseSchema(library: LibraryJSONSchema): LibraryJSONSchema {
  const $defs = Object.fromEntries(
    Object.entries(definitions(library)).map(([name, component]) => [
      name,
      {
        ...component,
        properties: Object.fromEntries(Object.entries(component.properties ?? {}).map(([key, prop]) => [key, loosen(prop)])),
      },
    ]),
  );
  return { ...library, $defs } as unknown as LibraryJSONSchema;
}

/** Fields shorter than this (a unit, a short tag) mean nothing when cut ("million…"), so the schema judges them whole. */
const SHORTEN_FROM = 24;

/** Text past the field's limit, cut at a word with an ellipsis: one long reason must not remove the item it explains. */
function shorten(value: string, limit: number | undefined): string {
  if (limit === undefined || limit < SHORTEN_FROM || value.length <= limit) return value;
  const cut = value.slice(0, limit - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** "1,200", "$1,200.50" and "45%" are numbers; "1.2M" and "about 5" are not, so nothing is guessed. */
const NUMBER = /^\s*([+\-−])?\s?[$€£¥₹]?\s?(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s?%?\s*$/;

function toNumber(value: string): number | string {
  const match = NUMBER.exec(value);
  if (!match) return value;
  const amount = Number(`${match[2]!.replace(/,/g, '')}${match[3] ?? ''}`);
  return match[1] && match[1] !== '+' ? -amount : amount;
}

function coerce(value: unknown, schema: JsonSchema): unknown {
  if (Array.isArray(value)) return schema.items ? value.map((entry) => coerce(entry, schema.items!)) : value;
  // A table cell is text or a number: only its text has a limit.
  if (schema.anyOf) return typeof value === 'string' ? shorten(value, schema.anyOf.find(isText)?.maxLength) : value;
  if (isText(schema)) return typeof value === 'number' || typeof value === 'string' ? shorten(String(value), schema.maxLength) : value;
  if (typeof value === 'string' && isNumber(schema)) return toNumber(value);
  return value;
}

/** Turns `props` of one component into the declared types, in place. A value that has no safe reading stays as it is, and an address is never cut. */
export function coerceProps(library: LibraryJSONSchema, component: string, props: Record<string, unknown>, urls: Readonly<Record<string, unknown>>): void {
  if (component === 'Card') movePrice(props);
  const fields = definitions(library)[component]?.properties ?? {};
  for (const key of Object.keys(props)) if (fields[key] && !(key in urls)) props[key] = coerce(props[key], fields[key]);
}

/**
 * A Card's price comes after rating and reviews, and models often skip one null too few. Text in either of those
 * places that is no plain number but holds one ("about 40 USD") is the price, when the Card has none.
 */
function movePrice(props: Record<string, unknown>): void {
  for (const key of ['rating', 'reviews']) {
    const value = props[key];
    if (typeof value !== 'string' || !/\d/.test(value) || /^[\d.,\s]+$/.test(value) || props.price !== undefined) continue;
    props.price = value;
    delete props[key];
  }
}
