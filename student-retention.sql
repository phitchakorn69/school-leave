begin;

alter table public.student_intake add column if not exists created_at timestamptz;
update public.student_intake s set created_at = s.updated_at where s.created_at is null;
alter table public.student_intake alter column created_at set default now(), alter column created_at set not null;
alter table public.student_intake add column if not exists expires_at timestamptz generated always as (
  case study_year
    when 1 then ((created_at at time zone 'Asia/Bangkok') + interval '6 years') at time zone 'Asia/Bangkok'
    when 3 then ((created_at at time zone 'Asia/Bangkok') + interval '4 years') at time zone 'Asia/Bangkok'
  end
) stored;
create index if not exists student_intake_expires_at_idx on public.student_intake (expires_at);

create or replace function course_data.purge_expired_students()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  student record;
  removed integer := 0;
  partition_name text;
begin
  for student in
    select p.id, lower(u.email) as email
    from public.student_intake i join public.profiles p on p.id=i.student_id join auth.users u on u.id=p.id
    where p.role='student' and i.expires_at <= now()
    order by i.expires_at limit 100
    for update of p skip locked
  loop
    begin
      if exists (select 1 from storage.objects o where o.owner_id=student.id::text) then
        raise exception 'Storage ownership needs review';
      end if;
      delete from public.leave_files f using public.leave_requests r
        where r.id=f.leave_id and r.student_id=student.id;
      delete from public.leave_requests r where r.student_id=student.id;
      update public.leave_requests r set reviewed_by=null,reviewer_name=null where r.reviewed_by=student.id;
      update public.classrooms c set teacher_id=null where c.teacher_id=student.id;
      delete from public.admin_activity a where a.actor_id=student.id;
      delete from public.pending_school_accounts a where a.email=student.email;
      select t.table_name into partition_name from course_data.teacher_tables t where t.owner_email=student.email;
      if partition_name is not null then
        delete from course_data.courses c where c.owner_email=student.email;
        execute format('drop table course_data.%I', partition_name);
        delete from course_data.teacher_tables t where t.owner_email=student.email;
      end if;
      delete from public.student_intake i where i.student_id=student.id;
      delete from public.profiles p where p.id=student.id;
      delete from auth.users u where u.id=student.id;
      removed := removed + 1;
    exception when others then
      raise warning 'Student retention skipped a record (SQLSTATE %)', sqlstate;
    end;
  end loop;
  return removed;
end $$;

revoke execute on function course_data.purge_expired_students() from public, anon, authenticated;
create extension if not exists pg_cron with schema pg_catalog;

commit;
