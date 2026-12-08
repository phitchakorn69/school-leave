begin;

create or replace function public.list_room_activity()
returns table(id bigint, name text, last_activity timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.school_role() is distinct from 'admin' then
    raise exception 'สงวนสิทธิ์สำหรับเจ้าหน้าที่';
  end if;
  return query
  select c.id, c.name, max(a.happened_at)
  from public.classrooms c
  left join public.admin_activity a on a.room_id = c.id and a.action = 'viewed_room'
  group by c.id, c.name
  order by c.name, c.id;
end $$;

revoke execute on function public.list_room_activity() from public, anon, authenticated;
grant execute on function public.list_room_activity() to authenticated;

commit;
