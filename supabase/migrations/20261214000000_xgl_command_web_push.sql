begin;

create table private.xgl_command_web_config (
  singleton boolean primary key default true check (singleton),
  public_key text not null check (public_key ~ '^[A-Za-z0-9_-]{87}$')
);
create table private.xgl_command_web_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  session_id uuid not null references auth.sessions(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_secret text not null
);
create index xgl_command_web_session on private.xgl_command_web_subscriptions(session_id);
create table private.xgl_command_web_deliveries (
  alert_id uuid not null references private.xgl_command_alerts(id) on delete cascade,
  subscription_id uuid not null references private.xgl_command_web_subscriptions(id) on delete cascade,
  available_at timestamptz not null default now(),
  attempts integer not null default 0,
  lease uuid,
  outcome text,
  primary key (alert_id, subscription_id)
);
create index xgl_command_web_ready on private.xgl_command_web_deliveries (available_at)
where outcome is null;
alter table private.xgl_command_web_config enable row level security;
alter table private.xgl_command_web_subscriptions enable row level security;
alter table private.xgl_command_web_deliveries enable row level security;

create function public.xgl_command_web_key() returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.xgl_command_staff();
  return (select public_key from private.xgl_command_web_config where singleton);
end;
$$;

create function public.xgl_command_web_subscribe(push_endpoint text, push_key text, push_auth text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := private.xgl_command_staff();
  staff_session uuid := (auth.jwt()->>'session_id')::uuid;
begin
  if char_length(push_endpoint) > 2048
       or push_endpoint !~ '^https://(([a-z0-9-]+\.)*push\.apple\.com|fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com)/[^[:space:]]+$'
       or push_key !~ '^[A-Za-z0-9_-]{87}$' or push_auth !~ '^[A-Za-z0-9_-]{22}$' then
    raise exception 'Invalid browser push subscription';
  end if;
  insert into private.xgl_command_web_subscriptions(user_id,session_id,endpoint,p256dh,auth_secret)
    values (actor,staff_session,push_endpoint,push_key,push_auth)
    on conflict (endpoint) do update set session_id = excluded.session_id,
      p256dh = excluded.p256dh, auth_secret = excluded.auth_secret
    where xgl_command_web_subscriptions.user_id = actor;
  if not found then raise exception 'This subscription belongs to another account'; end if;
end;
$$;

create function public.xgl_command_web_unsubscribe(push_endpoint text) returns void
language sql security definer set search_path = '' as $$
  delete from private.xgl_command_web_subscriptions
  where endpoint = push_endpoint and user_id = auth.uid()
  and session_id = (auth.jwt()->>'session_id')::uuid;
$$;

create function private.xgl_command_queue_web() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.event_key not like 'web-test:%' then
    insert into private.xgl_command_web_deliveries(alert_id,subscription_id)
      select new.id,s.id from private.xgl_command_web_subscriptions s
      where new.recipient is null or new.recipient = s.user_id;
  end if;
  return new;
end;
$$;
create trigger xgl_command_queue_web after insert on private.xgl_command_alerts
for each row execute function private.xgl_command_queue_web();

-- Use the existing test category and enqueue only the browser requesting this test.
create function public.xgl_command_web_test(push_endpoint text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := private.xgl_command_staff();
  target uuid;
  alert uuid := gen_random_uuid();
begin
  perform pg_advisory_xact_lock(hashtextextended('web-push:' || actor,0));
  select id into target from private.xgl_command_web_subscriptions
    where endpoint = push_endpoint and user_id = actor and session_id = (auth.jwt()->>'session_id')::uuid;
  if target is null then raise exception 'Enable notifications in this browser first'; end if;
  if exists (select 1 from private.xgl_command_alerts where recipient = actor and event_key like 'web-test:%'
    and created_at > now() - interval '1 minute') then
    raise exception 'Wait one minute between push tests';
  end if;
  insert into private.xgl_command_alerts(id,event_key,category,title,recipient)
    values (alert,'web-test:' || alert,'test','Web Push test',actor);
  insert into private.xgl_command_web_deliveries(alert_id,subscription_id) values(alert,target);
  return alert;
end;
$$;

create function public.xgl_command_web_claim()
returns table(alert_id uuid, subscription_id uuid, claim_id uuid, endpoint text, p256dh text, auth_secret text)
language sql security definer set search_path = '' as $$
  with eligible as (
    select d.alert_id,d.subscription_id
    from private.xgl_command_web_deliveries d
    join private.xgl_command_web_subscriptions p on p.id = d.subscription_id
    join auth.sessions s on s.id = p.session_id and s.user_id = p.user_id
    join auth.users u on u.id = s.user_id
    where d.outcome is null and d.available_at <= now() and d.attempts < 6
      and (s.not_after is null or s.not_after > now())
      and (u.banned_until is null or u.banned_until <= now())
      and exists (select 1 from public.xgl_staff x where lower(x.email) = lower(u.email)
        and x.active and x.role in ('owner','admin','editor'))
    order by d.available_at limit 25 for update of d skip locked
  ), leased as (
    update private.xgl_command_web_deliveries d set attempts = d.attempts + 1,
      lease = gen_random_uuid(), available_at = now() + interval '2 minutes'
    from eligible e where d.alert_id = e.alert_id and d.subscription_id = e.subscription_id returning d.*
  )
  select d.alert_id,d.subscription_id,d.lease,s.endpoint,s.p256dh,s.auth_secret
  from leased d join private.xgl_command_web_subscriptions s on s.id = d.subscription_id
$$;

create function public.xgl_command_web_finish(target_alert uuid, target_subscription uuid, claim_id uuid, result text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if result is null or result not in ('sent','retry','invalid','failed') then raise exception 'Invalid delivery result'; end if;
  update private.xgl_command_web_deliveries set outcome = case when result = 'retry' and attempts < 6 then null
    when result = 'retry' then 'failed' else result end,
    lease = null, available_at = now() + make_interval(mins => attempts * 2)
  where alert_id = target_alert and subscription_id = target_subscription and lease = claim_id;
  if found and result = 'invalid' then
    delete from private.xgl_command_web_subscriptions where id = target_subscription;
  end if;
end;
$$;

revoke all on function private.xgl_command_queue_web() from public, anon, authenticated, service_role;
do $$
declare signature text;
begin
  foreach signature in array array['key()', 'subscribe(text,text,text)', 'unsubscribe(text)', 'test(text)'] loop
    execute 'revoke all on function public.xgl_command_web_' || signature || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function public.xgl_command_web_' || signature || ' to authenticated';
  end loop;
  foreach signature in array array['claim()', 'finish(uuid,uuid,uuid,text)'] loop
    execute 'revoke all on function public.xgl_command_web_' || signature || ' from public, anon, authenticated, service_role';
    execute 'grant execute on function public.xgl_command_web_' || signature || ' to service_role';
  end loop;
end;
$$;
commit;
