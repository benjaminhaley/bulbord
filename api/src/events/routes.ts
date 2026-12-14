import { and, asc, eq, getTableColumns, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'

import { requireAuth, requireRole } from '../auth/plugin.js'
import { publicRead } from '../auth/public-read.js'
import { db } from '../db/client.js'
import { events, eventSources, eventInterests, eventsLog, users } from '../db/schema.js'
import { addDays, todayInChicago } from '../dates.js'
// Reused rather than duplicated for the preview-meta route below (feedback
// #73 follow-up) — these are the existing, already-tested formatters, just
// living in newsletter/ for historical reasons (their byte-identical-parity
// requirement is with web/src/events/format.ts, not with anything
// newsletter-specific — see that file's own header).
import { formatWhen, locationLabel } from '../newsletter/format.js'
import { uploadPlaceholderImage } from '../uploads/placeholder.js'
import { buildEventFilterConditions, parseAfterTimeParam, parseTimeZoneParam, parseBeforeTimeParam, parseTopicsParam } from './filters.js'
import { getEventsForWeek } from './week-query.js'
import { canDeleteEvent, canEditEvent } from './permissions.js'
import { applyEventEdit } from './edit.js'
import { buildDuplicateCheck, checkDateQuality, checkTimeQuality, runTextChecksWithRetry, type PipelineChecks } from './candidate-checks.js'
import { MANUAL_POST_DISTANCE_CHECK } from './distance-check.js'
import { extractEventFieldsFromDescription, findEventDetailsFromDescription } from './description-extraction.js'
import { enrichEventImage, findCandidateEventImage, scoreStoredEventImage } from './image-enrichment.js'
import { extractEventFieldsFromPhoto, findEventSource, type ExtractedEventFields } from './photo-extraction.js'
import { fetchPageText, resourceEventSource } from './resourcing.js'
import { registerDiscoveredEventSource } from './source-registration.js'
import { withDeadline } from './extraction-shared.js'
import { interpretReviewNote, serializeNoteDecision, type NoteDecision } from './review-note-actions.js'
import { recordRetryNote } from './retry-strategies.js'
import { groupSourcesByDomain } from './source-domains.js'
import { getPipelineReviewCandidatesForRecheck, recheckReviewPath, retryPipelineChecks } from './pipeline-review-service.js'
import { sendRetryResult } from './retry-response.js'
import { chicagoWallClock, timesFromChicagoWallClock, timesFromFields } from '../timezone.js'
import { blockSeries, findUpcomingSeries } from './series.js'
import { applyEditToLaterDates } from './series-edit.js'
import { isSeriesEditField } from './series-edit-fields.js'
import { expandRecurrence, isRecurrencePattern, RECURRENCE_PATTERNS, type RecurrencePattern } from './recurrence.js'
import {
  interestedCountExpr,
  interestedPeopleExpr,
  serializeEvent,
  submittedByExpr,
  type InterestedPersonSummary,
  type InterestStatus,
} from './serialize.js'

// Matches eventSources.type's own comment in db/schema.ts — kept here rather
// than a DB enum since new source shapes get added over time (see CLAUDE.md's
// event_sources bullet). 'email' included even though the manual Add Source
// form (feedback #102) never offers it as a choice — findOrCreateEmailSource
// (email-ingest.ts) creates rows with this type automatically per sender, so
// PATCH /event-sources/:id (feedback #41) still needs to accept it as valid
// when an admin edits one of those rows' name/notes without changing its type.
const EVENT_SOURCE_TYPES = ['generic_search', 'website', 'facebook_group', 'open_data', 'email']

// "Stale" flags a source the ingestion pipeline hasn't turned up anything new
// from recently — a signal the source may have gone quiet or broken, not a
// judgment about the events themselves (which can be far in the future).
const STALE_THRESHOLD_MS = 30 * 24 * 60 * 60 * 1000
// The member waits on this one (the Retry modal's spinner), so it gets far
// less room than Pipeline Review's background note work; an address lookup
// takes well under a minute.
const RETRY_NOTE_DEADLINE_MS = 120_000
function isSourceStale(lastEventAddedAt: Date | null): boolean {
  return !lastEventAddedAt || Date.now() - lastEventAddedAt.getTime() > STALE_THRESHOLD_MS
}


// Shared by GET /events/:id and the POST/PATCH /events responses below,
// which need to hand back the same fully-hydrated (interest status/count/
// people) shape a client would get from re-fetching the detail page.
async function loadEventDetail(id: string, userId: string | null) {
  const [row] = await db
    .select({
      ...getTableColumns(events),
      interestStatus: eventInterests.status,
      interestedCount: interestedCountExpr(events.id),
      interestedPeople: interestedPeopleExpr(events.id, userId),
      submittedBy: submittedByExpr(events.submittedByUserId),
    })
    .from(events)
    .leftJoin(
      eventInterests,
      userId
        ? and(eq(eventInterests.eventId, events.id), eq(eventInterests.userId, userId), isNull(eventInterests.deletedAt))
        : sql`false`,
    )
    .where(and(eq(events.id, id), eq(events.status, 'approved'), isNull(events.deletedAt)))
    .limit(1)
  return row ?? null
}

// Feedback #173: after the first occurrence's real image search and quality
// checks finish, every later occurrence of the same repeating post takes on
// the same final result instead of re-running (and possibly disagreeing
// with) them per row.
async function copyOccurrenceResults(firstId: string, laterIds: string[]): Promise<void> {
  if (laterIds.length === 0) return
  const [first] = await db
    .select({
      imageUrl: events.imageUrl,
      thumbnailUrl: events.thumbnailUrl,
      sourceImageUrl: events.sourceImageUrl,
      imageSearchTrace: events.imageSearchTrace,
      pipelineQualityChecks: events.pipelineQualityChecks,
      pipelineChecksPassed: events.pipelineChecksPassed,
    })
    .from(events)
    .where(eq(events.id, firstId))
    .limit(1)
  if (!first) return
  await db.update(events).set({ ...first, updatedAt: new Date() }).where(inArray(events.id, laterIds))
}

export async function eventsRoutes(app: FastifyInstance) {
  // Public, unauthenticated on purpose (feedback #73): a link-preview
  // crawler (iMessage, WhatsApp, Slack, etc.) that fetches a shared event
  // URL is never logged in, so a rich share preview needs some way to reach
  // event data without a session — same narrow-public-data pattern as
  // GET /invites/:userId (see CLAUDE.md's Login section). title/description/
  // image/schedule/location are all already member-visible listing data
  // (see CLAUDE.md's Data safety & classification) — restricted data
  // (attendee/interest info) is never exposed here, and everything else
  // stays behind requireAuth. Only an approved, non-deleted event is
  // eligible, same as the real detail route.
  app.get('/events/:id/preview-meta', async (request, reply) => {
    const { id } = request.params as { id: string }
    const [row] = await db
      .select({
        title: events.title,
        description: events.description,
        imageUrl: events.imageUrl,
        thumbnailUrl: events.thumbnailUrl,
        startDate: events.startDate,
        startTime: events.startTime,
        endTime: events.endTime,
        allDay: events.allDay,
        address: events.address,
        locationName: events.locationName,
      })
      .from(events)
      .where(and(eq(events.id, id), eq(events.status, 'approved'), isNull(events.deletedAt)))
      .limit(1)
    if (!row) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }
    return reply.send({
      data: {
        title: row.title,
        description: row.description,
        image_url: row.imageUrl ?? row.thumbnailUrl,
        when: formatWhen({ startDate: row.startDate, startTime: row.startTime, endTime: row.endTime, allDay: row.allDay }),
        location: locationLabel({ address: row.address, locationName: row.locationName }),
      },
    })
  })

  app.get('/events/:id', publicRead, async (request, reply) => {
    const { id } = request.params as { id: string }
    const userId = request.currentUser?.id ?? null

    const row = await loadEventDetail(id, userId)
    if (!row) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }

    return reply.send({
      data: serializeEvent(
        row,
        row.interestStatus as InterestStatus | null,
        row.interestedCount,
        row.interestedPeople,
        request.currentUser,
        row.submittedBy,
      ),
    })
  })

  // Photo-to-listing extraction (feedback #93), stage 1 of 2 (feedback,
  // 2026-08-23: "a very fast stage where you just get as much information
  // from the image as possible") — a member uploads a photo of a poster/
  // flyer (already run through the normal POST /uploads flow) and this
  // reads a candidate event out of it, vision only, no web search. The
  // frontend pre-fills and shows the same EventForm a manual post uses
  // (image_url/thumbnail_url included, so the flyer photo itself becomes
  // the event's real photo) the instant this resolves — deliberately just
  // extraction, not creation, so the member reviews/edits before ever
  // tapping Post. Stage 2 (POST /events/find-event-source, below) is a
  // separate, slower call the frontend makes afterward, in parallel with
  // the member already looking at this stage's result.
  // `note` (feedback #165, 2026-09-14): present only on a retry — a member
  // looked at stage 1's first result and typed instructions for a second
  // attempt (AddEventModal.tsx's retry affordance). Recorded into the
  // shared pipeline_retry_notes library so future retries (on any event, not
  // just this one) get to see it too — see retry-strategies.ts.
  app.post('/events/extract-from-photo', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as { image_url?: string; note?: string }
    const imageUrl = body.image_url?.trim()
    if (!imageUrl) {
      return reply.code(400).send({ error: { message: 'image_url is required' } })
    }
    const note = body.note?.trim() || undefined
    const extracted = await extractEventFieldsFromPhoto(imageUrl, note)
    // The note itself is recorded by /events/interpret-retry-note (which the
    // app calls alongside this on every noted retry), with its outcome.
    return reply.send({ data: extracted })
  })

  // A retry note on the Add Event review screen (feedback #180, 2026-10-04:
  // "the location is bacinos near the driving range" got no address, because
  // the photo/description re-read can't search). Runs the same interpreter
  // Pipeline Review's Retry uses (review-note-actions.ts: web search + page
  // fetches, one decision — edit / split / image / cannot — always with an
  // explanation) against the not-yet-posted event the member is looking at,
  // and records the note with that outcome into the shared library. Nothing is
  // written to any event; the app applies the decision to its open forms.
  app.post('/events/interpret-retry-note', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as {
      note?: string
      stage?: string
      event?: { title?: string; description?: string | null; start_date?: string; start_time?: string | null; all_day?: boolean; address?: string | null; location_name?: string | null; source_url?: string | null }
    }
    const note = body.note?.trim()
    const event = body.event
    if (!note || !event?.title?.trim()) {
      return reply.code(400).send({ error: { message: 'note and event.title are required' } })
    }
    const stage = body.stage === 'description_extraction' ? 'description_extraction' : 'photo_extraction'
    const decision = await withDeadline<NoteDecision>(
      interpretReviewNote(
        {
          title: event.title.trim(),
          description: event.description ?? null,
          startDate: event.start_date ?? '',
          startTime: event.start_time ?? null,
          allDay: !!event.all_day,
          address: event.address ?? null,
          locationName: event.location_name ?? null,
          sourceUrl: event.source_url ?? null,
        },
        note,
      ),
      { action: 'cannot', explanation: 'Researching that note took too long. Try a more specific note, or fill it in yourself.' },
      RETRY_NOTE_DEADLINE_MS,
    )
    await recordRetryNote({ note, stage, contextTitle: event.title.trim(), userId: request.currentUser!.id, outcome: decision.explanation })
    return reply.send({ data: serializeNoteDecision(decision) })
  })

  // Photo-to-listing extraction, stage 2 of 2 — the slower live web search
  // for the event's real hosting organization, only worth calling when
  // stage 1 didn't already find a URL printed on the poster. Takes the
  // subset of stage 1's fields the search actually needs, not an event id —
  // this can resolve either before or after the member has already tapped
  // Post (see AddEventModal.tsx), so it's deliberately stateless here; the
  // frontend decides whether to apply the result to the still-open form or
  // to PATCH an already-created event.
  app.post('/events/find-event-source', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as { title?: string; location_name?: string; address?: string }
    const title = body.title?.trim()
    if (!title) {
      return reply.code(400).send({ error: { message: 'title is required' } })
    }
    const found = await findEventSource({ title, location_name: body.location_name, address: body.address })
    return reply.send({ data: found ? { source_url: found.url, source_name: found.sourceName, address: found.address } : null })
  })

  // Description-to-listing extraction (feedback #133), stage 1 of 2 — the
  // same review-before-post shape as the photo flow above, this time
  // starting from a member-typed sentence instead of a photo. A fast,
  // non-search text call: reads whatever the description already states
  // outright. Unlike the photo flow, a start_date isn't required for this
  // to count as "found" — a typed description often can't pin one down on
  // its own, and stage 2 below (always run for this flow, not conditional)
  // is what's actually responsible for finding it via search.
  // `note`: same retry-instructions/strategies-library mechanism as
  // extract-from-photo above.
  app.post('/events/extract-from-description', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as { description?: string; note?: string }
    const description = body.description?.trim()
    if (!description) {
      return reply.code(400).send({ error: { message: 'description is required' } })
    }
    const note = body.note?.trim() || undefined
    const extracted = await extractEventFieldsFromDescription(description, note)
    // Recorded by /events/interpret-retry-note, as above.
    return reply.send({ data: extracted })
  })

  // Description-to-listing extraction, stage 2 of 2 — a live web search for
  // the real event being described, filling in whatever stage 1 couldn't
  // determine (which, for a sparse description, can be nearly everything:
  // real date/time/address, not just a source URL). Stateless here for the
  // same reason as find-event-source above — the frontend decides whether
  // to apply the result to the still-open form or patch an already-created
  // event.
  app.post('/events/find-event-details-from-description', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as { description?: string; fields?: Partial<ExtractedEventFields> }
    const description = body.description?.trim()
    if (!description) {
      return reply.code(400).send({ error: { message: 'description is required' } })
    }
    const found = await findEventDetailsFromDescription(description, body.fields ?? {})
    return reply.send({ data: found })
  })

  // Description-to-listing extraction, stage 3 — a real photo search for
  // the event, run and shown *before* the member ever taps Post (feedback,
  // 2026-09-05: "I don't see a picture showing up here... make sure it's
  // indicated [as its own pipeline step]... or make sure it actually pulls
  // in the picture and it's visible"). A description-flow post has no
  // photo of its own the way the photo-extraction flow does (the poster
  // photo itself becomes the event's image), so without this it would
  // otherwise only ever get the generated placeholder unless the member
  // manually attached one. Reuses the exact same candidate search a
  // sourced/scraped event's own image-enrichment pass already runs
  // (image-enrichment.ts), just without an event row to write the result
  // onto yet — the found image (if any) is uploaded and its URLs handed
  // back so the frontend can show it and include it directly in the
  // POST /events body, same as an attached photo would be. If the member
  // posts before this resolves (or it finds nothing), POST/PATCH /events'
  // own background enrichEventImage call is the fallback safety net.
  app.post('/events/find-event-image', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as { source_url?: string; title?: string; description?: string }
    const title = body.title?.trim()
    if (!title) {
      return reply.code(400).send({ error: { message: 'title is required' } })
    }
    const found = await findCandidateEventImage({ sourceUrl: body.source_url?.trim() || null, title, description: body.description })
    return reply.send({ data: found ? { image_url: found.imageUrl, thumbnail_url: found.thumbnailUrl } : null })
  })

  // Member self-service event posting (feedback #46) — goes live immediately,
  // no pending/approval step, unlike sourced/admin-suggested events (see
  // CLAUDE.md's Product shape vs. this route's own note in CLAUDE.md). Only
  // title, address ("location"), and start_date are required; everything
  // else is optional.
  app.post('/events', { preHandler: requireAuth }, async (request, reply) => {
    const body = request.body as {
      title?: string
      description?: string
      // Real instants (ISO 8601 with offset) — what the app sends from the
      // viewer's own zone. The Chicago wall-clock start_date/start_time/
      // end_time fields below are still accepted (legacy clients) and
      // interpreted as Chicago local time. See ../timezone.ts.
      starts_at?: string
      ends_at?: string
      start_date?: string
      start_time?: string
      end_time?: string
      all_day?: boolean
      address?: string
      location_name?: string
      source_url?: string
      // Only ever sent by the photo-extraction flow (AddFromPhotoButton.tsx)
      // — its presence is what signals "also register source_url as a
      // crawlable source", not a general-purpose field a member fills in
      // themselves. See source-registration.ts.
      source_name?: string
      image_url?: string
      thumbnail_url?: string
      topic?: string
      // Feedback #173: post a repeating event — see recurrence.ts. The
      // start date is always the first occurrence.
      repeat?: string
    }
    const title = body.title?.trim()
    const address = body.address?.trim()
    const times = timesFromFields({ ...body, start_date: body.start_date?.trim(), all_day: !!body.all_day })
    if (!title || !address || !times) {
      return reply.code(400).send({ error: { message: 'title, address, and a start time (starts_at or start_date) are required' } })
    }
    if (body.repeat && !isRecurrencePattern(body.repeat)) {
      return reply.code(400).send({ error: { message: `repeat must be one of: ${RECURRENCE_PATTERNS.join(', ')}` } })
    }
    // A repeating post recurs on Chicago calendar dates at the same Chicago
    // wall-clock time (so "every Friday 8am" survives a DST change), each
    // occurrence then stored as its own real instant.
    const firstWall = chicagoWallClock(times.startsAt)
    const startDate = firstWall.date
    const startTimeWall = times.allDay ? null : firstWall.time
    const endTimeWall = times.allDay || !times.endsAt ? null : chicagoWallClock(times.endsAt).time
    const laterDates = body.repeat ? expandRecurrence(startDate, body.repeat as RecurrencePattern).slice(1) : []

    const currentUser = request.currentUser!
    const allDay = times.allDay
    // events.image_url/thumbnail_url are NOT NULL — a member who doesn't
    // attach a photo still gets a generated placeholder (uploads/placeholder.ts),
    // same as every other insert path.
    const image =
      body.image_url && body.thumbnail_url
        ? { imageUrl: body.image_url, thumbnailUrl: body.thumbnail_url }
        : await uploadPlaceholderImage(title, 'events')
    const [created] = await db
      .insert(events)
      .values({
        title,
        description: body.description?.trim() || null,
        startsAt: times.startsAt,
        endsAt: times.endsAt,
        allDay,
        address,
        locationName: body.location_name?.trim() || null,
        sourceUrl: body.source_url?.trim() || null,
        imageUrl: image.imageUrl,
        thumbnailUrl: image.thumbnailUrl,
        topic: body.topic?.trim() || null,
        status: 'approved',
        submittedByUserId: currentUser.id,
      })
      .returning({ id: events.id })

    await db.insert(eventsLog).values({
      actor: currentUser.id,
      action: 'event_created',
      metadata: { eventId: created.id, ...(laterDates.length > 0 && { repeat: body.repeat, occurrences: laterDates.length + 1 }) },
    })

    // Feedback #173: the remaining occurrences are ordinary independent rows
    // sharing the first one's fields (and, via source_url, its list-collapse
    // key). They start with the same image as the first; the background
    // block below copies the first one's final image/checks over once the
    // real search finishes, so one series never ends up with mixed photos.
    const laterEvents =
      laterDates.length > 0
        ? await db
            .insert(events)
            .values(
              laterDates.map((date) => ({
                title,
                description: body.description?.trim() || null,
                ...timesFromChicagoWallClock({ date, startTime: startTimeWall, endTime: endTimeWall, allDay }),
                address,
                locationName: body.location_name?.trim() || null,
                sourceUrl: body.source_url?.trim() || null,
                imageUrl: image.imageUrl,
                thumbnailUrl: image.thumbnailUrl,
                topic: body.topic?.trim() || null,
                status: 'approved' as const,
                submittedByUserId: currentUser.id,
              })),
            )
            .returning({ id: events.id })
        : []
    const laterEventIds = laterEvents.map((e) => e.id)

    // Member self-service posting had no automated image-sourcing of its
    // own — a member who doesn't attach a photo (both the manual-entry and
    // describe-it paths allow this) used to just get the generated
    // placeholder and nothing more, unlike a sourced/scraped event, which
    // always gets a real search first (see image-enrichment.ts's own header
    // and CLAUDE.md's "never settle for a placeholder without exhausting
    // real search first" rule). Reusing the exact same enrichEventImage()
    // a sourced event's ingestion already calls closes that gap here too —
    // fire-and-forget (not awaited into the response), same posture as the
    // registerDiscoveredEventSource call just below, so posting still feels
    // instant; the real photo (if one is found) shows up the next time the
    // event is fetched, same as every other background enrichment in this
    // codebase.
    const imageEnrichmentPromise = body.image_url && body.thumbnail_url
      ? null
      : enrichEventImage(created.id, {
          sourceUrl: body.source_url?.trim() || null,
          title,
          description: body.description?.trim() || null,
        }).catch(() => null)

    // Feedback #163 ("make sure any manually added events also require
    // review... to be super clear that they passed the various checks
    // involved"): a member-submitted event used to get no
    // pipelineQualityChecks at all — Pipeline Review's own query only ever
    // looked at system-sourced rows (submittedByUserId is null), so these
    // were both unchecked and invisible to that whole audit layer. This
    // computes the same 9-check suite a sourced event gets, fire-and-forget
    // (same "posting still feels instant" posture as the image search
    // above, which this waits on first so it can score whatever image
    // actually ends up on the row — the member's own attach, a found photo,
    // or the placeholder — with one code path instead of three). Never
    // gates publish status: the event is already live the instant this
    // request returns, same as before — this only makes it reviewable.
    void (async () => {
      try {
        await imageEnrichmentPromise
        const description = body.description?.trim() || undefined
        const locationName = body.location_name?.trim() || undefined
        const sourceUrlTrimmed = body.source_url?.trim() || null
        const sourceText = sourceUrlTrimmed ? (await fetchPageText(sourceUrlTrimmed)) ?? undefined : undefined
        const [{ checks: textChecks }] = await runTextChecksWithRetry([{ title, description, address, locationName }], sourceText)

        const [current] = await db.select({ imageUrl: events.imageUrl }).from(events).where(eq(events.id, created.id)).limit(1)
        const { imageQuality, imageRelevance } = current
          ? await scoreStoredEventImage(current.imageUrl, title, description ?? null)
          : { imageQuality: { pass: false, reason: 'Event no longer exists', attempts: 1 }, imageRelevance: { pass: false, reason: 'Event no longer exists', attempts: 1 } }

        const checks: PipelineChecks = {
          ...textChecks,
          dateQuality: checkDateQuality(startDate, todayInChicago()),
          timeQuality: checkTimeQuality(startTimeWall ?? undefined, allDay),
          imageQuality,
          imageRelevance,
          duplicateCheck: buildDuplicateCheck(),
          distanceCheck: MANUAL_POST_DISTANCE_CHECK,
        }
        const pipelineChecksPassed = Object.values(checks).every((c) => c.pass)
        await db.update(events).set({ pipelineQualityChecks: checks, pipelineChecksPassed, updatedAt: new Date() }).where(eq(events.id, created.id))
        await copyOccurrenceResults(created.id, laterEventIds)
      } catch {
        // Best-effort — a failed check computation must never affect the
        // already-created, already-live event. Later occurrences still get
        // whatever image the first one ended up with.
        await copyOccurrenceResults(created.id, laterEventIds).catch(() => undefined)
      }
    })()

    // Best-effort, non-blocking: a failure here must never undo or fail the
    // event creation that already succeeded above.
    const sourceUrl = body.source_url?.trim()
    const sourceName = body.source_name?.trim()
    if (sourceUrl && sourceName) {
      try {
        const sourceId = await registerDiscoveredEventSource(sourceUrl, sourceName, currentUser.id)
        // Links the event to the source via the real FK, not just the
        // free-text source_url field — without this, the source row exists
        // but nothing (the admin sources list's own event_count, a future
        // resourcing.ts join) can see the connection (feedback, 2026-08-23:
        // "I don't see the root source... being added to event sources").
        await db.update(events).set({ sourceId }).where(inArray(events.id, [created.id, ...laterEventIds]))
      } catch {
        // ignore — see comment above
      }
    }

    const row = (await loadEventDetail(created.id, currentUser.id))!
    return reply.code(201).send({
      data: serializeEvent(
        row,
        row.interestStatus as InterestStatus | null,
        row.interestedCount,
        row.interestedPeople,
        currentUser,
        row.submittedBy,
      ),
      occurrences_created: laterEventIds.length + 1,
    })
  })

  app.patch('/events/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = request.body as {
      title?: string
      description?: string
      // Real instants (ISO 8601 with offset) — what the app sends from the
      // viewer's own zone. The Chicago wall-clock start_date/start_time/
      // end_time fields below are still accepted (legacy clients) and
      // interpreted as Chicago local time. See ../timezone.ts.
      starts_at?: string
      ends_at?: string
      start_date?: string
      start_time?: string
      end_time?: string
      all_day?: boolean
      address?: string
      location_name?: string
      source_url?: string
      // Only ever sent by the photo-extraction flow's background stage-2
      // continuation (AddEventModal.tsx) when it resolves after the member
      // has already posted — see source-registration.ts and this route's
      // own call to it below.
      source_name?: string
      image_url?: string
      thumbnail_url?: string
      topic?: string
    }

    const currentUser = request.currentUser!
    const [existing] = await db
      .select({ submittedByUserId: events.submittedByUserId })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deletedAt)))
      .limit(1)
    if (!existing) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }
    if (!canEditEvent(currentUser, existing)) {
      return reply.code(403).send({ error: { message: 'Forbidden' } })
    }

    const title = body.title?.trim()
    const address = body.address?.trim()
    const times = timesFromFields({ ...body, start_date: body.start_date?.trim(), all_day: !!body.all_day })
    if (!title || !address || !times) {
      return reply.code(400).send({ error: { message: 'title, address, and a start time (starts_at or start_date) are required' } })
    }
    // The shared write path (edit.ts) also used by the edit-history restore
    // endpoint — computes the placeholder-image fallback, writes the row,
    // records the edit-history entry, and re-triggers the same fire-and-
    // forget image search a cleared photo has always gotten.
    const editError = await applyEventEdit(
      id,
      {
        title,
        description: body.description?.trim() || null,
        times,
        location_name: body.location_name?.trim() || null,
        address,
        source_url: body.source_url?.trim() || null,
        topic: body.topic?.trim() || null,
        image_url: body.image_url ?? null,
        thumbnail_url: body.thumbnail_url ?? null,
      },
      currentUser.id,
    )
    // Only reachable via a race with a concurrent delete between the
    // existence check above and this call — already-checked "not found"
    // isn't expected in practice, but the shared write path can be called
    // from elsewhere (the restore endpoint) with no prior check of its own.
    if (editError) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }
    await db.insert(eventsLog).values({
      actor: currentUser.id,
      action: 'event_updated',
      metadata: { eventId: id },
    })

    // Best-effort, non-blocking — same as POST /events above.
    const sourceUrl = body.source_url?.trim()
    const sourceName = body.source_name?.trim()
    if (sourceUrl && sourceName) {
      try {
        const sourceId = await registerDiscoveredEventSource(sourceUrl, sourceName, currentUser.id)
        await db.update(events).set({ sourceId }).where(eq(events.id, id))
      } catch {
        // ignore — see comment above
      }
    }

    const row = (await loadEventDetail(id, currentUser.id))!
    return reply.send({
      data: serializeEvent(
        row,
        row.interestStatus as InterestStatus | null,
        row.interestedCount,
        row.interestedPeople,
        currentUser,
        row.submittedBy,
      ),
    })
  })

  app.delete('/events/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const currentUser = request.currentUser!

    const [existing] = await db
      .select({ submittedByUserId: events.submittedByUserId })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deletedAt)))
      .limit(1)
    if (!existing) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }
    if (!canDeleteEvent(currentUser, existing)) {
      return reply.code(403).send({ error: { message: 'Forbidden' } })
    }

    await Promise.all([
      db.update(events).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(events.id, id)),
      db.insert(eventsLog).values({ actor: currentUser.id, action: 'event_deleted', metadata: { eventId: id } }),
    ])

    return reply.code(204).send()
  })

  // "Retry with note" on an event's page (feedback #186: "when I add an event
  // from a photo, it's easy to rerun it with a note. I also want to be able
  // to do that when I'm looking in an event"). Any member, like editing —
  // it runs Pipeline Review's own Retry (the note researched and acted on:
  // edit / new photo / split), every change lands in History. A split removes
  // this listing, so it's only done for someone who could delete it.
  app.post('/events/:id/retry-note', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const note = ((request.body ?? {}) as { note?: string }).note?.trim()
    if (!note) return reply.code(400).send({ error: { message: 'note is required' } })
    const currentUser = request.currentUser!
    const [existing] = await db
      .select({ submittedByUserId: events.submittedByUserId })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deletedAt)))
      .limit(1)
    if (!existing) return reply.code(404).send({ error: { message: 'Event not found' } })
    const work = retryPipelineChecks(id, currentUser.id, note, { stage: 'event_detail', canSplit: canDeleteEvent(currentUser, existing) })
    return sendRetryResult(reply, work, { userId: currentUser.id, type: 'event_retry_finished', targetPath: `/events/${id}` })
  })

  // "Delete series" (feedback #185): this date and every later one in its
  // series (see series.ts for what counts as one). The GET lets the delete
  // sheet list exactly what will go before anyone confirms.
  async function loadDeletableSeries(id: string, currentUser: { id: string; roles: string[] }) {
    const [existing] = await db
      .select({ submittedByUserId: events.submittedByUserId, sourceId: events.sourceId, title: events.title })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deletedAt)))
      .limit(1)
    if (!existing) return { error: 404 as const }
    if (!canDeleteEvent(currentUser, existing)) return { error: 403 as const }
    // Every date must be deletable by this viewer, not just the one tapped.
    const series = await findUpcomingSeries(id)
    if (series.some((e) => !canDeleteEvent(currentUser, e))) return { error: 403 as const }
    return { existing, series }
  }

  app.get('/events/:id/series', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await loadDeletableSeries(id, request.currentUser!)
    if (result.error) return reply.code(result.error).send({ error: { message: result.error === 404 ? 'Event not found' : 'Forbidden' } })
    return reply.send({
      data: result.series.map((e) => ({ id: e.id, title: e.title, start_date: e.startDate, starts_at: e.startsAt.toISOString(), all_day: e.allDay })),
    })
  })

  app.delete('/events/:id/series', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const currentUser = request.currentUser!
    const result = await loadDeletableSeries(id, currentUser)
    if (result.error) return reply.code(result.error).send({ error: { message: result.error === 404 ? 'Event not found' : 'Forbidden' } })
    const ids = result.series.map((e) => e.id)

    await Promise.all([
      db.update(events).set({ deletedAt: new Date(), updatedAt: new Date() }).where(inArray(events.id, ids)),
      db.insert(eventsLog).values({
        actor: currentUser.id,
        action: 'event_series_deleted',
        metadata: { eventId: id, deletedEventIds: ids, sourceId: result.existing.sourceId, title: result.existing.title },
      }),
      // A sourced series would otherwise come right back on the next run.
      result.existing.sourceId ? blockSeries(result.existing.sourceId, result.existing.title, currentUser.id) : null,
    ])

    return reply.send({ data: { deleted_count: ids.length } })
  })

  // "Apply to the later dates too" (feedback #193, series-edit.ts). Any member
  // can edit, so any member can list a date's later dates (unlike the delete
  // GET above, which needs delete rights on every one).
  app.get('/events/:id/series/later', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const series = await findUpcomingSeries(id)
    return reply.send({
      data: series
        .filter((e) => e.id !== id)
        .map((e) => ({ id: e.id, title: e.title, start_date: e.startDate, starts_at: e.startsAt.toISOString(), all_day: e.allDay })),
    })
  })

  app.post('/events/:id/series/apply-edit', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = (request.body ?? {}) as { event_ids?: unknown; fields?: unknown }
    if (!Array.isArray(body.event_ids) || !body.event_ids.every((v) => typeof v === 'string') || body.event_ids.length > 200) {
      return reply.code(400).send({ error: { message: 'event_ids must be a list of event ids' } })
    }
    if (!Array.isArray(body.fields) || !body.fields.every(isSeriesEditField)) {
      return reply.code(400).send({ error: { message: 'fields must be some of: title, description, location_name, address, source_url, topic, image' } })
    }
    const result = await applyEditToLaterDates(id, body.event_ids as string[], body.fields, request.currentUser!.id)
    if ('error' in result) return reply.code(404).send({ error: { message: 'Event not found' } })
    return reply.send({ data: { updated_count: result.updatedIds.length } })
  })

  app.put('/events/:id/interest', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { status } = request.body as { status?: string }
    if (status !== 'interested' && status !== 'dismissed') {
      return reply.code(400).send({ error: { message: 'status must be "interested" or "dismissed"' } })
    }
    const userId = request.currentUser!.id

    const [event] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.id, id), isNull(events.deletedAt)))
      .limit(1)
    if (!event) {
      return reply.code(404).send({ error: { message: 'Event not found' } })
    }

    await Promise.all([
      db
        .insert(eventInterests)
        .values({ userId, eventId: id, status })
        .onConflictDoUpdate({
          target: [eventInterests.userId, eventInterests.eventId],
          set: { status, deletedAt: null, updatedAt: new Date() },
        }),
      db.insert(eventsLog).values({
        actor: userId,
        action: status === 'interested' ? 'event_interested' : 'event_dismissed',
        metadata: { eventId: id },
      }),
    ])

    return reply.code(204).send()
  })

  app.delete('/events/:id/interest', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const userId = request.currentUser!.id

    await Promise.all([
      db
        .update(eventInterests)
        .set({ deletedAt: new Date(), updatedAt: new Date() })
        .where(and(eq(eventInterests.userId, userId), eq(eventInterests.eventId, id), isNull(eventInterests.deletedAt))),
      db.insert(eventsLog).values({ actor: userId, action: 'event_interest_cleared', metadata: { eventId: id } }),
    ])

    return reply.code(204).send()
  })

  // Feedback #178: one row per source domain (see source-domains.ts) with
  // past and upcoming approved-event counts, plus a "manual" row for events
  // with no source. `totals` is counted independently of the per-source
  // join, so the page can show the rows genuinely add up to every event.
  // `domains` holds active sources only; `deactivated` holds the rest.
  app.get('/event-sources/summary', { preHandler: requireRole('admin') }, async (_request, reply) => {
    const today = todayInChicago()
    const pastExpr = sql<number>`count(${events.id}) filter (where ${events.startDate} < ${today})::int`
    const futureExpr = sql<number>`count(${events.id}) filter (where ${events.startDate} >= ${today})::int`
    const liveEvent = and(eq(events.status, 'approved'), isNull(events.deletedAt))
    const [sourceRows, [manual], [totals]] = await Promise.all([
      db
        .select({
          id: eventSources.id,
          name: eventSources.name,
          url: eventSources.url,
          type: eventSources.type,
          isActive: eventSources.isActive,
          lastCheckedAt: eventSources.lastCheckedAt,
          isDeleted: sql<boolean>`${eventSources.deletedAt} is not null`,
          pastCount: pastExpr,
          futureCount: futureExpr,
        })
        .from(eventSources)
        .leftJoin(events, and(eq(events.sourceId, eventSources.id), liveEvent))
        .groupBy(eventSources.id),
      db.select({ pastCount: pastExpr, futureCount: futureExpr }).from(events).where(and(liveEvent, isNull(events.sourceId))),
      db.select({ pastCount: pastExpr, futureCount: futureExpr }).from(events).where(liveEvent),
    ])
    // Active sources make up the main table; every other source that's
    // either still around (deactivated) or still has events (deleted) goes
    // in the Deactivated group, so each source shows once and the rows
    // still add up to `totals`.
    const shown = sourceRows.filter((r) => r.isActive && !r.isDeleted)
    const deactivated = sourceRows
      .filter((r) => !(r.isActive && !r.isDeleted) && (!r.isDeleted || r.pastCount + r.futureCount > 0))
      .sort((a, b) => a.name.localeCompare(b.name))
    return reply.send({
      data: {
        domains: groupSourcesByDomain(shown).map((group) => ({
          domain: group.domain,
          past_count: group.pastCount,
          future_count: group.futureCount,
          sources: group.sources.map((source) => ({
            id: source.id,
            name: source.name,
            url: source.url,
            type: source.type,
            is_active: source.isActive,
            last_checked_at: source.lastCheckedAt,
            past_count: source.pastCount,
            future_count: source.futureCount,
          })),
        })),
        deactivated: deactivated.map((source) => ({
          id: source.id,
          name: source.name,
          url: source.url,
          type: source.type,
          is_active: source.isActive,
          last_checked_at: source.lastCheckedAt,
          past_count: source.pastCount,
          future_count: source.futureCount,
        })),
        manual: { past_count: manual!.pastCount, future_count: manual!.futureCount },
        totals: { past_count: totals!.pastCount, future_count: totals!.futureCount },
      },
    })
  })

  // Feedback (2026-08-17, "consolidate these icons"): sources used to be
  // added only by hand-run seed/backfill scripts (see CLAUDE.md's Camps
  // section on hand-researched provider data, and Events data model &
  // sourcing's "reviewed live with Ben" seed batches) — this is the first
  // real UI path to create one. Kept admin-only (unlike self-service event
  // posting, feedback #46): a bad/junk source would otherwise silently feed
  // the Claude-driven "re-run event sourcing" tool, so Ben stays the one
  // curating what gets sourced from, same posture as the rest of this
  // codebase's source-vetting checklist.
  app.post('/event-sources', { preHandler: requireRole('admin') }, async (request, reply) => {
    const body = request.body as { name?: string; url?: string; type?: string; notes?: string }
    const name = body.name?.trim()
    const url = body.url?.trim()
    const type = body.type?.trim()
    if (!name || !url || !type) {
      return reply.code(400).send({ error: { message: 'name, url, and type are required' } })
    }
    if (!EVENT_SOURCE_TYPES.includes(type)) {
      return reply.code(400).send({ error: { message: `type must be one of: ${EVENT_SOURCE_TYPES.join(', ')}` } })
    }

    const currentUser = request.currentUser!
    const [created] = await db
      .insert(eventSources)
      .values({ name, url, type, notes: body.notes?.trim() || null, isActive: true })
      .returning({ id: eventSources.id })

    await db.insert(eventsLog).values({
      actor: currentUser.id,
      action: 'event_source_created',
      metadata: { sourceId: created.id },
    })

    return reply.code(201).send({ data: { id: created.id, name, url, type, event_count: 0 } })
  })

  // Feedback #41 ("update the event listings... look for new listings"):
  // re-running ingestion and reporting what changed shipped long ago (see
  // the "Re-run event sourcing" button and its persisted last-run report,
  // both in Dev Tools) — this closes the one piece that was still only
  // possible via direct DB access, managing the source list itself
  // (rename, fix a stale URL, correct its notes, or pause/resume it without
  // the destructive step of deleting it). Admin-only, same posture as
  // creating one — a bad/junk source would otherwise silently feed the
  // Claude-driven "re-run event sourcing" tool.
  // Recheck one source on demand (feedback, 2026-09-27) — the same
  // extract/ingest/9-check path the weekly run uses, for just this source.
  // No notification (2026-10-28, Ben: a batch of scripted rechecks sent one
  // per source) — the page shows the result and a review link, and the
  // output lands in the next weekly run's single digest anyway.
  app.post('/event-sources/:id/recheck', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const adminId = request.currentUser!.id
    const result = await resourceEventSource(id, adminId)
    if (!result) return reply.code(404).send({ error: { message: 'Source not found' } })

    const { kept, rejected } = await getPipelineReviewCandidatesForRecheck(id, result.startedAt)
    const heldBack = kept.filter((k) => k.status === 'pending').length
    const reviewPath = recheckReviewPath(id, result.startedAt)

    return reply.send({
      data: {
        added: result.added,
        skipped: result.skipped,
        held_back: heldBack,
        rejected: rejected.length,
        unchanged: result.unchanged ?? false,
        unreadable: result.unreadable ?? false,
        error: result.error ?? null,
        review_path: reviewPath,
      },
    })
  })

  app.patch('/event-sources/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = request.body as { name?: string; url?: string; type?: string; notes?: string | null; is_active?: boolean; render_js?: boolean; distance_exempt?: boolean }

    const updates: Partial<typeof eventSources.$inferInsert> = {}
    if (body.name !== undefined) {
      const name = body.name.trim()
      if (!name) return reply.code(400).send({ error: { message: 'name cannot be blank' } })
      updates.name = name
    }
    if (body.url !== undefined) {
      const url = body.url.trim()
      if (!url) return reply.code(400).send({ error: { message: 'url cannot be blank' } })
      updates.url = url
    }
    if (body.type !== undefined) {
      const type = body.type.trim()
      if (!EVENT_SOURCE_TYPES.includes(type)) {
        return reply.code(400).send({ error: { message: `type must be one of: ${EVENT_SOURCE_TYPES.join(', ')}` } })
      }
      updates.type = type
    }
    if (body.notes !== undefined) updates.notes = body.notes?.trim() || null
    if (body.is_active !== undefined) updates.isActive = body.is_active
    if (body.render_js !== undefined) updates.renderJs = body.render_js
    if (body.distance_exempt !== undefined) updates.distanceExempt = body.distance_exempt

    if (Object.keys(updates).length === 0) {
      return reply.code(400).send({ error: { message: 'No fields to update' } })
    }

    const [existing] = await db
      .select({ id: eventSources.id })
      .from(eventSources)
      .where(and(eq(eventSources.id, id), isNull(eventSources.deletedAt)))
      .limit(1)
    if (!existing) {
      return reply.code(404).send({ error: { message: 'Source not found' } })
    }

    await db.update(eventSources).set({ ...updates, updatedAt: new Date() }).where(eq(eventSources.id, id))

    await db.insert(eventsLog).values({
      actor: request.currentUser!.id,
      action: 'event_source_updated',
      metadata: { sourceId: id, updates },
    })

    const [updated] = await db.select().from(eventSources).where(eq(eventSources.id, id)).limit(1)
    return reply.send({
      data: {
        id: updated.id,
        name: updated.name,
        url: updated.url,
        type: updated.type,
        notes: updated.notes,
        is_active: updated.isActive,
      },
    })
  })

  app.get('/event-sources/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }
    // last_event_added_at/is_stale (below) look at every event ever ingested
    // from this source, all statuses/dates — that's what tells you whether
    // ingestion has gone quiet. The event list is split into upcoming and
    // past below.
    const today = todayInChicago()
    const allSourceConditions = and(eq(events.sourceId, id), isNull(events.deletedAt))

    const [[source], sourceEvents, [{ lastEventAddedAt }]] = await Promise.all([
      db
        .select()
        .from(eventSources)
        .where(and(eq(eventSources.id, id), isNull(eventSources.deletedAt)))
        .limit(1),
      db
        .select({ id: events.id, title: events.title, startDate: events.startDate, status: events.status })
        .from(events)
        .where(allSourceConditions)
        .orderBy(asc(events.startDate)),
      // The postgres.js driver returns a raw, untyped `sql` aggregate as a
      // string rather than a Date, unlike drizzle-mapped table columns.
      db.select({ lastEventAddedAt: sql<string | null>`max(${events.createdAt})` }).from(events).where(allSourceConditions),
    ])

    if (!source) {
      return reply.code(404).send({ error: { message: 'Source not found' } })
    }

    // sourceEvents is already upcoming-only (query above), so just check status.
    const eventCount = sourceEvents.filter((e) => e.status === 'approved' && e.startDate >= today).length

    return reply.send({
      data: {
        id: source.id,
        name: source.name,
        url: source.url,
        type: source.type,
        notes: source.notes,
        is_active: source.isActive,
        render_js: source.renderJs,
        distance_exempt: source.distanceExempt,
        last_checked_at: source.lastCheckedAt,
        last_event_added_at: lastEventAddedAt,
        is_stale: isSourceStale(lastEventAddedAt ? new Date(lastEventAddedAt) : null),
        event_count: eventCount,
        // Upcoming soonest-first, past most-recent-first (Ben, 2026-09-27:
        // the source page should show both).
        events: sourceEvents
          .filter((e) => e.startDate >= today)
          .map((e) => ({ id: e.id, title: e.title, start_date: e.startDate, status: e.status })),
        past_events: sourceEvents
          .filter((e) => e.startDate < today)
          .reverse()
          .map((e) => ({ id: e.id, title: e.title, start_date: e.startDate, status: e.status })),
      },
    })
  })

  app.get('/events', publicRead, async (request, reply) => {
    const query = request.query as {
      limit?: string
      cursor?: string
      include_hidden?: string
      topics?: string
      before_time?: string
      after_time?: string
      tz?: string
    }
    const limit = Math.min(Number(query.limit) || 20, 100)
    const userId = request.currentUser?.id ?? null
    // Feedback #48 — the next-occurrence collapse below hides later dates of
    // a recurring series with no indicator; this flag bypasses the collapse
    // so a client that's already shown the hidden count can ask for
    // everything. Left off (the default), behavior is unchanged from before.
    const includeHidden = query.include_hidden === 'true'
    // Feedback #97 — topic (Movie Night, Sports & Fitness, ...) and an
    // hours-of-day range ("only show events starting between HH:MM and HH:MM").
    const topics = parseTopicsParam(query.topics)
    const beforeTime = parseBeforeTimeParam(query.before_time)
    const afterTime = parseAfterTimeParam(query.after_time)
    const timeZone = parseTimeZoneParam(query.tz)

    let cursorStartDate: string | null = null
    let cursorSortTime: string | null = null
    let cursorId: string | null = null
    if (query.cursor) {
      const [startDate, sortTime, id] = Buffer.from(query.cursor, 'base64url').toString('utf8').split('|')
      cursorStartDate = startDate ?? null
      cursorSortTime = sortTime ?? null
      cursorId = id ?? null
    }

    const today = todayInChicago()
    // Feedback #111 (2026-08-19): a recurring series' later occurrences used
    // to always hide behind "Show N hidden repeating events," even one
    // starting just as soon as the series' own next occurrence — a member
    // saw only one of two block parties happening the same weekend until
    // they tapped reveal. Any occurrence within the next 7 days now shows
    // by default alongside the series' soonest one; only occurrences
    // further out than that AND not the soonest stay behind the reveal.
    const sevenDaysOut = addDays(today, 7)

    const conditions = [
      eq(events.status, 'approved'),
      isNull(events.deletedAt),
      gte(events.startDate, today),
      ...buildEventFilterConditions(topics, beforeTime, afterTime, timeZone),
    ]

    // Events with no specific start_time (null = no specific time, distinct
    // from all_day — see CLAUDE.md) sort after every timed event on the same
    // day, since we can't place them chronologically within the day.
    const sortTimeExpr = sql`coalesce(${events.startTime}, '23:59:59'::time)`

    // A recurring event (e.g. "Weekly Story Time") is ingested as one row per
    // occurrence sharing the same (title, source_url) — see CLAUDE.md's
    // ingestion dedup key. Rank occurrences within each series by date and
    // keep only the soonest upcoming one; later occurrences resurface on
    // their own once the current one passes and drops out of the `gte`
    // filter above. Events with no source_url (user submissions) fall into
    // their own single-row partition via the id fallback, so same-titled
    // one-off suggestions are never collapsed together.
    const nextOccurrence = db.$with('next_occurrence').as(
      db
        .select({
          ...getTableColumns(events),
          rn: sql<number>`row_number() over (partition by ${events.title}, coalesce(${events.sourceUrl}, ${events.id}::text) order by ${events.startDate} asc, ${sortTimeExpr} asc, ${events.id} asc)`.as(
            'rn',
          ),
          sortTime: sortTimeExpr.as('sort_time'),
        })
        .from(events)
        .where(and(...conditions)),
    )

    // Pre-aggregated once via GROUP BY rather than a correlated subquery
    // re-run per returned row — cheaper on the paginated list than the
    // single-row interestedCountExpr/interestedPeopleExpr used by
    // GET /events/:id above. Substitutes "You" for the current viewer's own
    // name, same as interestedPeopleExpr.
    const interestCounts = db.$with('interest_counts').as(
      db
        .select({
          eventId: eventInterests.eventId,
          interestedCount: sql<number>`count(*) filter (where ${eventInterests.status} = 'interested')::int`.as(
            'interested_count',
          ),
          interestedPeople: sql<InterestedPersonSummary[]>`coalesce(json_agg(json_build_object('name', case when ${eventInterests.userId} = ${userId} then 'You' else ${users.name} end, 'avatar_url', ${users.avatarUrl}) order by ${eventInterests.createdAt}) filter (where ${eventInterests.status} = 'interested'), '[]'::json)`.as(
            'interested_people',
          ),
        })
        .from(eventInterests)
        .innerJoin(users, eq(users.id, eventInterests.userId))
        .where(isNull(eventInterests.deletedAt))
        .groupBy(eventInterests.eventId),
    )

    const cursorCondition =
      cursorStartDate && cursorSortTime && cursorId
        ? sql`(${nextOccurrence.startDate}, ${nextOccurrence.sortTime}, ${nextOccurrence.id}) > (${cursorStartDate}, ${cursorSortTime}::time, ${cursorId})`
        : null
    // includeHidden drops the rn=1-or-within-7-days filter entirely (every
    // occurrence, not just the visible-by-default ones); with neither
    // condition present (hidden included, no cursor) we need an explicit
    // `true` since .where() can't take an empty condition.
    const rnCondition = includeHidden ? null : or(eq(nextOccurrence.rn, 1), lte(nextOccurrence.startDate, sevenDaysOut))
    const whereClause =
      rnCondition && cursorCondition ? and(rnCondition, cursorCondition) : (rnCondition ?? cursorCondition ?? sql`true`)

    const [rows, [hiddenCountRow]] = await Promise.all([
      db
        .with(nextOccurrence, interestCounts)
        .select({
          id: nextOccurrence.id,
          title: nextOccurrence.title,
          description: nextOccurrence.description,
          startsAt: nextOccurrence.startsAt,
          endsAt: nextOccurrence.endsAt,
          startDate: nextOccurrence.startDate,
          startTime: nextOccurrence.startTime,
          endTime: nextOccurrence.endTime,
          allDay: nextOccurrence.allDay,
          address: nextOccurrence.address,
          locationName: nextOccurrence.locationName,
          latitude: nextOccurrence.latitude,
          longitude: nextOccurrence.longitude,
          sourceUrl: nextOccurrence.sourceUrl,
          imageUrl: nextOccurrence.imageUrl,
          thumbnailUrl: nextOccurrence.thumbnailUrl,
          submittedByUserId: nextOccurrence.submittedByUserId,
          topic: nextOccurrence.topic,
          interestStatus: eventInterests.status,
          interestedCount: sql<number>`coalesce(${interestCounts.interestedCount}, 0)`,
          interestedPeople: sql<InterestedPersonSummary[]>`coalesce(${interestCounts.interestedPeople}, '[]'::json)`,
          submittedBy: submittedByExpr(nextOccurrence.submittedByUserId),
          sortTime: nextOccurrence.sortTime,
        })
        .from(nextOccurrence)
        .leftJoin(
          eventInterests,
          userId
            ? and(eq(eventInterests.eventId, nextOccurrence.id), eq(eventInterests.userId, userId), isNull(eventInterests.deletedAt))
            : sql`false`,
        )
        .leftJoin(interestCounts, eq(interestCounts.eventId, nextOccurrence.id))
        .where(whereClause)
        .orderBy(asc(nextOccurrence.startDate), asc(nextOccurrence.sortTime), asc(nextOccurrence.id))
        .limit(limit + 1),
      // Total suppressed-occurrence count across the whole upcoming window,
      // not just this page — same nextOccurrence CTE, reused in a second,
      // independent query rather than folded into the paginated one above.
      // Matches rnCondition's own visibility rule: an occurrence only stays
      // hidden if it's neither the series' soonest nor within 7 days.
      includeHidden
        ? Promise.resolve([{ count: 0 }])
        : db
            .with(nextOccurrence)
            .select({
              count: sql<number>`count(*) filter (where ${nextOccurrence.rn} > 1 and ${nextOccurrence.startDate} > ${sevenDaysOut})::int`,
            })
            .from(nextOccurrence),
    ])

    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    const nextCursor =
      hasMore && last ? Buffer.from(`${last.startDate}|${last.sortTime}|${last.id}`).toString('base64url') : null

    return reply.send({
      data: page.map((row) =>
        serializeEvent(
          row,
          row.interestStatus as InterestStatus | null,
          row.interestedCount,
          row.interestedPeople,
          request.currentUser,
          row.submittedBy,
        ),
      ),
      has_more: hasMore,
      next_cursor: nextCursor,
      hidden_count: hiddenCountRow?.count ?? 0,
    })
  })

  // Attendance-signal social proof only (see CLAUDE.md's data classification) —
  // name and avatar, never contact info — mirroring the invited-by list already
  // exposed in the admin users view.
  app.get('/events/:id/interested', { preHandler: requireAuth }, async (request, reply) => {
    const { id } = request.params as { id: string }

    const rows = await db
      .select({ id: users.id, name: users.name, avatarUrl: users.avatarUrl })
      .from(eventInterests)
      .innerJoin(users, eq(users.id, eventInterests.userId))
      .where(and(eq(eventInterests.eventId, id), eq(eventInterests.status, 'interested'), isNull(eventInterests.deletedAt)))
      .orderBy(asc(eventInterests.createdAt))

    return reply.send({
      data: rows.map((row) => ({ id: row.id, name: row.name, avatar_url: row.avatarUrl })),
    })
  })

  // Calendar week view (feedback #97) — every real occurrence within a
  // Sunday-Saturday week, not the next-occurrence-collapsed set the main
  // list above shows; see week-query.ts's own header for why this is a
  // deliberate parallel query rather than a variant of the CTE above.
  app.get('/events/week', publicRead, async (request, reply) => {
    const query = request.query as { start?: string; topics?: string; before_time?: string; after_time?: string; tz?: string }
    const weekStart = query.start
    if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
      return reply.code(400).send({ error: { message: 'start (YYYY-MM-DD) is required' } })
    }
    const topics = parseTopicsParam(query.topics)
    const beforeTime = parseBeforeTimeParam(query.before_time)
    const afterTime = parseAfterTimeParam(query.after_time)

    const weekEvents = await getEventsForWeek(weekStart, topics, beforeTime, afterTime, parseTimeZoneParam(query.tz), request.currentUser)
    return reply.send({ data: weekEvents })
  })
}
