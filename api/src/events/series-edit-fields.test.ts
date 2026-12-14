import { describe, expect, it } from 'vitest'

import { mergeSeriesEdit } from './series-edit-fields.js'

const row = (over: Partial<Parameters<typeof mergeSeriesEdit>[0]> = {}) => ({
  title: 'Book Club',
  description: 'Monthly',
  startsAt: new Date('2026-12-27T19:00:00Z'),
  endsAt: null,
  allDay: false,
  locationName: 'Two Hearted Queen',
  address: '1201 W Roscoe St',
  sourceUrl: 'https://example.com/club',
  topic: 'Community & Social',
  imageUrl: '/uploads/a.jpg',
  thumbnailUrl: '/uploads/a-thumb.jpg',
  ...over,
})

describe('mergeSeriesEdit', () => {
  it('copies only the chosen fields and always keeps the later date’s own time', () => {
    const later = row({ startsAt: new Date('2027-01-31T19:00:00Z'), description: 'January pick' })
    const edited = row({ locationName: 'Long Room', address: '1612 W Irving Park Rd', description: 'Changed too', startsAt: new Date('2026-12-27T20:00:00Z') })
    const merged = mergeSeriesEdit(later, edited, ['location_name', 'address'])
    expect(merged.location_name).toBe('Long Room')
    expect(merged.address).toBe('1612 W Irving Park Rd')
    expect(merged.description).toBe('January pick')
    expect(merged.times.startsAt).toEqual(new Date('2027-01-31T19:00:00Z'))
    expect(merged.image_url).toBe('/uploads/a.jpg')
  })

  it('copies the photo as a pair', () => {
    const merged = mergeSeriesEdit(row(), row({ imageUrl: '/uploads/b.jpg', thumbnailUrl: '/uploads/b-thumb.jpg' }), ['image'])
    expect([merged.image_url, merged.thumbnail_url]).toEqual(['/uploads/b.jpg', '/uploads/b-thumb.jpg'])
  })
})
