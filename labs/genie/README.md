# Genie

One shared screen that listens. Members say what they'd like to see ("let's
play a maze game", "what's the weather", "draw an elephant juggling", "make it
purple") and the page changes for everyone watching it. There's no history and
no navigation: the URL never changes, the page just updates. Feedback #192,
built 2026-11-20.

- Page: `web/public/labs/genie/index.html` (served at `/labs/genie/`)
- Server: `api/src/labs/genie/`, run as **its own Railway service, `genie`**
  (`https://genie-production-9a12f1ec.up.railway.app`), not inside Bulbord's
  API. It's the first lab with its own service, because it makes AI calls
  (labs/README.md: heavier or riskier work gets its own service).
- Data: schema `lab_genie` (tables `genie_pages`, `genie_requests`)

## Decisions (Ben, 2026-11-20)

- **The mic hears everything**, not only a wake word. Every finished phrase
  goes to a cheap, fast gate (Claude Haiku 5.5, ~1s), which decides whether
  it's a request and rebuilds the whole request from the phrases just before it
  (speech recognition splits sentences at pauses; it also fixes mis-hearings
  like "hackman" → "Pac-Man"). Only real requests reach the genie (Claude Opus
  5.5), which writes the new page. Chatter is never stored or shown to anyone.
- **Members talk, anyone watches.** Visitors see the live screen; the mic and
  type buttons send them to sign in.
- **Pictures and videos are drawn by Claude** (SVG/canvas art, animations); no
  image-generation provider.
- **Own Railway service** for isolation.

## Decisions (Ben, 2026-11-23)

- **Nothing works until the microphone is on.** The page opens on a gate that
  asks for it straight away (and again after a pause or a refusal); only a
  listening Genie shows the screen. Typing is a fallback once listening.
- **What Genie makes is only ever a client-side page**: no backend, no server
  it can change. Storage is the viewer's own device only.
- **Fast and in phases**: the screen starts conjuring the instant a wish is
  taken (a different effect, palette and line each time), a quick sketch shows
  within seconds, and the real page replaces it when it's done.

## How it works

- **Listening works the same in every browser** (Ben, 2026-11-23: "Safari
  only is not a viable solution"). Browsers' own speech recognition is out:
  it only works in Safari and Chrome, and on iPhone every browser but Safari
  exposes `webkitSpeechRecognition` without it ever prompting or listening
  ([WebKit bug 239816](https://bugs.webkit.org/show_bug.cgi?id=239816)).
  Instead the page records the mic itself (`getUserMedia` → an AudioWorklet,
  ScriptProcessor where there's none), downsamples to 16 kHz 16-bit mono, and
  streams it over a WebSocket (`GET /listen`) to Genie's server, which relays
  it to **Deepgram** live transcription (`speech.ts`, nova-3) and runs each
  finished phrase through the gate. The page gets back `heard` (live caption)
  and `phrase` (with the request, if any).
- **Cost control:** audio is only sent while someone's talking. A level gate
  in the page opens on speech (with 0.4s from just before) and stays open 1.5s
  after, so Deepgram hears the pause that ends a phrase. The server keeps
  Deepgram's socket alive in silence, reconnects when it's dropped, allows one
  stream per member and 12 at once, and stops a member after 30 minutes of
  audio in an hour. Deepgram bills by audio seconds sent.
- **The gate.** On load the page asks for the microphone at once (a browser
  that needs a tap gets a "Turn on the microphone" button: the audio context
  is created and resumed inside that tap). A full-screen gate covers everything
  until the mic, audio and socket are all running; the mic button pauses (back
  to the gate). It explains a blocked mic, a missing one, or a server problem
  (e.g. no Deepgram key). **Inside the iOS app it can't work yet**: the app
  has no `NSMicrophoneUsageDescription` (asking for the mic without it crashes
  the app), so the gate offers a link to copy into a browser. That needs the
  Info.plist key and a new TestFlight build. The "type a wish" box (behind the
  gate, skips the gate model) stays as a fallback.
- `POST /say {text, typed?}` with the member's Bulbord token. The server checks
  the token by calling Bulbord's public `GET /auth/me` (it imports nothing
  from Bulbord) and accepts only approved members (cached 5 min).
- **Phases.** The moment a request is accepted the page starts a conjuring
  effect over the screen (typed: instantly; heard: once the gate answers,
  ~1s). The server then runs two calls side by side: a **sketch** (Claude
  Haiku 5.5, low effort, a tiny first take: ~4-5s) pushed as a `draft`, and
  the real page (Opus) which replaces it. The sketch answers `SKIP` for small
  tweaks to what's showing ("make it purple"), so the current page stays
  until the real change lands.
- **A new request doesn't wait**: it aborts the build in progress and starts
  again with every request so far, oldest first (at most 6), given the current
  page's HTML so "make it faster" changes what's there.
- Everyone gets the page, the draft and progress ("Conjuring … 12s · 3,400
  characters written") pushed over server-sent events (`GET /stream`;
  `GET /state` for a one-off read).
- Limits (in memory): 30 phrases a minute and 10 requests per 10 minutes per
  member, at most 6 queued, 60 new pages an hour for everyone.
- Rough timings: weather ~25s, a drawing ~25s, a game ~1.5 min.

## The sandbox

The screen is an `<iframe sandbox="allow-scripts">` showing Genie's HTML as
`srcdoc`. With no `allow-same-origin`, the page runs in an opaque origin: it
can't read the parent page, Bulbord's sign-in token or any storage (checked in
a headless browser: both blocked), can't open popups, submit forms or navigate
the top window, and gets no microphone or camera. The parent prepends a
Content-Security-Policy so scripts load only inline or from
cdnjs/jsdelivr/unpkg, and `fetch` reaches only a few read-only data APIs
(Open-Meteo's forecast/geocoding/air-quality and en.wikipedia.org); every
other server is blocked, so a Genie page can't post anything anywhere. Images
and fonts may still load from any https URL (reads only). The genie's prompt
(`SANDBOX_RULES` in `agent.ts`) lists the same limits; change both together.

**Storage** is a shim: the parent injects a `localStorage`/`sessionStorage`
stand-in into the iframe ahead of the page's own code, seeded from the
parent's `localStorage['genie_page_storage']` (≤512 KB). Changes come back by
`postMessage` and are saved there, so a high score stays on that viewer's
device and nothing goes to a server. The iframe never sees any other key.
Checked in Chromium and WebKit: storage persists, `fetch` to another host is
blocked.

On the server side, Genie is a separate process with its own database login
that can only use `lab_genie`, and its only way into Bulbord is the public
`/auth/me`. A crash or runaway can't take Bulbord's API down. In
`scripts/railway-deploy-images.sh` it's marked optional: a failed Genie deploy
warns but doesn't fail Bulbord's deploy.

## Settings (Railway variables on `genie`)

| Variable | |
|---|---|
| `ANTHROPIC_API_KEY` | same key as the API |
| `DEEPGRAM_API_KEY` | live speech-to-text. Unset = the page says Genie can't listen. |
| `BULBORD_API_URL` | `https://api-production-a551.up.railway.app` |
| `GENIE_DATABASE_URL` | the `lab_genie` login (internal host). Its password is derived from `SESSION_SECRET` the same way as other labs (`provisionLabDatabase('genie')` in `api/src/labs/sandbox.ts`), set once by hand. If `SESSION_SECRET` is rotated, re-run that and update this. Unset = state kept in memory. |
| `GENIE_ALLOWED_ORIGINS` | `https://nettelhorst.bulbord.com` |
| `GENIE_EFFORT` | `low` / `medium` (default) / `high` |
| `GENIE_FAST` | `1` turns on fast mode: about 2.5x faster pages at 2x the price |
| `PORT` | `8080` (the domain's target port) |

Start command: `node dist/labs/genie/server.js`; health check `/health`.

## Local

`cd api && npm run genie:dev` (port 3002, reads `api/.env`, checks sign-ins
against the local API on 3001, keeps state in memory). The page uses
`http://localhost:3002` on localhost (or `localStorage.genieApiPort`).

## Removing it

Delete the `genie` Railway service and its row in
`scripts/railway-deploy-images.sh`, then the lab's folders, its `LabsPage` row,
its knip entry and `genie:dev` script, and
`DROP SCHEMA lab_genie CASCADE; DROP ROLE lab_genie;`.
