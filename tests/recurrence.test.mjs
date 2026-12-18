import { PGlite } from '@electric-sql/pglite';
import { readFile, readdir } from 'node:fs/promises';
import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';

let db;
const user = '00000000-0000-0000-0000-000000000001';
const other = '00000000-0000-0000-0000-000000000002';
const stream = '00000000-0000-0000-0000-000000000003';
const source = '00000000-0000-0000-0000-000000000004';
const original = '00000000-0000-0000-0000-000000000005';
const query = async (sql, args = []) => (await db.query(sql, args)).rows;
const generate = async (timezone = 'America/New_York') =>
  (await query('select public.generate_recurring_instances($1) as count', [timezone]))[0].count;
const instances = () => query('select *, recurrence_date::text as day from cards where recurrence_date is not null order by recurrence_date');
const recurrenceSettings = async () => (await query('select * from recurrence_sources where id = $1', [source]))[0];
async function editRecurrence(changes, expected) {
  const settings = expected || await recurrenceSettings();
  return (await query('select * from public.save_recurrence($1,$2,$3::jsonb,$4)',
    [source, settings.updated_at, JSON.stringify(changes), 'America/New_York']))[0];
}

before(async () => {
  db = new PGlite();
  await db.exec(`create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create role authenticated; create role service_role; create role anon;
    grant usage on schema auth, public to authenticated;
    grant select on auth.users to authenticated;`);
  const schema = (await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'))
    .replace('create extension if not exists "uuid-ossp";', '')
    .replaceAll('uuid_generate_v4()', 'gen_random_uuid()');
  await db.exec(schema);
  const migrations = await readdir(new URL('../supabase/migrations/', import.meta.url));
  for (const name of migrations.filter(name => name.endsWith('.sql')).sort()) {
    const migration = await readFile(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8');
    await db.exec(migration);
    await db.exec(migration); // Each migration can be reapplied safely.
  }
  await db.exec('grant select, insert, update, delete on all tables in schema public to authenticated');
});

beforeEach(async () => {
  await db.exec('reset role; truncate cards, recurrence_sources, streams, auth.users cascade');
  await query('insert into auth.users values ($1), ($2)', [user, other]);
  await query("insert into streams (id, user_id, title, state, area) values ($1, $2, 'Health', 'in_progress', 'personal')", [stream, user]);
  await query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
});
after(async () => { await db.close(); });

test('retiring Review preserves unfinished cards, removes affected Undo snapshots, and rejects stale writes', async () => {
  await fixture({ active: true });
  await db.exec('reset role; alter table cards drop constraint cards_status_check');
  await query("update cards set status = 'review', notes = 'Keep these notes' where id = $1", [original]);
  const [before] = await query('select * from cards where id = $1', [original]);
  const [settings] = await query('select * from recurrence_sources where id = $1', [source]);
  const tokens = [];
  for (const [beforeStatus, afterStatus] of [['review', 'complete'], ['waiting', 'review'], ['waiting', 'in_progress']]) {
    const [token] = await query(`insert into card_action_undos(user_id, card_id, before_cards, after_cards)
      values ($1, $2, $3::jsonb, $4::jsonb) returning id`,
    [user, original, JSON.stringify([{ status: beforeStatus }]), JSON.stringify([{ status: afterStatus }])]);
    tokens.push(token.id);
  }
  const migration = await readFile(new URL('../supabase/migrations/202610180001_remove_review_status.sql', import.meta.url), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const [afterCard] = await query('select * from cards where id = $1', [original]);
  assert.equal(afterCard.status, 'in_progress');
  assert.deepEqual({ ...afterCard, status: before.status, updated_at: before.updated_at }, before);
  assert.deepEqual((await query('select * from recurrence_sources where id = $1', [source]))[0], settings);
  assert.deepEqual((await query('select id from card_action_undos')).map(row => row.id), [tokens[2]]);
  await db.exec('set role authenticated');
  await assert.rejects(saveCard(original, 'in_progress', { status: 'review' }), /cards_status_check/);
  await assert.rejects(query("insert into cards(user_id, stream_id, title, status) values ($1, $2, 'Stale creation', 'review')", [user, stream]), /cards_status_check/);
});

async function fixture({ stack = false, daysAgo = 0, active = false, frequency = 'daily', interval = 1, monthDay = null, weekdays = null } = {}) {
  await query(`insert into recurrence_sources
    (id, user_id, stream_id, base_title, frequency, interval, stack_missed, created_at, month_day, weekdays)
    values ($1, $2, $3, 'Take a walk', $4, $5, $6, now() - make_interval(days => $7), $8, $9)`,
  [source, user, stream, frequency, interval, stack, daysAgo + 5, monthDay, weekdays]);
  // Seed pre-migration cards: these deliberately have no occurrence keys.
  await db.exec('alter table cards disable trigger cards_recurring_insert');
  await query(`insert into cards (id, user_id, stream_id, title, status, is_recurring,
    recurrence_source_id, completed_at, due_at, remind_at)
    values ($1, $2, $3, 'Take a walk', $4, true, $5,
      case when $4 = 'complete' then now() - make_interval(days => $6) end,
      now() - make_interval(days => $6), now())`,
  [original, user, stream, active ? 'in_progress' : 'complete', source, daysAgo]);
  await db.exec('alter table cards enable trigger cards_recurring_insert; set role authenticated');
}

test('daily completion produces one tomorrow backlog card; repeated and overlapping submissions are idempotent', async () => {
  await fixture();
  assert.deepEqual(await Promise.all([generate(), generate()]), [1, 0]);
  assert.equal(await generate(), 0);
  const [card] = await instances();
  assert.equal(card.status, 'backlog');
  assert.equal(card.day, (await query("select ((now() at time zone 'America/New_York')::date + 1)::text as day"))[0].day);
  assert.equal((await query('select count(*)::integer as count from cards'))[0].count, 2);
});

test('recurrence edits update pending cards while preserving occurrence identity and future generation uses the new title and interval', async () => {
  await fixture({ active: true });
  await generate();
  const before = await query('select * from cards order by id');
  const settings = await recurrenceSettings();
  const edited = await editRecurrence({ base_title: 'Long walk', frequency: 'every_n_days', interval: 3 });
  assert.equal(edited.base_title, 'Long walk');
  assert.equal(edited.schedule_revision, settings.schedule_revision + 1);
  const [pending] = await query('select * from cards order by id');
  assert.equal(pending.id, before[0].id);
  assert.deepEqual(pending.recurrence_date, before[0].recurrence_date);
  assert.equal(pending.status, 'in_progress');
  assert.equal(pending.title, 'Long walk');
  assert.ok(pending.due_at > before[0].due_at);
  await saveCard(original, 'in_progress', { status: 'complete' });
  assert.equal(await generate(), 1);
  const [next] = await instances();
  assert.equal(next.title, 'Long walk');
  assert.equal(next.day, (await query("select ((now() at time zone 'America/New_York')::date + 3)::text as day"))[0].day);
});

for (const stack of [false, true]) for (const daysAgo of [0, 7]) {
  test(`resuming a ${stack ? 'stacking' : 'non-stacking'} recurrence with no pending cards preserves its boundary after a pattern edit (${daysAgo} days old)`, async () => {
    await fixture({ stack, daysAgo });
    // Model a stopped source completed today, including a late completion of
    // an older occurrence. There is no pending slot to shift to a new date.
    await query('update cards set completed_at = now() where id = $1', [original]);
    await editRecurrence({ enabled: false });
    const [history] = await query('select * from cards where id = $1', [original]);
    const [{ boundary, expected }] = await query(`select
      public.recurrence_cursor(s)::text as boundary,
      (public.recurrence_cursor(s) + 3)::text as expected
      from recurrence_sources s where id = $1`, [source]);
    await editRecurrence({ frequency: 'every_n_days', interval: 3, enabled: true });
    assert.equal((await query('select generated_through::text as day from recurrence_sources where id = $1', [source]))[0].day, boundary);
    assert.deepEqual((await query('select * from cards where id = $1', [original]))[0], history);
    assert.ok(await generate() > 0);
    assert.equal((await instances())[0].day, expected);
    assert.equal(await generate(), 0);
  });
}

test('editing the source stream moves pending siblings while completed history stays intact', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  await generate();
  await addTarget();
  const history = await query('select * from cards where id = $1', [original]);
  await editRecurrence({ stream_id: target, base_title: 'Moved walk' });
  assert.ok((await query("select stream_id from cards where status not in ('complete','canceled')")).every(c => c.stream_id === target));
  assert.deepEqual(await query('select * from cards where id = $1', [original]), history);
});

test('recurrence editor rejects invalid schedules and disabling stacking never deletes extra pending cards', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  await generate();
  const before = await query('select * from cards order by id');
  for (const changes of [{ interval: 0 }, { frequency: 'yearly' }, { weekdays: [7] }, { month_day: 32 }, { base_title: ' ' }, { enabled: null }, { generated_through: '2099-01-01' }]) {
    await assert.rejects(editRecurrence(changes));
  }
  await assert.rejects(editRecurrence({ stack_missed: false }), /extra pending occurrences/);
  assert.deepEqual(await query('select * from cards order by id'), before);
  await query("update cards set status = 'canceled' where status not in ('complete','canceled')");
  assert.equal((await editRecurrence({ stack_missed: false })).stack_missed, false);
});

test('stopping and resuming a recurrence preserves pending cards and the editor uses source-local end dates', async () => {
  await fixture();
  await generate();
  const before = await query('select * from cards order by id');
  await editRecurrence({ enabled: false, end_date: '2026-11-01' });
  assert.equal(await generate(), 0);
  assert.deepEqual(await query('select * from cards order by id'), before);
  assert.equal((await query("select (end_date at time zone recurrence_timezone)::date::text as day from recurrence_sources"))[0].day, '2026-11-01');
  assert.equal((await editRecurrence({ enabled: true, end_date: null })).stopped_at, null);
  assert.equal((await recurrenceSettings()).end_date, null);
});

test('stale recurrence editors cannot overwrite newer edits or source moves; generation does not invalidate an editor', async () => {
  await fixture({ active: true });
  const stale = await recurrenceSettings();
  await generate();
  await editRecurrence({ base_title: 'First edit' }, stale);
  await assert.rejects(editRecurrence({ base_title: 'Stale edit' }, stale), /changed elsewhere/);
  const beforeMove = await recurrenceSettings();
  await addTarget();
  await saveCard(original, 'in_progress', { stream_id: target });
  await assert.rejects(editRecurrence({ stream_id: stream }, beforeMove), /changed elsewhere/);
  assert.equal((await recurrenceSettings()).stream_id, target);
});

test('recurrence editor rejects other-user and inactive targets and requires an active stream to resume', async () => {
  await fixture();
  const settings = await recurrenceSettings();
  await query("select set_config('request.jwt.claim.sub', $1, false)", [other]);
  await assert.rejects(editRecurrence({ base_title: 'Not mine' }, settings), /not found/);
  await query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
  await saveStream('complete', [{ source_id: source, action: 'stop' }]);
  await assert.rejects(editRecurrence({ enabled: true }), /active stream/);
  assert.equal((await editRecurrence({ base_title: 'Stopped walk', enabled: false })).base_title, 'Stopped walk');
  await addTarget();
  assert.equal((await editRecurrence({ enabled: true, stream_id: target })).stopped_at, null);
});

test('moving a monthly date reschedules auto-promoted Waiting, restores priority backlog, and reserves the new month slot', async () => {
  await fixture({ active: true, frequency: 'monthly' });
  const [{ day, last, due }] = await query(`select extract(day from now() at time zone 'America/New_York')::integer as day,
    extract(day from date_trunc('month', now() at time zone 'America/New_York') + interval '1 month - 1 day')::integer as last,
    ((now() at time zone 'America/New_York')::date + time '09:00') at time zone 'America/New_York' as due`);
  await query('update recurrence_sources set month_day = $1, created_at = now(), recurrence_timezone = $2', [day, 'America/New_York']);
  await query("update cards set status = 'priority_backlog', due_at = $1, remind_at = null where id = $2", [due, original]);
  await query("select promote_due_cards('America/New_York')");
  let [card] = await query('select * from cards where id = $1', [original]);
  assert.equal(card.status, 'waiting');
  assert.equal(card.auto_promoted_from, 'priority_backlog');
  const identity = card.recurrence_date;
  const edited = await editRecurrence({ month_day: day < last ? day + 1 : 1, interval: day < last ? 1 : 2 });
  [card] = await query('select * from cards where id = $1', [original]);
  assert.equal(card.status, 'priority_backlog');
  assert.equal(card.auto_promoted_from, null);
  assert.deepEqual(card.recurrence_date, identity);
  assert.ok(card.due_at > due);
  assert.equal(edited.schedule_revision, 2);
  assert.equal(await generate(), 0);
  assert.equal((await query('select count(*)::integer as count from cards'))[0].count, 1);
  // Once that occurrence is completed, the next one belongs to a later month.
  await saveCard(original, card.status, { status: 'complete' });
  assert.equal(await generate(), 1);
  const [{ old_month, new_month }] = await query(`select
    date_trunc('month', a.scheduled_date)::date as old_month,
    date_trunc('month', b.scheduled_date)::date as new_month
    from cards a join cards b on b.id <> a.id where a.id = $1`, [original]);
  assert.ok(new_month > old_month);
});

test('manual status changes clear promotion provenance and recurrence edits preserve manually chosen statuses', async () => {
  await fixture({ active: true });
  await query("update cards set status = 'backlog', remind_at = null where id = $1", [original]);
  await query("select promote_due_cards('America/New_York')");
  assert.equal((await query('select auto_promoted_from from cards'))[0].auto_promoted_from, 'backlog');
  await saveCard(original, 'waiting', { status: 'research' });
  await saveCard(original, 'research', { status: 'waiting' });
  assert.equal((await query('select auto_promoted_from from cards'))[0].auto_promoted_from, null);
  await editRecurrence({ frequency: 'every_n_days', interval: 5 });
  assert.equal((await query('select status from cards'))[0].status, 'waiting');
  await saveCard(original, 'waiting', { status: 'in_progress' });
  await editRecurrence({ interval: 10 });
  assert.equal((await query('select status from cards'))[0].status, 'in_progress');
});

test('initial and catch-up generated Waiting cards record automatic promotion without marking manual Waiting', async () => {
  await db.exec('set role authenticated');
  const auto = await createRecurring({ status: 'priority_backlog' });
  assert.equal(auto.status, 'waiting');
  assert.equal(auto.auto_promoted_from, 'priority_backlog');
  const manual = await createRecurring({ status: 'waiting', title: 'Manual' });
  assert.equal(manual.auto_promoted_from, null);
  // A stacking source catches up missed dates with an automatic origin too.
  await db.exec('reset role');
  await fixture({ stack: true, daysAgo: 2 });
  await generate();
  const missed = await query("select auto_promoted_from from cards where recurrence_source_id = $1 and status = 'waiting'", [source]);
  assert.ok(missed.length > 0);
  assert.ok(missed.every(card => card.auto_promoted_from === 'backlog'));
});

test('pending rescheduling preserves reminder offsets and local times across daylight saving changes', async () => {
  await fixture({ active: true, frequency: 'monthly', monthDay: 1 });
  await query("update recurrence_sources set created_at = '2026-10-01', recurrence_timezone = 'America/New_York', generated_through = '2026-11-01'");
  await query("update cards set due_at = '2026-11-01T14:00:00Z', remind_at = '2026-10-31T12:00:00Z' where id = $1", [original]);
  await editRecurrence({ month_day: 5 });
  const [card] = await query("select (due_at at time zone 'America/New_York')::text as due, (remind_at at time zone 'America/New_York')::text as reminder, status from cards");
  assert.equal(card.due, '2026-11-05 09:00:00');
  assert.equal(card.reminder, '2026-11-04 08:00:00');
  assert.equal(card.status, 'in_progress');
});

test('schedule edits preserve complete and canceled rows byte for byte, including occurrence identities', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  await generate();
  const [pending] = await instances();
  await saveCard(pending.id, pending.status, { status: 'canceled' });
  const terminal = await query("select * from cards where status in ('complete','canceled') order by id");
  await editRecurrence({ frequency: 'monthly', month_day: -1, base_title: 'Monthly walk' });
  assert.deepEqual(await query("select * from cards where status in ('complete','canceled') order by id"), terminal);
  assert.ok((await query("select scheduled_date from cards where status not in ('complete','canceled')")).every(c => c.scheduled_date));
  assert.equal(await generate(), 0);
});

test('rescheduling an automatic Waiting card does not demote it while a reminder is still due', async () => {
  await fixture({ active: true });
  await query("update cards set status = 'backlog', remind_at = now() - interval '20 days'");
  await query("select promote_due_cards('America/New_York')");
  await editRecurrence({ frequency: 'every_n_days', interval: 5 });
  const [card] = await query('select status, auto_promoted_from from cards');
  assert.equal(card.status, 'waiting');
  assert.equal(card.auto_promoted_from, 'backlog');
});

test('moving a pending monthly backlog to an arrived date promotes it and future generation never duplicates its new date', async () => {
  await fixture({ active: true, frequency: 'monthly', monthDay: -1 });
  await query("update recurrence_sources set recurrence_timezone = 'America/New_York'");
  await query(`update cards set status = 'priority_backlog', remind_at = null,
    due_at = (date_trunc('month', now() at time zone 'America/New_York') + interval '1 month - 1 day') at time zone 'America/New_York'`);
  await editRecurrence({ month_day: 1 });
  const [card] = await query('select * from cards');
  assert.equal(card.status, 'waiting');
  assert.equal(card.auto_promoted_from, 'priority_backlog');
  assert.equal(await generate(), 0);
  await saveCard(original, 'waiting', { status: 'complete' });
  assert.equal((await query('select auto_promoted_from from cards'))[0].auto_promoted_from, null);
  assert.equal(await generate(), 1);
  assert.equal(await generate(), 0);
});

test('repeated schedule edits preserve occurrence identities and assign distinct pending dates', async () => {
  await fixture({ stack: true, daysAgo: 4 });
  await generate();
  const identities = await query('select id, recurrence_date, recurrence_revision from cards order by id');
  await editRecurrence({ frequency: 'every_n_days', interval: 2 });
  await editRecurrence({ frequency: 'daily', interval: 1 });
  assert.deepEqual(await query('select id, recurrence_date, recurrence_revision from cards order by id'), identities);
  const dates = await query("select scheduled_date from cards where status not in ('complete','canceled') order by scheduled_date");
  assert.equal(new Set(dates.map(c=>String(c.scheduled_date))).size, dates.length);
  assert.equal(await generate(), 0);
  await assert.rejects(query('update cards set recurrence_revision = recurrence_revision + 1 where id = $1', [identities[0].id]), /cannot change its recurrence identity/);
});

test('an active original blocks non-stacking generation, then status-only completion immediately permits generation', async () => {
  await fixture({ active: true });
  assert.equal(await generate(), 0);
  const [completed] = await query("update cards set status = 'complete' where id = $1 returning *", [original]);
  assert.ok(completed.completed_at);
  assert.equal(completed.remind_at, null);
  assert.deepEqual((await query('select last_completed_at from recurrence_sources'))[0].last_completed_at, completed.completed_at);
  assert.equal(await generate(), 1);
  assert.equal(await generate(), 0);
});

test('stacking catches up distinct missed dates and keeps only one future instance', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  assert.equal(await generate(), 4);
  assert.equal(await generate(), 0);
  const cards = await instances();
  assert.equal(new Set(cards.map(c => c.day)).size, 4);
  assert.deepEqual(cards.map(c => c.status), ['waiting', 'waiting', 'waiting', 'backlog']);
  await query("update cards set status = 'complete' where id = $1", [cards[0].id]);
  assert.equal(await generate(), 0);
});

test('daily catch-up records each missed date and leaves only today pending', async () => {
  await fixture({ daysAgo: 5 });
  assert.equal(await generate(), 5);
  assert.deepEqual((await instances()).map(c => c.status), [...Array(4).fill('canceled'), 'waiting']);
  assert.equal(await generate(), 0);
  await query("update cards set status = 'complete' where status = 'waiting'");
  assert.equal(await generate(), 1);
  assert.equal((await instances()).at(-1).status, 'backlog');
});

test('occurrence identity survives due-date edits and deletion; the same period is never regenerated', async () => {
  await fixture({ stack: true });
  await generate();
  const [card] = await instances();
  await query("update cards set due_at = now() + interval '10 days' where id = $1", [card.id]);
  assert.equal(await generate('Pacific/Honolulu'), 0);
  await query('delete from cards where id = $1', [card.id]);
  assert.equal(await generate(), 0);
});

test('database uniqueness rejects a duplicate scheduled occurrence', async () => {
  await fixture();
  await generate();
  await assert.rejects(query(`insert into cards (user_id, stream_id, title, status, recurrence_source_id, recurrence_date)
    select user_id, stream_id, title, 'complete', recurrence_source_id, recurrence_date
    from cards where recurrence_date is not null`), /duplicate key/);
});

test('legacy duplicate cards remain intact and block additional non-stacking cards', async () => {
  await fixture({ active: true });
  await db.exec('reset role; alter table cards disable trigger cards_recurring_insert');
  await query(`insert into cards (user_id, stream_id, title, status, is_recurring, recurrence_source_id, due_at)
    select user_id, stream_id, title, status, is_recurring, recurrence_source_id, due_at from cards`);
  await db.exec('alter table cards enable trigger cards_recurring_insert; set role authenticated');
  assert.equal(await generate(), 0);
  assert.equal((await query('select count(*)::integer as count from cards'))[0].count, 2);
});

test('cancellation stamps archive time, clears reminder, and reopening clears completion', async () => {
  await fixture({ active: true });
  const [card] = await query("update cards set status = 'canceled' where id = $1 returning *", [original]);
  assert.ok(card.completed_at);
  assert.equal(card.remind_at, null);
  assert.equal((await query('select last_completed_at from recurrence_sources'))[0].last_completed_at, null);
  await query("update cards set status = 'waiting' where id = $1", [original]);
  assert.equal((await query('select completed_at from cards'))[0].completed_at, null);
  assert.equal(await generate(), 0);
});

test('stopped sources and passed end dates do not generate', async () => {
  await fixture();
  await query('update recurrence_sources set stopped_at = now()');
  assert.equal(await generate(), 0);
  await query("update recurrence_sources set stopped_at = null, end_date = now() - interval '1 day'");
  assert.equal(await generate(), 0);
});

test('RLS limits generation to the authenticated owner; anonymous calls fail', async () => {
  await fixture();
  await query("select set_config('request.jwt.claim.sub', $1, false)", [other]);
  assert.equal(await generate(), 0);
  assert.equal((await query('select * from cards')).length, 0);
  await query("select set_config('request.jwt.claim.sub', '', false)");
  await assert.rejects(generate(), /Not authenticated/);
});

test('monthly last-day and clamping, weekday selection and multi-week interval use calendar dates', async () => {
  await fixture();
  const next = async (after, frequency, interval, monthDay, weekdays = null) =>
    (await query(`select public.next_recurrence_date($1::date,
      jsonb_populate_record(null::public.recurrence_sources, jsonb_build_object(
        'created_at', '2026-01-05T12:00:00Z', 'recurrence_timezone', 'America/New_York',
        'frequency', $2::text, 'interval', $3::integer, 'month_day', $4::integer, 'weekdays', $5::jsonb)))::text as day`,
    [after, frequency, interval, monthDay, weekdays]))[0].day;
  assert.equal(await next('2026-01-31', 'monthly', 1, 31), '2026-02-28');
  assert.equal(await next('2026-02-28', 'monthly', 1, 31), '2026-03-31');
  assert.equal(await next('2028-01-31', 'monthly', 1, -1), '2028-02-29');
  assert.equal(await next('2026-01-05', 'weekly', 1, null, '[1,3,5]'), '2026-01-07');
  assert.equal(await next('2026-01-09', 'weekly', 2, null, '[1,3,5]'), '2026-01-19');
  assert.equal(await next('2026-01-31', 'monthly', 2, 31), '2026-03-31');
});

test('timezone pins occurrence dates across devices and daylight saving changes', async () => {
  await fixture();
  await generate('America/New_York');
  assert.equal(await generate('Pacific/Auckland'), 0);
  assert.equal((await query('select recurrence_timezone from recurrence_sources'))[0].recurrence_timezone, 'America/New_York');
  const [row] = await query(`select
    extract(epoch from ('2026-03-09'::date::timestamp at time zone 'America/New_York') -
      ('2026-03-08'::date::timestamp at time zone 'America/New_York')) / 3600 as hours`);
  assert.equal(Number(row.hours), 23);
  await assert.rejects(generate('invalid/timezone'), /Invalid timezone/);
});

test('repeated completion requests preserve timestamps and cannot generate a second pending card', async () => {
  await fixture({ active: true });
  const [first] = await query("update cards set status = 'complete' where id = $1 returning completed_at", [original]);
  await generate();
  const [second] = await query("update cards set status = 'complete' where id = $1 returning completed_at", [original]);
  assert.deepEqual(first.completed_at, second.completed_at);
  assert.equal(await generate(), 0);
  assert.equal((await instances()).length, 1);
});

test('every-N-days respects its interval', async () => {
  await fixture({ frequency: 'every_n_days', interval: 3 });
  assert.equal(await generate(), 1);
  assert.equal((await instances())[0].day,
    (await query("select ((now() at time zone 'America/New_York')::date + 3)::text as day"))[0].day);
});

test('sources awaiting their first manual card do not race creation', async () => {
  await fixture();
  await query('delete from cards');
  assert.equal(await generate(), 0);
});

test('duplicate audit is read-only and finds legacy pending copies', async () => {
  await fixture({ active: true });
  await db.exec('reset role; alter table cards disable trigger cards_recurring_insert');
  await query(`insert into cards (user_id, stream_id, title, status, recurrence_source_id, due_at)
    select user_id, stream_id, title, status, recurrence_source_id, due_at from cards`);
  await db.exec('alter table cards enable trigger cards_recurring_insert; set role authenticated');
  const audit = await readFile(new URL('../supabase/audit_recurrence_duplicates.sql', import.meta.url), 'utf8');
  const results = await db.exec(audit);
  assert.equal(results[0].rows.length, 1);
  assert.equal(results[1].rows.length, 1);
  assert.equal((await query('select count(*)::integer as count from cards'))[0].count, 2);
});

test('older clients cannot bypass non-stacking guard with unkeyed inserts', async () => {
  await fixture();
  await generate();
  await assert.rejects(query(`insert into cards (user_id, stream_id, title, status, is_recurring, recurrence_source_id, due_at)
    values ($1, $2, 'Legacy generated copy', 'backlog', true, $3, now() + interval '1 day')`,
  [user, stream, source]), /already has a pending card/);
});

test('older stacking clients get an occurrence key and cannot duplicate a date', async () => {
  await fixture({ stack: true });
  await generate();
  await assert.rejects(query(`insert into cards (user_id, stream_id, title, status, is_recurring, recurrence_source_id, due_at)
    select user_id, stream_id, 'Legacy generated copy', status, true, recurrence_source_id, due_at
    from cards where recurrence_date is not null`), /duplicate key/);
});

const target = '00000000-0000-0000-0000-000000000006';
async function addTarget(state = 'in_progress') {
  await query("insert into streams (id, user_id, title, state, area) values ($1, $2, 'Target', $3, 'personal')", [target, user, state]);
}
const promote = () => query("select public.promote_due_cards('America/New_York') as count");

test('non-stacking rejects reopening an old occurrence while its successor is pending', async () => {
  await fixture();
  await generate();
  await assert.rejects(query("update cards set status = 'waiting' where id = $1", [original]), /already has a pending card/);
  assert.equal((await query('select status from cards where id = $1', [original]))[0].status, 'complete');
});

test('promotion cannot resurrect a completed card after another tab read its old status', async () => {
  await fixture({ active: true });
  await query("update cards set status = 'backlog' where id = $1", [original]);
  const snapshot = await query('select * from cards where id = $1', [original]);
  assert.equal(snapshot[0].status, 'backlog');
  await query("update cards set status = 'complete' where id = $1", [original]);
  await generate();
  await promote();
  const [persisted] = await query('select * from cards where id = $1', [original]);
  assert.equal(persisted.status, 'complete');
  assert.ok(persisted.completed_at);
});

test('promotion catches up overdue recurring and ordinary backlogs without advancing other active statuses', async () => {
  await fixture({ active: true, daysAgo: 2 });
  await query("update cards set status = 'backlog' where id = $1", [original]);
  await query("insert into cards (user_id, stream_id, title, status, due_at) values ($1,$2,'Ordinary overdue','backlog',now() - interval '2 days')", [user, stream]);
  assert.equal((await promote())[0].count, 2);
  assert.equal((await query('select status from cards where id = $1', [original]))[0].status, 'waiting');
  await query("update cards set status = 'in_progress' where id = $1", [original]);
  assert.equal((await promote())[0].count, 0);
  assert.equal((await query("select status from cards where title = 'Ordinary overdue'"))[0].status, 'waiting');
});

test('ordinary reminders still promote on their day, with future cards left alone', async () => {
  await fixture({ active: true });
  await query("update cards set due_at = null, remind_at = null where id = $1", [original]);
  await query(`insert into cards (user_id, stream_id, title, status, remind_at) values
    ($1,$2,'Today','priority_backlog',now()), ($1,$2,'Future','backlog',now() + interval '3 days')`, [user, stream]);
  assert.equal((await promote())[0].count, 1);
  assert.equal((await query("select status from cards where title = 'Today'"))[0].status, 'waiting');
  assert.equal((await query("select status from cards where title = 'Future'"))[0].status, 'backlog');
});

test('stream rehome preserves all cards, timestamps, and sources before deleting the stream', async () => {
  await fixture({ stack: true, daysAgo: 2 });
  await generate();
  await addTarget();
  const before = await query('select id, completed_at from cards order by id');
  await query('select public.delete_stream_rehoming($1,$2)', [stream, target]);
  assert.equal((await query('select * from streams where id = $1', [stream])).length, 0);
  assert.ok((await query('select stream_id from cards')).every(c => c.stream_id === target));
  assert.equal((await query('select stream_id from recurrence_sources'))[0].stream_id, target);
  assert.deepEqual(await query('select id, completed_at from cards order by id'), before);
});

test('a failed rehome rolls back source movement and keeps the original stream and history', async () => {
  await fixture();
  await addTarget();
  await db.exec(`reset role;
    create or replace function public.test_rehome_failure() returns trigger language plpgsql as
      $$ begin raise exception 'Simulated rehome failure'; end $$;
    create trigger test_rehome_failure before update of stream_id on cards for each row execute function public.test_rehome_failure();
    set role authenticated;`);
  await assert.rejects(query('select public.delete_stream_rehoming($1,$2)', [stream, target]), /Simulated rehome failure/);
  assert.equal((await query('select stream_id from recurrence_sources'))[0].stream_id, stream);
  assert.equal((await query('select stream_id from cards'))[0].stream_id, stream);
  assert.equal((await query('select id from streams where id = $1', [stream])).length, 1);
  await db.exec('reset role; drop trigger test_rehome_failure on cards; drop function public.test_rehome_failure(); set role authenticated');
});

test('direct deletion cannot cascade-delete card history; invalid and inactive targets are rejected', async () => {
  await fixture();
  await assert.rejects(query('delete from streams where id = $1', [stream]), /foreign key constraint/);
  await addTarget('complete');
  await assert.rejects(query('select public.delete_stream_rehoming($1,$2)', [stream, target]), /active stream/);
  await assert.rejects(query('select public.delete_stream_rehoming($1,$2)', [stream, stream]), /active stream/);
  assert.equal((await query('select * from cards')).length, 1);
});

test('occurrence identity cannot be edited even when due_at can', async () => {
  await fixture();
  await generate();
  await assert.rejects(query("update cards set recurrence_date = recurrence_date + 1 where recurrence_date is not null"), /cannot change its recurrence identity/);
});

const saveCard = async (id, status, changes) =>
  (await query('select row_to_json(public.save_card($1,$2,$3)) as card', [id, JSON.stringify(changes), status]))[0].card;
const saveStream = (state, decisions = [], area = 'personal') => query(
  "select row_to_json(public.save_stream($1,'Health',$2,null,$3,$4)) as stream",
  [stream, area, state, JSON.stringify(decisions)]);
const closingSources = () => query("select id from public.recurrences_for_stream($1,'America/New_York')", [stream]);
const createRecurring = async ({ frequency = 'daily', interval = 1, weekdays = null, monthDay = null, due = null, stack = false, title = 'New recurrence', status = 'backlog' } = {}) =>
  (await query(`select row_to_json(public.create_recurring_card($1,$2,$3,$4,null,$5,$6,$7,$8,$9,'America/New_York')) as card`,
    [title, stream, status, due, frequency, interval, weekdays === null ? null : JSON.stringify(weekdays), monthDay, stack]))[0].card;

test('first stacking generation catches up after late completion instead of resetting its schedule', async () => {
  await fixture({ stack: true, daysAgo: 3, active: true });
  await saveCard(original, 'in_progress', { status: 'complete' });
  assert.equal(await generate(), 4);
  assert.deepEqual((await instances()).map(c => c.status), ['waiting','waiting','waiting','backlog']);
});

test('legacy stacking scans holes but never duplicates already recorded dates', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  await query(`insert into cards (user_id,stream_id,title,status,is_recurring,recurrence_source_id,due_at,completed_at)
    values ($1,$2,'Existing later occurrence','complete',true,$3,now() - interval '1 day',now() - interval '1 day')`, [user,stream,source]);
  assert.equal(await generate(), 3); // -2, today, tomorrow; -1 already exists.
  assert.equal(await generate(), 0);
  assert.equal((await query("select * from cards where status not in ('complete','canceled')")).length, 3);
});

test('moving a recurring card moves all pending siblings and leaves completed storage intact', async () => {
  await fixture({ stack: true, daysAgo: 3 });
  await generate();
  await addTarget();
  const [dragged] = await instances();
  await saveCard(dragged.id, dragged.status, { stream_id: target });
  assert.ok((await query("select stream_id from cards where status not in ('complete','canceled')")).every(c => c.stream_id === target));
  assert.equal((await query('select stream_id from recurrence_sources'))[0].stream_id, target);
  assert.equal((await query('select stream_id from cards where id = $1', [original]))[0].stream_id, stream);
});

test('direct source movement also moves pending cards atomically for older clients', async () => {
  await fixture({ stack: true, daysAgo: 2 });
  await generate();
  await addTarget();
  await query('update recurrence_sources set stream_id = $1 where id = $2', [target,source]);
  assert.ok((await query("select stream_id from cards where status <> 'complete'")).every(c => c.stream_id === target));
});

test('stale card actions fail without overwriting a completed status or its timestamp', async () => {
  await fixture();
  const before = (await query('select completed_at from cards where id = $1', [original]))[0].completed_at;
  await assert.rejects(saveCard(original, 'in_progress', { status: 'waiting' }), /changed elsewhere/);
  assert.deepEqual((await query('select completed_at from cards where id = $1', [original]))[0].completed_at, before);
});

test('stream closure detects live sources with no pending cards and requires an explicit choice', async () => {
  await fixture();
  assert.equal((await closingSources()).length, 1);
  await assert.rejects(saveStream('complete'), /Choose move or stop/);
  await assert.rejects(query("update streams set state = 'complete' where id = $1", [stream]), /Choose move or stop/);
  await saveStream('complete', [{ source_id: source, action: 'stop' }]);
  assert.ok((await query('select stopped_at from recurrence_sources'))[0].stopped_at);
  assert.equal(await generate(), 0);
});

test('stream closure supports separate move and stop choices without deleting pending cards', async () => {
  await fixture({ active: true });
  await addTarget();
  const second = await createRecurring({ title: 'Second source' });
  await saveStream('canceled', [
    { source_id: source, action: 'move', stream_id: target },
    { source_id: second.recurrence_source_id, action: 'stop' },
  ]);
  assert.equal((await query('select state from streams where id = $1',[stream]))[0].state, 'canceled');
  assert.equal((await query('select stream_id from cards where id = $1',[original]))[0].stream_id, target);
  assert.equal((await query('select stream_id from cards where id = $1',[second.id]))[0].stream_id, stream);
  assert.ok((await query('select stopped_at from recurrence_sources where id = $1',[second.recurrence_source_id]))[0].stopped_at);
});

test('stream save rolls back recurrence choices when later metadata validation fails', async () => {
  await fixture({ active: true });
  await addTarget();
  await assert.rejects(saveStream('complete', [{ source_id: source, action: 'move', stream_id: target }], 'invalid-area'), /check constraint/);
  assert.equal((await query('select stream_id from recurrence_sources'))[0].stream_id, stream);
  assert.equal((await query('select stream_id from cards'))[0].stream_id, stream);
  assert.equal((await query('select state from streams where id = $1',[stream]))[0].state, 'in_progress');
});

test('ended and stopped sources do not ask for closure choices once their schedules are exhausted', async () => {
  await fixture();
  await query("update recurrence_sources set end_date = now() - interval '1 day'");
  assert.equal((await closingSources()).length, 0);
  await saveStream('complete');
  assert.equal(await generate(), 0);
});

test('generation skips legacy closed streams even if their sources were never stopped', async () => {
  await fixture();
  await db.exec('reset role; alter table streams disable trigger streams_closure');
  await query("update streams set state = 'complete' where id = $1", [stream]);
  await db.exec('alter table streams enable trigger streams_closure; set role authenticated');
  assert.equal(await generate(), 0);
});

test('new daily tasks without a due date are scheduled today and promoted immediately', async () => {
  await db.exec('set role authenticated');
  const card = await createRecurring();
  assert.equal(card.status, 'waiting');
  assert.ok(card.due_at);
  assert.ok(card.recurrence_date);
  assert.equal(await generate(), 0);
});

test('legacy undated pending tasks receive a schedule and catch-up promotion', async () => {
  await fixture({ active: true });
  await query("update cards set due_at = null, status = 'backlog' where id = $1", [original]);
  assert.ok(await generate() > 0);
  await promote();
  const [card] = await query('select * from cards where id = $1',[original]);
  assert.equal(card.status, 'canceled');
  assert.equal((await instances()).at(-1).status, 'waiting');
  assert.ok(card.due_at);
});

test('new weekly and monthly tasks start on the next matching calendar date', async () => {
  await db.exec('set role authenticated');
  const nextDow = Number((await query("select extract(dow from (now() at time zone 'America/New_York')::date + 2) as dow"))[0].dow);
  const weekly = await createRecurring({ frequency: 'weekly', weekdays: [nextDow] });
  assert.equal(weekly.recurrence_date, (await query("select ((now() at time zone 'America/New_York')::date + 2)::text as day"))[0].day);
  assert.equal(weekly.status, 'backlog');
  const monthly = await createRecurring({ frequency: 'monthly', monthDay: -1 });
  assert.equal(monthly.recurrence_date,
    (await query("select (date_trunc('month', now() at time zone 'America/New_York') + interval '1 month - 1 day')::date::text as day"))[0].day);
});

test('new every-N-days tasks start today, and subsequent periods retain their interval', async () => {
  await db.exec('set role authenticated');
  const card = await createRecurring({ frequency:'every_n_days', interval:3 });
  assert.equal(card.status,'waiting');
  await saveCard(card.id,card.status,{status:'complete'});
  await generate();
  const [next] = await query('select recurrence_date::text as day from cards where id <> $1',[card.id]);
  assert.equal(next.day, (await query("select ((now() at time zone 'America/New_York')::date + 3)::text as day"))[0].day);
});

test('failed recurring creation leaves no orphan source and validates patterns before scheduling', async () => {
  await db.exec('set role authenticated');
  await assert.rejects(createRecurring({ status:'invalid-status' }), /check constraint/);
  assert.equal((await query('select * from recurrence_sources')).length, 0);
  await assert.rejects(createRecurring({ frequency:'weekly', weekdays:[7] }), /Invalid weekdays/);
  await assert.rejects(createRecurring({ frequency:'monthly', monthDay:32 }), /Invalid monthly day/);
  assert.equal((await query('select * from recurrence_sources')).length, 0);
});

test('lifecycle RPCs cannot access another user cards or streams', async () => {
  await fixture({ active:true });
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  await assert.rejects(saveCard(original,'in_progress',{status:'complete'}), /Card not found/);
  await assert.rejects(saveStream('complete',[{source_id:source,action:'stop'}]), /Stream not found/);
  await assert.rejects(createRecurring(), /Choose an active stream/);
  assert.equal((await closingSources()).length, 0);
});

test('stacking batches resume at the cursor without losing or duplicating periods', async () => {
  await fixture({stack:true,daysAgo:1001});
  // Anchor the seed to a calendar day in the source timezone. Subtracting
  // 1001 UTC days can land on the previous local day across DST near midnight.
  await query(`update cards set due_at = seed.day, completed_at = seed.day
    from (select (((now() at time zone 'America/New_York')::date - 1001)
      + time '12:00') at time zone 'America/New_York' as day) seed
    where id = $1`, [original]);
  assert.equal(await generate(),1000);
  assert.equal(await generate(),2);
  assert.equal(await generate(),0);
  const days = (await instances()).map(c=>c.day);
  assert.equal(days.length,1002);
  assert.equal(new Set(days).size,1002);
});

test('legacy weekly sources with no timezone still schedule safely', async () => {
  await db.exec('set role authenticated');
  await query(`insert into recurrence_sources (id,user_id,stream_id,base_title,frequency,interval,weekdays)
    values ($1,$2,$3,'Legacy weekly','weekly',1,'[1,3,5]')`, [source,user,stream]);
  await query(`insert into cards (user_id,stream_id,title,status,is_recurring,recurrence_source_id)
    values ($1,$2,'Legacy weekly','backlog',true,$3)`,[user,stream,source]);
  assert.ok((await query('select due_at from cards'))[0].due_at);
});

test('recurrence pattern validation rejects malformed weekdays instead of looping', async () => {
  await fixture();
  await assert.rejects(query(`select public.next_recurrence_date(current_date,
    jsonb_populate_record(null::public.recurrence_sources, '{"frequency":"weekly","weekdays":[7]}'))`), /Invalid weekdays/);
});

test('exhausted legacy stacking history does not produce a false closure warning', async () => {
  await fixture({stack:true,daysAgo:3});
  await db.exec('reset role; alter table cards disable trigger cards_recurring_insert');
  for(const days of [2,1]) await query(`insert into cards (user_id,stream_id,title,status,is_recurring,recurrence_source_id,due_at)
    values ($1,$2,'Recorded occurrence','complete',true,$3,((now() at time zone 'America/New_York')::date - $4::integer)::timestamp at time zone 'America/New_York')`,[user,stream,source,days]);
  await db.exec('alter table cards enable trigger cards_recurring_insert; set role authenticated');
  await query("update recurrence_sources set end_date=now() - interval '1 day'");
  assert.equal((await closingSources()).length,0);
  await saveStream('complete');
});

test('ended stacking schedules with missing periods still require resolution and can catch up to their end date', async () => {
  await fixture({stack:true,daysAgo:3});
  await query("update recurrence_sources set end_date=now() - interval '1 day'");
  assert.equal((await closingSources()).length,1);
  await assert.rejects(saveStream('complete'), /Choose move or stop/);
  assert.equal(await generate(),2);
  assert.ok((await instances()).every(c=>c.status==='waiting'));
  assert.equal((await closingSources()).length,0);
});

for (const recurring of [false, true]) {
  for (const initial of ['backlog', 'priority_backlog', 'research', 'waiting', 'in_progress', 'complete', 'canceled']) {
    for (const field of ['due_at', 'remind_at']) {
      for (const offset of [-1, 0, 1]) {
        test(`${recurring ? 'recurring' : 'ordinary'} ${initial}: ${field} day ${offset} promotes only an eligible backlog`, async () => {
          const [calendar] = await query("select (((now() at time zone 'America/New_York')::date + $1::integer)::timestamp at time zone 'America/New_York') as instant", [offset]);
          const instant = calendar.instant.toISOString();
          const due = field === 'due_at' ? instant : null;
          const reminder = field === 'remind_at' ? instant : null;
          if (recurring) {
            await fixture({ active: true });
            await query("update recurrence_sources set recurrence_timezone = 'America/New_York' where id = $1", [source]);
            await query('update cards set status = $1, due_at = $2, remind_at = $3 where id = $4', [initial, due, reminder, original]);
          } else {
            await db.exec('set role authenticated');
            await query(`insert into cards (id,user_id,stream_id,title,status,due_at,remind_at)
              values ($1,$2,$3,'Ordinary dated task',$4,$5,$6)`, [original,user,stream,initial,due,reminder]);
          }
          const eligible = ['backlog', 'priority_backlog'].includes(initial) && offset <= 0;
          const before = await query('select completed_at,stream_id,title from cards where id = $1', [original]);
          assert.equal((await promote())[0].count, eligible ? 1 : 0);
          assert.equal((await query('select status from cards where id = $1', [original]))[0].status, eligible ? 'waiting' : initial);
          assert.deepEqual(await query('select completed_at,stream_id,title from cards where id = $1', [original]), before);
          assert.equal((await promote())[0].count, 0);
        });
      }
    }
  }
}

for (const trigger of ['due_at', 'remind_at']) test(`ordinary overdue ${trigger} promotes even when the other date is future`, async () => {
  await db.exec('set role authenticated');
  await query(`insert into cards (id,user_id,stream_id,title,status,due_at,remind_at) values
    ($1,$2,$3,'Separate triggers','priority_backlog',now() + make_interval(days => $4),now() + make_interval(days => $5))`,
  [original,user,stream,trigger === 'due_at' ? -2 : 2,trigger === 'remind_at' ? -2 : 2]);
  assert.equal((await promote())[0].count, 1);
});

test('ordinary undated backlogs stay put and promotion is restricted to the signed-in user', async () => {
  await db.exec('set role authenticated');
  await query(`insert into cards (id,user_id,stream_id,title,status)
    values ($1,$2,$3,'Undated task','backlog')`, [original,user,stream]);
  assert.equal((await promote())[0].count, 0);
  await query("update cards set due_at = now() - interval '2 days' where id = $1", [original]);
  await query("select set_config('request.jwt.claim.sub',$1,false)", [other]);
  assert.equal((await promote())[0].count, 0);
  await query("select set_config('request.jwt.claim.sub',$1,false)", [user]);
  assert.equal((await query('select status from cards where id = $1', [original]))[0].status, 'backlog');
  assert.equal((await promote())[0].count, 1);
});

const quickAction = async (id, status, changes) => (await query(
  'select public.save_card_with_undo($1,$2::jsonb,$3,$4) as result',
  [id, JSON.stringify(changes), status, 'America/New_York']))[0].result;
const undoAction = id => query('select public.undo_card_action($1)', [id]);
const cardSnapshot = async () => (await query("select jsonb_agg(to_jsonb(c) - 'updated_at' order by id) as cards from cards c"))[0].cards;

for (const [status, stack] of [['complete', false], ['complete', true], ['canceled', false]]) test(`Undo recurring ${status} restores reminders and bookkeeping (${stack ? 'stacking' : 'non-stacking'})`, async () => {
  await fixture({ active: true, stack });
  await generate();
  const before = await cardSnapshot();
  const settings = await recurrenceSettings();
  const result = await quickAction(original, 'in_progress', { status });
  assert.equal(result.card.status, status);
  assert.ok(result.card.completed_at);
  assert.equal(result.card.remind_at, null);
  await generate(); // A normal refresh must not invalidate Undo.
  await undoAction(result.undo_id);
  assert.deepEqual(await cardSnapshot(), before);
  const restored = await recurrenceSettings();
  assert.deepEqual(restored.last_completed_at, settings.last_completed_at);
  assert.deepEqual(restored.generated_through, settings.generated_through);
  await assert.rejects(undoAction(result.undo_id), /no longer available/);
});

test('Undo recurring drag restores source stream and pending siblings, preserving archived storage', async () => {
  await fixture({ active: true, stack: true });
  await generate();
  const target = '00000000-0000-0000-0000-000000000009';
  await query("insert into streams(id,user_id,title,state,area) values($1,$2,'Next','in_progress','personal')", [target,user]);
  const before = await cardSnapshot();
  const result = await quickAction(original,'in_progress',{stream_id:target,status:'research',position:12});
  assert.equal((await recurrenceSettings()).stream_id,target);
  await undoAction(result.undo_id);
  assert.equal((await recurrenceSettings()).stream_id,stream);
  assert.deepEqual(await cardSnapshot(),before);
});

test('Undo restores automatic Waiting provenance after advance and completion', async () => {
  await fixture({ active: true });
  await query("update cards set status='waiting',auto_promoted_from='priority_backlog' where id=$1",[original]);
  // Set provenance separately, just as the promotion RPC does for eligible rows.
  await query("update cards set auto_promoted_from='priority_backlog' where id=$1",[original]);
  const before=await cardSnapshot();
  for (const status of ['in_progress','complete']) {
    const action=await quickAction(original,'waiting',{status});
    await undoAction(action.undo_id);
    assert.deepEqual(await cardSnapshot(),before);
  }
});

for (const change of ['card','successor','source']) test(`Undo refuses to overwrite a subsequent ${change} edit`, async () => {
  await fixture({ active: true });
  const action=await quickAction(original,'in_progress',{status:'complete'});
  if(change==='source') await editRecurrence({base_title:'New title'});
  else await query('update cards set title=$1 where '+(change==='card'?'id=$2':'id<>$2'),['Changed later',original]);
  const before=await cardSnapshot();
  await assert.rejects(undoAction(action.undo_id),/changed since then/);
  assert.deepEqual(await cardSnapshot(),before);
});

test('Undo tokens are private, expire, and cannot be used by another user',async()=>{
  await fixture({active:true});
  const action=await quickAction(original,'in_progress',{status:'complete'});
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  await assert.rejects(undoAction(action.undo_id),/no longer available/);
  await assert.rejects(quickAction(original,'complete',{status:'in_progress'}),/Card not found/);
  assert.equal((await query('select * from card_action_undos')).length,0);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
  await db.exec('reset role');
  await query("update card_action_undos set expires_at=now()-interval '1 second' where id=$1",[action.undo_id]);
  await db.exec('set role authenticated');
  await assert.rejects(undoAction(action.undo_id),/no longer available/);
});

test('Undo ordinary completion restores the exact reminder and position',async()=>{
  await query("insert into cards(id,user_id,stream_id,title,status,remind_at,position) values($1,$2,$3,'Ordinary','research',now()+interval '2 days',7)",[original,user,stream]);
  await db.exec('set role authenticated');
  const before=await cardSnapshot();
  const action=await quickAction(original,'research',{status:'complete'});
  await undoAction(action.undo_id);
  assert.deepEqual(await cardSnapshot(),before);
});

test('Undo rejects a now-closed original stream without partial changes',async()=>{
  await fixture({active:true});
  const action=await quickAction(original,'in_progress',{status:'complete'});
  // Stop generation and close the stream using the normal transactional path.
  await query('select public.save_stream($1,$2,$3,$4,$5,$6::jsonb)',[stream,'Health','personal',null,'complete',JSON.stringify([{source_id:source,action:'stop'}])]);
  await assert.rejects(undoAction(action.undo_id),/changed since then|no longer active/);
  assert.equal((await query('select status from cards where id=$1',[original]))[0].status,'complete');
});

test('recurring creation saves notes on the first occurrence and keeps successor notes independent', async () => {
  const [{card}] = await query(`select row_to_json(public.create_recurring_card_with_notes(
    'New task',$1,'backlog',null,null,'daily',1,null,null,false,'America/New_York','  First card notes  ')) as card`, [stream]);
  assert.equal(card.notes, 'First card notes');
  assert.ok(card.recurrence_source_id);
  assert.equal((await query('select notes from cards where id=$1',[card.id]))[0].notes,'First card notes');
  await saveCard(card.id, card.status, {status:'complete'});
  await generate();
  const successors=await query('select notes from cards where recurrence_source_id=$1 and id<>$2',[card.recurrence_source_id,card.id]);
  assert.equal(successors.length,1);
  assert.equal(successors[0].notes,null);
});

test('a notes write failure rolls back both the new card and recurrence source', async () => {
  await db.exec(`reset role;
    create function public.reject_test_notes() returns trigger language plpgsql as $$
    begin if new.notes = 'reject test notes' then raise exception 'Notes write failed'; end if; return new; end $$;
    create trigger reject_test_notes before update on cards for each row execute function public.reject_test_notes();
    set role authenticated;`);
  try {
    await assert.rejects(query(`select public.create_recurring_card_with_notes(
      'Must roll back',$1,'backlog',null,null,'daily',1,null,null,false,'America/New_York','reject test notes')`,[stream]), /Notes write failed/);
    assert.equal((await query('select * from cards')).length,0);
    assert.equal((await query('select * from recurrence_sources')).length,0);
  } finally {
    await db.exec('reset role; drop trigger reject_test_notes on cards; drop function public.reject_test_notes(); set role authenticated;');
  }
});

async function prerequisiteFixture() {
  const [prerequisite] = await query(`insert into cards(user_id,stream_id,title,status) values($1,$2,'Buy domain name','backlog') returning *`, [user,stream]);
  const [dependent] = await query(`insert into cards(user_id,stream_id,title,status,prerequisite_card_id) values($1,$2,'Update DNS','research',$3) returning *`, [user,stream,prerequisite.id]);
  await db.exec('set role authenticated');
  return {prerequisite,dependent};
}

test('prerequisites save, survive movement and completion Undo, and can be removed', async () => {
  const {prerequisite,dependent} = await prerequisiteFixture();
  await saveCard(dependent.id,dependent.status,{title:'Configure DNS',prerequisite_card_id:prerequisite.id});
  const action=await quickAction(dependent.id,dependent.status,{status:'complete'});
  await undoAction(action.undo_id);
  const [restored]=await query('select * from cards where id=$1',[dependent.id]);
  assert.equal(restored.prerequisite_card_id,prerequisite.id);
  assert.equal(restored.status,dependent.status);
  await assert.rejects(query('delete from cards where id=$1',[prerequisite.id]),/foreign key/);
  await saveCard(dependent.id,dependent.status,{prerequisite_card_id:null});
  await query('delete from cards where id=$1',[prerequisite.id]);
  assert.equal((await query('select prerequisite_card_id from cards where id=$1',[dependent.id]))[0].prerequisite_card_id,null);
});

test('database rejects self links, cycles, missing and cross-account prerequisites', async () => {
  const {prerequisite,dependent} = await prerequisiteFixture();
  await assert.rejects(saveCard(dependent.id,dependent.status,{prerequisite_card_id:dependent.id}),/cycle/);
  await assert.rejects(saveCard(prerequisite.id,prerequisite.status,{prerequisite_card_id:dependent.id}),/cycle/);
  const [third]=await query(`insert into cards(user_id,stream_id,title,status,prerequisite_card_id) values($1,$2,'Third','backlog',$3) returning *`,[user,stream,dependent.id]);
  await assert.rejects(saveCard(prerequisite.id,prerequisite.status,{prerequisite_card_id:third.id}),/cycle/);
  await assert.rejects(saveCard(dependent.id,dependent.status,{prerequisite_card_id:other}),/Choose one of your cards/);
  await db.exec('reset role');
  const [otherStream]=await query(`insert into streams(user_id,title,state,area) values($1,'Other','in_progress','neutral') returning *`,[other]);
  const [otherCard]=await query(`insert into cards(user_id,stream_id,title,status) values($1,$2,'Private','research') returning *`,[other,otherStream.id]);
  await db.exec('set role authenticated');
  await assert.rejects(query('update cards set prerequisite_card_id=$1 where id=$2',[otherCard.id,dependent.id]),/Choose one of your cards/);
});

test('recurring creation links only the first occurrence and invalid links roll back creation', async () => {
  const {prerequisite}=await prerequisiteFixture();
  const create=id=>query(`select row_to_json(public.create_recurring_card_with_prerequisite(
    'DNS check',$1,'backlog',null,null,'daily',1,null,null,false,'America/New_York','Notes',$2)) as card`,[stream,id]);
  const [{card}]=await create(prerequisite.id);
  assert.equal(card.prerequisite_card_id,prerequisite.id);
  assert.equal(card.notes,'Notes');
  await saveCard(card.id,card.status,{status:'complete'});
  await generate();
  const [successor]=await query('select * from cards where recurrence_source_id=$1 and id<>$2',[card.recurrence_source_id,card.id]);
  assert.equal(successor.prerequisite_card_id,null);
  const before=await query('select id from recurrence_sources');
  await assert.rejects(create(other),/Choose one of your cards/);
  assert.deepEqual(await query('select id from recurrence_sources'),before);
});

test('service push claim generates recurring cards for subscribed owners and restores caller identity', async () => {
  await fixture({ stack: true, daysAgo: 2 });
  await db.exec('reset role');
  await query(`insert into push_subscriptions(user_id,endpoint,p256dh,auth,enabled_at)
    values ($1,'https://fcm.googleapis.com/test',repeat('a',87),repeat('a',22),now()-interval '1 day')`, [user]);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  await query('select * from claim_push_reminders()');
  const generated = await instances();
  assert.ok(generated.length >= 2);
  assert.ok(generated.every(card => card.user_id === user));
  assert.equal((await query('select auth.uid() as id'))[0].id, other);
  await query('select * from claim_push_reminders()');
  assert.equal((await instances()).length, generated.length);
});

const removeRecurrence = (changes = {}, expectedStatus = 'in_progress', ownerSource = source) =>
  query('select * from public.save_card_without_recurrence($1,$2::jsonb,$3,$4)',[original,JSON.stringify(changes),expectedStatus,ownerSource]);

test('removing recurrence converts pending cards, preserves history and stops generation', async () => {
  await fixture({stack:true,active:true,daysAgo:2});
  await generate();
  await saveCard(original,'in_progress',{status:'complete'});
  const [history]=await query('select * from cards where id=$1',[original]);
  const [pending]=await query("select * from cards where status not in ('complete','canceled') order by id limit 1");
  const before=await query("select * from cards where status not in ('complete','canceled') order by id");
  await query('select * from public.save_card_without_recurrence($1,$2::jsonb,$3,$4)',[pending.id,JSON.stringify({title:'One off',notes:'Keep me'}),pending.status,source]);
  assert.deepEqual((await query('select * from cards where id=$1',[original]))[0],history);
  const after=await query("select * from cards where status not in ('complete','canceled') order by id");
  assert.equal(after.length,before.length);
  for(let i=0;i<after.length;i++) {
    assert.equal(after[i].is_recurring,false);
    assert.equal(after[i].recurrence_source_id,null);
    assert.equal(after[i].recurrence_date,null);
    assert.equal(after[i].scheduled_date,null);
    assert.deepEqual(after[i].due_at,before[i].due_at);
    assert.deepEqual(after[i].remind_at,before[i].remind_at);
  }
  assert.ok((await recurrenceSettings()).stopped_at);
  assert.equal(await generate(),0);
  await saveCard(pending.id,pending.status,{status:'complete'});
  assert.equal(await generate(),0);
});

test('recurrence removal rolls back on invalid edits and rejects stale or foreign cards', async () => {
  await fixture({active:true});
  const before=await query('select * from cards');
  const settings=await recurrenceSettings();
  await assert.rejects(removeRecurrence({status:'invalid'}));
  assert.deepEqual(await query('select * from cards'),before);
  assert.deepEqual(await recurrenceSettings(),settings);
  await assert.rejects(removeRecurrence({},'backlog'),/changed elsewhere/);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  await assert.rejects(removeRecurrence(),/not found/);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
  await assert.rejects(query('update cards set recurrence_source_id=null,recurrence_date=null,scheduled_date=null,is_recurring=false where id=$1',[original]),/recurrence identity/);
});

for (const pattern of [
  {frequency:'daily'}, {frequency:'every_n_days',interval:3},
  {frequency:'weekly',weekdays:[0,1,2,3,4,5,6]}, {frequency:'monthly',monthDay:1},
]) test(`plain ${pattern.frequency} titles keep stacking and generation idempotent without rewriting legacy titles`, async () => {
  await fixture({...pattern,stack:true,daysAgo:70});
  await query("update cards set title = 'Take a walk - legacy date' where id = $1", [original]);
  assert.ok(await generate() > 1);
  const cards = await instances();
  assert.ok(cards.every(card => card.title === 'Take a walk'));
  assert.equal(await generate(), 0);
  assert.equal((await query('select title from cards where id = $1',[original]))[0].title, 'Take a walk - legacy date');
  // A schedule-only edit must not reintroduce a date suffix.
  await editRecurrence({interval:2});
  const pending = await query("select title from cards where status not in ('complete','canceled')");
  assert.ok(pending.length > 0);
  assert.ok(pending.every(card => card.title === 'Take a walk'));
  assert.equal((await query('select title from cards where id = $1',[original]))[0].title, 'Take a walk - legacy date');
});


for (const pattern of [
  { frequency: 'weekly', interval: 2, weekdays: [1], due: '2026-01-05', completed: '2026-01-12', calendar: '2026-01-19' },
  { frequency: 'monthly', interval: 6, monthDay: 1, due: '2026-01-01', completed: '2026-01-15', calendar: '2026-07-01' },
]) for (const stack of [false, true]) {
  test(`${pattern.frequency} late completion keeps the calendar (stack=${stack}) and remains idempotent`, async () => {
    await fixture({ ...pattern, stack });
    await query(`update recurrence_sources set created_at = $1::date::timestamp at time zone 'America/New_York',
      recurrence_timezone = 'America/New_York', generated_through = null, last_completed_at = $2::date::timestamp at time zone 'America/New_York'
      where id = $3`, [pattern.due, pattern.completed, source]);
    await query(`update cards set due_at = $1::date::timestamp at time zone 'America/New_York',
      completed_at = $2::date::timestamp at time zone 'America/New_York' where id = $3`, [pattern.due, pattern.completed, original]);
    const [history] = await query('select * from cards where id = $1', [original]);
    assert.ok(await generate() > 0);
    assert.equal((await instances())[0].day, pattern.calendar);
    assert.equal(await generate('Asia/Tokyo'), 0);
    assert.deepEqual((await query('select * from cards where id = $1', [original]))[0], history);
    if (!stack) assert.equal((await instances()).filter(c => c.status !== 'canceled').length, 1);
  });
}

test('unpinned weekly/monthly generation retains elapsed intervals and clamps short months including leap years', async () => {
  const next = async (day, frequency, interval = 1, extra = {}) => (await query(`select
    public.next_generated_recurrence_date($1::date, jsonb_populate_record(null::public.recurrence_sources, $2::jsonb))::text as day`,
  [day, JSON.stringify({ frequency, interval, stack_missed: false, ...extra })]))[0].day;
  assert.equal(await next('2026-01-13', 'weekly', 2), '2026-01-27');
  assert.equal(await next('2026-01-15', 'monthly', 6), '2026-07-15');
  assert.equal(await next('2026-01-31', 'monthly'), '2026-02-28');
  assert.equal(await next('2028-01-31', 'monthly'), '2028-02-29');
  assert.equal(await next('2026-02-28', 'monthly'), '2026-03-28');
  assert.equal(await next('2026-03-01', 'weekly'), '2026-03-08');
});

for (const status of ['complete', 'canceled']) test(`early unpinned ${status} uses the terminal day instead of a future scheduled slot`, async () => {
  await fixture({ active: true, frequency: 'weekly', interval: 2, weekdays: [] });
  await query(`update cards set due_at = ((now() at time zone 'America/New_York')::date + 7)::timestamp
    at time zone 'America/New_York' where id = $1`, [original]);
  const [pending] = await query('select * from cards where id = $1', [original]);
  assert.equal(await generate(), 0);
  assert.deepEqual((await query('select due_at from cards where id = $1', [original]))[0].due_at, pending.due_at);
  await saveCard(original, 'in_progress', { status });
  assert.equal(await generate(), 1);
  assert.equal((await instances())[0].day,
    (await query("select ((now() at time zone 'America/New_York')::date + 14)::text as day"))[0].day);
  assert.equal(await generate(), 0);
});

for (const stack of [false, true]) test(`stream closure and generation agree on the pinned monthly end date (stack=${stack})`, async () => {
  await fixture({ stack, frequency: 'monthly', interval: 6, monthDay: 1 });
  await query(`update recurrence_sources set created_at = '2026-01-01T05:00:00Z', recurrence_timezone = 'America/New_York',
    last_completed_at = '2026-01-15T05:00:00Z', end_date = '2026-07-10T04:00:00Z' where id = $1`, [source]);
  await query(`update cards set due_at = '2026-01-01T05:00:00Z', completed_at = '2026-01-15T05:00:00Z' where id = $1`, [original]);
  assert.equal((await closingSources()).length, 1);
  assert.equal(await generate(), 1);
  assert.equal(await generate(), 0);
});

test('Undo of a non-stacking weekly completion removes its successor and restores the completion boundary', async () => {
  await fixture({ active: true, frequency: 'weekly', interval: 2, weekdays: [1] });
  const before = await cardSnapshot();
  const settings = await recurrenceSettings();
  const result = await quickAction(original, 'in_progress', { status: 'complete' });
  assert.equal((await instances())[0].day,
    (await query("select next_recurrence_date((now() at time zone 'America/New_York')::date, s)::text as day from recurrence_sources s"))[0].day);
  await undoAction(result.undo_id);
  assert.deepEqual(await cardSnapshot(), before);
  const restored = await recurrenceSettings();
  assert.deepEqual(restored.last_completed_at, settings.last_completed_at);
  assert.deepEqual(restored.generated_through, settings.generated_through);
  assert.equal(await generate(), 0);
});

const bumpCard = async (id, amount = 1, unit = 'weeks', expected) => {
  const [card] = await query('select updated_at::text as version from cards where id=$1', [id]);
  return (await query('select public.bump_card($1,$2,$3,$4,$5) as result',
    [id, expected ?? card?.version, amount, unit, 'America/New_York']))[0].result;
};

test('bumping an ordinary overdue card moves its reminder, restores priority backlog, promotes on the new day, and supports Undo', async () => {
  await db.exec('set role authenticated');
  await query(`insert into cards(id,user_id,stream_id,title,status,due_at,remind_at,notes) values
    ($1,$2,$3,'Bump me','priority_backlog',now()-interval '10 days',now()-interval '30 days','Keep notes')`, [original,user,stream]);
  await promote();
  const before = await cardSnapshot();
  const result = await bumpCard(original);
  const [after] = await query(`select status, auto_promoted_from, notes,
    (due_at at time zone 'America/New_York')::date = (now() at time zone 'America/New_York')::date + 7 as next_week,
    remind_at = due_at as safe_reminder from cards where id=$1`, [original]);
  assert.deepEqual(after, {status:'priority_backlog',auto_promoted_from:null,notes:'Keep notes',next_week:true,safe_reminder:true});
  assert.equal((await promote())[0].count, 0);
  await undoAction(result.undo_id);
  assert.deepEqual(await cardSnapshot(), before);
  await bumpCard(original, 1, 'days');
  await query("update cards set due_at=now(), remind_at=null where id=$1", [original]);
  assert.equal((await promote())[0].count, 1);
  assert.equal((await query('select status from cards where id=$1',[original]))[0].status,'waiting');
});

test('bumping a non-stacking two-week occurrence by two weeks never creates an overlapping successor', async () => {
  await db.exec('set role authenticated');
  const card = await createRecurring({frequency:'weekly',interval:2,weekdays:[1],due:new Date().toISOString()});
  await generate();
  await promote();
  const before = await cardSnapshot();
  const settings = (await query('select * from recurrence_sources where id=$1',[card.recurrence_source_id]))[0];
  const result = await bumpCard(card.id, 2, 'weeks');
  assert.equal(result.card.status,'backlog');
  assert.equal(result.card.recurrence_date, card.recurrence_date);
  assert.equal(result.card.scheduled_date, card.scheduled_date);
  for(let i=0;i<3;i++) assert.equal(await generate(),0);
  assert.equal((await query('select count(*)::int as n from cards'))[0].n,1);
  const afterSettings = (await query('select * from recurrence_sources where id=$1',[card.recurrence_source_id]))[0];
  assert.deepEqual(afterSettings,settings);
  await undoAction(result.undo_id);
  assert.deepEqual(await cardSnapshot(),before);
  await bumpCard(card.id, 2, 'weeks');
  await quickAction(card.id,'backlog',{status:'complete'});
  const [next] = await query("select (due_at at time zone 'America/New_York')::date = next_recurrence_date((now() at time zone 'America/New_York')::date, s) as correct from cards join recurrence_sources s on s.id = recurrence_source_id where status not in ('complete','canceled')");
  assert.equal(next.correct,true);
});

test('bumping a stacking monthly occurrence leaves the next first-of-month generation intact', async () => {
  await db.exec('set role authenticated');
  const [date] = await query("select (date_trunc('month',now() at time zone 'America/New_York') at time zone 'America/New_York')::text as first");
  const card = await createRecurring({frequency:'monthly',monthDay:1,stack:true,due:date.first});
  const result = await bumpCard(card.id,1,'months');
  // Current month may be overdue: bump starts today, while source keeps the 1st.
  assert.equal(result.card.scheduled_date,card.scheduled_date);
  assert.equal(result.card.recurrence_date,card.recurrence_date);
  const [next] = await query("select * from cards where id<>$1",[card.id]);
  const [calendar] = await query("select ((date_trunc('month',now() at time zone 'America/New_York') + interval '1 month')::date)::text as day");
  assert.equal(next.scheduled_date.toISOString().slice(0,10),calendar.day);
  assert.equal(next.status,'backlog');
  assert.equal(await generate(),0);
  await undoAction(result.undo_id);
  assert.equal((await query('select count(*)::int as n from cards'))[0].n,1);
});

for (const [due, amount, unit, expected] of [
  ['2030-01-31T14:30:15Z',1,'months','2030-02-28T14:30:15.000Z'],
  ['2030-03-09T14:30:15Z',1,'days','2030-03-10T13:30:15.000Z'],
  ['2030-11-02T13:30:15Z',1,'weeks','2030-11-09T14:30:15.000Z'],
]) test(`bump calendar arithmetic: ${due} + ${amount} ${unit}`, async () => {
  await db.exec('set role authenticated');
  await query(`insert into cards(id,user_id,stream_id,title,status,due_at,remind_at)
    values($1,$2,$3,'Calendar test','research',$4::timestamptz,$4::timestamptz-interval '1 day')`,[original,user,stream,due]);
  const result = await bumpCard(original,amount,unit);
  assert.equal(new Date(result.card.due_at).toISOString(),expected);
  assert.equal(result.card.status,'backlog');
  assert.equal((await query("select (due_at at time zone 'America/New_York')::date - (remind_at at time zone 'America/New_York')::date as days from cards"))[0].days,1);
});

test('bump rejects stale dates, invalid inputs, terminal and undated cards, and unauthorized accounts',async () => {
  await db.exec('set role authenticated');
  await query("insert into cards(id,user_id,stream_id,title,status,due_at,updated_at) values($1,$2,$3,'Validation','waiting',now(),now()-interval '1 second')",[original,user,stream]);
  const [old] = await query('select updated_at::text as version from cards where id=$1',[original]);
  await saveCard(original,'waiting',{due_at:'2030-01-01T05:00:00Z'});
  await assert.rejects(bumpCard(original,1,'weeks',old.version),/changed elsewhere/);
  for(const [amount,unit] of [[0,'days'],[-1,'weeks'],[3651,'days'],[1,'years'],[null,'days'],[1,null]]) {
    await assert.rejects(bumpCard(original,amount,unit),/Choose 1/);
  }
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  await assert.rejects(bumpCard(original),/Card not found/);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
  await saveCard(original,'waiting',{status:'complete'});
  await assert.rejects(bumpCard(original),/unfinished card/);
  await saveCard(original,'complete',{status:'backlog',due_at:null});
  await assert.rejects(bumpCard(original),/unfinished card/);
  await db.exec('set role anon');
  await assert.rejects(bumpCard(original,1,'days',old.version),/permission denied/);
});


test('stacking occurrences can share a bumped due day without losing either schedule identity', async () => {
  await db.exec('set role authenticated');
  const card = await createRecurring({stack:true,due:new Date().toISOString()});
  const result = await bumpCard(card.id,1,'days');
  const rows = await query("select id, recurrence_date, (due_at at time zone 'America/New_York')::date::text as due from cards order by recurrence_date");
  assert.equal(rows.length,2);
  assert.equal(rows[0].due,rows[1].due);
  assert.notEqual(String(rows[0].recurrence_date),String(rows[1].recurrence_date));
  assert.equal(result.card.status,'backlog');
  assert.equal(await generate(),0);
});

test('legacy stacking sources establish their original calendar boundary before a bump', async () => {
  await fixture({active:true,stack:true,frequency:'monthly',monthDay:1});
  await query("update cards set due_at=date_trunc('month',now() at time zone 'America/New_York') at time zone 'America/New_York', remind_at=null where id=$1",[original]);
  const result = await bumpCard(original,3,'months');
  const [next] = await query("select (due_at at time zone 'America/New_York')::date::text as day from cards where id<>$1",[original]);
  const [calendar] = await query("select ((date_trunc('month',now() at time zone 'America/New_York')+interval '1 month')::date)::text as day");
  assert.equal(next.day,calendar.day);
  assert.equal(result.card.status,'backlog');
  assert.equal(await generate(),0);
});

test('Monday completion keeps Sunday, selected weekdays and anchored calendar rotations', async () => {
  const next = async (day, settings) => (await query(`select next_generated_recurrence_date($1::date,
    jsonb_populate_record(null::recurrence_sources, $2::jsonb))::text as day`,
  [day, JSON.stringify({ frequency: 'weekly', interval: 1, weekdays: [0], stack_missed: false,
    created_at: '2026-12-13T12:00:00Z', ...settings })]))[0].day;
  assert.equal(await next('2026-12-14'), '2026-12-20');
  assert.equal(await next('2026-12-14', { interval: 2 }), '2026-12-27');
  assert.equal(await next('2026-12-15', { weekdays: [1,4] }), '2026-12-17');
  assert.equal(await next('2027-02-02', { frequency: 'monthly', month_day: -1 }), '2027-02-28');
  assert.equal(await next('2027-02-28', { frequency: 'monthly', month_day: 31 }), '2027-03-31');
});

for (const frequency of ['daily', 'weekly', 'monthly']) test(`${frequency} rolls over on the exact source-local boundary and preserves history`, async () => {
  const [{ today, weekday, pin }] = await query(`select d::text as today, extract(dow from d)::int as weekday,
    extract(day from d)::int as pin from (select (now() at time zone 'Pacific/Kiritimati')::date d) x`);
  await fixture({ active: true, frequency, weekdays: [weekday], monthDay: pin });
  const period = {daily:'1 day', weekly:'7 days', monthly:'1 month'}[frequency];
  await query(`update recurrence_sources set recurrence_timezone='Pacific/Kiritimati',
    created_at = ($1::date - interval '2 months') at time zone 'Pacific/Kiritimati'`, [today]);
  await query(`update cards set due_at = ($1::date - $2::interval) at time zone 'Pacific/Kiritimati',
    notes='Keep me' where id=$3`, [today, period, original]);
  assert.equal(await generate('America/Los_Angeles'), 1);
  assert.equal(await generate('Asia/Tokyo'), 0);
  const [prior] = await query('select * from cards where id=$1',[original]);
  assert.equal(prior.status, 'canceled');
  assert.equal(prior.notes, 'Keep me');
  assert.ok(prior.completed_at);
  assert.equal(prior.remind_at, null);
  assert.equal((await recurrenceSettings()).last_completed_at, null);
  const [current] = await instances();
  assert.equal(current.day, today);
  assert.equal(current.status, 'waiting');
  assert.equal(current.auto_promoted_from, 'backlog');
});

for (const reason of ['bump','end','stopped','elapsed','before next weekday']) test(`no premature rollover for ${reason}`, async () => {
  await fixture({active:true, daysAgo: 8, frequency: reason === 'elapsed' ? 'every_n_days' : 'daily', interval: reason === 'elapsed' ? 3 : 1});
  if (reason === 'bump') await bumpCard(original, 2, 'weeks');
  if (reason === 'end') await query("update recurrence_sources set end_date = now() - interval '8 days'");
  if (reason === 'stopped') await query('update recurrence_sources set stopped_at=now()');
  if (reason === 'before next weekday') {
    await query("update cards set due_at=now()-interval '1 day'");
    await query(`update recurrence_sources set frequency='weekly', weekdays=jsonb_build_array(
      extract(dow from (now() at time zone 'America/New_York')::date - 1)::int)`);
  }
  const before = await cardSnapshot();
  assert.equal(await generate(), 0);
  assert.deepEqual(await cardSnapshot(), before);
});

const createWithMode = async ({ mode, frequency, interval = 1, stack = false, weekdays = null, pin = null, due = null }) => {
  await db.exec('set role authenticated');
  return (await query(`select row_to_json(public.create_recurring_card_with_prerequisite(
    'Maintenance',$1,'backlog',$2,null,$3,$4,$5,$6,$7,'America/New_York','First only',null,$8)) as card`,
    [stream,due,frequency,interval,weekdays,pin,stack,mode]))[0].card;
};

for (const [frequency, interval] of [['daily',1],['weekly',2],['monthly',4],['every_n_days',3]]) {
  for (const status of ['complete','canceled']) test(`${frequency} completion mode waits through overdue dates and uses ${status} day with Undo`, async () => {
    const card = await createWithMode({ mode:'completion', frequency, interval, weekdays:[0], pin:1, due:'2025-01-01T05:00Z' });
    const [settings] = await query('select * from recurrence_sources');
    assert.equal(settings.repeat_mode,'completion');
    assert.equal(settings.weekdays,null);
    assert.equal(settings.month_day,null);
    assert.equal(settings.stack_missed,false);
    assert.equal(card.notes,'First only');
    const before = await cardSnapshot();
    assert.equal(await generate('Asia/Tokyo'),0);
    assert.deepEqual(await cardSnapshot(),before);
    const result = await quickAction(card.id,card.status,{status});
    const [next] = await query(`select scheduled_date::text as day, notes, status from cards where id<>$1`,[card.id]);
    const [{expected}] = await query(`select ((now() at time zone 'America/New_York')::date +
      make_interval(months=>$1,days=>$2))::date::text as expected`,
    [frequency==='monthly'?interval:0,frequency==='monthly'?0:interval*(frequency==='weekly'?7:1)]);
    assert.deepEqual(next,{day:expected,notes:null,status:'backlog'});
    assert.equal(await generate(),0);
    await undoAction(result.undo_id);
    assert.deepEqual(await cardSnapshot(),before);
    assert.equal(await generate(),0);
  });
}

for (const stack of [true,false]) test(`calendar every three days keeps its phase on late completion and catches up (stack=${stack})`,async()=>{
  const [{today,first}] = await query(`select d::text today, ((d-9)::timestamp at time zone 'America/New_York') as first
    from (select (now() at time zone 'America/New_York')::date d) t`);
  const card=await createWithMode({mode:'calendar',frequency:'every_n_days',interval:3,stack,due:first});
  await saveCard(card.id,card.status,{status:'complete'});
  await query("update cards set completed_at=due_at+interval '1 day'");
  await query("update recurrence_sources set last_completed_at=(select completed_at from cards)");
  assert.equal(await generate(),stack?4:3);
  assert.equal(await generate(),0);
  const all = await instances();
  assert.equal(all[3].day,today);
  assert.deepEqual(all.map(c=>c.status),stack?['complete','waiting','waiting','waiting','backlog']:['complete','canceled','canceled','waiting']);
});

test('calendar every N days retains the original phase after a manual deferral', async()=>{
  const card=await createWithMode({mode:'calendar',frequency:'every_n_days',interval:3,
    due:(await query("select now()-interval '9 days' as day"))[0].day});
  await query("update cards set due_at=due_at+interval '5 days' where id=$1",[card.id]);
  assert.equal(await generate(),2);
  const all=await instances();
  assert.deepEqual(all.map(c=>c.status),['canceled','canceled','waiting']);
  assert.equal((await query("select scheduled_date=(now() at time zone 'America/New_York')::date as today from cards where status='waiting'"))[0].today,true);
});

test('mode changes recalculate the four-month interval, preserve wall time and history, then restore the first-of-month schedule', async()=>{
  await fixture({frequency:'monthly',interval:4,monthDay:1});
  await query(`update recurrence_sources set created_at='2026-11-08T17:00Z', recurrence_timezone='America/New_York',
    generated_through='2027-03-01', last_completed_at='2026-12-08T23:00Z'`);
  await query("update cards set completed_at='2026-12-08T23:00Z',due_at='2026-12-08T05:00Z'");
  await query(`insert into cards(user_id,stream_id,title,status,is_recurring,recurrence_source_id,due_at,remind_at,notes)
    values ($1,$2,'Custom title','backlog',true,$3,'2027-03-01T14:00Z','2027-02-28T13:00Z','keep')`,[user,stream,source]);
  const [history]=await query('select * from cards where id=$1',[original]);
  const old=await recurrenceSettings();
  const edited=await editRecurrence({repeat_mode:'completion'});
  assert.equal(edited.month_day,null);
  assert.equal(edited.repeat_mode,'completion');
  assert.equal(edited.schedule_revision,old.schedule_revision+1);
  await assert.rejects(editRecurrence({repeat_mode:'calendar',month_day:1},old),/changed elsewhere/);
  const [pending]=await instances();
  assert.equal(pending.due_at.toISOString(),'2027-04-08T13:00:00.000Z');
  assert.equal(pending.remind_at.toISOString(),'2027-04-07T12:00:00.000Z');
  assert.equal(pending.title,'Custom title');
  assert.equal(pending.notes,'keep');
  assert.equal(pending.day,'2027-03-01');
  await editRecurrence({repeat_mode:'calendar',month_day:1});
  assert.equal((await instances())[0].due_at.toISOString(),'2027-03-01T14:00:00.000Z');
  assert.deepEqual((await query('select * from cards where id=$1',[original]))[0],history);
});

test('switching a first occurrence to completion keeps its first due date and rejects stacking and invalid modes',async()=>{
  await fixture({active:true,frequency:'weekly',weekdays:[0]});
  const [initial]=await cardSnapshot();
  await editRecurrence({repeat_mode:'completion'});
  assert.equal((await cardSnapshot())[0].due_at,initial.due_at);
  await assert.rejects(editRecurrence({stack_missed:true}),/cannot stack/);
  await assert.rejects(editRecurrence({repeat_mode:'other'}),/Invalid repeat mode/);
  await assert.rejects(editRecurrence({repeat_mode:'calendar',weekdays:[]}),/weekday/);
  await assert.rejects(createWithMode({mode:'completion',frequency:'daily',stack:true}),/Invalid repeat mode/);
  await assert.rejects(createWithMode({mode:'calendar',frequency:'weekly'}),/weekday/);
  await assert.rejects(createWithMode({mode:'calendar',frequency:'monthly'}),/day of the month/);
  assert.equal((await query('select * from recurrence_sources')).length,1);
});

test('a first card bumped before switching to Last completion keeps its dates and notes', async()=>{
  await fixture({active:true,frequency:'monthly',monthDay:1});
  await query(`update cards set scheduled_date=current_date, due_at=now()+interval '10 days',
    remind_at=now()+interval '8 days', notes='keep' where id=$1`,[original]);
  const [before]=await cardSnapshot();
  await editRecurrence({repeat_mode:'completion',base_title:'New name'});
  const [after]=await cardSnapshot();
  assert.deepEqual(after,{...before,title:'New name'});
});

test('calendar to completion refuses extra pending siblings and honors the latest cancellation',async()=>{
  await fixture({stack:true,daysAgo:3});
  await generate();
  await assert.rejects(editRecurrence({repeat_mode:'completion',stack_missed:false}),/extra pending/);
  await query("update cards set status='canceled' where status='waiting'");
  await editRecurrence({frequency:'weekly',interval:3,repeat_mode:'completion',stack_missed:false});
  const [{correct}]=await query(`select scheduled_date=(now() at time zone 'America/New_York')::date+21 as correct
    from cards where status='backlog'`);
  assert.equal(correct,true);
  assert.equal(await generate(),0);
});

test('completion mode observes end dates, source ownership and stopped state',async()=>{
  await fixture({frequency:'weekly',weekdays:[4],interval:2});
  await editRecurrence({repeat_mode:'completion',end_date:'2020-01-01'});
  assert.equal(await generate(),0);
  assert.equal((await closingSources()).length,0);
  await editRecurrence({enabled:false,end_date:null});
  assert.equal(await generate(),0);
  await editRecurrence({enabled:true});
  await query("select set_config('request.jwt.claim.sub',$1,false)",[other]);
  assert.equal(await generate(),0);
  await assert.rejects(createWithMode({mode:'completion',frequency:'weekly'}),/active stream/);
  await query("select set_config('request.jwt.claim.sub',$1,false)",[user]);
  assert.equal(await generate(),1);
});

for (const mode of ['calendar','completion']) test(`Friday start and a late finish use a 30-day ${mode} interval without pinning Fridays`,async()=>{
  const card=await createWithMode({mode,frequency:'every_n_days',interval:30,due:'2026-12-18T05:00:00Z'});
  assert.equal(card.scheduled_date,'2026-12-18');
  await saveCard(card.id,card.status,{status:'complete'});
  await query("update cards set completed_at='2026-12-20T17:00Z'");
  await query("update recurrence_sources set last_completed_at='2026-12-20T17:00Z',end_date='2027-01-20T05:00Z'");
  assert.equal(await generate(),1);
  assert.equal((await instances())[1].day,mode==='calendar'?'2027-01-17':'2027-01-19');
  assert.equal(await generate(),0);
});

test('an unpinned three-month repeat starts today without a first due date', async()=>{
  const card=await createWithMode({mode:'completion',frequency:'monthly',interval:3});
  assert.equal(card.scheduled_date,(await query("select (now() at time zone 'America/New_York')::date::text as day"))[0].day);
  await quickAction(card.id,card.status,{status:'complete'});
  const [{day}]=await query("select ((now() at time zone 'America/New_York')::date+interval '3 months')::date::text as day");
  assert.equal((await instances())[1].day,day);
});

for (const override of [false,true]) test(`migration repairs Monday drift once and protects manual overrides (override=${override})`, async () => {
  await fixture({ frequency:'weekly', weekdays:[0] });
  await query(`update recurrence_sources set created_at='2026-12-01', recurrence_timezone='America/New_York',
    generated_through='2026-12-21', last_completed_at='2026-12-14T18:00Z'`);
  await query(`update cards set due_at='2026-12-13T05:00Z', completed_at='2026-12-14T18:00Z'`);
  const [history] = await query('select * from cards where id=$1',[original]);
  await query(`insert into cards(user_id,stream_id,title,status,is_recurring,recurrence_source_id,recurrence_date,due_at,remind_at)
    values ($1,$2,'Personal title','backlog',true,$3,'2026-12-21',$4,'2026-12-20T13:00Z')`,
    [user,stream,source,override ? '2026-12-22T14:00Z' : '2026-12-21T14:00Z']);
  const migration = await readFile(new URL('../supabase/migrations/20261217173948_calendar_rollover.sql', import.meta.url),'utf8');
  await db.exec('reset role');
  await db.exec(migration);
  const after = await cardSnapshot();
  await db.exec(migration);
  assert.deepEqual(await cardSnapshot(),after);
  assert.deepEqual((await query('select * from cards where id=$1',[original]))[0],history);
  const [pending] = await instances();
  assert.equal(pending.day,'2026-12-21');
  assert.equal(pending.title,'Personal title');
  assert.equal(pending.scheduled_date.toISOString().slice(0,10),override ? '2026-12-21' : '2026-12-20');
  assert.equal(pending.due_at.toISOString(),override ? '2026-12-22T14:00:00.000Z' : '2026-12-20T14:00:00.000Z');
  assert.equal(pending.remind_at.toISOString(),override ? '2026-12-20T13:00:00.000Z' : '2026-12-19T13:00:00.000Z');
});

test('a failed rollover insert rolls back cancellation, notes, reminder and cursor', async () => {
  await fixture({ active:true, daysAgo:2 });
  const before = await cardSnapshot();
  const settings = await recurrenceSettings();
  await db.exec(`reset role;
    alter table cards add constraint simulate_failure check (recurrence_date is null) not valid;
    set role authenticated`);
  try {
    await assert.rejects(generate(), /simulate_failure/);
    assert.deepEqual(await cardSnapshot(), before);
    assert.deepEqual(await recurrenceSettings(), settings);
  } finally {
    await db.exec('reset role; alter table cards drop constraint simulate_failure');
  }
});

for (const status of ['complete', 'canceled']) test(`early weekly ${status} skips the already recorded slot`, async () => {
  const [day] = await query(`select extract(dow from d+1)::int as weekday, (d+8)::text as successor
    from (select (now() at time zone 'America/New_York')::date d) x`);
  await fixture({active:true, frequency:'weekly', weekdays:[day.weekday]});
  await query("update cards set due_at = now() + interval '1 day'");
  const before = await cardSnapshot();
  const result = await quickAction(original, 'in_progress', { status });
  assert.equal((await instances())[0].day, day.successor);
  await undoAction(result.undo_id);
  assert.deepEqual(await cardSnapshot(), before);
});

test('repair restores a skipped weekday and frees the old key for the next occurrence', async () => {
  await fixture({frequency:'weekly', weekdays:[1,4]});
  await query(`update recurrence_sources set created_at='2026-12-01', recurrence_timezone='UTC',
    generated_through='2026-12-21', last_completed_at='2026-12-14T12:00Z'`);
  await query("update cards set completed_at='2026-12-14T12:00Z', due_at='2026-12-14T00:00Z'");
  await query(`insert into cards(user_id,stream_id,title,status,is_recurring,recurrence_source_id,due_at)
    values ($1,$2,'Next','backlog',true,$3,'2026-12-21T00:00Z')`, [user,stream,source]);
  await db.exec('reset role');
  await db.exec(await readFile(new URL('../supabase/migrations/20261217173948_calendar_rollover.sql', import.meta.url),'utf8'));
  await db.exec('set role authenticated');
  const [repaired] = await instances();
  assert.equal(repaired.scheduled_date.toISOString().slice(0,10), '2026-12-17');
  await query("update cards set status='complete' where id=$1", [repaired.id]);
  await query("update cards set completed_at='2026-12-17T12:00Z' where id=$1", [repaired.id]);
  await query("update recurrence_sources set last_completed_at='2026-12-17T12:00Z', end_date='2026-12-21T12:00Z'");
  assert.equal(await generate(), 1);
  assert.equal(await generate(), 0);
  assert.equal((await query("select scheduled_date::text as day from cards where status in ('backlog','waiting')"))[0].day,'2026-12-21');
});
