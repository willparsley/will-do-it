# Will Do It - AGENTS.md

## Project Overview
Will Do It is a calm, visual personal productivity app for managing to-dos as cards under "Streams" (organizational containers, similar to epics but lighter).

**Core Metaphor:**
- Streams = rows
- Statuses = columns
- Cards = draggable items that move between streams and statuses

**Key Principles:**
- Statuses replace most traditional scheduling.
- Recurring tasks are smart and non-annoying (configurable stacking).
- Work and Personal areas on Streams with easy filtering.
- Easy to use on desktop and mobile (PWA).
- History is preserved (no data loss on complete/cancel).

## Tech Stack
- **Framework**: Next.js (App Router, TypeScript)
- **Hosting**: Vercel
- **Backend/DB/Auth**: Supabase (Postgres + RLS + Auth)
- **Styling**: Tailwind CSS + custom React components (calm, easy-on-the-eyes design with light/dark mode)
- **Drag & Drop**: @dnd-kit (for custom matrix grid)
- **Dates**: date-fns or native
- **Forms**: React Hook Form + Zod (future)

**PWA**: Installable web app. Reminders work via in-app visuals + auto-promotion. Opt-in push reminders are implemented; deployment requires the Supabase function, VAPID keys, and scheduler described in docs/push-notifications.md.

## Current Status (as of Oct 2026)
Supabase-backed Streams/Cards CRUD, matrix drag-and-drop, transactional recurrence generation/lifecycle, reminders, grouped archive views, and mobile PWA installation metadata are implemented. Push reminders now have an opt-in implementation pending deployment setup and real-device verification. Read-only offline viewing saves the last successfully loaded workspace on-device; offline workspace editing remains future work.

## Core Data Model (High Level)

### streams
- id, user_id, title
- state: in_progress | complete | canceled
- area: work | personal | neutral
- notes (plain text + markdown)
- position (legacy row-order field; account order now lives in `stream_orders`)

Special: "Uncategorized" stream is always `in_progress`, fixed at bottom, slightly different background, no user-editable notes (possible system default note).

### cards
- id, user_id, stream_id
- title, notes
- status: backlog | priority_backlog | research | waiting | in_progress | complete | canceled
- due_at, remind_at
- position (within cell)
- is_recurring
- recurrence_source_id, recurrence_date (immutable scheduled occurrence identity)
- recurrence_revision (immutable schedule revision for that occurrence), scheduled_date (current scheduled slot)
- auto_promoted_from (Backlog/Priority Backlog origin while automatically Waiting; null for manual/unknown origin)
- completed_at (for archive filtering)

### recurrence_sources
- id, user_id, stream_id (current target)
- base_title
- frequency, interval, weekdays, month_day, stack_missed, repeat_mode (calendar | completion | null for legacy)
- end_date, stopped_at
- last_completed_at
- recurrence_timezone, generated_through (calendar generation cursor)
- schedule_revision (incremented when the recurrence pattern changes)

**Important Behaviors:**
- Dragging a recurring card updates the recurrence source's stream (future instances follow).
- Pending cards move automatically when source moves.
- Grouping in Completed view is by `recurrence_source_id` (not current stream).
- Completed recurring cards display under the *current* stream of the source.

## Statuses

**Card Statuses:**
- Backlog
- Priority Backlog
- Research
- Waiting
- In Progress
- Complete
- Canceled

**Main Activated View:** Research | Waiting | In Progress

**Backlog View:** Backlog | Priority Backlog | Research (3 columns for easy promotion)

**Archive:** Complete + Canceled. All and Archive share a Completed/canceled period dropdown: Past week (default), Past month, Past 3 months, Past year, All time. Filters terminal cards on `completed_at` only; active cards remain visible.

**Stream States:** in_progress (active) | complete | canceled

## Key Features & Rules

### Streams
- Rows in the matrix.
- Alphabetical (case-insensitive) until the first manual reorder, then one account-wide custom order shared across devices. Uncategorized remains pinned last.
- Dragging the non-text background of a stream title/header reorders rows on the board, mobile By stream, and the stream directory (within its state sections). No visible grip or reserved handle space is used; title text retains editing (mobile heading text toggles collapse), and cards keep their own drag targets. Keyboard: focus the reorder area, Space, Up/Down, Space; Escape cancels. Reset on the Streams directory restores alphabetical ordering; the workspace toolbar has no reset button. Stream dropdowns remain alphabetical.
- Uncategorized always at bottom, special treatment.
- Hidden if no cards in current view/filter.
- Work/Personal filter applies to streams.

### Cards & Movement
- Every card must be in a stream.
- Drag cards between streams (rows) and statuses (columns) with grid highlighting.
- Mouse/touch drag targets use pointer containment within a status cell. Center-distance targeting can select the neighboring stream near the top/bottom of tall rows; dropping outside cells cancels the move.
- Quick-add allows choosing stream + status.
- Each visible cell in an active stream has a compact dashed plus button below its cards, including Complete/Canceled. It opens Add Card with that stream/status prefilled and editable; Quick Add still defaults to Uncategorized/Backlog. Desktop cell hover or keyboard focus reveals the button, touch keeps it faintly visible, and dragging hides/disables it without removing its space. Dialog dismissal restores focus to the initiating button. Initial defaults are captured per opening so refreshes preserve drafts and untouched prefills are not dirty. Closed/hidden streams gain no creation controls.
- Desktop cards show Complete and Advance shortcuts on hover or keyboard focus. On desktop and mobile, selecting an unfinished card shows Complete, Advance, and a More menu with Edit, Move, Bump for dated cards, and Cancel card. In Progress cards offer Complete directly. Cancel keeps the card in history and uses the same transactional Undo path as Complete.

### Recurring Tasks
- Pending card edits offer Remove recurrence: on save, atomically stop the source and convert all pending occurrences to ordinary cards, retaining dates/notes and completed/canceled history. Apply `202610210001_remove_recurrence.sql` before deploying.
- Configurable per source: frequency patterns (daily, every N days, specific weekdays, monthly 1st/last, etc.).
- Edit a recurrence via the recurrence icon on any occurrence (including archived cards), or the Edit recurrence button in the card editor. The editor supports title, stream, pattern, stacking, end date, and stopping/resuming generation.
- Source title and pattern changes update pending occurrences. Completed/canceled storage stays unchanged. Rescheduled automatic Waiting cards return to their prior backlog status only if neither their new due nor reminder day has arrived; manual/unknown Waiting and other active statuses are retained.
- Add Card and Edit Recurrence offer Repeat based on. Calendar schedule defaults for daily, weekly and once a month. It uses fixed dates, optionally stacks missed occurrences, and otherwise cancels the unfinished occurrence when its successor arrives. Last completion defaults for Every N days and non-stacking intervals of two or more months, disables stacking, clears weekday/month-day pins and keeps one overdue card until completion or cancellation starts the full interval. Changing to Last completion recalculates the pending date from the latest terminal day, preserving the first due date if there is no history. First due date and reminder are optional and separate from the repeat pattern. Never infer a weekday or month day from the first date. Explicit choices and saved schedules take precedence over defaults. Legacy null modes retain existing behavior. Apply `20261218024046_recurrence_modes.sql` after `20261217173948_calendar_rollover.sql` before deploying the forms.
- Generated recurring cards use the source base title without date/week/month suffixes. Source title/pattern edits rebuild pending titles in the same plain format; existing titles are not bulk-cleaned. Apply `20261106200852_plain_recurring_titles.sql` before deployment.
- Generation + auto-promotion runs on app load/refresh and after card creation, edits, and drag/status changes (no manual button). Users can force via pull-to-refresh or F5.
- Auto-promote generated cards to Waiting on their due day.
- "Last completed on X date" shown on active recurring cards after first completion.
- When moving a recurring card via drag: updates recurrence source (seamless, no prompt).
- When changing a Stream's status to Complete/Canceled: warning if recurrences would still generate. Options: move recurrence (pending cards move auto) or stop recurrence. Per-recurrence.

### Reminders / Time-Sensitive
- due_at + optional separate remind_at.
- Visuals: Badges with color coding (Overdue plus actual due date=red, Due today=orange, etc.) + bell icon for cards with reminder set. Overdue badges wrap within narrow cards.
- Auto-promote to Waiting if either due/reminder day is today or earlier (only from Backlog and Priority Backlog), for both recurring and ordinary cards. Promotion is calendar-day based, not an exact-time scheduler.
- Terminal recurring cards show a separate Scheduled date in expanded history, using scheduled_date, then recurrence_date, then due_at in the source timezone. Completion/cancellation dates remain separate; ordinary history hides due info. Reminders clear on complete/cancel.
- Works in PWA (visuals + auto-promotion).
- Push notifications opt in per device. Date-only notifications default to 9 AM, configurable in Profile; card generation and promotion retain their existing calendar-day behavior.

### Views & Filters
- Active is the default view. The selected view, area filter, and archive period are remembered per user in browser storage and restored on refresh; invalid or unavailable storage falls back to the defaults.
- Global: All / Work Area / Personal Area.
- Hide recurring is a labeled switch beside the view tabs (below on mobile), remembered per user. It applies across all views alongside area/archive filters, hides cards marked recurring or linked to a recurrence source, and hides streams left empty. An empty filtered board offers Show recurring. This is display-only; generation continues.
- Streams with cards only shown.
- No global "due soon" filter (badges + auto-promotion surface them).

### Other
- Notes on cards and streams (simple markdown).
- Full history preserved.
- Calm, easy-on-the-eyes UI with light/dark mode.

## Connected Supabase Access & Migrations

- Codex can use the connected Supabase plugin to inspect the database, apply hosted migrations with `apply_migration`, and verify results with `execute_sql`. This capability has been used successfully on this project; do not assume the user must run migrations manually or that a local Supabase CLI is required.
- The production project is **Will do it**, project ref `iysmgaiiqqycwqccfryh`. Confirm the target against the app's configured Supabase URL and the connected project's identity before applying changes. Tool access can change between sessions; discover the available Supabase tools first.
- When the user authorizes merging/deploying a feature, apply its reviewed, validated, required migrations as part of that deployment. Since merging to `main` triggers Vercel deployment, apply backward-compatible prerequisites before merging the dependent UI. An instruction elsewhere in this file to "apply before deploying" is an agent responsibility when connected access is available, not a reason to hand the work back to the user. This does not authorize unrelated or destructive database changes.
- Inspect the live schema/functions and migration history before applying anything. Some earlier migrations were applied without migration-history entries, so an empty history does not mean the database is uninitialized. Apply the exact committed SQL from the relevant migration file, using `apply_migration` for hosted deployment; do not blindly replay all historical migrations.
- Verify the deployed objects, intended behavior, and access permissions with non-destructive checks, and report which migration was applied and to which project. Keep local automated migration tests as well; a hosted verification does not replace them.
- Ask the user to run a migration only when connected access is actually unavailable or an action genuinely requires their intervention. Explain the specific limitation or tool rejection instead of giving generic manual instructions. Follow the existing user-review-before-PR rule independently of this capability.

## Git Workflow
- **Start from current main.** Before creating a new feature branch or worktree, run `git fetch origin` and explicitly base it on the latest `origin/main`, rather than the current checkout or a potentially stale local `main`. When continuing an existing feature branch, fetch and check for newer main commits before presenting a preview; integrate them while preserving feature commits and uncommitted work. If fetching fails, report that freshness could not be verified and never claim the branch is current.
- Feature branches (`feat/`, `fix/`, `chore/`, etc.)
- Conventional Commits
- **User review before PRs.** After implementing and validating changes, always ask the user to review them and wait for explicit approval before drafting or creating a PR, including a draft PR. Approval to implement changes is not approval to draft a PR. If the user requests further changes, complete them and ask for review again before proceeding with the PR.
- PRs for changes (even solo) for review + clean history. Vercel automatic deployments currently run only for `main`; preview deployments are disabled in `vercel.json`. Run local checks before merging.
- Squash merge to main preferred for clean main history
- **Commit early and often.** Commit each self-contained change as soon as it
  works (and type-checks) instead of batching. Don't let many features stack up
  in one working tree for a single giant commit — if a batch does accumulate,
  split it into logical commits before pushing. Agents: make a commit as part of
  finishing a piece of work, and ask before leaving large uncommitted changes.

## Build Order (Current Plan)
1. Project setup + auth + basic Supabase
2. Streams + Cards CRUD + basic views
3. Matrix grid + drag & drop
4. Status/stream movement + auto-promotion
5. Recurring logic
6. Reminders + visuals
7. Archive + grouping + polish
8. PWA + edge cases

## Future / Deferred
- Source-level recurring reminder/due times
- Richer notes
- Advanced search/filters
- Offline capabilities beyond PWA shell
- Email/SMS for reminders

## Decisions Log
- Dated unfinished cards offer Bump in the More menu. Choose days/weeks/months (1–3650), with 1-day/week/month presets. Bumps add calendar time to the later of today and the due day, preserve local time in the recurrence source timezone (browser timezone for ordinary cards), clamp short months, and return to Backlog or known Priority Backlog origin. Reminders shift by the same calendar-day distance; a shifted reminder still due today/earlier moves to the new due time to prevent immediate re-promotion. This edits only due/reminder/status, retaining occurrence keys, scheduled slots, and the source calendar. Non-stacking protects the card through the deferred due day unless completed or canceled; stacking generates on its existing calendar even if two due days now coincide. The authenticated, stale-version-checked `bump_card` RPC uses transactional Undo and normal generation/promotion. Legacy sources establish their original generation boundary before deferring. Apply `20261108174108_bump_card.sql` before deploying.
- Future dated cards in Backlog and Priority Backlog appear in an initially collapsed Later group per cell/status across Board, By status, and By stream on desktop/mobile and offline. Groups show counts and the next due/reminder date; expanding reveals full editable/draggable cards online. The earliest due/reminder calendar day controls grouping, using the recurrence source timezone; undated cards and all other statuses remain visible. Profile configures the lead window (0–3650 days, default 3), saved per account in this browser. Filters apply before grouping; expansion is local and generation/promotion is unchanged.
- The workspace Account control renders its usual icon, Account label, and chevron from the server shell onward. It is disabled until authentication resolves, then enables in place; there is no Connecting replacement or width change. Account details remain available only after authentication.
- Workspace view, area, history period, recurrence visibility, and desktop/mobile layout restore before paint from the existing cached account marker, without waiting for authentication or DB reads. Preference-dependent controls keep their layout space but stay hidden until settings are resolved, so server defaults cannot flash while hydration scripts load. The verified account remains authoritative: a different account restores its own complete set of defaults/settings, and cached identity is used only for local display preferences, never data access. Same-account authentication does not reset selections made while connecting.
- Workspace data refreshes in place on tab/window focus, visible-tab return, page restore, and reconnect, plus once per minute while visible and online. Wake events coalesce; background reads do not overlap other workspace loads, interrupt drags, replace optimistic saves, or rerun generation on same-day wakes. The first online refresh after a source-local day change runs generation and promotion. Other background refreshes check fresh Backlog and Priority Backlog rows for an arrived due/reminder day, call promote_due_cards only when needed, and reread saved cards. Defer processing during the eight-second Undo window and for eight seconds after Undo. The shell renders immediately, including before auth completes; only streams/cards show an initial loading message, creation waits for loaded streams, and a failed first load offers Try again. Editors, filters, and the existing board remain mounted during subsequent refreshes. This uses existing account-scoped reads and needs no database migration or Realtime publication changes.
- Push provider storage lasts 24 hours so an accepted reminder can survive a phone being offline overnight; provider acceptance still does not confirm display. The sender logs bounded, private-data-free batch counts and failure stage/HTTP status, including failed expiry cleanup. `supabase/audit_push_reminders.sql` supplies read-only scheduler/HTTP/preference/delivery diagnostics. These sender changes require a separate Edge Function deployment; no migration is needed.
- Desktop By status supports dragging cards onto whole status sections, including empty or collapsed sections. The target highlights while dragging; dropping outside a section or onto the same status does nothing. Status-only moves omit stream changes so archived recurring cards cannot accidentally move their source back to a historical stream. Saves use the existing transactional completion/recurrence/promotion path and silent drag behavior; failures refresh persisted state. The Move dialog is available from the More menu in every layout.
- Desktop offers Board (default), By status, and By stream in a layout dropdown. Desktop and mobile layout choices are remembered independently per account in browser storage. Desktop By status uses responsive section columns; By stream arranges reorderable streams as horizontally scrolling desktop columns, with cards stacked inside each stream and independent vertical scrolling for long streams. Desktop column reordering uses Left/Right keyboard arrows; mobile retains vertical stream sections and Up/Down reordering. List cards retain desktop title editing and use the Move dialog for explicit movement, with the same filters, history, recurrence, and Undo behavior as mobile lists.
- Install icons (including Android maskable and Apple touch) use the existing checkmark paths in dark-mode green `#00C177` on dark canvas `#17171a`, regardless of app theme. Push uses the same color icon plus a separate 96px transparent checkmark badge so Android’s monochrome masking does not produce a solid square. Regenerate with `node scripts/generate-pwa-icons.mjs`; favicon and supplied artwork stay unchanged. Manifest icon URLs are versioned to refresh existing installs; Android launcher updates and native notification presentation still require phone confirmation.
- Stream order is stored in one RLS-protected `stream_orders` row per account (`ordered_ids` UUID array, null for alphabetical, plus a revision). Relative move RPCs serialize on that row, validate ownership/pinned streams, and apply to the latest full order, preserving hidden streams’ relative order. Creation appends to custom order transactionally; renames retain rank, and deleted IDs are ignored/pruned on the next move. This avoids rewriting every stream or its edit timestamps on each drag. The board, mobile stream sections, and directory share the order; directory state grouping remains. Optimistic saves roll back on failure; account changes discard pending results. Supabase Realtime subscribes only to this small account-owned row, with focus/visibility/reconnect refresh and no polling or new paid services. Apply `202610210002_stream_order.sql` before deploying.
- Read-only offline viewing uses a self-contained, service-worker-cached `offline.html` plus a single versioned, account-checked localStorage snapshot of streams and hydrated cards (including notes). Save only after successful full workspace loads and ignore responses invalidated by account changes; never cache authenticated HTML, API responses, mutations, router payloads, or tokens. Sign-out and account switches clear the snapshot through the shared account boundary, including on directory/profile pages. The offline viewer shows its save time, view/area/history/recurrence filters, search, expandable notes, due/reminder/blocking context, and grouped recurring history under the current source stream. It never edits or queues writes and does not run recurrence/promotion. A production-only native modal with the offline viewer covers live pages on connection loss, blocks their controls, and preserves their mounted drafts until reconnect. Browser storage may be cleared/unavailable/full; saving failure removes stale copies and shows an online warning, while missing/invalid/account-mismatched snapshots show the reconnect screen. Worker updates still wait for existing windows to close. Confirm a successful online workspace load before relying on offline access.
- Completed/canceled lists show five newest entries per stream/status by default in All and Archive across desktop and mobile. Show all / Show less expands locally without persisting expansion. Recurring groups count as one entry and their occurrences use the same cap while keeping full filtered counts. Profile offers 3/5/10/All presets and a positive custom number, saved per account in browser storage independently of workspace filters; unavailable/invalid storage falls back to five. History period filters still apply before limiting.
- Profile reminder-save and push opt-in/out buttons have explicit 20px horizontal and 10px vertical padding, 44px minimum height, and visible keyboard focus rings. They fill their section on narrow screens and fit their label from 640px upward.
- Push reminders opt in per device on Profile. The Supabase minute scheduler invokes a bearer-secret-protected Edge Function; a service-only RPC generates subscribed recurrence accounts and leases deduplicated deliveries. Push uses the exact `remind_at` instant, falling back to `due_at`; explicit reminders replace due pushes. Date-only push notifications use the account’s profile default (initially 09:00), in its saved timezone for ordinary cards or the source timezone for recurring cards. Midnight remains the date-field convention for no time. Migration `202610190002_default_reminder_time.sql` adds account-isolated preferences and separates raw date identity from delivery time so preference edits reschedule unsent pushes without replaying sent ones. Profile initializes timezone on first use; ordinary pushes wait until it is known. Existing day-based promotion remains unchanged. Generic notification text protects lock-screen titles. Deploy migration `202610190001_push_reminders.sql`, function, keys, and Cron/Vault setup from `docs/push-notifications.md` before enabling production. Future recurrence occurrences still use the generator’s midnight dates; source-level times remain deferred.
- Desktop card titles are edit buttons, with a reserved pencil revealed on title hover or keyboard focus like stream titles. Clicking the card body selects/deselects it; focusing the card and pressing Enter/Space also toggles selection. Recurring last-completed metadata is hidden until selected, and empty badge rows take no space. Due/reminder badges and a compact lock + “Blocked” indicator remain visible; the blocking card’s title appears only while selected. Mobile title taps, blocked details, and selection behavior are unchanged. Existing selection dismissal and drag suppression apply on desktop too.
- Below 768px, mobile defaults to a full-width By status list, with By stream and Board alternatives remembered per account independently of the desktop matrix. Existing view/area/recurrence/history filters apply across layouts; terminal recurrence groups retain current-source stream context and newest-first history. Sections collapse locally. In By stream / All, each stream places Complete and Canceled cards together beneath an initially collapsed “Complete / Canceled” disclosure with a filtered occurrence count; active cards remain outside it, and Archive continues to show history directly. Recurring groups remain separately expandable inside the disclosure. List cards retain due/blocked context, show their stream or status as needed, and reveal secondary metadata/actions on selection. Lists scroll normally without drag activation; the explicit Move dialog uses the existing transactional save/Undo path and explains source-wide recurring stream moves. Mobile Board places stream headings above horizontally scrolling status cells. Mobile Add offers cards/streams, Filters contains area/recurrence/history settings, and the stream directory remains accessible there. Local mobile testing instructions are in README.md; phone layout review does not require merging to main.
- Stream deletion checks stored cards across all statuses and filters before showing a move destination. Empty streams show a simple delete confirmation; recurrence sources without cards still require a recurrence destination. Deletion retains the atomic rehoming RPC with Uncategorized as the default destination to preserve any contents added concurrently.
- In both All and Archive, Complete and Canceled sort newest first by `completed_at`, with undated history last. Recurring groups take the position of their newest visible occurrence; expanded occurrences also sort newest first. Active columns retain their stored position ordering.
- Account isolation is enforced by RLS and matching-owner stream foreign keys for both cards and recurrence sources. Apply `202610180002_stream_ownership.sql` before deployment; it stops for explicit repair if legacy links cross accounts and never deletes history. Indexed `(stream_id, user_id)` references support ownership checks and rehoming. The workspace, stream directory, and profile subscribe to auth changes: sign-out clears private state/editors and redirects to login; account changes clear state and reload the current page for the new account. Pending loads cannot restore the previous account's data. Same-account sign-in/token-refresh events preserve drafts and do not trigger additional loads; no polling is added.
- Review is retired. Active has Research, Waiting, and In Progress; advancing In Progress completes through the normal completion/recurrence/Undo path. Apply `202610180001_remove_review_status.sql` before deploying: existing Review cards move to In Progress, affected Undo snapshots are invalidated, and stale Review writes are rejected (old clients need a refresh). Waiting reuses Review’s teal (darker in light mode), distinct from vibrant blue In Progress (`#0066ff` light; `#4d94ff` dark and advance-tab fill). Light status dots/rails use deeper amber, gray, and green; dark neutral dots use the muted text gray. Filled advance tabs retain bright colors in both themes and the original tinted arrow interiors and hover brightness treatment.
- The board's Stream column header links to `/streams`, an authenticated directory including streams without cards, independent of card view/history/recurrence filters. Its header retains All/Work/Personal filtering (including neutral streams, with the area preference shared with the board) and New Stream. Creation updates the list immediately; creating outside the selected area switches to All so the new stream is visible. Sections are Active, Complete, then Canceled; each follows the shared stream order (alphabetical until customized), with Uncategorized last in Active and noneditable. Stream titles open the existing editor for notes, area, status, rename, and deletion; saved edits immediately update the directory grouping.
- The header Account menu shows the signed-in email, Profile, and Log out, replacing the standalone logout icon. `/profile` requires sign-in and displays the current account email read-only; customization will follow later. Header creation actions, area filters, theme toggle, and account control have React Aria tooltips on hover and keyboard focus. Menus support keyboard navigation, Escape, outside dismissal, and touch targets of at least 44px.
- Dark mode uses brighter muted text (`#91919b`) and 12px card history/last-completed metadata (11px future-date badges). Cards use `#29292e`, fields `#202024`, dialogs `#26262b`, popovers `#2c2c32`, and stronger control borders `#50505a`; the canvas, stream rows, green accent, status colors, and area tints retain their palette. Canceled-card rails use quiet `#392628`/`#d99494` background/icon colors. Native dark-mode checkboxes/radios use the app green. Notifications follow the resolved root theme, including live theme toggles, with matching dark surfaces and green Undo buttons. Light-mode surfaces and card metadata sizes retain their existing values.
- Status column headers stay pinned beneath the workspace controls while the board scrolls vertically, and scroll horizontally with their matching columns. The workspace fills the dynamic viewport; only the board scrolls, so wrapped mobile controls retain their natural height. The header row uses a solid theme canvas with a subtle border/shadow.
- Light mode uses a soft neutral canvas (`#e2e5e3`), recessed rows (`#eceeec`), off-white surfaces (`#f7f8f6`), quiet header chrome (`#e9ece9`), and recessed fields (`#eef0ed`). Borders, muted text, and area fills are tuned for these surfaces; small green labels use `#007044` while filled buttons retain `#008751`. Dark mode retains its existing surfaces. The self-contained offline page follows the saved theme (or OS preference), uses matching light/dark greens, and ships through the versioned offline-only service-worker cache.
- Main UI accents use `#008751` in light mode (white button text, 4.58:1 contrast) and `#00C177` in dark mode (dark button text). Soft highlights and focus rings follow these greens. The served light logo checkmarks and slogan, favicon, and install icons match the darker light green; original supplied artwork stays untouched. Status colors and Work/Personal area tints retain their independent meanings.
- Work and Personal share theme-aware blue/terracotta tints and briefcase/house icons across stream title cells and the area selector. Light-mode fills maintain at least 1.1:1 contrast against the stream row so their area tint remains visible. Text retains the normal theme color; selected area filters use an outline while retaining their matching tint. Stream cells replace area text badges with accessible icons. Editable stream titles are native buttons with a reserved pencil revealed on hover/focus; the existing stream editor uses React Aria for keyboard dismissal and focus restoration. Neutral/Uncategorized remain untinted and Uncategorized remains noninteractive.
- Card taps select one card and reveal the bottom action row with 44px minimum targets. Tapping the selected card again clears selection. Outside taps, Escape after the menu closes, editors, filters, status actions, and drag start clear selection. Terminal cards offer Edit only in the action row. Selection survives scrolling and background refresh while visible. Desktop title clicks open editing and body clicks select. Mobile keyboard users select via the title button. No selection is persisted.
- PWA system colors follow the user-provided working ParsleyPantry reference (commit `3f990f4`): explicit `viewportFit: auto`, `colorScheme: light dark`, green theme-color metadata in both schemes, runtime synchronization of all theme-color tags after theme changes, and matching green manifest `theme_color`/`background_color`. Will Do It uses its theme greens (`#008751` light, `#00C177` dark); runtime theme-color tags follow the resolved app theme and the static manifest uses the light green. The failed Android edge-to-edge viewport mutation, green root/frame overlays, and related safe-area layout changes were removed. The manifest background also colors the launch screen; board surfaces retain their light/dark palette. Actual bottom-bar behavior still needs phone confirmation.
- Vercel preview deployments are disabled for now. `vercel.json` disables automatic Git deployments for all branches using `**`, then explicitly enables `main`; Vercel deploys branches matching any enabled rule. Production keeps its existing Supabase credentials. Re-enable previews by removing this branch restriction after a separate test backend is configured. This affects automatic Git deployments, not manual CLI deployments; old failed deployment records remain in Vercel history.
- Mobile installation uses the root web manifest with a stable `/` identity/start URL and standalone display. PNG install icons and the Apple touch icon derive from the existing favicon SVG; Android has a separate maskable icon with safe padding. Regenerate with `node scripts/generate-pwa-icons.mjs`. The production-only service worker caches only a public offline fallback, never workspace HTML, API data, router payloads, or writes. Updates wait for existing app windows to close; no forced reload of editors. PWA resources bypass Supabase session middleware. Test the production server with `npm run build` then `npm run test:pwa`; final iOS/Android installation and magic-link sign-in should also be checked on real devices.
- In both All and Archive, the Complete and Canceled columns show recurring history as one compact, initially collapsed title-and-count row per recurrence source, including single occurrences and both stacking modes. Expanding reveals individual editable cards newest completion first. Counts reflect the current filters; completed and canceled histories remain separate. Ordinary cards and active recurring occurrences stay individual. Group expansion is not persisted across page loads.
- The header and login page share `BrandLogo`, using the supplied light/dark SVGs selected by the root theme class before hydration. Served dark artwork has a transparent background to blend with both surfaces; source files in the project root remain untouched. `app/icon.svg` uses the supplied favicon, with `app/favicon.ico` generated from the same artwork as a fallback. Header controls wrap on narrow screens to preserve logo readability.
- Cards support one optional prerequisite, selected in add/edit forms across streams and statuses. Active cards show a softened title plus a muted red “Blocked by” label, with separate light/dark shades and no outline until the linked card is Complete (Canceled still blocks); this is advisory and does not prevent movement or completion. Matrix status columns keep a 180px minimum with horizontal scrolling on narrow screens so cards and blocked labels remain readable. Links apply to individual recurring occurrences and are not copied to successors. Self-links, cycles, and cross-account links are rejected in the database. Remove incoming prerequisite links before deleting a referenced card. Apply `202610150003_card_prerequisites.sql` before deploying.
- Card add/edit forms share an accessible React Aria dialog and common field layout. Dates, notes, and creation recurrence settings are expandable; existing dates/notes open automatically. Opening Repeat requires an explicit frequency selection (and at least one weekday for weekly recurrence); closing it disables recurrence; there is no separate recurring checkbox. Card dates use a shared React Aria calendar, Today/Tomorrow shortcuts, and optional separate time fields. Calendar popovers become larger bottom panels on mobile. A day without time uses local midnight; existing stored instants (including seconds/DST offsets) survive untouched edits. The day-before-due reminder shortcut sets an independent date and copies the due time only when no reminder exists. Date/time inputs use full rows, weekday choices are keyboard accessible with 44px targets, and footers stay visible while the body scrolls. Backdrop, Escape, and close protect dirty drafts; Cancel explicitly discards changes without confirmation; saves block dismissal and show inline errors. Card edits distinguish occurrence changes from source-wide stream moves. Apply `202610150002_card_creation_notes.sql` before deploying: `create_recurring_card_with_notes` atomically saves first-occurrence notes while retaining the old RPC for older clients. Notes are not a recurrence template.
- Tailwind uses the standard PostCSS integration for both Turbopack and Webpack. Dropdown browser regressions must exercise the actual Next production output (`npm run build` then `npm run test:dropdowns`), including light/dark surfaces and small mobile modal bounds.
- Dropdowns use the shared React Aria `AppSelect` with custom-rendered menus on desktop and mobile. Triggers and portaled options explicitly use Geist Sans and the app theme tokens. The closed value explicitly renders `selectedText` or the placeholder, avoiding copied menu checkmark markup that creates an extra line and shifts labels upward. Dropdown layout/surface styles live in a CSS module imported by the component so its styling is an explicit bundle dependency; default triggers match 42px form controls and touch menu items are at least 44px. Pass disabled/saving state explicitly; open menus consume Escape before enclosing dialogs.
- Terminology: Streams (not epics/areas/projects)
- Grouping by recurrence source (survives stream changes)
- Auto-promotion conservative for time-sensitive items
- Recurrence generation runs through the Supabase `generate_recurring_instances` RPC with per-source row locks, immutable `(recurrence_source_id, recurrence_revision, recurrence_date)` occurrence keys, and a persisted `generated_through` cursor. Apply SQL migrations before deploying dependent UI changes.
- Recurrence edits use the transactional `save_recurrence` RPC with settings-version checks. Pattern edits increment the source revision, reschedule pending cards in order, and move the generation cursor to the revised horizon. Monthly changes retain the pending occurrence's month when the interval allows; weekly changes retain its week when possible; every-N-day changes adjust by the interval difference. Other pattern changes start on the next match from the old scheduled day. Multiple pending cards are retained and assigned distinct dates under the new pattern. Reminder day offsets and local times follow the new due dates. Existing occurrence identities remain immutable and `scheduled_date` reserves their new slots against generation. Turning off stacking is blocked until at most one pending card remains. End dates and stopping limit new generation without deleting pending cards.
- Automatic promotion stores the originating backlog status in `auto_promoted_from`, including initial/generated recurring occurrences. Manual status changes clear that provenance. Legacy Waiting origins remain unknown and are never inferred. Opening the source editor fetches current settings; jumping from a dirty card form requires discarding its unsaved edits explicitly.
- Pattern edits without pending cards preserve the existing generation boundary. Completion/history cursors are not rescheduled as pending slots, so the new interval is applied only once on generation, including when resuming a stopped recurrence.
- All and Archive share a compact History dropdown beside Hide recurring in the view toolbar; on narrow screens both controls share a row below the tabs. The switch uses a medium-weight label and a stronger off-state outline, separated from the dropdown by a subtle vertical divider. The closed dropdown includes “History:” before its selected timeframe; menu options stay concise. The desktop controls reserve space to keep tabs stable between views. The completed/canceled filter is remembered per user (existing saved periods retained), defaulting to Past week with month, three-month, year, and All time options. It filters only terminal cards using `completed_at` (calendar week/month/year lookback); legacy records with no completion date are retained in All time. Recurrence groups follow the current source stream and area without rewriting completed-card storage. Due badges compare calendar days in the source timezone; terminal cards hide due/reminder badges and last-completed metadata, with a separate Scheduled date for recurring history.
- datetime-local controls display local calendar fields and preserve unchanged stored instants, including seconds and DST repeated hours. Weekly recurrence intervals are explicitly visible.
- Initial recurring cards receive a scheduled date when none is supplied: daily/every-N-days starts today; weekly/monthly starts on the next matching day, including today. Explicit initial due dates are retained. Recurring creation is atomic.
- Stream closure queries live recurrence sources and requires a separate move-or-stop choice for every source that could still generate. Card/source moves and stream edits are atomic; pending siblings follow the source and completed storage stays intact. Stale card status actions are rejected.
- Recurrence timezone is pinned at creation (legacy sources on first generation). Stacking catches up distinct missed dates and keeps one future instance (1000-period cap per refresh); non-stacking keeps one pending instance using the calendar or elapsed rules above. Existing duplicate history is preserved for manual review.
- Non-stacking recurrence reopening is blocked while another occurrence is pending. Refresh promotion updates current database rows conditionally; both recurring and ordinary overdue due/reminder days catch up. Creation, edits, and drag/status changes run the same refresh/promotion path for all cards. Stream deletion must atomically rehome cards and sources; foreign keys prevent cascading history loss.
- A database trigger stamps/clears `completed_at`, clears terminal-card reminders, and updates recurrence completion bookkeeping for all status-change paths.
- Button-based card advances and completions show an eight-second Undo toast. Successful drag-and-drop moves are silent; failed moves still show an error toast. `save_card_with_undo` records the action and recurrence generation atomically; `undo_card_action` restores card/reminder/provenance and source state, removes only untouched successors created by that action, and rejects undo after intervening card/source changes. Undo refreshes data without immediately re-running promotion. Apply the toast-undo SQL migration before deploying the UI.
- No manual "process recurrences" button
- Workspace loading is contained within the board on initial load. Refreshes after mutations keep the board and open editors mounted while updating data in place.
- Uncategorized is special but participates in normal visibility/movement
- Streams have no "backlog" state — only active (in_progress), complete, canceled. Legacy `backlog` rows auto-migrate to active on load.
- Stream status is edited inside the stream edit modal (with area/rename/delete), not inline on the row. Rows show a subtle badge only when complete/canceled.

---

**This document should be updated as we build.** Add new decisions, ADRs, or clarifications here.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
