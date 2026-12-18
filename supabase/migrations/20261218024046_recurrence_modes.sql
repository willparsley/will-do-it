-- NULL preserves existing schedules and the old creation RPC. New clients
-- always choose a mode. No dates or account-specific data are migrated here.
begin;

alter table public.recurrence_sources add column if not exists repeat_mode text;
do $$
begin
  if not exists (select from pg_constraint where conrelid='public.recurrence_sources'::regclass
    and conname='recurrence_sources_repeat_mode_check') then
    alter table public.recurrence_sources add constraint recurrence_sources_repeat_mode_check check (
      repeat_mode is null or repeat_mode = 'calendar' or
      (repeat_mode = 'completion' and stack_missed is false and weekdays is null and month_day is null)
    );
  end if;
end;
$$;

create or replace function public.calendar_schedule(s public.recurrence_sources)
returns boolean language sql immutable security invoker set search_path = '' as $$
  select coalesce(s.repeat_mode = 'calendar', coalesce(s.stack_missed, false)
    or public.has_calendar_pin(s)
    or (coalesce(s.frequency, '') = 'daily' and coalesce(s.interval, 1) = 1));
$$;
revoke all on function public.calendar_schedule(public.recurrence_sources) from public, anon;
grant execute on function public.calendar_schedule(public.recurrence_sources) to authenticated, service_role;

create or replace function public.stamp_recurrence_settings()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if row(new.stream_id, new.base_title, new.frequency, new.interval, new.weekdays,
         new.month_day, new.stack_missed, new.end_date, new.stopped_at, new.repeat_mode)
     is distinct from
     row(old.stream_id, old.base_title, old.frequency, old.interval, old.weekdays,
         old.month_day, old.stack_missed, old.end_date, old.stopped_at, old.repeat_mode) then
    new.updated_at := clock_timestamp();
  end if;
  return new;
end;
$$;

create or replace function public.next_generated_recurrence_date(
  p_after date, p_source public.recurrence_sources
) returns date language plpgsql stable security invoker set search_path = '' as $$
declare
  step integer := greatest(coalesce(p_source.interval, 1), 1);
begin
  if public.calendar_schedule(p_source) then
    return public.next_recurrence_date(p_after, p_source);
  end if;
  case coalesce(p_source.frequency, 'daily')
    when 'weekly' then return p_after + step * 7;
    when 'monthly' then return (p_after + make_interval(months => step))::date;
    else return p_after + step;
  end case;
end;
$$;

create or replace function public.recurrence_cursor(p_source public.recurrence_sources)
returns date language plpgsql stable security invoker set search_path = '' as $$
declare
  scheduled date;
  completed date;
  tz text := coalesce(p_source.recurrence_timezone, 'UTC');
  result date;
begin
  select case when coalesce(p_source.stack_missed, false)
           then min(coalesce(scheduled_date, recurrence_date, (due_at at time zone tz)::date))
           else max(coalesce(scheduled_date, recurrence_date, (due_at at time zone tz)::date)) end,
         max((completed_at at time zone tz)::date)
    into scheduled, completed from public.cards
    where recurrence_source_id = p_source.id and user_id = auth.uid();
  result := coalesce(p_source.generated_through, scheduled,
    (p_source.created_at at time zone tz)::date, (now() at time zone tz)::date);
  -- Calendar every-N-days uses the scheduled slot as its phase. Skip
  -- elapsed slots without moving the cadence to the day of a late finish.
  if not coalesce(p_source.stack_missed, false) and not exists (
    select 1 from public.cards where recurrence_source_id = p_source.id
      and user_id = auth.uid() and status not in ('complete', 'canceled')
  ) then
    completed := greatest(completed, (p_source.last_completed_at at time zone tz)::date);
    if completed is not null then
      if p_source.repeat_mode = 'calendar' and p_source.frequency = 'every_n_days' then
        return result + greatest(0, (completed - result) / p_source.interval) * p_source.interval;
      end if;
      return completed;
    end if;
  end if;
  if not coalesce(p_source.stack_missed, false) then
    result := greatest(result, completed, (p_source.last_completed_at at time zone tz)::date);
  end if;
  return result;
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
    rollover := not coalesce(source.stack_missed, false) and public.calendar_schedule(source);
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
        if source.frequency = 'every_n_days' and pending.scheduled_date is not null then
          -- Bumps protect the deferred date without shifting every later slot.
          cursor_date := pending.scheduled_date +
            ((cursor_date - pending.scheduled_date) / source.interval) * source.interval;
        end if;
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

-- Overload the creation RPC so older clients retain the same signature.
create or replace function public.create_recurring_card_with_prerequisite(
  p_title text, p_stream_id uuid, p_status text, p_due_at timestamptz,
  p_remind_at timestamptz, p_frequency text, p_interval integer,
  p_weekdays jsonb, p_month_day integer, p_stack_missed boolean, p_timezone text,
  p_notes text, p_prerequisite_card_id uuid, p_repeat_mode text
) returns public.cards language plpgsql security invoker set search_path = '' as $$
declare
  card public.cards;
begin
  if p_repeat_mode is null or p_repeat_mode not in ('calendar','completion')
    or p_stack_missed is null or (p_repeat_mode = 'completion' and p_stack_missed)
    then raise exception 'Invalid repeat mode or stacking choice'; end if;
  if p_repeat_mode = 'completion' then
    p_weekdays := null;
    p_month_day := null;
  elsif p_frequency = 'weekly' and coalesce(jsonb_array_length(p_weekdays), 0) = 0 then
    raise exception 'Choose at least one weekday';
  elsif p_frequency = 'monthly' and p_month_day is null then
    raise exception 'Choose a day of the month';
  end if;
  card := public.create_recurring_card_with_prerequisite(p_title, p_stream_id, p_status,
    p_due_at, p_remind_at, p_frequency, case when p_frequency='daily' then 1 else p_interval end,
    p_weekdays, p_month_day, p_stack_missed, p_timezone, p_notes, p_prerequisite_card_id);
  update public.recurrence_sources set repeat_mode = p_repeat_mode
    where id = card.recurrence_source_id and user_id = auth.uid();
  return card;
end;
$$;
revoke all on function public.create_recurring_card_with_prerequisite(text,uuid,text,timestamptz,timestamptz,text,integer,jsonb,integer,boolean,text,text,uuid,text) from public, anon;
grant execute on function public.create_recurring_card_with_prerequisite(text,uuid,text,timestamptz,timestamptz,text,integer,jsonb,integer,boolean,text,text,uuid,text) to authenticated;

create or replace function public.save_recurrence(
  p_source_id uuid, p_expected_updated_at timestamptz, p_changes jsonb, p_timezone text
) returns public.recurrence_sources language plpgsql security invoker set search_path = '' as $$
declare
  original public.recurrence_sources;
  edited public.recurrence_sources;
  end_day date;
  pattern_changed boolean;
  pending public.cards;
  old_day date;
  new_day date;
  last_day date;
  new_due timestamptz;
  new_reminder timestamptz;
  next_state text;
  today date;
  cursor_day date;
  finished date;
  mode_changed boolean;
begin
  if auth.uid() is null then raise exception 'Not authenticated'; end if;
  if p_changes is null or jsonb_typeof(p_changes) <> 'object' or
     p_changes - array['base_title','stream_id','frequency','interval','weekdays',
       'month_day','stack_missed','end_date','enabled','repeat_mode'] <> '{}'::jsonb then
    raise exception 'Invalid recurrence changes';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = p_timezone) then
    raise exception 'Invalid timezone';
  end if;
  -- Match the stream -> source lock order used by generation and stream edits.
  perform id from public.streams where user_id = auth.uid() order by id for update;
  select * into original from public.recurrence_sources
    where id = p_source_id and user_id = auth.uid() for update;
  if not found then raise exception 'Recurrence source not found'; end if;
  if original.updated_at is distinct from p_expected_updated_at then
    raise exception 'This recurrence changed elsewhere. Close and reopen the recurrence editor.';
  end if;

  edited := jsonb_populate_record(original, p_changes - array['end_date','enabled']);
  edited.recurrence_timezone := coalesce(original.recurrence_timezone, p_timezone);
  if p_changes ? 'enabled' then
    if jsonb_typeof(p_changes->'enabled') <> 'boolean' then raise exception 'Invalid recurrence state'; end if;
    edited.stopped_at := case when (p_changes->>'enabled')::boolean then null else coalesce(original.stopped_at, now()) end;
  end if;
  if p_changes ? 'end_date' then
    end_day := (p_changes->>'end_date')::date;
    -- Keep the original instant if the source's local end day is unchanged.
    if end_day is distinct from (original.end_date at time zone edited.recurrence_timezone)::date then
      edited.end_date := end_day::timestamp at time zone edited.recurrence_timezone;
    end if;
  end if;
  if edited.base_title is null or btrim(edited.base_title) = '' then raise exception 'A title is required'; end if;
  if edited.frequency is null or edited.frequency not in ('daily','every_n_days','weekly','monthly')
     or edited.interval is null or edited.interval < 1 then raise exception 'Invalid recurrence pattern'; end if;
  if edited.frequency = 'daily' then edited.interval := 1; end if;
  if p_changes ? 'repeat_mode' and (edited.repeat_mode is null or edited.repeat_mode not in ('calendar','completion')) then
    raise exception 'Invalid repeat mode';
  end if;
  if edited.repeat_mode = 'completion' then
    if edited.stack_missed then raise exception 'Last completion cannot stack missed occurrences'; end if;
    edited.weekdays := null;
    edited.month_day := null;
  elsif edited.repeat_mode = 'calendar' then
    if edited.frequency = 'weekly' and coalesce(jsonb_array_length(edited.weekdays), 0) = 0 then
      raise exception 'Choose at least one weekday';
    elsif edited.frequency = 'monthly' and edited.month_day is null then
      raise exception 'Choose a day of the month';
    end if;
  end if;
  if edited.weekdays is not null then
    if jsonb_typeof(edited.weekdays) <> 'array' then raise exception 'Invalid weekdays'; end if;
    if exists (select 1 from jsonb_array_elements(edited.weekdays) value
      where value::text not in ('0','1','2','3','4','5','6')) then raise exception 'Invalid weekdays'; end if;
  end if;
  if edited.month_day is not null and edited.month_day <> -1 and edited.month_day not between 1 and 31 then
    raise exception 'Invalid monthly day';
  end if;
  if edited.stack_missed is null then raise exception 'Choose whether to stack missed occurrences'; end if;
  if edited.stream_id is null or not exists (select 1 from public.streams where id = edited.stream_id
    and user_id = auth.uid() and (state = 'in_progress' or
      (id = original.stream_id and edited.stopped_at is not null))) then
    raise exception 'Choose an active stream before enabling or moving this recurrence';
  end if;
  if coalesce(original.stack_missed, false) and not edited.stack_missed and
     (select count(*) from public.cards where recurrence_source_id = original.id
       and user_id = auth.uid() and status not in ('complete','canceled')) > 1 then
    raise exception 'Complete or cancel extra pending occurrences before turning off stacking';
  end if;

  today := (now() at time zone edited.recurrence_timezone)::date;
  mode_changed := public.calendar_schedule(original) <> public.calendar_schedule(edited);
  pattern_changed := (mode_changed and edited.repeat_mode is not null)
    or coalesce(original.frequency, 'daily') is distinct from edited.frequency
    or greatest(coalesce(original.interval, 1), 1) <> edited.interval
    or (edited.frequency = 'weekly' and coalesce(original.weekdays, '[]'::jsonb)
        is distinct from coalesce(edited.weekdays, '[]'::jsonb))
    or (edited.frequency = 'monthly' and
        coalesce(nullif(original.month_day, 0), extract(day from original.created_at at time zone edited.recurrence_timezone)::integer)
        is distinct from coalesce(nullif(edited.month_day, 0), extract(day from edited.created_at at time zone edited.recurrence_timezone)::integer));
  if pattern_changed then
    edited.schedule_revision := original.schedule_revision + 1;
    if edited.repeat_mode is not null then
      select greatest(max((completed_at at time zone edited.recurrence_timezone)::date),
        (original.last_completed_at at time zone edited.recurrence_timezone)::date)
      into finished from public.cards where recurrence_source_id = original.id
        and user_id = auth.uid() and status in ('complete','canceled');
    end if;
    cursor_day := public.recurrence_cursor(original);
    -- A completion/history boundary is not an occurrence to reschedule. Only
    -- transform the horizon when there is a pending slot being moved below.
    if edited.repeat_mode is null and exists (select 1 from public.cards where recurrence_source_id = original.id
      and user_id = auth.uid() and status not in ('complete','canceled')) then
      cursor_day := public.rescheduled_recurrence_date(cursor_day, original, edited);
    end if;
  end if;

  update public.recurrence_sources set base_title = btrim(edited.base_title),
    stream_id = edited.stream_id, frequency = edited.frequency, interval = edited.interval, repeat_mode = edited.repeat_mode,
    weekdays = edited.weekdays, month_day = edited.month_day, stack_missed = edited.stack_missed,
    end_date = edited.end_date, stopped_at = edited.stopped_at,
    recurrence_timezone = edited.recurrence_timezone, schedule_revision = edited.schedule_revision
    where id = original.id and user_id = auth.uid() returning * into edited;

  for pending in select * from public.cards where recurrence_source_id = original.id
    and user_id = auth.uid() and status not in ('complete','canceled')
    order by coalesce(scheduled_date, recurrence_date,
      (due_at at time zone edited.recurrence_timezone)::date), created_at, id for update
  loop
    old_day := coalesce(pending.scheduled_date, pending.recurrence_date,
      (pending.due_at at time zone edited.recurrence_timezone)::date, today);
    new_day := old_day;
    new_due := pending.due_at;
    new_reminder := pending.remind_at;
    next_state := pending.status;
    if pattern_changed then
      if edited.repeat_mode = 'completion' then
        -- No completed/canceled history means the first due date still applies.
        new_day := coalesce(public.next_generated_recurrence_date(finished, edited), old_day);
      elsif mode_changed and edited.repeat_mode = 'calendar' and finished is not null then
        new_day := public.next_recurrence_date(finished, edited);
      else
        new_day := public.rescheduled_recurrence_date(old_day, original, edited);
      end if;
      if last_day is not null and new_day <= last_day then
        new_day := public.next_recurrence_date(last_day, edited);
      end if;
      -- An early completion may already occupy the calculated slot.
      while edited.repeat_mode is not null and exists (
        select from public.cards where user_id = auth.uid() and recurrence_source_id = original.id
          and status in ('complete','canceled') and coalesce(scheduled_date, recurrence_date,
            (due_at at time zone edited.recurrence_timezone)::date) = new_day)
      loop
        new_day := public.next_generated_recurrence_date(new_day, edited);
      end loop;
      last_day := new_day;
      cursor_day := case when edited.repeat_mode is not null then new_day else greatest(cursor_day, new_day) end;
      -- A first occurrence may have an explicit or bumped date that differs
      -- from its reserved slot. Keep its due time and reminder verbatim.
      if edited.repeat_mode is distinct from 'completion' or finished is not null then
        new_due := (new_day + coalesce((pending.due_at at time zone edited.recurrence_timezone)::time, time '00:00'))
          at time zone edited.recurrence_timezone;
        if pending.remind_at is not null then
          new_reminder := (new_day + ((pending.remind_at at time zone edited.recurrence_timezone)::date
            - coalesce((pending.due_at at time zone edited.recurrence_timezone)::date, old_day))
            + (pending.remind_at at time zone edited.recurrence_timezone)::time)
            at time zone edited.recurrence_timezone;
        end if;
      end if;
      if pending.status = 'waiting' and pending.auto_promoted_from is not null
         and (new_due at time zone edited.recurrence_timezone)::date > today
         and (new_reminder is null or (new_reminder at time zone edited.recurrence_timezone)::date > today) then
        next_state := pending.auto_promoted_from;
      end if;
    end if;
    if pattern_changed or edited.base_title is distinct from original.base_title then
      update public.cards set
        title = case when edited.base_title is distinct from original.base_title then edited.base_title else pending.title end,
        due_at = new_due, remind_at = new_reminder, scheduled_date = new_day,
        status = next_state, updated_at = now()
        where id = pending.id and user_id = auth.uid();
    end if;
  end loop;
  if pattern_changed then
    update public.recurrence_sources set generated_through = cursor_day
      where id = original.id and user_id = auth.uid() returning * into edited;
  end if;
  perform public.promote_due_cards(p_timezone);
  return edited;
end;
$$;

commit;
