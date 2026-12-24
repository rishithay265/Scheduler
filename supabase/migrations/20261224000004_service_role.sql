-- New Supabase projects do not give the service role access to tables in
-- public unless a migration grants it. After an OAuth callback the web app's
-- server needs two things: to see whether the account already exists, and to
-- save it through connect_social_account.
grant usage on schema public to service_role;
grant select on public.social_accounts to service_role;

-- The function writes the account and its encrypted tokens. It runs with its
-- owner's rights, so the tokens table itself stays without any grant: the
-- service role can save tokens through this function and cannot read them
-- back. Only the service role may call it (see the previous migration).
alter function public.connect_social_account(uuid, uuid, public.platform, text, text, text, text, text[], text, text, timestamptz)
  security definer;
