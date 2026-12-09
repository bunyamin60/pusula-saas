-- Entertainment-only transport. No Auth users, XP, prizes or leaderboard rows.
create table public.headfootball_rooms (
 id uuid primary key default gen_random_uuid(),
 venue_id uuid not null references public.venues(id) on delete cascade,
 code text not null check(code ~ '^[0-9]{6}$'),
 epoch uuid not null default gen_random_uuid(),
 round integer not null default 1 check(round > 0),
 status text not null default 'waiting' check(status in ('waiting','playing','finished','closed')),
 checkpoint jsonb,
 checkpoint_at timestamptz,
 created_at timestamptz not null default now(),
 started_at timestamptz,
 expires_at timestamptz not null default now()+interval '20 minutes'
);
create unique index headfootball_live_code on public.headfootball_rooms(venue_id,code) where status <> 'closed';
create index headfootball_venue_lobby on public.headfootball_rooms(venue_id,status,expires_at);
create table public.headfootball_members (
 room_id uuid not null references public.headfootball_rooms(id) on delete cascade,
 guest_id uuid not null references public.guest_sessions(id) on delete cascade,
 session_id uuid not null references public.guest_table_sessions(id) on delete cascade,
 side smallint not null check(side in (0,1)),
 display_name text not null check(char_length(display_name) between 1 and 32),
 ready boolean not null default false,
 last_seen_at timestamptz not null default now(),
 primary key(room_id,side),unique(room_id,guest_id)
);
create index headfootball_guest_membership on public.headfootball_members(guest_id,room_id);
create table public.headfootball_connection_limits (
 guest_id uuid primary key references public.guest_sessions(id) on delete cascade,
 window_start timestamptz not null default now(), attempts integer not null default 0
);
alter table public.headfootball_rooms enable row level security;
alter table public.headfootball_members enable row level security;
alter table public.headfootball_connection_limits enable row level security;
revoke all on public.headfootball_rooms,public.headfootball_members,public.headfootball_connection_limits from public,anon,authenticated;
grant select,insert,update,delete on public.headfootball_rooms,public.headfootball_members,public.headfootball_connection_limits to service_role;

create function public.headfootball_verified_context(p_guest uuid,p_session uuid)
returns uuid language plpgsql security definer set search_path='' as $$
declare v uuid;
begin
 select t.venue_id into v from public.guest_table_sessions s
 join public.venue_tables t on t.id=s.venue_table_id
 join public.venues vn on vn.id=t.venue_id
 join public.venue_module_settings ms on ms.venue_id=vn.id
 where s.id=p_session and s.guest_id=p_guest and s.status='active'
 and s.last_seen_at>=clock_timestamp()-interval '2 minutes'
 and t.is_active and vn.is_active and ms.package='games' and ms.headfootball_enabled
 and exists(select 1 from public.guest_venue_verifications gv where gv.guest_id=p_guest and gv.venue_id=vn.id and gv.expires_at>clock_timestamp());
 if v is null then raise exception 'football-verification-required' using errcode='P0001'; end if;
 return v;
end $$;
revoke all on function public.headfootball_verified_context(uuid,uuid) from public,anon,authenticated;
grant execute on function public.headfootball_verified_context(uuid,uuid) to service_role;

create function public.headfootball_room_command(p_guest uuid,p_session uuid,p_action text,
 p_room uuid default null,p_code text default null,p_name text default null,p_checkpoint jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v uuid; r public.headfootball_rooms; m public.headfootball_members; n text; c text; attempt integer; rows integer;
begin
 -- Same guest lock used by table transitions; scope cannot switch mid-command.
 perform 1 from public.guest_sessions where id=p_guest for update;
 v:=public.headfootball_verified_context(p_guest,p_session);
 if p_action not in ('list','create','join','status','ticket','connect','ready','start','checkpoint','finish','rematch','leave') then
  raise exception 'football-invalid-action' using errcode='P0001'; end if;
 if p_action='list' then
  return jsonb_build_object('rooms',coalesce((select jsonb_agg(x) from (
   select rr.id,rr.code,mm.display_name as host_name from public.headfootball_rooms rr
   join public.headfootball_members mm on mm.room_id=rr.id and mm.side=0
   where rr.venue_id=v and rr.status='waiting' and rr.expires_at>now()
   and mm.last_seen_at>now()-interval '75 seconds'
   and not exists(select 1 from public.headfootball_members m2 where m2.room_id=rr.id and m2.side=1)
   order by rr.created_at desc limit 20) x),'[]'::jsonb));
 end if;
 if p_action in ('create','join','connect','ticket') then
  insert into public.headfootball_connection_limits(guest_id,attempts) values(p_guest,1)
  on conflict(guest_id) do update set
   attempts=case when headfootball_connection_limits.window_start<now()-interval '1 minute' then 1 else headfootball_connection_limits.attempts+1 end,
   window_start=case when headfootball_connection_limits.window_start<now()-interval '1 minute' then now() else headfootball_connection_limits.window_start end
  returning attempts into attempt;
  -- Return rather than raise: rate-limit accounting must survive a denial.
  if attempt>20 then return jsonb_build_object('error','football-rate-limited'); end if;
 end if;
 if p_action in ('create','join') then
  update public.headfootball_rooms set status='closed' where status<>'closed' and expires_at<now();
  delete from public.headfootball_rooms where id in (select id from public.headfootball_rooms where status='closed' and expires_at<now()-interval '1 day' limit 100);
  if exists(select 1 from public.headfootball_members mm join public.headfootball_rooms rr on rr.id=mm.room_id where mm.guest_id=p_guest and rr.status<>'closed' and rr.expires_at>now() and (p_room is null or rr.id<>p_room) and (p_code is null or rr.code<>p_code)) then
   return jsonb_build_object('error','football-already-in-room'); end if;
  select pa.display_name into n from public.player_account_guests pg join public.player_accounts pa on pa.id=pg.player_account_id where pg.guest_id=p_guest;
  n:=coalesce(nullif(btrim(n),''),nullif(btrim(p_name),''));
  if n is null or char_length(n)>32 or n ~ '[[:cntrl:]]' then return jsonb_build_object('error','football-name-required'); end if;
 end if;
 if p_action='create' then
  if (select count(*) from public.headfootball_rooms where status<>'closed' and expires_at>now())>=2 then
   return jsonb_build_object('error','football-capacity'); end if;
  -- Per-project capacity bounds Broadcast traffic on the existing free tier.
  perform pg_advisory_xact_lock(hashtext('headfootball-create'));
  if (select count(*) from public.headfootball_rooms where status<>'closed' and expires_at>now())>=2 then return jsonb_build_object('error','football-capacity'); end if;
  for i in 1..10 loop
   c:=lpad(floor(random()*1000000)::text,6,'0');
   begin insert into public.headfootball_rooms(venue_id,code) values(v,c) returning * into r; exit;
   exception when unique_violation then if i=10 then raise; end if; end;
  end loop;
  insert into public.headfootball_members(room_id,guest_id,session_id,side,display_name) values(r.id,p_guest,p_session,0,n);
 elsif p_action='join' then
  select * into r from public.headfootball_rooms where venue_id=v and ((p_room is not null and id=p_room) or (p_room is null and code=p_code)) and status<>'closed' and expires_at>now() for update;
  if not found then return jsonb_build_object('error','football-room-not-found'); end if;
  if not exists(select 1 from public.headfootball_members where room_id=r.id and guest_id=p_guest) then
   if r.status<>'waiting' or exists(select 1 from public.headfootball_members where room_id=r.id and side=1) then return jsonb_build_object('error','football-room-full'); end if;
   if exists(select 1 from public.headfootball_members mm join public.player_account_guests a on a.guest_id=mm.guest_id join public.player_account_guests b on b.player_account_id=a.player_account_id and b.guest_id=p_guest where mm.room_id=r.id) then return jsonb_build_object('error','football-same-player'); end if;
   insert into public.headfootball_members(room_id,guest_id,session_id,side,display_name) values(r.id,p_guest,p_session,1,n);
  end if;
 else
  select * into r from public.headfootball_rooms where id=p_room and venue_id=v and status<>'closed' and expires_at>now() for update;
  if not found then return jsonb_build_object('error','football-room-not-found'); end if;
 end if;
 select * into m from public.headfootball_members where room_id=r.id and guest_id=p_guest;
 if not found then return jsonb_build_object('error','football-not-member'); end if;
 -- A new table session requires a new connection epoch, invalidating old topics.
 if p_action='connect' or m.session_id<>p_session then
  update public.headfootball_members set session_id=p_session where room_id=r.id and guest_id=p_guest;
  update public.headfootball_rooms set epoch=gen_random_uuid() where id=r.id returning * into r;
 end if;
 if p_action in ('create','join','connect','ticket','ready','start','rematch') then
  update public.headfootball_members set last_seen_at=now() where room_id=r.id and guest_id=p_guest;
 end if;
 if p_action='ready' then
  if r.status<>'waiting' then return jsonb_build_object('error','football-invalid-phase'); end if;
  update public.headfootball_members set ready=true where room_id=r.id and guest_id=p_guest;
 elsif p_action in ('start','rematch') then
  if p_action='start' and m.side<>0 then return jsonb_build_object('error','football-host-required'); end if;
  if p_action='rematch' and r.status='finished' then
   update public.headfootball_members set ready=true where room_id=r.id and guest_id=p_guest;
  end if;
  if r.status not in ('waiting','finished') or (p_action='start' and r.status<>'waiting') or (p_action='rematch' and r.status<>'finished') then return jsonb_build_object('error','football-invalid-phase'); end if;
  if (select count(*) from public.headfootball_members where room_id=r.id and ready and last_seen_at>now()-interval '45 seconds')=2 then
   perform public.headfootball_verified_context(mm.guest_id,mm.session_id) from public.headfootball_members mm where mm.room_id=r.id;
   update public.headfootball_rooms set status='playing',epoch=gen_random_uuid(),round=round+case when p_action='rematch' then 1 else 0 end,checkpoint=null,started_at=now() where id=r.id returning * into r;
   update public.headfootball_members set ready=false where room_id=r.id;
  elsif p_action='start' then return jsonb_build_object('error','football-players-not-ready'); end if;
 elsif p_action in ('checkpoint','finish') then
  if m.side<>0 then return jsonb_build_object('error','football-host-required'); end if;
  if r.status<>'playing' then return jsonb_build_object('error','football-invalid-phase'); end if;
  if p_checkpoint is null or octet_length(p_checkpoint::text)>8000 then return jsonb_build_object('error','football-invalid-state'); end if;
  if (p_checkpoint->>'round')::integer<>r.round or (p_checkpoint->>'seq')::bigint<0 then return jsonb_build_object('error','football-state-conflict'); end if;
  if r.checkpoint is not null and (p_checkpoint->>'seq')::bigint<=(r.checkpoint->>'seq')::bigint then return jsonb_build_object('room',jsonb_build_object('id',r.id),'duplicate',true); end if;
  if p_action='checkpoint' and r.checkpoint_at>now()-interval '5 seconds' then return jsonb_build_object('error','football-rate-limited'); end if;
  update public.headfootball_rooms set checkpoint=p_checkpoint,checkpoint_at=now(),status=case when p_action='finish' then 'finished' else status end where id=r.id returning * into r;
  if p_action='finish' then update public.headfootball_members set ready=false where room_id=r.id; end if;
 elsif p_action='leave' then
  if m.side=0 or r.status='playing' then update public.headfootball_rooms set status='closed',epoch=gen_random_uuid() where id=r.id returning * into r;
  else delete from public.headfootball_members where room_id=r.id and guest_id=p_guest; end if;
 end if;
 return jsonb_build_object('room',jsonb_build_object('id',r.id,'code',r.code,'epoch',r.epoch,'round',r.round,'status',r.status,'checkpoint',r.checkpoint,'startedAt',r.started_at,'venueId',r.venue_id,'side',m.side,
  'players',(select jsonb_agg(jsonb_build_object('side',mm.side,'name',mm.display_name,'ready',mm.ready,'seenAt',mm.last_seen_at) order by mm.side) from public.headfootball_members mm where mm.room_id=r.id)),
  'verificationExpiresAt',(select expires_at from public.guest_venue_verifications where guest_id=p_guest and venue_id=v));
end $$;
revoke all on function public.headfootball_room_command(uuid,uuid,text,uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.headfootball_room_command(uuid,uuid,text,uuid,text,text,jsonb) to service_role;

create function public.headfootball_channel_allowed(p_topic text,p_write boolean)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare j jsonb:=auth.jwt(); r public.headfootball_rooms; m public.headfootball_members; suffix text; prefix text;
begin
 if j->>'role'<>'anon' or j->>'hf_scope'<>'headfootball-v1' or (j->>'exp')::bigint<=extract(epoch from statement_timestamp()) then return false; end if;
 select * into r from public.headfootball_rooms where id=(j->>'hf_room')::uuid and venue_id=(j->>'hf_venue')::uuid and epoch=(j->>'hf_epoch')::uuid and status<>'closed' and expires_at>now();
 if not found then return false; end if;
 select * into m from public.headfootball_members where room_id=r.id and guest_id=(j->>'sub')::uuid and session_id=(j->>'hf_session')::uuid and side=(j->>'hf_side')::smallint;
 if not found then return false; end if;
 perform public.headfootball_verified_context(m.guest_id,m.session_id);
 prefix:='hf:'||r.id||':'||r.epoch||':';
 if left(p_topic,length(prefix))<>prefix then return false; end if;
 suffix:=substr(p_topic,length(prefix)+1);
 return suffix in ('state','input0','input1') and (not p_write or (suffix='state' and m.side=0) or suffix='input'||m.side);
exception when others then return false;
end $$;
revoke all on function public.headfootball_channel_allowed(text,boolean) from public,authenticated;
grant execute on function public.headfootball_channel_allowed(text,boolean) to anon,service_role;
grant select,insert on realtime.messages to anon;
create policy headfootball_member_receive on realtime.messages for select to anon
using (extension='broadcast' and public.headfootball_channel_allowed(realtime.topic(),false));
create policy headfootball_member_publish on realtime.messages for insert to anon
with check(extension='broadcast' and public.headfootball_channel_allowed(realtime.topic(),true));
