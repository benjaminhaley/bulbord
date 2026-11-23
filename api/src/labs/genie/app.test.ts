import { afterEach, describe, expect, it, vi } from 'vitest'

import { extractPage, type GenieAgent } from './agent.js'
import { buildGenieApp } from './app.js'
import { bulbordMemberVerifier } from './members.js'
import { deepgramProvider, phraseAssembler, type SpeechEvents, type SpeechProvider } from './speech.js'
import { memoryStore } from './store.js'

const MEMBER = 'a3f1c2d4-0000-4000-8000-000000000001'
const tokens: Record<string, { id: string } | 'pending'> = { good: { id: MEMBER }, waiting: 'pending' }

function fakeAgent(overrides: Partial<GenieAgent> = {}): GenieAgent {
  return {
    gate: vi.fn(async ({ phrase }) => ({ request: phrase.toLowerCase().startsWith('show') ? phrase : null })),
    sketch: vi.fn(async () => null),
    makePage: vi.fn(async ({ requests }) => ({ html: `<!doctype html><html><title>${requests[0]}</title></html>`, title: requests[0] })),
    ...overrides,
  }
}

let app: Awaited<ReturnType<typeof buildGenieApp>> | null = null
afterEach(async () => {
  await app?.close()
  app = null
})

// A speech service the test drives by hand: `speaking.say('...')` ends a phrase.
const speaking: { events: SpeechEvents | null; audio: number } = { events: null, audio: 0 }
const fakeSpeech: SpeechProvider = (events) => {
  speaking.events = events
  return { send: (a) => void (speaking.audio += a.length), close: () => {} }
}

async function build(agent = fakeAgent(), store = memoryStore()) {
  app = await buildGenieApp({
    agent,
    store,
    speech: fakeSpeech,
    verifyMember: async (t) => tokens[t] ?? null,
    allowedOrigins: ['https://nettelhorst.bulbord.com'],
  })
  return app
}

const say = (token: string | null, body: object) =>
  app!.inject({ method: 'POST', url: '/say', headers: token ? { authorization: `Bearer ${token}` } : {}, payload: body })

async function settled() {
  for (let i = 0; i < 20; i++) {
    const state = (await app!.inject({ method: 'GET', url: '/state' })).json().data
    if (!state.working) return state
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('still working')
}

describe('genie', () => {
  it('lets anyone watch, starting with no page', async () => {
    await build()
    const res = await app!.inject({ method: 'GET', url: '/state' })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toEqual({ page: null, draft: null, working: null })
  })

  it('only lets approved members talk', async () => {
    await build()
    expect((await say(null, { text: 'show a cat' })).statusCode).toBe(401)
    expect((await say('nope', { text: 'show a cat' })).statusCode).toBe(401)
    const pending = await say('waiting', { text: 'show a cat' })
    expect(pending.statusCode).toBe(403)
    expect(pending.json().error.code).toBe('pending_approval')
  })

  it('ignores chatter: no page is made', async () => {
    const agent = fakeAgent()
    await build(agent)
    const res = await say('good', { text: 'did you feed the dog' })
    expect(res.json().data.request).toBeNull()
    expect(agent.makePage).not.toHaveBeenCalled()
  })

  it('makes a page for a request, and shows it to everyone', async () => {
    const agent = fakeAgent()
    await build(agent)
    const res = await say('good', { text: 'show me the weather' })
    expect(res.json().data.request).toBe('show me the weather')
    const state = await settled()
    expect(state.page.title).toBe('show me the weather')
    expect(state.page.html).toContain('<!doctype html>')
  })

  it('passes the current page along, so a request can change it', async () => {
    const agent = fakeAgent()
    await build(agent)
    await say('good', { text: 'show a maze game' })
    await settled()
    await say('good', { text: 'show it in purple' })
    await settled()
    expect(vi.mocked(agent.makePage).mock.calls[1][0].currentHtml).toContain('show a maze game')
  })

  it('skips the gate for typed requests', async () => {
    const agent = fakeAgent()
    await build(agent)
    const res = await say('good', { text: 'draw an elephant juggling', typed: true })
    expect(res.json().data.request).toBe('draw an elephant juggling')
    expect(agent.gate).not.toHaveBeenCalled()
  })

  it('gives the gate the phrases just heard, to join a split request', async () => {
    const agent = fakeAgent()
    await build(agent)
    await say('good', { text: 'hey genie I want to' })
    await say('good', { text: 'show pac-man' })
    expect(vi.mocked(agent.gate).mock.calls[1][0].recent).toEqual(['hey genie I want to'])
  })

  it('keeps the page when making a new one fails', async () => {
    let fail = false
    const agent = fakeAgent({
      makePage: vi.fn(async ({ requests }) => {
        if (fail) throw new Error('boom')
        return { html: '<!doctype html><html></html>', title: requests[0] }
      }),
    })
    await build(agent)
    await say('good', { text: 'show a cat' })
    await settled()
    fail = true
    await say('good', { text: 'show a dog' })
    expect((await settled()).page.title).toBe('show a cat')
  })

  it('shows a quick sketch while the page is made, then the page', async () => {
    let finish!: () => void
    const agent = fakeAgent({
      sketch: vi.fn(async () => ({ html: '<!doctype html><html>sketch</html>', title: 'sketch' })),
      makePage: vi.fn(async ({ requests }) => {
        await new Promise<void>((r) => (finish = r))
        return { html: '<!doctype html><html>real</html>', title: requests[0] }
      }),
    })
    await build(agent)
    await say('good', { text: 'show a dragon', typed: true })
    await vi.waitFor(async () => expect((await app!.inject({ method: 'GET', url: '/state' })).json().data.draft).toContain('sketch'))
    finish()
    const state = await settled()
    expect(state.draft).toBeNull()
    expect(state.page.html).toContain('real')
  })

  it('a new request stops the build in progress and starts again with both', async () => {
    const calls: string[][] = []
    const agent = fakeAgent({
      makePage: vi.fn(async ({ requests }, _progress, signal) => {
        calls.push(requests)
        if (calls.length === 1) {
          await new Promise((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
        }
        return { html: '<!doctype html><html></html>', title: requests.join(' / ') }
      }),
    })
    await build(agent)
    await say('good', { text: 'show a castle', typed: true })
    await vi.waitFor(() => expect(calls.length).toBe(1))
    await say('good', { text: 'make it pink', typed: true })
    const state = await settled()
    expect(calls[1]).toEqual(['show a castle', 'make it pink'])
    expect(state.page.title).toBe('show a castle / make it pink')
  })

  it('limits how many requests one member can make', async () => {
    await build()
    const results = []
    for (let i = 0; i < 12; i++) results.push((await say('good', { text: `show thing ${i}`, typed: true })).statusCode)
    expect(results.filter((s) => s === 429).length).toBeGreaterThan(0)
  })

  it('rejects an empty phrase', async () => {
    await build()
    expect((await say('good', { text: '   ' })).statusCode).toBe(400)
  })
})

describe('listening over a socket', () => {
  async function open() {
    await app!.ready()
    const ws = await app!.injectWS('/listen', { headers: { origin: 'https://nettelhorst.bulbord.com' } })
    const messages: Record<string, unknown>[] = []
    ws.on('message', (d: Buffer) => messages.push(JSON.parse(d.toString())))
    return { ws, messages }
  }

  it('turns a member\'s audio into requests', async () => {
    const agent = fakeAgent()
    await build(agent)
    const { ws, messages } = await open()
    ws.send(JSON.stringify({ type: 'hello', token: 'good' }))
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'ready' }))
    ws.send(Buffer.alloc(3200))
    await vi.waitFor(() => expect(speaking.audio).toBeGreaterThan(0))
    speaking.events!.onHeard('show a')
    speaking.events!.onPhrase('show a rocket')
    await vi.waitFor(() => expect(messages).toContainEqual({ type: 'phrase', text: 'show a rocket', request: 'show a rocket' }))
    expect(messages).toContainEqual({ type: 'heard', text: 'show a' })
    expect((await settled()).page.title).toBe('show a rocket')
    ws.terminate()
  })

  it('refuses someone who isn\'t signed in', async () => {
    await build()
    const { ws, messages } = await open()
    ws.send(JSON.stringify({ type: 'hello', token: 'nope' }))
    await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: 'error', code: 'login_required' })))
    ws.terminate()
  })
})

describe('phraseAssembler', () => {
  const result = (transcript: string, is_final: boolean, speech_final = false) => ({ type: 'Results', is_final, speech_final, channel: { alternatives: [{ transcript }] } })

  it('builds a phrase from finished segments and ends it on a pause', () => {
    const heard: string[] = []
    const phrases: string[] = []
    const feed = phraseAssembler({ onHeard: (t) => heard.push(t), onPhrase: (t) => phrases.push(t) })
    feed(result('let\'s', false))
    feed(result('let\'s play a', true))
    feed(result('maze', false))
    feed(result('maze game', true, true))
    expect(heard).toEqual(['let\'s', 'let\'s play a', 'let\'s play a maze'])
    expect(phrases).toEqual(['let\'s play a maze game'])
  })

  it('ends a phrase on UtteranceEnd, and ignores empty ones', () => {
    const phrases: string[] = []
    const feed = phraseAssembler({ onHeard: () => {}, onPhrase: (t) => phrases.push(t) })
    feed({ type: 'UtteranceEnd' })
    feed(result('draw a cat', true))
    feed({ type: 'UtteranceEnd' })
    expect(phrases).toEqual(['draw a cat'])
  })
})

describe('deepgramProvider', () => {
  it('connects with the key, sends audio once open, and passes phrases on', () => {
    const sockets: FakeSocket[] = []
    class FakeSocket {
      static OPEN = 1
      readyState = 0
      sent: unknown[] = []
      binaryType = ''
      onopen: (() => void) | null = null
      onmessage: ((e: { data: unknown }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(
        readonly url: string,
        readonly protocols: string[],
      ) {
        sockets.push(this)
      }
      send(d: unknown) {
        this.sent.push(d)
      }
      close() {}
    }
    const phrases: string[] = []
    const stream = deepgramProvider('KEY', FakeSocket as unknown as typeof WebSocket)({ onHeard: () => {}, onPhrase: (t) => phrases.push(t), onClose: () => {} })
    stream.send(new Uint8Array(10))
    expect(sockets[0].url).toContain('encoding=linear16')
    expect(sockets[0].protocols).toEqual(['token', 'KEY'])
    sockets[0].readyState = 1
    sockets[0].onopen!()
    expect(sockets[0].sent).toHaveLength(1)
    sockets[0].onmessage!({ data: JSON.stringify({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'hi genie' }] } }) })
    expect(phrases).toEqual(['hi genie'])
    stream.close()
  })
})

describe('extractPage', () => {
  it('pulls the document and title out of the answer', () => {
    const page = extractPage('Here you go:\n```html\n<!DOCTYPE html><html><head><title> Maze  Chase </title></head></html>\n```')
    expect(page).toEqual({ html: '<!DOCTYPE html><html><head><title> Maze  Chase </title></head></html>', title: 'Maze Chase' })
  })

  it('is null for NO_CHANGE', () => {
    expect(extractPage('NO_CHANGE')).toBeNull()
  })
})

describe('bulbordMemberVerifier', () => {
  const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

  it('accepts an approved member', async () => {
    const verify = bulbordMemberVerifier('http://api', reply(200, { data: { id: MEMBER, approved: true } }))
    expect(await verify('t')).toEqual({ id: MEMBER })
  })

  it('reports a pending account', async () => {
    const verify = bulbordMemberVerifier('http://api', reply(200, { data: { id: MEMBER, approved: false } }))
    expect(await verify('t')).toBe('pending')
  })

  it('rejects a bad token, and caches the answer', async () => {
    const fetchImpl = reply(401, {})
    const verify = bulbordMemberVerifier('http://api', fetchImpl)
    expect(await verify('t')).toBeNull()
    expect(await verify('t')).toBeNull()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('throws (uncached) when Bulbord is down', async () => {
    const verify = bulbordMemberVerifier('http://api', reply(502, {}))
    await expect(verify('t')).rejects.toThrow()
  })
})
