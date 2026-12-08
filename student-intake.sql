begin;

create table if not exists public.student_intake (
  student_id uuid primary key references public.profiles(id),
  student_code text unique not null check (char_length(student_code) between 1 and 32),
  full_name text not null check (char_length(full_name) between 1 and 120),
  faculty text not null check (char_length(faculty) between 1 and 120),
  study_group text not null check (char_length(study_group) between 1 and 40),
  major text not null check (char_length(major) between 1 and 120),
  study_year integer not null check (study_year between 1 and 20),
  email text not null,
  phone text not null check (phone ~ '^(0[0-9]{8,9}|[+]66[0-9]{8,9})$'),
  program text not null check (program in ('doctoral', 'masters', 'bachelors-4', 'bachelors-transfer', 'graduate-diploma')),
  schedule text not null check (schedule in ('regular', 'weekend', 'other')),
  schedule_other text check (char_length(schedule_other) between 1 and 120),
  campus text not null check (campus in ('saphan-mai', 'rangsit', 'nonthaburi')),
  updated_at timestamptz not null default now(),
  check ((schedule = 'other') = (schedule_other is not null))
);

alter table public.student_intake enable row level security;
revoke all on public.student_intake from public, anon, authenticated;

create or replace function public.get_student_intake() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'student' then
    raise exception 'แบบกรอกข้อมูลนี้สำหรับนักเรียน';
  end if;
  return (select to_jsonb(s) - 'student_id'
    from public.student_intake s where s.student_id = public.school_identity());
end $$;

create or replace function public.save_student_intake(details jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := public.school_identity();
  school_email text;
  full_student_name text := regexp_replace(trim(details->>'full_name'), '[[:space:]]+', ' ', 'g');
  given_name text;
  family_name text;
  result_row public.student_intake;
begin
  perform 1 from public.profiles p where p.id = account_id and p.active and p.role = 'student' for update;
  if not found then raise exception 'แบบกรอกข้อมูลนี้สำหรับนักเรียน'; end if;
  select lower(u.email) into school_email from auth.users u where u.id = account_id;
  given_name := split_part(full_student_name, ' ', 1);
  family_name := trim(substr(full_student_name, length(given_name) + 1));
  if coalesce(family_name, '') = '' or length(full_student_name) > 120 then
    raise exception 'กรุณากรอกชื่อและนามสกุล';
  end if;
  insert into public.student_intake (
    student_id, student_code, full_name, faculty, study_group, major, study_year,
    email, phone, program, schedule, schedule_other, campus
  ) values (
    account_id, upper(trim(details->>'student_code')), full_student_name,
    trim(details->>'faculty'), trim(details->>'study_group'), trim(details->>'major'),
    (details->>'study_year')::integer, school_email,
    regexp_replace(trim(details->>'phone'), '[[:space:]()-]', '', 'g'),
    details->>'program', details->>'schedule',
    case when details->>'schedule' = 'other' then nullif(trim(details->>'schedule_other'), '') end,
    details->>'campus'
  )
  on conflict (student_id) do update set
    student_code = excluded.student_code, full_name = excluded.full_name, faculty = excluded.faculty,
    study_group = excluded.study_group, major = excluded.major, study_year = excluded.study_year,
    email = excluded.email, phone = excluded.phone, program = excluded.program,
    schedule = excluded.schedule, schedule_other = excluded.schedule_other, campus = excluded.campus,
    updated_at = now()
  returning * into result_row;
  update public.profiles set full_name = full_student_name, first_name = given_name, last_name = family_name
    where id = account_id;
  return to_jsonb(result_row) - 'student_id';
exception
  when unique_violation then raise exception 'รหัสนักศึกษานี้มีในระบบแล้ว กรุณาติดต่อเจ้าหน้าที่';
  when not_null_violation or check_violation or invalid_text_representation then
    raise exception 'กรุณาตรวจข้อมูลนักศึกษาให้ครบและถูกต้อง';
end $$;

revoke execute on function public.get_student_intake(), public.save_student_intake(jsonb) from public, anon, authenticated;
grant execute on function public.get_student_intake(), public.save_student_intake(jsonb) to authenticated;

create or replace function public.require_student_intake() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null and not exists (
    select 1 from public.student_intake s where s.student_id = new.student_id
  ) then raise exception 'กรุณาบันทึกข้อมูลนักศึกษาก่อนยื่นใบลา'; end if;
  return new;
end $$;
revoke execute on function public.require_student_intake() from public, anon, authenticated;
drop trigger if exists leave_require_student_intake on public.leave_requests;
create trigger leave_require_student_intake before insert on public.leave_requests
for each row execute function public.require_student_intake();

commit;
