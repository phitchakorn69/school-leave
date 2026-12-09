begin;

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
          where (p.role='teacher' or p.id=actor_id) and p.active and lower(u.email)=lower(trim(teacher_email));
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
        where lower(u.email)=course_owner and (p.role='teacher' or p.id=actor_id) and p.active
      ) then raise exception 'กรุณาระบุอีเมลอาจารย์ที่เปิดใช้งาน'; end if;
      perform course_data.ensure_teacher_table(course_owner, (select p.full_name
        from public.profiles p join auth.users u on u.id=p.id where lower(u.email)=course_owner));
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

create table if not exists course_data.course_students (
  owner_email text not null,
  course_id uuid not null,
  student_id uuid not null references public.student_intake(student_id) on delete cascade,
  primary key (owner_email,course_id,student_id),
  foreign key(owner_email,course_id) references course_data.courses(owner_email,id) on delete cascade
);
create index if not exists course_students_student on course_data.course_students(student_id);
alter table course_data.course_students enable row level security;
revoke all on course_data.course_students from public, anon, authenticated;

-- Preserve student access previously inherited from assigned classrooms.
insert into course_data.course_students(owner_email,course_id,student_id)
select c.owner_email,c.id,i.student_id from course_data.courses c
join public.classrooms r on r.id=c.classroom_id and r.archived_at is null
join public.profiles p on p.classroom_id=c.classroom_id and p.role='student' and p.active
join public.student_intake i on i.student_id=p.id
on conflict do nothing;

create or replace function public.course_account_choices() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  return public.list_teacher_choices() || coalesce((
    select jsonb_agg(jsonb_build_object('email',lower(u.email),'name',p.full_name,'phone',t.phone))
    from public.profiles p join auth.users u on u.id=p.id
    left join course_data.teacher_contacts t on t.owner_email=lower(u.email)
    where p.id=public.school_identity()
  ),'[]'::jsonb);
end $$;

create or replace function public.find_course_student(student_code_input text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.school_role(),'') not in ('admin','teacher') then raise exception 'ไม่มีสิทธิ์ค้นหานักศึกษา'; end if;
  return (select jsonb_build_object('code',i.student_code,'name',i.full_name,
    'faculty',i.faculty,'major',i.major,'email',i.email)
    from public.student_intake i join public.profiles p on p.id=i.student_id
    where i.student_code=upper(trim(student_code_input)) and p.role='student' and p.active);
end $$;

create or replace function public.list_course_students(target_course uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare actor_email text;
begin
  if coalesce(public.school_role(),'') not in ('admin','teacher') then raise exception 'ไม่มีสิทธิ์ดูรายวิชา'; end if;
  select lower(u.email) into actor_email from auth.users u where u.id=public.school_identity();
  if not exists (select 1 from course_data.courses c where c.id=target_course
    and (public.school_role()='admin' or c.owner_email=actor_email)) then raise exception 'ไม่มีสิทธิ์ดูรายวิชา'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('code',i.student_code,'name',i.full_name,
    'faculty',i.faculty,'major',i.major,'email',i.email) order by i.full_name,i.student_code)
    from course_data.course_students m join public.student_intake i on i.student_id=m.student_id
    where m.course_id=target_course),'[]'::jsonb);
end $$;

create or replace function public.save_course_with_students(
  course_id text, title text, teacher text, code text, pasted_link text, student_codes text[]
) returns void language plpgsql security definer set search_path = '' as $$
declare
  existing_classroom bigint;
  saved_id uuid;
  owner text;
  requested_codes text[] := coalesce(student_codes,array[]::text[]);
begin
  if coalesce(public.school_role(),'') not in ('admin','teacher') then raise exception 'ไม่มีสิทธิ์แก้ไขรายวิชา'; end if;
  if cardinality(requested_codes)>200 then raise exception 'เพิ่มนักศึกษาได้สูงสุด 200 คนต่อรายวิชา'; end if;
  requested_codes:=array(select distinct upper(trim(x.code)) from unnest(requested_codes) x(code));
  if course_id is not null then
    select c.classroom_id,c.owner_email into existing_classroom,owner from course_data.courses c where c.id=course_id::uuid;
  elsif public.school_role()='teacher' then
    select lower(u.email) into owner from auth.users u where u.id=public.school_identity();
  else owner:=lower(trim(teacher)); end if;
  perform public.save_school_course_details(course_id,title,teacher,existing_classroom,code,pasted_link);
  select c.id into saved_id from course_data.courses c
    where c.owner_email=owner and c.course_code=upper(trim(code));
  if exists(select 1 from unnest(requested_codes) x(code)
    where not exists(select 1 from public.student_intake i join public.profiles p on p.id=i.student_id
      where i.student_code=upper(trim(x.code)) and p.role='student' and p.active))
    then raise exception 'พบรหัสนักศึกษาที่ไม่มีข้อมูลหรือยังไม่เปิดใช้งาน'; end if;
  delete from course_data.course_students m where m.owner_email=owner and m.course_id=saved_id
    and not exists(select 1 from public.student_intake i where i.student_id=m.student_id and i.student_code=any(requested_codes));
  insert into course_data.course_students(owner_email,course_id,student_id)
    select owner,saved_id,i.student_id from public.student_intake i where i.student_code=any(requested_codes)
    on conflict do nothing;
end $$;

create or replace function public.student_course_rooms(open_course uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare viewer_id uuid := public.school_identity();
begin
  if public.school_role() is distinct from 'student' then raise exception 'หน้านี้สำหรับนักศึกษา'; end if;
  if open_course is not null then
    update course_data.courses c set last_activity=now() from course_data.course_students m
    where m.student_id=viewer_id and m.owner_email=c.owner_email
      and m.course_id=c.id and c.id=open_course and c.archived_at is null;
    if not found then raise exception 'ไม่มีสิทธิ์เข้าห้องรายวิชานี้'; end if;
  end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'course_name',c.name,'room_name',r.name) order by c.name,c.id)
    from course_data.course_students m join course_data.courses c on c.owner_email=m.owner_email and c.id=m.course_id
    left join public.classrooms r on r.id=c.classroom_id
    where m.student_id=viewer_id and c.archived_at is null),'[]'::jsonb);
end $$;

revoke execute on function public.course_account_choices(),public.find_course_student(text),
  public.list_course_students(uuid),public.save_course_with_students(text,text,text,text,text,text[])
  from public, anon, authenticated;
grant execute on function public.course_account_choices(),public.find_course_student(text),
  public.list_course_students(uuid),public.save_course_with_students(text,text,text,text,text,text[]) to authenticated;

commit;
