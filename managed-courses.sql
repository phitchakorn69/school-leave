begin;

alter table public.classrooms add column if not exists archived_at timestamptz;
create schema if not exists course_data;
revoke all on schema course_data from public, anon, authenticated;

create table if not exists course_data.teacher_tables (
  owner_email text primary key,
  table_name text unique not null
);
create table if not exists course_data.courses (
  owner_email text not null references course_data.teacher_tables(owner_email),
  id uuid not null default gen_random_uuid(),
  course_code text not null check (char_length(trim(course_code)) between 1 and 40),
  name text not null check (char_length(trim(name)) between 1 and 120),
  classroom_id bigint references public.classrooms(id),
  last_activity timestamptz,
  archived_at timestamptz,
  primary key (owner_email, id)
) partition by list (owner_email);
alter table course_data.teacher_tables enable row level security;
alter table course_data.courses enable row level security;
revoke all on course_data.teacher_tables, course_data.courses from public, anon, authenticated;
alter table course_data.courses add column if not exists course_code text;
update course_data.courses c set course_code = c.id::text where c.course_code is null;
alter table course_data.courses alter column course_code set not null;
create unique index if not exists courses_owner_code on course_data.courses (owner_email, course_code);

create or replace function course_data.ensure_teacher_table(school_email text, teacher_name text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  stem text := 'Course_' || regexp_replace(trim(teacher_name), '[^[:alnum:][:space:]ก-๙]+', '', 'g');
  relation_name text;
begin
  if school_email is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('course_data.teacher_tables', 0));
  if exists(select 1 from course_data.teacher_tables t where t.owner_email = school_email) then return; end if;
  stem := regexp_replace(stem, '[[:space:]]+', '_', 'g');
  while octet_length(stem) > 50 loop stem := left(stem, length(stem) - 1); end loop;
  relation_name := stem;
  if to_regclass(format('course_data.%I', relation_name)) is not null then
    relation_name := stem || '_' || left(md5(school_email), 10);
  end if;
  insert into course_data.teacher_tables values (school_email, relation_name);
  execute format('create table course_data.%I partition of course_data.courses for values in (%L)',
    relation_name, school_email);
end $$;

create or replace function course_data.assign_teacher_table() returns trigger
language plpgsql security definer set search_path = '' as $$
declare school_email text;
begin
  if new.role <> 'teacher' then return new; end if;
  if tg_table_name = 'profiles' then
    select lower(u.email) into school_email from auth.users u where u.id = new.id;
    perform course_data.ensure_teacher_table(school_email, new.full_name);
  else
    perform course_data.ensure_teacher_table(new.email, new.first_name || ' ' || new.last_name);
  end if;
  return new;
end $$;

drop trigger if exists provision_course_table on public.profiles;
create trigger provision_course_table after insert or update of role on public.profiles
for each row execute function course_data.assign_teacher_table();
drop trigger if exists provision_course_table on public.pending_school_accounts;
create trigger provision_course_table after insert or update of role on public.pending_school_accounts
for each row execute function course_data.assign_teacher_table();

do $$
declare t record;
begin
  for t in select lower(u.email) as email, p.full_name as name
    from public.profiles p join auth.users u on u.id = p.id where p.role = 'teacher'
    union select p.email, p.first_name || ' ' || p.last_name from public.pending_school_accounts p where p.role = 'teacher'
  loop
    perform course_data.ensure_teacher_table(t.email, t.name);
  end loop;
end $$;

create or replace function public.list_managed_items(item_kind text, show_archived boolean default false)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  actor_id uuid := public.school_identity();
  actor_role text := public.school_role();
  actor_email text;
begin
  if actor_role is null or actor_role not in ('admin', 'teacher') then raise exception 'ไม่มีสิทธิ์จัดการ'; end if;
  select lower(u.email) into actor_email from auth.users u where u.id = actor_id;
  if item_kind = 'rooms' then
    return coalesce((select jsonb_agg(to_jsonb(r) order by r.name, r.id) from (
      select c.id::text, c.name, u.email as owner_email, c.archived_at,
        (select max(a.happened_at) from public.admin_activity a
          where a.room_id=c.id and a.action='viewed_room') as last_activity
      from public.classrooms c left join auth.users u on u.id=c.teacher_id
      where (actor_role='admin' or c.teacher_id=actor_id)
        and (c.archived_at is not null)=coalesce(show_archived,false)
    ) r),'[]'::jsonb);
  elsif item_kind = 'subjects' then
    return coalesce((select jsonb_agg(to_jsonb(s) order by s.name, s.id) from (
      select c.id::text, c.course_code, c.name, c.owner_email, p.full_name as teacher_name,
        c.classroom_id::text, c.archived_at, c.last_activity
      from course_data.courses c
      left join auth.users u on lower(u.email)=c.owner_email
      left join public.profiles p on p.id=u.id
      where (actor_role='admin' or c.owner_email=actor_email)
        and (c.archived_at is not null)=coalesce(show_archived,false)
    ) s),'[]'::jsonb);
  end if;
  raise exception 'ประเภทไม่ถูกต้อง';
end $$;

create or replace function public.change_managed_item(
  item_kind text, item_id text, operation text, item_name text default null,
  teacher_email text default null, course_room bigint default null, item_code text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := public.school_identity();
  actor_role text := public.school_role();
  actor_email text;
  course_owner text;
  current_teacher uuid;
  target_teacher uuid;
  archived timestamptz;
  clean_name text := trim(item_name);
  clean_code text := upper(trim(item_code));
begin
  if actor_role is null or actor_role not in ('admin', 'teacher') then raise exception 'ไม่มีสิทธิ์จัดการ'; end if;
  if item_kind is null or item_kind not in ('rooms','subjects') or operation is null
    or operation not in ('save','view','archive','restore') or (item_id is null and operation <> 'save')
    then raise exception 'คำสั่งไม่ถูกต้อง'; end if;
  if operation='save' and (coalesce(clean_name,'')='' or length(clean_name)>case when item_kind='rooms' then 80 else 120 end) then
    raise exception 'กรุณากรอกชื่อ'; end if;
  select lower(u.email) into actor_email from auth.users u where u.id=actor_id;
  if item_kind='rooms' then
    if item_id is not null then
      select c.teacher_id,c.archived_at into current_teacher,archived
      from public.classrooms c where c.id=item_id::bigint for update;
      if not found or (actor_role='teacher' and current_teacher is distinct from actor_id)
        then raise exception 'ไม่มีสิทธิ์จัดการห้องนี้'; end if;
    end if;
    if operation='save' then
      if archived is not null then raise exception 'กรุณาคืนห้องก่อนแก้ไข'; end if;
      if actor_role='teacher' then
        target_teacher:=actor_id;
      elsif nullif(trim(teacher_email),'') is not null then
        select p.id into target_teacher from public.profiles p join auth.users u on u.id=p.id
          where p.role='teacher' and p.active and lower(u.email)=lower(trim(teacher_email));
        if not found then raise exception 'ไม่พบบัญชีอาจารย์ที่เปิดใช้งาน'; end if;
      end if;
      if item_id is null then
        insert into public.classrooms(name,teacher_id) values(clean_name,target_teacher);
      else
        if target_teacher is distinct from current_teacher and exists (
          select 1 from course_data.courses c where c.classroom_id=item_id::bigint and c.archived_at is null
        ) then raise exception 'กรุณาย้ายรายวิชาออกจากห้องก่อนเปลี่ยนอาจารย์'; end if;
        update public.classrooms set name=clean_name,teacher_id=target_teacher where id=item_id::bigint;
      end if;
    elsif operation='view' then
      if archived is null then
        insert into public.admin_activity(section,action,room_id,actor_id)
        values('rooms','viewed_room',item_id::bigint,actor_id);
      end if;
    else
      update public.classrooms set archived_at=case when operation='archive' then now() end
        where id=item_id::bigint;
    end if;
    return;
  end if;

  if item_id is not null then
    select c.owner_email,c.archived_at into course_owner,archived
    from course_data.courses c where c.id=item_id::uuid for update;
    if not found or (actor_role='teacher' and course_owner is distinct from actor_email)
      then raise exception 'ไม่มีสิทธิ์จัดการรายวิชานี้'; end if;
  end if;
  if operation='save' then
    if archived is not null then raise exception 'กรุณาคืนรายวิชาก่อนแก้ไข'; end if;
    if coalesce(clean_code,'')='' or length(clean_code)>40 then raise exception 'กรุณากรอกรหัสวิชา'; end if;
    if item_id is null then
      course_owner:=case when actor_role='teacher' then actor_email else lower(trim(teacher_email)) end;
      if course_owner is null or not exists (
        select 1 from public.profiles p join auth.users u on u.id=p.id
        where lower(u.email)=course_owner and p.role='teacher' and p.active
      ) then raise exception 'กรุณาระบุอีเมลอาจารย์ที่เปิดใช้งาน'; end if;
    end if;
    if course_room is not null and not exists(
      select 1 from public.classrooms c join auth.users u on u.id=c.teacher_id
      where c.id=course_room and c.archived_at is null and lower(u.email)=course_owner
    ) then raise exception 'เลือกห้องที่เป็นของอาจารย์รายวิชานี้'; end if;
    if item_id is null then
      insert into course_data.courses(owner_email,course_code,name,classroom_id)
        values(course_owner,clean_code,clean_name,course_room);
    else
      update course_data.courses c set course_code=clean_code,name=clean_name,classroom_id=course_room
        where c.owner_email=course_owner and c.id=item_id::uuid;
    end if;
  elsif operation='view' then
    update course_data.courses c set last_activity=now()
      where c.owner_email=course_owner and c.id=item_id::uuid and c.archived_at is null;
  else
    update course_data.courses c set archived_at=case when operation='archive' then now() end
      where c.owner_email=course_owner and c.id=item_id::uuid;
  end if;
exception when unique_violation then
  if item_kind='subjects' then raise exception 'อาจารย์คนนี้มีรหัสวิชานี้อยู่แล้ว'; end if;
  raise exception 'ชื่อห้องนี้มีในระบบแล้ว';
end $$;

create or replace function public.assign_student_room(room_id bigint, student_email text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor_role text := public.school_role();
  student_record public.profiles;
  owner_id uuid;
begin
  if actor_role is null or actor_role not in ('admin','teacher') then raise exception 'ไม่มีสิทธิ์จัดการ'; end if;
  select c.teacher_id into owner_id from public.classrooms c where c.id=room_id and c.archived_at is null for share;
  if not found or (actor_role='teacher' and owner_id is distinct from public.school_identity())
    then raise exception 'ไม่มีสิทธิ์จัดการห้องนี้'; end if;
  select p.* into student_record from public.profiles p join auth.users u on u.id=p.id
  where lower(u.email)=lower(trim(student_email)) and p.active and p.role='student' for update of p;
  if not found then raise exception 'ไม่พบบัญชีนักศึกษาที่เปิดใช้งาน'; end if;
  if actor_role='teacher' and student_record.classroom_id is not null and student_record.classroom_id <> room_id
    then raise exception 'นักศึกษามีห้องอยู่แล้ว ให้เจ้าหน้าที่เป็นผู้ย้ายห้อง'; end if;
  update public.profiles set classroom_id=room_id where id=student_record.id;
end $$;

create or replace function public.student_course_rooms(open_course uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  student_room bigint;
begin
  if public.school_role() is distinct from 'student' then raise exception 'หน้านี้สำหรับนักศึกษา'; end if;
  select p.classroom_id into student_room
  from public.profiles p join public.student_intake i on i.student_id=p.id
  where p.id=public.school_identity();
  if open_course is not null then
    update course_data.courses c set last_activity=now()
    from public.classrooms r
    where c.id=open_course and c.classroom_id=student_room and c.archived_at is null
      and r.id=c.classroom_id and r.archived_at is null;
    if not found then raise exception 'ไม่มีสิทธิ์เข้าห้องรายวิชานี้'; end if;
  end if;
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.course_name,x.id)
    from (select c.id, c.name as course_name, r.name as room_name
      from course_data.courses c join public.classrooms r on r.id=c.classroom_id
      where r.id=student_room and r.archived_at is null and c.archived_at is null) x), '[]'::jsonb);
end $$;

revoke execute on function public.list_managed_items(text,boolean),
  public.change_managed_item(text,text,text,text,text,bigint,text), public.assign_student_room(bigint,text),
  public.student_course_rooms(uuid)
  from public, anon, authenticated;
grant execute on function public.list_managed_items(text,boolean),
  public.change_managed_item(text,text,text,text,text,bigint,text), public.assign_student_room(bigint,text),
  public.student_course_rooms(uuid)
  to authenticated;

commit;
