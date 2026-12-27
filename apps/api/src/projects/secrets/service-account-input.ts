import { z } from '@hono/zod-openapi';
export const serviceAccountSecretInput = z.object({
  secret_name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).refine(name => !name.startsWith('KORTIX_')),
  name: z.string().trim().min(1).max(128), role: z.literal('member'), description: z.string().max(4096).optional(),
}).strict();
