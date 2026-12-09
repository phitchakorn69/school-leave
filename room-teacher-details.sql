begin;

alter table public.classrooms
  add column if not exists faculty text, add column if not exists major text,
  add column if not exists study_year integer, add column if not exists teacher_phone text;

create table if not exists course_data.teacher_contacts (
  owner_email text primary key,
  phone text not null check (phone ~ '^(0[0-9]{8,9}|[+]66[0-9]{8,9})$'),
  affiliation text not null check (char_length(affiliation) between 1 and 150)
);
alter table course_data.teacher_contacts enable row level security;
revoke all on course_data.teacher_contacts from public, anon, authenticated;

create or replace function course_data.remove_teacher_contact() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from course_data.teacher_contacts where owner_email=lower(old.email);
  return old;
end $$;
drop trigger if exists remove_school_teacher_contact on auth.users;
create trigger remove_school_teacher_contact before delete on auth.users
for each row execute function course_data.remove_teacher_contact();

create or replace function course_data.clear_room_teacher_phone() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.teacher_id is distinct from old.teacher_id then new.teacher_phone := null; end if;
  return new;
end $$;
drop trigger if exists clear_school_room_teacher_phone on public.classrooms;
create trigger clear_school_room_teacher_phone before update of teacher_id on public.classrooms
for each row execute function course_data.clear_room_teacher_phone();

create or replace function public.save_accounts_with_teacher_contacts(account_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  saved_count integer;
  item record;
  clean_phone text;
begin
  saved_count := public.save_school_accounts(account_rows);
  for item in
    select * from jsonb_to_recordset(account_rows) as r(email text, role text, phone text, affiliation text)
  loop
    if item.role = 'teacher' then
      clean_phone := regexp_replace(trim(item.phone), '[[:space:]()-]', '', 'g');
      if coalesce(clean_phone,'') !~ '^(0[0-9]{8,9}|[+]66[0-9]{8,9})$' then
        raise exception 'กรุณาตรวจเบอร์โทรศัพท์ของ %', item.email;
      end if;
      if coalesce(trim(item.affiliation),'')='' or length(trim(item.affiliation))>150 then
        raise exception 'กรุณากรอกคณะหรือสาขาที่สังกัดของ %', item.email;
      end if;
      insert into course_data.teacher_contacts(owner_email,phone,affiliation)
      values(lower(trim(item.email)),clean_phone,trim(item.affiliation))
      on conflict (owner_email) do update set phone=excluded.phone, affiliation=excluded.affiliation;
    end if;
  end loop;
  return saved_count;
end $$;

create or replace function public.get_teacher_contact(account_email text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  return (select jsonb_build_object('phone',t.phone,'affiliation',t.affiliation)
    from course_data.teacher_contacts t where t.owner_email=lower(trim(account_email)));
end $$;

create or replace function public.list_teacher_choices()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('email',lower(u.email),'name',p.full_name,'phone',t.phone)
    order by p.full_name,u.email)
    from public.profiles p join auth.users u on u.id=p.id
    left join course_data.teacher_contacts t on t.owner_email=lower(u.email)
    where p.active and p.role='teacher'),'[]'::jsonb);
end $$;

create or replace function public.list_school_room_details(show_archived boolean default false)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(e.item || jsonb_build_object(
      'faculty', c.faculty, 'major', c.major, 'study_year', c.study_year,
      'teacher_name', p.full_name, 'teacher_phone', c.teacher_phone) order by c.name,c.id),'[]'::jsonb)
  from jsonb_array_elements(public.list_managed_items('rooms', show_archived)) as e(item)
  join public.classrooms c on c.id=(e.item->>'id')::bigint
  left join public.profiles p on p.id=c.teacher_id
$$;

create or replace function public.save_school_room_details(
  room_id text, room_faculty text, room_major text, room_year integer, room_teacher text, room_phone text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  clean_phone text := regexp_replace(trim(room_phone), '[[:space:]()-]', '', 'g');
  display_name text;
  target_id bigint;
begin
  if public.school_role() is null or public.school_role() not in ('admin','teacher') then
    raise exception 'ไม่มีสิทธิ์จัดการห้อง';
  end if;
  if coalesce(trim(room_faculty),'')='' or length(trim(room_faculty))>120
    or coalesce(trim(room_major),'')='' or length(trim(room_major))>120
    or room_year is null or room_year not between 1 and 20 then
    raise exception 'กรุณากรอกคณะ สาขา และชั้นปีให้ครบ';
  end if;
  if public.school_role()='admin' and nullif(trim(room_teacher),'') is null then raise exception 'กรุณาเลือกอาจารย์'; end if;
  if coalesce(clean_phone,'') !~ '^(0[0-9]{8,9}|[+]66[0-9]{8,9})$' then raise exception 'กรุณาตรวจเบอร์โทรศัพท์'; end if;
  display_name := left(concat_ws(' · ',trim(room_faculty),trim(room_major),'ปี '||room_year),80);
  if exists(select 1 from public.classrooms c where c.name=display_name and (room_id is null or c.id::text<>room_id)) then
    display_name := left(display_name,69) || ' · ' || left(gen_random_uuid()::text,8);
  end if;
  perform public.change_managed_item('rooms',room_id,'save',display_name,room_teacher);
  select c.id into target_id from public.classrooms c where c.name=display_name;
  update public.classrooms c set faculty=trim(room_faculty),major=trim(room_major),
    study_year=room_year,teacher_phone=clean_phone where c.id=target_id;
end $$;

revoke execute on function public.save_accounts_with_teacher_contacts(jsonb), public.get_teacher_contact(text),
  public.list_teacher_choices(), public.list_school_room_details(boolean),
  public.save_school_room_details(text,text,text,integer,text,text) from public, anon, authenticated;
grant execute on function public.save_accounts_with_teacher_contacts(jsonb), public.get_teacher_contact(text),
  public.list_teacher_choices(), public.list_school_room_details(boolean),
  public.save_school_room_details(text,text,text,integer,text,text) to authenticated;

commit;
