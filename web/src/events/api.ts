import { API_URL } from '../config'
import { authHeaders } from '../auth/token'
import type { UploadedImage } from '../uploads/api'
import { localToInstantIso, viewerTimeZone } from '../timezone'
import type { RepeatPattern } from './repeat'

export type InterestStatus = 'interested' | 'dismissed'

export interface Event {
  id: string
  title: string
  description: string | null
  // The real UTC instants — render these in the viewer's own zone (see
  // ../timezone.ts's localTiming). start_date/start_time/end_time are the
  // derived Chicago wall-clock views; start_date is what an all-day event
  // shows, since it has no clock time to convert.
  starts_at: string
  ends_at: string | null
  start_date: string
  start_time: string | null
  end_time: string | null
  all_day: boolean
  address: string | null
  location_name: string | null
  source_url: string | null
  image_url: string | null
  thumbnail_url: string | null
  interest_status: InterestStatus | null
  interested_count: number
  // In interest order, with the viewer's own name already replaced with "You"
  // (feedback #43 — icon-stack teaser needs a photo/initials per person, not
  // just names).
  interested_people: { name: string; avatar_url: string | null }[]
  // Any logged-in member (feedback #141, 2026-09-07 — reverses the original
  // creator-only rule, including for system-sourced events).
  can_edit: boolean
  // Still creator-only, no admin override — deletion is materially more
  // destructive than an edit (always visible/attributed/reversible via
  // edit history), and #141 only asked for editability.
  can_delete: boolean
  // Present only for member self-service posts (feedback #46); null for
  // system-sourced events, which have no submitter. Used to attribute the
  // post and as a placeholder image fallback when the event has no photo
  // of its own (feedback, 2026-08-03).
  submitted_by: { name: string; avatar_url: string | null } | null
  // Optional subject category (feedback #97) — see topics.ts's fixed list.
  // Null for an unclassified/older event, not defaulted to "Other".
  topic: string | null
}

// Fields a member supplies when submitting or editing their own event
// (feedback #46). Only title, address ("location"), and start_date are
// required — enforced both here (disabled submit button) and server-side.
// start_date/start_time/end_time are the member's own local wall-clock
// entry; eventRequestBody() below turns them into real instants on send.
export interface EventInput {
  title: string
  description: string
  start_date: string
  start_time: string
  end_time: string
  all_day: boolean
  location_name: string
  address: string
  source_url: string
  image_url: string | null
  thumbnail_url: string | null
  topic: string
  // Feedback #173: post as a repeating event; start_date is the first
  // occurrence. Only honored by POST /events.
  repeat?: RepeatPattern
  // Only ever set by the photo-extraction flow (AddEventChoice.tsx) — its
  // presence tells POST /events to also register source_url as a crawlable
  // event_sources row (feedback, 2026-08-23). Never shown/edited in the UI.
  source_name?: string
}

export interface InterestedUser {
  id: string
  name: string
  avatar_url: string | null
}

export interface EventComment {
  id: string
  event_id: string
  body: string
  created_at: string
  updated_at: string
  author_id: string
  author_name: string | null
  author_avatar_url: string | null
  can_edit: boolean
  can_delete: boolean
}

export interface EventSource {
  id: string
  name: string
  url: string
  type: string
  // Events from this source that are actually approved + upcoming right now
  // — not an all-time count of everything ever ingested from it.
  event_count: number
}

interface SourceEvent {
  id: string
  title: string
  start_date: string
  status: string
}

export interface EventSourceDetail extends EventSource {
  notes: string | null
  is_active: boolean
  // Always fetch through a headless browser (JavaScript-built pages).
  render_js: boolean
  // Events may be more than 1 mile from Nettelhorst (passes the distance check).
  distance_exempt: boolean
  last_checked_at: string | null
  last_event_added_at: string | null
  is_stale: boolean
  // Upcoming events from this source (any status), soonest first —
  // event_count (inherited above) is the approved subset of these.
  events: SourceEvent[]
  // Past events from this source (any status), most recent first.
  past_events: SourceEvent[]
}

interface EventsResponse {
  data: Event[]
  has_more: boolean
  next_cursor: string | null
  // Occurrences suppressed by the next-occurrence collapse across the whole
  // upcoming window (feedback #48), not just this page — 0 whenever
  // include_hidden was requested, since nothing is left hidden in that case.
  hidden_count: number
}

interface EventResponse {
  data: Event
}

interface EventSourceResponse {
  data: EventSource
}

interface EventCommentsResponse {
  data: EventComment[]
  has_more: boolean
  next_cursor: string | null
}

interface EventCommentResponse {
  data: EventComment
}

interface InterestedUsersResponse {
  data: InterestedUser[]
}

interface EventSourceDetailResponse {
  data: EventSourceDetail
}

export interface FetchEventsResult {
  events: Event[]
  // hidden_count is the same total on every page, so only the first page's
  // value is kept (feedback #48).
  hiddenCount: number
}

// Feedback #97's topic + hours-of-day-range filters — shared query-param
// shape between the paginated list (fetchEvents below) and the calendar
// week view (fetchEventsForWeek).
export interface EventFilters {
  topics?: string[]
  afterTime?: string // 'HH:MM'
  beforeTime?: string // 'HH:MM'
}

// Local wall-clock entry -> the request body the API stores: real UTC
// instants for a timed event, or just the calendar date for an all-day one.
function eventRequestBody(input: EventInput) {
  const { start_time, end_time, start_date, ...rest } = input
  if (input.all_day || !start_time) return { ...rest, start_date, all_day: true }
  return {
    ...rest,
    all_day: false,
    starts_at: localToInstantIso(start_date, start_time),
    ends_at: end_time ? localToInstantIso(start_date, end_time) : null,
  }
}

function applyFilterParams(url: URL, filters?: EventFilters) {
  // Hours filters and the week's day boundaries are read in the viewer's zone.
  url.searchParams.set('tz', viewerTimeZone())
  if (filters?.topics?.length) url.searchParams.set('topics', filters.topics.join(','))
  if (filters?.afterTime) url.searchParams.set('after_time', filters.afterTime)
  if (filters?.beforeTime) url.searchParams.set('before_time', filters.beforeTime)
}

// GET /events paginates (100/page max) — loop through every page rather than
// silently showing only the chronologically-soonest page. Fine at this app's
// scale (low hundreds of events at most); a true infinite-scroll UI would be
// overkill for a family app's event list.
export async function fetchEvents(options?: { includeHidden?: boolean } & EventFilters): Promise<FetchEventsResult> {
  const all: Event[] = []
  let cursor: string | null = null
  let hiddenCount = 0
  let firstPage = true

  for (;;) {
    const url = new URL(`${API_URL}/events`)
    url.searchParams.set('limit', '100')
    if (cursor) url.searchParams.set('cursor', cursor)
    if (options?.includeHidden) url.searchParams.set('include_hidden', 'true')
    applyFilterParams(url, options)

    const response = await fetch(url, { headers: authHeaders() })
    if (!response.ok) {
      throw new Error(`Failed to fetch events: ${response.status}`)
    }
    const body = (await response.json()) as EventsResponse
    all.push(...body.data)
    if (firstPage) {
      hiddenCount = body.hidden_count
      firstPage = false
    }

    if (!body.has_more || !body.next_cursor) break
    cursor = body.next_cursor
  }

  return { events: all, hiddenCount }
}

interface EventsWeekResponse {
  data: Event[]
}

// Calendar week view (feedback #97) — every real occurrence in a
// Sunday-Saturday week (weekStart = that Sunday, 'YYYY-MM-DD'), not the
// next-occurrence-collapsed set fetchEvents returns.
export async function fetchEventsForWeek(weekStart: string, filters?: EventFilters): Promise<Event[]> {
  const url = new URL(`${API_URL}/events/week`)
  url.searchParams.set('start', weekStart)
  applyFilterParams(url, filters)

  const response = await fetch(url, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch week events: ${response.status}`)
  }
  const body = (await response.json()) as EventsWeekResponse
  return body.data
}

export async function createEvent(input: EventInput): Promise<Event> {
  const response = await fetch(`${API_URL}/events`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(eventRequestBody(input)),
  })
  if (!response.ok) {
    throw new Error(`Failed to create event: ${response.status}`)
  }
  const body = (await response.json()) as EventResponse
  return body.data
}

// Mirrors api/src/events/photo-extraction.ts's ExtractedEventFields — a
// candidate, not a created Event, so AddEventModal.tsx can hand it straight
// into EventForm's `initial` prop for review before anything is ever posted
// (feedback #93). Stage 1 only (vision, fast) — no source_name, since that
// only ever comes from stage 2's live search (findEventSource, below).
type AdditionalExtractedEvent = Pick<ExtractedEventFields, 'title' | 'description' | 'start_date' | 'start_time' | 'end_time' | 'all_day'>

export interface ExtractedEventFields {
  title: string
  description?: string
  start_date: string
  start_time?: string
  end_time?: string
  all_day: boolean
  address?: string
  location_name?: string
  source_url?: string
  topic?: string
  // A stated repeat schedule the extraction found (feedback #173).
  recurrence?: RepeatPattern
  // Feedback #180: the other distinct events on the same poster (a film
  // series, a lineup) — photo extraction only. Each shares the top-level
  // place/source/topic; AddEventModal posts them alongside the form's event.
  additional_events?: AdditionalExtractedEvent[]
}

interface ExtractFromPhotoResponse {
  data: ExtractedEventFields | null
}

// Stage 1 of 2 (feedback, 2026-08-23) — vision only, fast. AddEventModal.tsx
// calls this first and shows the review form the instant it resolves.
// `note` (feedback #165, 2026-09-14): a member's own free-text instructions
// for a retry — passed straight through to the extraction call, and also
// recorded server-side into a shared, growing library of past retry
// strategies future retries (on any event) get shown too.
// A dropped connection is not "nothing found" (feedback #180, 2026-10-04: a
// retry's request died after 5s on cellular, the server finished the work, and
// the app said "Still couldn't find those details"). The extraction calls are
// safe to repeat, so a network failure (fetch rejecting, not an HTTP error
// status) is retried once; if that fails too, ConnectionLostError tells the
// caller to say so honestly.
export class ConnectionLostError extends Error {
  constructor() {
    super('The connection dropped before the server answered')
  }
}

async function fetchRetryingOnDrop(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    try {
      return await fetch(url, init)
    } catch {
      throw new ConnectionLostError()
    }
  }
}

export async function extractEventFieldsFromPhoto(imageUrl: string, note?: string): Promise<ExtractedEventFields | null> {
  const response = await fetchRetryingOnDrop(`${API_URL}/events/extract-from-photo`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { image_url: imageUrl, note } : { image_url: imageUrl }),
  })
  if (!response.ok) {
    throw new Error(`Failed to extract event from photo: ${response.status}`)
  }
  const body = (await response.json()) as ExtractFromPhotoResponse
  return body.data
}

export interface DiscoveredEventSource {
  source_url: string
  source_name: string
  // A real, confirmed street address for the venue, only when the search
  // found one it's genuinely confident in (feedback, 2026-08-23: "the
  // address is a specific thing that Google Maps would always get right")
  // — many posters name a well-known venue with no printed street address
  // at all, so this is a second thing worth finding in the same search
  // that already looks up the hosting organization's own page.
  address?: string
}

interface FindEventSourceResponse {
  data: DiscoveredEventSource | null
}

// Stage 2 of 2 — a slower live web search for the event's real hosting
// organization, called only when stage 1 didn't already find a URL printed
// on the poster. AddEventModal.tsx runs this in the background, in
// parallel with the member already reviewing/editing stage 1's result, and
// applies whatever it finds (or doesn't) without blocking anything.
export async function findEventSource(fields: {
  title: string
  location_name?: string
  address?: string
}): Promise<DiscoveredEventSource | null> {
  const response = await fetchRetryingOnDrop(`${API_URL}/events/find-event-source`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
  if (!response.ok) {
    throw new Error(`Failed to find event source: ${response.status}`)
  }
  const body = (await response.json()) as FindEventSourceResponse
  return body.data
}

interface ExtractFromDescriptionResponse {
  data: ExtractedEventFields | null
}

// Description-to-listing extraction (feedback #133), stage 1 of 2 — the
// same shape as extractEventFieldsFromPhoto above, this time starting from
// a member-typed sentence instead of a photo. Fast, no web search: reads
// whatever the description already states outright. Unlike the photo
// flow, a missing start_date doesn't mean "couldn't extract anything" —
// see toStage1Fields's own comment in api/src/events/description-
// extraction.ts — so `start_date` can legitimately come back empty even
// when `data` itself isn't null.
// `note`: same retry-instructions/strategies-library mechanism as
// extractEventFieldsFromPhoto above.
export async function extractEventFieldsFromDescription(description: string, note?: string): Promise<ExtractedEventFields | null> {
  const response = await fetchRetryingOnDrop(`${API_URL}/events/extract-from-description`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { description, note } : { description }),
  })
  if (!response.ok) {
    throw new Error(`Failed to extract event from description: ${response.status}`)
  }
  const body = (await response.json()) as ExtractFromDescriptionResponse
  return body.data
}

// A superset of DiscoveredEventSource above — the description flow's stage
// 2 search is responsible for finding the whole event (date/time/address
// included), not just its source, since a typed description frequently
// can't supply those on its own the way a photographed poster almost
// always can. Every field is optional; AddEventModal.tsx only ever
// applies one to a form field that's still empty. No `all_day` here — see
// api/src/events/description-extraction.ts's identical interface for why:
// it's derived from start_time's presence, not asked of the model, so
// there's nothing for this shape to carry.
export interface DiscoveredEventDetails {
  source_url?: string
  source_name?: string
  title?: string
  description?: string
  start_date?: string
  start_time?: string
  end_time?: string
  address?: string
  location_name?: string
  topic?: string
}

interface FindEventDetailsResponse {
  data: DiscoveredEventDetails | null
}

// Description-to-listing extraction, stage 2 of 2 — always worth calling
// for this flow (unlike findEventSource above, which the photo flow only
// calls conditionally), since even a fully-successful stage 1 still
// benefits from a confirmed real source page, and a stage-1 failure means
// this is the only remaining path to a usable result. Takes the raw
// description text (not just stage 1's structured fields) plus whatever
// stage 1 already found, so the search has real context to work from.
export async function findEventDetailsFromDescription(
  description: string,
  alreadyKnown: Partial<ExtractedEventFields>,
): Promise<DiscoveredEventDetails | null> {
  const response = await fetchRetryingOnDrop(`${API_URL}/events/find-event-details-from-description`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ description, fields: alreadyKnown }),
  })
  if (!response.ok) {
    throw new Error(`Failed to find event details: ${response.status}`)
  }
  const body = (await response.json()) as FindEventDetailsResponse
  return body.data
}

interface FindEventImageResponse {
  data: UploadedImage | null
}

// Description-to-listing extraction, stage 3 — a real photo search run and
// shown *before* the member ever taps Post (feedback, 2026-09-05: "make
// sure it's indicated... or make sure it actually pulls in the picture and
// it's visible"), rather than only ever happening as an invisible
// server-side mutation after posting. Returns the same UploadedImage shape
// a real file attach would, so AddEventModal.tsx can hand it straight to
// EventForm's imageSuggestion prop — a member who taps Post before this
// resolves (or when it finds nothing) still gets a real photo via
// POST/PATCH /events' own background image-enrichment fallback.
export async function findEventImage(fields: {
  source_url?: string | null
  title: string
  description?: string | null
}): Promise<UploadedImage | null> {
  const response = await fetch(`${API_URL}/events/find-event-image`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  })
  if (!response.ok) {
    throw new Error(`Failed to find event image: ${response.status}`)
  }
  const body = (await response.json()) as FindEventImageResponse
  return body.data
}

export async function updateEvent(id: string, input: EventInput): Promise<Event> {
  const response = await fetch(`${API_URL}/events/${id}`, {
    method: 'PATCH',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(eventRequestBody(input)),
  })
  if (!response.ok) {
    throw new Error(`Failed to update event: ${response.status}`)
  }
  const body = (await response.json()) as EventResponse
  return body.data
}

export async function deleteEvent(id: string): Promise<void> {
  const response = await fetch(`${API_URL}/events/${id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to delete event: ${response.status}`)
  }
}

// "Delete series" (feedback #185): this date and every later one in its
// series, for the confirm prompt to list before anything is deleted.
export interface SeriesDate {
  id: string
  title: string
  start_date: string
  starts_at: string
  all_day: boolean
}

export async function fetchDeletableSeries(id: string): Promise<SeriesDate[]> {
  const response = await fetch(`${API_URL}/events/${id}/series`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch series: ${response.status}`)
  }
  const body = (await response.json()) as { data: SeriesDate[] }
  return body.data
}

// "Apply to the later dates too" (feedback #193): this date's later dates in
// its series, for any member (editing is universal), fetched before a save so
// a changed title still finds them.
export async function fetchLaterSeriesDates(id: string): Promise<SeriesDate[]> {
  const response = await fetch(`${API_URL}/events/${id}/series/later`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch series: ${response.status}`)
  }
  const body = (await response.json()) as { data: SeriesDate[] }
  return body.data
}

export type SeriesEditField = 'title' | 'description' | 'location_name' | 'address' | 'source_url' | 'topic' | 'image'

export async function applyEditToLaterDates(id: string, eventIds: string[], fields: SeriesEditField[]): Promise<number> {
  const response = await fetch(`${API_URL}/events/${id}/series/apply-edit`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ event_ids: eventIds, fields }),
  })
  if (!response.ok) {
    throw new Error(`Failed to update the later dates: ${response.status}`)
  }
  const body = (await response.json()) as { data: { updated_count: number } }
  return body.data.updated_count
}

export async function deleteEventSeries(id: string): Promise<void> {
  const response = await fetch(`${API_URL}/events/${id}/series`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to delete series: ${response.status}`)
  }
}

export async function fetchEvent(id: string): Promise<Event> {
  const response = await fetch(`${API_URL}/events/${id}`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch event: ${response.status}`)
  }
  const body = (await response.json()) as EventResponse
  return body.data
}

export async function setEventInterest(id: string, status: InterestStatus): Promise<void> {
  const response = await fetch(`${API_URL}/events/${id}/interest`, {
    method: 'PUT',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  })
  if (!response.ok) {
    throw new Error(`Failed to set event interest: ${response.status}`)
  }
}

export async function clearEventInterest(id: string): Promise<void> {
  const response = await fetch(`${API_URL}/events/${id}/interest`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to clear event interest: ${response.status}`)
  }
}

export async function fetchEventSource(id: string): Promise<EventSourceDetail> {
  const response = await fetch(`${API_URL}/event-sources/${id}`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch event source: ${response.status}`)
  }
  const body = (await response.json()) as EventSourceDetailResponse
  return body.data
}

export async function fetchInterestedUsers(id: string): Promise<InterestedUser[]> {
  const response = await fetch(`${API_URL}/events/${id}/interested`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch interested users: ${response.status}`)
  }
  const body = (await response.json()) as InterestedUsersResponse
  return body.data
}

// Feedback #178: GET /event-sources/summary — sources grouped by domain,
// with approved past/upcoming event counts, a row for events with no
// source, and independently counted totals.
export interface SourceCounts {
  past_count: number
  future_count: number
}

interface SummarySource extends SourceCounts {
  id: string
  name: string
  url: string
  type: string
  is_active: boolean
  last_checked_at: string | null
}

export interface SourceDomain extends SourceCounts {
  domain: string
  sources: SummarySource[]
}

export interface EventSourceSummary {
  domains: SourceDomain[]
  deactivated: SummarySource[]
  manual: SourceCounts
  totals: SourceCounts
}

export async function fetchEventSourceSummary(): Promise<EventSourceSummary> {
  const response = await fetch(`${API_URL}/event-sources/summary`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch event source summary: ${response.status}`)
  }
  const body = (await response.json()) as { data: EventSourceSummary }
  return body.data
}

// Admin-only (feedback, 2026-08-17, "consolidate these icons" — moved here
// from a member-facing icon on the Events toolbar into Developer Tools).
export interface EventSourceInput {
  name: string
  url: string
  type: string
  notes: string
}

export async function createEventSource(input: EventSourceInput): Promise<EventSource> {
  const response = await fetch(`${API_URL}/event-sources`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message ?? `Failed to create event source: ${response.status}`)
  }
  const body = (await response.json()) as EventSourceResponse
  return body.data
}

// Feedback #41: the remaining piece of "update the event listings" once
// re-running ingestion (see resourceEventSources below) already existed —
// managing the source list itself (fix a stale URL, correct notes, pause a
// bad one) was previously only possible via direct DB access.
export interface EventSourceUpdateInput {
  name?: string
  url?: string
  type?: string
  notes?: string | null
  is_active?: boolean
  render_js?: boolean
  distance_exempt?: boolean
}

// Recheck one source on demand — POST /event-sources/:id/recheck. Runs the
// full extraction (can take a minute), so callers should show progress.
export interface EventSourceRecheckResult {
  added: number
  skipped: number
  // Of `added`, how many failed a check and are held back as pending.
  held_back: number
  rejected: number
  // Pipeline Review filtered to exactly this recheck.
  review_path: string
  // Page identical to the last check, so extraction was skipped on purpose.
  unchanged: boolean
  unreadable: boolean
  error: string | null
}

export async function recheckEventSource(id: string): Promise<EventSourceRecheckResult> {
  const response = await fetch(`${API_URL}/event-sources/${id}/recheck`, { method: 'POST', headers: authHeaders() })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message ?? `Failed to recheck event source: ${response.status}`)
  }
  const body = (await response.json()) as { data: EventSourceRecheckResult }
  return body.data
}

export interface EventSourceUpdateResult {
  id: string
  name: string
  url: string
  type: string
  notes: string | null
  is_active: boolean
}

export async function updateEventSource(id: string, input: EventSourceUpdateInput): Promise<EventSourceUpdateResult> {
  const response = await fetch(`${API_URL}/event-sources/${id}`, {
    method: 'PATCH',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.error?.message ?? `Failed to update event source: ${response.status}`)
  }
  const body = (await response.json()) as { data: EventSourceUpdateResult }
  return body.data
}

export async function fetchEventComments(id: string): Promise<EventComment[]> {
  const response = await fetch(`${API_URL}/events/${id}/comments`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch comments: ${response.status}`)
  }
  const body = (await response.json()) as EventCommentsResponse
  return body.data
}

export async function createEventComment(id: string, body: string): Promise<EventComment> {
  const response = await fetch(`${API_URL}/events/${id}/comments`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  })
  if (!response.ok) {
    throw new Error(`Failed to post comment: ${response.status}`)
  }
  const responseBody = (await response.json()) as EventCommentResponse
  return responseBody.data
}

export async function updateEventComment(id: string, commentId: string, body: string): Promise<EventComment> {
  const response = await fetch(`${API_URL}/events/${id}/comments/${commentId}`, {
    method: 'PATCH',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
  })
  if (!response.ok) {
    throw new Error(`Failed to update comment: ${response.status}`)
  }
  const responseBody = (await response.json()) as EventCommentResponse
  return responseBody.data
}

export async function deleteEventComment(id: string, commentId: string): Promise<void> {
  const response = await fetch(`${API_URL}/events/${id}/comments/${commentId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!response.ok) {
    throw new Error(`Failed to delete comment: ${response.status}`)
  }
}

// What Pipeline Review's note interpreter decided about a retry note on the
// Add Event review screen (feedback #180) — see the API's
// review-note-actions.ts. Dates/times are Chicago wall-clock, like every
// other extraction result.
export type NoteDecision =
  | { action: 'edit'; explanation: string; fields: Partial<Pick<ExtractedEventFields, 'title' | 'description' | 'location_name' | 'address' | 'source_url' | 'start_date' | 'all_day'>> & { start_time?: string | null } }
  | { action: 'split'; explanation: string; occurrences: Omit<ExtractedEventFields, 'topic' | 'recurrence' | 'additional_events'>[] }
  | { action: 'image' | 'cannot'; explanation: string }

export async function interpretRetryNote(input: {
  note: string
  stage: 'photo_extraction' | 'description_extraction'
  event: ExtractedEventFields
}): Promise<NoteDecision> {
  const { event } = input
  const response = await fetchRetryingOnDrop(`${API_URL}/events/interpret-retry-note`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      note: input.note,
      stage: input.stage,
      event: {
        title: event.title,
        description: event.description ?? null,
        start_date: event.start_date,
        start_time: event.start_time ?? null,
        all_day: event.all_day,
        address: event.address ?? null,
        location_name: event.location_name ?? null,
        source_url: event.source_url ?? null,
      },
    }),
  })
  if (!response.ok) {
    throw new Error(`Failed to interpret retry note: ${response.status}`)
  }
  return ((await response.json()) as { data: NoteDecision }).data
}

// "Retry with note" on an event's own page (feedback #186): the API acts on
// the note directly (an edit, a new photo, or a split into separate events)
// and answers with what it did — or, for long work, that the result will
// arrive as a notification.
export type EventRetryOutcome =
  | { stillRunning: true }
  | { stillRunning: false; action: 'split' | 'edit' | 'image' | 'cannot' | null; handled: boolean; message: string }

export async function retryEventWithNote(id: string, note: string): Promise<EventRetryOutcome> {
  // Plain fetch, not fetchRetryingOnDrop: this acts on the event, so
  // re-sending after a drop would act on it twice.
  const response = await fetch(`${API_URL}/events/${id}/retry-note`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ note }),
  })
  if (!response.ok) {
    throw new Error(`Failed to retry: ${response.status}`)
  }
  const { data } = (await response.json()) as {
    data: { still_running?: boolean; note_outcome?: { action: 'split' | 'edit' | 'image' | 'cannot'; handled: boolean; message: string } }
  }
  if (data.still_running) return { stillRunning: true }
  return data.note_outcome
    ? { stillRunning: false, ...data.note_outcome }
    : { stillRunning: false, action: null, handled: false, message: 'Nothing was changed.' }
}
