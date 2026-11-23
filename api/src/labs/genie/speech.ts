// Speech to text for Genie (labs/genie/README.md). Browsers' own speech
// recognition only works in a few of them (not in any iPhone browser but
// Safari, not in Firefox, not in the Bulbord app), so the page records the mic
// itself and streams raw audio here; this relays it to Deepgram's live
// transcription and turns its results into phrases.
//
// Audio in: 16 kHz mono 16-bit little-endian PCM, as the page sends it.

export interface SpeechEvents {
  // What's been said in the current phrase so far (finished words + the guess
  // for the ones still being spoken), for the live caption.
  onHeard(text: string): void
  // A whole phrase: the speaker paused.
  onPhrase(text: string): void
  onClose(reason: string): void
}

interface SpeechStream {
  send(audio: Uint8Array): void
  close(): void
}

export type SpeechProvider = (events: SpeechEvents) => SpeechStream

const DEEPGRAM_PARAMS = new URLSearchParams({
  model: 'nova-3',
  language: 'en-US',
  encoding: 'linear16',
  sample_rate: '16000',
  channels: '1',
  interim_results: 'true',
  smart_format: 'true',
  endpointing: '400', // ms of silence that ends a phrase
  utterance_end_ms: '1200', // a backstop when background noise hides the silence
  vad_events: 'true',
})
const KEEPALIVE_MS = 4000 // Deepgram hangs up after ~10s without audio or a KeepAlive

interface DeepgramMessage {
  type?: string
  is_final?: boolean
  speech_final?: boolean
  channel?: { alternatives?: { transcript?: string }[] }
}

// Pure phrase assembly from Deepgram's messages (tested on its own): finished
// segments (`is_final`) build up the phrase; `speech_final` or `UtteranceEnd`
// ends it.
export function phraseAssembler(events: Pick<SpeechEvents, 'onHeard' | 'onPhrase'>) {
  let done: string[] = []
  const flush = () => {
    const phrase = done.join(' ').replace(/\s+/g, ' ').trim()
    done = []
    if (phrase) events.onPhrase(phrase)
  }
  return (message: DeepgramMessage) => {
    if (message.type === 'UtteranceEnd') return flush()
    if (message.type !== 'Results') return
    const text = message.channel?.alternatives?.[0]?.transcript?.trim() ?? ''
    if (message.is_final) {
      if (text) done.push(text)
      if (message.speech_final) flush()
      else if (done.length) events.onHeard(done.join(' '))
    } else if (text || done.length) {
      events.onHeard([...done, text].join(' ').trim())
    }
  }
}

export function deepgramProvider(apiKey: string, WebSocketImpl: typeof WebSocket = WebSocket): SpeechProvider {
  return (events) => {
    let socket: WebSocket | null = null
    let closed = false
    let lastSent = 0
    let queue: Uint8Array[] = [] // audio sent while (re)connecting
    const assemble = phraseAssembler(events)

    // Connect lazily, and again after Deepgram hangs up: the page only sends
    // audio while someone's talking, so a long quiet stretch can end it.
    function connect() {
      const ws = new WebSocketImpl(`wss://api.deepgram.com/v1/listen?${DEEPGRAM_PARAMS}`, ['token', apiKey])
      ws.binaryType = 'arraybuffer'
      socket = ws
      ws.onopen = () => {
        for (const chunk of queue) ws.send(chunk)
        queue = []
        lastSent = Date.now()
      }
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') return
        try {
          assemble(JSON.parse(e.data) as DeepgramMessage)
        } catch {
          // not JSON: ignore
        }
      }
      ws.onclose = () => {
        if (socket === ws) socket = null
      }
      ws.onerror = () => {
        if (socket === ws) socket = null
      }
    }

    const keepAlive = setInterval(() => {
      if (socket?.readyState === WebSocketImpl.OPEN && Date.now() - lastSent > KEEPALIVE_MS) {
        socket.send(JSON.stringify({ type: 'KeepAlive' }))
        lastSent = Date.now()
      }
    }, 1000)

    return {
      send(audio) {
        if (closed) return
        if (!socket) connect()
        if (socket!.readyState === WebSocketImpl.OPEN) {
          socket!.send(audio)
          lastSent = Date.now()
        } else if (queue.length < 100) queue.push(audio)
      },
      close() {
        if (closed) return
        closed = true
        clearInterval(keepAlive)
        if (socket?.readyState === WebSocketImpl.OPEN) socket.send(JSON.stringify({ type: 'CloseStream' }))
        else socket?.close()
        socket = null
        events.onClose('closed')
      },
    }
  }
}
