import { describe, expect, it } from 'vitest'

import { pipelineReviewSubject, renderPipelineReviewHtml } from './pipeline-review-template.js'
import type { KeptReviewItem, RejectedReviewItem } from './pipeline-review-service.js'

function kept(overrides: Partial<KeptReviewItem> = {}): KeptReviewItem {
  return {
    id: 'kept-1',
    title: 'Fall Festival',
    sourceId: 'source-1',
    sourceName: 'Example Source',
    submittedByUserId: null,
    submittedByName: null,
    createdAt: new Date('2026-09-09T12:00:00Z'),
    status: 'approved',
    imageUrl: '/uploads/events/a.jpg',
    thumbnailUrl: '/uploads/events/a-thumb.jpg',
    startDate: '2026-10-10',
    startTime: null,
    endTime: null,
    allDay: true,
    address: '3252 N Broadway',
    locationName: 'Nettelhorst School',
    description: 'Games, food trucks, and a costume parade.',
    sourceUrl: 'https://example.com/fall-festival',
    relevanceReason: 'legitimate neighborhood festival',
    checks: null,
    pipelineChecksPassed: true,
    reviewedAt: null,
    reviewedByName: null,
    reviewNote: null,
    ...overrides,
  }
}

function rejected(overrides: Partial<RejectedReviewItem> = {}): RejectedReviewItem {
  return {
    id: 'rejected-1',
    title: 'Adults-only Wine Tasting',
    sourceId: 'source-1',
    sourceName: 'Example Source',
    candidateData: {
      title: 'Adults-only Wine Tasting',
      startDate: '2026-10-10',
      allDay: true,
      sourceUrl: 'https://example.com/wine',
      status: 'approved',
    },
    rejectionType: 'relevance',
    rejectionReason: 'age-restricted',
    duplicateOfEventId: null,
    duplicateOfEventTitle: null,
    checks: null,
    createdAt: new Date('2026-09-09T12:00:00Z'),
    reviewedAt: null,
    reviewedByName: null,
    reviewAction: null,
    reviewNote: null,
    addedAsEventId: null,
    ...overrides,
  }
}

describe('pipelineReviewSubject', () => {
  it('includes the kept/rejected counts and a short date', () => {
    const subject = pipelineReviewSubject(new Date('2026-09-09T12:00:00Z'), 8, 3)
    expect(subject).toBe('Pipeline Review: 8 added, 3 rejected — Wed, Sep 9')
  })

  it('prepends a test prefix when given one', () => {
    const subject = pipelineReviewSubject(new Date('2026-09-09T12:00:00Z'), 0, 0, '[Test] ')
    expect(subject).toMatch(/^\[Test\] Pipeline Review:/)
  })
})

describe('renderPipelineReviewHtml', () => {
  it('reports separate relevance/duplicate rejection counts', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [kept()],
      rejected: [rejected(), rejected({ id: 'rejected-2', rejectionType: 'duplicate', rejectionReason: 'Exact match' })],
      webUrl: 'https://nettelhorst.bulbord.com',
    })

    expect(html).toContain('<strong>1</strong> event added')
    expect(html).toContain('<strong>2</strong> candidates rejected (1 not relevant, 1 duplicate)')
    expect(html).toContain('href="https://nettelhorst.bulbord.com/admin/pipeline-review"')
  })

  it('always claims a run happened, on the real send and its test-preview alike', () => {
    const html = renderPipelineReviewHtml({ runDate: new Date('2026-09-09T12:00:00Z'), kept: [], rejected: [], webUrl: 'https://example.com' })
    expect(html).toContain('The event-sourcing pipeline ran')
  })

  it('calls out how many kept events are held back by a failing check', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [kept({ id: 'a', status: 'approved' }), kept({ id: 'b', status: 'pending' })],
      rejected: [],
      webUrl: 'https://example.com',
    })

    expect(html).toContain('<strong>1</strong> held back')
  })

  it('escapes candidate titles and reasons before embedding them in HTML', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [],
      rejected: [rejected({ title: '<script>alert(1)</script>', rejectionReason: 'a & b' })],
      webUrl: 'https://nettelhorst.bulbord.com',
    })

    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('a &amp; b')
  })

  it('links a duplicate rejection straight to the event it matched', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [],
      rejected: [
        rejected({
          title: 'Fall Fest Redux',
          rejectionType: 'duplicate',
          rejectionReason: 'Exact match of an already-ingested event',
          duplicateOfEventId: 'event-42',
          duplicateOfEventTitle: 'Fall Festival',
        }),
      ],
      webUrl: 'https://nettelhorst.bulbord.com',
    })

    expect(html).toContain('href="https://nettelhorst.bulbord.com/events/event-42"')
    expect(html).toContain('>Fall Festival<')
  })

  it('falls back to the plain rejection reason when a duplicate has no matched event id', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [],
      rejected: [rejected({ rejectionType: 'duplicate', rejectionReason: 'Exact match', duplicateOfEventId: null })],
      webUrl: 'https://nettelhorst.bulbord.com',
    })

    expect(html).toContain('<li style="margin-bottom:4px;"><strong>Adults-only Wine Tasting</strong> — Exact match</li>')
  })

  it('renders a plain "0 events added" / "0 candidates rejected" summary when nothing happened', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-09T12:00:00Z'),
      kept: [],
      rejected: [],
      webUrl: 'https://nettelhorst.bulbord.com',
    })

    expect(html).toContain('<strong>0</strong> events added')
    expect(html).toContain('<strong>0</strong> candidates rejected (0 not relevant, 0 duplicate)')
  })

  it('lists sources that failed to check, noting ones fixed since', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-09-23T12:00:00Z'),
      kept: [],
      rejected: [],
      webUrl: 'https://example.com',
      sourceFailures: [
        { name: 'Merlo Library', error: 'Failed query: insert into "events"', resolved: true },
        { name: 'Nature Museum', error: "Couldn't read the source page", resolved: false },
      ],
    })
    expect(html).toContain('<strong>2</strong> sources failed to check (1 since fixed)')
    expect(html).toContain('<strong>Merlo Library</strong> (fixed since)')
    expect(html).toContain("<strong>Nature Museum</strong> — Couldn't read the source page")
  })

  it('lists proposed sources waiting for a decision (feedback #196)', () => {
    const html = renderPipelineReviewHtml({
      runDate: new Date('2026-12-16T12:00:00Z'),
      kept: [],
      rejected: [],
      webUrl: 'https://example.com',
      proposedSources: [{ name: 'Metro <Chicago>', url: 'https://metrochicago.com/' }],
      proposedListings: [{ title: 'Lakeview Run Club' }],
    })
    expect(html).toContain('<strong>1</strong> proposed Sports &amp; Clubs listing to approve or dismiss')
    expect(html).toContain('<strong>1</strong> proposed source to approve or dismiss')
    expect(html).toContain('<strong>Metro &lt;Chicago&gt;</strong> — https://metrochicago.com/')
  })

  it('omits the proposed-sources line when there are none', () => {
    const html = renderPipelineReviewHtml({ runDate: new Date('2026-12-16T12:00:00Z'), kept: [], rejected: [], webUrl: 'https://example.com' })
    expect(html).not.toContain('proposed source')
  })

  it('omits the failures section when every source checked fine', () => {
    const html = renderPipelineReviewHtml({ runDate: new Date('2026-09-23T12:00:00Z'), kept: [], rejected: [], webUrl: 'https://example.com' })
    expect(html).not.toContain('failed to check')
  })
})
