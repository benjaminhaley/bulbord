import { describe, expect, it } from 'vitest'

import type { Event } from './api'
import { changedSeriesFields, describeSeriesFields } from './seriesEdit'

const event = (over: Partial<Event> = {}) =>
  ({
    title: 'Book Club',
    description: null,
    location_name: 'Two Hearted Queen',
    address: '1201 W Roscoe St',
    source_url: null,
    topic: null,
    image_url: '/a.jpg',
    start_date: '2026-12-27',
    ...over,
  }) as Event

describe('changedSeriesFields', () => {
  it('lists the copyable fields that changed, ignoring the date and null vs empty', () => {
    const after = event({ location_name: 'Long Room', address: '1612 W Irving Park Rd', description: '', start_date: '2026-12-28' })
    expect(changedSeriesFields(event(), after)).toEqual(['location_name', 'address'])
  })
  it('is empty when only the date or time changed', () => {
    expect(changedSeriesFields(event(), event({ start_date: '2027-01-03' }))).toEqual([])
  })
})

describe('describeSeriesFields', () => {
  it('reads as a list', () => {
    expect(describeSeriesFields(['location_name', 'address'])).toBe('place and address')
    expect(describeSeriesFields(['title', 'location_name', 'image'])).toBe('title, place and photo')
  })
})
