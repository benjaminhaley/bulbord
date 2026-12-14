// Feedback #191 / #194 (2026-12-14), one-off: Ben asked to "go over" the
// researched candidates in Pipeline Review rather than have them added
// outright (#196: new sources are run by him first). Three event sources are
// saved as proposed (off, proposed_at set; events/proposed-sources.ts) and
// three running clubs as 'pending' Sports & Clubs listings with no photo yet
// (sports-clubs/proposed.ts; Approve finds the photo on the server).
//
// Researched 2026-12-14:
// - Lakeview Run Club: Strava club page + ABC7 (Aug 2024): Tuesdays 6:30 pm,
//   meets at the Nettelhorst playground (3252 N Broadway), out-and-back on the
//   Lakefront Path, ends at Roscoe's Tavern. Free, just show up. Adult group.
// - Frontrunners Chicago: its RunSignup page: Tuesdays 6:30 pm, Saturdays
//   9 am, at the Totem Pole on the lakefront trail (Addison & Lake Shore Dr).
//   $35/yr individual, $55 couples. LGBTQ+ run/walk club, all welcome.
// - Fleet Feet Lakeview: its run club page + Eventbrite: Mondays 6 pm, 3-mile
//   route from the store, 3359 N Southport. Free, all paces; register on
//   Eventbrite.
//
// Run: cd api && DATABASE_URL=<prod DATABASE_PUBLIC_URL> npx tsx -r dotenv/config src/sports-clubs/seed-2026-12-14-proposed-running-clubs.ts
import { and, eq, isNull } from 'drizzle-orm'

import { addDays, todayInChicago } from '../dates.js'
import { db } from '../db/client.js'
import { eventSources, eventsLog, sportsClubOccurrences, sportsClubs } from '../db/schema.js'
import { haversineMiles, NETTELHORST_COORDS } from './geo.js'
import { withOccurrenceTimes } from './occurrence-times.js'

const ACTOR = 'system:feedback-191-194'

const SOURCES = [
  {
    name: 'Macaroni KID Chicago Northside',
    url: 'https://northsidechicago.macaronikid.com/events',
    renderJs: false,
    notes: 'Feedback #191 (2026-12-14): family events calendar for the north side (library storytimes, playgroups, kids events). Events past a mile are held by the distance check.',
  },
  {
    name: 'Athenaeum Center for Thought & Culture',
    url: 'https://www.athenaeumcenter.org/events',
    renderJs: false,
    notes: 'Feedback #191 (2026-12-14): 2936 N Southport, right about 1 mile from Nettelhorst. Lakeview Orchestra, concerts, talks; mostly adult. Its events reached us only via the Lakeview Roscoe Village Chamber calendar.',
  },
  {
    name: 'Center on Halsted',
    url: 'https://www.centeronhalsted.org/',
    renderJs: true,
    notes: 'Feedback #191 (2026-12-14): 3656 N Halsted, about half a mile away. Main events calendar (markets, talks), adult-leaning; the volunteer page is already a separate source. The site builds its pages with JavaScript, so it is rendered.',
  },
]

interface Club {
  title: string
  description: string
  cadenceNote: string
  locationName: string
  address: string
  lat: number
  lng: number
  price: string | null
  priceUnit: string | null
  pricePerWeek: string | null
  priceNote: string | null
  signupInstructions: string
  sourceUrl: string
  meetings: { day: number; start: string }[] // 0 = Sunday
}

const CLUBS: Club[] = [
  {
    title: 'Lakeview Run Club',
    description: 'A free weekly group run: out and back on the Lakefront Path, then burgers and beers at Roscoe’s Tavern (3356 N Halsted). Adult group.',
    cadenceNote: 'Every Tuesday at 6:30 pm, from the Nettelhorst playground.',
    locationName: 'Nettelhorst playground',
    address: '3252 N Broadway, Chicago, IL 60657',
    lat: NETTELHORST_COORDS.lat,
    lng: NETTELHORST_COORDS.lng,
    price: '0.00',
    priceUnit: 'free',
    pricePerWeek: '0.00',
    priceNote: null,
    signupInstructions: 'Just show up. Updates in the club’s Facebook group (facebook.com/groups/1284853928512221).',
    sourceUrl: 'https://www.strava.com/clubs/LakeviewRunningClub',
    meetings: [{ day: 2, start: '18:30' }],
  },
  {
    title: 'Frontrunners Chicago',
    description: 'An LGBTQ+ run/walk club, all welcome, with weekly lakefront runs and social events.',
    cadenceNote: 'Tuesdays at 6:30 pm and Saturdays at 9 am, at the Totem Pole on the lakefront trail near Addison.',
    locationName: 'Totem Pole, Lakefront Trail',
    address: 'Lakefront Trail at Addison St & Lake Shore Dr, Chicago, IL 60613',
    lat: 41.9476,
    lng: -87.6385,
    price: '35.00',
    priceUnit: 'per year',
    pricePerWeek: '1.00',
    priceNote: '$35 a year for individuals, $55 for couples.',
    signupInstructions: 'Join on the club’s RunSignup page.',
    sourceUrl: 'https://runsignup.com/MemberOrg/FrontrunnersChicago',
    meetings: [
      { day: 2, start: '18:30' },
      { day: 6, start: '09:00' },
    ],
  },
  {
    title: 'Fleet Feet Lakeview Run Club',
    description: 'A free weekly fun run from the Fleet Feet store, about 3 miles to the lakefront and back. All paces welcome.',
    cadenceNote: 'Every Monday at 6 pm, from the store.',
    locationName: 'Fleet Feet Lakeview',
    address: '3359 N Southport Ave, Chicago, IL 60657',
    lat: 41.9431,
    lng: -87.6638,
    price: '0.00',
    priceUnit: 'free',
    pricePerWeek: '0.00',
    priceNote: null,
    signupInstructions: 'Register for the weekly run on Eventbrite, or just show up. Bring water and lights.',
    sourceUrl: 'https://www.eventbrite.com/e/fleet-feet-running-club-fleet-feet-lakeview-tickets-748761695387',
    meetings: [{ day: 1, start: '18:00' }],
  },
]

for (const s of SOURCES) {
  const [existing] = await db.select({ id: eventSources.id }).from(eventSources).where(and(eq(eventSources.url, s.url), isNull(eventSources.deletedAt)))
  if (existing) continue
  const [created] = await db
    .insert(eventSources)
    .values({ name: s.name, url: s.url, type: 'website', isActive: false, proposedAt: new Date(), renderJs: s.renderJs, notes: s.notes })
    .returning({ id: eventSources.id })
  await db.insert(eventsLog).values({ actor: ACTOR, action: 'event_source_proposed', metadata: { sourceId: created.id } })
  console.log('proposed source', s.name)
}

const today = todayInChicago()
for (const c of CLUBS) {
  const [existing] = await db.select({ id: sportsClubs.id }).from(sportsClubs).where(and(eq(sportsClubs.title, c.title), isNull(sportsClubs.deletedAt)))
  if (existing) continue
  const [created] = await db
    .insert(sportsClubs)
    .values({
      title: c.title,
      description: c.description,
      category: 'Sports & Athletics',
      scheduleType: 'ongoing',
      cadenceNote: c.cadenceNote,
      price: c.price,
      priceUnit: c.priceUnit,
      pricePerWeek: c.pricePerWeek,
      priceNote: c.priceNote,
      address: c.address,
      locationName: c.locationName,
      latitude: String(c.lat),
      longitude: String(c.lng),
      distanceMiles: haversineMiles(NETTELHORST_COORDS.lat, NETTELHORST_COORDS.lng, c.lat, c.lng).toFixed(2),
      signupStatus: 'open',
      signupInstructions: c.signupInstructions,
      sourceUrl: c.sourceUrl,
      imageUrl: '',
      thumbnailUrl: '',
      status: 'pending',
    })
    .returning({ id: sportsClubs.id })
  // A rolling 12 weeks, like every other ongoing listing.
  const occurrences = []
  for (let i = 0; i < 84; i++) {
    const date = addDays(today, i)
    const day = new Date(`${date}T12:00:00Z`).getUTCDay()
    for (const m of c.meetings) if (m.day === day) occurrences.push(withOccurrenceTimes({ sportsClubId: created.id, date, startTime: m.start, endTime: null }))
  }
  if (occurrences.length) await db.insert(sportsClubOccurrences).values(occurrences)
  await db.insert(eventsLog).values({ actor: ACTOR, action: 'sports_club_proposed', metadata: { sportsClubId: created.id } })
  console.log('proposed listing', c.title, occurrences.length, 'meetings')
}
process.exit(0)
