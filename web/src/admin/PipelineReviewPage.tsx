import {
  IonAccordion,
  IonAccordionGroup,
  IonBackButton,
  IonBadge,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonInput,
  IonItem,
  IonLabel,
  IonList,
  IonListHeader,
  IonNote,
  IonPage,
  IonSpinner,
  IonText,
  IonTextarea,
  IonTitle,
  IonToast,
  IonToolbar,
} from '@ionic/react'
import { useCallback, useEffect, useState } from 'react'
import { useHistory, useLocation } from 'react-router-dom'

import { formatRelativeDateTime } from '../format'
import { EventPostView } from '../events/EventPostView'
import { factLineStyle, sectionDividerStyle } from '../theme/layout'
import {
  approvePipelineEvent,
  approvePipelineRejectedCandidate,
  approveProposedSource,
  approveProposedSportsClub,
  dismissProposedSource,
  dismissProposedSportsClub,
  editPipelineEvent,
  editPipelineRejectedCandidate,
  fetchPipelineReview,
  PIPELINE_CHECK_LABELS,
  rejectPipelineEvent,
  rejectPipelineRejectedCandidate,
  retryPipelineEventChecks,
  retryPipelineEventImage,
  retryPipelineRejectedCandidateChecks,
  sendTestPipelineReviewEmail,
  type PipelineChecks,
  type PipelineEditableFields,
  type PipelineKeptCandidate,
  type PipelineSourceFailure,
  type PipelineProposedSource,
  type PipelineProposedSportsClub,
  type PipelineRejectedCandidate,
  type PipelineRetryResult,
} from './api'

// What each check actually means and what it takes to pass — this is
// general, per-check reference text (see HowThisWorks' glossary below), not
// per-instance reasoning. Ben, 2026-09-06: "for the checks just show the
// name of the check with the checkmark and somewhere else... describe
// exactly what the check means and how it passes" — a passing check's own
// reason text was usually just a restatement of this same definition,
// repeated identically across dozens of events, which is what made the page
// read as a wall of near-duplicate green text.
const CHECK_DESCRIPTIONS: Record<keyof PipelineChecks, string> = {
  titleQuality: 'A clear, complete event title — not garbled, truncated, or vague.',
  descriptionQuality: 'The description actually conveys what will happen, not filler text.',
  locationLabelQuality: 'A short, human-readable venue or location name.',
  addressQuality: 'A real, specific street address or bounded area that a map can actually resolve.',
  dateQuality: 'A real, plausible date — not in the past, not implausibly far in the future.',
  timeQuality: 'Either a specific start time is stated, or the event is genuinely all-day — never silently defaulted.',
  imageQuality: "The chosen photo is large and well-proportioned enough to use (a real size/aspect-ratio check, not just 'an image exists').",
  imageRelevance: 'The chosen photo was scored as an actual match for this specific event, or is a last-resort org logo (which is exempt from this scoring).',
  duplicateCheck: 'No already-approved event matches this one on the same date.',
  distanceCheck: 'Within 1 mile of Nettelhorst, unless its source is allowed further away or a member posted it.',
}

const CHECK_LABELS = Object.fromEntries(PIPELINE_CHECK_LABELS.map(({ key, label }) => [key, label])) as Record<keyof PipelineChecks, string>
const ALL_CHECK_KEYS = PIPELINE_CHECK_LABELS.map(({ key }) => key)

// A rejected candidate has no single pipeline_checks_passed flag (unlike a
// kept event) — only its text/date/time checks are retryable at all (its
// duplicateCheck/relevance verdict is a judgment Retry can't overturn, and
// it never had a real image search — see retryRejectedCandidateChecks'
// own doc comment), so this is what actually decides whether Retry has
// anything to offer for one of these rows.
const RETRYABLE_REJECTED_KEYS = ['titleQuality', 'descriptionQuality', 'locationLabelQuality', 'addressQuality', 'dateQuality', 'timeQuality'] as const
function hasRetryableFailure(checks: PipelineChecks | null): boolean {
  if (!checks) return false
  return RETRYABLE_REJECTED_KEYS.some((key) => !checks[key]?.pass)
}

// Feedback #169 follow-up (2026-09-17, "it should at least provide some
// sort of response... why it wasn't able to"): a plain "now passing"/"some
// issues remain" toast said nothing about whether an image-focused retry
// actually found a different photo — an admin retrying with a note like
// "look up a better photo" needs to know whether that note actually changed
// anything, not just whether the checklist stayed green.
//
// A note's own outcome (2026-09-28) takes precedence: it says what was done
// with the note — or plainly that it couldn't be done, and why — rather than
// a checklist status that says nothing about the request itself.
function describeRetryResult(result: PipelineRetryResult): string {
  if (result.stillRunning) return "Still working on this — you'll get a notification with the result."
  if (result.noteOutcome) {
    return result.noteOutcome.handled ? `Done: ${result.noteOutcome.message}` : `Couldn't do what the note asked: ${result.noteOutcome.message}`
  }
  if (result.imageRetried && !result.imageChanged) {
    return result.allPassing
      ? 'Retried — the current photo is still the best match found'
      : `Retried — no better photo found${result.imageReason ? `: ${result.imageReason}` : ''}`
  }
  if (result.imageRetried && result.imageChanged) return 'Retried — found a different photo'
  return result.allPassing ? 'Retried — now passing' : 'Retried — some issues remain'
}

// A passing check is compressed to just its name + checkmark — the specific
// "why" for a pass is almost always the same generic sentence every time
// (now in CHECK_DESCRIPTIONS above instead), so repeating it per event was
// pure clutter. A failing check keeps its full, instance-specific reason
// inline (Ben, earlier: "if something failed, you should have a clear
// reason why... so the person reading it can debug" — that's still real
// debugging value a generic description can't provide). attempts: 0 is this
// module's "not applicable" sentinel (a rejected candidate's image checks,
// which never actually ran a search) — shown neutrally, with its reason,
// since neither a green check nor a red X would be honest there.
// `check` is undefined for a row whose stored checks object predates a check
// key that exists today (e.g. a checklist field added after the row was
// scored) — rendered the same neutral "not applicable" way as attempts: 0,
// rather than crashing on `.pass`/`.attempts` of undefined. A real
// production incident (2026-09-09: a stale event-sourcing-cron deploy wrote
// an old, smaller checks shape, then a newer web build's ChecksSection tried
// to read a key that shape never had) blanked this entire page with no error
// boundary to catch it — this guard is the systemic fix, on top of the
// one-off data backfill for that specific incident.
// `duplicateOf` (feedback, 2026-09-13: "the error text does not link to the
// duplicate event as it should... the text should read [a] duplicate of the
// title as a link") — only ever passed for the duplicateCheck row of a
// rejected candidate (a kept event's own duplicateCheck never fails, see
// buildDuplicateCheck), and only actually used when that row is genuinely
// failing: the plain stored reason ("Exact match of an already-ingested
// event") is replaced with a real "Duplicate of <linked title>" sentence so
// the link lives directly in the checklist's own error text, rather than a
// separate adjacent line repeating the same fact (this superseded the
// review page's original standalone "Matched: <link>" line, which is now
// gone — see rejectedItemNode).
function CheckLine({
  label,
  check,
  duplicateOf,
}: {
  label: string
  check?: { pass: boolean; reason: string; attempts: number }
  duplicateOf?: { id: string; title: string }
}) {
  if (!check) {
    return (
      <p style={{ ...factLineStyle, fontSize: '0.8125rem', color: 'var(--ion-color-medium)' }}>
        – <strong>{label}:</strong> Not recorded (this row predates this check)
      </p>
    )
  }
  const notApplicable = check.attempts === 0
  const color = notApplicable ? 'var(--ion-color-medium)' : check.pass ? 'var(--ion-color-success)' : 'var(--ion-color-danger)'
  const icon = notApplicable ? '–' : check.pass ? '✓' : '✗'
  const style = { ...factLineStyle, fontSize: '0.8125rem', color }
  if (check.pass && !notApplicable) {
    return (
      <p style={style}>
        {icon} <strong>{label}</strong>
      </p>
    )
  }
  if (!check.pass && duplicateOf) {
    return (
      <p style={style}>
        {icon} <strong>Duplicate of:</strong> <a href={`/events/${duplicateOf.id}`}>{duplicateOf.title}</a>
      </p>
    )
  }
  return (
    <p style={style}>
      {icon} <strong>{label}:</strong> {check.reason}
      {check.attempts > 1 ? ` (after ${check.attempts} attempts)` : ''}
    </p>
  )
}

// All 9 checks, grouped together in one place — Ben, 2026-09-06 (second
// pass): "it doesn't look rendered like a normal post" — interleaving a
// check line after every single field (the first version of this page)
// broke up the post's own content so much it stopped reading as a post at
// all, and a check literally named "Title" sitting right under the event's
// own title read as confusingly duplicative. The post itself (EventBody,
// called with no slots below) now renders exactly as it would on the real
// site, completely uninterrupted; this renders the full checklist as its
// own clearly separated section right after it, in the checklist's own
// fixed order (see PIPELINE_CHECK_LABELS) — so every field's check is still
// easy to find, just not literally inline with the field. checks is null
// for an item that predates this system, in which case nothing renders
// rather than a misleading placeholder.
function ChecksSection({ checks, duplicateOf }: { checks: PipelineChecks | null; duplicateOf?: { id: string; title: string } }) {
  if (!checks) return <IonNote color="medium">No checks recorded (predates this feature)</IonNote>
  return (
    <>
      <p style={{ ...factLineStyle, fontWeight: 600 }}>Checks</p>
      {ALL_CHECK_KEYS.map((key) => (
        <CheckLine key={key} label={CHECK_LABELS[key]} check={checks[key]} duplicateOf={key === 'duplicateCheck' ? duplicateOf : undefined} />
      ))}
    </>
  )
}

// A short, plain-English account of the pipeline this page is reviewing —
// feedback #138's own ask, restructured 2026-09-06 v2 (Ben: "give a few
// quick bullets" instead of a wall of prose) into an always-visible summary
// plus a "Read more" toggle for the fuller breakdown.
function HowThisWorks() {
  const [expanded, setExpanded] = useState(false)
  return (
    <IonList inset>
      <IonListHeader>
        <IonLabel>How this pipeline works</IonLabel>
      </IonListHeader>
      <IonItem lines="none">
        <IonLabel className="ion-text-wrap">
          <ul style={{ margin: '4px 0', paddingLeft: 20 }}>
            <li>Events come from a weekly source scrape and inbound email.</li>
            <li>Every candidate goes through a full checklist (see below) before it counts as clean.</li>
            <li>A candidate that fails a check is held back until it's fixed or you Approve it — a clean one publishes right away.</li>
          </ul>
          {expanded && (
            <>
              <p style={{ margin: '8px 0 2px' }}>
                <strong>Sources</strong>
              </p>
              <p style={{ margin: '2px 0' }}>A weekly scrape of every active event source (Wednesday mornings), and inbound email forwarded to Bulbord's own address.</p>
              <p style={{ margin: '8px 0 2px' }}>
                <strong>Extraction &amp; relevance</strong>
              </p>
              <p style={{ margin: '2px 0' }}>An LLM call extracts candidates and already screens out clearly-irrelevant listings (bar crawls, adult-only events, vague locations). A second, independent pass re-checks relevance on the structured fields alone.</p>
              <p style={{ margin: '8px 0 2px' }}>
                <strong>The checklist</strong>
              </p>
              <ul style={{ margin: '2px 0', paddingLeft: 20 }}>
                {PIPELINE_CHECK_LABELS.map(({ key, label }) => (
                  <li key={key}>
                    <strong>{label}:</strong> {CHECK_DESCRIPTIONS[key]}
                  </li>
                ))}
              </ul>
              <p style={{ margin: '2px 0' }}>Every check is recorded, with a reason, whether it passes or fails — a passing check just shows its name below; a failing one shows the specific reason.</p>
              <p style={{ margin: '8px 0 2px' }}>
                <strong>Self-healing</strong>
              </p>
              <p style={{ margin: '2px 0' }}>A failing text check (title/description/location/address) gets one automatic retry against the real source text before giving up. Image search tries page images, then a broadening web search, then an org logo as a last resort.</p>
              <p style={{ margin: '8px 0 2px' }}>
                <strong>Duplicates</strong>
              </p>
              <p style={{ margin: '2px 0' }}>Every surviving candidate is checked against already-approved events on the same date (an exact match, and a fuzzier same-day match) — a real duplicate is rejected outright, never held as pending.</p>
              <p style={{ margin: '8px 0 2px', color: 'var(--ion-color-medium)' }}>
                <strong>Known gap</strong>
              </p>
              <p style={{ margin: '2px 0', color: 'var(--ion-color-medium)' }}>A candidate the extraction step silently decides isn't relevant at all never appears here — only candidates that made it into the model's output, then were kept or rejected, are visible below.</p>
            </>
          )}
          <IonButton fill="clear" size="small" style={{ marginTop: 4, marginLeft: -8 }} onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Show less' : 'Read more'}
          </IonButton>
        </IonLabel>
      </IonItem>
    </IonList>
  )
}

// The editable fields, shared by both a kept event and a rejected
// candidate's stored snapshot — Edit only ever corrects data, it never
// changes publish state (Approve/Reject are the only two actions that do).
function EditPanel({
  initial,
  onCancel,
  onSave,
  saving,
}: {
  initial: { title: string; description: string; address: string; locationName: string; startDate: string; startTime: string; allDay: boolean }
  onCancel: () => void
  onSave: (fields: PipelineEditableFields) => void
  saving: boolean
}) {
  const [fields, setFields] = useState(initial)
  return (
    <div style={{ marginTop: 8, padding: 8, background: 'var(--ion-color-light)', borderRadius: 8 }}>
      <IonInput label="Title" labelPlacement="stacked" value={fields.title} onIonInput={(e) => setFields((f) => ({ ...f, title: e.detail.value ?? '' }))} />
      <IonTextarea label="Description" labelPlacement="stacked" autoGrow value={fields.description} onIonInput={(e) => setFields((f) => ({ ...f, description: e.detail.value ?? '' }))} />
      <IonInput label="Location name" labelPlacement="stacked" value={fields.locationName} onIonInput={(e) => setFields((f) => ({ ...f, locationName: e.detail.value ?? '' }))} />
      <IonInput label="Address" labelPlacement="stacked" value={fields.address} onIonInput={(e) => setFields((f) => ({ ...f, address: e.detail.value ?? '' }))} />
      <IonInput label="Date" labelPlacement="stacked" type="date" value={fields.startDate} onIonInput={(e) => setFields((f) => ({ ...f, startDate: e.detail.value ?? '' }))} />
      <IonInput label="Time (blank = all day)" labelPlacement="stacked" type="time" value={fields.startTime} onIonInput={(e) => setFields((f) => ({ ...f, startTime: e.detail.value ?? '' }))} />
      <div style={{ marginTop: 8 }}>
        <IonButton
          size="small"
          disabled={saving}
          onClick={() =>
            onSave({
              title: fields.title,
              description: fields.description,
              address: fields.address,
              location_name: fields.locationName,
              start_date: fields.startDate,
              start_time: fields.startTime || null,
              all_day: !fields.startTime,
            })
          }
        >
          Save
        </IonButton>
        <IonButton size="small" fill="clear" disabled={saving} onClick={onCancel}>
          Cancel
        </IonButton>
        {saving && <IonSpinner name="dots" style={{ marginInlineStart: 8 }} />}
      </div>
    </div>
  )
}

function noteField(value: string, onChange: (v: string) => void) {
  return (
    <IonInput
      placeholder="Optional note"
      value={value}
      style={{ '--padding-start': 0, fontSize: '0.8125rem', marginTop: 4 } as React.CSSProperties}
      onIonInput={(e) => onChange(e.detail.value ?? '')}
    />
  )
}

// Sources whose check failed in this window — shown above the candidates so
// a failed source (which produced no candidates at all) can't go unnoticed.
function SourceFailuresList({ failures }: { failures: PipelineSourceFailure[] }) {
  const open = failures.filter((f) => !f.resolved).length
  return (
    <IonList>
      <IonListHeader>
        <IonLabel color={open > 0 ? 'danger' : 'medium'}>
          Source failures ({failures.length}
          {open < failures.length ? `, ${failures.length - open} since fixed` : ''})
        </IonLabel>
      </IonListHeader>
      {failures.map((f) => (
        <IonItem key={`${f.source_id}-${f.at}`} button routerLink={`/event-sources/${f.source_id}`}>
          <IonLabel className="ion-text-wrap">
            <h2>{f.name}</h2>
            <p>
              {f.via === 'run' ? 'Sourcing run' : 'Recheck'} · {formatRelativeDateTime(f.at)}
              {f.resolved ? ' · fixed by a later successful check' : ''}
            </p>
            <p style={{ color: f.resolved ? undefined : 'var(--ion-color-danger)', wordBreak: 'break-word' }}>{f.error}</p>
          </IonLabel>
        </IonItem>
      ))}
    </IonList>
  )
}

// Sources found from member photo posts, waiting on a decision (feedback #196:
// "run it by me first"). Approve = the weekly run starts crawling it;
// Dismiss = it stays off and its crawled upcoming events go.
function ProposedSourcesList({
  sources,
  busyId,
  onDecide,
}: {
  sources: PipelineProposedSource[]
  busyId: string | null
  onDecide: (source: PipelineProposedSource, approve: boolean) => void
}) {
  return (
    <IonList>
      <IonListHeader>
        <IonLabel>Proposed sources ({sources.length})</IonLabel>
      </IonListHeader>
      {sources.map((s) => (
        <IonItem key={s.id}>
          <IonLabel className="ion-text-wrap">
            <h2>{s.name}</h2>
            <p style={{ wordBreak: 'break-word' }}>
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.url}
              </a>
            </p>
            {s.found_from.length > 0 && (
              <p>
                Found from{' '}
                {s.found_from.map((f, i) => (
                  <span key={f.event_id}>
                    {i > 0 ? ', ' : ''}
                    <a href={`/events/${f.event_id}`}>{f.title}</a>
                    {f.posted_by_name ? ` (posted by ${f.posted_by_name})` : ''}
                  </span>
                ))}
              </p>
            )}
            {s.upcoming_sourced_count > 0 && (
              <p>
                {s.upcoming_sourced_count} upcoming event{s.upcoming_sourced_count === 1 ? '' : 's'} from crawling it, removed if
                dismissed
              </p>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <IonButton size="small" fill="outline" disabled={busyId === s.id} onClick={() => onDecide(s, true)}>
                Approve
              </IonButton>
              <IonButton size="small" fill="outline" color="danger" disabled={busyId === s.id} onClick={() => onDecide(s, false)}>
                Dismiss
              </IonButton>
            </div>
          </IonLabel>
        </IonItem>
      ))}
    </IonList>
  )
}

// Researched Sports & Clubs listings waiting on a decision (2026-12-14, Ben:
// running clubs to "go over" here). Hidden from members until approved;
// Approve also finds the listing's photo.
function ProposedSportsClubsList({
  listings,
  busyId,
  onDecide,
}: {
  listings: PipelineProposedSportsClub[]
  busyId: string | null
  onDecide: (listing: PipelineProposedSportsClub, approve: boolean) => void
}) {
  const dayLabel = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
  return (
    <IonList>
      <IonListHeader>
        <IonLabel>Proposed Sports &amp; Clubs ({listings.length})</IonLabel>
      </IonListHeader>
      {listings.map((l) => (
        <IonItem key={l.id}>
          <IonLabel className="ion-text-wrap">
            <h2>{l.title}</h2>
            {l.description && <p>{l.description}</p>}
            {l.cadence_note && <p>{l.cadence_note}</p>}
            <p>
              {[l.location_name, l.address].filter(Boolean).join(', ')}
              {l.distance_miles ? ` · ${Number(l.distance_miles).toFixed(1)} mi` : ''}
            </p>
            {l.price_note && <p>{l.price_note}</p>}
            {l.first_occurrences.length > 0 && <p>Next: {l.first_occurrences.map(dayLabel).join(', ')}</p>}
            {l.source_url && (
              <p style={{ wordBreak: 'break-word' }}>
                <a href={l.source_url} target="_blank" rel="noreferrer">
                  {l.source_url}
                </a>
              </p>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <IonButton size="small" fill="outline" disabled={busyId === l.id} onClick={() => onDecide(l, true)}>
                Approve
              </IonButton>
              <IonButton size="small" fill="outline" color="danger" disabled={busyId === l.id} onClick={() => onDecide(l, false)}>
                Dismiss
              </IonButton>
            </div>
          </IonLabel>
        </IonItem>
      ))}
    </IonList>
  )
}

// Pipeline Review (feedback #138, 2026-09-06; extended to a real gate + full
// checklist 2026-09-06 v2 after Ben's first live look): a candidate that
// fails a check is held back until fixed or explicitly Approved — a clean
// candidate still publishes immediately with zero human involvement.
export function PipelineReviewPage() {
  // Defaults to the latest run only (Ben, 2026-09-06: "each pipeline review
  // should be fixed on just that pipeline") — 'all' is the escape hatch back
  // to every unreviewed candidate across all time, for a missed week's
  // leftovers. Always fetches reviewed items too (previously an opt-in
  // toggle, off by default) — now that reviewed items get their own
  // Approved/Rejected accordion sections rather than showing inline, hiding
  // them from the fetch entirely would leave those sections silently empty
  // by default, defeating their own purpose.
  const [scope, setScope] = useState<'latest_run' | 'all'>('latest_run')
  // ?source=<id>&since=<iso> narrows to one single-source recheck (its
  // notification and the source page link here). Only read while this page
  // is the current route — Ionic keeps it mounted when navigated away, with
  // useLocation reporting the other page's URL (see CLAUDE.md's Login notes).
  const location = useLocation()
  const history = useHistory()
  const [recheck, setRecheck] = useState<{ sourceId: string; since: string } | null>(null)
  useEffect(() => {
    if (location.pathname !== '/admin/pipeline-review') return
    const params = new URLSearchParams(location.search)
    const sourceId = params.get('source')
    const since = params.get('since')
    setRecheck((prev) => {
      if (!sourceId || !since) return null
      return prev?.sourceId === sourceId && prev.since === since ? prev : { sourceId, since }
    })
  }, [location.pathname, location.search])
  const [runStartedAt, setRunStartedAt] = useState<string | null>(null)
  const [sourceFailures, setSourceFailures] = useState<PipelineSourceFailure[]>([])
  const [proposedSources, setProposedSources] = useState<PipelineProposedSource[]>([])
  const [proposedSportsClubs, setProposedSportsClubs] = useState<PipelineProposedSportsClub[]>([])
  const [kept, setKept] = useState<PipelineKeptCandidate[]>([])
  const [rejected, setRejected] = useState<PipelineRejectedCandidate[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [noteResult, setNoteResult] = useState<string | null>(null)
  const [sendingTest, setSendingTest] = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    fetchPipelineReview(true, scope, recheck)
      .then((data) => {
        setSourceFailures(data.sourceFailures)
        setProposedSources(data.proposedSources)
        setProposedSportsClubs(data.proposedSportsClubs)
        setKept(data.kept)
        setRejected(data.rejected)
        setRunStartedAt(data.runStartedAt)
        setError(null)
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load pipeline review'))
      .finally(() => setLoading(false))
  }, [scope, recheck])

  useEffect(() => {
    load()
  }, [load])

  async function runAction(id: string, action: () => Promise<void>, successMessage: string) {
    setBusyId(id)
    try {
      await action()
      setToast(successMessage)
      setEditingId(null)
      load()
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Something went wrong')
    } finally {
      setBusyId(null)
    }
  }

  async function sendTest() {
    setSendingTest(true)
    try {
      await sendTestPipelineReviewEmail()
      setToast('Test email sent')
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Could not send test email')
    } finally {
      setSendingTest(false)
    }
  }

  // Ben, 2026-09-06 (third pass): "after I approve or reject, the item
  // should move to a new collapsed category... one for approved and one for
  // rejected... no longer in the main view." Bucketed by the admin's own
  // review state (reviewed_at, review_action), not by the pipeline's own
  // kept/rejected classification — a kept item the admin approves and a
  // rejected candidate the admin approves-anyway both land in "Approved,"
  // since that's the fact that actually matters once a human has acted. A
  // kept item the admin rejects is soft-deleted by rejectEvent() and simply
  // stops being returned by the API at all — already out of every list here
  // with no bucketing needed, so "Rejected" only ever holds rejected
  // candidates the admin agreed with (there's no kept-item equivalent to
  // show).
  // Duplicates get their own section entirely (feedback, 2026-09-13: "they
  // don't need to be reviewed... I do want them to be present and I
  // definitely wanna know the count") — a real duplicate rejection is
  // already a correct, no-action-needed outcome (see duplicate-detection.ts),
  // unlike a relevance rejection, which is a judgment call worth an admin's
  // actual attention. Pulled out ahead of the Needs Review/Approved/Rejected
  // split below (regardless of reviewed state — a duplicate the admin
  // happened to Reject/Approve-anyway still belongs here, not scattered into
  // those other sections) so it doesn't crowd the buckets that do need a
  // human decision.
  const duplicateCandidates = rejected.filter((r) => r.rejection_type === 'duplicate')
  const nonDuplicateRejected = rejected.filter((r) => r.rejection_type !== 'duplicate')

  const keptNeedsReview = kept.filter((k) => !k.reviewed_at)
  const keptApproved = kept.filter((k) => k.reviewed_at)
  const rejectedNeedsReview = nonDuplicateRejected.filter((r) => !r.reviewed_at)
  const rejectedApproved = nonDuplicateRejected.filter((r) => r.reviewed_at && r.review_action === 'approved')
  const rejectedRejectedList = nonDuplicateRejected.filter((r) => r.reviewed_at && r.review_action === 'rejected')

  function keptItemNode(item: PipelineKeptCandidate) {
    return (
      // A plain div, not IonItem/IonLabel (feedback #171: "fonts are
      // different" — IonLabel's own Material Design typography rules for
      // list-item text were silently overriding the post's real body
      // styles, the same rules a member never sees since EventDetailPage
      // renders EventPostView directly inside IonContent, not inside an
      // item). The border below is this file's own stand-in for the divider
      // IonItem's lines="full" used to draw between rows.
      <div key={item.id} style={{ padding: '16px 0', borderBottom: '1px solid var(--ion-color-step-150, #d9d9d9)' }}>
        {/* The post itself, plus the same Add to Calendar/View source
            buttons the real detail page shows — EventPostView (feedback
            #171) is the exact same shared component EventDetailPage.tsx
            renders, not a parallel copy with its own hand-styled heading.
            Ben, 2026-09-06 (fourth pass): "they should actually use the
            same code paths and components." */}
        <EventPostView
          event={{
            title: item.title,
            image_url: item.image_url,
            start_date: item.start_date,
            start_time: item.start_time,
            end_time: item.end_time,
            all_day: item.all_day,
            location_name: item.location_name,
            address: item.address,
            description: item.description,
            source_url: item.source_url,
          }}
          titleHref={`/events/${item.id}`}
          calendarUrl={`${window.location.origin}/events/${item.id}`}
        />
        <hr style={sectionDividerStyle} />
        <IonNote color="medium">
          {item.source_name ?? (item.submitted_by_name ? `Posted by ${item.submitted_by_name}` : 'Unknown source')} · {formatRelativeDateTime(item.created_at)}
        </IonNote>
        {item.status === 'pending' && (
          <p style={factLineStyle}>
            <IonBadge color="danger">Held for review</IonBadge>
          </p>
        )}
        {item.relevance_reason && <p style={factLineStyle}>Why relevant: {item.relevance_reason}</p>}
        <ChecksSection checks={item.checks} />
        {/* The "Reviewed by" note and the action buttons are no longer
            mutually exclusive (Ben, 2026-09-06: "how do I change my
            review for an existing one that was already reviewed?") — a
            past review still shows here, but Approve/Reject/Edit stay
            available underneath it so a decision can always be changed,
            not just made once. */}
        {item.reviewed_at && (
          <IonNote color="medium">
            Reviewed by {item.reviewed_by_name ?? 'an admin'} {formatRelativeDateTime(item.reviewed_at)}
            {item.review_note ? ` — "${item.review_note}"` : ''}
          </IonNote>
        )}
        {editingId === item.id ? (
          <EditPanel
            initial={{
              title: item.title,
              description: item.description ?? '',
              address: item.address ?? '',
              locationName: item.location_name ?? '',
              startDate: item.start_date,
              startTime: item.start_time ?? '',
              allDay: item.all_day,
            }}
            saving={busyId === item.id}
            onCancel={() => setEditingId(null)}
            onSave={(fields) => runAction(item.id, () => editPipelineEvent(item.id, fields), 'Saved')}
          />
        ) : (
          <>
            {noteField(notes[item.id] ?? '', (v) => setNotes((prev) => ({ ...prev, [item.id]: v })))}
            <div style={{ marginTop: 6 }}>
              <IonButton size="small" fill="outline" disabled={busyId === item.id} onClick={() => runAction(item.id, () => approvePipelineEvent(item.id, notes[item.id]), 'Approved')}>
                Approve
              </IonButton>
              <IonButton size="small" fill="outline" color="danger" disabled={busyId === item.id} onClick={() => runAction(item.id, () => rejectPipelineEvent(item.id, notes[item.id]), 'Rejected')}>
                Reject
              </IonButton>
              <IonButton size="small" fill="outline" disabled={busyId === item.id} onClick={() => setEditingId(item.id)}>
                Edit
              </IonButton>
              {/* A general "just try again" action (Ben, 2026-09-13:
                  "several events... should have just caused them to be
                  rerun and tried again") — not tucked inside Edit the way
                  the narrower Retry image sub-action still is. Reruns the
                  same bounded self-healing pipeline a fresh ingestion
                  already gets: a text-check retry, plus a fresh image
                  search whenever the image checks are currently failing
                  OR a note is given (see retryPipelineChecks's own
                  comment). Reuses the same note field above (already
                  shared by Approve/Reject) as Retry's own instructions
                  field (feedback #165, 2026-09-14) — typed text gets sent
                  through to the retry itself and, once given, recorded
                  into a shared, growing library of retry strategies
                  future retries (on any event) get shown too. Always
                  available, not just while something's failing (feedback
                  #169 follow-up, 2026-09-16, "I should be able to retry
                  again with yet another note") — same "a decision can
                  always be changed" posture Approve/Reject/Edit already
                  have above, and a note-guided image retry is a genuinely
                  useful ask even once every check already passes. */}
              <IonButton
                size="small"
                fill="outline"
                disabled={busyId === item.id}
                onClick={async () => {
                  setBusyId(item.id)
                  try {
                    const result = await retryPipelineEventChecks(item.id, notes[item.id])
                    // A note's outcome can be a couple of sentences — kept
                    // on screen until dismissed rather than a 3s toast.
                    if (result.noteOutcome || result.stillRunning) setNoteResult(describeRetryResult(result))
                    else setToast(describeRetryResult(result))
                    load()
                  } catch (err) {
                    setToast(err instanceof Error ? err.message : 'Could not retry')
                  } finally {
                    setBusyId(null)
                  }
                }}
              >
                Retry
              </IonButton>
              {editingId === item.id && (
                <IonButton
                  size="small"
                  fill="clear"
                  disabled={busyId === item.id}
                  onClick={async () => {
                    setBusyId(item.id)
                    try {
                      const result = await retryPipelineEventImage(item.id)
                      setToast(result.found ? 'Found a new image' : 'Still no usable image found')
                      load()
                    } catch (err) {
                      setToast(err instanceof Error ? err.message : 'Could not retry image search')
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  Retry image
                </IonButton>
              )}
              {busyId === item.id && <IonSpinner name="dots" style={{ marginInlineStart: 8 }} />}
            </div>
          </>
        )}
      </div>
    )
  }

  function rejectedItemNode(item: PipelineRejectedCandidate) {
    return (
      // Same plain-div fix as keptItemNode above (feedback #171).
      <div key={item.id} style={{ padding: '16px 0', borderBottom: '1px solid var(--ion-color-step-150, #d9d9d9)' }}>
        {/* Same title-then-post shape as a kept item above, through the
            same shared EventPostView (feedback #171) — a rejected candidate
            never had a real image search run (image_url is always null
            here), so the body simply shows no image, and the not-applicable
            image checks below say so honestly. Linked to the real event
            only once it's actually been added (Approve, below); until then
            there's no real permalink for Add to Calendar to reference. */}
        <EventPostView
          event={{
            title: item.title,
            image_url: null,
            start_date: item.candidate_data.start_date,
            start_time: item.candidate_data.start_time,
            end_time: null,
            all_day: item.candidate_data.all_day,
            location_name: item.candidate_data.location_name,
            address: item.candidate_data.address,
            description: item.candidate_data.description,
            source_url: item.candidate_data.source_url,
          }}
          titleHref={item.added_as_event_id ? `/events/${item.added_as_event_id}` : undefined}
          calendarUrl={item.added_as_event_id ? `${window.location.origin}/events/${item.added_as_event_id}` : undefined}
        />
        <hr style={sectionDividerStyle} />
        <IonNote color="medium">
          {item.source_name ?? 'Unknown source'} · {formatRelativeDateTime(item.created_at)} · {item.rejection_type === 'duplicate' ? 'Duplicate' : 'Not relevant'}
        </IonNote>
        {/* A duplicate rejection's own reason no longer needs restating
            here (feedback, 2026-09-13) — the Checks section's own
            duplicateCheck row below now carries the same fact, as a real
            link, directly in its own error text. A relevance rejection
            still shows its plain reason, since that check line only ever
            says "Not checked" for those (see ingest.ts). */}
        {item.rejection_type !== 'duplicate' && <p style={factLineStyle}>{item.rejection_reason}</p>}
        <ChecksSection
          checks={item.checks}
          duplicateOf={item.duplicate_of_event_id ? { id: item.duplicate_of_event_id, title: item.duplicate_of_event_title ?? 'view the matching event' } : undefined}
        />
        {/* Same "note stays, buttons stay too" fix as a kept item above —
            re-clicking Approve here safely re-runs add-anyway (the real
            dedup check inside ingestEvents() reports it as already
            existing rather than creating a second copy), and re-clicking
            Reject just re-records the decision. */}
        {item.reviewed_at && (
          <IonNote color="medium">
            {item.review_action === 'approved' ? 'Approved' : 'Rejected'} by {item.reviewed_by_name ?? 'an admin'} {formatRelativeDateTime(item.reviewed_at)}
            {item.review_note ? ` — "${item.review_note}"` : ''}
          </IonNote>
        )}
        {editingId === item.id ? (
          <EditPanel
            initial={{
              title: item.title,
              description: item.candidate_data.description ?? '',
              address: item.candidate_data.address ?? '',
              locationName: item.candidate_data.location_name ?? '',
              startDate: item.candidate_data.start_date,
              startTime: item.candidate_data.start_time ?? '',
              allDay: item.candidate_data.all_day,
            }}
            saving={busyId === item.id}
            onCancel={() => setEditingId(null)}
            onSave={(fields) => runAction(item.id, () => editPipelineRejectedCandidate(item.id, fields), 'Saved')}
          />
        ) : (
          <>
            {noteField(notes[item.id] ?? '', (v) => setNotes((prev) => ({ ...prev, [item.id]: v })))}
            <div style={{ marginTop: 6 }}>
              <IonButton
                size="small"
                fill="outline"
                disabled={busyId === item.id}
                onClick={async () => {
                  setBusyId(item.id)
                  try {
                    const result = await approvePipelineRejectedCandidate(item.id, notes[item.id])
                    setToast(result.deduped ? 'Already exists as another event — not added again' : 'Approved')
                    setEditingId(null)
                    load()
                  } catch (err) {
                    setToast(err instanceof Error ? err.message : 'Could not approve')
                  } finally {
                    setBusyId(null)
                  }
                }}
              >
                Approve
              </IonButton>
              <IonButton size="small" fill="outline" color="danger" disabled={busyId === item.id} onClick={() => runAction(item.id, () => rejectPipelineRejectedCandidate(item.id, notes[item.id]), 'Rejected')}>
                Reject
              </IonButton>
              <IonButton size="small" fill="outline" disabled={busyId === item.id} onClick={() => setEditingId(item.id)}>
                Edit
              </IonButton>
              {/* Same "just try again" ask as a kept item's own Retry
                  button — only fixes the text/date/time checklist here,
                  never the rejection verdict itself (see
                  hasRetryableFailure's own comment). */}
              {hasRetryableFailure(item.checks) && (
                <IonButton
                  size="small"
                  fill="outline"
                  disabled={busyId === item.id}
                  onClick={async () => {
                    setBusyId(item.id)
                    try {
                      const result = await retryPipelineRejectedCandidateChecks(item.id)
                      setToast(result.allPassing ? 'Retried — now passing' : 'Retried — some issues remain')
                      load()
                    } catch (err) {
                      setToast(err instanceof Error ? err.message : 'Could not retry')
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  Retry
                </IonButton>
              )}
              {busyId === item.id && <IonSpinner name="dots" style={{ marginInlineStart: 8 }} />}
            </div>
          </>
        )}
      </div>
    )
  }

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonBackButton defaultHref="/admin/dev-tools" />
          </IonButtons>
          <IonTitle>Pipeline Review</IonTitle>
        </IonToolbar>
      </IonHeader>
      <IonContent fullscreen className="ion-padding">
        <HowThisWorks />

        <IonItem lines="none" style={{ '--padding-start': 0, marginTop: 16 } as React.CSSProperties}>
          <IonLabel className="ion-text-wrap">
            {recheck ? (
              `Reviewing the recheck of ${kept[0]?.source_name ?? rejected[0]?.source_name ?? 'one source'} — ${new Date(recheck.since).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`
            ) : scope === 'latest_run' ? (
              // The window starts at the latest weekly run, or earlier to
              // cover single-source rechecks since the run before it.
              <>{runStartedAt ? `Reviewing everything added since ${new Date(runStartedAt).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Reviewing the latest run'}</>
            ) : (
              'Reviewing every unreviewed candidate, all time'
            )}
          </IonLabel>
          {recheck ? (
            <IonButton slot="end" size="small" fill="clear" onClick={() => history.replace('/admin/pipeline-review')}>
              See everything
            </IonButton>
          ) : (
            <IonButton slot="end" size="small" fill="clear" onClick={() => setScope(scope === 'latest_run' ? 'all' : 'latest_run')}>
              {scope === 'latest_run' ? 'See previous runs' : 'Back to latest run'}
            </IonButton>
          )}
        </IonItem>
        <IonItem lines="none" style={{ '--padding-start': 0 } as React.CSSProperties}>
          <IonButton size="small" disabled={sendingTest} onClick={sendTest}>
            Send yourself a test digest email
          </IonButton>
          {sendingTest && <IonSpinner name="dots" style={{ marginInlineStart: 8 }} />}
        </IonItem>

        {loading && <IonSpinner name="dots" />}
        {error && (
          <IonText color="danger">
            <p>{error}</p>
          </IonText>
        )}

        {!loading && !error && (
          <>
            <hr style={sectionDividerStyle} />
            {proposedSources.length > 0 && (
              <ProposedSourcesList
                sources={proposedSources}
                busyId={busyId}
                onDecide={(source, approve) =>
                  runAction(
                    source.id,
                    () => (approve ? approveProposedSource(source.id) : dismissProposedSource(source.id)),
                    approve ? `${source.name} will be checked every week` : `${source.name} dismissed`,
                  )
                }
              />
            )}
            {proposedSportsClubs.length > 0 && (
              <ProposedSportsClubsList
                listings={proposedSportsClubs}
                busyId={busyId}
                onDecide={(listing, approve) =>
                  runAction(
                    listing.id,
                    () => (approve ? approveProposedSportsClub(listing.id) : dismissProposedSportsClub(listing.id)),
                    approve ? `${listing.title} is now in Sports & Clubs` : `${listing.title} dismissed`,
                  )
                }
              />
            )}
            {sourceFailures.length > 0 && <SourceFailuresList failures={sourceFailures} />}
            <IonAccordionGroup multiple value={['needs-review']}>
              <IonAccordion value="needs-review">
                <IonItem slot="header">
                  <IonLabel>Needs Review ({keptNeedsReview.length + rejectedNeedsReview.length})</IonLabel>
                </IonItem>
                <div slot="content">
                  <IonList>
                    {keptNeedsReview.length === 0 && rejectedNeedsReview.length === 0 && (
                      <IonItem lines="none">
                        <IonLabel color="medium">Nothing to review</IonLabel>
                      </IonItem>
                    )}
                    {keptNeedsReview.map(keptItemNode)}
                    {rejectedNeedsReview.map(rejectedItemNode)}
                  </IonList>
                </div>
              </IonAccordion>
              <IonAccordion value="approved">
                <IonItem slot="header">
                  <IonLabel>Approved ({keptApproved.length + rejectedApproved.length})</IonLabel>
                </IonItem>
                <div slot="content">
                  <IonList>
                    {keptApproved.length === 0 && rejectedApproved.length === 0 && (
                      <IonItem lines="none">
                        <IonLabel color="medium">Nothing approved yet</IonLabel>
                      </IonItem>
                    )}
                    {keptApproved.map(keptItemNode)}
                    {rejectedApproved.map(rejectedItemNode)}
                  </IonList>
                </div>
              </IonAccordion>
              <IonAccordion value="rejected">
                <IonItem slot="header">
                  <IonLabel>Rejected ({rejectedRejectedList.length})</IonLabel>
                </IonItem>
                <div slot="content">
                  <IonList>
                    {rejectedRejectedList.length === 0 && (
                      <IonItem lines="none">
                        <IonLabel color="medium">Nothing rejected yet</IonLabel>
                      </IonItem>
                    )}
                    {rejectedRejectedList.map(rejectedItemNode)}
                  </IonList>
                </div>
              </IonAccordion>
              {/* Collapsed by default, unlike Needs Review — a real
                  duplicate is already a correct outcome, nothing here is
                  waiting on a decision, this is just for an occasional
                  glance (Ben, 2026-09-13). */}
              <IonAccordion value="duplicates">
                <IonItem slot="header">
                  <IonLabel>Duplicates ({duplicateCandidates.length})</IonLabel>
                </IonItem>
                <div slot="content">
                  <IonList>
                    {duplicateCandidates.length === 0 && (
                      <IonItem lines="none">
                        <IonLabel color="medium">No duplicates found</IonLabel>
                      </IonItem>
                    )}
                    {duplicateCandidates.map(rejectedItemNode)}
                  </IonList>
                </div>
              </IonAccordion>
            </IonAccordionGroup>
          </>
        )}
      </IonContent>
      <IonToast isOpen={!!toast} message={toast ?? ''} duration={3000} onDidDismiss={() => setToast(null)} />
      <IonToast isOpen={!!noteResult} message={noteResult ?? ''} buttons={[{ text: 'OK', role: 'cancel' }]} onDidDismiss={() => setNoteResult(null)} />
    </IonPage>
  )
}
