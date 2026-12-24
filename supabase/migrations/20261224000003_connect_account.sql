-- Every account is a real connected account. An early draft had a flag for
-- stand-in accounts. It is not used, so it goes.
alter table public.social_accounts drop column if exists is_mock;

-- ---------------------------------------------------------------------------
-- Saving a connected account
-- ---------------------------------------------------------------------------

-- Writes the account row and its encrypted tokens in one transaction, so an
-- account is never left connected with no tokens or with an old pair. The
-- web app calls this with the service role after an OAuth callback. Tokens
-- arrive already encrypted, bound to p_account_id.
create or replace function public.connect_social_account(
  p_account_id uuid,
  p_user_id uuid,
  p_platform public.platform,
  p_platform_user_id text,
  p_username text,
  p_display_name text,
  p_avatar_url text,
  p_scopes text[],
  p_access_token_enc text,
  p_refresh_token_enc text,
  p_access_expires_at timestamptz
)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.social_accounts as a
    (id, user_id, platform, platform_user_id, username, display_name, avatar_url, scopes,
     status, status_reason, access_expires_at, last_refreshed_at, rate_limited_until, connected_at)
  values
    (p_account_id, p_user_id, p_platform, p_platform_user_id, p_username, p_display_name, p_avatar_url, coalesce(p_scopes, '{}'),
     'active', null, p_access_expires_at, pg_catalog.now(), null, pg_catalog.now())
  on conflict (user_id, platform, platform_user_id) do update
    set username = excluded.username,
        display_name = excluded.display_name,
        avatar_url = excluded.avatar_url,
        scopes = excluded.scopes,
        status = 'active',
        status_reason = null,
        access_expires_at = excluded.access_expires_at,
        last_refreshed_at = pg_catalog.now(),
        rate_limited_until = null,
        connected_at = pg_catalog.now()
  returning a.id into v_id;

  -- The tokens were encrypted for p_account_id. If the account already exists
  -- under another id they would never decrypt, so stop here.
  if v_id <> p_account_id then
    raise exception 'account already exists with a different id' using errcode = 'unique_violation';
  end if;

  insert into public.social_account_tokens as t
    (account_id, access_token_enc, refresh_token_enc, access_expires_at, access_issued_at)
  values
    (v_id, p_access_token_enc, p_refresh_token_enc, p_access_expires_at, pg_catalog.now())
  on conflict (account_id) do update
    set access_token_enc = excluded.access_token_enc,
        refresh_token_enc = excluded.refresh_token_enc,
        access_expires_at = excluded.access_expires_at,
        access_issued_at = pg_catalog.now(),
        token_version = t.token_version + 1;

  return v_id;
end;
$$;

revoke all on function public.connect_social_account(uuid, uuid, public.platform, text, text, text, text, text[], text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.connect_social_account(uuid, uuid, public.platform, text, text, text, text, text[], text, text, timestamptz)
  to service_role;
