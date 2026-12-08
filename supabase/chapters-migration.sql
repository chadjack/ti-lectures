-- ============================================================================
-- Thomistic Institute Speaker Menu: Chapter-Scoped Voting Migration
-- ----------------------------------------------------------------------------
-- WARNING: This script discards all existing voters and votes data and
-- replaces the global voting schema with a chapter-scoped schema keyed by
-- chapter_slug.
--
-- Run this once in the Supabase SQL Editor before deploying the updated
-- frontend files to GitHub Pages.
-- ============================================================================

begin;

-- 1. Drop legacy views, functions, and tables
drop view if exists public.lecture_tallies cascade;
drop view if exists public.speaker_tallies cascade;

drop function if exists public.sign_in(text);
drop function if exists public.sign_in(text, text);
drop function if exists public.my_votes(uuid);
drop function if exists public.my_votes(text, uuid);
drop function if exists public.set_vote(uuid, text, boolean);
drop function if exists public.set_vote(text, uuid, text, boolean);
drop function if exists public.name_suggestions();
drop function if exists public.name_suggestions(text);

drop table if exists public.votes cascade;
drop table if exists public.voters cascade;

-- 2. Chapter-scoped voters and votes tables
create table public.voters (
  id              uuid primary key default gen_random_uuid(),
  chapter_slug    text not null check (chapter_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  name            text not null,
  normalized_name text not null,
  created_at      timestamptz not null default now(),
  unique (chapter_slug, normalized_name),
  unique (id, chapter_slug)
);

create table public.votes (
  chapter_slug text not null check (chapter_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  lecture_id   text not null check (btrim(lecture_id) <> ''),
  voter_id     uuid not null,
  created_at   timestamptz not null default now(),
  primary key (chapter_slug, lecture_id, voter_id),
  foreign key (voter_id, chapter_slug)
    references public.voters (id, chapter_slug)
    on delete cascade
);

create index votes_chapter_voter_idx on public.votes (chapter_slug, voter_id);

-- Lock down direct table access; all reads/writes go through views & RPCs.
alter table public.voters enable row level security;
alter table public.votes  enable row level security;

revoke all on public.voters from anon, authenticated;
revoke all on public.votes  from anon, authenticated;

-- 3. Public, chapter-scoped tally views
create view public.lecture_tallies as
select
  chapter_slug,
  lecture_id as id,
  count(*)::int as votes
from public.votes
group by chapter_slug, lecture_id;

create view public.speaker_tallies as
select
  chapter_slug,
  regexp_replace(lecture_id, '-\d+$', '') as id,
  count(distinct voter_id)::int as voters
from public.votes
group by chapter_slug, regexp_replace(lecture_id, '-\d+$', '');

grant select on public.lecture_tallies to anon, authenticated;
grant select on public.speaker_tallies to anon, authenticated;

-- 4. Chapter-scoped RPC functions

-- Sign in (or register) a voter within a chapter using lowercase + collapsed
-- whitespace matching, preserving the first-seen display spelling.
create function public.sign_in(p_chapter text, p_name text)
returns table (id uuid, name text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
  v_clean   text := btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g'));
  v_norm    text := lower(v_clean);
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    raise exception 'invalid chapter slug';
  end if;
  if char_length(v_clean) < 2 or char_length(v_clean) > 60 then
    raise exception 'name must be between 2 and 60 characters';
  end if;

  insert into public.voters (chapter_slug, name, normalized_name)
  values (v_chapter, v_clean, v_norm)
  on conflict (chapter_slug, normalized_name) do nothing;

  return query
    select v.id, v.name
    from public.voters v
    where v.chapter_slug = v_chapter
      and v.normalized_name = v_norm;
end;
$$;

-- Return the lecture IDs picked by a voter within a chapter.
create function public.my_votes(p_chapter text, p_voter uuid)
returns table (lecture_id text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    raise exception 'invalid chapter slug';
  end if;

  return query
    select v.lecture_id
    from public.votes v
    where v.chapter_slug = v_chapter
      and v.voter_id = p_voter;
end;
$$;

-- Idempotently add or remove a vote for a voter within a chapter.
create function public.set_vote(
  p_chapter text,
  p_voter   uuid,
  p_lecture text,
  p_on      boolean
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
  v_lecture text := btrim(coalesce(p_lecture, ''));
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    raise exception 'invalid chapter slug';
  end if;
  if v_lecture = '' then
    raise exception 'invalid lecture id';
  end if;
  if not exists (
    select 1 from public.voters
    where id = p_voter and chapter_slug = v_chapter
  ) then
    raise exception 'unknown voter for this chapter';
  end if;

  if p_on then
    insert into public.votes (chapter_slug, lecture_id, voter_id)
    values (v_chapter, v_lecture, p_voter)
    on conflict (chapter_slug, lecture_id, voter_id) do nothing;
  else
    delete from public.votes
    where chapter_slug = v_chapter
      and lecture_id = v_lecture
      and voter_id = p_voter;
  end if;
end;
$$;

-- Return the open roster of voter names for a single chapter.
create function public.name_suggestions(p_chapter text)
returns table (name text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    raise exception 'invalid chapter slug';
  end if;

  return query
    select v.name
    from public.voters v
    where v.chapter_slug = v_chapter
    order by lower(v.name), v.name;
end;
$$;

revoke all on function public.sign_in(text, text) from public;
revoke all on function public.my_votes(text, uuid) from public;
revoke all on function public.set_vote(text, uuid, text, boolean) from public;
revoke all on function public.name_suggestions(text) from public;

grant execute on function public.sign_in(text, text) to anon, authenticated;
grant execute on function public.my_votes(text, uuid) to anon, authenticated;
grant execute on function public.set_vote(text, uuid, text, boolean) to anon, authenticated;
grant execute on function public.name_suggestions(text) to anon, authenticated;

commit;
