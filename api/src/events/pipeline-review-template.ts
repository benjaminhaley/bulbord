// Pure render logic for the pipeline-review email — split out of
// pipeline-review-email.ts the same way camp-reminders/template.ts is split
// from camp-reminders/service.ts, so these functions can be unit-tested
// without pulling in db/client.ts (which reads DATABASE_URL at import time).
import type { KeptReviewItem, RejectedReviewItem } from './pipeline-review-service.js'

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

const MAX_EXAMPLES = 5

// Pipeline Review v2 (2026-09-06): Ben's first real look at this email was
// the test-send tool's original "backlog" preview (every unreviewed event
// ever sourced, not just one run's worth), but the subject/body claimed
// "the pipeline ran Saturday... 158 events added" — which made pre-existing
// events look freshly duplicated. Fixed at the root, not by making the copy
// merely honest about showing a backlog: the test-send tool itself was
// changed to scope to the most recent real run (see
// pipeline-review-email.ts's sendTestPipelineReviewEmail), so this template
// only ever has one framing to render — "the pipeline ran on {date}" — for
// both the real weekly send and its test preview alike.
export function pipelineReviewSubject(runDate: Date, kept: number, rejected: number, prefix = ''): string {
  const dateLabel = runDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/Chicago' })
  return `${prefix}Pipeline Review: ${kept} added, ${rejected} rejected — ${dateLabel}`
}

function exampleListHtml(lines: string[]): string {
  if (lines.length === 0) return ''
  return `<ul style="margin:8px 0 0;padding-left:20px;color:#444444;font-size:14px;">${lines.map((l) => `<li style="margin-bottom:4px;">${l}</li>`).join('')}</ul>`
}

export function renderPipelineReviewHtml(options: {
  runDate: Date
  kept: KeptReviewItem[]
  rejected: RejectedReviewItem[]
  webUrl: string
  // Sources whose check failed (resourcing.ts's getSourceFailuresSince) — a
  // failed source produces no candidates, so without this it's invisible.
  sourceFailures?: { name: string; error: string; resolved: boolean }[]
  // Sources found from member photo posts, waiting for Approve / Dismiss
  // (proposed-sources.ts, feedback #196).
  proposedSources?: { name: string; url: string }[]
  // Researched Sports & Clubs listings waiting likewise (sports-clubs/proposed.ts).
  proposedListings?: { title: string }[]
}): string {
  const { runDate, kept, rejected, webUrl } = options
  const sourceFailures = options.sourceFailures ?? []
  const openFailures = sourceFailures.filter((f) => !f.resolved).length
  const failuresRow =
    sourceFailures.length === 0
      ? ''
      : `<tr>
              <td style="padding:8px 24px 0;">
                <p style="color:${openFailures > 0 ? '#b3261e' : '#111111'};font-size:15px;margin:0;"><strong>${sourceFailures.length}</strong> source${sourceFailures.length === 1 ? '' : 's'} failed to check${openFailures < sourceFailures.length ? ` (${sourceFailures.length - openFailures} since fixed)` : ''}</p>
                ${exampleListHtml(
                  sourceFailures.map(
                    (f) =>
                      `<strong>${escapeHtml(f.name)}</strong>${f.resolved ? ' (fixed since)' : ''} — ${escapeHtml(f.error.length > 200 ? `${f.error.slice(0, 200)}…` : f.error)}`,
                  ),
                )}
              </td>
            </tr>`
  const proposedSources = options.proposedSources ?? []
  const proposedRow =
    proposedSources.length === 0
      ? ''
      : `<tr>
              <td style="padding:8px 24px 0;">
                <p style="color:#111111;font-size:15px;margin:0;"><strong>${proposedSources.length}</strong> proposed source${proposedSources.length === 1 ? '' : 's'} to approve or dismiss</p>
                ${exampleListHtml(proposedSources.map((p) => `<strong>${escapeHtml(p.name)}</strong> — ${escapeHtml(p.url)}`))}
              </td>
            </tr>`
  const proposedListings = options.proposedListings ?? []
  const proposedListingsRow =
    proposedListings.length === 0
      ? ''
      : `<tr>
              <td style="padding:8px 24px 0;">
                <p style="color:#111111;font-size:15px;margin:0;"><strong>${proposedListings.length}</strong> proposed Sports &amp; Clubs listing${proposedListings.length === 1 ? '' : 's'} to approve or dismiss</p>
                ${exampleListHtml(proposedListings.map((l) => `<strong>${escapeHtml(l.title)}</strong>`))}
              </td>
            </tr>`
  const dateLabel = runDate.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/Chicago' })
  const relevanceRejected = rejected.filter((r) => r.rejectionType === 'relevance')
  const duplicateRejected = rejected.filter((r) => r.rejectionType === 'duplicate')
  const heldBack = kept.filter((k) => k.status === 'pending').length

  const introLine = `The event-sourcing pipeline ran ${escapeHtml(dateLabel)}.`

  const keptExamples = exampleListHtml(
    kept.slice(0, MAX_EXAMPLES).map((k) => `<strong>${escapeHtml(k.title)}</strong>${k.relevanceReason ? ` — ${escapeHtml(k.relevanceReason)}` : ''}`),
  )
  // A duplicate rejection links straight to the event it matched (Ben,
  // 2026-09-13: "if an exact duplicate is found, link to the duplicate in
  // the error message... makes it easy to verify") — the same link the
  // review page's own "Matched:" line already shows, so the email doesn't
  // require a click through to the app just to check whether a flagged
  // duplicate is a real one.
  const rejectedExamples = exampleListHtml(
    [...relevanceRejected, ...duplicateRejected].slice(0, MAX_EXAMPLES).map((r) => {
      const duplicateLink =
        r.rejectionType === 'duplicate' && r.duplicateOfEventId
          ? ` — <a href="${webUrl}/events/${r.duplicateOfEventId}" style="color:#1a56db;">${escapeHtml(r.duplicateOfEventTitle ?? 'view the matching event')}</a>`
          : ''
      return `<strong>${escapeHtml(r.title)}</strong> — ${escapeHtml(r.rejectionReason)}${duplicateLink}`
    }),
  )

  return `<!doctype html>
<html>
  <body style="margin:0;padding:0;background:#f5f5f5;font-family:-apple-system,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:24px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;">
            <tr>
              <td style="background:#2c2c2c;padding:14px 24px;">
                <span style="font-size:16px;font-weight:600;color:#ffffff;">Bulbord Pipeline Review</span>
              </td>
            </tr>
            <tr>
              <td style="padding:24px 24px 8px;">
                <p style="color:#111111;font-size:16px;margin:0;">${introLine}</p>
              </td>
            </tr>
            ${failuresRow}
            ${proposedRow}
            ${proposedListingsRow}
            <tr>
              <td style="padding:8px 24px 0;">
                <p style="color:#111111;font-size:15px;margin:0;"><strong>${kept.length}</strong> event${kept.length === 1 ? '' : 's'} added${heldBack > 0 ? ` (<strong>${heldBack}</strong> held back — a check failed)` : ''}</p>
                ${keptExamples}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px 0;">
                <p style="color:#111111;font-size:15px;margin:0;"><strong>${rejected.length}</strong> candidate${rejected.length === 1 ? '' : 's'} rejected (${relevanceRejected.length} not relevant, ${duplicateRejected.length} duplicate)</p>
                ${rejectedExamples}
              </td>
            </tr>
            <tr>
              <td style="padding:24px;text-align:center;">
                <a href="${options.webUrl}/admin/pipeline-review" style="display:inline-block;background:#111111;color:#ffffff;padding:12px 24px;border-radius:8px;text-decoration:none;font-size:14px;">Review this run</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`
}
