import { z } from '@hono/zod-openapi';
import { json } from '../../openapi';

/**
 * The fields a config writer adds to its own answer when an agent's change
 * waits for a person (202, Config Volume Plan P4.4, `projects/held-changes.ts`).
 * Nothing was saved: a person merges the change request.
 */
export const HeldChangeFieldsSchema = z.object({
  held: z.literal(true),
  change_request: z.object({
    cr_id: z.string(),
    number: z.number().int(),
    url: z.string().openapi({ description: 'The page a person reviews and merges the change request on.' }),
  }),
  message: z.string().openapi({ description: 'One sentence: a person must merge change request #N to apply the change.' }),
});

export const HELD_CHANGE_DESCRIPTION = 'Held for a person: nothing was saved; a person merges the change request to apply it';

/**
 * The 202 of a writer that answers a held change alone: its body is
 * {@link HeldChangeFieldsSchema}, with no `error` or `code`.
 */
export const HELD_CHANGE_RESPONSE = { 202: json(HeldChangeFieldsSchema, HELD_CHANGE_DESCRIPTION) };
