# Tracker

A member's private list of goals. Every goal has a title, a description, a
**key action** that turns it red when there's something to do today, and a
**score** from 0 to 100% toward its goal over the last 8 weeks (or since it
started), which builds up over time and can't be fixed on any one day. Built 2026-10-26; past entries and project logs
2026-10-29 (feedback #187, #188); reworked into typed goals 2026-11-05
(feedback #189).

- Page: `web/public/labs/tracker/index.html` (served at `/labs/tracker/`)
- Server: `api/src/labs/tracker/` (`lab.ts` routes, `db.ts` tables)
- Data: schema `lab_tracker` (tables `tracker_items`, `tracker_entries`,
  `tracker_once`)
- Two tabs: **Repeating** (everything below unless it says otherwise) and
  **One-time**

## One-time goals

(2026-12-29, Ben: "a new section of the tracker with these one time goals.
Different tab".) A plain checklist in its own table, in the order added: a
title, an optional note (shown small under the title), and a check. Never red,
no question, score or streak. Checking one records today as its day and moves
it to a folded "Done (N)" section; unchecking it there brings it back. Tapping
the title opens its title, note and Delete. The header + adds one to whichever
tab is showing. The tab is in the URL (`#one-time`), so a reload stays on it.

## The parts of a goal

(2026-11-16, Ben: "anything that should be a setting available to every
different type is actually available to every different type", in sub-menus.)
Every goal is made of the same parts, and each is a sub-menu under Settings:

- **When it asks** (the goal's `type`; on the page, the only thing in the
  `TYPES` table; on the server, `parseSettings` and the entry rules in
  `POST /items/:id/entries`):
  - **When nothing's planned** (`plan`, e.g. see friends, date with Anna): red
    until the next one is on the calendar (an entry dated today or later).
    There's only ever one future plan: the server makes a date after today
    replace it (the old one stays as a soft-deleted row). Today or earlier is
    just logged and leaves the plan alone.
  - **After some days without it** (`progress`, e.g. a project): red once the
    last entry is more than N days old, or there's none (`stale_days`, default
    14). Yes only. Entries are today or earlier.
  - **Every day, or on set days** (`checkin`, e.g. no drinking on Sundays and
    Mondays; work on projects 5 days a week): each chosen weekday (`weekdays`)
    is answered Yes or No (stored kept / missed). Red until the most recent
    chosen day is answered, the only day it asks about (2026-11-09, Ben).
    Today is never asked about and never turns it red; it's at the top of
    History to answer early (2026-11-19, Ben), and counts in the score only
    once answered. Older blanks don't turn it red (2026-11-08, Ben). One record per day: a new one replaces it, and
    tapping the chosen answer again clears it. The old "some days a week" type
    (`weekly`, 2026-11-09) is this on every day with a goal under 7; existing
    ones were converted 2026-11-16.
  - **Every few hours** (`often`, e.g. did I think to yes and?): answered Yes
    or No any time, as often as wanted. Red once the last answer of either kind
    is N hours old (`every_hours`, default 6), overnight too. Up to 168 hours, which reads as "every week" / "… in the last week?"
    (2026-11-16: Playdate for Sebron, asked once a week whether he had a
    playdate with somebody besides Andrew).
  Switching it keeps the goal and the history (see the API for how entries
  carry over) and asks first when entries would change.
- **Goal** (any type): `target_count` a week, every 2 weeks, every 4 weeks or
  a year (`target_period_days` 7 / 14 / 28 / 365; a year added 2026-11-16,
  Ben: Fun trip is "twice a year"): "5 days a week", "1 time every 4 weeks",
  "10 Yes answers a week", "2 times a year". A check-in can't aim for more days than it
  asks about; one that aims for every chosen day keeps doing so when its days
  change. A new goal's default: 1 a week, a check-in's every chosen day, every
  few hours 10 a week.
- **Question**: the words the question starts with, in place of the title.
- **Notes**: whether Yes / No open the optional note dialog (only the answers
  the type has).
- **Title**.

### The score

One function for every type (`scoreOf`). What counts: a plan's or progress
goal's dates (one per day), a check-in's Yes days on its chosen days, every
Yes to an every-few-hours goal. It's counted in **calendar periods**
(2026-11-19, Ben: the bar should be "the number of weeks that have passed",
this week a partial one "filled in on that weekly basis"): a week is Sunday to
Saturday, 2 and 4 weeks are fixed runs of those weeks (counted from Sunday
1970-01-04), a year is January to December. The current period runs to today
(yesterday for a check-in), and the periods before it go back 8 weeks (a
yearly goal: this year and last) **or to when the goal started, whichever is
shorter** (2026-11-16, Ben: so a new goal doesn't "start kind of automatically
on a bad foot"); started = the day it was created, or its first entry if that's
earlier. Each period counts up to the goal, so a big one can't make up for a
thin one. A period only partly counted (this one so far, or the one the goal
started in) aims for its share of the goal by days (a check-in: by its chosen
days), rounded, and counts in full if it reached more; one whose share rounds
to 0 is left out. Score = counted ÷ aimed for. Nothing to score yet while
that's 0. Example: 5 days a week, started Sat Nov 7, on Thu Nov 19: Nov 7
(aims 1), Nov 8–14 (aims 5), Nov 15–18 so far (4 days, aims 3).

The bar draws exactly what the percent counts (2026-11-17, Ben: the bars should
"match the percent seen in the donut"): one group per period, as wide as its
aim, with a segment per Yes/time aimed for, green for each reached (past 40
segments in all, each group is one bar filled by reached ÷ aimed for). A
check-in that aims for every chosen day shows its days instead, still grouped
by week (green Yes, red No, gray blank), which is the same count. Under the
bar, a few words on the cadence: "10× a week", "5 days a week", "Every Sun,
Mon", "2× a year"; tapping the bar still gives the full explanation. A
check-in's History lists its days back 8 weeks or to when it started.

### The streak

(2026-12-14, Ben.) How many times in a row the goal was met, counting back
from now (`streakOf`, sharing the score's period walk `periodsOf`, but going
back to when the goal started rather than 8 weeks). A check-in that aims for
every chosen day counts days (Yes in a row; a No or an older blank ends it);
every other goal counts periods that reached their aim. The one still open
(this period not yet met, or the day being asked about) doesn't break it.

It's drawn next to the ring as a square of dots, the same size for every goal
(`streakSquare`). The square holds the score's 8 weeks in the streak's units:
8 dots for a weekly goal, 56 for every day, 16 for two days a week, 4 for every
2 weeks, 2 for a yearly goal. Each row is a week (2026-12-27, Ben): 7 across
for every day, 5 for weekdays, 2 for two days a week; a goal counted in
periods puts 4 weeks in a row (4 weekly dots, 2 two-week ones, 1 four-week
one), and a yearly goal's 2 dots share one row. Dots fill bottom-up, so how full the square is
shows the streak against 8 weeks; past that it's simply full. Same blue as the
ring; the exact count is its label (hover / screen reader).

### Yellow

(2026-12-14, Ben: a weekly playdate on day 4 of the week that hasn't happened
yet.) A goal that isn't red, isn't a check-in, is more than halfway through
its current period (day 4 of a Sunday–Saturday week) and hasn't reached its
goal for that period yet (`isBehind`). A plan dated later inside the period
counts as done. A goal that started inside the period aims for its share by
days, like the score. An every-few-hours goal answered No since it turned
yellow isn't yellow again until the next period (2026-12-27, Ben: "I have said
no… It's answered"). Shown as a yellow bar and title; nothing else on the
card changes.

## Behavior

- Members only: needs a normal, approved Bulbord sign-in. Every query is
  scoped to the signed-in member; another member's ids answer 404, and a
  signed-out request answers 401 (the page then says "Sign in to Bulbord to
  use the tracker").
- First visit seeds four plan-ahead goals: Date with Anna, Playdate for
  Sebrin, Fun trip, Hang with a friend. The header + adds a goal (title,
  description, when it asks and its setting, the goal) at the top of the list.
- The list is one line per goal (2026-11-05, Ben: "basically one line"): a
  red, yellow or green bar, the title, the streak square, and the score as a ring, filled to the percent
  in one neutral blue (red and green only ever mean the status).
- Tapping a goal's line expands that card in place (one at a time), the line
  staying on top as its header; tapping it again folds it back. Its order holds
  still while it's open. The details, reworked 2026-11-08 (Ben: "pretty clunky",
  "happy experience when I click in"), show only what's needed:
  - The description, if any.
  - The question, only while the goal is red: a tinted box with one question
    and its answer buttons, nothing else (2026-11-10, Ben: "a simple question…
    a yes or a no"). Answering turns the goal green, the box goes away, and the
    answer lives in History (Ben: "the ability to answer should go away. It
    should become buried in the history"). The questions: day-by-day goals ask
    about their most recent day ("Did I work on projects yesterday?" Yes / No);
    every few hours "… in the last 6 hours?" Yes / No; progress "… today?" Yes,
    with "Last done 9 days ago" under it; a plan "When's the next one?" with
    Pick a date.
  - Yes always opens a bare note dialog first (2026-11-10, Ben: "very spare"):
    one box with "Describe this (optional)" as its placeholder and one button,
    Skip while it's empty and Enter once there's text (the Enter key works too;
    Escape or tapping outside skips). It's recorded either way, with the note if
    any. No records at once. The dialog is a per-goal setting, "Ask for a note
    after Yes" (`ask_note`, on by default; 2026-11-13, Ben turned it off for
    Healthy eating and yes-and); off, Yes records straight away. A second
    setting, "Ask for a note after No" (`ask_note_no`, off by default;
    2026-11-15, Ben turned it on for Healthy eating: "not when I say yes"),
    opens the same dialog after No.
  - Answering the question folds the card back to its one line (2026-11-13,
    Ben: it should "shrink back down again"). Answers in History don't.
  - The score's marks, one per period or day, oldest to newest (kept green,
    missed red, blank gray), with no text above them (2026-11-13, Ben:
    "unnecessary and complicated"). Tapping the bar unfolds how this goal's
    score is kept, in words with its current numbers. The percent is the ring
    above, so it isn't repeated.
  - History, folded away as "History (N)". A plan's entries have a
    tap-to-edit date and note and a small ✕, and an "Add a past date"; its
    upcoming one is at the top. A day-by-day goal lists every day with its
    Yes / No (the day being asked about included, 2026-12-14) (tap the chosen one again to clear it) and note. Every few hours
    and progress list one row per period of the goal (a week, Sunday to
    Saturday, for "a week"), newest first, back to when it started, answered
    or not, each with its answers (date, time for every few hours, note, ✕)
    and Yes / No (progress: Yes) to add one dated that period's last day
    (today for this one) (2026-11-19, Ben: a week without an answer couldn't
    be filled in; Weekly house project "should be updated to the new
    format"). Plan stays a list of dates (Ben: "Plan ahead can stay the
    same").
  - While green, a goal that can be answered more than once (every few hours;
    after some days, if not done today) still shows its question, untinted, to
    add another (2026-11-19, Ben: "I should be able to add an extra one"); its
    `again(goal)` in `TYPES`. Notes on History's Yes / No answers can be added
    or edited by tapping, on every type.
  - Settings, folded away behind a gear at the bottom (2026-11-10, Ben: the
    numbers "should be buried under a Settings gear"). Opened, it's a list of
    sub-menus, each row showing its current value with a chevron (2026-11-16,
    Ben: "the settings has kind of sub menus"): Title, Description (optional,
    any type: "Current projects: …"), When it asks, Goal,
    Question, Notes (not on a plan, which has no Yes / No), then Delete goal as
    a quiet link. Tapping a row opens it in place, with "‹ Settings" to go back.
    Each saves as soon as it changes; an invalid value says why and goes back.
    It folds again when the card closes. There's no Edit goal (2026-11-08,
    Ben): the description is tap-to-edit, and holding the title line edits the
    title (also under Settings › Title).

## One card for every type

(2026-11-10, Ben: "the same code component and design components should be
shared between these cards with settings that impact how they behave… they
should be consistent unless they have some sort of unique customization, and
those unique customizations should appear in the settings.") After the
question was simplified on one type and missed on the others:

- Every card is drawn by the same code (`goalDetails`): description, the
  question (`statusBox`, shown only while red), score, history, Settings. Every
  answer button is `answerButtons`, which is the only place Yes opens the note
  dialog.
- A type in `TYPES` never draws its own status box or buttons. It describes its
  question as data, `ask(goal)` (`stem`, `ending`, `answers: yesno | yes | date`,
  `note`, `answer`), plus what turns it red, its own setting, what its goal
  counts (`unit`) and its history rows. The score, the goal and the notes are
  shared by every type. A change to how cards look or behave goes in the shared code and
  reaches every type; a type differs only through `ask` or a setting.
- Anything one goal does differently from the rest of its type is a setting
  stored on the goal (like `question`), under the gear: there if someone drills
  in, usually set by Claude.

- Red and the score are derived on the page in the viewer's time zone, which
  sends its `today` with each new entry so the server's date rules match.
- Order (2026-11-19, Ben; yellow added 2026-12-14): red first, then yellow, then green; within each, lowest score
  first (nothing to score yet at the top of its group), then alphabetically.
  There's no intro text above the list.
- Dates in lists include the year when it isn't this one.

## API

All under `/labs/tracker` on the API, bearer token as for Bulbord.

- `GET /items`: the member's goals, each `{id, name, description, question,
  ask_note, ask_note_no, type: 'plan' | 'progress' | 'checkin' | 'often',
  stale_days, weekdays, every_hours, target_count, target_period_days,
  created_at, entries}` (only the type's own setting is set; `weekdays` is
  `[0, 1]`, 0 = Sunday). `entries` (`{id, date, at, note, outcome}`) are every
  live entry, newest date first. Seeds the defaults if the member never had any
  goal.
- `POST /items` `{name, description?, question?, ask_note?, ask_note_no?,
  type?, stale_days? | weekdays? | every_hours?, target_count?,
  target_period_days?}` (title ≤80 chars, description ≤500, question ≤120 (''
  = the title), days 1–3650, at least one weekday (required for a check-in),
  1–168 hours, goal 1–365 per 7 / 14 / 28 / 365 days, a check-in's lowered to at most
  its days). `PATCH /items/:id` takes the same fields, a
  new `type` included: the new type's setting is given or defaulted (a
  check-in needs `weekdays`), the old type's is cleared, the goal is kept
  (fitted to a check-in's days), and entries carry
  over (to a Yes / No type, a plain date becomes a Yes; to plan or progress, a
  No is soft-deleted and a Yes becomes a plain date; leaving plan, the upcoming
  plan, dated after `today` (optional), is soft-deleted). `DELETE /items/:id` (soft delete).
- `POST /items/:id/entries` `{date: "YYYY-MM-DD", note?, outcome?, today?}`
  (note ≤200 chars; `outcome` `'kept' | 'missed'`, check-in and every-few-hours only; `today`
  defaults to the server's UTC date). Rules per type as above.
  `PATCH /entries/:id` `{date?, note?, today?}` edits a plan or progress entry
  under the same date rules. `DELETE /entries/:id` (soft delete).
- `GET /once`, `POST /once` `{name, description?, done?, done_on?}`,
  `PATCH /once/:id` (same fields), `DELETE /once/:id` (soft): the one-time
  goals, each `{id, name, description, done, done_on, created_at}`. `done_on`
  only goes with `done`; done without it means the day isn't known.
- Tested in `api/src/labs/tracker/lab.test.ts` (real Postgres).

## Data

`tracker_items` (id, user_id, name, description, question, ask_note,
ask_note_no, kind = the goal type, stale_days, weekdays as `"0,1"`,
every_hours, target_count, target_period_days, position, timestamps,
deleted_at) and `tracker_entries` (id, item_id → tracker_items, user_id,
date, note, outcome, timestamps, deleted_at), created by `db.ts`'s idempotent
DDL. Entries are soft-deleted only, which is the lab's history.

2026-11-05 (#189): "next one" items became plan-ahead goals (every week); each
project of a log became its own progress goal with the log's days, and the
emptied logs were deleted (no member had a log in production). `parent_id` is
left in the table, unused.

2026-11-16: every goal got a goal (`target_count`, `target_period_days`) from
its old setting: a plan's `period_days` became 1 per that many days, progress 1
a week, a check-in every chosen day, every few hours its `times_per_week`; a
`weekly` goal became a check-in on every day aiming for its `days_per_week`.
`period_days`, `days_per_week` and `times_per_week` are left in the table,
unused.

2026-10-27: moved from the shared `labs` schema (used by Bulbord's own login)
to `lab_tracker`, owned by the lab's own login, when labs got their own
database logins.
