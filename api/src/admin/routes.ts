import type { FastifyInstance } from 'fastify'

import { getAnalyticsSummary } from '../analytics/service.js'
import { requireRole } from '../auth/plugin.js'
import { listUsersForAdmin } from '../auth/service.js'
import { sendTestCampReminderEmail } from '../camp-reminders/service.js'
import { getCampsLastUpdatedAt } from '../camps/staleness.js'
import { createTestFriendRequest, sendTestConnectionAlertEmail } from '../connections/service.js'
import { checkImageHealth } from '../events/image-health.js'
import { processInboundEmail } from '../events/email-ingest.js'
import { sendTestPipelineReviewEmail } from '../events/pipeline-review-email.js'
import { sendRetryResult } from '../events/retry-response.js'
import {
  approveEvent,
  approveRejectedCandidate,
  editKeptCandidate,
  editRejectedCandidate,
  getPipelineReviewCandidates,
  getPipelineReviewCandidatesForRecheck,
  getPipelineReviewCandidatesSince,
  rejectEvent,
  rejectRejectedCandidate,
  retryEventImageForKeptItem,
  retryPipelineChecks,
  retryRejectedCandidateChecks,
  type EditableFields,
} from '../events/pipeline-review-service.js'
import {
  getLatestEventSourcingRun,
  getPipelineReviewWindowStart,
  getSourceFailuresSince,
  getSourcesLastCheckedAt,
  resourceActiveEventSources,
  type ResourceReport,
} from '../events/resourcing.js'
import { approveProposedSource, dismissProposedSource, listProposedSources } from '../events/proposed-sources.js'
import { sendTestNewsletterEmail } from '../newsletter/service.js'
import { approveProposedSportsClub, dismissProposedSportsClub, listProposedSportsClubs } from '../sports-clubs/proposed.js'
import { impersonateUser } from './impersonation.js'
import { approveMember } from '../auth/signup-approval.js'
import { deleteMember } from './memberDeletion.js'
import { computeDataFreshness } from './staleness.js'

// How stale events/camps data can get before Developer Tools and the admin's
// own avatar flag it red (feedback #69) — a week is long enough that a
// missed weekly refresh pass is a real signal, not noise from day-to-day
// timing.
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

// Shared by the manual re-run button and the "last run" summary (feedback
// #131) so both render the same shape whether the run was just triggered or
// read back from a past one (manual or the weekly cron).
function serializeResourceReport(report: ResourceReport) {
  return {
    sources_checked: report.sourcesChecked,
    total_added: report.totalAdded,
    total_skipped: report.totalSkipped,
    last_checked_at: report.lastCheckedAt,
    results: report.results.map((r) => ({
      source_id: r.sourceId,
      name: r.name,
      added: r.added,
      skipped: r.skipped,
      error: r.error,
    })),
  }
}

// First admin view in the app (see CLAUDE.md's Introspectability section) —
// everyone else so far has been ad-hoc per-feature admin gating, not a
// dedicated section. Grows here rather than each feature inventing its own.
export async function adminRoutes(app: FastifyInstance) {
  app.get('/admin/users', { preHandler: requireRole('admin') }, async (_request, reply) => {
    const rows = await listUsersForAdmin()
    return reply.send({
      data: rows.map((row) => ({
        id: row.id,
        name: row.name,
        avatar_url: row.avatarUrl,
        created_at: row.createdAt,
        invited_by_name: row.invitedByName,
        newsletter_subscribed: row.newsletterSubscribed,
        role: row.role,
        role_other: row.roleOther,
        email: row.email,
        approved_at: row.approvedAt,
      })),
      has_more: false,
      next_cursor: null,
    })
  })

  // Dev tool (feedback #38): lets an admin see a live newsletter render
  // without waiting for the Sunday cron or affecting any other recipient.
  app.post('/admin/newsletter/test-send', { preHandler: requireRole('admin') }, async (request, reply) => {
    const user = request.currentUser!
    if (!user.email) {
      return reply.code(400).send({ error: { message: 'Your account has no email on file' } })
    }
    await sendTestNewsletterEmail({ id: user.id, name: user.name, email: user.email })
    return reply.send({ sent: true })
  })

  // Dev tool (feedback #120): preview the "day off camp" reminder email
  // without waiting for the real 28-days-before trigger. Sends whatever the
  // soonest upcoming break with real camps listed would actually look like
  // — see camp-reminders/service.ts for why this ignores the real due-date
  // gate rather than only working on the exact day a break would fire.
  app.post('/admin/camp-reminders/test-send', { preHandler: requireRole('admin') }, async (request, reply) => {
    const user = request.currentUser!
    if (!user.email) {
      return reply.code(400).send({ error: { message: 'Your account has no email on file' } })
    }
    const result = await sendTestCampReminderEmail({ id: user.id, name: user.name, email: user.email })
    if (result === 'no_upcoming_camps') {
      return reply.code(400).send({ error: { message: 'No upcoming school break currently has any camps listed' } })
    }
    return reply.send({ sent: true })
  })

  // Dev tool: preview the "X sent you a friend request" alert email
  // (connections/template.ts) without needing a second real account.
  app.post('/admin/connections/test-send', { preHandler: requireRole('admin') }, async (request, reply) => {
    const user = request.currentUser!
    if (!user.email) {
      return reply.code(400).send({ error: { message: 'Your account has no email on file' } })
    }
    await sendTestConnectionAlertEmail({ name: user.name, email: user.email, avatarUrl: user.avatarUrl })
    return reply.send({ sent: true })
  })

  // Dev tool (feedback, 2026-08-16; reworked into a real request/accept
  // model by feedback #127): unlike the email preview above, this creates a
  // real throwaway member that actually sends the admin a friend request —
  // the full real path (alert email, in-app notification), repeatable on
  // demand rather than a one-off script, and testable end-to-end against
  // the real Accept/Decline buttons on the admin's own Friends page. Delete
  // the resulting account from All members when done.
  app.post('/admin/connections/test-request', { preHandler: requireRole('admin') }, async (request, reply) => {
    const testUser = await createTestFriendRequest(request.currentUser!.id)
    return reply.send({ data: testUser })
  })

  // Lets Developer Tools show "Sources last checked: ..." before the admin
  // has clicked anything (feedback #41 follow-up), not just after a run —
  // and, since feedback #131 added a weekly automated run alongside the
  // manual button, the full summary of whichever run (auto or manual)
  // happened most recently, so a weekly cron run that happened overnight
  // is visible the next time an admin opens this page, not just right
  // after clicking the button themselves.
  app.get('/admin/events/resource', { preHandler: requireRole('admin') }, async (_request, reply) => {
    const [lastCheckedAt, lastRun] = await Promise.all([getSourcesLastCheckedAt(), getLatestEventSourcingRun()])
    return reply.send({
      data: {
        last_checked_at: lastCheckedAt,
        last_run: lastRun ? { actor: lastRun.actor, ran_at: lastRun.ranAt, ...serializeResourceReport(lastRun.report) } : null,
      },
    })
  })

  // Feedback #69: lets Developer Tools show "how stale is our data" for both
  // events and camps, and the admin's own avatar (InstitutionBanner) flag it
  // red without loading Dev Tools first. "Oldest" is whichever of the two is
  // farther in the past — the whole point is to catch the one that's been
  // neglected longest, not to average them out.
  app.get('/admin/data-freshness', { preHandler: requireRole('admin') }, async (_request, reply) => {
    const [eventsLastCheckedAt, campsLastUpdatedAt] = await Promise.all([getSourcesLastCheckedAt(), getCampsLastUpdatedAt()])
    const freshness = computeDataFreshness(eventsLastCheckedAt, campsLastUpdatedAt, STALE_AFTER_MS)
    return reply.send({
      data: {
        events_last_checked_at: freshness.eventsLastCheckedAt,
        camps_last_updated_at: freshness.campsLastUpdatedAt,
        oldest_at: freshness.oldestAt,
        is_stale: freshness.isStale,
      },
    })
  })

  // Feedback #87: a short-lived (~1hr) real session for any member,
  // delivered as a ?signInToken= link (see impersonation.ts) — lets an
  // admin see the app as that member without their device, for testing or
  // demos.
  app.post('/admin/users/:id/impersonate', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await impersonateUser(id, request.currentUser!.id)
    if (!result) {
      return reply.code(404).send({ error: { message: 'User not found' } })
    }
    return reply.send({ data: { url: result.url, expires_at: result.expiresAt } })
  })

  // Feedback #175: open signup with admin approval. Reject is the existing
  // soft-delete (DELETE /admin/users/:id) — a rejected applicant can sign up
  // again later.
  app.post('/admin/users/:id/approve', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await approveMember(id, request.currentUser!.id)
    if ('error' in result) {
      return reply.code(404).send({ error: { message: 'User not found' } })
    }
    return reply.send({ data: { approved: true } })
  })

  // Feedback #92: lets an admin remove a member, for testing (cleaning up
  // throwaway accounts made while trying the app) and moderation.
  app.delete('/admin/users/:id', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await deleteMember(id, request.currentUser!.id)
    if (result.error === 'not_found') {
      return reply.code(404).send({ error: { message: 'User not found' } })
    }
    if (result.error === 'not_self') {
      return reply.code(400).send({ error: { message: "You can't delete your own account" } })
    }
    return reply.send({ data: { deleted: true } })
  })

  // Feedback #96: the basics at a glance — today's/this-week's active
  // members, who's viewing/sharing this week, a 30-day daily-active chart,
  // last-active-per-member, and a curated recent-activity log. See
  // analytics/service.ts for what's tracked and why.
  app.get('/admin/analytics/summary', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { actor_id, actor_mode } = request.query as { actor_id?: string; actor_mode?: string }
    const mode = actor_mode === 'exclude' ? 'exclude' : 'include'
    const summary = await getAnalyticsSummary(actor_id ? { actorId: actor_id, mode } : undefined)
    return reply.send({
      data: {
        active_today: summary.activeToday,
        active_this_week: summary.activeThisWeek,
        event_viewers_7d: summary.eventViewers7d,
        camp_viewers_7d: summary.campViewers7d,
        sports_club_viewers_7d: summary.sportsClubViewers7d,
        sharers_7d: summary.sharers7d,
        anonymous_visitors_7d: summary.anonymousVisitors7d,
        dau: summary.dau,
        last_active_by_member: summary.lastActiveByMember.map((m) => ({
          user_id: m.userId,
          name: m.name,
          avatar_url: m.avatarUrl,
          last_active_at: m.lastActiveAt,
        })),
        recent_log: summary.recentLog.map((entry) => ({
          id: entry.id,
          actor: entry.actor,
          actor_name: entry.actorName,
          action: entry.action,
          metadata: entry.metadata,
          created_at: entry.createdAt,
        })),
      },
    })
  })

  // Dev tool (feedback #41): re-runs the ingestion pipeline against every
  // known active source on demand, instead of waiting for a manual sourcing
  // pass. Scoped to known sources only, not new-source discovery — see
  // resourcing.ts. max_sources/max_candidates (feedback, 2026-09-06: "run a
  // sub-portion... one source, or just do the first five") let this be a
  // fast, representative sample run instead of processing all ~23 sources —
  // useful for testing generally, not just this one demo.
  app.post('/admin/events/resource', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { max_sources, max_candidates } = (request.body ?? {}) as { max_sources?: number; max_candidates?: number }
    const actor = `admin:${request.currentUser!.id}`
    const report = await resourceActiveEventSources(actor, { maxSources: max_sources, maxCandidates: max_candidates })
    return reply.send({ data: { actor, ran_at: new Date(), ...serializeResourceReport(report) } })
  })

  // Real, repeatable admin check (2026-09-05, after a broken-image icon
  // reached production undetected — see image-health.ts's own header for
  // the full incident) — checks whether every live event's stored image is
  // actually servable right now, from the same vantage point real traffic
  // uses. GET (not POST) since it's read-only and cheap enough to run on
  // every page load of its own admin view, not just an explicit click.
  app.get('/admin/events/image-health', { preHandler: requireRole('admin') }, async (_request, reply) => {
    const broken = await checkImageHealth()
    return reply.send({ data: { checked_at: new Date(), broken: broken.map((b) => ({ event_id: b.eventId, title: b.title, image_url: b.imageUrl })) } })
  })

  // Dev tool (feedback #115): run the exact same extraction/ingestion pass
  // a real inbound email webhook triggers, but against pasted-in text —
  // works today even before the real Resend receiving-domain/webhook setup
  // is finished (see CLAUDE.md's Events data model & sourcing section), and
  // doubles as a repeatable way to test the pipeline afterward too.
  app.post('/admin/events/test-email-ingest', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { from_address, subject, body } = (request.body ?? {}) as { from_address?: string; subject?: string; body?: string }
    if (!from_address || !body) {
      return reply.code(400).send({ error: { message: 'from_address and body are required' } })
    }
    const result = await processInboundEmail({ fromAddress: from_address, fromName: null, subject: subject ?? '(no subject)', text: body, html: null })
    return reply.send({ data: { added: result.added, skipped: result.skipped } })
  })

  // Pipeline Review (feedback #138; scoped to one run 2026-09-06 v2 after
  // Ben's second live look — "each pipeline review should be fixed on just
  // that pipeline" reversed the original "unreviewed across all time"
  // default): defaults to exactly the most recent sourcing run's own output
  // (same getPipelineReviewCandidatesSince()/getLatestEventSourcingRun()
  // scoping the digest email itself now uses — see pipeline-review-email.ts
  // — so what an admin sees on this page always matches what the email they
  // just got says). scope=all is the escape hatch back to the original
  // unreviewed-across-all-time view (still respecting include_reviewed),
  // for looking at a missed week's leftovers.
  app.get('/admin/events/pipeline-review', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { include_reviewed, scope, source_id, since } = request.query as {
      include_reviewed?: string
      scope?: string
      source_id?: string
      since?: string
    }
    const includeReviewed = include_reviewed === 'true'
    const recheckSince = since ? new Date(since) : null

    let kept, rejected
    let runStartedAt: Date | null = null
    if (source_id && recheckSince && !Number.isNaN(recheckSince.getTime())) {
      // One single-source recheck's output — the recheck notification's link.
      runStartedAt = recheckSince
      ;({ kept, rejected } = await getPipelineReviewCandidatesForRecheck(source_id, recheckSince))
    } else if (scope === 'all') {
      ;({ kept, rejected } = await getPipelineReviewCandidates({ includeReviewed }))
    } else {
      const windowStart = await getPipelineReviewWindowStart()
      if (windowStart) {
        runStartedAt = windowStart
        ;({ kept, rejected } = await getPipelineReviewCandidatesSince(runStartedAt))
      } else {
        // No run has ever been logged — nothing to scope to yet, so fall
        // back to the all-time view rather than showing an empty page.
        ;({ kept, rejected } = await getPipelineReviewCandidates({ includeReviewed }))
      }
    }

    // Sources whose check failed in the same window (or in this one recheck).
    const failures = runStartedAt
      ? await getSourceFailuresSince(runStartedAt, source_id && recheckSince ? source_id : undefined)
      : []
    // Every source still waiting on a decision, whatever the window (#196).
    const [proposed, proposedListings] = await Promise.all([listProposedSources(), listProposedSportsClubs()])

    return reply.send({
      data: {
        run_started_at: runStartedAt,
        proposed_sources: proposed.map((p) => ({
          id: p.id,
          name: p.name,
          url: p.url,
          proposed_at: p.proposedAt,
          found_from: p.foundFrom.map((f) => ({ event_id: f.eventId, title: f.title, posted_by_name: f.postedByName })),
          upcoming_sourced_count: p.upcomingSourcedCount,
        })),
        // Researched Sports & Clubs listings waiting on a decision (sports-clubs/proposed.ts).
        proposed_sports_clubs: proposedListings.map((l) => ({
          id: l.id,
          title: l.title,
          description: l.description,
          cadence_note: l.cadenceNote,
          location_name: l.locationName,
          address: l.address,
          distance_miles: l.distanceMiles,
          price_note: l.priceNote,
          signup_instructions: l.signupInstructions,
          source_url: l.sourceUrl,
          first_occurrences: l.firstOccurrences,
        })),
        source_failures: failures.map((f) => ({
          source_id: f.sourceId,
          name: f.name,
          // Raw DB errors run to thousands of characters (the full SQL).
          error: f.error.length > 240 ? `${f.error.slice(0, 240)}…` : f.error,
          at: f.at,
          via: f.via,
          resolved: f.resolved,
        })),
        kept: kept.map((k) => ({
          id: k.id,
          title: k.title,
          source_id: k.sourceId,
          source_name: k.sourceName,
          submitted_by_name: k.submittedByName,
          created_at: k.createdAt,
          status: k.status,
          image_url: k.imageUrl,
          thumbnail_url: k.thumbnailUrl,
          start_date: k.startDate,
          start_time: k.startTime,
          end_time: k.endTime,
          all_day: k.allDay,
          address: k.address,
          location_name: k.locationName,
          description: k.description,
          source_url: k.sourceUrl,
          relevance_reason: k.relevanceReason,
          checks: k.checks,
          pipeline_checks_passed: k.pipelineChecksPassed,
          reviewed_at: k.reviewedAt,
          reviewed_by_name: k.reviewedByName,
          review_note: k.reviewNote,
        })),
        rejected: rejected.map((r) => ({
          id: r.id,
          title: r.title,
          source_id: r.sourceId,
          source_name: r.sourceName,
          candidate_data: {
            description: r.candidateData.description ?? null,
            address: r.candidateData.address ?? null,
            location_name: r.candidateData.locationName ?? null,
            start_date: r.candidateData.startDate,
            start_time: r.candidateData.startTime ?? null,
            all_day: r.candidateData.allDay,
            source_url: r.candidateData.sourceUrl ?? null,
          },
          rejection_type: r.rejectionType,
          rejection_reason: r.rejectionReason,
          duplicate_of_event_id: r.duplicateOfEventId,
          duplicate_of_event_title: r.duplicateOfEventTitle,
          checks: r.checks,
          created_at: r.createdAt,
          reviewed_at: r.reviewedAt,
          reviewed_by_name: r.reviewedByName,
          review_action: r.reviewAction,
          review_note: r.reviewNote,
          added_as_event_id: r.addedAsEventId,
        })),
      },
    })
  })

  function parseEditableFields(body: unknown): EditableFields {
    const b = (body ?? {}) as Record<string, unknown>
    const fields: EditableFields = {}
    if (typeof b.title === 'string') fields.title = b.title
    if (typeof b.description === 'string') fields.description = b.description
    if (typeof b.address === 'string') fields.address = b.address
    if (typeof b.location_name === 'string') fields.locationName = b.location_name
    if (typeof b.start_date === 'string') fields.startDate = b.start_date
    if (typeof b.start_time === 'string' || b.start_time === null) fields.startTime = b.start_time as string | null
    if (typeof b.all_day === 'boolean') fields.allDay = b.all_day
    return fields
  }

  // Three fundamental actions (Ben's own framing): Approve, Reject, Edit —
  // Edit never changes publish state by itself, only Approve/Reject do (see
  // pipeline-review-service.ts's own header on each for why).
  app.post('/admin/events/:id/pipeline-review/approve', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { note } = (request.body ?? {}) as { note?: string }
    const error = await approveEvent(id, request.currentUser!.id, note)
    if (error) return reply.code(404).send({ error: { message: 'Event not found' } })
    return reply.send({ data: { approved: true } })
  })

  app.post('/admin/events/:id/pipeline-review/reject', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { note } = (request.body ?? {}) as { note?: string }
    const error = await rejectEvent(id, request.currentUser!.id, note)
    if (error) return reply.code(404).send({ error: { message: 'Event not found' } })
    return reply.send({ data: { rejected: true } })
  })

  app.post('/admin/events/:id/pipeline-review/edit', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const error = await editKeptCandidate(id, parseEditableFields(request.body), request.currentUser!.id)
    if (error) return reply.code(404).send({ error: { message: 'Event not found' } })
    return reply.send({ data: { edited: true } })
  })

  // Re-runs the same real image search a member's Describe-It flow uses
  // (findCandidateEventImage), scoring the logo tier too — a sub-action
  // reached from within the Edit panel on the review page, not a fourth
  // top-level button.
  app.post('/admin/events/:id/pipeline-review/retry-image', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const error = await retryEventImageForKeptItem(id, request.currentUser!.id)
    if (error === 'not_found') return reply.code(404).send({ error: { message: 'Event not found' } })
    return reply.send({ data: { found: error !== 'no_image_found' } })
  })

  // A general "just try again" action, visible directly on the review page
  // rather than only reachable via Edit (Ben, 2026-09-13: "several events...
  // should have just caused them to be rerun and tried again") — reruns the
  // same self-healing pipeline a fresh ingestion already gets (a bounded
  // text-check retry, and a fresh image search only if the image checks are
  // the ones currently failing) rather than requiring the admin to manually
  // retype a field first.
  app.post('/admin/events/:id/pipeline-review/retry', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { note } = (request.body ?? {}) as { note?: string }
    const adminId = request.currentUser!.id
    return sendRetryResult(reply, retryPipelineChecks(id, adminId, note), { userId: adminId, type: 'pipeline_review_ready', targetPath: '/admin/pipeline-review' })
  })

  app.post('/admin/rejected-event-candidates/:id/reject', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { note } = (request.body ?? {}) as { note?: string }
    const error = await rejectRejectedCandidate(id, request.currentUser!.id, note)
    if (error) return reply.code(404).send({ error: { message: 'Rejected candidate not found' } })
    return reply.send({ data: { rejected: true } })
  })

  app.post('/admin/rejected-event-candidates/:id/edit', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const error = await editRejectedCandidate(id, parseEditableFields(request.body))
    if (error) return reply.code(404).send({ error: { message: 'Rejected candidate not found' } })
    return reply.send({ data: { edited: true } })
  })

  // Same "just try again" ask as the kept-item route above, applied to a
  // rejected candidate's own checklist — never touches the rejection
  // verdict itself (relevance/duplicate), only the text-quality checks.
  app.post('/admin/rejected-event-candidates/:id/retry', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await retryRejectedCandidateChecks(id)
    if (result === 'not_found') return reply.code(404).send({ error: { message: 'Rejected candidate not found' } })
    return reply.send({ data: { all_passing: result.allPassing } })
  })

  // Rebuilds and re-inserts the original (possibly admin-edited) candidate
  // via the same ingestEvents() path everything else uses — see
  // pipeline-review-service.ts's approveRejectedCandidate for why a
  // 'deduped' outcome is a real, honest result rather than a silent no-op.
  app.post('/admin/rejected-event-candidates/:id/approve', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const { note } = (request.body ?? {}) as { note?: string }
    const error = await approveRejectedCandidate(id, request.currentUser!.id, note)
    if (error === 'not_found') return reply.code(404).send({ error: { message: 'Rejected candidate not found' } })
    return reply.send({ data: { added: error !== 'deduped', deduped: error === 'deduped' } })
  })

  // Dev tool (feedback #138): preview the weekly pipeline-review email
  // without waiting for Wednesday — mirrors sendTestCampReminderEmail's
  // shape exactly.
  // Proposed sources (feedback #196): approve = start crawling it weekly;
  // dismiss = leave it off and remove its crawled upcoming events.
  app.post('/admin/event-sources/:id/approve', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await approveProposedSource(id, request.currentUser!.id)
    if (!result.ok) return reply.code(result.status).send({ error: { message: result.message } })
    return reply.send({ data: { id } })
  })
  app.post('/admin/event-sources/:id/dismiss', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await dismissProposedSource(id, request.currentUser!.id)
    if (!result.ok) return reply.code(result.status).send({ error: { message: result.message } })
    return reply.send({ data: { id, removed_count: result.removedCount } })
  })

  app.post('/admin/sports-clubs/:id/approve', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await approveProposedSportsClub(id, request.currentUser!.id)
    if (!result.ok) return reply.code(result.status).send({ error: { message: result.message } })
    return reply.send({ data: { id } })
  })
  app.post('/admin/sports-clubs/:id/dismiss', { preHandler: requireRole('admin') }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const result = await dismissProposedSportsClub(id, request.currentUser!.id)
    if (!result.ok) return reply.code(result.status).send({ error: { message: result.message } })
    return reply.send({ data: { id } })
  })

  app.post('/admin/events/pipeline-review/test-send', { preHandler: requireRole('admin') }, async (request, reply) => {
    const user = request.currentUser!
    if (!user.email) {
      return reply.code(400).send({ error: { message: 'Your account has no email on file' } })
    }
    await sendTestPipelineReviewEmail({ name: user.name, email: user.email })
    return reply.send({ sent: true })
  })
}
