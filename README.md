# Will Do It

A calm, visual productivity app built with Next.js, Supabase, and Vercel.

Cards live under **Streams** in a flexible matrix view (Streams as rows, statuses as columns).

## Features (MVP)
- Streams with Work/Personal areas
- Rich status workflow (including split backlogs)
- Drag & drop between streams and statuses
- Smart recurring tasks (with stacking control)
- Time-sensitive reminders + auto-promotion
- Full history in Archive
- Install on a mobile home screen with a dedicated app icon and standalone window

## Getting Started

1. Copy `.env.example` to `.env.local` and fill in your Supabase credentials.
2. Run the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Testing mobile locally

You do not need to merge to main to review mobile changes.

- Start `npm run dev`, open `http://localhost:3000`, sign in, then open Chrome DevTools and toggle the device toolbar with **Ctrl+Shift+M** (Mac: **Cmd+Shift+M**). Choose a phone preset and refresh to simulate touch input. Try widths of 360px and 412px, both themes, and landscape. [Chrome device-mode guide](https://developer.chrome.com/docs/devtools/device-mode).
- For your actual phone, run `npm run dev -- --hostname 0.0.0.0` and open `http://YOUR-COMPUTER-LAN-IP:3000` on the same Wi-Fi. Allow the port through your local firewall if needed. WSL may require Windows networking/port forwarding.
- The app requests magic links back to the address you opened. Add `http://localhost:3000/` and, for phone testing, the exact LAN URL to **Supabase → Authentication → URL Configuration → Redirect URLs** if they are not already allowed. Keep the production Site URL. Open the link in the same browser/device that requested it. [Supabase redirect configuration](https://supabase.com/docs/guides/auth/redirect-urls).

Local development uses the Supabase project in `.env.local`; edits affect that project's data. LAN HTTP is suitable for layout testing, while installed PWA/service-worker behavior needs trusted HTTPS on the phone. Device emulation does not reproduce the native keyboard or OS installation UI.

Below 768px, the workspace defaults to **By status**, with **By stream** and **Board** available from the layout selector. Layout preference is saved per account and does not change the desktop board. Filters apply in every layout. Tap a list card to reveal Edit, Move, Complete, and Advance; Move offers all statuses and active streams (plus the card's current stream). Use Edit for notes, dates, prerequisites, and recurrence settings.

Run `npm run build` then `npx playwright test --config tests/browser/playwright.config.mjs mobile-layouts` for the mobile layout checks. These use production assets and intercepted Supabase traffic, with no live account writes.

## Database migrations and recurrence

For a fresh database, run `supabase/schema.sql`, then apply the SQL files in
`supabase/migrations/` in filename order. For an existing database, apply only
migrations that have not yet been run.

**Apply all pending migrations before deploying this app version.** After
`202610140001_recurrence_idempotency.sql`, the migrations are:

1. `202610140002_recurrence_safety.sql` — safe promotion, reopening guards, and atomic stream deletion/rehome.
2. `202610140003_recurrence_lifecycle.sql` — atomic card/stream edits, per-source closure choices, source movement, and calendar scheduling.
3. `202610140004_ordinary_card_promotion.sql` — overdue catch-up for ordinary due dates and reminders.
4. `202610140005_edit_recurrence.sql` — recurrence editing, pending-card rescheduling, schedule revisions, and automatic-promotion provenance.
5. `202610140006_recurrence_edit_cursor.sql` — preserve the generation boundary during pattern edits when no pending occurrence exists. If 001–005 are already applied, only run 006.

Migrations preserve existing cards, including duplicate history.
`supabase/audit_recurrence_duplicates.sql` provides read-only queries for reviewing
existing copies. Refresh older open app tabs after deploying the matching UI.

Apply `202610180001_remove_review_status.sql` before deploying the UI without
Review. It moves any remaining Review cards to In Progress, invalidates private
Undo snapshots containing Review, and removes Review from the allowed statuses.
Old app windows attempting to use Review must refresh. Advancing In Progress
now completes the card through the normal completion and Undo path.

Apply `202610180002_stream_ownership.sql` before deploying the account-isolation
changes. It requires cards and recurrence sources to reference streams belonging
to the same user, including direct Data API writes. It stops without changing
data if existing links cross accounts; repair those links explicitly before
retrying. Sign-out in another tab clears private pages and drafts; switching
accounts reloads those pages for the new account. Routine token refreshes keep
the current workspace and drafts intact.

Generation is serialized per source and keyed by an immutable schedule revision and occurrence date.
Non-stacking sources keep one pending instance; stacking sources catch up distinct
missed dates and keep one future instance (at most 1000 dates per refresh).
New sources use their creator's timezone; legacy sources pin it on first
generation so devices in different timezones agree. Direct inserts from older
clients also acquire the source lock and receive an occurrence key.

Apply `20261218024046_recurrence_modes.sql` after `20261217173948_calendar_rollover.sql`
and before deploying the new Add Card and Edit Recurrence forms. The **Repeat based on**
selector controls when the next occurrence starts.

- **Calendar schedule** is the default for daily, weekly and once-a-month repeats.
  Choose one or more weekdays or a month day where applicable. Every N days
  can also follow the calendar, counting from the scheduled date. Stacking is optional.
- **Last completion** is the default for Every N days and non-stacking intervals
  of two or more months. One card remains pending,
  even when overdue. Completing or canceling it starts the full interval in the
  source timezone. Weeks count seven calendar days each. Months clamp to the last
  valid day. Stacking is disabled, and weekday and month-day choices are hidden.
  Switching to this mode recalculates the pending slot from the latest completion
  or cancellation, preserving local times and reminder offsets. Without history,
  the first due date stays in place. Resolve extra pending cards before switching.

The optional **First due date & reminder** section sets dates for the first card.
Leaving it blank starts an interval today or uses the next matching calendar day.
A Friday first date does not select Fridays. For a 30-day repeat, Last completion
counts from the day you finish or cancel the card. Calendar schedule counts from
the scheduled Friday. Explicit mode, month-day and stacking choices take priority
over suggested defaults.

Existing schedules keep their previous behavior until edited. A null `repeat_mode`
uses the legacy rules. Stacking, daily, and pinned weekly/monthly sources follow
the calendar. Other unpinned sources count from completion or cancellation.
No existing cards are rescheduled by the modes migration.

For non-stacking calendar schedules, the next scheduled day
moves the previous unfinished card to Canceled and creates one current card.
Until then the previous card can still be overdue. Catch-up records each missed
slot, up to 1000 per pass. The scheduled day identifies the missed occurrence.
The cancellation timestamp records when generation processed it. A stopped
source, a closed stream or an end date preventing the next occurrence leaves
the last card intact. Generation runs on load, on the first visible online refresh
after a source's day changes, and during push processing for subscribed accounts.

The earlier calendar rollover migration repairs active, single pending successors matching the old elapsed
calculation. It keeps card IDs, occurrence keys, local times and reminder offsets.
It skips manual due-day overrides, ambiguous duplicates and edited schedule
revisions. Archived rows are unchanged.

Dated unfinished cards offer **Bump** beside their due badge on desktop, or in the
selected card’s actions on mobile. Choose 1 day/week/month or a custom amount
(1–3650). The bump starts from the due date, or today if overdue, preserves local
time, and clamps months to the last valid day. It returns the card to Backlog
(or its known Priority Backlog origin). Any reminder shifts with the due date;
if it would still be today or earlier, it moves to the new due time. The card
returns to Waiting on its new due/reminder day. An eight-second Undo is available.

Bumping changes only this occurrence. Non-stacking recurrences retain one pending
card through the deferred due day unless completed or canceled. Stacking keeps its source calendar, even if
another occurrence has the same due day. Occurrence identities, reserved schedule
slots, source patterns, and history stay intact. Apply
`supabase/migrations/20261108174108_bump_card.sql` before deploying the bump UI.

Future instances enter Backlog; occurrences due today or earlier enter Waiting.
Undated initial daily/every-N-days occurrences start today; weekly/monthly ones
start on the next matching day, including today. Explicit initial due dates are
preserved. Existing undated pending occurrences are scheduled from source creation.
Both recurring and ordinary backlog cards promote to Waiting when either their
due day or reminder day is today or earlier. Processing runs on load/refresh and
after card creation, edits, and drag/status changes. Visible online workspaces
also check freshly loaded cards on focus, reconnect, page restore and each minute.
When a backlog card qualifies, the database checks the current status and dates
and the workspace rereads the saved cards before rendering. Background processing
pauses for the eight-second Undo window and for eight seconds after restoring a card.
Future and undated cards stay
put, as do cards outside Backlog and Priority Backlog. Promotion is day-based,
not scheduled to an exact clock time. Reopening an old non-stacking occurrence is
blocked while another is pending.

Closing a stream offers a separate move-or-stop choice for every source that can
still generate. Moving a recurrence also moves all pending siblings. Archived
occurrences retain their stored history but display under the current source
stream, grouped by source ID. In both All and Archive, recurring Complete and
Canceled histories collapse into compact title-and-count rows. Expand a group to
view and edit individual cards, newest completion first. This applies to both
stacking modes; ordinary cards remain individual. All and Archive share a **Completed/canceled** period dropdown that defaults to
Past week, with Past month, Past 3 months, Past year, and All time available.
It filters completion/cancellation dates while keeping active cards visible. The
selection is remembered per user, including existing saved periods. Legacy records
without completion dates remain available in All time.

Click a card's recurrence icon, or **Edit recurrence** in its card editor, to edit
the source title, stream, frequency, interval, weekdays/monthly day, stacking,
end date, and whether generation is enabled. Source settings are loaded fresh
and stale saves are rejected. Saving refreshes generation and promotion.
Title and pattern edits update pending cards while preserving completed/canceled
rows and occurrence identities. Monthly date changes reschedule within each
pending month when allowed by the interval; other pattern changes assign pending
cards distinct dates in order. Reminder offsets and local times follow the new
due dates. Automatically promoted Waiting cards return to their original backlog
status when both new dates are in the future; manual or legacy/unknown Waiting
cards retain their status, as do Research and In Progress cards.
Turning off stacking requires completing/canceling extra pending occurrences.
Stopping or setting an end date retains existing cards and limits new generation.

Run `npm test` for isolated PostgreSQL, component, and handler regression tests. These use PGlite and do
not connect to Supabase or modify application data. PGlite serializes submitted
queries; production multi-connection exclusion relies on PostgreSQL row locks
and the unique occurrence index.

## Project Context
See `AGENTS.md` for full decisions, data model, and contribution guidelines.

## Deployment workflow

Vercel automatically deploys only `main` to production. Feature branches and PRs
do not create preview deployments; `vercel.json` disables all branches with `**`
and explicitly enables `main`. Keep using feature branches, local checks, and PRs
before merging. Existing failed previews remain in Vercel history. Manual CLI
deployments are unaffected. To restore automatic previews later, remove the
`git.deploymentEnabled` restriction after configuring a separate test backend.

## Tech
- Next.js (App Router)
- Supabase (Auth + Postgres + RLS)
- Tailwind + calm design system
- @dnd-kit for the matrix

Core CRUD, authentication, recurrence generation, and archive history persist in Supabase. Mobile installation is supported; push notifications have an opt-in implementation pending deployment; offline workspace editing remains future work.

### Install on your phone

Use the deployed HTTPS site (Vercel provides HTTPS):

- **iPhone/iPad:** Open in Safari, tap **Share → Add to Home Screen**, keep **Open as Web App** enabled if offered, then tap **Add**.
- **Android:** Open in Chrome and choose **Install app** or **Add to Home screen** from the browser menu. Wording varies by browser/device.

Launch **Will Do It** from its home-screen icon to open it in its own window.
Install icons use the favicon’s checkmark shapes in dark-mode green (`#00C177`)
on the dark canvas (`#17171a`), including Android maskable and Apple touch icons.
Push notifications use the same full-color icon and a separate transparent
checkmark badge (Android controls its monochrome color). To regenerate the icons
from `app/icon.svg`, run `node scripts/generate-pwa-icons.mjs`. The favicon stays
unchanged. After deployment, close all app windows to let the updated service
worker activate. Installed launcher icons may take time to refresh; reinstall
the PWA if Android continues to show the previous icon.

After a successful online workspace load, cards and stream notes are saved on this
device for **read-only offline viewing**, including after an accidental refresh or
reopening the installed app without service. The offline view shows its last-saved
time and offers Active/Backlog/All/Archive, area/history filters, Hide recurring,
search, and expandable card/stream notes. It displays the last successful load;
recurrence generation and automatic status changes need a connection. Changes
are disabled offline and are not queued. Losing connectivity while an app page is
open covers it with the saved view; reconnecting restores that page and its drafts.
The offline view's **Reconnect** link opens the live workspace.

The snapshot lives in browser local storage, includes card titles and notes, and
is replaced after each successful workspace refresh. It belongs to the current
account and clears on sign-out or account change. Browser storage cleanup can
remove it. If storage is unavailable/full, the online workspace shows a warning;
without a valid snapshot, offline navigation shows a reconnect screen. Load the
workspace online before a flight, and check that the offline view is available.

Only the self-contained public offline viewer is cached by the service worker;
authenticated pages, API responses, writes, and Next router payloads are never
cached by it. No auth tokens are included in the snapshot. Service workers run
only in production builds. Updates take effect after
existing app windows close and the app is reopened, without reloading open edits.
Installation does not enable background recurrence processing or push reminders;
generation/promotion still runs when the workspace loads or after mutations.

Run `npm run build` then `npm run test:pwa` for production-server checks of the
manifest, icon sizes, Chromium installability, worker headers, offline fallback,
and reconnect behavior. Localhost is allowed for these checks; a phone accessing
a LAN IP needs trusted HTTPS. Also verify installation, launch, and magic-link
sign-in on real iOS and Android devices: browser automation does not exercise the
OS installation UI, and email links may open in the browser rather than the
installed window. Signing in before adding the app to the home screen is a useful
first check; session sharing depends on the platform.

### Dropdown browser checks

After installing dependencies, install test browsers with `npx playwright install chromium firefox`.
Run `npm run build` followed by `npm run test:dropdowns` (or build with `npm run build -- --webpack` to verify that pipeline).
The checks serve the actual production HTML, JavaScript, and CSS from `.next`, mock all Supabase requests, and verify dropdown sizes, surfaces, fonts, viewport bounds, touch targets, and selection in desktop/mobile layouts and both themes. Use the same public Supabase environment values for the build and browser tests; `.env.local` is loaded when needed. Screenshots are saved under `test-results/`.

### Card form redesign migration

Apply `supabase/migrations/202610150002_card_creation_notes.sql` before deploying the card form redesign. It adds `create_recurring_card_with_notes` for atomic creation with notes and preserves the original creation RPC for existing clients. Notes belong to the initial occurrence; future occurrences do not inherit them.

### Card prerequisites

Apply `supabase/migrations/202610150003_card_prerequisites.sql` before deploying this version. Add or edit a card and expand **Prerequisite** to search cards by title or stream, then select one prerequisite. Choose **No prerequisite** to remove it.

Unfinished cards have a softened title and a muted red “Blocked by” label (with separate shades for light and dark themes) until their prerequisite is Complete. Canceled prerequisites still block. This indicator is advisory; movement and completion remain available. Links use the full workspace regardless of view filters. A recurring card’s link belongs to that occurrence only. Circular links are rejected. Referenced cards cannot be deleted until their incoming links are removed.

### Persistent stream ordering

Apply `supabase/migrations/202610210002_stream_order.sql` before deploying this UI.
It adds an account-owned order row, atomic relative-move/reset RPCs, a creation
trigger, and Realtime publication membership when the publication exists. It is
safe to reapply and does not modify cards, stream titles, or history.

Drag the non-text background around a stream title on the board, mobile **By stream**,
or the Streams directory. Title text retains its edit/disclosure action and uses
the full available width; there is no visible handle.
For keyboard use, focus the reorder area, press Space, use Up/Down, and press Space to
save (Escape cancels). Uncategorized stays pinned last. The first move switches
from alphabetical to custom order; **Reset stream order to alphabetical** on the
Streams page restores
the default. New streams append above Uncategorized in custom mode; renaming
keeps their place. Directory sections retain Active/Complete/Canceled grouping;
stream dropdowns stay alphabetical. Filters share one underlying account order.

Persistence uses the existing Supabase database and installed dnd-kit packages.
One Realtime subscription per open workspace/directory receives order changes;
focus, visibility, and reconnect refreshes provide recovery without polling.
No additional paid service or dependency is required. Order saves require internet.

Run `npm test` for ordering, ownership, synchronization, and rollback tests. After
`npm run build`, run `npx playwright test --config tests/browser/playwright.config.mjs streams.spec.mjs drag-targets.spec.mjs`
for production-asset keyboard, mouse/touch, cross-device, reset, and card-drag
regressions. Browser requests are intercepted; these tests do not write live data.

### Push notifications

Per-device push reminders and exact-time background delivery are implemented but require server setup. See [Push notification setup](docs/push-notifications.md) for migration, VAPID secrets, Supabase function/scheduler deployment, and phone validation.

### Plain recurring titles

Apply `supabase/migrations/20261106200852_plain_recurring_titles.sql` before deploying.
Newly generated occurrences use the source title without date/week/month suffixes.
Source title or pattern edits also use plain titles when updating pending cards.
The migration does not rewrite existing titles or historical card data.
Overdue badges include the due date; expanded recurring history shows the saved
scheduled date separately from completion/cancellation. Schedule dates use the
saved slot first, then the original occurrence date, with due date as a legacy
fallback. Stacking, occurrence identity, and history filtering are unchanged.
