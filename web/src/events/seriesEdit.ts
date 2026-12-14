// "Apply to the later dates too" (feedback #193): which of the fields a save
// changed can be copied onto the series' later dates. Dates and times never
// are; they're what makes each date its own.
import type { Event, SeriesEditField } from './api'

const FIELD_LABELS: Record<SeriesEditField, string> = {
  title: 'title',
  description: 'description',
  location_name: 'place',
  address: 'address',
  source_url: 'link',
  topic: 'topic',
  image: 'photo',
}

export function changedSeriesFields(before: Event, after: Event): SeriesEditField[] {
  const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? '') === (b ?? '')
  const fields: SeriesEditField[] = []
  if (!same(before.title, after.title)) fields.push('title')
  if (!same(before.description, after.description)) fields.push('description')
  if (!same(before.location_name, after.location_name)) fields.push('location_name')
  if (!same(before.address, after.address)) fields.push('address')
  if (!same(before.source_url, after.source_url)) fields.push('source_url')
  if (!same(before.topic, after.topic)) fields.push('topic')
  if (!same(before.image_url, after.image_url)) fields.push('image')
  return fields
}

// "place and address", "title, place and photo".
export function describeSeriesFields(fields: SeriesEditField[]): string {
  const labels = fields.map((f) => FIELD_LABELS[f])
  return labels.length <= 1 ? (labels[0] ?? '') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}
