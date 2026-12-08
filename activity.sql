begin;

create table if not exists public.admin_activity (
  id bigint generated always as identity primary key,
  section text not null check (section in ('rooms', 'subjects', 'accounts')),
  action text not null check (action in ('opened', 'viewed_room', 'account_removed', 'account_restored')),
  room_id bigint references public.classrooms(id) on delete set null,
  actor_id uuid not null,
  happened_at timestamptz not null default now()
);
create index if not exists admin_activity_section_time on public.admin_activity (section, happened_at desc, id desc);
create index if not exists admin_activity_room_time on public.admin_activity (room_id, happened_at desc)
  where room_id is not null;
alter table public.admin_activity enable row level security;
revoke all on public.admin_activity from public, anon, authenticated;

create or replace function public.set_school_account_active(account_email text, enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare
  normalized_email text := lower(trim(account_email));
  acting_id uuid := public.school_identity();
  target_id uuid;
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  if normalized_email is null or normalized_email !~ '^[^@[:space:]]+@northbkk[.]ac[.]th$' or enabled is null
    then raise exception 'ข้อมูลบัญชีไม่ถูกต้อง'; end if;
  perform pg_advisory_xact_lock(hashtextextended(normalized_email, 0));
  select u.id into target_id from auth.users u where lower(u.email) = normalized_email;
  if target_id = acting_id and not enabled then raise exception 'ลบบัญชีเจ้าหน้าที่ที่กำลังใช้งานอยู่ไม่ได้'; end if;
  update public.profiles p set active = enabled where p.id = target_id;
  if not found then
    update public.pending_school_accounts p set active = enabled where p.email = normalized_email;
    if not found then raise exception 'ไม่พบบัญชีนี้'; end if;
  end if;
  insert into public.admin_activity (section, action, actor_id)
  values ('accounts', case when enabled then 'account_restored' else 'account_removed' end, acting_id);
end $$;

create or replace function public.record_admin_activity(activity_section text, viewed_room bigint default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  if activity_section is null or activity_section not in ('rooms', 'subjects')
    or (viewed_room is not null and activity_section <> 'rooms') then
    raise exception 'ประเภทกิจกรรมไม่ถูกต้อง';
  end if;
  insert into public.admin_activity (section, action, room_id, actor_id)
  values (activity_section, case when viewed_room is null then 'opened' else 'viewed_room' end,
    viewed_room, public.school_identity());
end $$;

create or replace function public.get_admin_activity(
  activity_section text, from_date date, to_date date, selected_room bigint default null
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  from_at timestamptz;
  until_at timestamptz;
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  if activity_section is null or activity_section not in ('rooms', 'subjects') or from_date is null
    or to_date is null or to_date < from_date or to_date > from_date + 366 then
    raise exception 'กรุณาเลือกช่วงวันที่ไม่เกินหนึ่งปี';
  end if;
  from_at := from_date::timestamp at time zone 'Asia/Bangkok';
  until_at := (to_date + 1)::timestamp at time zone 'Asia/Bangkok';
  return jsonb_build_object(
    'rooms', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.action_count, r.name, r.id)
      from (
        select c.id, c.name, count(a.id) as action_count
        from public.classrooms c
        left join public.admin_activity a on a.room_id = c.id and a.action = 'viewed_room'
          and a.happened_at >= from_at and a.happened_at < until_at
        where activity_section = 'rooms'
        group by c.id, c.name
      ) r
    ), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(to_jsonb(e) order by e.happened_at desc, e.id desc)
      from (
        select a.id, a.action, a.happened_at, c.name as room_name
        from public.admin_activity a left join public.classrooms c on c.id = a.room_id
        where a.section = activity_section and a.happened_at >= from_at and a.happened_at < until_at
          and (selected_room is null or a.room_id = selected_room)
        order by a.happened_at desc, a.id desc limit 100
      ) e
    ), '[]'::jsonb)
  );
end $$;

revoke execute on function public.set_school_account_active(text,boolean),
  public.record_admin_activity(text,bigint), public.get_admin_activity(text,date,date,bigint)
  from public, anon, authenticated;
grant execute on function public.set_school_account_active(text,boolean),
  public.record_admin_activity(text,bigint), public.get_admin_activity(text,date,date,bigint) to authenticated;

commit;
