// Proposed sources (feedback #196, 2026-12-14). A source found from a
// member's photo post (source-registration.ts) is saved turned off with
// proposed_at set. Pipeline Review lists every proposed source, whatever
// window it's showing, with Approve / Dismiss:
// - Approve turns it on, so the weekly run crawls it from then on.
// - Dismiss leaves it off for good (it keeps its row, so the same URL is never
//   proposed again) and removes its upcoming events that came from crawling
//   it. Events a member posted stay: the one show someone photographed is
//   still worth listing even when the venue isn't (Ben: Metro).
import { and, asc, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm'

import { todayInChicago } from '../dates.js'
import { db } from '../db/client.js'
import { eventSources, events, eventsLog, users } from '../db/schema.js'

export interface ProposedSource {
  id: string
  name: string
  url: string
  proposedAt: Date
  // The member post(s) it was found from, oldest first.
  foundFrom: { eventId: string; title: string; postedByName: string | null }[]
  // Upcoming events that came from crawling it (removed on Dismiss).
  upcomingSourcedCount: number
}

export async function listProposedSources(): Promise<ProposedSource[]> {
  const sources = await db
    .select({ id: eventSources.id, name: eventSources.name, url: eventSources.url, proposedAt: eventSources.proposedAt })
    .from(eventSources)
    .where(and(isNotNull(eventSources.proposedAt), isNull(eventSources.deletedAt)))
    .orderBy(asc(eventSources.proposedAt))
  if (sources.length === 0) return []

  const ids = sources.map((s) => s.id)
  const linked = await db
    .select({
      id: events.id,
      sourceId: events.sourceId,
      title: events.title,
      startDate: events.startDate,
      submittedByUserId: events.submittedByUserId,
      postedByName: users.name,
    })
    .from(events)
    .leftJoin(users, eq(users.id, events.submittedByUserId))
    .where(and(inArray(events.sourceId, ids), isNull(events.deletedAt)))
    .orderBy(asc(events.createdAt))

  const today = todayInChicago()
  return sources.map((s) => {
    const mine = linked.filter((e) => e.sourceId === s.id)
    return {
      id: s.id,
      name: s.name,
      url: s.url,
      proposedAt: s.proposedAt!,
      foundFrom: mine
        .filter((e) => e.submittedByUserId)
        .map((e) => ({ eventId: e.id, title: e.title, postedByName: e.postedByName })),
      upcomingSourcedCount: mine.filter((e) => !e.submittedByUserId && e.startDate >= today).length,
    }
  })
}

type Decision = { ok: true } | { ok: false; status: 404 | 409; message: string }

async function findProposed(id: string) {
  const [source] = await db
    .select({ id: eventSources.id, proposedAt: eventSources.proposedAt })
    .from(eventSources)
    .where(and(eq(eventSources.id, id), isNull(eventSources.deletedAt)))
    .limit(1)
  return source
}

export async function approveProposedSource(id: string, actorUserId: string): Promise<Decision> {
  const source = await findProposed(id)
  if (!source) return { ok: false, status: 404, message: 'Source not found' }
  if (!source.proposedAt) return { ok: false, status: 409, message: 'This source isn’t waiting for review' }
  await db.update(eventSources).set({ isActive: true, proposedAt: null, updatedAt: new Date() }).where(eq(eventSources.id, id))
  await db.insert(eventsLog).values({ actor: actorUserId, action: 'event_source_approved', metadata: { sourceId: id } })
  return { ok: true }
}

// Also used directly (not only from the review page) to take a source that's
// already live out, the same way: see fix-2026-12-14-metro-and-proposed-sources.ts.
export async function dismissSource(id: string, actorUserId: string): Promise<{ removedEventIds: string[] }> {
  const now = new Date()
  await db.update(eventSources).set({ isActive: false, proposedAt: null, updatedAt: now }).where(eq(eventSources.id, id))
  const removed = await db
    .update(events)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        eq(events.sourceId, id),
        isNull(events.submittedByUserId),
        isNull(events.deletedAt),
        gte(events.startDate, todayInChicago(now)),
      ),
    )
    .returning({ id: events.id })
  const removedEventIds = removed.map((r) => r.id)
  await db.insert(eventsLog).values({ actor: actorUserId, action: 'event_source_dismissed', metadata: { sourceId: id, removedEventIds } })
  return { removedEventIds }
}

export async function dismissProposedSource(id: string, actorUserId: string): Promise<Decision & { removedCount?: number }> {
  const source = await findProposed(id)
  if (!source) return { ok: false, status: 404, message: 'Source not found' }
  if (!source.proposedAt) return { ok: false, status: 409, message: 'This source isn’t waiting for review' }
  const { removedEventIds } = await dismissSource(id, actorUserId)
  return { ok: true, removedCount: removedEventIds.length }
}
