import cors from '@fastify/cors'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'

import type { GenieAgent } from './agent.js'
import type { VerifyMember } from './members.js'
import type { SpeechProvider } from './speech.js'
import type { GeniePage, GenieStore } from './store.js'

// Genie (Labs, feedback #192): one shared page that everyone watching sees,
// changed by what members say near it. Runs as its own Railway service
// (server.ts), so nothing here can affect Bulbord.
//
//   GET  /state   the current page and what Genie is working on (public)
//   GET  /stream  the same, pushed as server-sent events (public)
//   POST /say     a member's phrase: {text, typed?} with their Bulbord token
//   GET  /listen  a WebSocket: the member's mic audio in, what was heard and
//                 the requests found in it out (see the page and speech.ts)
//
// A heard phrase goes through the gate (is it a request?); a typed one is
// always a request. Genie answers fast and in phases: the moment a request is
// accepted, everyone's screen starts conjuring (the page shows that from the
// `working` event), a quick sketch (draft) follows within seconds, and the
// real page replaces it when it's done. A request that arrives while a page is
// being made doesn't wait: it stops that build and starts a new one with every
// request so far, oldest first.

export interface GenieDeps {
  agent: GenieAgent
  store: GenieStore
  verifyMember: VerifyMember
  speech: SpeechProvider | null // null: no speech-to-text configured
  allowedOrigins: string[]
  logger?: boolean
  now?: () => number
}

const MAX_PHRASE = 500
const RECENT_MS = 30_000
const RECENT_KEEP = 4
const MAX_PENDING = 6
// Limits, so an always-on mic can't run up a bill.
const PHRASES_PER_MINUTE = 30 // per member, gate calls
const REQUESTS_PER_10_MIN = 10 // per member, requests that reach the genie
const PAGES_PER_HOUR = 60 // everyone together
const PROGRESS_EVERY_MS = 1500
// Live speech-to-text is billed by the second of audio, and the page only
// sends audio while someone's talking; these cap a stuck-open mic.
const MAX_STREAMS = 12 // everyone together
const AUDIO_SECONDS_PER_HOUR = 30 * 60 // per member
const BYTES_PER_SECOND = 32_000 // 16 kHz, 16-bit, mono
const MAX_FRAME = 64 * 1024

interface Working {
  requests: string[]
  startedAt: string
  chars: number
}

type Event =
  | { type: 'page'; page: GeniePage | null }
  | { type: 'draft'; html: string | null } // a quick sketch shown until the page is ready
  | { type: 'working'; working: Working | null }
  | { type: 'notice'; message: string }

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

// Times of recent events per key, for "at most N in the last W ms".
function windowLimiter(limit: number, windowMs: number, now: () => number) {
  const hits = new Map<string, number[]>()
  return (key: string) => {
    const t = now()
    const recent = (hits.get(key) ?? []).filter((at) => t - at < windowMs)
    if (recent.length >= limit) {
      hits.set(key, recent)
      return false
    }
    recent.push(t)
    hits.set(key, recent)
    return true
  }
}

export async function buildGenieApp(deps: GenieDeps) {
  const now = deps.now ?? Date.now
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 16 * 1024 })
  const originAllowed = (origin: string | undefined) => !origin || deps.allowedOrigins.includes(origin)
  await app.register(cors, { origin: (origin, cb) => cb(null, originAllowed(origin)) })
  await app.register(websocket, { options: { maxPayload: MAX_FRAME } })

  const phraseLimit = windowLimiter(PHRASES_PER_MINUTE, 60_000, now)
  const requestLimit = windowLimiter(REQUESTS_PER_10_MIN, 10 * 60_000, now)
  const pageLimit = windowLimiter(PAGES_PER_HOUR, 60 * 60_000, now)

  // Phrases each member's mic heard in the last few seconds, in memory only,
  // so the gate can join a request split across pauses.
  const recent = new Map<string, { text: string; at: number }[]>()
  let page: GeniePage | null | undefined // undefined = not loaded yet
  let working: Working | null = null
  let draft: string | null = null
  let pending: { text: string; memberId: string }[] = []
  let job: AbortController | null = null
  const clients = new Set<FastifyReply['raw']>()

  async function currentPage() {
    if (page === undefined) page = await deps.store.currentPage()
    return page
  }

  function broadcast(event: Event) {
    const data = `data: ${JSON.stringify(event)}\n\n`
    for (const raw of clients) raw.write(data)
  }

  async function runQueue() {
    if (working || pending.length === 0) return
    const batch = pending
    pending = []
    const requests = batch.map((b) => b.text)
    if (!pageLimit('all')) {
      draft = null
      broadcast({ type: 'draft', html: null })
      broadcast({ type: 'notice', message: 'Genie needs a short rest. Try again in a few minutes.' })
      await Promise.all(batch.map((b) => deps.store.logRequest({ memberId: b.memberId, text: b.text, outcome: 'rate_limited' }).catch(() => {})))
      return
    }
    const controller = new AbortController()
    job = controller
    const mine = { requests, startedAt: new Date(now()).toISOString(), chars: 0 }
    working = mine
    broadcast({ type: 'working', working })
    let lastProgress = 0
    let outcome = 'failed'
    try {
      const current = await currentPage()
      // The sketch runs alongside the real build; it's shown only if it
      // arrives while this build is still the one running.
      void deps.agent
        .sketch({ requests, showing: current?.title ?? '' }, controller.signal)
        .then((sketch) => {
          if (!sketch || working !== mine || controller.signal.aborted) return
          draft = sketch.html
          broadcast({ type: 'draft', html: draft })
        })
        .catch(() => {})
      const made = await deps.agent.makePage(
        { requests, currentHtml: current?.html ?? null },
        (chars) => {
          if (working !== mine) return
          mine.chars = chars
          if (now() - lastProgress >= PROGRESS_EVERY_MS) {
            lastProgress = now()
            broadcast({ type: 'working', working })
          }
        },
        controller.signal,
      )
      if (controller.signal.aborted) throw new Error('preempted')
      if (made) {
        page = await deps.store.savePage({ ...made, request: requests.join(' / '), memberIds: [...new Set(batch.map((b) => b.memberId))] })
        broadcast({ type: 'page', page })
        outcome = 'page'
      } else {
        outcome = 'no_change'
        broadcast({ type: 'notice', message: `Genie left the page as it is (“${requests.at(-1)}”).` })
      }
    } catch (err) {
      if (controller.signal.aborted) outcome = 'preempted'
      else {
        app.log.error({ err }, 'genie: making the page failed')
        broadcast({ type: 'notice', message: `Genie couldn't do that one (“${requests.at(-1)}”). Try saying it another way.` })
      }
    } finally {
      job = null
      working = null
      if (outcome === 'preempted') {
        // Start over at once with these requests and the new one(s); the
        // screen keeps conjuring (no `working: null` in between).
        pending = [...batch, ...pending].slice(-MAX_PENDING)
      } else {
        draft = null
        broadcast({ type: 'draft', html: null })
        broadcast({ type: 'working', working: null })
        await Promise.all(batch.map((b) => deps.store.logRequest({ memberId: b.memberId, text: b.text, outcome }).catch(() => {})))
      }
      void runQueue()
    }
  }

  async function requireMember(request: FastifyRequest) {
    const header = request.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) throw new HttpError(401, 'Sign in to talk to Genie', 'login_required')
    const member = await deps.verifyMember(token)
    if (member === 'pending') throw new HttpError(403, 'Your account is waiting for approval', 'pending_approval')
    if (!member) throw new HttpError(401, 'Sign in to talk to Genie', 'login_required')
    return member
  }

  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { message: err.message, code: err.code } })
    const status = (err as { statusCode?: number }).statusCode
    if (status && status < 500) return reply.code(status).send({ error: { message: (err as Error).message } })
    app.log.error({ err }, 'genie: request failed')
    return reply.code(500).send({ error: { message: 'Something went wrong' } })
  })

  app.get('/health', async () => ({ ok: true }))

  app.get('/state', async () => ({ data: { page: await currentPage(), draft, working } }))

  app.get('/stream', async (request, reply) => {
    const origin = request.headers.origin
    if (!originAllowed(origin)) return reply.code(403).send({ error: { message: 'Origin not allowed' } })
    const current = await currentPage()
    reply.hijack()
    const raw = reply.raw
    raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
    })
    raw.write(`retry: 3000\n\n`)
    raw.write(`data: ${JSON.stringify({ type: 'page', page: current } satisfies Event)}\n\n`)
    raw.write(`data: ${JSON.stringify({ type: 'draft', html: draft } satisfies Event)}\n\n`)
    raw.write(`data: ${JSON.stringify({ type: 'working', working } satisfies Event)}\n\n`)
    clients.add(raw)
    const ping = setInterval(() => raw.write(`: ping\n\n`), 25_000)
    request.raw.on('close', () => {
      clearInterval(ping)
      clients.delete(raw)
    })
  })

  // A phrase from a member: heard ones go through the gate, typed ones are
  // requests as they are. Returns the request it made, if any.
  async function handlePhrase(memberId: string, raw: string, typed: boolean) {
    const phrase = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_PHRASE)
    if (!phrase) throw new HttpError(400, 'Say something first')
    if (!phraseLimit(memberId)) throw new HttpError(429, 'Genie is hearing a lot from you. Give it a moment.', 'rate_limited')

    let requestText: string | null = phrase
    if (!typed) {
      const t = now()
      const mine = (recent.get(memberId) ?? []).filter((r) => t - r.at < RECENT_MS)
      const showing = (await currentPage())?.title ?? ''
      const gate = await deps.agent.gate({ phrase, recent: mine.map((r) => r.text), showing })
      requestText = gate.request
      // A phrase that completed a request is used up; otherwise keep it as context.
      recent.set(memberId, requestText ? [] : [...mine, { text: phrase, at: t }].slice(-RECENT_KEEP))
    }
    if (!requestText) return null

    if (!requestLimit(memberId)) throw new HttpError(429, 'That’s a lot of wishes. Give Genie a few minutes.', 'rate_limited')
    if (pending.length >= MAX_PENDING) throw new HttpError(429, 'Genie already has a lot to do. Try again in a moment.', 'busy')
    pending.push({ text: requestText, memberId })
    if (job) job.abort() // runQueue restarts with this request included
    else void runQueue()
    return requestText
  }

  app.post('/say', async (request) => {
    const member = await requireMember(request)
    const body = (request.body ?? {}) as { text?: unknown; typed?: unknown }
    const request_ = await handlePhrase(member.id, typeof body.text === 'string' ? body.text : '', body.typed === true)
    return { data: { request: request_ } }
  })

  // --- live listening ---
  // The page opens this socket, sends {type:'hello', token} first, then binary
  // audio frames. It gets back {type:'ready'}, {type:'heard', text} as words
  // come in, {type:'phrase', text, request} when a phrase ends, and
  // {type:'error', code, message} before a close.
  const streams = new Map<string, { close: () => void }>() // one per member
  const audioLimit = new Map<string, { hourStart: number; bytes: number }>()

  app.get('/listen', { websocket: true }, (socket, request) => {
    const send = (message: object) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
    }
    const fail = (code: string, message: string) => {
      send({ type: 'error', code, message })
      socket.close(1008, code)
    }
    if (!originAllowed(request.headers.origin)) return fail('origin', 'Origin not allowed')
    if (!deps.speech) return fail('unavailable', 'Genie can’t listen right now (no speech service is set up).')

    let memberId: string | null = null
    let stream: ReturnType<SpeechProvider> | null = null
    const helloTimer = setTimeout(() => fail('login_required', 'Sign in to talk to Genie'), 10_000)
    const close = () => {
      clearTimeout(helloTimer)
      stream?.close()
      stream = null
      if (memberId && streams.get(memberId)?.close === close) streams.delete(memberId)
    }

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        if (memberId) return
        let token = ''
        try {
          const hello = JSON.parse(data.toString()) as { type?: string; token?: unknown }
          if (hello.type === 'hello' && typeof hello.token === 'string') token = hello.token
        } catch {
          // fall through: no token
        }
        clearTimeout(helloTimer)
        if (!token) return fail('login_required', 'Sign in to talk to Genie')
        deps.verifyMember(token).then(
          (member) => {
            if (socket.readyState !== socket.OPEN) return
            if (member === 'pending') return fail('pending_approval', 'Your account is waiting for approval')
            if (!member) return fail('login_required', 'Sign in to talk to Genie')
            streams.get(member.id)?.close() // a member listens from one place at a time
            if (streams.size >= MAX_STREAMS) return fail('busy', 'Too many people are talking to Genie right now. Try again soon.')
            memberId = member.id
            streams.set(member.id, { close })
            const id = member.id
            stream = deps.speech!({
              onHeard: (text) => send({ type: 'heard', text }),
              onPhrase: (text) => {
                send({ type: 'heard', text: '' })
                handlePhrase(id, text, false).then(
                  (made) => send({ type: 'phrase', text, request: made }),
                  (err) => send({ type: 'notice', message: err instanceof HttpError ? err.message : 'Genie didn’t catch that.' }),
                )
              },
              onClose: () => {},
            })
            send({ type: 'ready' })
          },
          () => fail('unavailable', 'Can’t check your sign-in right now.'),
        )
        return
      }
      if (!memberId || !stream) return
      const t = now()
      const used = audioLimit.get(memberId)
      const window = used && t - used.hourStart < 60 * 60_000 ? used : { hourStart: t, bytes: 0 }
      window.bytes += data.length
      audioLimit.set(memberId, window)
      if (window.bytes > AUDIO_SECONDS_PER_HOUR * BYTES_PER_SECOND) return fail('rate_limited', 'Genie has listened to a lot from you this hour. Take a break and come back.')
      stream.send(new Uint8Array(data.buffer, data.byteOffset, data.length))
    })
    socket.on('close', close)
    socket.on('error', close)
  })

  app.addHook('onClose', async () => {
    for (const s of [...streams.values()]) s.close()
    for (const raw of clients) raw.end()
    clients.clear()
  })

  return app
}
