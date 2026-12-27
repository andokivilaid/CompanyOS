/**
 * The Kortix turn route body (`POST /kortix/runtime/sessions/:id/prompt`),
 * validated. Two callers admit it: the route (routes/kortix/runtime.ts) and the
 * boot claim, which admits the composer's first prompt in the body apps/api
 * built for it (harness/pi/boot.ts). One parser, so both admit the same input.
 */
import type { RuntimePromptInput } from '../contract/turns'

const optionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === 'string'
/** `system`: the per-turn system prompt addition apps/api sends (the memory file list). */
export const MAX_TURN_SYSTEM_CHARS = 16_000

/**
 * Validate a `POST /sessions/:id/prompt` body:
 * `{ message_id?, parts, agent?, model?: "provider/model", variant?, directory?, no_reply?, system?, thread_files?, space_agents?, author? }`.
 */
export function parseRuntimePromptBody(raw: unknown): RuntimePromptInput | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'body must be a JSON object'
  const body = raw as Record<string, unknown>
  if (!Array.isArray(body.parts) || body.parts.length === 0) return 'parts must be a non-empty array'
  if (body.parts.some((part) => !part || typeof part !== 'object' || Array.isArray(part))) return 'parts must be objects'
  for (const key of ['message_id', 'agent', 'model', 'variant', 'directory', 'system'] as const) {
    if (!optionalString(body[key])) return `${key} must be a string`
  }
  if (body.no_reply !== undefined && typeof body.no_reply !== 'boolean') return 'no_reply must be a boolean'
  if (typeof body.system === 'string' && body.system.length > MAX_TURN_SYSTEM_CHARS) return `system must be at most ${MAX_TURN_SYSTEM_CHARS} characters`
  let model: RuntimePromptInput['model']
  if (typeof body.model === 'string') {
    const slash = body.model.indexOf('/')
    if (slash <= 0 || slash === body.model.length - 1) return 'model must be "provider/model"'
    model = { providerID: body.model.slice(0, slash), modelID: body.model.slice(slash + 1) }
  }
  const text = (key: string) => (typeof body[key] === 'string' && (body[key] as string).trim() ? (body[key] as string).trim() : undefined)
  return {
    parts: body.parts as Array<Record<string, unknown>>,
    ...(text('message_id') ? { messageId: text('message_id') } : {}),
    ...(text('agent') ? { agent: text('agent') } : {}),
    ...(model ? { model } : {}),
    ...(text('variant') ? { variant: text('variant') } : {}),
    ...(text('directory') ? { directory: text('directory') } : {}),
    ...(body.no_reply === true ? { noReply: true } : {}),
    ...(text('system') ? { system: text('system') } : {}),
    // Checked where it is read (`frontThreadFilesFrom`): a malformed value is dropped, never a refusal.
    ...(body.thread_files && typeof body.thread_files === 'object' ? { threadFiles: body.thread_files } : {}),
    // The thread's space agents (`space_agents`, `chat`): checked where it is read (`frontSpaceAgentsFrom`).
    ...(Array.isArray(body.space_agents) ? { spaceAgents: body.space_agents } : {}),
    // The person who wrote the prompt (`{ name }`, KRTX-5121): checked where it is read (`promptAuthorFrom`).
    ...(body.author && typeof body.author === 'object' ? { author: body.author } : {}),
  }
}
