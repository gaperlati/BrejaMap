-- BrejaMap: edit history with undo.
-- Run after 005_price_freshness_and_venue_tags.sql, in Supabase SQL Editor or via supabase db push.
-- Safe to run more than once. The API does not call anything new here, so it can run before or
-- after the code is deployed.
--
-- What it does:
-- 1. venue_history: the previous version of prices, happy hour, attributes and opening hours, kept
--    for 180 days. Triggers fill it, so every write path is covered.
-- 2. restore_venue(id, moment): puts a venue back as it was at that moment. SQL Editor only.

-- 1. History ------------------------------------------------------------------------------------

create table if not exists public.venue_history (
  id bigint generated always as identity primary key,
  venue_id uuid not null, -- no foreign key: the history outlives a deleted venue
  kind text not null check (kind in ('price', 'details')),
  old_row jsonb not null, -- no author ids, so deleting an account leaves nothing here
  changed_at timestamptz not null default now()
);

create index if not exists idx_venue_history_venue on public.venue_history(venue_id, changed_at);
create index if not exists idx_venue_history_changed_at on public.venue_history(changed_at);

-- Only the SQL Editor (table owner) reads or changes the history. The triggers below run as the
-- owner (security definer), so the API's role needs no privilege on the table.
alter table public.venue_history enable row level security;
revoke all on table public.venue_history from public, anon, authenticated, service_role;

create or replace function public.log_price_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.venue_history (venue_id, kind, old_row)
  select o.venue_id, 'price', to_jsonb(o) from old_rows o;
  delete from public.venue_history where changed_at < now() - interval '180 days';
  return null;
end;
$$;

create or replace function public.log_venue_details_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.venue_history (venue_id, kind, old_row)
  values (old.id, 'details', jsonb_build_object(
    'has_happy_hour', old.has_happy_hour,
    'happy_hour_details', old.happy_hour_details,
    'transmits_football', old.transmits_football,
    'accepts_reservations', old.accepts_reservations,
    'has_outdoor_area', old.has_outdoor_area,
    'opening_hours', old.opening_hours));
  return null;
end;
$$;

-- A changed price is a deleted row plus a new one (replace_venue_prices in 005), so deletes are
-- enough. Confirming a price only moves its date and is not recorded.
drop trigger if exists beer_prices_history on public.beer_prices;
create trigger beer_prices_history
  after delete on public.beer_prices
  referencing old table as old_rows
  for each statement execute function public.log_price_history();

drop trigger if exists venues_details_history on public.venues;
create trigger venues_details_history
  after update on public.venues
  for each row
  when ((old.has_happy_hour, old.happy_hour_details, old.transmits_football,
         old.accepts_reservations, old.has_outdoor_area, old.opening_hours)
    is distinct from (new.has_happy_hour, new.happy_hour_details, new.transmits_football,
         new.accepts_reservations, new.has_outdoor_area, new.opening_hours))
  execute function public.log_venue_details_history();

-- 2. Undo ---------------------------------------------------------------------------------------

-- Usage in docs/deploy.md. Returns the restored {venue, beer_prices}, or null when the venue does
-- not exist. A restore is recorded like any edit, so it can be undone too. Only changes made after
-- this migration first ran can be undone.
create or replace function public.restore_venue(p_venue_id uuid, p_at timestamptz)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_details jsonb;
begin
  -- Older versions are gone: going further back would remove prices without bringing any back.
  if p_at is null or p_at < now() - interval '180 days' then
    raise exception 'p_at must be within the last 180 days' using errcode = '22023';
  end if;

  perform 1 from public.venues where id = p_venue_id for update;
  if not found then
    return null;
  end if;

  delete from public.beer_prices where venue_id = p_venue_id and created_at > p_at;

  -- Rows that existed at p_at and were deleted later. They count as created now, so that this
  -- restore can be undone; updated_at keeps the date shown in the app.
  insert into public.beer_prices
  select r.*
  from (
    select distinct on (h.old_row ->> 'id') h.old_row
    from public.venue_history h
    where h.venue_id = p_venue_id and h.kind = 'price' and h.changed_at > p_at
      and (h.old_row ->> 'created_at')::timestamptz <= p_at
    order by h.old_row ->> 'id', h.changed_at
  ) x
  cross join lateral jsonb_populate_record(
    null::public.beer_prices, x.old_row || jsonb_build_object('created_at', now())
  ) r;

  -- The oldest version recorded after p_at is what the venue had at p_at.
  select h.old_row into v_details
  from public.venue_history h
  where h.venue_id = p_venue_id and h.kind = 'details' and h.changed_at > p_at
  order by h.changed_at, h.id
  limit 1;

  if v_details is not null then
    update public.venues
    set
      has_happy_hour = (v_details ->> 'has_happy_hour')::boolean,
      happy_hour_details = v_details ->> 'happy_hour_details',
      transmits_football = (v_details ->> 'transmits_football')::boolean,
      accepts_reservations = (v_details ->> 'accepts_reservations')::boolean,
      has_outdoor_area = (v_details ->> 'has_outdoor_area')::boolean,
      opening_hours = nullif(v_details -> 'opening_hours', 'null'::jsonb)
    where id = p_venue_id;
  end if;

  return public.venue_write_payload(p_venue_id);
end;
$$;

comment on function public.restore_venue(uuid, timestamptz) is
  'Puts the prices, happy hour, attributes and opening hours of a venue back as they were at a moment in the last 180 days. SQL Editor only; see docs/deploy.md.';

revoke all on function public.log_price_history() from public, anon, authenticated, service_role;
revoke all on function public.log_venue_details_history() from public, anon, authenticated, service_role;
revoke all on function public.restore_venue(uuid, timestamptz) from public, anon, authenticated, service_role;
