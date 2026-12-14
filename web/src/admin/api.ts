import { API_URL } from '../config'
import { authHeaders } from '../auth/token'

export interface AdminUser {
  id: string
  name: string
  avatar_url: string | null
  created_at: string
  invited_by_name: string | null
  newsletter_subscribed: boolean
  role: 'staff' | 'family' | 'other' | null
  role_other: string | null
  email: string | null
  // Null = signed up, waiting on approval (feedback #175).
  approved_at: string | null
}

export async function fetchAdminUsers(): Promise<AdminUser[]> {
  const response = await fetch(`${API_URL}/admin/users`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch users: ${response.status}`)
  }
  const body = (await response.json()) as { data: AdminUser[] }
  return body.data
}

// Dev tool (feedback #38) — renders and sends this week's real newsletter to
// the admin's own address, so a styling/copy change can be checked live
// without waiting for the Sunday cron send.
export async function sendTestNewsletterEmail(): Promise<void> {
  const response = await fetch(`${API_URL}/admin/newsletter/test-send`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to send test email: ${response.status}`)
  }
}

// Dev tool (feedback #120) — renders and sends the "day off camp" reminder
// email for the soonest upcoming school break that actually has camps
// listed, to the admin's own address, ignoring the real 28-days-before
// trigger so it can be checked live anytime.
export async function sendTestCampReminderEmail(): Promise<void> {
  const response = await fetch(`${API_URL}/admin/camp-reminders/test-send`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to send test email: ${response.status}`)
  }
}

// Dev tool: renders and sends a real "X added you as a friend" alert email
// (connections/template.ts) to the admin's own address, using their own
// name/photo as the "adder" — same "no second account needed" shape as the
// newsletter test-send above.
export async function sendTestConnectionAlertEmail(): Promise<void> {
  const response = await fetch(`${API_URL}/admin/connections/test-send`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to send test email: ${response.status}`)
  }
}

// Dev tool (feedback, 2026-08-16; reworked into a real request/accept model
// by feedback #127): creates a real throwaway member that actually sends
// the admin a friend request, repeatable on demand — unlike the email
// preview above, this exercises the whole real path (email, in-app
// notification, and the real Accept/Decline buttons), not just the template.
export async function createTestFriendRequest(): Promise<{ id: string; name: string }> {
  const response = await fetch(`${API_URL}/admin/connections/test-request`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to create test friend request: ${response.status}`)
  }
  const body = (await response.json()) as { data: { id: string; name: string } }
  return body.data
}

// Feedback #87: a short-lived (~1hr) sign-in link for any member, so an
// admin can see the app as they'd see it (testing, demos) without needing
// their device.
export interface ImpersonationLink {
  url: string
  expires_at: string
}

export async function impersonateUser(userId: string): Promise<ImpersonationLink> {
  const response = await fetch(`${API_URL}/admin/users/${userId}/impersonate`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to create sign-in link: ${response.status}`)
  }
  const body = (await response.json()) as { data: ImpersonationLink }
  return body.data
}

// Feedback #175: approve a pending signup. Rejecting is deleteMember below.
export async function approveMember(userId: string): Promise<void> {
  const response = await fetch(`${API_URL}/admin/users/${userId}/approve`, { method: 'POST', headers: authHeaders() })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to approve member: ${response.status}`)
  }
}

// Feedback #92: lets an admin remove a member, for testing (cleaning up
// throwaway accounts) and moderation. Soft-delete on the server — see
// api/src/admin/memberDeletion.ts.
export async function deleteMember(userId: string): Promise<void> {
  const response = await fetch(`${API_URL}/admin/users/${userId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to delete member: ${response.status}`)
  }
}

interface ResourceReport {
  sources_checked: number
  total_added: number
  total_skipped: number
  last_checked_at: string | null
  results: { source_id: string; name: string; added: number; skipped: number; error?: string }[]
}

// Dev tool (feedback #41) — re-runs the ingestion pipeline against every
// known active source on demand, instead of waiting for a manual sourcing
// pass or the weekly cron (feedback #131, see fetchEventSourcingStatus below).
export async function resourceEventSources(): Promise<LastEventSourcingRun> {
  const response = await fetch(`${API_URL}/admin/events/resource`, {
    method: 'POST',
    headers: authHeaders(),
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `Failed to re-run sourcing: ${response.status}`)
  }
  const body = (await response.json()) as { data: LastEventSourcingRun }
  return body.data
}

// Dev tool (feedback #115) — runs the same extraction/ingestion pass a real
// inbound email webhook triggers, against pasted-in text. Works today even
// before the real Resend receiving-domain/webhook setup is finished (see
// CLAUDE.md's Events data model & sourcing section).
export async function testEmailIngest(params: { fromAddress: string; subject: string; body: string }): Promise<{ added: number; skipped: number }> {
  const response = await fetch(`${API_URL}/admin/events/test-email-ingest`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ from_address: params.fromAddress, subject: params.subject, body: params.body }),
  })
  if (!response.ok) {
    const errBody = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(errBody?.error?.message ?? `Failed to test email ingest: ${response.status}`)
  }
  const body = (await response.json()) as { data: { added: number; skipped: number } }
  return body.data
}

// Feedback #131 ("keep some summary in admin of what has changed"): the
// weekly auto-sourcing cron and the manual "Re-run event sourcing" button
// both go through resourceActiveEventSources() and write the same one
// `event_sourcing_run` events_log summary — this reads that back so Dev
// Tools shows the most recent run (whichever kind) on page load, not just
// right after a manual click.
export interface LastEventSourcingRun extends ResourceReport {
  actor: string
  ran_at: string
}

export interface EventSourcingStatus {
  lastCheckedAt: string | null
  lastRun: LastEventSourcingRun | null
}

// Shown before the admin has clicked anything, so "0 added" after a run
// doesn't read as broken when it just hasn't been run recently.
export async function fetchEventSourcingStatus(): Promise<EventSourcingStatus> {
  const response = await fetch(`${API_URL}/admin/events/resource`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch event-sourcing status: ${response.status}`)
  }
  const body = (await response.json()) as { data: { last_checked_at: string | null; last_run: LastEventSourcingRun | null } }
  return { lastCheckedAt: body.data.last_checked_at, lastRun: body.data.last_run }
}

export interface BrokenImage {
  event_id: string
  title: string
  image_url: string
}

// Dev tool (2026-09-05, after a broken-image icon reached production
// undetected — see api/src/events/image-health.ts's own header for the
// full incident): checks whether every live event's stored image is
// actually servable right now, from the same vantage point real member
// traffic uses — cheap enough to run on every Dev Tools page load, not
// just an explicit click, the same "don't make someone remember to press a
// button" posture as the data-freshness badge.
export async function fetchImageHealth(): Promise<{ checkedAt: string; broken: BrokenImage[] }> {
  const response = await fetch(`${API_URL}/admin/events/image-health`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to check image health: ${response.status}`)
  }
  const body = (await response.json()) as { data: { checked_at: string; broken: BrokenImage[] } }
  return { checkedAt: body.data.checked_at, broken: body.data.broken }
}

// Feedback #69 — how stale events/camps data is, so the admin's own avatar
// and Dev Tools can flag it without a manual check.
export interface DataFreshness {
  events_last_checked_at: string | null
  camps_last_updated_at: string | null
  oldest_at: string | null
  is_stale: boolean
}

export async function fetchDataFreshness(): Promise<DataFreshness> {
  const response = await fetch(`${API_URL}/admin/data-freshness`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch data freshness: ${response.status}`)
  }
  const body = (await response.json()) as { data: DataFreshness }
  return body.data
}

// Feedback #96 — see api/src/analytics/service.ts for what's tracked/why.
export interface AnalyticsSummary {
  active_today: number
  active_this_week: number
  event_viewers_7d: number
  camp_viewers_7d: number
  sports_club_viewers_7d: number
  sharers_7d: number
  anonymous_visitors_7d: number
  dau: { date: string; count: number }[]
  last_active_by_member: { user_id: string; name: string; avatar_url: string | null; last_active_at: string }[]
  recent_log: { id: string; actor: string; actor_name: string; action: string; metadata: unknown; created_at: string }[]
}

// Feedback #101: narrows (or hides) the recent-activity log to one person.
export interface AnalyticsActorFilter {
  actorId: string
  mode: 'include' | 'exclude'
}

export async function fetchAnalyticsSummary(filter?: AnalyticsActorFilter): Promise<AnalyticsSummary> {
  const params = filter ? `?actor_id=${encodeURIComponent(filter.actorId)}&actor_mode=${filter.mode}` : ''
  const response = await fetch(`${API_URL}/admin/analytics/summary${params}`, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error(`Failed to fetch analytics: ${response.status}`)
  }
  const body = (await response.json()) as { data: AnalyticsSummary }
  return body.data
}

// Pipeline Review (feedback #138; extended to a full checklist + real gate
// 2026-09-06 v2): a candidate that fails a check is held back (`pending`,
// invisible to members) until fixed or explicitly Approved — a clean
// candidate still publishes immediately with zero human involvement. See
// api/src/events/pipeline-review-service.ts for the full mechanism.
interface PipelineCheck {
  pass: boolean
  reason: string
  attempts: number
}

// Stored as opaque JSONB and passed straight through — the inner keys are
// camelCase (as written by candidate-checks.ts), unlike every other field in
// this API's own snake_case convention.
export interface PipelineChecks {
  titleQuality: PipelineCheck
  descriptionQuality: PipelineCheck
  locationLabelQuality: PipelineCheck
  addressQuality: PipelineCheck
  dateQuality: PipelineCheck
  timeQuality: PipelineCheck
  imageQuality: PipelineCheck
  imageRelevance: PipelineCheck
  duplicateCheck: PipelineCheck
  // Missing on rows checked before the 1-mile rule existed (2026-10-16).
  distanceCheck?: PipelineCheck
}

// The named-check order the review page renders them in — every row always
// shows an icon plus its own reason inline, never behind a hover tooltip
// (Ben: "if something failed, you should have a clear reason why... so the
// person reading it can debug"). duplicateCheck sits first (feedback,
// 2026-09-14: "put the duplicate check at the top... easier to review
// because it's closer to the original title") — the one check most worth
// seeing immediately, right under the post's own title, rather than last.
export const PIPELINE_CHECK_LABELS: { key: keyof PipelineChecks; label: string }[] = [
  { key: 'duplicateCheck', label: 'Not a duplicate' },
  { key: 'titleQuality', label: 'Title' },
  { key: 'descriptionQuality', label: 'Description' },
  { key: 'locationLabelQuality', label: 'Location name' },
  { key: 'addressQuality', label: 'Address' },
  { key: 'distanceCheck', label: 'Within 1 mile' },
  { key: 'dateQuality', label: 'Date' },
  { key: 'timeQuality', label: 'Time' },
  { key: 'imageQuality', label: 'Image quality' },
  { key: 'imageRelevance', label: 'Image relevance' },
]

export interface PipelineKeptCandidate {
  id: string
  title: string
  source_id: string | null
  source_name: string | null
  // Feedback #163: a member's own manual/Describe-It post now shows up
  // here too — null source_id/source_name, a real submitted_by_name
  // instead (mirroring the real event detail page's "Posted by {name}").
  submitted_by_name: string | null
  created_at: string
  status: 'approved' | 'pending'
  image_url: string
  thumbnail_url: string
  start_date: string
  start_time: string | null
  end_time: string | null
  all_day: boolean
  address: string | null
  location_name: string | null
  description: string | null
  // feedback #171: lets the review page render the same "View source"
  // button the real detail page shows, via the shared EventPostView.
  source_url: string | null
  relevance_reason: string | null
  checks: PipelineChecks | null
  pipeline_checks_passed: boolean | null
  reviewed_at: string | null
  reviewed_by_name: string | null
  review_note: string | null
}

interface PipelineRejectedCandidateData {
  description: string | null
  address: string | null
  location_name: string | null
  start_date: string
  start_time: string | null
  all_day: boolean
  source_url: string | null
}

export interface PipelineRejectedCandidate {
  id: string
  title: string
  source_id: string
  source_name: string | null
  candidate_data: PipelineRejectedCandidateData
  rejection_type: 'relevance' | 'duplicate'
  rejection_reason: string
  duplicate_of_event_id: string | null
  duplicate_of_event_title: string | null
  // Every rejected candidate gets the same full 9-check suite a kept event
  // does (Ben, 2026-09-06: "every event should have a full suite of
  // checks... so I can see why they were rejected") — computed once at
  // rejection time (see api/src/events/ingest.ts); null for a row that
  // predates this. Image checks are always attempts:0 (not attempted) since
  // a rejected candidate never gets a real image search.
  checks: PipelineChecks | null
  created_at: string
  reviewed_at: string | null
  reviewed_by_name: string | null
  review_action: 'rejected' | 'approved' | null
  review_note: string | null
  added_as_event_id: string | null
}

export interface PipelineEditableFields {
  title?: string
  description?: string
  address?: string
  location_name?: string
  start_date?: string
  start_time?: string | null
  all_day?: boolean
}

async function throwOnError(response: Response, fallback: string): Promise<void> {
  if (response.ok) return
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
  throw new Error(body?.error?.message ?? `${fallback}: ${response.status}`)
}

// A source whose check failed in the reviewed window (Ben, 2026-09-27: "be
// sure the pipeline review notes any sources which had run failures").
// `resolved` = a later successful check of that source has happened since.
export interface PipelineSourceFailure {
  source_id: string
  name: string
  error: string
  at: string
  via: 'run' | 'recheck'
  resolved: boolean
}

// A source found from a member's photo post, waiting for Approve / Dismiss
// (feedback #196). Listed whatever window the page shows.
export interface PipelineProposedSource {
  id: string
  name: string
  url: string
  proposed_at: string
  found_from: { event_id: string; title: string; posted_by_name: string | null }[]
  // Upcoming events that came from crawling it, removed on Dismiss.
  upcoming_sourced_count: number
}

// A researched Sports & Clubs listing waiting for Approve / Dismiss (hidden
// from members until approved; Approve finds its photo).
export interface PipelineProposedSportsClub {
  id: string
  title: string
  description: string | null
  cadence_note: string | null
  location_name: string | null
  address: string | null
  distance_miles: string | null
  price_note: string | null
  signup_instructions: string | null
  source_url: string | null
  first_occurrences: string[]
}

// scope defaults to 'latest_run' — exactly what the digest email itself
// describes (Ben: "each pipeline review should be fixed on just that
// pipeline"), via the same startedAt scoping the email uses. 'all' is the
// escape hatch back to every unreviewed candidate across all time, for
// looking at a missed week's leftovers.
export async function fetchPipelineReview(
  includeReviewed: boolean,
  scope: 'latest_run' | 'all' = 'latest_run',
  // One single-source recheck's output (the recheck notification's link).
  recheck: { sourceId: string; since: string } | null = null,
): Promise<{
  runStartedAt: string | null
  sourceFailures: PipelineSourceFailure[]
  proposedSources: PipelineProposedSource[]
  proposedSportsClubs: PipelineProposedSportsClub[]
  kept: PipelineKeptCandidate[]
  rejected: PipelineRejectedCandidate[]
}> {
  const params = new URLSearchParams({ include_reviewed: String(includeReviewed) })
  if (recheck) {
    params.set('source_id', recheck.sourceId)
    params.set('since', recheck.since)
  } else if (scope === 'all') params.set('scope', 'all')
  const response = await fetch(`${API_URL}/admin/events/pipeline-review?${params}`, {
    headers: authHeaders(),
  })
  await throwOnError(response, 'Failed to load pipeline review')
  const body = (await response.json()) as {
    data: {
      run_started_at: string | null
      source_failures: PipelineSourceFailure[]
      proposed_sources: PipelineProposedSource[]
      proposed_sports_clubs?: PipelineProposedSportsClub[]
      kept: PipelineKeptCandidate[]
      rejected: PipelineRejectedCandidate[]
    }
  }
  return {
    runStartedAt: body.data.run_started_at,
    sourceFailures: body.data.source_failures,
    proposedSources: body.data.proposed_sources ?? [],
    proposedSportsClubs: body.data.proposed_sports_clubs ?? [],
    kept: body.data.kept, rejected: body.data.rejected }
}

async function postPipelineAction(path: string, body?: object): Promise<void> {
  const response = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  await throwOnError(response, 'Failed to update')
}

export const approveProposedSource = (sourceId: string) => postPipelineAction(`/admin/event-sources/${sourceId}/approve`)
export const approveProposedSportsClub = (id: string) => postPipelineAction(`/admin/sports-clubs/${id}/approve`)
export const dismissProposedSportsClub = (id: string) => postPipelineAction(`/admin/sports-clubs/${id}/dismiss`)
export const dismissProposedSource = (sourceId: string) => postPipelineAction(`/admin/event-sources/${sourceId}/dismiss`)

// Three fundamental actions (Ben's own framing) — Approve/Reject change
// publish state; Edit only ever corrects data and re-scores checks.
export const approvePipelineEvent = (eventId: string, note?: string) =>
  postPipelineAction(`/admin/events/${eventId}/pipeline-review/approve`, { note: note || undefined })

export const rejectPipelineEvent = (eventId: string, note?: string) =>
  postPipelineAction(`/admin/events/${eventId}/pipeline-review/reject`, { note: note || undefined })

export const editPipelineEvent = (eventId: string, fields: PipelineEditableFields) =>
  postPipelineAction(`/admin/events/${eventId}/pipeline-review/edit`, fields)

// Reached from within the Edit panel, not a fourth top-level button.
export async function retryPipelineEventImage(eventId: string): Promise<{ found: boolean }> {
  const response = await fetch(`${API_URL}/admin/events/${eventId}/pipeline-review/retry-image`, {
    method: 'POST',
    headers: authHeaders(),
  })
  await throwOnError(response, 'Failed to retry image search')
  const body = (await response.json()) as { data: { found: boolean } }
  return body.data
}

// A general "just try again" action, visible directly next to
// Approve/Reject/Edit rather than only reachable from inside Edit (Ben,
// 2026-09-13: "several events... should have just caused them to be rerun
// and tried again") — reruns the same self-healing pipeline a fresh
// ingestion already gets on whichever checks are currently failing.
// `imageRetried`/`imageChanged`/`imageReason` (feedback #169 follow-up,
// 2026-09-17, "it should at least provide some sort of response... why it
// wasn't able to") — undefined for the rejected-candidate retry, which never
// touches an image at all (see retryRejectedCandidateChecks's own comment).
// What happened to the Retry note (2026-09-28): split into separate events,
// fields edited, a photo search, or — explicitly — why it couldn't be done.
interface PipelineNoteOutcome {
  action: 'split' | 'edit' | 'image' | 'cannot'
  handled: boolean
  message: string
}

export interface PipelineRetryResult {
  allPassing: boolean
  imageRetried?: boolean
  imageChanged?: boolean
  imageReason?: string
  noteOutcome?: PipelineNoteOutcome
  // The work outlasted the request; the result arrives as a notification.
  stillRunning?: boolean
}

async function postPipelineRetry(path: string, note?: string): Promise<PipelineRetryResult> {
  const response = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(note ? { note } : {}),
  })
  await throwOnError(response, 'Failed to retry')
  const body = (await response.json()) as {
    data: { all_passing: boolean; image_retried?: boolean; image_changed?: boolean; image_reason?: string; note_outcome?: PipelineNoteOutcome; still_running?: boolean }
  }
  if (body.data.still_running) return { allPassing: false, stillRunning: true }
  return {
    allPassing: body.data.all_passing,
    imageRetried: body.data.image_retried,
    imageChanged: body.data.image_changed,
    imageReason: body.data.image_reason,
    noteOutcome: body.data.note_outcome,
  }
}

// `note` (feedback #165, 2026-09-14): an admin's own free-text retry
// instructions — recorded into the shared strategies library future retries
// (on any event) get to see too, see api/src/events/retry-strategies.ts.
export const retryPipelineEventChecks = (eventId: string, note?: string) =>
  postPipelineRetry(`/admin/events/${eventId}/pipeline-review/retry`, note)

export const retryPipelineRejectedCandidateChecks = (id: string) => postPipelineRetry(`/admin/rejected-event-candidates/${id}/retry`)

export const rejectPipelineRejectedCandidate = (id: string, note?: string) =>
  postPipelineAction(`/admin/rejected-event-candidates/${id}/reject`, { note: note || undefined })

export const editPipelineRejectedCandidate = (id: string, fields: PipelineEditableFields) =>
  postPipelineAction(`/admin/rejected-event-candidates/${id}/edit`, fields)

export async function approvePipelineRejectedCandidate(id: string, note?: string): Promise<{ added: boolean; deduped: boolean }> {
  const response = await fetch(`${API_URL}/admin/rejected-event-candidates/${id}/approve`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ note: note || undefined }),
  })
  await throwOnError(response, 'Failed to approve')
  const body = (await response.json()) as { data: { added: boolean; deduped: boolean } }
  return body.data
}

// Dev tool (feedback #138) — sends the pipeline-review digest to the admin's
// own address on demand, same "preview without waiting" shape as
// sendTestCampReminderEmail above.
export async function sendTestPipelineReviewEmail(): Promise<void> {
  const response = await fetch(`${API_URL}/admin/events/pipeline-review/test-send`, {
    method: 'POST',
    headers: authHeaders(),
  })
  await throwOnError(response, 'Failed to send test email')
}

// Feedback, 2026-09-06 ("run a sub-portion... one source, or just do the
// first five"): a fast, representative sample run for testing, rather than
// waiting on every active source.
export interface SampleRunOptions {
  maxSources?: number
  maxCandidates?: number
}

export async function resourceEventSourcesSample(options: SampleRunOptions): Promise<LastEventSourcingRun> {
  const response = await fetch(`${API_URL}/admin/events/resource`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_sources: options.maxSources, max_candidates: options.maxCandidates }),
  })
  await throwOnError(response, 'Failed to re-run sourcing')
  const body = (await response.json()) as { data: LastEventSourcingRun }
  return body.data
}
