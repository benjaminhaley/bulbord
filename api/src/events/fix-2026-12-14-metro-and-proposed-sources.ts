// Feedback #196 (2026-12-14), one-off: Metro Chicago came in from one member's
// photo of a single show and went live as a crawled source, listing every
// concert. Dismiss it the same way Pipeline Review's Dismiss does (off, its
// crawled upcoming events removed, the member's own post kept), and send the
// other bars/restaurants found the same way to the new proposed-sources queue
// for Ben to decide (his choice: "put them in the queue").
//
// Run: cd api && DATABASE_URL=<prod DATABASE_PUBLIC_URL> npx tsx src/events/fix-2026-12-14-metro-and-proposed-sources.ts
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { db } from '../db/client.js'
import { eventSources, eventsLog } from '../db/schema.js'
import { dismissSource } from './proposed-sources.js'

const ACTOR = 'system:feedback-196'
const METRO = '0548b87c-8a13-4193-bef7-5ee93ed35a79'
const TO_QUEUE = [
  'ce7df66a-fa3d-4fa2-a00b-654c1ec3cdc8', // Blind Wolf Speakeasy
  '9edecc31-f67c-4e6c-b0bb-ad4b98e40efa', // KOVAL Distillery
  'e3d920b3-f0e5-43c6-b843-fa02469692ea', // Mrs. Murphy & Sons Irish Bistro
]

const { removedEventIds } = await dismissSource(METRO, ACTOR)
console.log(`Metro dismissed; removed ${removedEventIds.length} crawled upcoming events`)

const queued = await db
  .update(eventSources)
  .set({ isActive: false, proposedAt: new Date(), updatedAt: new Date() })
  .where(and(inArray(eventSources.id, TO_QUEUE), isNull(eventSources.deletedAt)))
  .returning({ id: eventSources.id, name: eventSources.name })
for (const s of queued) {
  await db.insert(eventsLog).values({ actor: ACTOR, action: 'event_source_proposed', metadata: { sourceId: s.id } })
}
console.log(`Queued for review: ${queued.map((s) => s.name).join(', ')}`)
const [metro] = await db.select({ isActive: eventSources.isActive }).from(eventSources).where(eq(eventSources.id, METRO))
console.log('Metro active:', metro.isActive)
process.exit(0)
