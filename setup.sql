-- Run once in Supabase SQL Editor, AFTER stopping old CRM processes.
-- Non-destructive: preserves all existing whatsapp_auth rows.
create table if not exists public.whatsapp_auth (id text primary key, data jsonb);
alter table public.whatsapp_auth enable row level security;
revoke all on public.whatsapp_auth from public, anon, authenticated;
grant select, insert, update, delete on public.whatsapp_auth to service_role;
create table if not exists public.wa_crm_lease (
  session_id text primary key, owner uuid not null, expires_at timestamptz not null
);
alter table public.wa_crm_lease enable row level security;
revoke all on public.wa_crm_lease from public, anon, authenticated;
grant select, insert, update, delete on public.wa_crm_lease to service_role;
create or replace function public.wa_crm_claim(p_session text,p_owner uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.wa_crm_lease(session_id,owner,expires_at)
  values(p_session,p_owner,clock_timestamp()+interval '45 seconds')
  on conflict(session_id) do update set owner=excluded.owner,expires_at=excluded.expires_at
  where wa_crm_lease.owner=p_owner or wa_crm_lease.expires_at<=clock_timestamp();
  return found;
end $$;
create or replace function public.wa_crm_release(p_session text,p_owner uuid)
returns void language sql security invoker set search_path = '' as $$
  delete from public.wa_crm_lease where session_id=p_session and owner=p_owner;
$$;
-- Fence every auth write using a live lease, serialize lease takeover and writes.
create or replace function public.wa_crm_write(p_session text,p_owner uuid,p_rows jsonb,p_remove text[])
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.wa_crm_lease where session_id=p_session and owner=p_owner and expires_at>clock_timestamp() for update;
  if not found then raise exception 'CRM lease lost'; end if;
  insert into public.whatsapp_auth(id,data)
    select x.id,x.data from jsonb_to_recordset(p_rows) as x(id text,data jsonb)
    on conflict(id) do update set data=excluded.data;
  delete from public.whatsapp_auth where id=any(p_remove);
end $$;
revoke all on function public.wa_crm_claim(text,uuid) from public,anon,authenticated;
revoke all on function public.wa_crm_release(text,uuid) from public,anon,authenticated;
revoke all on function public.wa_crm_write(text,uuid,jsonb,text[]) from public,anon,authenticated;
grant execute on function public.wa_crm_claim(text,uuid),public.wa_crm_release(text,uuid),public.wa_crm_write(text,uuid,jsonb,text[]) to service_role;

-- Short-lived outbound retry records; no incoming chats are archived here.
create table if not exists public.wa_crm_retry_messages (
  session_id text not null, message_key text not null, data jsonb not null,
  expires_at timestamptz not null, primary key(session_id,message_key)
);
create index if not exists wa_crm_retry_expiry on public.wa_crm_retry_messages(session_id,expires_at);
alter table public.wa_crm_retry_messages enable row level security;
revoke all on public.wa_crm_retry_messages from public,anon,authenticated;
grant select,insert,update,delete on public.wa_crm_retry_messages to service_role;
