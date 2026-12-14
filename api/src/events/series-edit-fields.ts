// The pure part of series-edit.ts (feedback #193): which fields can be
// copied to a series' later dates, and the merge itself.
import type { EventEditableFields } from './edit.js'

const SERIES_EDIT_FIELDS = ['title', 'description', 'location_name', 'address', 'source_url', 'topic', 'image'] as const
export type SeriesEditField = (typeof SERIES_EDIT_FIELDS)[number]

export function isSeriesEditField(value: unknown): value is SeriesEditField {
  return typeof value === 'string' && (SERIES_EDIT_FIELDS as readonly string[]).includes(value)
}

export type EditableRow = {
  title: string
  description: string | null
  startsAt: Date
  endsAt: Date | null
  allDay: boolean
  locationName: string | null
  address: string | null
  sourceUrl: string | null
  topic: string | null
  imageUrl: string
  thumbnailUrl: string
}

// The later date's own fields, with the chosen ones taken from the edited date.
export function mergeSeriesEdit(target: EditableRow, source: EditableRow, fields: readonly SeriesEditField[]): EventEditableFields {
  const pick = <T>(field: SeriesEditField, fromSource: T, fromTarget: T) => (fields.includes(field) ? fromSource : fromTarget)
  return {
    title: pick('title', source.title, target.title),
    description: pick('description', source.description, target.description),
    times: { startsAt: target.startsAt, endsAt: target.endsAt, allDay: target.allDay },
    location_name: pick('location_name', source.locationName, target.locationName),
    address: pick('address', source.address, target.address),
    source_url: pick('source_url', source.sourceUrl, target.sourceUrl),
    topic: pick('topic', source.topic, target.topic),
    image_url: pick('image', source.imageUrl, target.imageUrl),
    thumbnail_url: pick('image', source.thumbnailUrl, target.thumbnailUrl),
  }
}
