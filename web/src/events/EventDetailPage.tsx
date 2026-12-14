import {
  IonActionSheet,
  IonAlert,
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonIcon,
  IonPage,
  IonSpinner,
  IonTitle,
  IonToast,
  IonToolbar,
} from '@ionic/react'
import { useAuth } from '../auth/AuthContext'
import { useRequireLogin } from '../auth/LoginPrompt'
import { checkmarkOutline, closeOutline, createOutline, ellipsisVerticalOutline, layersOutline, refreshOutline, star, starOutline, timeOutline, trashOutline } from 'ionicons/icons'
import { useEffect, useState } from 'react'
import { useHistory, useParams } from 'react-router-dom'

import { track } from '../analytics/api'
import { InlineImageEditor } from '../edit-history/InlineField'
import { factLineStyle } from '../theme/layout'
import { Avatar } from '../uploads/Avatar'
import {
  applyEditToLaterDates,
  deleteEvent,
  deleteEventSeries,
  fetchDeletableSeries,
  fetchEvent,
  fetchLaterSeriesDates,
  updateEvent,
  type Event,
  type SeriesDate,
  type SeriesEditField,
} from './api'
import { changedSeriesFields, describeSeriesFields } from './seriesEdit'
import { CommentsSection } from './CommentsSection'
import { localTiming } from '../timezone'
import type { EventBodyDraft } from './EventBody'
import { EventPostView } from './EventPostView'
import { InterestedBadge } from './InterestedBadge'
import { RetryNoteModal } from './RetryNoteModal'
import { useEventImageUpload } from './useEventImageUpload'
import { useEventInterest } from './useEventInterest'
import { WeatherLine } from '../weather/Weather'

function draftFromEvent(event: Event): EventBodyDraft {
  // The edit inputs show (and are saved from) the member's own local time —
  // the API stores real instants; see ../timezone.ts.
  const local = localTiming(event)
  return {
    title: event.title,
    description: event.description ?? '',
    start_date: local.date,
    start_time: local.startTime?.slice(0, 5) ?? '',
    end_time: local.endTime?.slice(0, 5) ?? '',
    all_day: event.all_day,
    location_name: event.location_name ?? '',
    address: event.address ?? '',
    source_url: event.source_url ?? '',
    topic: event.topic ?? '',
  }
}

export function EventDetailPage() {
  const { id } = useParams<{ id: string }>()
  const history = useHistory()
  const { user } = useAuth()
  const requireLogin = useRequireLogin()
  const [event, setEvent] = useState<Event | null>(null)
  const [error, setError] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<EventBodyDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [savedToast, setSavedToast] = useState(false)
  const { pending: interestPending, setInterest, clearInterest } = useEventInterest(setEvent)
  const { image, fileInputRef, uploading, attach, setImage } = useEventImageUpload(null)
  const [menuOpen, setMenuOpen] = useState(false)
  // This date and the later ones in its series (feedback #185) — only
  // fetched for someone who can delete, and only offered when there's more
  // than this one date.
  const [series, setSeries] = useState<SeriesDate[]>([])
  const [retryOpen, setRetryOpen] = useState(false)
  // Feedback #193: this date's later dates, looked up when editing starts
  // (before a changed title stops matching them), and the offer after a save
  // to copy the changed fields onto them.
  const [laterDates, setLaterDates] = useState<SeriesDate[]>([])
  const [seriesOffer, setSeriesOffer] = useState<{ eventId: string; fields: SeriesEditField[]; dates: SeriesDate[] } | null>(null)
  const [seriesToast, setSeriesToast] = useState<string | null>(null)

  async function remove() {
    if (!event || !window.confirm('Delete this event?')) return
    await deleteEvent(event.id)
    history.push('/events')
  }

  async function removeSeries() {
    if (!event) return
    const dates = series.map((d) => {
      const { date } = localTiming({ ...d, start_time: null })
      return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
    })
    if (!window.confirm(`Delete this date and every later one in the series (${series.length})?\n\n${dates.join('\n')}`)) return
    await deleteEventSeries(event.id)
    history.push('/events')
  }

  function startEditing() {
    if (!event) return
    setDraft(draftFromEvent(event))
    setImage(event.image_url && event.thumbnail_url ? { image_url: event.image_url, thumbnail_url: event.thumbnail_url } : null)
    setSaveError(null)
    setEditing(true)
    setLaterDates([])
    fetchLaterSeriesDates(event.id)
      .then(setLaterDates)
      .catch(() => {})
  }

  async function applyToLaterDates(offer: { eventId: string; fields: SeriesEditField[]; dates: SeriesDate[] }) {
    try {
      const count = await applyEditToLaterDates(
        offer.eventId,
        offer.dates.map((d) => d.id),
        offer.fields,
      )
      setSeriesToast(`Updated ${count} later date${count === 1 ? '' : 's'}`)
    } catch {
      setSeriesToast('Couldn’t update the later dates')
    }
  }

  function cancelEditing() {
    setEditing(false)
    setDraft(null)
    setSaveError(null)
  }

  async function save() {
    if (!event || !draft) return
    setSaving(true)
    setSaveError(null)
    try {
      const updated = await updateEvent(event.id, {
        title: draft.title,
        description: draft.description,
        start_date: draft.start_date,
        start_time: draft.start_time,
        end_time: draft.end_time,
        all_day: draft.all_day,
        location_name: draft.location_name,
        address: draft.address,
        source_url: draft.source_url,
        topic: draft.topic,
        image_url: image?.image_url ?? null,
        thumbnail_url: image?.thumbnail_url ?? null,
      })
      const fields = changedSeriesFields(event, updated)
      setEvent(updated)
      setEditing(false)
      setDraft(null)
      if (fields.length > 0 && laterDates.length > 0) setSeriesOffer({ eventId: updated.id, fields, dates: laterDates })
      else setSavedToast(true)
    } catch {
      setSaveError('Could not save changes')
    } finally {
      setSaving(false)
    }
  }

  function toggleInterest() {
    if (!event) return
    if (event.interest_status === 'interested') {
      clearInterest(event)
    } else {
      setInterest(event, 'interested')
    }
  }

  useEffect(() => {
    setEvent(null)
    setError(false)
    setEditing(false)
    setDraft(null)
    fetchEvent(id)
      .then(setEvent)
      .catch(() => setError(true))
  }, [id])

  useEffect(() => {
    setSeries([])
    if (!event?.can_delete) return
    fetchDeletableSeries(event.id)
      .then(setSeries)
      .catch(() => {})
  }, [event?.id, event?.can_delete])

  // Feedback #96's "number of people viewing events."
  useEffect(() => {
    track('event_viewed', { eventId: id }).catch(() => {})
  }, [id])

  return (
    <IonPage>
      <IonHeader>
        <IonToolbar>
          <IonButtons slot="start">
            <IonBackButton defaultHref="/events" />
          </IonButtons>
          <IonTitle>{editing ? 'Edit Event' : (event?.title ?? 'Event')}</IonTitle>
          {event && (
            <IonButtons slot="end">
              {editing ? (
                <>
                  {/* History stays reachable while editing too (feedback
                      #141's own literal ask), but Cancel/Save are edit
                      mode's own active controls, not auxiliary actions —
                      only three buttons here, no clutter to bury. */}
                  <IonButton routerLink={`/events/${event.id}/history`}>
                    <IonIcon slot="icon-only" icon={timeOutline} />
                  </IonButton>
                  <IonButton onClick={cancelEditing} disabled={saving}>
                    <IonIcon slot="icon-only" icon={closeOutline} />
                  </IonButton>
                  <IonButton onClick={save} disabled={saving || uploading || !draft?.title.trim() || !draft?.address.trim()}>
                    {saving ? <IonSpinner name="dots" /> : <IonIcon slot="icon-only" icon={checkmarkOutline} />}
                  </IonButton>
                </>
              ) : (
                <>
                  {/* History/Edit/Delete buried under one overflow menu,
                      same pattern as feedback #95's FeedbackPage.tsx
                      redesign ("gotten kind of ridiculous, take up too much
                      room") — a live screenshot of this same read-mode
                      toolbar (History/Edit/Delete/Star all showing at once)
                      prompted the identical fix here. Star stays directly
                      visible, unlike Feedback's own menu, since it's the
                      one action every member (not just can_edit/can_delete)
                      uses on every visit. */}
                  <IonButton onClick={() => setMenuOpen(true)} aria-label="Actions">
                    <IonIcon slot="icon-only" icon={ellipsisVerticalOutline} />
                  </IonButton>
                  <IonButton disabled={interestPending} onClick={toggleInterest}>
                    <IonIcon
                      slot="icon-only"
                      icon={event.interest_status === 'interested' ? star : starOutline}
                      color={event.interest_status === 'interested' ? 'warning' : undefined}
                    />
                  </IonButton>
                </>
              )}
            </IonButtons>
          )}
        </IonToolbar>
      </IonHeader>
      <IonContent fullscreen className="ion-padding">
        {!event && !error && (
          <div className="coming-soon">
            <IonSpinner name="dots" />
          </div>
        )}
        {error && (
          <div className="coming-soon">
            <p>Couldn't load this event</p>
          </div>
        )}
        {event && (
          <>
            {!editing && !event.image_url && event.submitted_by && (
              <div style={{ display: 'flex', justifyContent: 'center', margin: '8px 0 16px' }}>
                <Avatar url={event.submitted_by.avatar_url} name={event.submitted_by.name} size={120} />
              </div>
            )}
            {/* Feedback #141: inline WYSIWYG editing — the same EventBody
                that renders the read-only page also renders the editable
                one, one field at a time swapped in place (see EventBody.tsx
                and edit-history/InlineField.tsx) — not a separate form
                screen, and not a different component tree, so entering/
                leaving edit mode never remounts the page or resets scroll.
                Feedback #171: EventPostView (EventBody plus the Add to
                Calendar/View source buttons below) is the same shared
                component Pipeline Review's own candidate preview renders,
                so a fix or a new button added here can't silently stop
                short of that page again. */}
            <EventPostView
              event={event}
              showTitle={false}
              calendarUrl={window.location.href}
              editing={editing}
              draft={draft ?? undefined}
              onFieldChange={(key, value) => setDraft((d) => (d ? { ...d, [key]: value } : d))}
              imageEditor={
                <InlineImageEditor thumbnailUrl={image?.thumbnail_url ?? null} uploading={uploading} fileInputRef={fileInputRef} onAttach={attach} />
              }
              slots={{
                afterWhen: !editing ? (
                  <>
                    <WeatherLine timing={{ starts_at: event.starts_at, ends_at: event.ends_at, all_day: event.all_day, date: localTiming(event).date }} />
                    {event.submitted_by && <p style={{ ...factLineStyle, color: 'var(--ion-color-medium)' }}>Posted by {event.submitted_by.name}</p>}
                    {event.interested_count > 0 && (
                      <InterestedBadge eventId={event.id} count={event.interested_count} people={event.interested_people} emphasized />
                    )}
                  </>
                ) : undefined,
              }}
            />
            {saveError && (
              <p style={{ ...factLineStyle, color: 'var(--ion-color-danger)' }}>{saveError}</p>
            )}
            {!editing && <CommentsSection eventId={event.id} />}
          </>
        )}
      </IonContent>
      {event && (
        <RetryNoteModal
          eventId={event.id}
          isOpen={retryOpen}
          onClose={() => setRetryOpen(false)}
          onChanged={() => {
            fetchEvent(event.id)
              .then(setEvent)
              .catch(() => {})
          }}
          onSplit={() => history.push('/events')}
        />
      )}
      <IonToast isOpen={savedToast} onDidDismiss={() => setSavedToast(false)} message="Saved" duration={1500} />
      <IonToast isOpen={seriesToast !== null} onDidDismiss={() => setSeriesToast(null)} message={seriesToast ?? ''} duration={2000} />
      {/* Mounted unconditionally (see the action sheet below): offered after a
          save that changed something its later dates could share. */}
      <IonAlert
        isOpen={seriesOffer !== null}
        header="Apply to the later dates too?"
        message={
          seriesOffer
            ? `Saved. Change the ${describeSeriesFields(seriesOffer.fields)} on the ${seriesOffer.dates.length} later date${seriesOffer.dates.length === 1 ? '' : 's'} in this series too? (${seriesOffer.dates
                .map((d) => new Date(`${localTiming({ ...d, start_time: null }).date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
                .join(', ')})`
            : ''
        }
        buttons={[
          { text: 'Just this date', role: 'cancel' },
          {
            text: seriesOffer && seriesOffer.dates.length > 1 ? `Apply to all ${seriesOffer.dates.length}` : 'Apply',
            handler: () => {
              if (seriesOffer) void applyToLaterDates(seriesOffer)
            },
          },
        ]}
        onDidDismiss={() => setSeriesOffer(null)}
      />
      {/* Unconditionally mounted, buttons computed fresh each render — same
          fix as FeedbackPage.tsx's own documented feedback #142 gotcha: an
          IonActionSheet nested inside a conditional branch that can
          unmount mid-open never gets to run its real dismiss lifecycle,
          leaving menuOpen stuck true and popping back open uninvited. */}
      <IonActionSheet
        isOpen={menuOpen}
        onDidDismiss={() => setMenuOpen(false)}
        buttons={(
          [
            event && { text: 'History', icon: timeOutline, handler: () => history.push(`/events/${event.id}/history`) },
            // Shown to visitors too (feedback #175: every button visible, the
            // ones needing an account send you to sign in) — for a member
            // `can_edit` is always true.
            (event?.can_edit || !user) && {
              text: 'Edit',
              icon: createOutline,
              handler: () => requireLogin('Sign in to edit this event') && startEditing(),
            },
            // Feedback #186: the Add Event screen's "Retry with note", for a
            // posted event — any member, like Edit.
            (event?.can_edit || !user) && {
              text: 'Retry with note',
              icon: refreshOutline,
              handler: () => requireLogin('Sign in to update this event') && setRetryOpen(true),
            },
            event?.can_delete && { text: 'Delete', icon: trashOutline, role: 'destructive' as const, handler: remove },
            event?.can_delete && series.length > 1 && {
              text: `Delete series (${series.length} dates)`,
              icon: layersOutline,
              role: 'destructive' as const,
              handler: removeSeries,
            },
            { text: 'Cancel', icon: closeOutline, role: 'cancel' as const },
          ] as ({ text: string; icon: string; role?: 'destructive' | 'cancel'; handler?: () => void } | false | null)[]
        ).filter((b): b is { text: string; icon: string; role?: 'destructive' | 'cancel'; handler?: () => void } => !!b)}
      />
    </IonPage>
  )
}
