begin;

alter table course_data.courses add column if not exists course_link text;

create or replace function public.get_teacher_contact(account_email text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  actor_role text := public.school_role();
  actor_email text;
begin
  if actor_role='teacher' then
    select lower(u.email) into actor_email from auth.users u where u.id=public.school_identity();
    if lower(trim(account_email)) is distinct from actor_email then raise exception 'ไม่มีสิทธิ์ดูข้อมูลนี้'; end if;
  elsif actor_role is distinct from 'admin' then raise exception 'ไม่มีสิทธิ์ดูข้อมูลนี้'; end if;
  return (select jsonb_build_object('phone',t.phone,'affiliation',t.affiliation)
    from course_data.teacher_contacts t where t.owner_email=lower(trim(account_email)));
end $$;

create or replace function public.list_school_course_details(show_archived boolean default false)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(e.item || jsonb_build_object('course_link',c.course_link)
    order by c.name,c.id),'[]'::jsonb)
  from jsonb_array_elements(public.list_managed_items('subjects',show_archived)) as e(item)
  join course_data.courses c on c.owner_email=e.item->>'owner_email' and c.id=(e.item->>'id')::uuid
$$;

create or replace function public.save_school_course_details(
  course_id text, title text, teacher text, classroom bigint, code text, pasted_link text
) returns void language plpgsql security definer set search_path = '' as $$
declare
  clean_link text := nullif(trim(pasted_link),'');
  course_owner text;
begin
  if clean_link is not null and (length(clean_link)>2048 or clean_link !~* '^https?://[^[:space:]]+$')
    then raise exception 'กรุณาวางลิงก์ที่ขึ้นต้นด้วย http:// หรือ https://'; end if;
  perform public.change_managed_item('subjects',course_id,'save',title,teacher,classroom,code);
  if course_id is not null then
    update course_data.courses c set course_link=clean_link where c.id=course_id::uuid;
  else
    if public.school_role()='teacher' then
      select lower(u.email) into course_owner from auth.users u where u.id=public.school_identity();
    else
      course_owner:=lower(trim(teacher));
    end if;
    update course_data.courses c set course_link=clean_link
      where c.owner_email=course_owner and c.course_code=upper(trim(code));
  end if;
end $$;

revoke execute on function public.list_school_course_details(boolean),
  public.save_school_course_details(text,text,text,bigint,text,text) from public, anon, authenticated;
grant execute on function public.list_school_course_details(boolean),
  public.save_school_course_details(text,text,text,bigint,text,text) to authenticated;

commit;
