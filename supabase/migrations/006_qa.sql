-- Shelf Analyst: Slack Q&A.
-- The assistant answers questions with a fixed set of tools. Each tool is a SQL
-- function here, so every number in an answer comes from the database; the model
-- only picks tools and words the answer. Periods ("last month") and product names
-- are resolved here too, so the model never does date math or guesses a product.
-- qa_turns keeps each question and answer, for thread memory and to answer once.

-- ---------------------------------------------------------------- qa_turns

create table if not exists shelf.qa_turns (
  id           bigint generated always as identity primary key,
  channel      text        not null,
  thread_ts    text        not null,            -- the thread the answer goes in
  message_ts   text        not null,            -- the question's own Slack message
  user_id      text,
  question     text        not null,
  answer       text,
  status       text        not null default 'claimed' check (status in ('claimed', 'answered', 'failed')),
  reply_ts     text,                            -- our message in the thread ("Looking into it", then the answer)
  detail       jsonb       not null default '{}'::jsonb,  -- tools used, answer source, model, AI cost
  created_at   timestamptz not null default now(),
  answered_at  timestamptz,
  unique (channel, message_ts)                  -- Slack can send one message twice (app_mention + message, retries)
);

create index if not exists qa_turns_thread_idx on shelf.qa_turns (channel, thread_ts, id);

alter table shelf.qa_turns enable row level security;

-- Claim a question so it is answered once. p_need_known_thread: a thread reply
-- without an @mention is only answered in a thread the assistant is already in.
-- Returns { claimed, reason, id, history: [{question, answer}], store }.
create or replace function shelf.qa_claim(
  p_channel text, p_thread_ts text, p_message_ts text, p_user text, p_question text,
  p_need_known_thread boolean default false
)
returns jsonb
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
declare
  v_id bigint;
begin
  if p_need_known_thread and not exists (
    select 1 from qa_turns t where t.channel = p_channel and t.thread_ts = p_thread_ts
  ) then
    return jsonb_build_object('claimed', false, 'reason', 'not_our_thread');
  end if;

  insert into qa_turns (channel, thread_ts, message_ts, user_id, question)
  values (p_channel, p_thread_ts, p_message_ts, p_user, left(p_question, 2000))
  on conflict (channel, message_ts) do nothing
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('claimed', false, 'reason', 'duplicate');
  end if;

  return jsonb_build_object(
    'claimed', true,
    'reason', null,
    'id', v_id,
    'history', coalesce((
      select jsonb_agg(jsonb_build_object('question', h.question, 'answer', h.answer) order by h.id)
      from (
        select t.id, t.question, t.answer from qa_turns t
        where t.channel = p_channel and t.thread_ts = p_thread_ts and t.id < v_id and t.status = 'answered'
        order by t.id desc limit 6
      ) h
    ), '[]'::jsonb),
    'store', (
      select jsonb_build_object('name', s.shop_name, 'currency', s.currency, 'timezone', s.timezone,
                                'data_through', s.data_through,
                                'history_starts', (select min(local_day(o.created_at)) from orders o where o.cancelled_at is null),
                                'today', (now() at time zone s.timezone)::date)
      from store_settings s
    )
  );
end $$;

create or replace function shelf.qa_finish(p_id bigint, p_status text, p_answer text default null,
                                           p_reply_ts text default null, p_detail jsonb default '{}'::jsonb)
returns void
language sql volatile
set search_path = shelf, pg_temp
as $$
  update qa_turns
  set status = p_status, answer = p_answer, reply_ts = coalesce(p_reply_ts, reply_ts),
      detail = detail || coalesce(p_detail, '{}'::jsonb), answered_at = now()
  where id = p_id
$$;

-- ---------------------------------------------------------------- periods
-- p: { period, from, to }. Named periods count back from the last synced day
-- (yesterday, normally). Weeks start on Monday. Returns { from, to, days, period, notes }.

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
  select min(local_day(o.created_at)) into f from orders o where o.cancelled_at is null;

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

-- The period to compare with. mode: previous_period (the full months, month or
-- year to date, or same number of days just before), same_period_last_year, custom.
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
  select min(local_day(o.created_at)) into f from orders o where o.cancelled_at is null;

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

-- ---------------------------------------------------------------- products
-- Which SKUs a product name means. Empty: the whole store. A category name
-- ("serums"): every product of that type. Otherwise a SKU, an exact title, or
-- every word in the title; several matches is an error that lists them.
-- Returns { skus, scope, products }.

create or replace function shelf.qa_skus(p_product text)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  q      text := lower(trim(coalesce(p_product, '')));
  words  text[];
  hits   jsonb;
  n      integer;
begin
  if q = '' or q in ('all', 'all products', 'store', 'whole store', 'everything') then
    return jsonb_build_object('skus', null, 'scope', 'whole store', 'products', '[]'::jsonb);
  end if;

  -- A category
  select count(*), jsonb_build_object('skus', to_jsonb(array_agg(v.sku order by v.sku)), 'scope', 'category ' || min(p.product_type),
                                      'products', jsonb_agg(p.title order by p.title))
  into n, hits
  from variants v join products p on p.id = v.product_id
  where lower(p.product_type) in (q, regexp_replace(q, 'e?s$', ''));
  if n > 0 then return hits; end if;

  -- A SKU or an exact title
  select count(*), jsonb_build_object('skus', to_jsonb(array_agg(v.sku)), 'scope', 'product', 'products', jsonb_agg(p.title))
  into n, hits
  from variants v join products p on p.id = v.product_id
  where lower(v.sku) = q or lower(p.title) = q;
  if n = 1 then return hits; end if;

  -- Every word of the name
  words := regexp_split_to_array(q, '\s+');
  select count(*), jsonb_build_object('skus', to_jsonb(array_agg(v.sku order by v.sku)), 'scope', 'product',
                                      'products', jsonb_agg(p.title order by p.title))
  into n, hits
  from variants v join products p on p.id = v.product_id
  where (select bool_and(lower(p.title || ' ' || v.sku || ' ' || p.product_type) like '%' || w || '%') from unnest(words) w);
  if n = 1 then return hits; end if;
  if n > 1 then
    raise exception 'Several products match "%": %. Ask again with one of these names.',
      p_product, (select string_agg(t, ', ') from jsonb_array_elements_text(hits->'products') t);
  end if;
  raise exception 'No product matches "%". Use find_products to see the product names.', p_product;
end $$;

create or replace function shelf.qa_find_products(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  q     text := lower(trim(coalesce(p->>'query', '')));
  words text[] := case when q = '' then '{}'::text[] else regexp_split_to_array(q, '\s+') end;
  rows  jsonb;
begin
  with all_products as (
    select v.sku, p.title, p.product_type, v.price, p.status, local_day(p.created_at) as launched,
           lower(p.title || ' ' || v.sku || ' ' || p.product_type) as hay
    from variants v join products p on p.id = v.product_id
  ),
  every_word as (
    select * from all_products a
    where coalesce((select bool_and(a.hay like '%' || w || '%') from unnest(words) w), true)
  ),
  any_word as (
    select * from all_products a
    where (select bool_or(a.hay like '%' || w || '%') from unnest(words) w)
  ),
  picked as (
    select * from every_word
    union all
    select * from any_word where not exists (select 1 from every_word)
  )
  select jsonb_agg(jsonb_build_object('sku', sku, 'title', title, 'category', product_type, 'price', price,
                                      'status', status, 'launched', launched) order by title)
  into rows from picked;
  return jsonb_build_object('query', nullif(q, ''), 'count', coalesce(jsonb_array_length(rows), 0), 'products', coalesce(rows, '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------- tools

create or replace function shelf.qa_sales_summary(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per jsonb := qa_period(p);
  sc  jsonb := qa_skus(p->>'product');
  m   jsonb;
begin
  select to_jsonb(x) into m
  from (
    select s.*, round((s.gross_sales - s.discounts) / nullif(s.units, 0), 2) as avg_selling_price
    from period_summary((per->>'from')::date, (per->>'to')::date,
                        case when sc->'skus' = 'null'::jsonb then null
                             else array(select jsonb_array_elements_text(sc->'skus')) end) s
  ) x;
  if sc->>'scope' <> 'whole store' then
    -- Store-level ideas that mislead for one product
    m := m - 'aov' - 'returning_customer_pct';
  else
    m := m - 'avg_selling_price';
  end if;
  return jsonb_build_object('period', per, 'scope', sc - 'skus', 'metrics', m - 'cogs');
end $$;

create or replace function shelf.qa_compare_periods(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per   jsonb := qa_period(p);
  other jsonb := qa_other_period(per, p->>'compare_to', p);
  sc    jsonb := qa_skus(p->>'product');
  rows  jsonb;
begin
  select jsonb_agg(jsonb_build_object('metric', c.metric, 'current', c.current_value, 'previous', c.previous_value,
                                      'change', c.change, 'change_pct', c.change_pct))
  into rows
  from compare_periods((per->>'from')::date, (per->>'to')::date, (other->>'from')::date, (other->>'to')::date,
                       case when sc->'skus' = 'null'::jsonb then null
                            else array(select jsonb_array_elements_text(sc->'skus')) end) c
  where sc->>'scope' = 'whole store' or c.metric not in ('aov', 'returning_customer_pct');

  if sc->>'scope' <> 'whole store' then
    -- For products, the price actually paid explains a lot of moves.
    select rows || jsonb_build_array(jsonb_build_object('metric', 'avg_selling_price', 'current', a.v, 'previous', b.v,
                                                        'change', a.v - b.v, 'change_pct', pct_change(a.v, b.v)))
    into rows
    from (select round((s.gross_sales - s.discounts) / nullif(s.units, 0), 2) as v
          from period_summary((per->>'from')::date, (per->>'to')::date,
                              array(select jsonb_array_elements_text(sc->'skus'))) s) a,
         (select round((s.gross_sales - s.discounts) / nullif(s.units, 0), 2) as v
          from period_summary((other->>'from')::date, (other->>'to')::date,
                              array(select jsonb_array_elements_text(sc->'skus'))) s) b;
  end if;
  return jsonb_build_object('period', per, 'compared_with', other, 'scope', sc - 'skus', 'metrics', rows);
end $$;

create or replace function shelf.qa_top_products(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per     jsonb := qa_period(p);
  by_col  text := coalesce(nullif(p->>'rank_by', ''), 'net_sales');
  worst   boolean := coalesce(p->>'order', 'best') = 'worst';
  lim     integer := least(greatest(coalesce((p->>'limit')::integer, 5), 1), 10);
  cat     text := lower(trim(coalesce(p->>'category', '')));
  rows    jsonb;
  total   integer;
begin
  if by_col not in ('net_sales', 'units', 'gross_profit') then raise exception 'Unknown ranking "%".', by_col; end if;
  with perf as (
    select pp.* from product_performance((per->>'from')::date, (per->>'to')::date) pp
    where cat = '' or lower(pp.product_type) in (cat, regexp_replace(cat, 'e?s$', ''))
  ),
  ranked as (
    select perf.*, row_number() over (
             order by case by_col when 'units' then perf.units::numeric when 'gross_profit' then perf.gross_profit else perf.net_sales end
                      * case when worst then -1 else 1 end desc, perf.sku) as position
    from perf
  )
  select jsonb_agg(jsonb_build_object('position', position, 'sku', sku, 'title', title, 'category', product_type,
                                      'units', units, 'orders', orders, 'net_sales', net_sales, 'gross_profit', gross_profit,
                                      'gross_margin_pct', gross_margin_pct, 'share_of_store_sales_pct', revenue_share_pct)
                   order by position) filter (where position <= lim),
         count(*)
  into rows, total
  from ranked;
  if total = 0 then raise exception 'No products in category "%".', p->>'category'; end if;
  return jsonb_build_object('period', per, 'ranked_by', by_col, 'order', case when worst then 'worst first' else 'best first' end,
                            'category', nullif(p->>'category', ''), 'products_compared', total, 'products', rows);
end $$;

create or replace function shelf.qa_sales_trend(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per   jsonb := qa_period(p);
  sc    jsonb := qa_skus(p->>'product');
  s     date := (per->>'from')::date;
  e     date := (per->>'to')::date;
  days  integer := (per->>'days')::integer;
  grain text := coalesce(nullif(p->>'grain', ''), case when days <= 31 then 'day' when days <= 182 then 'week' else 'month' end);
  notes text[] := '{}';
  pts   jsonb;
  best  jsonb;
  low   jsonb;
begin
  if grain not in ('day', 'week', 'month') then raise exception 'Unknown grain "%".', grain; end if;
  if grain = 'day' and days > 92 then grain := 'week'; notes := notes || 'Too many days for a daily view, so this is weekly.'::text; end if;
  if grain = 'week' and days > 371 then grain := 'month'; notes := notes || 'Too many weeks for a weekly view, so this is monthly.'::text; end if;

  with b as (
    select date_trunc(grain, ds.day)::date as bucket,
           greatest(min(ds.day), s) as b_from, max(ds.day) as b_to,
           sum(ds.net_sales) as net_sales, sum(ds.units)::integer as units, sum(ds.orders)::integer as orders
    from daily_sales(s, e, case when sc->'skus' = 'null'::jsonb then null
                                else array(select jsonb_array_elements_text(sc->'skus')) end) ds
    group by 1
  ),
  b2 as (
    select b.*,
           (grain <> 'day' and (b.b_from > b.bucket
              or b.b_to < (b.bucket + case grain when 'week' then interval '6 days' else interval '1 month - 1 day' end)::date)) as partial
    from b
  )
  select jsonb_agg(jsonb_build_object('from', b_from, 'to', b_to, 'net_sales', net_sales, 'units', units,
                                      'orders', orders, 'partial', partial) order by bucket),
         (select jsonb_build_object('from', x.b_from, 'to', x.b_to, 'net_sales', x.net_sales)
          from b2 x where not x.partial or not exists (select 1 from b2 y where not y.partial)
          order by x.net_sales desc, x.bucket limit 1),
         (select jsonb_build_object('from', x.b_from, 'to', x.b_to, 'net_sales', x.net_sales)
          from b2 x where not x.partial or not exists (select 1 from b2 y where not y.partial)
          order by x.net_sales, x.bucket limit 1)
  into pts, best, low
  from b2;

  return jsonb_build_object('period', per, 'scope', sc - 'skus', 'grain', grain, 'notes', to_jsonb(notes),
                            'points', pts, 'highest', best, 'lowest', low);
end $$;

create or replace function shelf.qa_stock_levels(p jsonb, p_low_stock_days numeric default 14)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  sc   jsonb := qa_skus(p->>'product');
  rows jsonb;
begin
  select jsonb_agg(jsonb_build_object('sku', i.sku, 'title', i.title, 'available', i.available,
                                      'avg_daily_units', round(i.avg_daily_units, 1), 'days_of_cover', i.days_of_cover,
                                      'out_of_stock', i.available = 0,
                                      'low', i.available > 0 and i.days_of_cover < p_low_stock_days)
                   order by i.days_of_cover nulls last, i.sku)
  into rows
  from inventory_status(data_through()) i
  where sc->'skus' = 'null'::jsonb or i.sku in (select jsonb_array_elements_text(sc->'skus'));
  return jsonb_build_object('as_of', data_through(), 'low_stock_days', p_low_stock_days, 'scope', sc - 'skus',
                            'products', coalesce(rows, '[]'::jsonb));
end $$;

create or replace function shelf.qa_discount_codes(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per   jsonb := qa_period(p);
  rows  jsonb;
  all_n integer;
  coded integer;
begin
  select count(*), count(*) filter (where o.discount_code is not null) into all_n, coded
  from orders o
  where o.cancelled_at is null
    and o.created_at >= local_start((per->>'from')::date) and o.created_at < local_start((per->>'to')::date + 1);

  select jsonb_agg(x order by x.orders desc, x.code) into rows
  from (
    select o.discount_code as code, count(*)::integer as orders, sum(o.total_discounts) as discounts,
           sum(o.subtotal_price - o.total_discounts) as sales_after_discount,
           round(count(*)::numeric / nullif(all_n, 0) * 100, 1) as share_of_all_orders_pct
    from orders o
    where o.cancelled_at is null and o.discount_code is not null
      and o.created_at >= local_start((per->>'from')::date) and o.created_at < local_start((per->>'to')::date + 1)
    group by 1
    order by count(*) desc, 1
    limit 10
  ) x;
  return jsonb_build_object('period', per, 'orders', all_n, 'orders_with_a_code', coded,
                            'orders_with_a_code_pct', round(coded::numeric / nullif(all_n, 0) * 100, 1),
                            'codes', coalesce(rows, '[]'::jsonb));
end $$;

create or replace function shelf.qa_new_customers(p jsonb)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  per  jsonb := qa_period(p);
  s    record;
  rows jsonb;
begin
  select * into s from period_summary((per->>'from')::date, (per->>'to')::date);
  select jsonb_agg(jsonb_build_object('sku', n.sku, 'title', n.title, 'first_orders', n.first_orders,
                                      'share_pct', n.share_pct) order by n.first_orders desc, n.sku)
  into rows
  from (select * from new_customer_products((per->>'from')::date, (per->>'to')::date)
        order by first_orders desc, sku limit 5) n;
  return jsonb_build_object('period', per, 'orders', s.orders, 'new_customer_orders', s.new_customer_orders,
                            'returning_customer_pct', s.returning_customer_pct,
                            'first_purchases', coalesce(rows, '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------- qa_tools
-- Runs the model's tool calls in one go:
-- p_calls = [{ "call_id": "...", "name": "sales_summary", "arguments": {...} }, ...]
-- Returns { results: [{ call_id, name, ok, output | error }] }. A tool error is
-- returned to the model (so it can ask again or say what is missing), never raised.

create or replace function shelf.qa_tools(p_calls jsonb, p_low_stock_days numeric default 14)
returns jsonb
language plpgsql stable
set search_path = shelf, pg_temp
as $$
declare
  c       record;
  out     jsonb;
  results jsonb := '[]'::jsonb;
begin
  for c in select * from jsonb_to_recordset(coalesce(p_calls, '[]'::jsonb)) as x(call_id text, name text, arguments jsonb) loop
    begin
      out := case c.name
        when 'find_products'   then qa_find_products(coalesce(c.arguments, '{}'::jsonb))
        when 'sales_summary'   then qa_sales_summary(coalesce(c.arguments, '{}'::jsonb))
        when 'compare_periods' then qa_compare_periods(coalesce(c.arguments, '{}'::jsonb))
        when 'top_products'    then qa_top_products(coalesce(c.arguments, '{}'::jsonb))
        when 'sales_trend'     then qa_sales_trend(coalesce(c.arguments, '{}'::jsonb))
        when 'stock_levels'    then qa_stock_levels(coalesce(c.arguments, '{}'::jsonb), p_low_stock_days)
        when 'discount_codes'  then qa_discount_codes(coalesce(c.arguments, '{}'::jsonb))
        when 'new_customers'   then qa_new_customers(coalesce(c.arguments, '{}'::jsonb))
      end;
      if out is null then
        results := results || jsonb_build_array(jsonb_build_object('call_id', c.call_id, 'name', c.name, 'ok', false,
                                                                   'error', format('There is no tool called "%s".', c.name)));
      else
        results := results || jsonb_build_array(jsonb_build_object('call_id', c.call_id, 'name', c.name, 'ok', true, 'output', out));
      end if;
    exception when others then
      results := results || jsonb_build_array(jsonb_build_object('call_id', c.call_id, 'name', c.name, 'ok', false,
                                                                 'error', sqlerrm));
    end;
  end loop;
  return jsonb_build_object('results', results);
end $$;

-- ---------------------------------------------------------------- reset_demo_data: Q&A history goes too

create or replace function shelf.reset_demo_data() returns void
language plpgsql volatile
set search_path = shelf, pg_temp
as $$
begin
  if exists (select 1 from store_settings where shop_name <> 'Halden Skin') then
    raise exception 'reset_demo_data only runs on the Halden Skin demo store';
  end if;
  truncate qa_turns, alerts, inventory_snapshots, refund_lines, order_lines, orders, customers, variants, products, store_settings;
end $$;

-- Service role only (same rule as the earlier migrations).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    revoke execute on all functions in schema shelf from public, anon, authenticated;
    grant execute on all functions in schema shelf to service_role;
    grant all on all tables in schema shelf to service_role;
    grant usage on all sequences in schema shelf to service_role;
  end if;
end $$;
