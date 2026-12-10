-- ============================================================================
-- Thomistic Institute Speaker Menu: Per-Chapter Admin Migration (Passcode Auth)
-- ----------------------------------------------------------------------------
-- Additive migration: preserves all existing voters and votes data.
-- Requires supabase/chapters-migration.sql to have been applied first.
--
-- Run this once in the Supabase SQL Editor before deploying the updated
-- frontend assets (assets/app.js and assets/styles.css) to GitHub Pages.
--
-- After running this migration, provision a passcode for each chapter by
-- running (in the Supabase SQL Editor, never committed to Git):
--
--   select public.set_chapter_admin_passcode('utulsa', 'replace-with-strong-passphrase');
--   select public.set_chapter_admin_passcode('cua',    'replace-with-strong-passphrase');
-- ============================================================================

begin;

-- 1. Ensure pgcrypto is available for bcrypt hashing (Supabase uses extensions schema)
create extension if not exists pgcrypto with schema extensions;

-- 2. Per-chapter admin credentials & brute-force lockout state
create table if not exists public.chapter_admins (
  chapter_slug    text primary key check (chapter_slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
  passcode_hash   text not null,
  failed_attempts int not null default 0,
  locked_until    timestamptz,
  updated_at      timestamptz not null default now()
);

alter table public.chapter_admins enable row level security;
revoke all on public.chapter_admins from public, anon, authenticated;

-- 3. Provisioning / rotation helper (SQL Editor / postgres / service_role only)
create or replace function public.set_chapter_admin_passcode(
  p_chapter  text,
  p_passcode text
)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
  v_pass    text := coalesce(p_passcode, '');
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    raise exception 'invalid chapter slug';
  end if;
  if char_length(btrim(v_pass)) < 8 then
    raise exception 'passcode must be at least 8 characters';
  end if;

  insert into public.chapter_admins (chapter_slug, passcode_hash, failed_attempts, locked_until, updated_at)
  values (v_chapter, crypt(v_pass, gen_salt('bf', 10)), 0, null, now())
  on conflict (chapter_slug) do update
    set passcode_hash   = excluded.passcode_hash,
        failed_attempts = 0,
        locked_until    = null,
        updated_at      = now();
end;
$$;

revoke all on function public.set_chapter_admin_passcode(text, text) from public, anon, authenticated;

-- 4. Private verification helper
-- Returns NULL on valid credentials, or an error string on failure.
-- Returning instead of raising allows failed_attempts / locked_until updates to commit.
create or replace function public._verify_chapter_admin(
  p_chapter  text,
  p_passcode text
)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_chapter  text := lower(btrim(coalesce(p_chapter, '')));
  v_row      public.chapter_admins%rowtype;
  v_attempts int;
begin
  if v_chapter !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' then
    return 'Invalid chapter.';
  end if;

  select * into v_row
  from public.chapter_admins
  where chapter_slug = v_chapter
  for update;

  if not found then
    return 'Invalid passcode.';
  end if;

  if v_row.locked_until is not null and v_row.locked_until > now() then
    return 'Too many failed attempts. Please try again later.';
  end if;

  if crypt(coalesce(p_passcode, ''), v_row.passcode_hash) <> v_row.passcode_hash then
    v_attempts := case
      when v_row.locked_until is not null and v_row.locked_until <= now() then 1
      else v_row.failed_attempts + 1
    end;

    update public.chapter_admins
    set failed_attempts = v_attempts,
        locked_until = case
          when v_attempts >= 5 then now() + interval '15 minutes'
          else null
        end
    where chapter_slug = v_chapter;

    if v_attempts >= 5 then
      return 'Too many failed attempts. Please try again in 15 minutes.';
    end if;
    return 'Invalid passcode.';
  end if;

  if v_row.failed_attempts > 0 or v_row.locked_until is not null then
    update public.chapter_admins
    set failed_attempts = 0,
        locked_until = null
    where chapter_slug = v_chapter;
  end if;

  return null;
end;
$$;

revoke all on function public._verify_chapter_admin(text, text) from public, anon, authenticated;

-- 5. Public chapter-scoped admin RPCs

-- Verify the chapter passcode and return all voters in that chapter with their vote counts.
create or replace function public.admin_list_voters(
  p_chapter  text,
  p_passcode text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter text := lower(btrim(coalesce(p_chapter, '')));
  v_err     text;
  v_voters  jsonb;
begin
  v_err := public._verify_chapter_admin(v_chapter, p_passcode);
  if v_err is not null then
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', t.id,
        'name', t.name,
        'vote_count', t.vote_count
      )
      order by lower(t.name), t.name
    ),
    '[]'::jsonb
  )
  into v_voters
  from (
    select
      vr.id,
      vr.name,
      count(vt.lecture_id)::int as vote_count
    from public.voters vr
    left join public.votes vt
      on vt.voter_id = vr.id
     and vt.chapter_slug = vr.chapter_slug
    where vr.chapter_slug = v_chapter
    group by vr.id, vr.name
  ) t;

  return jsonb_build_object(
    'ok', true,
    'voters', v_voters
  );
end;
$$;

-- Delete a single voter (and all of their votes via ON DELETE CASCADE) within the chapter.
create or replace function public.admin_remove_voter(
  p_chapter  text,
  p_passcode text,
  p_voter    uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter    text := lower(btrim(coalesce(p_chapter, '')));
  v_err        text;
  v_name       text;
  v_vote_count int := 0;
begin
  v_err := public._verify_chapter_admin(v_chapter, p_passcode);
  if v_err is not null then
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;

  select name into v_name
  from public.voters
  where id = p_voter
    and chapter_slug = v_chapter;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Voter not found in this chapter.');
  end if;

  select count(*)::int into v_vote_count
  from public.votes
  where voter_id = p_voter
    and chapter_slug = v_chapter;

  delete from public.voters
  where id = p_voter
    and chapter_slug = v_chapter;

  return jsonb_build_object(
    'ok', true,
    'voter_id', p_voter,
    'voter_name', v_name,
    'deleted_votes', v_vote_count
  );
end;
$$;

-- Delete all voters (and all votes via ON DELETE CASCADE) within the chapter.
create or replace function public.admin_clear_chapter(
  p_chapter  text,
  p_passcode text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_chapter     text := lower(btrim(coalesce(p_chapter, '')));
  v_err         text;
  v_voter_count int := 0;
  v_vote_count  int := 0;
begin
  v_err := public._verify_chapter_admin(v_chapter, p_passcode);
  if v_err is not null then
    return jsonb_build_object('ok', false, 'error', v_err);
  end if;

  select count(*)::int into v_vote_count
  from public.votes
  where chapter_slug = v_chapter;

  delete from public.voters
  where chapter_slug = v_chapter;

  get diagnostics v_voter_count = row_count;

  return jsonb_build_object(
    'ok', true,
    'deleted_voters', v_voter_count,
    'deleted_votes', v_vote_count
  );
end;
$$;

revoke all on function public.admin_list_voters(text, text) from public;
revoke all on function public.admin_remove_voter(text, text, uuid) from public;
revoke all on function public.admin_clear_chapter(text, text) from public;

grant execute on function public.admin_list_voters(text, text) to anon, authenticated;
grant execute on function public.admin_remove_voter(text, text, uuid) to anon, authenticated;
grant execute on function public.admin_clear_chapter(text, text) to anon, authenticated;

commit;
