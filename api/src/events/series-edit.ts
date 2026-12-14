// "Apply to the later dates too" (feedback #193, 2026-12-14: the book club
// moved to Long Room, "this should be easy to do in app for a series"). After
// a member saves an edit to one date, the page offers to copy the fields they
// changed onto that date's later dates in its series (series.ts). Each date
// goes through the same applyEventEdit() a normal edit does, so each gets its
// own History entry and can be restored on its own. Dates and times are never
// copied: they're what makes each date its own.
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { db } from '../db/client.js'
import { events, eventsLog } from '../db/schema.js'
import { applyEventEdit } from './edit.js'
import { mergeSeriesEdit, type SeriesEditField } from './series-edit-fields.js'

const editableColumns = {
  id: events.id,
  title: events.title,
  description: events.description,
  startsAt: events.startsAt,
  endsAt: events.endsAt,
  allDay: events.allDay,
  startDate: events.startDate,
  locationName: events.locationName,
  address: events.address,
  sourceUrl: events.sourceUrl,
  topic: events.topic,
  imageUrl: events.imageUrl,
  thumbnailUrl: events.thumbnailUrl,
}
// Copies `fields` from `anchorId` onto each of `eventIds` dated on or after it.
// The ids come from the page's own series lookup, made before the save (a
// changed title would no longer match its series afterwards). Any member may
// edit any event, so there's no further permission check.
export async function applyEditToLaterDates(
  anchorId: string,
  eventIds: string[],
  fields: readonly SeriesEditField[],
  actorUserId: string,
): Promise<{ error: 'not_found' } | { updatedIds: string[] }> {
  const [anchor] = await db
    .select(editableColumns)
    .from(events)
    .where(and(eq(events.id, anchorId), isNull(events.deletedAt)))
    .limit(1)
  if (!anchor) return { error: 'not_found' }
  const ids = eventIds.filter((id) => id !== anchorId)
  if (ids.length === 0 || fields.length === 0) return { updatedIds: [] }

  const targets = await db
    .select(editableColumns)
    .from(events)
    .where(and(inArray(events.id, ids), isNull(events.deletedAt)))
  const later = targets.filter((t) => t.startDate >= anchor.startDate)

  const updatedIds: string[] = []
  for (const target of later) {
    if ((await applyEventEdit(target.id, mergeSeriesEdit(target, anchor, fields), actorUserId)) === null) updatedIds.push(target.id)
  }
  await db.insert(eventsLog).values({
    actor: actorUserId,
    action: 'event_series_edited',
    metadata: { eventId: anchorId, fields: [...fields], updatedEventIds: updatedIds },
  })
  return { updatedIds }
}
