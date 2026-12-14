// Proposed Sports & Clubs listings (2026-12-14, Ben: put the running clubs
// "in the pipeline view so I can go over them"). A researched listing is
// saved with status 'pending', which every public read already hides (they
// all require 'approved'), and with no photo yet (image_url ''). Pipeline
// Review lists them with Approve / Dismiss:
// - Approve makes it 'approved' and finds its photo here, on the server, from
//   its source page (a generated placeholder if none passes), so the image
//   lands in production storage rather than wherever a script ran.
// - Dismiss marks it 'rejected'.
import { and, asc, eq, isNull } from 'drizzle-orm'

import { db } from '../db/client.js'
import { eventsLog, sportsClubOccurrences, sportsClubs } from '../db/schema.js'
import { uploadPlaceholderImage } from '../uploads/placeholder.js'
import { enrichSportsClubSourceImage } from './image-enrichment.js'

export interface ProposedSportsClub {
  id: string
  title: string
  description: string | null
  cadenceNote: string | null
  locationName: string | null
  address: string | null
  distanceMiles: string | null
  priceNote: string | null
  signupInstructions: string | null
  sourceUrl: string | null
  firstOccurrences: string[] // Chicago dates
}

export async function listProposedSportsClubs(): Promise<ProposedSportsClub[]> {
  const rows = await db
    .select()
    .from(sportsClubs)
    .where(and(eq(sportsClubs.status, 'pending'), isNull(sportsClubs.deletedAt)))
    .orderBy(asc(sportsClubs.createdAt))
  return Promise.all(
    rows.map(async (r) => {
      const occurrences = await db
        .select({ date: sportsClubOccurrences.date })
        .from(sportsClubOccurrences)
        .where(and(eq(sportsClubOccurrences.sportsClubId, r.id), isNull(sportsClubOccurrences.deletedAt)))
        .orderBy(asc(sportsClubOccurrences.startsAt))
        .limit(3)
      return {
        id: r.id,
        title: r.title,
        description: r.description,
        cadenceNote: r.cadenceNote,
        locationName: r.locationName,
        address: r.address,
        distanceMiles: r.distanceMiles,
        priceNote: r.priceNote,
        signupInstructions: r.signupInstructions,
        sourceUrl: r.sourceUrl,
        firstOccurrences: occurrences.map((o) => o.date),
      }
    }),
  )
}

type Decision = { ok: true } | { ok: false; status: 404 | 409; message: string }

async function findPending(id: string) {
  const [row] = await db
    .select({ title: sportsClubs.title, status: sportsClubs.status, imageUrl: sportsClubs.imageUrl, sourceUrl: sportsClubs.sourceUrl })
    .from(sportsClubs)
    .where(and(eq(sportsClubs.id, id), isNull(sportsClubs.deletedAt)))
    .limit(1)
  return row
}

export async function approveProposedSportsClub(id: string, actorUserId: string): Promise<Decision> {
  const row = await findPending(id)
  if (!row) return { ok: false, status: 404, message: 'Listing not found' }
  if (row.status !== 'pending') return { ok: false, status: 409, message: 'This listing isn’t waiting for review' }
  const image = row.imageUrl
    ? null
    : ((row.sourceUrl ? await enrichSportsClubSourceImage([row.sourceUrl]).catch(() => null) : null) ??
      (await uploadPlaceholderImage(row.title, 'sportsclubs')))
  await db
    .update(sportsClubs)
    .set({ status: 'approved', approvedByUserId: actorUserId, ...(image ?? {}), updatedAt: new Date() })
    .where(eq(sportsClubs.id, id))
  await db.insert(eventsLog).values({ actor: actorUserId, action: 'sports_club_approved', metadata: { sportsClubId: id } })
  return { ok: true }
}

export async function dismissProposedSportsClub(id: string, actorUserId: string): Promise<Decision> {
  const row = await findPending(id)
  if (!row) return { ok: false, status: 404, message: 'Listing not found' }
  if (row.status !== 'pending') return { ok: false, status: 409, message: 'This listing isn’t waiting for review' }
  await db.update(sportsClubs).set({ status: 'rejected', updatedAt: new Date() }).where(eq(sportsClubs.id, id))
  await db.insert(eventsLog).values({ actor: actorUserId, action: 'sports_club_rejected', metadata: { sportsClubId: id } })
  return { ok: true }
}
