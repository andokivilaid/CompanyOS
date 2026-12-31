// A call on the workspace's own Google key (live.ts, gemini.ts): the relay asks the Kortix API which speech serves,
// opens Gemini Live with a one-session token, hands work to the session's agent, takes a new token at a reconnect and
// passes on a shared screen. A fake Kortix API, a fake Gemini Live and a fake agent. No network, no model, no key.
import { afterAll, beforeEach, expect, test } from 'bun:test'

const answers: { status?: number; body?: unknown }[] = []
const asked: string[] = []
const api = Bun.serve({
  port: 0,
  fetch(req) {
    asked.push(`${req.method} ${new URL(req.url).pathname} ${req.headers.get('authorization')}`)
    const next = answers.shift() ?? { status: 500 }
    return Response.json(next.body ?? {}, { status: next.status ?? 200 })
  },
})
type Session = { token: string | null; got: any[]; send(m: object): void; close(): void }
const sessions: Session[] = []
const google = Bun.serve<{ s: Session }, never>({
  port: 0,
  fetch: (req, server) => {
    const s: Session = { token: new URL(req.url).searchParams.get('access_token'), got: [], send() {}, close() {} }
    return server.upgrade(req, { data: { s } }) ? undefined : new Response('no', { status: 400 })
  },
  websocket: {
    open(ws) {
      ws.data.s.send = (m) => void ws.send(JSON.stringify(m))
      ws.data.s.close = () => ws.close(1000, 'gone')
      sessions.push(ws.data.s)
    },
    message(ws, m) {
      const j = JSON.parse(String(m))
      ws.data.s.got.push(j)
      if (j.setup) ws.send(JSON.stringify({ setupComplete: {} }))
    },
  },
})

process.env.KORTIX_API_URL = `http://127.0.0.1:${api.port}`
process.env.KORTIX_TOKEN = 'session-token'
process.env.GEMINI_LIVE_URL = `ws://127.0.0.1:${google.port}/live`
process.env.VOICE_TTS = 'mock'
for (const name of ['PROVIDER', 'GEMINI_API_KEY', 'VOICE_TOKEN', 'VOICE_MODELS_URL']) delete process.env[name]
const brain = await import('./brain')
const { chooseEngine } = await import('./live')
const { serve } = await import('./server')

const requests: string[] = []
const notes: string[] = []
brain.use({
  session: async () => 'ses_live',
  ask: async (_sid, request) => (requests.push(request), 'Three open invoices.'),
  remember: async (_sid, note) => void notes.push(note),
  recall: async () => ({ text: '', thread: undefined as never }),
  progress: async () => '',
  bus: () => ({ on: () => () => {}, close() {} }),
  turn: async () => {},
  steer: async () => false,
  send: async () => {},
  abort: async () => undefined,
})
const relay = serve(0)
afterAll(() => {
  brain.use(undefined)
  relay.stop(true)
  google.stop(true)
  api.stop(true)
})
beforeEach(() => {
  for (const list of [answers, asked, sessions, requests, notes]) list.length = 0
})

const gemini = (token: string) => ({ body: { engine: 'gemini', token, model: 'gemini-4-live' } })
const until = async <T>(read: () => T | undefined | false): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const value = read()
    if (value) return value
    await Bun.sleep(5)
  }
  throw new Error('nothing within 2 s')
}
function dial(query = '') {
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/stream?lang=en${query}`)
  ws.binaryType = 'arraybuffer'
  const events: any[] = []
  const audio: number[] = []
  let shut = false
  ws.onmessage = (e) => void (typeof e.data === 'string' ? events.push(JSON.parse(e.data)) : audio.push((e.data as ArrayBuffer).byteLength))
  ws.onclose = () => (shut = true)
  return { ws, events, audio, shut: () => shut, event: (type: string) => until(() => events.find((e) => e.type === type)) }
}

test('a call opens Gemini Live with the token, never a key, and its agent does the work', async () => {
  answers.push(gemini('auth_tokens/one'))
  const call = dial('&voice=Ashley')
  expect(await call.event('ready')).toMatchObject({ inRate: 16000, outRate: 24000, session: 'ses_live' })
  expect(asked).toEqual(['POST /v1/voice/live Bearer session-token'])
  const s = sessions[0]!
  expect(s.token).toBe('auth_tokens/one')
  const setup = s.got[0].setup
  expect(setup.model).toBe('models/gemini-4-live')
  expect(setup.generationConfig.speechConfig).toBeUndefined() // "Ashley" is another vendor's voice
  expect(setup.tools[0].functionDeclarations[0].name).toBe('kortix')
  // The spoken AI disclosure is asked for with its exact words.
  const hello = await until(() => s.got.find((m) => m.clientContent?.turnComplete))
  expect(hello.clientContent.turns[0].parts[0].text).toContain('AI voice assistant')
  s.send({ serverContent: { turnComplete: true } })

  call.ws.send(new Uint8Array(640))
  expect((await until(() => s.got.find((m) => m.realtimeInput?.audio))).realtimeInput.audio.mimeType).toBe('audio/pcm;rate=16000')

  s.send({ serverContent: { inputTranscription: { text: 'What invoices are open?' } } })
  s.send({ toolCall: { functionCalls: [{ id: 'f1', name: 'kortix', args: { request: 'List the open invoices.' } }] } })
  const result = await until(() => s.got.find((m) => m.toolResponse))
  expect(requests[0]).toStartWith('List the open invoices.')
  expect(result.toolResponse.functionResponses[0]).toMatchObject({ id: 'f1', name: 'kortix' })
  expect(result.toolResponse.functionResponses[0].response.result).toContain('Three open invoices.')

  s.send({ serverContent: { outputTranscription: { text: 'You have three.' }, modelTurn: { parts: [{ inlineData: { data: Buffer.alloc(960).toString('base64') } }] } } })
  s.send({ serverContent: { turnComplete: true } })
  await until(() => call.events.find((e) => e.type === 'text' && e.role === 'agent' && e.text === 'You have three.'))
  expect(call.audio).toEqual([960])

  call.ws.close()
  // The conversation is kept in the session once the call ends.
  expect(await until(() => notes[0])).toContain('user: What invoices are open?')
})

test('a reconnect takes a new token and keeps the call', async () => {
  answers.push(gemini('auth_tokens/one'), gemini('auth_tokens/two'))
  const call = dial('&greet=0')
  await call.event('ready')
  sessions[0]!.send({ serverContent: { inputTranscription: { text: 'My name is Ana.' } } })
  sessions[0]!.send({ goAway: { timeLeft: '10s' } })
  sessions[0]!.send({ serverContent: { turnComplete: true } })
  const second = await until(() => sessions[1])
  expect(second.token).toBe('auth_tokens/two')
  expect((await until(() => second.got[0])).setup.systemInstruction.parts[0].text).toContain('user: My name is Ana.')
  expect(call.shut()).toBe(false)
  call.ws.close()
})

test('a reconnect with no new token ends the call', async () => {
  answers.push(gemini('auth_tokens/one'), { body: { engine: 'unavailable', message: 'No key.' } })
  const call = dial('&greet=0')
  await call.event('ready')
  sessions[0]!.close()
  expect(await call.event('closed')).toMatchObject({ why: 'gemini gave no new session' })
  expect(sessions).toHaveLength(1)
})

test('a shared screen reaches Gemini, one frame a second at most, the newest one', async () => {
  answers.push(gemini('auth_tokens/one'))
  const call = dial('&greet=0')
  await call.event('ready')
  const share = (byte: number) => call.ws.send(JSON.stringify({ type: 'image', data: Buffer.from([byte]).toString('base64'), from: 'screen' }))
  const frames = () => sessions[0]!.got.filter((m) => m.realtimeInput?.video).map((m) => m.realtimeInput.video)
  share(1)
  await until(() => frames().length === 1)
  share(2)
  share(3)
  await until(() => frames().length === 2)
  expect(frames()).toEqual([1, 3].map((byte) => ({ data: Buffer.from([byte]).toString('base64'), mimeType: 'image/jpeg' })))
  call.ws.close()
})

test('without a key the call says what to do, and the session keeps it', async () => {
  answers.push({ body: { engine: 'unavailable', message: 'Add a Google key in Models.' } })
  const call = dial()
  expect(await call.event('closed')).toEqual({ type: 'closed', why: 'Add a Google key in Models.', message: 'Add a Google key in Models.' })
  expect(notes).toEqual(['Add a Google key in Models.'])
  expect(sessions).toHaveLength(0)
})

test('a meeting is refused on Gemini: it has no rule for who is addressed', async () => {
  answers.push(gemini('auth_tokens/one'))
  expect((await dial('&room=1').event('closed')).message).toContain('Meetings')
  expect(sessions).toHaveLength(0)
})

test('managed speech, and an API without the route, keep the pipeline of before; an error does not', async () => {
  answers.push({ body: { engine: 'managed' } }, { status: 404 }, { status: 500 })
  expect((await chooseEngine()).engine).toBe('managed')
  expect((await chooseEngine()).engine).toBe('managed')
  expect((await chooseEngine()).engine).toBe('unavailable')
})
