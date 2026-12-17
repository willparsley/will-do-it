-- A selected weekday/month day is a calendar rule regardless of stacking.
begin;

create or replace function public.has_calendar_pin(s public.recurrence_sources)
returns boolean language sql immutable security invoker set search_path = '' as $$
  select coalesce(case s.frequency
    when 'weekly' then jsonb_array_length(s.weekdays) > 0
    when 'monthly' then s.month_day <> 0
    else false end, false);
$$;
revoke all on function public.has_calendar_pin(public.recurrence_sources) from public;
grant execute on function public.has_calendar_pin(public.recurrence_sources) to authenticated, service_role;

create or replace function public.next_generated_recurrence_date(
  p_after date, p_source public.recurrence_sources
) returns date language plpgsql stable security invoker set search_path = '' as $$
declare
  step integer := greatest(coalesce(p_source.interval, 1), 1);
begin
  if coalesce(p_source.stack_missed, false) or public.has_calendar_pin(p_source) then
    return public.next_recurrence_date(p_after, p_source);
  end if;
  case coalesce(p_source.frequency, 'daily')
    when 'weekly' then return p_after + step * 7;
    when 'monthly' then return (p_after + make_interval(months => step))::date;
    else return p_after + step;
  end case;
end;
$$;


-- One-time repair of successors matching the old elapsed-interval calculation.
-- Exclude initial cards, edited schedules, manual date overrides, duplicates and
-- stopped/closed series. A new revision frees the old key for a future slot.
do $$
declare
  s public.recurrence_sources;
  c public.cards;
  tz text;
  finished date;
  corrected date;
  due_time timestamp;
  reminder_time timestamp;
begin
  for s in select r.* from public.recurrence_sources r
    join public.streams t on t.id = r.stream_id and t.user_id = r.user_id
    where t.state = 'in_progress' and r.stopped_at is null
      and not coalesce(r.stack_missed, false) and public.has_calendar_pin(r)
    order by r.id for update of r
  loop
    tz := coalesce(s.recurrence_timezone, 'UTC');
    select * into c from public.cards where recurrence_source_id = s.id and user_id = s.user_id
      and status not in ('complete','canceled') for update;
    if not found or c.recurrence_date is null or c.recurrence_revision <> s.schedule_revision
      or c.scheduled_date is distinct from c.recurrence_date
      or (c.due_at at time zone tz)::date is distinct from c.scheduled_date
      or exists (select 1 from public.cards where recurrence_source_id = s.id and user_id = s.user_id
        and status not in ('complete','canceled') and id <> c.id) then continue; end if;

    select max((completed_at at time zone tz)::date) into finished from public.cards
      where recurrence_source_id = s.id and user_id = s.user_id and status in ('complete','canceled');
    if finished is null or c.scheduled_date <> (case when s.frequency = 'weekly'
      then finished + 7 * coalesce(s.interval, 1)
      else (finished + make_interval(months => coalesce(s.interval, 1)))::date end)
      then continue; end if;
    corrected := public.next_recurrence_date(finished, s);
    while exists (select 1 from public.cards where recurrence_source_id = s.id and user_id = s.user_id
      and id <> c.id and coalesce(scheduled_date, recurrence_date, (due_at at time zone tz)::date) = corrected)
    loop
      corrected := public.next_recurrence_date(corrected, s);
    end loop;
    if corrected = c.scheduled_date or corrected > (s.end_date at time zone tz)::date then continue; end if;
    due_time := corrected + (c.due_at at time zone tz)::time;
    reminder_time := (c.remind_at at time zone tz) + make_interval(days => corrected - c.scheduled_date);
    update public.cards set scheduled_date = corrected, due_at = due_time at time zone tz,
      remind_at = reminder_time at time zone tz, updated_at = now(),
      status = case when c.status = 'waiting' and c.auto_promoted_from is not null
        and least(corrected, reminder_time::date) > (now() at time zone tz)::date
        then c.auto_promoted_from else c.status end
      where id = c.id and user_id = s.user_id;
    update public.recurrence_sources set generated_through = corrected, schedule_revision = schedule_revision + 1
      where id = s.id and user_id = s.user_id;
  end loop;
end;
$$;

create or replace function public.generate_recurring_instances(p_timezone text)
returns integer language plpgsql security invoker set search_path = '' as $$
declare
  source public.recurrence_sources;
  cursor_date date;
  next_date date;
  today date;
  inserted integer;
  total integer := 0;
  batch_count integer;
  pending public.cards;
  rollover boolean;
  limit_day date;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    raise exception 'Invalid timezone';
  end if;

  -- Use a consistent stream -> source -> card lock order in all lifecycle RPCs.
  perform id from public.streams where user_id = auth.uid() order by id for update;
  -- Serialize callers per source and always re-check current database state.
  for source in
    select * from public.recurrence_sources
    where user_id = auth.uid() and stopped_at is null
    order by id for update
  loop
    if not exists (select 1 from public.streams where id = source.stream_id and user_id = auth.uid() and state = 'in_progress') then continue; end if;
    -- Older clients may create the source and initial card separately.
    -- Do not generate in the window before that initial card has been saved.
    if source.generated_through is null and not exists (
      select 1 from public.cards where recurrence_source_id = source.id and user_id = auth.uid()
    ) then continue; end if;
    source.recurrence_timezone := coalesce(source.recurrence_timezone, p_timezone);
    today := (now() at time zone source.recurrence_timezone)::date;

    -- Schedule legacy undated initial cards too; statuses are promoted by the
    -- conditional refresh RPC. Their stored history/identity is not rewritten.
    update public.cards set due_at = public.first_recurrence_date(source)::timestamp at time zone source.recurrence_timezone
      where recurrence_source_id = source.id and user_id = auth.uid() and due_at is null
        and recurrence_date is null and status not in ('complete', 'canceled');
    cursor_date := public.recurrence_cursor(source);
    update public.recurrence_sources set recurrence_timezone = source.recurrence_timezone, generated_through = cursor_date
      where id = source.id;
    limit_day := (source.end_date at time zone source.recurrence_timezone)::date;
    rollover := not coalesce(source.stack_missed, false) and
      (public.has_calendar_pin(source) or (coalesce(source.frequency, '') = 'daily' and coalesce(source.interval, 1) = 1));
    pending := null;
    if not coalesce(source.stack_missed, false) then
      select * into pending from public.cards where recurrence_source_id = source.id
        and user_id = auth.uid() and status not in ('complete','canceled') for update;
      if found then
        -- Legacy duplicates need manual resolution. A bump protects the card
        -- through its new due day, without moving the calendar itself.
        if not rollover or pending.due_at is null or exists (
          select 1 from public.cards where recurrence_source_id = source.id and user_id = auth.uid()
            and status not in ('complete','canceled') and id <> pending.id
        ) then continue; end if;
        cursor_date := greatest(pending.scheduled_date, (pending.due_at at time zone source.recurrence_timezone)::date);
        if cursor_date >= today then continue; end if;
      end if;
    end if;

    batch_count := 0;
    loop
      -- A future occurrence already covers the horizon, even after refresh.
      if coalesce(source.stack_missed, false) and cursor_date > today then exit; end if;
      next_date := public.next_generated_recurrence_date(cursor_date, source);
      if next_date > limit_day or (pending.id is not null and next_date > today) then exit; end if;

      -- Legacy occurrences reserve their scheduled dates even without a key.
      inserted := 0;
      if not exists (select 1 from public.cards where recurrence_source_id = source.id
        and user_id = auth.uid() and (coalesce(scheduled_date, recurrence_date,
          (due_at at time zone source.recurrence_timezone)::date) = next_date
          or (recurrence_revision = source.schedule_revision and recurrence_date = next_date))) then
        -- Check the slot before retiring the old card. Source locking
        -- serializes generation, and any insert failure rolls back cancellation.
        if pending.id is not null then
          update public.cards set status = 'canceled', updated_at = now()
            where id = pending.id and user_id = auth.uid();
        end if;
        insert into public.cards (user_id, stream_id, title, status, due_at,
          is_recurring, recurrence_source_id, recurrence_date, scheduled_date, recurrence_revision, auto_promoted_from, position)
        values (auth.uid(), source.stream_id, source.base_title,
          case when next_date <= today then 'waiting' else 'backlog' end,
          next_date::timestamp at time zone source.recurrence_timezone,
          true, source.id, next_date, next_date, source.schedule_revision,
          case when next_date <= today then 'backlog' else null end, 0)
        returning id into pending.id;
        inserted := 1;
        total := total + 1;
        if not rollover then pending.id := null; end if;
      end if;
      cursor_date := next_date;
      batch_count := batch_count + 1;
      -- One pending for non-stacking; stacking catches up and keeps one future
      -- instance. Bound very old sources to 1000 periods per refresh.
      if (not coalesce(source.stack_missed, false) and not rollover and inserted > 0)
        or (coalesce(source.stack_missed, false) and next_date > today)
        or batch_count >= 1000 then exit; end if;
    end loop;

    if batch_count = 0 then continue; end if;
    update public.recurrence_sources
      set generated_through = cursor_date, recurrence_timezone = source.recurrence_timezone
      where id = source.id;
  end loop;
  return total;
end;
$$;

create or replace function public.bump_card(
  p_card_id uuid, p_expected_updated_at timestamptz, p_amount integer,
  p_unit text, p_timezone text
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  card public.cards;
  tz text;
  today date;
  old_due timestamp;
  new_due timestamp;
  new_reminder timestamp;
  shift_days integer;
  target_status text;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  if p_amount is null or p_amount < 1 or p_amount > 3650
    or p_unit is null or p_unit not in ('days', 'weeks', 'months') then
    raise exception 'Choose 1–3650 days, weeks, or months';
  end if;
  if p_timezone is null or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    raise exception 'Invalid timezone';
  end if;
  -- Match save_card_with_undo lock order before reading the dates we will change.
  perform id from public.streams where user_id = auth.uid() order by id for update;
  perform id from public.recurrence_sources where user_id = auth.uid() order by id for update;
  select * into card from public.cards where id = p_card_id and user_id = auth.uid() for update;
  if not found then raise exception 'Card not found'; end if;
  if card.updated_at is distinct from p_expected_updated_at then
    raise exception 'This card changed elsewhere. Close and try again.';
  end if;
  if card.status in ('complete', 'canceled') or card.due_at is null then
    raise exception 'Choose an unfinished card with a due date';
  end if;
  -- Legacy sources may not have a persisted calendar boundary yet. Establish
  -- their normal generation horizon from the original due date before deferring.
  -- Non-stacking legacy cards must survive until their new due date is saved.
  -- Running the generator first could cancel the very card being bumped.
  update public.recurrence_sources s set recurrence_timezone = coalesce(s.recurrence_timezone, p_timezone),
    generated_through = coalesce(card.scheduled_date, card.recurrence_date,
      (card.due_at at time zone coalesce(s.recurrence_timezone, p_timezone))::date)
    where s.id = card.recurrence_source_id and s.user_id = auth.uid()
      and not coalesce(s.stack_missed, false) and s.generated_through is null;
  if exists (select 1 from public.recurrence_sources where id = card.recurrence_source_id
    and user_id = auth.uid() and generated_through is null) then
    perform public.generate_recurring_instances(p_timezone);
  end if;
  select recurrence_timezone into tz from public.recurrence_sources
    where id = card.recurrence_source_id and user_id = auth.uid();
  tz := coalesce(tz, p_timezone);
  today := (now() at time zone tz)::date;
  old_due := card.due_at at time zone tz;
  new_due := greatest(old_due::date, today) + old_due::time;
  -- Timestamp calendar arithmetic preserves wall time across DST and clamps months.
  new_due := new_due + case p_unit
    when 'days' then make_interval(days => p_amount)
    when 'weeks' then make_interval(days => p_amount * 7)
    else make_interval(months => p_amount) end;
  shift_days := new_due::date - old_due::date;
  if card.remind_at is not null then
    new_reminder := (card.remind_at at time zone tz) + make_interval(days => shift_days);
    -- An old early reminder must not immediately re-promote a deferred card.
    if new_reminder::date <= today then new_reminder := new_due; end if;
  end if;
  target_status := case when card.status = 'priority_backlog' or card.auto_promoted_from = 'priority_backlog'
    then 'priority_backlog' else 'backlog' end;
  return public.save_card_with_undo(card.id, jsonb_build_object(
    'due_at', new_due at time zone tz,
    'remind_at', new_reminder at time zone tz,
    'status', target_status
  ), card.status, p_timezone);
end;
$$;

commit;
