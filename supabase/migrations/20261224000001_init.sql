-- Scheduler schema.
-- Every user table has row-level security. OAuth tokens live in their own
-- table that no browser role can read.

create type public.platform as enum ('instagram', 'x');
create type public.target_status as enum (
  'draft', 'scheduled', 'publishing', 'published', 'failed', 'needs_review'
);
create type public.account_status as enum ('active', 'needs_reconnect');
create type public.media_kind as enum ('image', 'video', 'gif');

-- ---------------------------------------------------------------------------
-- helpers
-- ---------------------------------------------------------------------------

create function public.is_valid_timezone(tz text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from pg_catalog.pg_timezone_names where name = tz);
$$;

create function public.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := pg_catalog.now();
  return new;
end;
$$;

-- True when the statement runs for a signed-in browser user (PostgREST sets
-- the role). The worker and the service role connect as other roles.
create function public.is_end_user()
returns boolean
language sql
stable
set search_path = ''
as $$
  select current_user in ('authenticated', 'anon');
$$;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------

create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  timezone text not null default 'UTC' check (public.is_valid_timezone(timezone)),
  email_alerts boolean not null default true,
  alert_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger users_touch before update on public.users
  for each row execute function public.touch_updated_at();

create function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  tz text := new.raw_user_meta_data ->> 'timezone';
begin
  if tz is null or not public.is_valid_timezone(tz) then
    tz := 'UTC';
  end if;
  insert into public.users (id, email, timezone)
  values (new.id, coalesce(new.email, ''), tz)
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_auth_user();

-- ---------------------------------------------------------------------------
-- social accounts and their tokens
-- ---------------------------------------------------------------------------

create table public.social_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  platform public.platform not null,
  platform_user_id text not null,
  username text not null,
  display_name text,
  avatar_url text,
  status public.account_status not null default 'active',
  status_reason text,
  scopes text[] not null default '{}',
  -- A mock account never talks to a platform. The worker routes it to the
  -- mock publisher and the UI labels it.
  is_mock boolean not null default false,
  -- Not secret: shown in the UI so the user can see when a token runs out.
  access_expires_at timestamptz,
  last_refreshed_at timestamptz,
  -- Set from a platform's rate-limit headers. The worker will not call the
  -- platform for this account before this time.
  rate_limited_until timestamptz,
  connected_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, platform, platform_user_id),
  unique (id, user_id, platform)
);

create index social_accounts_user_idx on public.social_accounts (user_id);

create trigger social_accounts_touch before update on public.social_accounts
  for each row execute function public.touch_updated_at();

-- Encrypted with AES-256-GCM by the app before it gets here. RLS is on and
-- there are no policies and no grants, so only the service role and the
-- worker's direct connection can read it.
create table public.social_account_tokens (
  account_id uuid primary key references public.social_accounts (id) on delete cascade,
  access_token_enc text not null,
  refresh_token_enc text,
  access_expires_at timestamptz,
  -- When the current access token was issued. Instagram will not refresh a
  -- token younger than 24 hours.
  access_issued_at timestamptz not null default now(),
  token_version integer not null default 1,
  updated_at timestamptz not null default now()
);

create trigger social_account_tokens_touch before update on public.social_account_tokens
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- media
-- ---------------------------------------------------------------------------

create table public.media (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  storage_path text not null,
  filename text not null,
  mime_type text not null,
  kind public.media_kind not null,
  size_bytes bigint not null check (size_bytes > 0),
  width integer check (width is null or width > 0),
  height integer check (height is null or height > 0),
  duration_ms integer check (duration_ms is null or duration_ms >= 0),
  created_at timestamptz not null default now(),
  unique (user_id, storage_path),
  unique (id, user_id),
  -- Files live under a folder named after their owner.
  check (storage_path like user_id::text || '/%')
);

create index media_user_filename_idx on public.media (user_id, lower(filename));
create index media_user_created_idx on public.media (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- posts and targets
-- ---------------------------------------------------------------------------

create table public.posts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  caption text not null default '',
  source text not null default 'manual' check (source in ('manual', 'csv', 'bulk')),
  import_batch_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create index posts_user_created_idx on public.posts (user_id, created_at desc);

create trigger posts_touch before update on public.posts
  for each row execute function public.touch_updated_at();

create table public.post_media (
  post_id uuid not null,
  media_id uuid not null,
  user_id uuid not null,
  position integer not null check (position >= 0),
  primary key (post_id, position),
  unique (post_id, media_id),
  -- The composite keys stop one user's post from pointing at another
  -- user's media, even with a forged id.
  foreign key (post_id, user_id) references public.posts (id, user_id) on delete cascade,
  foreign key (media_id, user_id) references public.media (id, user_id) on delete restrict
);

create index post_media_media_idx on public.post_media (media_id);
create index post_media_user_idx on public.post_media (user_id);

-- One row per post per account. This is the unit the worker publishes.
create table public.post_targets (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null,
  user_id uuid not null,
  account_id uuid not null,
  platform public.platform not null,
  -- Null means "use the post's caption".
  caption_override text,
  status public.target_status not null default 'draft',
  -- Stored in UTC. `timezone` is the IANA zone the user picked the time in.
  scheduled_at timestamptz,
  timezone text not null default 'UTC' check (public.is_valid_timezone(timezone)),

  -- Everything below belongs to the worker.
  attempt_count integer not null default 0,
  next_attempt_at timestamptz,
  claimed_by text,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  platform_post_id text,
  platform_post_url text,
  platform_container_id text,
  container_fingerprint text,
  published_at timestamptz,
  error_kind text,
  last_error_code text,
  last_error_message text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  unique (post_id, account_id),
  foreign key (post_id, user_id) references public.posts (id, user_id) on delete cascade,
  foreign key (account_id, user_id, platform)
    references public.social_accounts (id, user_id, platform) on delete cascade,
  check (status = 'draft' or scheduled_at is not null)
);

create index post_targets_due_idx on public.post_targets (scheduled_at)
  where status = 'scheduled';
create index post_targets_stale_idx on public.post_targets (lease_expires_at)
  where status = 'publishing';
create index post_targets_user_time_idx on public.post_targets (user_id, scheduled_at);
create index post_targets_account_idx on public.post_targets (account_id, scheduled_at);
create index post_targets_post_idx on public.post_targets (post_id);

create trigger post_targets_touch before update on public.post_targets
  for each row execute function public.touch_updated_at();

-- Browser users may only move a target between the states a person controls.
-- The worker columns are reset or held, never taken from the request.
create function public.guard_post_target_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not public.is_end_user() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.status not in ('draft', 'scheduled') then
      raise exception 'a new target must be draft or scheduled'
        using errcode = 'check_violation';
    end if;
    new.attempt_count := 0;
    new.next_attempt_at := null;
    new.claimed_by := null;
    new.claimed_at := null;
    new.lease_expires_at := null;
    new.platform_post_id := null;
    new.platform_post_url := null;
    new.platform_container_id := null;
    new.container_fingerprint := null;
    new.published_at := null;
    new.error_kind := null;
    new.last_error_code := null;
    new.last_error_message := null;
    return new;
  end if;

  if old.status = 'publishing' then
    raise exception 'this post is being published right now'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  if old.status = 'published' then
    raise exception 'a published post cannot be changed'
      using errcode = 'object_not_in_prerequisite_state';
  end if;

  if new.user_id <> old.user_id or new.post_id <> old.post_id
     or new.account_id <> old.account_id or new.platform <> old.platform then
    raise exception 'a target cannot move to another post or account'
      using errcode = 'check_violation';
  end if;

  if not (
    (old.status = 'draft' and new.status in ('draft', 'scheduled'))
    or (old.status = 'scheduled' and new.status in ('scheduled', 'draft'))
    or (old.status = 'failed' and new.status in ('failed', 'scheduled', 'draft'))
    or (old.status = 'needs_review'
        and new.status in ('needs_review', 'scheduled', 'draft', 'published', 'failed'))
  ) then
    raise exception 'status cannot go from % to %', old.status, new.status
      using errcode = 'check_violation';
  end if;

  -- Hold the worker's columns.
  new.claimed_by := old.claimed_by;
  new.claimed_at := old.claimed_at;
  new.lease_expires_at := old.lease_expires_at;
  new.platform_post_id := old.platform_post_id;
  new.platform_container_id := old.platform_container_id;
  new.container_fingerprint := old.container_fingerprint;
  new.attempt_count := old.attempt_count;
  new.next_attempt_at := old.next_attempt_at;
  new.error_kind := old.error_kind;
  new.last_error_code := old.last_error_code;
  new.last_error_message := old.last_error_message;
  new.published_at := old.published_at;

  if old.status = 'needs_review' and new.status = 'published' then
    -- The user checked the platform and confirmed the post is live. They may
    -- paste its link.
    new.published_at := coalesce(old.published_at, pg_catalog.now());
    new.error_kind := null;
    new.last_error_code := null;
    new.last_error_message := null;
  else
    new.platform_post_url := old.platform_post_url;
  end if;

  if old.status in ('failed', 'needs_review') and new.status in ('scheduled', 'draft') then
    -- A manual retry starts the attempt counter again.
    new.attempt_count := 0;
    new.next_attempt_at := null;
    new.error_kind := null;
    new.last_error_code := null;
    new.last_error_message := null;
  end if;

  if new.status = 'scheduled' and new.scheduled_at is distinct from old.scheduled_at then
    new.next_attempt_at := null;
  end if;

  return new;
end;
$$;

create trigger post_targets_guard_write
  before insert or update on public.post_targets
  for each row execute function public.guard_post_target_write();

-- Nobody deletes a target mid-publish: not the user, not a cascade from the
-- post or the account. Otherwise the post could go live with no record of it.
create function public.guard_post_target_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status = 'publishing' then
    raise exception 'this post is being published right now, try again in a minute'
      using errcode = 'object_not_in_prerequisite_state';
  end if;
  return old;
end;
$$;

create trigger post_targets_guard_delete
  before delete on public.post_targets
  for each row execute function public.guard_post_target_delete();

-- ---------------------------------------------------------------------------
-- publish attempts
-- ---------------------------------------------------------------------------

create table public.publish_attempts (
  id uuid primary key default gen_random_uuid(),
  target_id uuid not null references public.post_targets (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  attempt_no integer not null,
  worker_id text not null,
  started_at timestamptz not null default now(),
  -- Written and committed just before the one call that cannot be undone
  -- (create post on X, media_publish on Instagram). If this is set and
  -- `outcome` is null, the result of that call is unknown.
  publish_requested_at timestamptz,
  finished_at timestamptz,
  -- published | retry | failed | needs_review | deferred | interrupted
  outcome text,
  error_kind text,
  error_code text,
  error_message text,
  platform_post_id text,
  detail jsonb not null default '{}'::jsonb
);

create index publish_attempts_target_idx on public.publish_attempts (target_id, started_at desc);
create index publish_attempts_user_idx on public.publish_attempts (user_id, started_at desc);

-- ---------------------------------------------------------------------------
-- posting slots
-- ---------------------------------------------------------------------------

create table public.posting_slots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  -- Wall-clock time in the user's timezone.
  time_of_day time not null,
  -- ISO weekdays, 1 = Monday .. 7 = Sunday.
  weekdays smallint[] not null default '{1,2,3,4,5,6,7}'
    check (weekdays <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(weekdays) > 0),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (user_id, time_of_day)
);

-- ---------------------------------------------------------------------------
-- usage and notifications
-- ---------------------------------------------------------------------------

-- One row per call that counts against a platform limit.
create table public.usage_events (
  id bigint generated always as identity primary key,
  account_id uuid not null references public.social_accounts (id) on delete cascade,
  user_id uuid not null references public.users (id) on delete cascade,
  platform public.platform not null,
  -- publish | container
  kind text not null,
  occurred_at timestamptz not null default now()
);

create index usage_events_account_idx on public.usage_events (account_id, kind, occurred_at desc);
create index usage_events_platform_idx on public.usage_events (platform, kind, occurred_at desc);

-- Outbox. The worker inserts a row in the same transaction as the state
-- change, then a sender loop delivers it.
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  -- post_failed | needs_review | account_reconnect
  kind text not null,
  target_id uuid references public.post_targets (id) on delete set null,
  account_id uuid references public.social_accounts (id) on delete set null,
  dedupe_key text not null unique,
  subject text not null,
  body text not null,
  -- pending | sent | failed | skipped
  status text not null default 'pending',
  attempts integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create index notifications_pending_idx on public.notifications (created_at)
  where status = 'pending';
create index notifications_user_idx on public.notifications (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- row-level security
-- ---------------------------------------------------------------------------

alter table public.users enable row level security;
alter table public.social_accounts enable row level security;
alter table public.social_account_tokens enable row level security;
alter table public.media enable row level security;
alter table public.posts enable row level security;
alter table public.post_media enable row level security;
alter table public.post_targets enable row level security;
alter table public.publish_attempts enable row level security;
alter table public.posting_slots enable row level security;
alter table public.usage_events enable row level security;
alter table public.notifications enable row level security;

revoke all on all tables in schema public from anon, authenticated;

-- users: read and edit your own row. Only the settings columns can change.
grant select on public.users to authenticated;
grant update (timezone, email_alerts, alert_email) on public.users to authenticated;
create policy users_select_own on public.users for select to authenticated
  using (id = (select auth.uid()));
create policy users_update_own on public.users for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- social_accounts: read and disconnect. Connecting goes through the server.
grant select, delete on public.social_accounts to authenticated;
create policy social_accounts_select_own on public.social_accounts for select to authenticated
  using (user_id = (select auth.uid()));
create policy social_accounts_delete_own on public.social_accounts for delete to authenticated
  using (user_id = (select auth.uid()));

-- social_account_tokens: no grants and no policies on purpose.

grant select, insert, update, delete on public.media to authenticated;
create policy media_all_own on public.media for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update, delete on public.posts to authenticated;
create policy posts_all_own on public.posts for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update, delete on public.post_media to authenticated;
create policy post_media_all_own on public.post_media for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select, insert, update, delete on public.post_targets to authenticated;
create policy post_targets_all_own on public.post_targets for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select on public.publish_attempts to authenticated;
create policy publish_attempts_select_own on public.publish_attempts for select to authenticated
  using (user_id = (select auth.uid()));

grant select, insert, update, delete on public.posting_slots to authenticated;
create policy posting_slots_all_own on public.posting_slots for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

grant select on public.usage_events to authenticated;
create policy usage_events_select_own on public.usage_events for select to authenticated
  using (user_id = (select auth.uid()));

grant select on public.notifications to authenticated;
create policy notifications_select_own on public.notifications for select to authenticated
  using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- RPCs. All run with the caller's rights, so RLS still applies.
-- ---------------------------------------------------------------------------

-- Creates or updates posts with their media and targets in one transaction.
-- `payload` is an array of:
--   { id?, caption, source?, import_batch_id?, media_ids: [uuid],
--     targets: [{ account_id, caption_override?, status, scheduled_at?, timezone }] }
create function public.save_posts(payload jsonb)
returns setof uuid
language plpgsql
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  item jsonb;
  t jsonb;
  pid uuid;
  mid uuid;
  pos integer;
  acct public.social_accounts%rowtype;
  keep_accounts uuid[];
begin
  if uid is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  if jsonb_typeof(payload) <> 'array' then
    raise exception 'payload must be an array' using errcode = 'invalid_parameter_value';
  end if;
  if jsonb_array_length(payload) > 500 then
    raise exception 'too many posts in one request' using errcode = 'invalid_parameter_value';
  end if;

  for item in select * from jsonb_array_elements(payload) loop
    if item ? 'id' and item ->> 'id' is not null then
      pid := (item ->> 'id')::uuid;
      update public.posts set caption = coalesce(item ->> 'caption', '')
        where id = pid and user_id = uid;
      if not found then
        raise exception 'post % not found', pid using errcode = 'no_data_found';
      end if;
      delete from public.post_media where post_id = pid;
    else
      insert into public.posts (user_id, caption, source, import_batch_id)
      values (
        uid,
        coalesce(item ->> 'caption', ''),
        coalesce(item ->> 'source', 'manual'),
        (item ->> 'import_batch_id')::uuid
      )
      returning id into pid;
    end if;

    pos := 0;
    for mid in
      select value::uuid from jsonb_array_elements_text(coalesce(item -> 'media_ids', '[]'::jsonb))
    loop
      insert into public.post_media (post_id, media_id, user_id, position)
      values (pid, mid, uid, pos);
      pos := pos + 1;
    end loop;

    keep_accounts := '{}';
    for t in select * from jsonb_array_elements(coalesce(item -> 'targets', '[]'::jsonb)) loop
      select * into acct from public.social_accounts
        where id = (t ->> 'account_id')::uuid and user_id = uid;
      if not found then
        raise exception 'account % not found', t ->> 'account_id' using errcode = 'no_data_found';
      end if;
      keep_accounts := keep_accounts || acct.id;

      insert into public.post_targets
        (post_id, user_id, account_id, platform, caption_override, status, scheduled_at, timezone)
      values (
        pid, uid, acct.id, acct.platform,
        nullif(t ->> 'caption_override', ''),
        coalesce(t ->> 'status', 'draft')::public.target_status,
        (t ->> 'scheduled_at')::timestamptz,
        coalesce(t ->> 'timezone', 'UTC')
      )
      on conflict (post_id, account_id) do update set
        caption_override = excluded.caption_override,
        status = excluded.status,
        scheduled_at = excluded.scheduled_at,
        timezone = excluded.timezone
      -- Published and in-flight targets are history. A target whose result
      -- is unknown is only resolved from the History page, never by an edit.
      where public.post_targets.status in ('draft', 'scheduled', 'failed');
    end loop;

    delete from public.post_targets
      where post_id = pid
        and not (account_id = any (keep_accounts))
        and status in ('draft', 'scheduled', 'failed');

    return next pid;
  end loop;
end;
$$;

-- Copies a post, its media and its targets. The copies are drafts at the same
-- times, so nothing goes out twice by accident.
create function public.duplicate_posts(post_ids uuid[])
returns setof uuid
language plpgsql
set search_path = ''
as $$
declare
  uid uuid := (select auth.uid());
  src uuid;
  pid uuid;
begin
  if uid is null then
    raise exception 'not signed in' using errcode = 'insufficient_privilege';
  end if;
  foreach src in array post_ids loop
    insert into public.posts (user_id, caption, source)
      select uid, caption, 'manual' from public.posts where id = src and user_id = uid
      returning id into pid;
    if pid is null then
      raise exception 'post % not found', src using errcode = 'no_data_found';
    end if;
    insert into public.post_media (post_id, media_id, user_id, position)
      select pid, media_id, uid, position from public.post_media where post_id = src;
    insert into public.post_targets
      (post_id, user_id, account_id, platform, caption_override, status, scheduled_at, timezone)
      select pid, uid, account_id, platform, caption_override, 'draft', scheduled_at, timezone
      from public.post_targets where post_id = src;
    return next pid;
    pid := null;
  end loop;
end;
$$;

revoke all on function public.save_posts(jsonb) from public, anon;
revoke all on function public.duplicate_posts(uuid[]) from public, anon;
grant execute on function public.save_posts(jsonb) to authenticated;
grant execute on function public.duplicate_posts(uuid[]) to authenticated;

revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
