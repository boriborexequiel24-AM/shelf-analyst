-- Shelf Analyst: faster date helpers (same results).
--
-- store_tz, local_day and local_start run on every order in most queries. With a
-- "set search_path" clause Postgres cannot inline a SQL function, so each call was
-- a separate function call with its own timezone lookup, and a range filter like
-- created_at >= local_start(day) could run once per row. These three now name
-- their table in full instead (shelf.store_settings) and have no set clause, so
-- the planner inlines them and looks the timezone up once per query. Every other
-- function keeps "set search_path = shelf, pg_temp".
--
-- The history start (first order day) is now local_day(min(created_at)) instead
-- of min(local_day(created_at)): the same day, read from the created_at index
-- instead of converting every order.
--
-- On the dashboard this halves the SQL time; "Customers, last 90 days" ran past
-- Supabase's 8-second statement limit before. Run in the SQL Editor after 010.

create or replace function shelf.store_tz() returns text
language sql stable
as $$
  select coalesce((select s.timezone from shelf.store_settings s where s.id = 1), 'UTC')
$$;

create or replace function shelf.local_day(p_ts timestamptz) returns date
language sql stable
as $$
  select (p_ts at time zone shelf.store_tz())::date
$$;

create or replace function shelf.local_start(p_day date) returns timestamptz
language sql stable
as $$
  select (p_day::timestamp at time zone shelf.store_tz())
$$;

create or replace function shelf.qa_period(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  d      date := data_through();
  f      date;
  per    text := coalesce(nullif(p->>'period', ''), case when p->>'from' is not null then 'custom' else 'last_30_days' end);
  s      date;
  e      date;
  notes  text[] := '{}';
begin
  if d is null then raise exception 'No sales data has been synced yet.'; end if;
  select local_day(min(o.created_at)) into f from orders o where o.cancelled_at is null;

  case per
    when 'yesterday'    then s := d; e := d;
    when 'last_7_days'  then s := d - 6; e := d;
    when 'last_30_days' then s := d - 29; e := d;
    when 'this_week'    then s := d - (extract(isodow from d)::integer - 1); e := d;
    when 'last_week'    then s := d - (extract(isodow from d)::integer - 1) - 7; e := s + 6;
    when 'this_month'   then s := date_trunc('month', d)::date; e := d;
    when 'last_month'   then s := (date_trunc('month', d) - interval '1 month')::date; e := date_trunc('month', d)::date - 1;
    when 'this_year'    then s := date_trunc('year', d)::date; e := d;
    when 'last_year'    then s := (date_trunc('year', d) - interval '1 year')::date; e := date_trunc('year', d)::date - 1;
    when 'all_time'     then s := f; e := d;
    when 'custom' then
      if p->>'from' is null then raise exception 'A custom period needs a "from" date (YYYY-MM-DD).'; end if;
      s := (p->>'from')::date;
      e := coalesce((p->>'to')::date, d);
    else
      raise exception 'Unknown period "%".', per;
  end case;

  if s > e then raise exception 'The period starts (%) after it ends (%).', s, e; end if;
  if s > d or e < f then
    raise exception 'No data for % to %: sales history runs from % to %.', s, e, f, d;
  end if;
  if e > d then e := d; notes := notes || format('Data only goes up to %s, so the period ends there.', d); end if;
  if s < f then s := f; notes := notes || format('Sales history starts on %s, so the period starts there.', f); end if;

  return jsonb_build_object('from', s, 'to', e, 'days', e - s + 1, 'period', per, 'notes', to_jsonb(notes));
end $$;

create or replace function shelf.qa_other_period(cur jsonb, p_mode text, p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  s      date := (cur->>'from')::date;
  e      date := (cur->>'to')::date;
  f      date;
  mode   text := coalesce(nullif(p_mode, ''), 'previous_period');
  os     date;
  oe     date;
  months integer;
  notes  text[] := '{}';
begin
  select local_day(min(o.created_at)) into f from orders o where o.cancelled_at is null;

  if mode = 'same_period_last_year' then
    os := (s - interval '1 year')::date; oe := (e - interval '1 year')::date;
  elsif mode = 'custom' then
    if p->>'other_from' is null or p->>'other_to' is null then
      raise exception 'A custom comparison needs "other_from" and "other_to" dates (YYYY-MM-DD).';
    end if;
    os := (p->>'other_from')::date; oe := (p->>'other_to')::date;
  elsif mode = 'previous_period' then
    months := (extract(year from e)::integer * 12 + extract(month from e)::integer)
            - (extract(year from s)::integer * 12 + extract(month from s)::integer) + 1;
    if s = date_trunc('month', s)::date and e = (date_trunc('month', e) + interval '1 month' - interval '1 day')::date then
      -- whole months: the same number of months just before
      os := (s - make_interval(months => months))::date; oe := s - 1;
    elsif s = date_trunc('month', s)::date and months = 1 then
      -- month to date: the same days of the month before
      os := (s - interval '1 month')::date; oe := (e - interval '1 month')::date;
    elsif s = date_trunc('year', s)::date and months > 1 then
      -- year to date: the same days last year
      os := (s - interval '1 year')::date; oe := (e - interval '1 year')::date;
    else
      os := s - (e - s + 1); oe := s - 1;
    end if;
  else
    raise exception 'Unknown comparison "%".', mode;
  end if;

  if os > oe then raise exception 'The comparison period starts (%) after it ends (%).', os, oe; end if;
  if oe < f then raise exception 'No sales history for % to % (history starts %).', os, oe, f; end if;
  if os < f then
    os := f; notes := notes || format('Sales history starts on %s, so the comparison period is shorter.', f);
  end if;
  return jsonb_build_object('from', os, 'to', oe, 'days', oe - os + 1, 'period', mode, 'notes', to_jsonb(notes));
end $$;

create or replace function shelf.dashboard_store() returns jsonb
language sql stable
set search_path = shelf, pg_temp
as $$
  select jsonb_build_object(
    'name', s.shop_name, 'currency', s.currency, 'timezone', s.timezone, 'data_through', s.data_through,
    'history_starts', (select local_day(min(o.created_at)) from orders o where o.cancelled_at is null))
  from store_settings s where s.id = 1
$$;
