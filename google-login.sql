begin;

create or replace function public.school_identity() returns uuid
language sql stable security definer set search_path = ''
as $$
  select u.id
  from auth.users u
  where u.id = auth.uid()
    and u.email_confirmed_at is not null
    and lower(u.email) ~ '^[^@[:space:]]+@northbkk[.]ac[.]th$'
    and exists (
      select 1 from auth.identities i
      where i.user_id = u.id and i.provider = 'google'
        and lower(i.identity_data->>'email') = lower(u.email)
    )
$$;

revoke execute on function public.school_identity() from public, anon, authenticated;
grant execute on function public.school_identity() to authenticated;

alter policy profiles_read on public.profiles
  using (id = (select public.school_identity()) or (select public.school_role()) = 'admin');

create or replace function public.school_role() returns text
language sql stable security definer set search_path = ''
as $$ select p.role from public.profiles p where p.id = public.school_identity() and p.active $$;

create or replace function public.submit_leave(
  request_id uuid, leave_kind text, from_date date, to_date date, details text,
  file_type text, file_base64 text
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  student public.profiles;
begin
  select * into student from public.profiles
    where id = public.school_identity() and active and role = 'student' for share;
  if not found then raise exception 'บัญชีนี้ไม่มีสิทธิ์ยื่นใบลา'; end if;
  if (file_type is null) <> (file_base64 is null) or char_length(file_base64) > 2796204 then
    raise exception 'เอกสารแนบไม่ถูกต้องหรือมีขนาดเกิน 2 MB';
  end if;
  insert into public.leave_requests
    (id, student_id, student_name, classroom_id, kind, start_on, end_on, reason, has_attachment)
    values (request_id, student.id, student.full_name, student.classroom_id,
      leave_kind, from_date, to_date, trim(details), file_base64 is not null)
    on conflict (id) do nothing;
  if found then
    if file_base64 is not null then
      insert into public.leave_files values (request_id, file_type, decode(file_base64, 'base64'));
    end if;
  elsif not exists (select 1 from public.leave_requests where id = request_id and student_id = student.id) then
    raise exception 'เลขใบลาซ้ำ';
  end if;
  return request_id;
end $$;

create or replace function public.review_leave(request_id uuid, decision text, note text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  reviewer public.profiles;
begin
  select * into reviewer from public.profiles where id = public.school_identity() and active for share;
  if not found or reviewer.role not in ('teacher', 'admin') then
    raise exception 'บัญชีนี้ไม่มีสิทธิ์พิจารณาใบลา';
  end if;
  if decision is null or decision not in ('approved', 'rejected')
    or (decision = 'rejected' and coalesce(trim(note), '') = '') then
    raise exception 'กรุณาระบุผลพิจารณาและเหตุผลเมื่อปฏิเสธ';
  end if;
  if reviewer.role = 'teacher' then
    perform 1 from public.classrooms c join public.leave_requests r on r.classroom_id = c.id
      where r.id = request_id and c.teacher_id = reviewer.id for share of c;
    if not found then raise exception 'ใบลานี้อยู่นอกห้องที่รับผิดชอบ'; end if;
  end if;
  update public.leave_requests set status = decision, reviewed_at = now(), reviewed_by = reviewer.id,
    reviewer_name = reviewer.full_name, review_note = nullif(trim(note), '')
    where id = request_id and status = 'pending';
  if not found then raise exception 'ใบลานี้ไม่อยู่ในสถานะรอพิจารณา'; end if;
end $$;

create or replace function public.save_profile(
  account_email text, display_name text, account_role text, room_id bigint, enabled boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid;
begin
  if public.school_role() is distinct from 'admin' then raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่'; end if;
  select id into account_id from auth.users where lower(email) = lower(trim(account_email)) and lower(email) ~ '^[^@[:space:]]+@northbkk[.]ac[.]th$';
  if not found then raise exception 'ให้ผู้ใช้เข้าสู่ระบบด้วย Google ผ่านหน้าเว็บก่อน'; end if;
  if account_id = public.school_identity() and (account_role <> 'admin' or not enabled) then
    raise exception 'บัญชีเจ้าหน้าที่ที่ใช้งานอยู่ต้องคงสิทธิ์ของตนเอง';
  end if;
  insert into public.profiles (id, full_name, role, classroom_id, active)
    values (account_id, trim(display_name), account_role, room_id, enabled)
    on conflict (id) do update set full_name = excluded.full_name, role = excluded.role,
      classroom_id = excluded.classroom_id, active = excluded.active;
  if account_role <> 'teacher' or not enabled then
    update public.classrooms set teacher_id = null where teacher_id = account_id;
  end if;
end $$;

commit;
